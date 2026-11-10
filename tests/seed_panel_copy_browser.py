"""Seed a private browser-test database for the panel-copy disclosure family.

The snapshot and the saved draft pair are written through the same repository APIs
the product uses. The quarantine row is produced by the production rejection path
itself (`update_snapshot` with an in-process opener), so the reason the panel has to
render is the real machine string rather than a hand-written fixture.
"""
from contextlib import closing
from pathlib import Path
import hashlib
import json
import sqlite3
import sys

from dlt.official import SourceError, update_snapshot
from dlt.pair_repository import PairRepository
from dlt.recovery import protect_private_directory
from dlt.snapshots import SnapshotStore

PAIR_KEY = 'panel-a-browser-pair'
PAIR_KEY_2 = 'panel-b-browser-pair'
BAD_NUMBERS = '01 02 03 04 36 01 02'


class Response:
    def __init__(self, url, payload):
        self.url = url
        self.payload = payload
        self.status = 200
        self.headers = {'Content-Encoding': 'identity'}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def geturl(self):
        return self.url

    def read(self, limit):
        return self.payload[:limit]


class Opener:
    def __init__(self, payload):
        self.payload = payload

    def open(self, request, timeout=None):
        return Response(request.full_url, self.payload)


def rejected_payload():
    rows = [{'lotteryGameNum': '85', 'lotteryDrawNum': '26123', 'lotteryDrawTime': '2026-10-28',
             'lotteryDrawResult': BAD_NUMBERS, 'prizeLevelList': None},
            {'lotteryGameNum': '85', 'lotteryDrawNum': '26122', 'lotteryDrawTime': '2026-10-26',
             'lotteryDrawResult': '01 02 03 04 05 01 02', 'prizeLevelList': None}]
    return json.dumps({'success': True, 'errorCode': '0', 'value': {'list': rows}}, ensure_ascii=False).encode('utf-8')


def ledger(database):
    output = {}
    with closing(sqlite3.connect(database)) as db:
        output['snapshots'] = db.execute('SELECT count(*) FROM snapshots').fetchone()[0]
        output['pairs'] = db.execute('SELECT count(*) FROM draft_pairs WHERE request_key IN (?,?)',
                            (PAIR_KEY, PAIR_KEY_2)).fetchone()[0]
        row = db.execute('SELECT id,source,observed_at,raw_sha256,reason,length(raw_payload) FROM source_quarantine '
                         'ORDER BY recorded_at DESC,id DESC LIMIT 1').fetchone()
        output['quarantine'] = None if row is None else {
            'id': row[0], 'source': row[1], 'observed_at': row[2], 'raw_sha256': row[3], 'reason': row[4], 'size': row[5]}
    return output


def main():
    directory = Path(sys.argv[1]).resolve()
    database = directory / 'browser-test.sqlite3'
    if len(sys.argv) > 2 and sys.argv[2] == '--verify':
        print(json.dumps(ledger(database), ensure_ascii=False))
        return
    directory.mkdir(parents=True, exist_ok=True)
    protect_private_directory(directory)
    if database.exists():
        database.unlink()
    source = Path(__file__).resolve().parents[1] / 'research' / 'data' / 'official_page1.json'
    store = SnapshotStore(database)
    snapshot = store.import_official(source.read_bytes(), 'synthetic browser acceptance fixture',
                                     '2026-10-29T12:00:00+08:00')['snapshot_id']
    draws = store.get_draws(snapshot)
    first_issue, cutoff = draws[0]['issue'], draws[-1]['issue']
    config = {'method': 'random', 'structure': 'singles', 'target_issue': f'{int(cutoff) + 1:05d}',
              'target_date': '2026-11-07', 'snapshot_id': snapshot, 'rule_version': 'synthetic-price-v1',
              'calendar_version': 'synthetic-calendar-v1', 'budget_fen': 400, 'base_price_fen': 200,
              'additional_price_fen': 300, 'additional': False, 'window': 6, 'seed': 42,
              'front_count': 7, 'back_count': 3, 'max_tickets': 180, 'max_sampling_attempts': 10000,
              'score_temperature': 1.0}
    PairRepository(database).save_draft(PAIR_KEY, config, history_first_issue=first_issue,
                                        history_cutoff_issue=cutoff)
    PairRepository(database).save_draft(PAIR_KEY_2, {**config, 'seed': 43},
                                        history_first_issue=first_issue, history_cutoff_issue=cutoff)
    payload = rejected_payload()
    rejected = False
    try:
        update_snapshot(store, page_size=30, timeout_seconds=5, max_bytes=1 << 20, opener=Opener(payload))
    except SourceError:
        rejected = True
    if not rejected:
        raise RuntimeError('quarantine fixture was accepted instead of rejected')
    record = ledger(database)['quarantine']
    if record is None or hashlib.sha256(payload).hexdigest() != record['raw_sha256']:
        raise RuntimeError(f'quarantine fixture missing or mismatched: {record}')
    print(json.dumps({'snapshot_id': snapshot, 'pair_key': PAIR_KEY, 'pair_key_2': PAIR_KEY_2,
                      'target_issue': config['target_issue'],
                      'history_first_issue': first_issue, 'history_cutoff_issue': cutoff,
                      'quarantine': record}, ensure_ascii=False))


if __name__ == '__main__':
    main()
