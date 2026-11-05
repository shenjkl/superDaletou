"""PRD R52 / AC76—AC79 acceptance for the encrypted recovery write family.

Exercises ``/api/encrypted-backup/prepare-candidate``, ``/activate-candidate``,
``/api/recovery-write-status`` and ``/api/recovery-writes/fence`` over a real
LocalServer HTTP socket: a committed response that never reaches the client, a
service restart on the same port and SQLite file, an interruption between
publishing the plaintext file and committing its ledger receipt, fence/submit
contention, and the single direct retry that must target a different file.

Windows access-control and quarantine enforcement is covered by
test_encrypted_backup.py and test_recovery.py; this class only neutralises the
sandbox ACL inspection so the routes can run against temporary directories.
"""
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import pathlib
import sqlite3
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from dlt.app import Handler, LocalServer
from dlt.encrypted_backup import create_encrypted_snapshot
from dlt.source_write_protocol import digest as source_write_digest
import test_prospective_settlement as fixtures


PASSWORD = 'synthetic-long-test-password'
PREPARE = '/api/encrypted-backup/prepare-candidate'
ACTIVATE = '/api/encrypted-backup/activate-candidate'


@unittest.skipUnless(hasattr(sqlite3.Connection, 'serialize') and hasattr(sqlite3.Connection, 'deserialize'),
                     'requires Python 3.12 SQLite serialization')
