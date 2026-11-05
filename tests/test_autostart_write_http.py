"""R52 acceptance for the Windows logon-startup write family over real HTTP.

Covers the /api/autostart write through a running LocalServer: session/CSRF and field
gates, exact content-bound replay, committed-response loss with same-port same-database
restart, an unverifiable registry outcome that stays pending and refuses to fence,
reconciliation by reading the real startup state, fence-versus-submit contention, and
the single content-bound retry rule.

Boundary: the registry is the in-process fake from tests/test_autostart.py, so no
HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run value is created, modified or
deleted, and no Windows logoff/restart is performed. Real registry writes, logon
timing and external programs changing the value remain unverified here.
"""
from contextlib import closing
import http.client
import json
import sqlite3
import threading
from tempfile import TemporaryDirectory
import unittest
from urllib.parse import urlsplit
import uuid
from pathlib import Path
from unittest.mock import patch

from dlt import autostart
from dlt.app import Handler, LocalServer
from test_autostart import Registry

AUTOSTART = '/api/autostart'
FENCE = '/api/update-write-requests/fence'
STATUS = '/api/update-write-requests'
OPERATION = 'autostart_set_enabled'


class AutostartWriteHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workspace = TemporaryDirectory(dir=str(Path(__file__).resolve().parents[1] / '.tmp'))
        cls.root = Path(cls.workspace.name)

    @classmethod
    def tearDownClass(cls):
        cls.workspace.cleanup()

    def setUp(self):
        self.tmp = TemporaryDirectory(dir=self.root)
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / 'research.sqlite3'
        self.server = None
        self.registry = Registry()
        for patcher in (patch('dlt.autostart._registry', return_value=self.registry),
                        patch('dlt.autostart._available', return_value=True)):
            patcher.start()
            self.addCleanup(patcher.stop)
        # The sandbox cannot inspect temporary-directory ACLs; recovery suites cover
        # enforcement, so this class neutralises inspection only.
        self.acl_patcher = patch('dlt.recovery._require_private_acl')
        self.acl_patcher.start()
        self.addCleanup(self.acl_patcher.stop)
        self.registry_blind = False
        real_status = autostart.status

        def observe(path, port):
            if self.registry_blind:
                return {'state': 'unavailable', 'reason': 'fixture：注册表状态无法读取', 'can_enable': False}
            return real_status(path, port)

        blind = patch('dlt.autostart.status', side_effect=observe)
        blind.start()
        self.addCleanup(blind.stop)

    def start_server(self, port=0):
        self.server = LocalServer(port, self.db)
        # Release every SQLite handle before the fixture removes its database.
        self.server.daemon_threads = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        _, headers, session = self.request('GET', '/api/session')
        self.read = {'Cookie': headers['set-cookie'].split(';')[0]}
        self.write = {**self.read, 'Origin': self.server.origin, 'X-DLT-CSRF': session['csrf'],
                      'Content-Type': 'application/json'}
        self.port = int(urlsplit(self.server.origin).port)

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

    def tearDown(self):
        self.close_server()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=30)
        try:
            connection.request(method, path, body=None if body is None else json.dumps(body).encode(),
                               headers=headers or {})
            response = connection.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, json.loads(response.read())
        finally:
            connection.close()

    def body(self, enabled, **overrides):
        request = {'enabled': enabled, 'port': self.port}
        payload = {'request_key': str(uuid.uuid4()), **request}
        payload.update(overrides)
        return payload

    def fence_body(self, key_body, **overrides):
        request = {'enabled': key_body['enabled'], 'port': key_body['port']}
        payload = {'request_key': key_body['request_key'], 'operation': OPERATION, 'request': request}
        payload.update(overrides)
        return payload

    def status_query(self, key_body):
        return (STATUS + '?key=' + key_body['request_key'])

    def ledger(self, request_key):
        with closing(sqlite3.connect(self.db)) as db:
            requests = db.execute('SELECT COUNT(*) FROM update_write_requests WHERE request_key=?',
                                  (request_key,)).fetchone()[0]
            fences = db.execute('SELECT COUNT(*) FROM update_write_fences WHERE request_key=?',
                                (request_key,)).fetchone()[0]
            retries = db.execute('SELECT COUNT(*) FROM update_write_retries WHERE request_key=?',
                                 (request_key,)).fetchone()[0]
            total = db.execute('SELECT COUNT(*) FROM update_write_requests WHERE operation=?',
                               (OPERATION,)).fetchone()[0]
        return requests, fences, retries, total

    def submit_losing_response(self, body):
        committed, release = threading.Event(), threading.Event()
        errors = []
        original_json = Handler._json

        def drop(handler, status, data, **kwargs):
            if (handler.path.split('?', 1)[0] == AUTOSTART and status == 200
                    and data.get('write', {}).get('status') == 'accepted'):
                committed.set()
                if not release.wait(timeout=20):
                    raise TimeoutError('autostart write test did not release the dropped response')
                handler.connection.close()
                return
            return original_json(handler, status, data, **kwargs)

        def submit():
            try:
                self.request('POST', AUTOSTART, body, self.write)
            except Exception as exc:
                errors.append(exc)

        with patch.object(Handler, '_json', drop):
            worker = threading.Thread(target=submit)
            worker.start()
            try:
                self.assertTrue(committed.wait(timeout=20), 'autostart write did not commit before response loss')
                return errors
            finally:
                release.set()
                worker.join(timeout=20)
        self.assertFalse(worker.is_alive())
        return errors

    def test_gates_exact_replay_and_registry_idempotence_over_http(self):
        self.start_server()
        body = self.body(True)
        anonymous = {k: v for k, v in self.write.items() if k != 'Cookie'}
        self.assertEqual(self.request('GET', self.status_query(body))[0], 401)
        self.assertEqual(self.request('POST', AUTOSTART, body)[0], 403)
        self.assertEqual(self.request('POST', AUTOSTART, body, anonymous)[0], 403)
        self.assertEqual(self.request('POST', AUTOSTART, body,
                                      {**self.write, 'Origin': 'https://example.com'})[0], 403)
        self.assertEqual(self.request('POST', AUTOSTART, body,
                                      {**self.write, 'X-DLT-CSRF': '00000000-0000-4000-8000-000000000008'})[0], 403)
        for broken in ({k: v for k, v in body.items() if k != 'request_key'},
                       {**body, 'enabled': 'true'},
                       {**body, 'port': self.port + 1},
                       {**body, 'port': '8766'},
                       {**body, 'enabled': None},
                       {**body, 'retry_of': ''},
                       {**body, 'retry_of': '00000000-0000-4000-8000-000000000000'}):
            self.assertEqual(self.request('POST', AUTOSTART, broken, self.write)[0], 400, broken)
        self.assertEqual(self.request('POST', AUTOSTART, {**body, 'request_key': 12345}, self.write)[0], 400)
        self.assertEqual(self.registry.writes, 0)
        self.assertIsNone(self.registry.entry)
        status, _, pending = self.request('GET', self.status_query(body), headers=self.read)
        self.assertEqual(status, 404, pending)

        status, _, accepted = self.request('POST', AUTOSTART, body, self.write)
        self.assertEqual(status, 200, accepted)
        self.assertEqual(accepted['autostart']['state'], 'enabled')
        self.assertTrue(accepted['autostart']['can_enable'])
        self.assertEqual(accepted['write']['status'], 'accepted')
        self.assertEqual(accepted['write']['operation'], OPERATION)
        self.assertEqual(accepted['write']['request'], {'enabled': True, 'port': self.port})
        self.assertIsNone(accepted['write']['retry_of'])
        self.assertEqual(accepted['write']['result'], {'autostart': accepted['autostart']})
        self.assertEqual(self.registry.writes, 1)
        command = self.registry.entry[0]
        self.assertIn('pythonw.exe', command)
        self.assertIn('start-local.pyw', command)
        self.assertIn(self.db.name, command)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0, 1))
        _, _, replayed = self.request('POST', AUTOSTART, body, self.write)
        self.assertEqual(replayed['autostart'], accepted['autostart'])
        self.assertEqual(replayed['write']['created_at'], accepted['write']['created_at'])
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0, 1))

        # A second key for the same singleton object must not duplicate the registry effect.
        other = self.body(True)
        status, _, second = self.request('POST', AUTOSTART, other, self.write)
        self.assertEqual(status, 200, second)
        self.assertEqual(second['autostart']['state'], 'enabled')
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(other['request_key'])[:3], (1, 0, 0))
        self.assertEqual(self.ledger(other['request_key'])[3], 2)

        # Disabling removes only the entry this instance owns.
        disable = self.body(False)
        status, _, off = self.request('POST', AUTOSTART, disable, self.write)
        self.assertEqual(status, 200, off)
        self.assertEqual(off['autostart']['state'], 'disabled')
        self.assertIsNone(self.registry.entry)
        self.assertEqual(self.registry.writes, 2)

        # Fencing an already accepted direct request returns the accepted receipt.
        status, _, fenced = self.request('POST', FENCE, self.fence_body(body), self.write)
        self.assertEqual(status, 200, fenced)
        self.assertEqual(fenced['write']['status'], 'accepted')
        self.assertEqual(fenced['write']['result'], {'autostart': accepted['autostart']})
        self.assertEqual(self.registry.writes, 2)
        # The journal content is derived from whitelisted fields, so an unknown extra
        # field cannot alter the recorded request or replay identity.
        padded = self.body(True)
        status, _, ignored = self.request('POST', AUTOSTART, {**padded, 'extra': 1}, self.write)
        self.assertEqual(status, 200, ignored)
        self.assertEqual(ignored['write']['request'], {'enabled': True, 'port': self.port})
        self.assertEqual(self.registry.writes, 3)
        status, _, check = self.request('GET', '/api/integrity', headers=self.read)
        self.assertEqual(status, 200)
        self.assertEqual(check['check']['status'], 'passed', check['check'])

    def test_committed_response_loss_recovers_after_same_port_restart(self):
        self.start_server()
        body = self.body(True)
        errors = self.submit_losing_response(body)
        self.assertTrue(errors, 'dropped response should surface as a client error')
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0, 1))

        status, _, queried = self.request('GET', self.status_query(body), headers=self.read)
        self.assertEqual(status, 200, queried)
        self.assertEqual(queried['write']['status'], 'accepted')
        self.assertEqual(queried['write']['result']['autostart']['state'], 'enabled')

        self.restart_server()
        self.assertEqual(self.server.db_path, self.db)
        status, _, replay = self.request('POST', AUTOSTART, body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['autostart'], queried['write']['result']['autostart'])
        self.assertEqual(replay['write']['created_at'], queried['write']['created_at'])
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0, 1))

        # Recovery must not re-create the effect under a fresh key either.
        fresh = self.body(True)
        status, _, new_key = self.request('POST', AUTOSTART, fresh, self.write)
        self.assertEqual(status, 200, new_key)
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(fresh['request_key'])[:3], (1, 0, 0))

    def test_unverifiable_registry_state_stays_pending_then_reconciles_on_fence(self):
        self.start_server()
        body = self.body(True)
        self.registry_blind = True
        status, _, uncertain = self.request('POST', AUTOSTART, body, self.write)
        self.assertEqual(status, 500, uncertain)
        # The registry effect really happened, but nothing is claimed as accepted.
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(body['request_key']), (0, 0, 0, 0))
        status, _, pending = self.request('GET', self.status_query(body), headers=self.read)
        self.assertEqual(status, 404, pending)

        status, _, refused = self.request('POST', FENCE, self.fence_body(body), self.write)
        self.assertEqual(status, 500, refused)
        self.assertEqual(self.ledger(body['request_key']), (0, 0, 0, 0))

        # Once the startup state is readable and already matches, fencing reconciles to
        # accepted instead of claiming the request was lost.
        self.registry_blind = False
        status, _, reconciled = self.request('POST', FENCE, self.fence_body(body), self.write)
        self.assertEqual(status, 200, reconciled)
        self.assertEqual(reconciled['write']['status'], 'accepted')
        self.assertEqual(reconciled['write']['result']['autostart']['state'], 'enabled')
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(body['request_key']), (1, 0, 0, 1))
        status, _, replay = self.request('POST', AUTOSTART, body, self.write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['write']['created_at'], reconciled['write']['created_at'])
        self.assertEqual(self.registry.writes, 1)

    def test_fence_rejects_late_submit_and_allows_one_content_bound_retry(self):
        self.start_server()
        body = self.body(True)
        status, _, fenced = self.request('POST', FENCE, self.fence_body(body), self.write)
        self.assertEqual(status, 409, fenced)
        self.assertEqual(fenced['write']['status'], 'fenced')
        self.assertEqual(fenced['write']['request'], {'enabled': True, 'port': self.port})
        self.assertEqual(self.registry.writes, 0)
        self.assertIsNone(self.registry.entry)
        self.assertEqual(self.ledger(body['request_key']), (0, 1, 0, 0))

        status, _, late = self.request('POST', AUTOSTART, body, self.write)
        self.assertEqual(status, 409, late)
        self.assertEqual(late['write']['status'], 'fenced')
        self.assertEqual(self.registry.writes, 0)
        status, _, mismatch = self.request('POST', AUTOSTART, {**body, 'enabled': False}, self.write)
        self.assertEqual(status, 400, mismatch)
        status, _, refence = self.request('POST', FENCE, self.fence_body(body), self.write)
        self.assertEqual(status, 409, refence)
        self.assertEqual(refence['write']['created_at'], fenced['write']['created_at'])
        self.assertEqual(self.ledger(body['request_key']), (0, 1, 0, 0))

        retry = self.body(True, retry_of=body['request_key'])
        status, _, retried = self.request('POST', AUTOSTART, retry, self.write)
        self.assertEqual(status, 200, retried)
        self.assertEqual(retried['write']['status'], 'accepted')
        self.assertEqual(retried['write']['retry_of'], body['request_key'])
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(retry['request_key']), (1, 0, 1, 1))

        # Only one retry may claim the fenced request.
        second = self.body(True, retry_of=body['request_key'])
        status, _, blocked = self.request('POST', AUTOSTART, second, self.write)
        self.assertEqual(status, 400, blocked)
        self.assertEqual(self.registry.writes, 1)
        self.assertEqual(self.ledger(second['request_key']), (0, 0, 0, 1))

        # Re-fencing the accepted retry must echo its retry linkage to be verified.
        status, _, unverified = self.request('POST', FENCE, self.fence_body(retry), self.write)
        self.assertEqual(status, 400, unverified)
        status, _, refenced = self.request('POST', FENCE,
                                           self.fence_body(retry, retry_of=body['request_key']), self.write)
        self.assertEqual(status, 200, refenced)
        self.assertEqual(refenced['write']['status'], 'accepted')
        self.assertEqual(self.ledger(retry['request_key']), (1, 0, 1, 1))
        self.assertEqual(self.registry.writes, 1)

        # A foreign startup entry is never overwritten, even through the journal.
        self.registry.exists = True
        self.registry.entry = ('other command', self.registry.REG_SZ)
        foreign = self.body(True)
        status, _, conflict = self.request('POST', AUTOSTART, foreign, self.write)
        self.assertEqual(status, 400, conflict)
        self.assertEqual(conflict['error'], '已有其他启动配置，未覆盖或删除')
        self.assertEqual(self.registry.entry[0], 'other command')
        self.assertEqual(self.registry.writes, 1)

    def race_round(self, body, fence):
        start = threading.Barrier(3)
        outcome = {}

        def run(index, method, path, payload):
            start.wait()
            outcome[index] = self.request(method, path, payload, self.write)

        threads = [threading.Thread(target=run, args=(index, 'POST', route, payload))
                   for index, (route, payload) in enumerate(((AUTOSTART, body), (FENCE, fence)))]
        for thread in threads:
            thread.start()
        start.wait()
        for thread in threads:
            thread.join(timeout=30)
            self.assertFalse(thread.is_alive())
        return [outcome[0], outcome[1]]

    def test_submit_and_fence_race_yields_exactly_one_terminal_outcome(self):
        self.start_server()
        for _ in range(6):
            self.registry.entry = None
            self.registry.exists = False
            self.registry.writes = 0
            body = self.body(True)
            results = self.race_round(body, self.fence_body(body))
            for status, _, payload in results:
                self.assertIn(status, (200, 409), payload)
                self.assertIn(payload['write']['status'], ('accepted', 'fenced'), payload)
            requests, fences, retries, _ = self.ledger(body['request_key'])
            self.assertIn((requests, fences), ((1, 0), (0, 1)), results)
            self.assertEqual(retries, 0)
            status, _, queried = self.request('GET', self.status_query(body), headers=self.read)
            self.assertEqual(status, 200, queried)
            if requests:
                self.assertEqual(queried['write']['status'], 'accepted')
                self.assertEqual(self.registry.writes, 1)
                self.assertIsNotNone(self.registry.entry)
                self.assertEqual(sorted(payload['write']['status'] for _, _, payload in results),
                                 ['accepted', 'accepted'])
            else:
                self.assertEqual(queried['write']['status'], 'fenced')
                self.assertEqual(self.registry.writes, 0)
                self.assertIsNone(self.registry.entry)
                self.assertTrue(all(payload['write']['status'] == 'fenced' for _, _, payload in results))


if __name__ == '__main__':
    unittest.main()
