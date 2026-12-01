"""Clean loopback HTTP server for the Super Lotto (大乐透) workbench."""
from __future__ import annotations

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from dlt.analytics import analyze_history
from dlt.backtester import run_rolling_backtest
from dlt.official import FetchError
from dlt.optimizer import OptimizationError, evaluate_portfolio_probabilities, generate_portfolio
from dlt.store import DltStore


ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = ROOT / 'web'
MAX_BODY_BYTES = 2 * 1024 * 1024


class DltServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, port: int, db_path: str | Path):
        self.store = DltStore(db_path)
        self.store.initialize()
        super().__init__(('127.0.0.1', port), DltHandler)
        self.port = self.server_address[1]
        self.origin = f'http://127.0.0.1:{self.port}'


class DltHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_bytes(self, status: int, content_type: str, data: bytes) -> None:
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def _json(self, status: int, payload: dict | list) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self._send_bytes(status, 'application/json; charset=utf-8', raw)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            raise ValueError('无效的 Content-Length')
        if length < 0 or length > MAX_BODY_BYTES:
            raise ValueError('请求体过大')
        raw = self.rfile.read(length) if length else b'{}'
        try:
            data = json.loads(raw.decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError('请求体不是有效 JSON') from exc
        if not isinstance(data, dict):
            raise ValueError('请求体必须为 JSON 对象')
        return data

    def _serve_static(self, rel_path: str) -> None:
        rel = 'index.html' if rel_path in ('', '/') else rel_path.lstrip('/')
        target = (WEB_DIR / rel).resolve()
        if not str(target).startswith(str(WEB_DIR.resolve())) or not target.is_file():
            self._json(404, {'error': '资源不存在'})
            return
        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix == '.js':
            ctype = 'application/javascript; charset=utf-8'
        elif target.suffix == '.css':
            ctype = 'text/css; charset=utf-8'
        elif target.suffix == '.html':
            ctype = 'text/html; charset=utf-8'
        else:
            ctype = ctype or 'application/octet-stream'
        self._send_bytes(200, ctype, target.read_bytes())

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        try:
            if not path.startswith('/api/'):
                self._serve_static(path)
                return
            if path == '/api/health':
                self._json(200, {'ok': True, **self.server.store.draw_summary()})
                return
            if path == '/api/issue-schedule':
                issue = qs.get('issue', [''])[0]
                self._json(200, self.server.store.resolve_issue_schedule(issue))
                return
            if path == '/api/draws':
                limit = int(qs.get('limit', ['200'])[0])
                draws = self.server.store.list_draws(limit=max(1, min(limit, 5000)), ascending=False)
                self._json(200, {'draws': draws, **self.server.store.draw_summary()})
                return
            if path == '/api/analytics':
                window = int(qs.get('window', ['100'])[0])
                draws = self.server.store.list_draws(ascending=True)
                report = analyze_history(draws, window=max(10, min(window, 5000)))
                self._json(200, report)
                return
            if path == '/api/plans':
                self._json(200, {'plans': self.server.store.list_plans()})
                return
            if path == '/api/backtests':
                self._json(200, {'backtests': self.server.store.list_backtests()})
                return
            if path.startswith('/api/backtests/'):
                bt_id = path.split('/')[-1]
                bt = self.server.store.get_backtest(bt_id)
                if not bt:
                    self._json(404, {'error': '未找到该回测记录'})
                    return
                self._json(200, bt)
                return
            self._json(404, {'error': '接口不存在'})
        except ValueError as exc:
            self._json(400, {'error': str(exc)})
        except Exception as exc:
            self._json(500, {'error': f'服务内部错误: {exc}'})

    def do_POST(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        try:
            body = self._read_json()
            if path == '/api/sync':
                max_pages = int(body.get('max_pages', 5))
                max_pages = max(1, min(max_pages, 30))
                result = self.server.store.sync_from_official(max_pages=max_pages)
                self._json(200, result)
                return

            if path == '/api/generate':
                draws = self.server.store.list_draws(ascending=True)
                result = generate_portfolio(draws, body, include_control=True)
                latest = draws[-1] if draws else None
                scenario_issue = latest['issue'] if latest else '26123'
                prize_levels = latest['prize_levels'] if latest else None
                samples = int(body.get('eval_samples', 20000))
                samples = max(2000, min(samples, 50000))
                seed = int(body.get('seed', 20261125))
                result['candidate']['metrics'] = evaluate_portfolio_probabilities(
                    result['candidate']['tickets'],
                    issue=scenario_issue,
                    prize_levels=prize_levels,
                    samples=samples,
                    seed=seed,
                )
                result['control']['metrics'] = evaluate_portfolio_probabilities(
                    result['control']['tickets'],
                    issue=scenario_issue,
                    prize_levels=prize_levels,
                    samples=samples,
                    seed=seed ^ 0x9E3779B9,
                )
                self._json(200, result)
                return

            if path == '/api/backtest':
                draws = self.server.store.list_draws(ascending=True)
                bt = run_rolling_backtest(draws, body)
                strategy_labels = {
                    'balanced': '温号+遗漏均衡',
                    'hot': '近期热号加权',
                    'cold': '高遗漏冷号回补',
                    'anti_popular': '避热防撞车',
                    'random': '均匀随机',
                    'custom': '自定义手选',
                }
                structure_labels = {
                    'wheel': '旋转矩阵缩水',
                    'dantuo': '自由胆拖',
                    'compound': '自由复式',
                    'singles': '分散单式',
                }
                s_name = strategy_labels.get(body.get('strategy', 'balanced'), str(body.get('strategy', 'balanced')))
                st_name = structure_labels.get(body.get('structure', 'singles'), str(body.get('structure', 'singles')))
                name = str(body.get('name') or '').strip() or f'{s_name} · {st_name}'
                saved = self.server.store.save_backtest(
                    name=name,
                    config=bt['config'],
                    summary=bt['summary'],
                    periods=bt['periods'],
                )
                self._json(200, saved)
                return

            if path == '/api/plans':
                plan = self.server.store.save_plan(
                    name=str(body.get('name') or ''),
                    target_issue=str(body.get('target_issue') or '').strip(),
                    strategy=str(body.get('strategy') or 'custom'),
                    structure=str(body.get('structure') or 'singles'),
                    additional=bool(body.get('additional', False)),
                    cost_yuan=float(body.get('cost_yuan', 0)),
                    tickets=body.get('tickets') or [],
                    pool=body.get('pool'),
                    metrics=body.get('metrics'),
                )
                self._json(200, plan)
                return

            if path == '/api/plans/settle':
                settled = self.server.store.settle_pending_plans()
                self._json(200, {'settled_count': settled, 'plans': self.server.store.list_plans()})
                return

            if path == '/api/plans/delete':
                plan_id = str(body.get('id') or '')
                ok = self.server.store.delete_plan(plan_id)
                self._json(200, {'deleted': ok})
                return

            self._json(404, {'error': '接口不存在'})
        except (ValueError, OptimizationError) as exc:
            self._json(400, {'error': str(exc)})
        except FetchError as exc:
            self._json(502, {'error': str(exc)})
        except Exception as exc:
            self._json(500, {'error': f'服务内部错误: {exc}'})


def main():
    parser = argparse.ArgumentParser(description='大乐透分析与组合优化工作台')
    parser.add_argument('--db', default=str(ROOT / 'runtime' / 'dlt.sqlite3'))
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--open', action='store_true', help='启动后自动打开默认浏览器')
    args = parser.parse_args()
    try:
        server = DltServer(args.port, args.db)
    except OSError as exc:
        if args.open:
            import webbrowser
            url = f'http://127.0.0.1:{args.port}/'
            print(f'端口 {args.port} 已被占用，尝试直接打开 {url}（若非本程序占用请使用 --port 指定其他端口）', flush=True)
            webbrowser.open(url)
            return
        raise exc
    print(f'大乐透工作台已启动：{server.origin}（数据库：{args.db}）', flush=True)
    if args.open:
        import threading
        import webbrowser
        threading.Timer(0.4, lambda: webbrowser.open(f'{server.origin}/')).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