class RecoveryWriteHttpTests(unittest.TestCase):
    review = fixtures.PaperResultsTests.review
    import_draw = fixtures.PaperResultsTests.import_draw

    @classmethod
    def setUpClass(cls):
        workspace = Path(__file__).resolve().parents[1]
        cls.root_directory = tempfile.TemporaryDirectory(dir=workspace)
        cls.previous_tempdir = tempfile.tempdir
        tempfile.tempdir = cls.root_directory.name

    @classmethod
    def tearDownClass(cls):
        tempfile.tempdir = cls.previous_tempdir
        cls.root_directory.cleanup()

    def setUp(self):
        fixtures.PaperResultsTests.setUp(self)
        acl_patch = patch('dlt.recovery._require_private_acl')
        acl_patch.start()
        self.addCleanup(acl_patch.stop)
        self.directory = tempfile.TemporaryDirectory(dir=tempfile.tempdir)
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        self.encrypted = self.root / 'snapshot.dltbak'
        create_encrypted_snapshot(self.path, self.encrypted, PASSWORD)
        self.server = None
        self.thread = None
        self.addCleanup(self.close_server)

    def start_server(self, port=0):
        self.server = LocalServer(port, self.path)
        # Release every SQLite handle before the fixture removes its database.
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        _, headers, session = self.request('GET', '/api/session')
        self.read = {'Cookie': headers['set-cookie'].split(';')[0]}
        self.write = {**self.read, 'Origin': self.server.origin, 'X-DLT-CSRF': session['csrf'],
                      'Content-Type': 'application/json'}

    def close_server(self):
        if self.server is not None:
            try:
                self.server.shutdown()
            except OSError:
                pass
            try:
                self.server.server_close()
            except OSError:
                pass
            self.server.jobs.stop()
            self.server.backtests.stop()
            self.thread.join(timeout=5)
            self.assertFalse(self.thread.is_alive())
            self.server = None

    def restart_server(self):
        port = self.server.server_port
        self.close_server()
        self.start_server(port)
        self.assertEqual(self.server.server_port, port)

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=30)
        try:
            conn.request(method, path, body=json.dumps(body).encode() if body is not None else None,
                         headers=headers or {})
            response = conn.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, json.loads(response.read())
        finally:
            conn.close()

    def prepare_body(self, destination, **overrides):
        request = {'source': str(self.encrypted), 'destination': str(destination), 'acknowledge': True}
        request.update({k: v for k, v in overrides.items() if k in request})
        body = {**request, 'password': overrides.get('password', PASSWORD),
                'request_key': overrides.get('request_key', str(uuid.uuid4())),
                'request_sha256': overrides.get('request_sha256', source_write_digest(request))}
        if 'retry_of' in overrides:
            body['retry_of'] = overrides['retry_of']
        return body

    def activate_body(self, candidate, destination, **overrides):
        request = {'candidate': str(candidate), 'destination': str(destination), 'acknowledge': True,
                   'enable_restored_plans': True}
        request.update({k: v for k, v in overrides.items() if k in request})
        return {**request, 'request_key': overrides.get('request_key', str(uuid.uuid4())),
                'request_sha256': overrides.get('request_sha256', source_write_digest(request)),
                **({'retry_of': overrides['retry_of']} if 'retry_of' in overrides else {})}

    def write_status(self, body, operation):
        return self.request('GET', '/api/recovery-write-status?request_key=' + body['request_key']
                            + '&operation=' + operation + '&request_sha256=' + body['request_sha256'],
                            headers=self.read)

    def ledger(self, request_key):
        with closing(sqlite3.connect(self.path)) as db:
            return (db.execute('SELECT (SELECT count(*) FROM source_write_requests WHERE request_key=?),'
                               ' (SELECT count(*) FROM source_write_fences WHERE request_key=?),'
                               ' (SELECT count(*) FROM source_write_retries WHERE request_key=?)',
                               (request_key, request_key, request_key)).fetchone())

    def retry_rows(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute('SELECT request_key,retry_of,operation,object_key FROM source_write_retries').fetchall()

    def receipts(self, database):
        with closing(sqlite3.connect(database)) as db:
            return db.execute('SELECT request_key,operation,request_sha256 FROM recovery_write_receipts '
                              'ORDER BY request_key').fetchall()

    def quarantined(self, database):
        with closing(sqlite3.connect(database)) as db:
            return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recovery_quarantine'")
                        .fetchone())

    def staged_leftovers(self):
        return sorted(str(item.name) for item in self.root.iterdir() if item.name.startswith('.dlt-'))

    def submit_losing_response(self, route, body):
        committed, release = threading.Event(), threading.Event()
        errors = []
        original_json = Handler._json

        def drop(handler, status, data, **kwargs):
            if (handler.path.split('?', 1)[0] == route and status == 200
                    and data.get('write', {}).get('status') == 'accepted'):
                committed.set()
                if not release.wait(timeout=20):
                    raise TimeoutError('recovery write test did not release the dropped response')
                handler.connection.close()
                return
            return original_json(handler, status, data, **kwargs)

        def submit():
            try:
                self.request('POST', route, body, self.write)
            except Exception as exc:
                errors.append(exc)

        with patch.object(Handler, '_json', drop):
            worker = threading.Thread(target=submit)
            worker.start()
            try:
                self.assertTrue(committed.wait(timeout=20), 'recovery write did not commit before response loss')
                return errors
            finally:
                release.set()
                worker.join(timeout=20)
        self.assertFalse(worker.is_alive())
        return errors

    def test_prepare_gates_receipt_and_exact_replay_over_http(self):
        self.start_server()
        candidate = self.root / 'candidate.sqlite3'
        body = self.prepare_body(candidate)
        query = ('/api/recovery-write-status?request_key=' + body['request_key'] + '&operation=recovery_prepare'
                 + '&request_sha256=' + body['request_sha256'])
        self.assertEqual(self.request('GET', query)[0], 401)
        self.assertEqual(self.request('POST', PREPARE, (body),
                                      {**self.write, 'X-DLT-CSRF': '00000000-0000-4000-8000-000000000008'})[0], 403)
        without_key = {k: v for k, v in body.items() if k != 'request_key'}
        self.assertEqual(self.request('POST', PREPARE, without_key, self.write)[0], 400)
        self.assertEqual(self.request('POST', PREPARE, ({**body, 'request_sha256': '0' * 64}),
                                      self.write)[0], 400)
        relative = self.prepare_body('relative/candidate.sqlite3')
        self.assertEqual(self.request('POST', PREPARE, relative, self.write)[0], 400)
        unacknowledged = self.prepare_body(candidate, acknowledge=False)
        self.assertEqual(self.request('POST', PREPARE, unacknowledged, self.write)[0], 400)
        short_password = self.prepare_body(candidate, password='short')
        status, _, rejected = self.request('POST', PREPARE, short_password, self.write)
        self.assertEqual(status, 400, rejected)
        self.assertNotIn('short', json.dumps(rejected, ensure_ascii=False))
        self.assertEqual(self.request('POST', PREPARE, ({**body, 'extra': 1}), self.write)[0], 400)
        self.assertFalse(candidate.exists())

        status, _, response = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 200, response)
        self.assertEqual(response['write']['status'], 'accepted')
        self.assertEqual(response['write']['operation'], 'recovery_prepare')
        self.assertEqual(response['write']['request_sha256'], body['request_sha256'])
        self.assertIsNone(response['write']['retry_of'])
        self.assertEqual(response['result']['status'], 'prepared')
        self.assertEqual(response['result']['check']['status'], 'passed')
        self.assertEqual(response['result']['staging_cleanup'], 'complete')
        self.assertTrue(candidate.is_file())
        self.assertTrue(self.quarantined(candidate))
        self.assertEqual(self.receipts(candidate), [(body['request_key'], 'recovery_prepare',
                                                    body['request_sha256'])])
        self.assertEqual(self.staged_leftovers(), [])
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))

        status, _, receipt = self.write_status(body, 'recovery_prepare')
        self.assertEqual(status, 200, receipt)
        self.assertEqual(receipt['write']['status'], 'accepted')
        self.assertEqual(receipt['write']['result'], response['result'])
        self.assertEqual(self.write_status(body, 'recovery_activate')[0], 409)
        self.assertEqual(self.request('GET', '/api/recovery-write-status?request_key=' + body['request_key']
                                      + '&operation=recovery_prepare&request_sha256=' + '1' * 64,
                                      headers=self.read)[0], 409)
        self.assertEqual(self.request('GET', '/api/recovery-write-status?request_key=' + body['request_key'],
                                      headers=self.read)[0], 400)

        digest_before = hashlib.sha256(candidate.read_bytes()).hexdigest()
        status, _, replay = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['write']['status'], 'accepted')
        self.assertEqual(replay['result'], response['result'])
        self.assertEqual(hashlib.sha256(candidate.read_bytes()).hexdigest(), digest_before)
        self.assertEqual(len(self.receipts(candidate)), 1)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))
        self.assertEqual(self.staged_leftovers(), [])

        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(status, 200)
        self.assertEqual(check['check']['status'], 'passed', check['check'])

    def test_committed_prepare_response_loss_recovers_after_service_restart(self):
        self.start_server()
        candidate = self.root / 'candidate.sqlite3'
        body = self.prepare_body(candidate)
        errors = self.submit_losing_response(PREPARE, body)
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], (http.client.RemoteDisconnected, ConnectionError, OSError))
        self.assertTrue(candidate.is_file())
        status, _, receipt = self.write_status(body, 'recovery_prepare')
        self.assertEqual(status, 200, receipt)
        self.assertEqual(receipt['write']['status'], 'accepted')
        self.assertEqual(receipt['write']['result']['status'], 'prepared')
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))
        digest_before = hashlib.sha256(candidate.read_bytes()).hexdigest()

        self.restart_server()
        status, _, after_restart = self.write_status(body, 'recovery_prepare')
        self.assertEqual(status, 200, after_restart)
        self.assertEqual(after_restart['write']['status'], 'accepted')
        self.assertEqual(after_restart['write']['result'], receipt['write']['result'])
        status, _, replay = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['write']['status'], 'accepted')
        self.assertEqual(replay['result'], after_restart['write']['result'])
        self.assertEqual(hashlib.sha256(candidate.read_bytes()).hexdigest(), digest_before)
        self.assertEqual(len(self.receipts(candidate)), 1)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))
        self.assertEqual(self.staged_leftovers(), [])

        # A different request key for the same occupied destination must not overwrite it.
        competing = self.prepare_body(candidate)
        status, _, conflict = self.request('POST', PREPARE, competing, self.write)
        self.assertEqual(status, 400, conflict)
        self.assertEqual(self.ledger(competing['request_key']), (0, 0, 0))
        self.assertEqual(hashlib.sha256(candidate.read_bytes()).hexdigest(), digest_before)

    def test_publish_then_ledger_interruption_reconciles_by_content_bound_receipt(self):
        self.start_server()
        candidate = self.root / 'candidate.sqlite3'
        body = self.prepare_body(candidate)
        original_accept = None
        import dlt.app as app_module
        original_accept = app_module.accept_source_write
        attempts = []

        def crash_after_publish(db, **kwargs):
            attempts.append(kwargs['request_key'])
            if len(attempts) == 1:
                raise RuntimeError('simulated interruption after the plaintext candidate was published')
            return original_accept(db, **kwargs)

        with patch.object(app_module, 'accept_source_write', crash_after_publish):
            status, _, interrupted = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 500, interrupted)
        self.assertTrue(candidate.is_file())
        self.assertEqual(self.ledger(body['request_key']), (0, 0, 0))
        status, _, unknown = self.write_status(body, 'recovery_prepare')
        self.assertEqual(status, 200, unknown)
        self.assertEqual(unknown['write']['status'], 'unknown')

        digest_before = hashlib.sha256(candidate.read_bytes()).hexdigest()
        status, _, recovered = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 200, recovered)
        self.assertEqual(recovered['write']['status'], 'accepted')
        self.assertTrue(recovered['result']['reconciled'])
        self.assertEqual(recovered['result']['status'], 'prepared')
        self.assertEqual(self.receipts(candidate), [(body['request_key'], 'recovery_prepare',
                                                    body['request_sha256'])])
        self.assertEqual(hashlib.sha256(candidate.read_bytes()).hexdigest(), digest_before)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))
        self.assertEqual(self.staged_leftovers(), [])
        status, _, replay = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['result'], recovered['result'])
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))

    def test_fence_rejects_late_prepare_and_permits_one_retry_to_another_destination(self):
        self.start_server()
        first = self.root / 'fenced.sqlite3'
        retried = self.root / 'retried.sqlite3'
        body = self.prepare_body(first)
        _, _, pending = self.write_status(body, 'recovery_prepare')
        self.assertEqual(pending['write']['status'], 'unknown')
        status, _, fenced = self.request('POST', '/api/recovery-writes/fence', ({
            'request_key': body['request_key'], 'operation': 'recovery_prepare',
            'request': {'source': body['source'], 'destination': body['destination'],
                        'acknowledge': True}, 'request_sha256': body['request_sha256']}), self.write)
        self.assertEqual(status, 409, fenced)
        self.assertEqual(fenced['write']['status'], 'fenced')
        self.assertFalse(first.exists())
        self.assertEqual(self.ledger(body['request_key']), (0, 1, 0))

        status, _, late = self.request('POST', PREPARE, body, self.write)
        self.assertEqual(status, 409, late)
        self.assertEqual(late['write']['status'], 'fenced')
        self.assertFalse(first.exists())

        same_target = self.prepare_body(first, request_key=str(uuid.uuid4()), retry_of=body['request_key'])
        status, _, refused = self.request('POST', PREPARE, same_target, self.write)
        self.assertEqual(status, 400, refused)
        self.assertFalse(first.exists())

        retry = self.prepare_body(retried, request_key=str(uuid.uuid4()), retry_of=body['request_key'])
        status, _, accepted = self.request('POST', PREPARE, retry, self.write)
        self.assertEqual(status, 200, accepted)
        self.assertEqual(accepted['write']['status'], 'accepted')
        self.assertEqual(accepted['write']['retry_of'], body['request_key'])
        self.assertTrue(retried.is_file())
        self.assertFalse(first.exists())
        self.assertEqual(self.receipts(retried), [(retry['request_key'], 'recovery_prepare',
                                                  retry['request_sha256'])])
        self.assertEqual(self.retry_rows(), [(retry['request_key'], body['request_key'], 'recovery_prepare',
                                              accepted['write']['object_key'])])
        self.assertEqual(self.ledger(retry['request_key']), (1, 0, 1))

        second_retry = self.prepare_body(self.root / 'second-retry.sqlite3', request_key=str(uuid.uuid4()),
                                         retry_of=body['request_key'])
        status, _, blocked = self.request('POST', PREPARE, second_retry, self.write)
        self.assertEqual(status, 400, blocked)
        self.assertFalse((self.root / 'second-retry.sqlite3').exists())
        status, _, fence_without_link = self.request('POST', '/api/recovery-writes/fence', ({
            'request_key': retry['request_key'], 'operation': 'recovery_prepare',
            'request': {'source': retry['source'], 'destination': retry['destination'], 'acknowledge': True},
            'request_sha256': retry['request_sha256']}), self.write)
        self.assertEqual(status, 400, fence_without_link)
        self.assertEqual(self.ledger(retry['request_key']), (1, 0, 1))
        status, _, fence_again = self.request('POST', '/api/recovery-writes/fence', ({
            'request_key': retry['request_key'], 'operation': 'recovery_prepare',
            'request': {'source': retry['source'], 'destination': retry['destination'], 'acknowledge': True},
            'request_sha256': retry['request_sha256'], 'retry_of': body['request_key']}), self.write)
        self.assertEqual(status, 200, fence_again)
        self.assertEqual(fence_again['write']['status'], 'accepted')
        self.assertEqual(fence_again['write']['retry_of'], body['request_key'])

        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(status, 200)
        self.assertEqual(check['check']['status'], 'passed', check['check'])

    def test_activate_response_loss_fence_contention_and_restart_recovery(self):
        self.start_server()
        candidate = self.root / 'candidate.sqlite3'
        prepared = self.prepare_body(candidate)
        status, _, response = self.request('POST', PREPARE, prepared, self.write)
        self.assertEqual(status, 200, response)
        restored = self.root / 'restored.sqlite3'
        body = self.activate_body(candidate, restored)

        errors = self.submit_losing_response(ACTIVATE, body)
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], (http.client.RemoteDisconnected, ConnectionError, OSError))
        self.assertTrue(restored.is_file())
        self.assertFalse(self.quarantined(restored))
        status, _, receipt = self.write_status(body, 'recovery_activate')
        self.assertEqual(status, 200, receipt)
        self.assertEqual(receipt['write']['status'], 'accepted')
        self.assertEqual(receipt['write']['result']['status'], 'restored_copy_ready')
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))
        digest_before = hashlib.sha256(restored.read_bytes()).hexdigest()

        self.restart_server()
        status, _, after_restart = self.write_status(body, 'recovery_activate')
        self.assertEqual(status, 200, after_restart)
        self.assertEqual(after_restart['write']['status'], 'accepted')
        status, _, replay = self.request('POST', ACTIVATE, body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['write']['status'], 'accepted')
        self.assertEqual(replay['result'], receipt['write']['result'])
        self.assertEqual(hashlib.sha256(restored.read_bytes()).hexdigest(), digest_before)
        self.assertEqual(self.receipts(restored),
                         sorted([(prepared['request_key'], 'recovery_prepare', prepared['request_sha256']),
                                 (body['request_key'], 'recovery_activate', body['request_sha256'])]))
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0))
        self.assertTrue(self.quarantined(candidate))
        self.assertEqual(self.staged_leftovers(), [])

        # Contend a fresh activation against its own fence; only one terminal outcome may stand.
        racing_candidate = self.root / 'raced-candidate.sqlite3'
        prepared_race = self.prepare_body(racing_candidate)
        status, _, raced = self.request('POST', PREPARE, prepared_race, self.write)
        self.assertEqual(status, 200, raced)
        race_target = self.root / 'raced-restored.sqlite3'
        race_body = self.activate_body(racing_candidate, race_target)
        start = threading.Barrier(3)

        def submit():
            start.wait()
            return self.request('POST', ACTIVATE, race_body, self.write)

        def fence():
            start.wait()
            return self.request('POST', '/api/recovery-writes/fence', ({
                'request_key': race_body['request_key'], 'operation': 'recovery_activate',
                'request': {'candidate': race_body['candidate'], 'destination': race_body['destination'],
                            'acknowledge': True, 'enable_restored_plans': True},
                'request_sha256': race_body['request_sha256']}), self.write)

        with ThreadPoolExecutor(max_workers=2) as pool:
            submit_future, fence_future = pool.submit(submit), pool.submit(fence)
            start.wait()
            submit_status, _, submit_result = submit_future.result(timeout=90)
            fence_status, _, fence_result = fence_future.result(timeout=90)
        self.assertIn(submit_status, (200, 409), submit_result)
        self.assertIn(fence_status, (200, 409), fence_result)
        _, _, final = self.write_status(race_body, 'recovery_activate')
        terminal = final['write']['status']
        self.assertIn(terminal, ('accepted', 'fenced'), final)
        # The recovery lock serialises the two, so exactly one terminal ledger row may exist
        # and it must agree with what the file system actually holds.
        requests, fences, _ = self.ledger(race_body['request_key'])
        self.assertEqual((requests, fences), (1, 0) if terminal == 'accepted' else (0, 1))
        self.assertEqual(race_target.is_file(), terminal == 'accepted')
        for payload in (submit_result, fence_result):
            if 'write' in payload:
                self.assertEqual(payload['write']['status'], terminal, payload)
        if terminal == 'accepted':
            self.assertEqual(submit_status, 200, submit_result)
        else:
            status, _, late = self.request('POST', ACTIVATE, race_body, self.write)
            self.assertEqual(status, 409, late)
            self.assertEqual(late['write']['status'], 'fenced')
            self.assertFalse(race_target.is_file())
        self.assertEqual(self.staged_leftovers(), [])
        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(status, 200)
        self.assertEqual(check['check']['status'], 'passed', check['check'])


if __name__ == '__main__':
    unittest.main()
