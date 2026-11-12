"""AC33: a main database that cannot be written must fail closed, never claim success.

Two of the three faults are enforced by the filesystem rather than a test double: making
the database file read-only fails at the write lock, and placing a directory on the
rollback journal path lets BEGIN IMMEDIATE succeed but fails the first page write, so the
rollback itself is what has to protect the existing records. Both break on the first write
statement, so a third seam — a connection subclass that fails the second write — is what
shows whether an already-executed statement could survive a missing transaction boundary.
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import threading
import unittest
import uuid
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from unittest.mock import patch

from dlt.app import LocalServer
from dlt.integrity import check_database
from dlt.scheduler import Scheduler
from dlt.snapshots import SnapshotStore
from test_scheduler import configuration

READABLE_ONLY = stat.S_IREAD
WRITABLE = stat.S_IREAD | stat.S_IWRITE
FAILURE_COPY = '本机服务执行失败，请检查任务记录'
WRITE_WORDS = ('INSERT', 'UPDATE', 'DELETE', 'REPLACE')


class MidTransactionFault:
    """Let a fixed number of write statements through, then fail the next one.

    The filesystem faults above break on the first write, so they cannot show whether an
    already-executed statement survives. This seam breaks in the middle of a transaction,
    which is where a missing transaction boundary would leave durable half-state.
    """

    def __init__(self, allowed=1):
        self.allowed = allowed
        self.passed = 0
        self.blocked = 0

    def connection_class(self):
        fault = self

        class Connection(sqlite3.Connection):
            def execute(self, statement, *params, **kwargs):
                first = str(statement).strip().split(None, 1)[0].upper() if statement else ''
                if first in WRITE_WORDS:
                    if fault.passed < fault.allowed:
                        fault.passed += 1
                    else:
                        fault.blocked += 1
                        raise sqlite3.OperationalError('disk I/O error')
                return super().execute(statement, *params, **kwargs)

        return Connection


class WriteFailureHarness(unittest.TestCase):
    def setUp(self):
        self.acl_patch = patch('dlt.recovery._require_private_acl')
        self.acl_patch.start()
        self.addCleanup(self.acl_patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'research.sqlite3'
        # Cleanups run in reverse order, so permissions are restored before the directory is removed.
        self.addCleanup(self.clear_faults)
        self.server = LocalServer(0, self.path)
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.close_server)
        self.port = self.server.server_port
        status, headers, payload = self.request('GET', '/api/session')
        self.assertEqual(status, 200)
        self.cookie = headers['set-cookie'].split(';')[0]
        self.csrf = json.loads(payload)['csrf']

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.server.jobs.stop()
        self.server.backtests.stop()
        self.thread.join(timeout=5)

    def request(self, method, path, *, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=15)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
        finally:
            conn.close()

    def write(self, path, value):
        base = {'Cookie': self.cookie, 'Origin': self.server.origin, 'X-DLT-CSRF': self.csrf,
                'Content-Type': 'application/json'}
        return self.request('POST', path, body=json.dumps(value).encode(), headers=base)

    def read(self, path):
        return self.request('GET', path, headers={'Cookie': self.cookie})

    def seed_import(self):
        key = str(uuid.uuid4())
        status, _, payload = self.write('/api/snapshots/import-bundled', {'request_key': key})
        self.assertEqual(status, 200, payload)
        return key, json.loads(payload)

    def replay_bundle(self):
        # A bundle whose content differs from the bundled file, so the very first content
        # write inserts a row instead of being an ignored no-op.
        source = json.loads((Path(__file__).resolve().parents[1] / 'research' / 'data' / 'official_page1.json').read_bytes())
        next(row for row in source['value']['list'] if row['lotteryDrawNum'] == '26122')['lotteryPromotionFlag'] = 1
        return json.dumps(source, ensure_ascii=False).encode('utf-8')

    def clear_faults(self):
        journal = str(self.path) + '-journal'
        if os.path.isdir(journal):
            os.rmdir(journal)
        if self.path.exists():
            os.chmod(self.path, WRITABLE)

    def block_permission(self):
        os.chmod(self.path, READABLE_ONLY)

    def block_journal(self):
        os.mkdir(str(self.path) + '-journal')

    def ledger(self, key):
        status, _, payload = self.read(f'/api/snapshots/import-bundled-status?key={key}')
        self.assertEqual(status, 200, payload)
        return json.loads(payload)

    def count(self, table):
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('PRAGMA query_only = ON')
            return db.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]

    def state(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('PRAGMA query_only = ON')
            tables = [row[0] for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
            result = {}
            for name in tables:
                rows = db.execute(f'SELECT * FROM "{name}"').fetchall()
                result[name] = hashlib.sha256(repr(sorted(rows, key=repr)).encode('utf-8')).hexdigest()
            return result

    @contextmanager
    def arm(self, allowed=1):
        fault = MidTransactionFault(allowed)
        connection_class = fault.connection_class()
        real_connect = sqlite3.connect

        def connect(database, *args, **kwargs):
            if str(database) == str(self.path):
                kwargs.setdefault('factory', connection_class)
            return real_connect(database, *args, **kwargs)

        with patch('sqlite3.connect', side_effect=connect):
            yield fault


class WriteFailureTests(WriteFailureHarness):
    """The original AC33 nine: snapshot import/fence and plan creation."""

    def test_readonly_database_makes_the_import_fail_without_touching_records(self):
        seeded_key, seeded = self.seed_import()
        before = self.state()
        self.block_permission()
        try:
            key = str(uuid.uuid4())
            status, _, payload = self.write('/api/snapshots/import-bundled', {'request_key': key})
        finally:
            self.clear_faults()
        self.assertEqual(status, 500, payload)
        self.assertEqual(json.loads(payload), {'error': FAILURE_COPY})
        self.assertNotIn('snapshot_id', json.loads(payload))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.ledger(key), {'status': 'unknown', 'request_key': key})
        report = check_database(self.path)
        self.assertEqual(report['status'], 'passed', report)
        status, _, retried = self.write('/api/snapshots/import-bundled', {'request_key': key})
        self.assertEqual(status, 200, retried)
        self.assertEqual(self.ledger(key)['status'], 'accepted')
        self.assertEqual(self.ledger(seeded_key)['result'], seeded['write']['result'])
        self.assertEqual(json.loads(retried)['snapshot_id'], seeded['snapshot_id'])

    def test_blocked_journal_fails_after_the_transaction_starts_and_rolls_back(self):
        key = str(uuid.uuid4())
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('CREATE TABLE journal_probe (id text primary key, note text)')
        before = self.state()
        self.block_journal()
        try:
            with closing(sqlite3.connect(self.path)) as probe:
                probe.execute('BEGIN IMMEDIATE')
                self.assertTrue(probe.execute('SELECT 1').fetchone())
                with self.assertRaises(sqlite3.OperationalError) as caught:
                    probe.execute("INSERT INTO journal_probe VALUES ('late', 'must not survive')")
                probe.rollback()
            self.assertIn('unable to open database file', str(caught.exception))
            status, _, payload = self.write('/api/snapshots/import-bundled', {'request_key': key})
        finally:
            self.clear_faults()
        self.assertEqual(status, 500, payload)
        self.assertEqual(json.loads(payload), {'error': FAILURE_COPY})
        self.assertEqual(self.ledger(key), {'status': 'unknown', 'request_key': key})
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM journal_probe').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM bundled_snapshot_import_fences').fetchone()[0], 0)
        self.assertEqual(self.state(), before)
        status, _, retried = self.write('/api/snapshots/import-bundled', {'request_key': key})
        self.assertEqual(status, 200, retried)
        self.assertEqual(self.ledger(key)['status'], 'accepted')

    def test_readonly_database_leaves_the_fence_write_absent_then_enforces_it(self):
        key = str(uuid.uuid4())
        before = self.state()
        self.block_permission()
        try:
            status, _, payload = self.write('/api/snapshots/import-bundled-fence', {'request_key': key})
        finally:
            self.clear_faults()
        self.assertEqual(status, 500, payload)
        self.assertEqual(self.state(), before)
        self.assertEqual(self.ledger(key), {'status': 'unknown', 'request_key': key})
        status, _, fenced = self.write('/api/snapshots/import-bundled-fence', {'request_key': key})
        self.assertEqual(status, 409, fenced)
        self.assertEqual(json.loads(fenced)['write']['status'], 'fenced')
        self.assertEqual(self.ledger(key)['status'], 'fenced')
        status, _, blocked = self.write('/api/snapshots/import-bundled', {'request_key': key})
        self.assertEqual(status, 400, blocked)
        self.assertIn('fenced', json.loads(blocked)['error'])

    def test_reads_stay_available_while_the_write_path_is_blocked(self):
        seeded_key, seeded = self.seed_import()
        self.block_journal()
        try:
            status, _, listed = self.read('/api/snapshots')
            self.assertEqual(status, 200, listed)
            self.assertIn(seeded['snapshot_id'], repr(json.loads(listed)))
            status, _, body = self.read('/api/integrity')
            self.assertEqual(status, 200, body)
            self.assertEqual(json.loads(body)['check']['status'], 'passed')
            failing = [self.write('/api/snapshots/import-bundled', {'request_key': str(uuid.uuid4())})[0] for _ in range(3)]
        finally:
            self.clear_faults()
        self.assertEqual(failing, [500, 500, 500])
        self.assertTrue(self.thread.is_alive())
        status, _, payload = self.write('/api/snapshots/import-bundled', {'request_key': str(uuid.uuid4())})
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.ledger(seeded_key)['status'], 'accepted')

    def test_direct_store_writes_fail_closed_for_both_faults(self):
        store = SnapshotStore(self.path)
        raw = (Path(__file__).resolve().parents[1] / 'research' / 'data' / 'official_page1.json').read_bytes()
        observed = datetime.now(timezone.utc).isoformat()
        before = self.state()
        for fault, apply in (('readonly', self.block_permission), ('journal', self.block_journal)):
            with self.subTest(fault=fault):
                key = str(uuid.uuid4())
                try:
                    apply()
                    with self.assertRaises(sqlite3.OperationalError) as caught:
                        store.import_official(raw, f'fault-injected {fault}', observed, request_key=key)
                finally:
                    self.clear_faults()
                message = str(caught.exception)
                self.assertTrue('readonly database' in message or 'unable to open database file' in message, message)
                self.assertEqual(self.state(), before)
                self.assertEqual(store.bundled_import_status(key)['status'], 'unknown')
                report = check_database(self.path)
                self.assertEqual(report['status'], 'passed', report)
        result = store.import_official(raw, 'fault-injected readonly', observed, request_key=str(uuid.uuid4()))
        self.assertEqual(result['snapshot_id'], json.loads(json.dumps(result))['snapshot_id'])

    def test_plan_creation_fails_closed_for_both_faults(self):
        scheduler = Scheduler(self.path, clock=lambda: datetime(2026, 1, 1, tzinfo=timezone.utc))
        scheduler.create_plan(configuration())
        self.assertEqual([plan['enabled'] for plan in scheduler.list_plans()], [False])
        before = self.state()
        for fault, apply in (('readonly', self.block_permission), ('journal', self.block_journal)):
            with self.subTest(fault=fault):
                try:
                    apply()
                    with self.assertRaises(sqlite3.OperationalError):
                        scheduler.create_plan({**configuration(), 'start_at': '2027-01-01T00:00:00+00:00'})
                finally:
                    self.clear_faults()
                self.assertEqual(self.state(), before)
                report = check_database(self.path)
                self.assertEqual(report['status'], 'passed', report)
        scheduler.create_plan({**configuration(), 'start_at': '2028-01-01T00:00:00+00:00'})
        self.assertEqual(len(scheduler.list_plans()), 2)

    def test_a_write_that_fails_after_the_first_statement_rolls_the_whole_import_back(self):
        seeded_key, _ = self.seed_import()
        before = self.state()
        key = str(uuid.uuid4())
        with self.arm(allowed=1) as fault:
            status, _, payload = self.write('/api/snapshots/import-bundled', {'request_key': key})
        self.assertEqual((fault.passed, fault.blocked), (1, 1))
        self.assertEqual(status, 500, payload)
        self.assertEqual(json.loads(payload), {'error': FAILURE_COPY})
        self.assertEqual(self.state(), before)
        self.assertEqual(self.ledger(key), {'status': 'unknown', 'request_key': key})
        self.assertEqual(self.ledger(seeded_key)['status'], 'accepted')
        self.assertEqual(check_database(self.path)['status'], 'passed')
        status, _, retried = self.write('/api/snapshots/import-bundled', {'request_key': key})
        self.assertEqual(status, 200, retried)
        self.assertEqual(self.ledger(key)['status'], 'accepted')

    def test_plan_creation_rolls_back_a_write_that_fails_after_the_first_statement(self):
        scheduler = Scheduler(self.path, clock=lambda: datetime(2026, 1, 1, tzinfo=timezone.utc))
        scheduler.create_plan(configuration())
        before = self.state()
        key = str(uuid.uuid4())
        with self.arm(allowed=1) as fault:
            with self.assertRaises(sqlite3.OperationalError) as caught:
                scheduler.create_plan({**configuration(), 'start_at': '2027-01-01T00:00:00+00:00'}, request_key=key)
        self.assertIn('disk I/O error', str(caught.exception))
        self.assertGreaterEqual(fault.passed, 1)
        self.assertGreaterEqual(fault.blocked, 1)
        self.assertEqual(self.state(), before)
        self.assertEqual(len(scheduler.list_plans()), 1)
        with self.assertRaises(KeyError):
            scheduler.write_request(key)

    def test_a_mid_transaction_failure_on_new_content_leaves_no_partial_snapshot(self):
        store = SnapshotStore(self.path)
        bundle = self.replay_bundle()
        observed = datetime.now(timezone.utc).isoformat()
        key = str(uuid.uuid4())
        before, rows_before = self.state(), self.count('snapshots')
        with self.arm(allowed=1) as fault:
            with self.assertRaises(sqlite3.OperationalError) as caught:
                store.import_official(bundle, 'mid transaction bundle', observed, request_key=key)
        self.assertIn('disk I/O error', str(caught.exception))
        self.assertEqual((fault.passed, fault.blocked), (1, 1))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.count('snapshots'), rows_before)
        self.assertEqual(store.bundled_import_status(key)['status'], 'unknown')
        self.assertEqual(check_database(self.path)['status'], 'passed')
        result = store.import_official(bundle, 'mid transaction bundle', observed, request_key=key)
        self.assertEqual(store.bundled_import_status(key)['status'], 'accepted')
        self.assertEqual(result['snapshot_id'], store.bundled_import_status(key)['result']['snapshot_id'])
        self.assertNotEqual(self.state(), before)
        self.assertEqual(self.count('snapshots'), rows_before + 1)


if __name__ == '__main__':
    unittest.main()
