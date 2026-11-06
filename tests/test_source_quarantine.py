"""AC03: an invalid official draw response is quarantined, never imported.

The chain is `dlt.official.update_snapshot` -> `parse_snapshot` raising
`InvalidSnapshot` -> `InvalidOfficialPayload` -> `SnapshotStore.record_quarantine`,
with the user-facing failure re-raised as `SourceError`. Nothing here reaches the
network: the adapter takes an `opener`, so the rejected bytes are supplied directly.
"""
from contextlib import closing
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
import hashlib
import json
import sqlite3
import tempfile
import unittest

from dlt.app import Handler
from dlt.integrity import check_database
from dlt.official import SourceError, update_snapshot
from dlt.snapshots import InvalidSnapshot, SnapshotStore


def source(rows):
    return json.dumps({'success': True, 'errorCode': '0', 'value': {'list': rows}}, ensure_ascii=False).encode()


def draw(issue='26123', numbers='01 02 03 04 05 01 02'):
    return {'lotteryGameNum': '85', 'lotteryDrawNum': issue, 'lotteryDrawTime': '2026-10-28',
            'lotteryDrawResult': numbers, 'prizeLevelList': None}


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
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request.full_url)
        return Response(request.full_url, self.payload)


class RetentionFailureStore(SnapshotStore):
    """Simulate a storage that cannot retain the rejected original."""

    def record_quarantine(self, *args, **kwargs):
        raise OSError('simulated disk failure')


class SourceQuarantineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / 'data' / 'store.sqlite3'
        self.store = SnapshotStore(self.path)
        self.observed_at = datetime.now(timezone.utc).isoformat()
        self.accepted = source([draw(), draw('26122')])
        self.snapshot_id = self.store.import_official(self.accepted, 'official', '2026-10-29T08:00:00+08:00')['snapshot_id']

    def tearDown(self):
        self.tmp.cleanup()

    def refresh(self, payload, store=None):
        opener = Opener(payload)
        result = {}
        with self.assertRaisesRegex(SourceError, '官方开奖响应格式未通过核验') as caught:
            update_snapshot(store or self.store, page_size=30, timeout_seconds=5,
                            max_bytes=1 << 20, opener=opener)
        result['error'] = str(caught.exception)
        result['opener'] = opener
        return result

    def snapshots(self):
        with closing(sqlite3.connect(self.path)) as db:
            return [row[0] for row in db.execute('SELECT id FROM snapshots ORDER BY rowid')]

    def rows(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute('SELECT id,source,observed_at,raw_sha256,reason,length(raw_payload) '
                              'FROM source_quarantine ORDER BY recorded_at DESC,id DESC').fetchall()

    def test_invalid_numbers_are_quarantined_and_the_previous_snapshot_stays_usable(self):
        rejected = source([draw(numbers='01 02 03 04 36 01 02'), draw('26122')])
        outcome = self.refresh(rejected)
        self.assertIn('原文已隔离留存', outcome['error'])
        self.assertEqual(self.snapshots(), [self.snapshot_id])
        rows = self.store.get_draws(self.snapshot_id)
        self.assertEqual(sorted(row['issue'] for row in rows), ['26122', '26123'])
        self.assertTrue(all(row['numbers_usable'] == 1 for row in rows))
        records = self.store.list_quarantines()
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual(record['reason'], 'invalid number combination: 26123')
        self.assertEqual(record['raw_sha256'], hashlib.sha256(rejected).hexdigest())
        self.assertEqual(record['size'], len(rejected))
        self.assertRegex(record['id'], r'[0-9a-f]{64}')
        document = self.store.quarantine_document(record['id'])
        self.assertEqual(document['raw'], rejected)
        self.assertEqual(document['raw_sha256'], record['raw_sha256'])
        self.assertEqual(document['observed_at'], record['observed_at'])
        self.assertEqual(check_database(self.path)['status'], 'passed')

    def test_duplicate_issue_is_quarantined_without_replacing_retained_draws(self):
        rejected = source([draw(), draw('26122', numbers='05 06 07 08 09 03 04'), draw()])
        outcome = self.refresh(rejected)
        self.assertIn('原文已隔离留存', outcome['error'])
        records = self.store.list_quarantines()
        self.assertEqual([row['reason'] for row in records], ['duplicate issue: 26123'])
        self.assertEqual(self.snapshots(), [self.snapshot_id])
        # A second rejection of different content becomes its own row; neither
        # write touches the snapshot tables.
        self.refresh(source([draw(numbers='01 02 03 04 05 13 14'), draw('26122')]))
        records = self.store.list_quarantines()
        self.assertEqual(len(records), 2)
        self.assertEqual({row['reason'] for row in records},
                         {'duplicate issue: 26123', 'invalid number combination: 26123'})
        self.assertEqual(self.snapshots(), [self.snapshot_id])
        self.assertEqual(check_database(self.path)['status'], 'passed')

    def test_retention_is_idempotent_and_a_conflicting_reason_is_refused(self):
        rejected = source([draw(numbers='01 02 03 04 35 01 13')])
        ident = self.store.record_quarantine(rejected, 'https://webapi.sporttery.cn/gateway/lottery/'
                                 'getHistoryPageListV1.qry?gameNo=85&pageSize=30', self.observed_at,
                                 'invalid number combination: 26123')
        again = self.store.record_quarantine(rejected, ident['source'], ident['observed_at'],
                                             'invalid number combination: 26123')
        self.assertEqual(again['id'], ident['id'])
        self.assertEqual(len(self.rows()), 1)
        with self.assertRaisesRegex(InvalidSnapshot, 'conflicts with retained content'):
            self.store.record_quarantine(rejected, ident['source'], ident['observed_at'], 'rewritten reason')
        self.assertEqual(len(self.rows()), 1)
        self.assertEqual(self.store.list_quarantines()[0]['reason'], 'invalid number combination: 26123')

    def test_quarantine_rows_cannot_be_edited_or_deleted(self):
        rejected = source([draw(numbers='01 02 03 04 05 01 99')])
        self.store.record_quarantine(rejected, 'https://webapi.sporttery.cn/gateway/lottery/'
                                 'getHistoryPageListV1.qry?gameNo=85&pageSize=30', self.observed_at, 'reason')
        with closing(sqlite3.connect(self.path)) as db:
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'immutable source quarantine'):
                db.execute("UPDATE source_quarantine SET reason='rewritten'")
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'immutable source quarantine'):
                db.execute('DELETE FROM source_quarantine')
        self.assertEqual(len(self.rows()), 1)
        self.assertEqual(self.store.list_quarantines()[0]['reason'], 'reason')

    def test_a_retention_failure_is_reported_as_failure_and_never_imported(self):
        broken = RetentionFailureStore(self.path)
        rejected = source([draw(numbers='01 02 03 04 36 01 02')])
        with self.assertRaises(SourceError) as caught:
            update_snapshot(broken, page_size=30, timeout_seconds=5, max_bytes=1 << 20,
                            opener=Opener(rejected))
        message = str(caught.exception)
        self.assertIn('隔离留存失败', message)
        self.assertIn('未导入该响应', message)
        self.assertEqual(self.snapshots(), [self.snapshot_id])
        self.assertEqual(self.rows(), [])

    def test_routes_list_quarantine_and_hand_back_the_retained_original(self):
        rejected = source([draw(numbers='01 02 03 04 36 01 02')])
        self.refresh(rejected)
        ident = self.store.list_quarantines()[0]['id']

        def get(path, session=True):
            handler = object.__new__(Handler)
            handler.server = SimpleNamespace(db_path=self.path, csrf='fixture')
            handler.path = path
            handler._validate_host = lambda: True
            handler._session = lambda: session
            handler.wfile = BytesIO()
            handler._headers = lambda *args, **kwargs: None
            handler._json = lambda status, payload, **kwargs: (status, payload)
            outcome = handler.do_GET()
            return outcome, handler.wfile.getvalue()

        status, payload = get('/api/source-quarantine')[0]
        self.assertEqual(status, 200)
        self.assertEqual([row['id'] for row in payload['records']], [ident])
        self.assertNotIn('raw_payload', payload['records'][0])
        self.assertEqual(get('/api/source-quarantine', session=False)[0], (401, {'error': '本机会话已失效'}))
        for bad in ('/api/source-quarantine-document?id=', '/api/source-quarantine-document?id=zz',
                    '/api/source-quarantine-document?id=' + '0' * 63):
            self.assertEqual(get(bad)[0], (400, {'error': '隔离来源标识无效'}), bad)
        self.assertEqual(get('/api/source-quarantine-document?id=' + 'a' * 64)[0],
                         (404, {'error': '隔离来源不存在'}))
        _, body = get('/api/source-quarantine-document?id=' + ident)
        self.assertEqual(body, rejected)
        self.assertEqual(hashlib.sha256(body).hexdigest(), self.store.list_quarantines()[0]['raw_sha256'])

    def test_the_retained_original_cannot_be_rewritten(self):
        rejected = source([draw(numbers='01 02 03 04 36 01 02')])
        self.refresh(rejected)
        record = self.store.list_quarantines()[0]
        with closing(sqlite3.connect(self.path)) as db:
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'immutable source quarantine'):
                db.execute('UPDATE source_quarantine SET raw_payload=?', (rejected + b' ',))
            db.rollback()
        self.assertEqual(self.store.quarantine_document(record['id'])['raw'], rejected)
        self.assertEqual(hashlib.sha256(self.store.quarantine_document(record['id'])['raw']).hexdigest(),
                         record['raw_sha256'])
        self.assertEqual(check_database(self.path)['status'], 'passed')
