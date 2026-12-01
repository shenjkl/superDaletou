"""Official China Sports Lottery (大乐透) draw fetcher and parser."""
from __future__ import annotations

from datetime import datetime
import json
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


OFFICIAL_API = 'https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry'


class FetchError(RuntimeError):
    pass


def parse_official_payload(payload: dict) -> list[dict]:
    """Validate and normalize rows from the official Sporttery JSON payload."""
    if not isinstance(payload, dict) or payload.get('success') is not True:
        raise FetchError('官方接口返回失败状态')
    value = payload.get('value')
    rows = value.get('list') if isinstance(value, dict) else None
    if not isinstance(rows, list):
        raise FetchError('官方接口缺少开奖列表')

    parsed: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        issue = str(row.get('lotteryDrawNum', '')).strip()
        if not issue.isdigit() or len(issue) != 5:
            continue
        raw_result = str(row.get('lotteryDrawResult', '')).strip()
        tokens = raw_result.split()
        if len(tokens) != 7 or not all(tok.isdigit() for tok in tokens):
            continue
        nums = [int(tok) for tok in tokens]
        front, back = sorted(nums[:5]), sorted(nums[5:])
        if (len(set(front)) != 5 or len(set(back)) != 2
                or any(not 1 <= n <= 35 for n in front)
                or any(not 1 <= n <= 12 for n in back)):
            continue
        try:
            draw_date = datetime.fromisoformat(str(row.get('lotteryDrawTime', '')).strip()).date().isoformat()
        except ValueError:
            draw_date = str(row.get('lotteryDrawTime', '')).strip()[:10]

        sales = _parse_int_amount(row.get('totalSaleAmount'))
        pool = _parse_float_amount(row.get('poolBalanceAfterdraw'))
        promotion = bool(row.get('lotteryPromotionFlag') == 1)
        prize_levels = row.get('prizeLevelList') if isinstance(row.get('prizeLevelList'), list) else []

        parsed.append({
            'issue': issue,
            'draw_date': draw_date,
            'front': front,
            'back': back,
            'sales': sales,
            'pool': pool,
            'promotion': promotion,
            'prize_levels': prize_levels,
            'source': 'official_api',
        })
    return parsed


def _parse_int_amount(val) -> int:
    if val is None:
        return 0
    text = str(val).replace(',', '').strip()
    try:
        return int(float(text))
    except ValueError:
        return 0


def _parse_float_amount(val) -> float:
    if val is None:
        return 0.0
    text = str(val).replace(',', '').strip()
    try:
        return float(text)
    except ValueError:
        return 0.0


def fetch_official_page(page_no: int = 1, page_size: int = 100, timeout: float = 15.0) -> tuple[list[dict], int]:
    """Fetch one page of DLT draws from the official API. Returns (rows, total_pages)."""
    query = urlencode({
        'gameNo': 85,
        'provinceId': 0,
        'pageSize': page_size,
        'isVerify': 1,
        'pageNo': page_no,
    })
    url = f'{OFFICIAL_API}?{query}'
    req = Request(
        url,
        headers={
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DaletouWorkbench/2.0',
            'Referer': 'https://www.sporttery.cn/',
        },
        method='GET',
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise FetchError(f'官方接口 HTTP {resp.status}')
            raw = resp.read(5 * 1024 * 1024)
    except (HTTPError, URLError, TimeoutError, OSError) as exc:
        raise FetchError(f'请求官方开奖接口失败: {exc}') from exc

    try:
        payload = json.loads(raw.decode('utf-8-sig'))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise FetchError('官方返回数据不是有效 JSON') from exc

    rows = parse_official_payload(payload)
    total_pages = int(payload.get('value', {}).get('pages', 1) or 1)
    return rows, total_pages


def sync_official_draws(max_pages: int = 5, page_size: int = 100, known_issues: set[str] | None = None) -> dict:
    """Fetch up to max_pages from the official API, stopping early if all rows on a page are already synced with prizes."""
    all_rows: list[dict] = []
    pages_fetched = 0
    total_pages = 1
    known = known_issues or set()

    for page_no in range(1, max_pages + 1):
        rows, total_pages = fetch_official_page(page_no=page_no, page_size=page_size)
        pages_fetched += 1
        if not rows:
            break
        all_rows.extend(rows)
        # If every draw on this page is already known with prize details, stop early
        if known and all(r['issue'] in known for r in rows):
            break
        if page_no >= total_pages:
            break

    return {
        'rows': all_rows,
        'pages_fetched': pages_fetched,
        'total_pages': total_pages,
    }
