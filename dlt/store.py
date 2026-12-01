"""Clean 5-table SQLite repository for draws, saved plans, backtests, presets, and metadata."""
from __future__ import annotations

from contextlib import closing
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import uuid

from dlt.official import parse_official_payload, sync_official_draws
from dlt.prize_rules import settle_tickets


ROOT = Path(__file__).resolve().parents[1]
BUNDLED_DIR = ROOT / 'research' / 'data'


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class DltStore:
    """Simple, reliable local SQLite store for practical Super Lotto analysis."""

    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def initialize(self, *, seed_bundled: bool = True) -> None:
        with closing(self._connect()) as db, db:
            db.executescript('''
                PRAGMA journal_mode = WAL;
                CREATE TABLE IF NOT EXISTS draws (
                    issue TEXT PRIMARY KEY,
                    draw_date TEXT NOT NULL,
                    front_json TEXT NOT NULL,
                    back_json TEXT NOT NULL,
                    sales INTEGER NOT NULL DEFAULT 0,
                    pool REAL NOT NULL DEFAULT 0,
                    promotion INTEGER NOT NULL DEFAULT 0,
                    prize_levels_json TEXT NOT NULL DEFAULT '[]',
                    source TEXT NOT NULL DEFAULT 'bundled',
                    synced_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_draws_date ON draws(draw_date);

                CREATE TABLE IF NOT EXISTS saved_plans (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    target_issue TEXT NOT NULL,
                    strategy TEXT NOT NULL,
                    structure TEXT NOT NULL,
                    additional INTEGER NOT NULL DEFAULT 0,
                    cost_yuan REAL NOT NULL,
                    ticket_count INTEGER NOT NULL,
                    tickets_json TEXT NOT NULL,
                    pool_json TEXT,
                    metrics_json TEXT,
                    settlement_json TEXT,
                    settled_at TEXT,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_saved_plans_issue ON saved_plans(target_issue);

                CREATE TABLE IF NOT EXISTS backtests (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    config_json TEXT NOT NULL,
                    summary_json TEXT NOT NULL,
                    periods_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS filter_presets (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    config_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS app_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
            ''')
            if seed_bundled:
                count = db.execute('SELECT COUNT(*) FROM draws').fetchone()[0]
                if count == 0:
                    self._seed_from_bundled(db)

    def _seed_from_bundled(self, db: sqlite3.Connection) -> int:
        now = _now_iso()
        inserted = 0
        gh_path = BUNDLED_DIR / 'github_history.json'
        if gh_path.is_file():
            rows = json.loads(gh_path.read_text(encoding='utf-8'))
            for r in rows:
                issue = str(r.get('issue', '')).strip()
                if not issue:
                    continue
                db.execute(
                    '''INSERT OR IGNORE INTO draws
                       (issue, draw_date, front_json, back_json, sales, pool, promotion, prize_levels_json, source, synced_at)
                       VALUES (?, ?, ?, ?, ?, ?, 0, '[]', 'bundled_history', ?)''',
                    (
                        issue,
                        str(r['date']),
                        json.dumps(sorted(r['front'])),
                        json.dumps(sorted(r['back'])),
                        int(r.get('sales') or 0),
                        float(r.get('pool') or 0),
                        now,
                    ),
                )
                inserted += 1

        # Overlay official_page2.json and official_page1.json (which contain full prizeLevelList)
        for name in ('official_page2.json', 'official_page1.json'):
            p = BUNDLED_DIR / name
            if p.is_file():
                payload = json.loads(p.read_text(encoding='utf-8'))
                official_rows = parse_official_payload(payload)
                self._upsert_draws_tx(db, official_rows, source='bundled_official')

        db.execute(
            "INSERT OR REPLACE INTO app_meta(key, value) VALUES ('last_seed_at', ?)",
            (now,),
        )
        return inserted

    @staticmethod
    def _upsert_draws_tx(db: sqlite3.Connection, rows: list[dict], *, source: str | None = None) -> int:
        now = _now_iso()
        changed = 0
        for r in rows:
            src = source or r.get('source', 'official_api')
            db.execute(
                '''INSERT INTO draws
                   (issue, draw_date, front_json, back_json, sales, pool, promotion, prize_levels_json, source, synced_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(issue) DO UPDATE SET
                       draw_date = excluded.draw_date,
                       front_json = excluded.front_json,
                       back_json = excluded.back_json,
                       sales = CASE WHEN excluded.sales > 0 THEN excluded.sales ELSE draws.sales END,
                       pool = CASE WHEN excluded.pool > 0 THEN excluded.pool ELSE draws.pool END,
                       promotion = excluded.promotion,
                       prize_levels_json = CASE
                           WHEN excluded.prize_levels_json != '[]' THEN excluded.prize_levels_json
                           ELSE draws.prize_levels_json
                       END,
                       source = excluded.source,
                       synced_at = excluded.synced_at''',
                (
                    r['issue'],
                    r['draw_date'],
                    json.dumps(sorted(r['front'])),
                    json.dumps(sorted(r['back'])),
                    int(r.get('sales') or 0),
                    float(r.get('pool') or 0),
                    1 if r.get('promotion') else 0,
                    json.dumps(r.get('prize_levels') or [], ensure_ascii=False),
                    src,
                    now,
                ),
            )
            changed += 1
        return changed

    def upsert_draws(self, rows: list[dict], *, source: str | None = None) -> int:
        self.initialize(seed_bundled=False)
        with closing(self._connect()) as db, db:
            changed = self._upsert_draws_tx(db, rows, source=source)
            db.execute(
                "INSERT OR REPLACE INTO app_meta(key, value) VALUES ('last_sync_at', ?)",
                (_now_iso(),),
            )
            return changed

    def sync_from_official(self, *, max_pages: int = 5) -> dict:
        self.initialize()
        with closing(self._connect()) as db:
            known_with_prizes = {
                r['issue']
                for r in db.execute("SELECT issue FROM draws WHERE prize_levels_json != '[]'")
            }
        result = sync_official_draws(max_pages=max_pages, known_issues=known_with_prizes)
        upserted = self.upsert_draws(result['rows'], source='official_api')
        settled_count = self.settle_pending_plans()
        summary = self.draw_summary()
        return {
            'upserted': upserted,
            'pages_fetched': result['pages_fetched'],
            'total_pages': result['total_pages'],
            'auto_settled_plans': settled_count,
            **summary,
        }

    def list_draws(self, *, limit: int | None = None, ascending: bool = True) -> list[dict]:
        self.initialize()
        order = 'ASC' if ascending else 'DESC'
        sql = f'SELECT * FROM draws ORDER BY issue {order}'
        params: tuple = ()
        if limit is not None:
            sql += ' LIMIT ?'
            params = (int(limit),)
        with closing(self._connect()) as db:
            rows = db.execute(sql, params).fetchall()
        out = [self._row_to_draw(r) for r in rows]
        if limit is not None and not ascending:
            # keep order as requested
            pass
        return out

    def get_draw(self, issue: str) -> dict | None:
        self.initialize()
        with closing(self._connect()) as db:
            row = db.execute('SELECT * FROM draws WHERE issue = ?', (issue,)).fetchone()
        return self._row_to_draw(row) if row else None

    @staticmethod
    def _row_to_draw(row: sqlite3.Row) -> dict:
        return {
            'issue': row['issue'],
            'draw_date': row['draw_date'],
            'front': json.loads(row['front_json']),
            'back': json.loads(row['back_json']),
            'sales': row['sales'],
            'pool': row['pool'],
            'promotion': bool(row['promotion']),
            'prize_levels': json.loads(row['prize_levels_json']),
            'source': row['source'],
            'synced_at': row['synced_at'],
        }

    def draw_summary(self) -> dict:
        self.initialize()
        with closing(self._connect()) as db:
            row = db.execute(
                'SELECT COUNT(*) AS cnt, MIN(issue) AS first_issue, MAX(issue) AS last_issue FROM draws'
            ).fetchone()
            prize_cnt = db.execute(
                "SELECT COUNT(*) FROM draws WHERE prize_levels_json != '[]'"
            ).fetchone()[0]
            last_sync = db.execute(
                "SELECT value FROM app_meta WHERE key = 'last_sync_at'"
            ).fetchone()
            latest = db.execute('SELECT * FROM draws ORDER BY issue DESC LIMIT 1').fetchone()
        return {
            'total_draws': row['cnt'],
            'draws_with_prizes': prize_cnt,
            'first_issue': row['first_issue'],
            'last_issue': row['last_issue'],
            'last_sync_at': last_sync['value'] if last_sync else None,
            'latest_draw': self._row_to_draw(latest) if latest else None,
            'next_draw': self._estimate_next_draw(latest['issue'], latest['draw_date']) if latest else None,
        }

    @staticmethod
    def _estimate_next_draw(last_issue: str, last_date_str: str) -> dict | None:
        """Estimate the next DLT draw issue and date (Mon/Wed/Sat 21:25)."""
        try:
            d = date.fromisoformat(last_date_str)
        except ValueError:
            return None
        # DLT draws on Monday (0), Wednesday (2), Saturday (5)
        candidate = d + timedelta(days=1)
        while candidate.weekday() not in (0, 2, 5):
            candidate += timedelta(days=1)
        weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
        if candidate.year > d.year:
            next_issue = f'{candidate.year % 100:02d}001'
        else:
            next_issue = str(int(last_issue) + 1).zfill(5)
        return {
            'issue': next_issue,
            'draw_date': candidate.isoformat(),
            'formatted_date': f'{candidate.year}年{candidate.month}月{candidate.day}日',
            'weekday': weekdays[candidate.weekday()],
            'draw_time': '21:25',
            'sale_cutoff': '21:00',
            'schedule_note': '常规每周一、三、六 21:25 开奖（21:00 停售）',
        }

    def resolve_issue_schedule(self, issue: str) -> dict:
        """Resolve an issue's actual draw date (if drawn) or estimated future draw date."""
        clean = str(issue or '').strip()
        if not clean.isdigit() or len(clean) != 5:
            return {'valid': False, 'issue': clean, 'message': '请输入 5 位数字期号（如 26136）'}

        weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
        existing = self.get_draw(clean)
        if existing:
            d = date.fromisoformat(existing['draw_date'])
            return {
                'valid': True,
                'status': 'drawn',
                'issue': clean,
                'draw_date': existing['draw_date'],
                'formatted_date': f'{d.year}年{d.month}月{d.day}日',
                'weekday': weekdays[d.weekday()],
                'draw_time': '21:25',
                'sale_cutoff': '21:00',
            }

        summary = self.draw_summary()
        latest = summary.get('latest_draw')
        if not latest:
            return {'valid': False, 'issue': clean, 'message': '本地暂无参考期号，请先同步开奖'}

        last_issue = latest['issue']
        last_date = date.fromisoformat(latest['draw_date'])
        target_yy = int(clean[:2])
        target_seq = int(clean[2:])
        last_yy = int(last_issue[:2])
        last_seq = int(last_issue[2:])

        if target_seq < 1 or target_seq > 200:
            return {'valid': False, 'issue': clean, 'message': '期号序号超出常规范围（001–200）'}

        if target_yy == last_yy and target_seq > last_seq:
            steps = target_seq - last_seq
            cur = last_date
            for _ in range(steps):
                cur += timedelta(days=1)
                while cur.weekday() not in (0, 2, 5):
                    cur += timedelta(days=1)
            return {
                'valid': True,
                'status': 'estimated',
                'issue': clean,
                'draw_date': cur.isoformat(),
                'formatted_date': f'{cur.year}年{cur.month}月{cur.day}日',
                'weekday': weekdays[cur.weekday()],
                'draw_time': '21:25',
                'sale_cutoff': '21:00',
                'note': '按常规每周一、三、六推算，节假日休市以官方为准',
            }

        if target_yy > last_yy:
            cur = date(2000 + target_yy, 1, 1)
            count = 0
            while count < target_seq:
                if cur.weekday() in (0, 2, 5):
                    count += 1
                    if count == target_seq:
                        break
                cur += timedelta(days=1)
            return {
                'valid': True,
                'status': 'estimated',
                'issue': clean,
                'draw_date': cur.isoformat(),
                'formatted_date': f'{cur.year}年{cur.month}月{cur.day}日',
                'weekday': weekdays[cur.weekday()],
                'draw_time': '21:25',
                'sale_cutoff': '21:00',
                'note': '按常规每周一、三、六推算，未计入春节/国庆休市顺延',
            }

        return {'valid': False, 'issue': clean, 'message': f'本地库无第 {clean} 期记录'}

    # --- Saved Plans & Auto Settlement ---
    def save_plan(
        self,
        *,
        name: str,
        target_issue: str,
        strategy: str,
        structure: str,
        additional: bool,
        cost_yuan: float,
        tickets: list[dict],
        pool: dict | None = None,
        metrics: dict | None = None,
    ) -> dict:
        self.initialize()
        plan_id = str(uuid.uuid4())
        now = _now_iso()
        with closing(self._connect()) as db, db:
            db.execute(
                '''INSERT INTO saved_plans
                   (id, name, target_issue, strategy, structure, additional, cost_yuan,
                    ticket_count, tickets_json, pool_json, metrics_json, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                (
                    plan_id,
                    name.strip() or f'第 {target_issue} 期方案',
                    target_issue,
                    strategy,
                    structure,
                    1 if additional else 0,
                    float(cost_yuan),
                    len(tickets),
                    json.dumps(tickets, ensure_ascii=False),
                    json.dumps(pool, ensure_ascii=False) if pool is not None else None,
                    json.dumps(metrics, ensure_ascii=False) if metrics is not None else None,
                    now,
                ),
            )
        # If target_issue is already in draws, settle immediately
        self.settle_plan(plan_id)
        return self.get_plan(plan_id)

    def get_plan(self, plan_id: str) -> dict | None:
        self.initialize()
        with closing(self._connect()) as db:
            row = db.execute('SELECT * FROM saved_plans WHERE id = ?', (plan_id,)).fetchone()
        return self._row_to_plan(row) if row else None

    def list_plans(self) -> list[dict]:
        self.initialize()
        with closing(self._connect()) as db:
            rows = db.execute('SELECT * FROM saved_plans ORDER BY created_at DESC').fetchall()
        return [self._row_to_plan(r) for r in rows]

    def delete_plan(self, plan_id: str) -> bool:
        self.initialize()
        with closing(self._connect()) as db, db:
            cur = db.execute('DELETE FROM saved_plans WHERE id = ?', (plan_id,))
            return cur.rowcount > 0

    def settle_plan(self, plan_id: str) -> dict | None:
        plan = self.get_plan(plan_id)
        if not plan:
            return None
        draw = self.get_draw(plan['target_issue'])
        if not draw:
            return plan
        settlement = settle_tickets(
            plan['tickets'],
            draw['front'],
            draw['back'],
            issue=draw['issue'],
            prize_levels=draw['prize_levels'],
        )
        settlement['draw_front'] = draw['front']
        settlement['draw_back'] = draw['back']
        settlement['draw_date'] = draw['draw_date']
        now = _now_iso()
        with closing(self._connect()) as db, db:
            db.execute(
                'UPDATE saved_plans SET settlement_json = ?, settled_at = ? WHERE id = ?',
                (json.dumps(settlement, ensure_ascii=False), now, plan_id),
            )
        return self.get_plan(plan_id)

    def settle_pending_plans(self) -> int:
        self.initialize()
        with closing(self._connect()) as db:
            rows = db.execute(
                '''SELECT sp.id FROM saved_plans sp
                   JOIN draws d ON d.issue = sp.target_issue
                   WHERE sp.settlement_json IS NULL'''
            ).fetchall()
        count = 0
        for r in rows:
            if self.settle_plan(r['id']):
                count += 1
        return count

    @staticmethod
    def _row_to_plan(row: sqlite3.Row) -> dict:
        return {
            'id': row['id'],
            'name': row['name'],
            'target_issue': row['target_issue'],
            'strategy': row['strategy'],
            'structure': row['structure'],
            'additional': bool(row['additional']),
            'cost_yuan': row['cost_yuan'],
            'ticket_count': row['ticket_count'],
            'tickets': json.loads(row['tickets_json']),
            'pool': json.loads(row['pool_json']) if row['pool_json'] else None,
            'metrics': json.loads(row['metrics_json']) if row['metrics_json'] else None,
            'settlement': json.loads(row['settlement_json']) if row['settlement_json'] else None,
            'settled_at': row['settled_at'],
            'created_at': row['created_at'],
        }

    # --- Backtest History ---
    def save_backtest(self, *, name: str, config: dict, summary: dict, periods: list[dict]) -> dict:
        self.initialize()
        bt_id = str(uuid.uuid4())
        now = _now_iso()
        with closing(self._connect()) as db, db:
            db.execute(
                'INSERT INTO backtests (id, name, config_json, summary_json, periods_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                (
                    bt_id,
                    name,
                    json.dumps(config, ensure_ascii=False),
                    json.dumps(summary, ensure_ascii=False),
                    json.dumps(periods, ensure_ascii=False),
                    now,
                ),
            )
        return {
            'id': bt_id,
            'name': name,
            'config': config,
            'summary': summary,
            'periods': periods,
            'created_at': now,
        }

    def list_backtests(self, limit: int = 20) -> list[dict]:
        self.initialize()
        with closing(self._connect()) as db:
            rows = db.execute(
                'SELECT id, name, config_json, summary_json, created_at FROM backtests ORDER BY created_at DESC LIMIT ?',
                (limit,),
            ).fetchall()
        return [
            {
                'id': r['id'],
                'name': r['name'],
                'config': json.loads(r['config_json']),
                'summary': json.loads(r['summary_json']),
                'created_at': r['created_at'],
            }
            for r in rows
        ]

    def get_backtest(self, bt_id: str) -> dict | None:
        self.initialize()
        with closing(self._connect()) as db:
            r = db.execute('SELECT * FROM backtests WHERE id = ?', (bt_id,)).fetchone()
        if not r:
            return None
        return {
            'id': r['id'],
            'name': r['name'],
            'config': json.loads(r['config_json']),
            'summary': json.loads(r['summary_json']),
            'periods': json.loads(r['periods_json']),
            'created_at': r['created_at'],
        }
