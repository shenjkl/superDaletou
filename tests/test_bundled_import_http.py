"""PRD R52 / AC76—AC79 acceptance for the bundled snapshot import write family.

Exercises /api/snapshots/import-bundled, -status and -fence over a real
LocalServer HTTP socket, including a committed response that never reaches the
client, a service restart on the same port and SQLite file, and fence/commit
contention. The assertions follow the contract the browser coordinator in
prototype/pair-evaluation-journal.js depends on.
"""
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import sqlite3
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from dlt.app import Handler, LocalServer, ROOT


BUNDLED_RELATIVE = Path('research') / 'data' / 'official_page1.json'


class BundledImportHttpTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'data' / 'import.sqlite3'
        self.acl_patch = patch('dlt.recovery._require_private_acl')
        self.acl_patch.start()
        self.addCleanup(self.acl_patch.stop)
        self.start_server()

    def start_server(self):
        self.server = LocalServer(0, self.path)
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.close_server)
        _, headers, session = self.request('GET', '/api/session')
        self.read = {'Cookie': headers['set-cookie'].split(';')[0]}
        self.write = {**self.read, 'Origin': self.server.origin, 'X-DLT-CSRF': session['csrf'],
                      'Content-Type': 'application/json'}

    def close_server(self):
        self.server.shutdown(); self.server.server_close()
        self.server.jobs.stop(); self.server.backtests.stop(); self.thread.join(timeout=5)

    def restart_server(self):
        old = self.server
        old.shutdown(); old.server_close()
        old.jobs.stop(); old.backtests.stop(); self.thread.join(timeout=5)
        self.assertFalse(self.thread.is_alive())
        self.server = LocalServer(old.server_port, self.path)
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        _, headers, session = self.request('GET', '/api/session')
        self.read = {'Cookie': headers['set-cookie'].split(';')[0]}
        self.write = {**self.read, 'Origin': self.server.origin, 'X-DLT-CSRF': session['csrf'],
                      'Content-Type': 'application/json'}

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=15)
        try:
            conn.request(method, path, body=json.dumps(body).encode() if body is not None else None,
                         headers=headers or {})
            response = conn.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, json.loads(response.read())
        finally:
            conn.close()

    def status(self, request_key):
        return self.request('GET', f'/api/snapshots/import-bundled-status?key={request_key}', headers=self.read)

    def counts(self):
        with closing(sqlite3.connect(self.path)) as db:
            return {name: db.execute(f'SELECT count(*) FROM {name}').fetchone()[0] for name in (
                'bundled_snapshot_imports', 'bundled_snapshot_import_fences', 'bundled_snapshot_import_retries',
                'snapshots', 'observations', 'draw_versions')}

    def submit_losing_response(self, body):
        committed, release = threading.Event(), threading.Event()
        errors = []
        original_json = Handler._json

        def drop(handler, status, data, **kwargs):
            if (handler.path.split('?', 1)[0] == '/api/snapshots/import-bundled' and status == 200
                    and data.get('write', {}).get('status') == 'accepted'):
                committed.set()
                if not release.wait(timeout=15):
                    raise TimeoutError('bundled import test did not release the dropped response')
                handler.connection.close()
                return
            return original_json(handler, status, data, **kwargs)

        def submit():
            try:
                self.request('POST', '/api/snapshots/import-bundled', body, self.write)
            except Exception as exc:
                errors.append(exc)

        with patch.object(Handler, '_json', drop):
            worker = threading.Thread(target=submit)
            worker.start()
            try:
                self.assertTrue(committed.wait(timeout=15), 'bundled import did not commit before response loss')
            finally:
                release.set()
                worker.join(timeout=15)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(errors), 1, errors)
        self.assertIsInstance(errors[0], (http.client.RemoteDisconnected, ConnectionError, OSError), errors)

    def test_request_gate_receipt_and_replay_over_http(self):
        key = str(uuid.uuid4())
        body = {'request_key': key}
        self.assertEqual(self.request('GET', '/api/snapshots/import-bundled-status?key='+key)[0], 401)
        self.assertEqual(self.request('GET', f'/api/snapshots/import-bundled-status?key={key}',
                                      headers=self.read)[0], 200)
        self.assertEqual((self.status(key)[2]['status'], self.status(key)[2]['request_key']), ('unknown', key))
        self.assertEqual(self.request('GET', '/api/snapshots/import-bundled-status', headers=self.read)[0], 400)
        self.assertEqual(self.request('GET', '/api/snapshots/import-bundled-status?key=1&key=2',
                                      headers=self.read)[0], 400)
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled', body,
                                      {**self.write, 'Origin': 'https://attacker.invalid'})[0], 403)
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled', body,
                                      {**self.write, 'X-DLT-CSRF': '00000000-0000-4000-8000-000000000000'})[0], 403)
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled', {}, self.write)[0], 400)
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled', {'request_key': 'not-a-uuid'},
                                      self.write)[0], 400)
        before = self.counts()
        status, _, response = self.request('POST', '/api/snapshots/import-bundled', body, self.write)
        self.assertEqual(status, 200, response)
        self.assertEqual(response['request_key'], key)
        self.assertEqual(response['write']['status'], 'accepted')
        self.assertTrue(response['write']['result']['row_count'] >= 1, response)
        snapshot_id = response['snapshot_id']
        self.assertEqual(self.counts()['bundled_snapshot_imports'], before['bundled_snapshot_imports'] + 1)
        status, _, receipt = self.status(key)
        self.assertEqual(status, 200, receipt)
        self.assertEqual((receipt['status'], receipt['request_key'], receipt['retry_of']), ('accepted', key, None))
        self.assertEqual(receipt['request']['snapshot_id'], snapshot_id)
        self.assertEqual(receipt['result']['snapshot_id'], snapshot_id)
        self.assertEqual(receipt['result'], response['write']['result'])

        # Same-key replay returns the original receipt and no additional business rows.
        status, _, replay = self.request('POST', '/api/snapshots/import-bundled', body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual({k: replay[k] for k in ('snapshot_id', 'row_count', 'observed_at')},
                         {k: response[k] for k in ('snapshot_id', 'row_count', 'observed_at')})
        self.assertEqual(self.counts()['bundled_snapshot_imports'], before['bundled_snapshot_imports'] + 1)
        self.assertEqual(self.counts()['snapshots'], before['snapshots'] + 1)
        self.assertEqual(self.counts()['observations'], before['observations'] + 1)
        status, _, replay_receipt = self.status(key)
        self.assertEqual((replay_receipt['status'], replay_receipt['result']['snapshot_id']), ('accepted', snapshot_id))

        # A different key with identical bundle content reuses the retained observation.
        other = str(uuid.uuid4())
        status, _, second = self.request('POST', '/api/snapshots/import-bundled', {'request_key': other}, self.write)
        self.assertEqual(status, 200, second)
        counts = self.counts()
        self.assertEqual(counts['bundled_snapshot_imports'], before['bundled_snapshot_imports'] + 2)
        self.assertEqual(counts['snapshots'], before['snapshots'] + 1)
        self.assertEqual(counts['observations'], before['observations'] + 1)
        self.assertEqual(counts['draw_versions'], before['draw_versions'] + second['row_count'])
        self.assertEqual(second['observed_at'], response['observed_at'])
        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(status, 200)
        self.assertEqual(check['check']['status'], 'passed', check['check'])

    def test_committed_response_loss_recovers_after_service_restart(self):
        key = str(uuid.uuid4())
        before = self.counts()
        self.submit_losing_response({'request_key': key})
        status, _, receipt = self.status(key)
        self.assertEqual(status, 200, receipt)
        self.assertEqual((receipt['status'], receipt['retry_of']), ('accepted', None))
        snapshot_id = receipt['result']['snapshot_id']
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM snapshots WHERE id=?', (snapshot_id,)).fetchone()[0], 1)
            self.assertEqual(db.execute('SELECT count(*) FROM observations WHERE snapshot_id=?',
                                        (snapshot_id,)).fetchone()[0], 1)
        self.restart_server()
        status, _, after_restart = self.status(key)
        self.assertEqual(status, 200, after_restart)
        self.assertEqual((after_restart['status'], after_restart['result']['snapshot_id']), ('accepted', snapshot_id))
        status, _, replay = self.request('POST', '/api/snapshots/import-bundled', {'request_key': key}, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual((replay['snapshot_id'], replay['write']['status']), (snapshot_id, 'accepted'))
        counts = self.counts()
        self.assertEqual(counts['bundled_snapshot_imports'], before['bundled_snapshot_imports'] + 1)
        self.assertEqual(counts['snapshots'], before['snapshots'] + 1)
        self.assertEqual(counts['observations'], before['observations'] + 1)

    def test_fence_rejects_late_submit_and_permits_one_direct_retry(self):
        key = str(uuid.uuid4())
        fence_body = {'request_key': key}
        before = self.counts()
        status, _, fenced = self.request('POST', '/api/snapshots/import-bundled-fence', fence_body, self.write)
        self.assertEqual(status, 409, fenced)
        self.assertEqual((fenced['write']['status'], fenced['write']['request_key']), ('fenced', key))
        status, _, rejected = self.request('POST', '/api/snapshots/import-bundled', fence_body, self.write)
        self.assertIn(status, (400, 409), rejected)
        self.assertEqual(self.counts()['bundled_snapshot_imports'], before['bundled_snapshot_imports'])
        self.assertEqual(self.counts()['snapshots'], before['snapshots'])
        status, _, receipt = self.status(key)
        self.assertEqual((status, receipt['status'], receipt['retry_of']), (200, 'fenced', None))

        retry_key = str(uuid.uuid4())
        status, _, accepted = self.request('POST', '/api/snapshots/import-bundled',
                                           {'request_key': retry_key, 'retry_of': key}, self.write)
        self.assertEqual(status, 200, accepted)
        self.assertEqual(accepted['write']['retry_of'], key)
        status, _, retry_receipt = self.status(retry_key)
        self.assertEqual((status, retry_receipt['status'], retry_receipt['retry_of']),
                         (200, 'accepted', key))
        status, _, original = self.status(key)
        self.assertEqual((status, original['status']), (200, 'fenced'))

        # Only one direct retry may attach to the fenced request.
        second_retry = str(uuid.uuid4())
        status, _, blocked = self.request('POST', '/api/snapshots/import-bundled',
                                          {'request_key': second_retry, 'retry_of': key}, self.write)
        self.assertEqual(status, 400, blocked)
        self.assertEqual(self.status(second_retry)[2]['status'], 'unknown')
        self.assertEqual(self.counts()['bundled_snapshot_imports'], before['bundled_snapshot_imports'] + 1)

        # A retry must point at a fenced original; unknown and accepted keys are refused.
        unlinked = str(uuid.uuid4())
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled',
                                      {'request_key': unlinked, 'retry_of': str(uuid.uuid4())},
                                      self.write)[0], 400)
        accepted_original = str(uuid.uuid4())
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled', {'request_key': accepted_original},
                                      self.write)[0], 200)
        self.assertEqual(self.request('POST', '/api/snapshots/import-bundled',
                                      {'request_key': str(uuid.uuid4()), 'retry_of': accepted_original},
                                      self.write)[0], 400)
        # Fencing an already accepted request reports the accepted terminal state without a fence row.
        status, _, fence_accepted = self.request('POST', '/api/snapshots/import-bundled-fence',
                                                 {'request_key': accepted_original}, self.write)
        self.assertEqual(status, 200, fence_accepted)
        self.assertEqual(fence_accepted['write']['status'], 'accepted')
        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(check['check']['status'], 'passed', check['check'])

    def test_same_key_with_changed_bundle_content_is_refused(self):
        key = str(uuid.uuid4())
        status, _, response = self.request('POST', '/api/snapshots/import-bundled', {'request_key': key}, self.write)
        self.assertEqual(status, 200, response)
        before = self.counts()
        alternate = Path(self.tmp.name) / 'alternate'
        (alternate / BUNDLED_RELATIVE.parent).mkdir(parents=True)
        original = json.loads((ROOT / BUNDLED_RELATIVE).read_text(encoding='utf-8'))
        original['value']['list'][0]['lotteryDrawResult'] = '01 02 03 04 05 06 07'
        (alternate / BUNDLED_RELATIVE).write_text(json.dumps(original, ensure_ascii=False), encoding='utf-8')
        with patch('dlt.app.ROOT', alternate):
            status, _, conflict = self.request('POST', '/api/snapshots/import-bundled', {'request_key': key},
                                               self.write)
        self.assertEqual(status, 400, conflict)
        self.assertEqual(self.counts(), before)
        status, _, receipt = self.status(key)
        self.assertEqual((status, receipt['result']['snapshot_id']), (200, response['snapshot_id']))

    def test_submit_and_fence_race_yields_one_terminal_state(self):
        key = str(uuid.uuid4())
        start = threading.Barrier(2)

        def submit():
            start.wait()
            return self.request('POST', '/api/snapshots/import-bundled', {'request_key': key}, self.write)

        def fence():
            start.wait()
            return self.request('POST', '/api/snapshots/import-bundled-fence', {'request_key': key}, self.write)

        before = self.counts()
        with ThreadPoolExecutor(max_workers=2) as pool:
            submit_future, fence_future = pool.submit(submit), pool.submit(fence)
            submit_result = submit_future.result(timeout=20)
            fence_result = fence_future.result(timeout=20)
        status, _, receipt = self.status(key)
        self.assertEqual(status, 200, receipt)
        counts = self.counts()
        if receipt['status'] == 'accepted':
            self.assertEqual(submit_result[0], 200, submit_result[2])
            self.assertEqual((fence_result[0], fence_result[2]['write']['status']), (200, 'accepted'))
            self.assertEqual(counts['bundled_snapshot_imports'], before['bundled_snapshot_imports'] + 1)
            self.assertEqual(counts['bundled_snapshot_import_fences'], before['bundled_snapshot_import_fences'])
        else:
            self.assertEqual(receipt['status'], 'fenced')
            self.assertIn(submit_result[0], (400, 409), submit_result[2])
            self.assertEqual((fence_result[0], fence_result[2]['write']['status']), (409, 'fenced'))
            self.assertEqual(counts['bundled_snapshot_imports'], before['bundled_snapshot_imports'])
            self.assertEqual(counts['snapshots'], before['snapshots'])
        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(check['check']['status'], 'passed', check['check'])


if __name__ == '__main__':
    unittest.main()
