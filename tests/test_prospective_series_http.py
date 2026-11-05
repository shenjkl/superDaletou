from copy import deepcopy
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
import http.client
import hashlib
import json
import sqlite3
import threading
import unittest
import uuid
from unittest.mock import patch

from dlt.candidates import _canonical
from dlt.prospective_closure_writes import digest as closure_digest
import test_prospective_series as series_fixtures
import test_source_correction_http as http_fixtures


class SeriesHttpTests(unittest.TestCase):
    setUp = series_fixtures.SeriesTests.setUp
    _db = series_fixtures.SeriesTests._db
    review = series_fixtures.SeriesTests.review
    start_server = http_fixtures.SourceCorrectionHttpTests.start_server

    @staticmethod
    def stop_server(server, thread):
        for action in (server.shutdown, server.server_close, server.jobs.stop, server.backtests.stop):
            try:
                action()
            except OSError:
                pass
        if thread is not None:
            thread.join(timeout=5)

    def make_server(self, port=0):
        from dlt.app import LocalServer
        with patch('dlt.recovery._require_private_acl'):
            server = LocalServer(port, self.path)
        server.experiments = self.repo
        server.daemon_threads = False
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: self.stop_server(server, thread))

        def request(method, path, body=None, headers=None):
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=15)
            try:
                conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers or {})
                response = conn.getresponse()
                return response.status, {k.lower(): v for k, v in response.getheaders()}, json.loads(response.read())
            finally:
                conn.close()

        _, headers, session = request('GET', '/api/session')
        cookie = headers['set-cookie'].split(';')[0]
        read = {'Cookie': cookie}
        write = {**read, 'Origin': server.origin, 'X-DLT-CSRF': session['csrf'], 'Content-Type': 'application/json'}
        return request, read, write, server, thread

    def series_status(self, request, read, key):
        status, _, response = request('GET', f'/api/experiment-series/write-status?key={key}', headers=read)
        self.assertEqual(status, 200, response)
        return response['write']

    def series_rows(self, path, key):
        with closing(sqlite3.connect(path)) as db:
            return db.execute('SELECT count(*) FROM experiment_series WHERE series_key=?', (key,)).fetchone()[0]

    def test_series_creation_recovers_after_response_loss_fence_and_restart(self):
        from dlt.app import Handler
        lost_key = str(uuid.uuid4())
        lost_body = {'series_key': lost_key, 'manifest': deepcopy(self.manifest)}
        request, read, write, server, thread = self.make_server()
        self.addCleanup(lambda: self.stop_server(server, thread))

        self.assertEqual(request('GET', '/api/experiment-series/write-status')[0], 401)
        self.assertEqual(request('GET', '/api/experiment-series/write-status?key=not-a-uuid',
                                 headers=read)[0], 400)
        self.assertEqual(self.series_status(request, read, lost_key)['status'], 'unknown')
        self.assertEqual(request('POST', '/api/experiment-series', lost_body,
                                 {**write, 'Origin': 'https://attacker.invalid'})[0], 403)
        self.assertEqual(request('POST', '/api/experiment-series', {'manifest': lost_body['manifest']}, write)[0], 400)

        status, _, created = request('POST', '/api/experiment-series', lost_body, write)
        self.assertEqual(status, 200, created)
        self.assertEqual(created['write']['status'], 'committed')
        self.assertEqual(created['write']['retry_of'], None)
        self.assertEqual(created['series']['manifest']['observation_issues'], self.manifest['observation_issues'])
        self.assertEqual(self.series_rows(self.path, lost_key), 1)

        # A committed creation whose success response never reaches the browser.
        committed, release = threading.Event(), threading.Event()
        errors = []
        original_json = Handler._json

        def drop(handler, response_status, data, **kwargs):
            if (handler.path.split('?', 1)[0] == '/api/experiment-series' and response_status == 200
                    and data.get('write', {}).get('request_key') == lost_key):
                committed.set()
                if not release.wait(timeout=15):
                    raise TimeoutError('series creation test did not release the dropped response')
                handler.connection.close()
                return
            return original_json(handler, response_status, data, **kwargs)

        def submit():
            try:
                request('POST', '/api/experiment-series',
                        {'series_key': lost_key, 'manifest': deepcopy(self.manifest)}, write)
            except Exception as exc:
                errors.append(exc)

        with patch.object(Handler, '_json', drop):
            worker = threading.Thread(target=submit)
            worker.start()
            try:
                self.assertTrue(committed.wait(timeout=15), 'series creation did not commit before response loss')
            finally:
                release.set()
                worker.join(timeout=15)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(errors), 1, errors)
        self.assertIsInstance(errors[0], (http.client.RemoteDisconnected, ConnectionError, OSError), errors)

        receipt = self.series_status(request, read, lost_key)
        self.assertEqual((receipt['status'], receipt['request_key']), ('committed', lost_key))
        self.assertEqual(receipt['request']['observation_issues'], self.manifest['observation_issues'])

        # Same key and same protocol replays the original receipt without a second series row.
        status, _, replay = request('POST', '/api/experiment-series', lost_body, write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['series']['manifest'], created['series']['manifest'])

        # Same key with a different protocol is refused and leaves the original record intact.
        changed = deepcopy(self.manifest)
        changed['hypothesis'] = changed['hypothesis'] + '（已改写）'
        status, _, conflict = request('POST', '/api/experiment-series', {'series_key': lost_key, 'manifest': changed},
                                       write)
        self.assertEqual(status, 400, conflict)
        self.assertEqual(self.series_rows(self.path, lost_key), 1)
        self.assertEqual(self.series_status(request, read, lost_key)['result']['manifest']['hypothesis'],
                         created['series']['manifest']['hypothesis'])

        # Fencing an unknown creation request blocks the late submission permanently.
        fenced_key = str(uuid.uuid4())
        fenced_body = {'series_key': fenced_key, 'manifest': deepcopy(self.manifest)}
        fence_request = {'request_key': fenced_key, 'manifest': deepcopy(self.manifest)}
        status, _, fence = request('POST', '/api/experiment-series/fence', fence_request, write)
        self.assertEqual(status, 409, fence)
        self.assertEqual((fence['write']['status'], fence['write']['request_key']), ('fenced', fenced_key))
        status, _, late = request('POST', '/api/experiment-series', fenced_body, write)
        self.assertEqual(status, 400, late)
        self.assertEqual(self.series_rows(self.path, fenced_key), 0)
        self.assertEqual(self.series_status(request, read, fenced_key)['status'], 'fenced')

        # Exactly one direct same-content retry may follow the fence.
        retry_key = str(uuid.uuid4())
        status, _, retried = request('POST', '/api/experiment-series',
                                     {**fenced_body, 'series_key': retry_key, 'retry_of': fenced_key}, write)
        self.assertEqual(status, 200, retried)
        retry_receipt = self.series_status(request, read, retry_key)
        self.assertEqual((retry_receipt['status'], retry_receipt['retry_of']), ('committed', fenced_key))
        self.assertEqual(self.series_rows(self.path, retry_key), 1)
        second_retry = str(uuid.uuid4())
        status, _, blocked = request('POST', '/api/experiment-series',
                                     {**fenced_body, 'series_key': second_retry, 'retry_of': fenced_key}, write)
        self.assertEqual(status, 400, blocked)
        self.assertEqual(self.series_status(request, read, second_retry)['status'], 'unknown')
        self.assertEqual(self.series_rows(self.path, second_retry), 0)

        # A retry must reference a fenced original, never an unknown or committed request.
        stranger = str(uuid.uuid4())
        status, _, bad_link = request('POST', '/api/experiment-series',
                                      {**fenced_body, 'series_key': stranger, 'retry_of': lost_key}, write)
        self.assertEqual(status, 400, bad_link)
        self.assertEqual(self.series_rows(self.path, stranger), 0)

        # Restart the service object on the same port and database, with a fresh session.
        port = server.server_port
        self.stop_server(server, thread)
        request, read, write, server2, thread2 = self.make_server(port)
        self.addCleanup(lambda: self.stop_server(server2, thread2))
        self.assertEqual(server2.server_port, port)
        self.assertEqual(self.series_status(request, read, lost_key)['status'], 'committed')
        self.assertEqual(self.series_status(request, read, fenced_key)['status'], 'fenced')
        self.assertEqual(self.series_status(request, read, retry_key)['status'], 'committed')
        status, _, after_restart = request('POST', '/api/experiment-series', lost_body, write)
        self.assertEqual(status, 200, after_restart)
        self.assertEqual(self.series_rows(self.path, lost_key), 1)

        # Creation and fence contending for one fresh key settle on a single terminal state.
        race_key = str(uuid.uuid4())
        race_body = {'series_key': race_key, 'manifest': deepcopy(self.manifest)}
        race_fence = {'request_key': race_key, 'manifest': deepcopy(self.manifest)}
        start = threading.Barrier(2)

        def submit_race():
            start.wait()
            return request('POST', '/api/experiment-series', race_body, write)

        def fence_race():
            start.wait()
            return request('POST', '/api/experiment-series/fence', race_fence, write)

        with ThreadPoolExecutor(max_workers=2) as pool:
            submit_future, fence_future = pool.submit(submit_race), pool.submit(fence_race)
            submit_status, _, submit_result = submit_future.result(timeout=20)
            fence_status, _, fence_result = fence_future.result(timeout=20)
        final = self.series_status(request, read, race_key)
        rows = self.series_rows(self.path, race_key)
        if final['status'] == 'committed':
            self.assertEqual(submit_status, 200, submit_result)
            self.assertEqual((fence_status, fence_result['write']['status']), (200, 'committed'))
            self.assertEqual(rows, 1)
        else:
            self.assertEqual(final['status'], 'fenced')
            self.assertEqual((fence_status, fence_result['write']['status']), (409, 'fenced'))
            self.assertIn(submit_status, (400, 409), submit_result)
            self.assertEqual(rows, 0)

        status, _, check = request('GET', '/api/integrity', headers=read)
        self.assertEqual(status, 200)
        self.assertEqual(check['check']['status'], 'passed', check['check'])

    def test_create_register_close_and_exact_seed_over_http(self):
        manifest = deepcopy(self.manifest)
        manifest['seeds']['26018']['b'] = str(2**64-1)
        request, read, write = self.start_server()
        body = {'series_key': series_fixtures.SERIES_KEY, 'manifest': manifest}
        self.assertEqual(request('GET', '/api/experiment-series')[0], 401)
        self.assertEqual(request('POST', '/api/experiment-series', json.dumps(body),
                                 {**write, 'X-DLT-CSRF': '00000000-0000-4000-8000-000000000008'})[0], 403)
        unsafe = deepcopy(body); unsafe['manifest']['seeds']['26018']['b'] = 2**64-1
        self.assertEqual(request('POST', '/api/experiment-series', json.dumps(unsafe), write)[0], 400)
        self.assertEqual(request('POST', '/api/experiment-series', json.dumps(body), write)[0], 400)
        body['manifest']['seeds']['26018']['b'] = str(2**32-1)
        status, _, result = request('POST', '/api/experiment-series', json.dumps(body), write)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['series']['manifest']['seeds']['26018']['b'], 2**32-1)
        period = {'series_key': None, 'request_key': 'bad', 'protocol': self.protocol}
        self.assertEqual(request('POST', '/api/experiment-series/periods', json.dumps(period), write)[0], 400)
        period.update(series_key=series_fixtures.SERIES_KEY, request_key='period-1')
        status, _, result = request('POST', '/api/experiments/prepare', json.dumps(period), write)
        self.assertEqual(status, 200, result)
        period['require_intent'] = True
        status, _, result = request('POST', '/api/experiment-series/periods', json.dumps(period), write)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['write']['status'], 'committed')
        series_key = series_fixtures.SERIES_KEY
        _, _, listing = request('GET', f'/api/experiment-series?key={series_key}', headers=read)
        self.assertEqual(listing['series']['periods'], [{'issue': '26017', 'experiment_key': 'period-1'}])
        self.assertEqual(request('GET', f'/api/experiment-series/report?key={series_key}')[0], 401)
        status, _, payload = request('GET', f'/api/experiment-series/report?key={series_key}', headers=read)
        self.assertEqual(status, 200)
        self.assertEqual((payload['report']['planned'], payload['report']['valid']), (2, 0))
        self.assertIsNone(payload['report']['mean_difference_fraction'])
        self.assertEqual(request('GET', '/api/experiment-series/report?key=missing', headers=read)[0], 404)
        close_request = {'object_key': series_key, 'reason': 'done'}
        close_key = 'close-series-lost-response'
        close_sha = closure_digest('series_close', close_request)
        close_body = {**close_request, 'request_key': close_key, 'request_sha256': close_sha}
        from dlt.app import Handler
        response_ready = threading.Event()
        release_response = threading.Event()
        errors = []
        original_json = Handler._json

        def lose_committed_series_close(handler, response_status, data, **kwargs):
            if (handler.path == '/api/experiment-series/close' and response_status == 200
                    and data.get('write', {}).get('status') == 'accepted'):
                response_ready.set()
                if not release_response.wait(timeout=10):
                    raise TimeoutError('series close test did not release the response drop')
                handler.connection.close()
                return
            return original_json(handler, response_status, data, **kwargs)

        def close_and_lose_response():
            try:
                request('POST', '/api/experiment-series/close', json.dumps(close_body), write)
            except Exception as exc:
                errors.append(exc)

        with patch.object(Handler, '_json', lose_committed_series_close):
            closer = threading.Thread(target=close_and_lose_response)
            closer.start()
            try:
                self.assertTrue(response_ready.wait(timeout=10), 'series close did not reach its accepted response')
                status, _, state = request(
                    'GET', '/api/prospective-closure-writes?request_key='+close_key+
                    '&operation=series_close&request_sha256='+close_sha, headers=read)
                self.assertEqual(status, 200, state)
                self.assertEqual(state['write']['status'], 'accepted')
                self.assertEqual(state['write']['result']['reason'], 'done')
                with closing(sqlite3.connect(self.path)) as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM series_closures WHERE series_key=?',
                                                 (series_key,)).fetchone()[0], 1)
            finally:
                release_response.set()
                closer.join(timeout=10)
            self.assertFalse(closer.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], (http.client.RemoteDisconnected, ConnectionError, OSError))
        status, _, replay = request('POST', '/api/experiment-series/close', json.dumps(close_body), write)
        self.assertEqual(status, 200, replay)
        self.assertEqual(replay['write']['status'], 'accepted')
        status, _, state = request(
            'GET', '/api/prospective-closure-writes?request_key='+close_key+
            '&operation=series_close&request_sha256='+close_sha, headers=read)
        self.assertEqual((status, state['write']['status']), (200, 'accepted'))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM series_closures WHERE series_key=?',
                                        (series_key,)).fetchone()[0], 1)
        self.assertEqual(request('POST', '/api/experiment-series/periods', json.dumps(period), write)[0], 200)

        # Race a second series close against its atomic fence.
        race_key = str(uuid.uuid4())
        self.series.create(race_key, deepcopy(self.manifest))
        race_close_request = {'object_key': race_key, 'reason': 'race'}
        race_request_key = 'close-series-fence-race'
        race_sha = closure_digest('series_close', race_close_request)
        race_body = {**race_close_request, 'request_key': race_request_key, 'request_sha256': race_sha}
        start = threading.Barrier(3)

        def submit_close():
            start.wait()
            return request('POST', '/api/experiment-series/close', json.dumps(race_body), write)

        def submit_fence():
            start.wait()
            return request('POST', '/api/prospective-closure-writes/fence', json.dumps({
                'request_key': race_request_key, 'operation': 'series_close',
                'request': race_close_request, 'request_sha256': race_sha}), write)

        with ThreadPoolExecutor(max_workers=2) as pool:
            close_future = pool.submit(submit_close)
            fence_future = pool.submit(submit_fence)
            start.wait()
            close_status, _, close_result = close_future.result(timeout=15)
            fence_status, _, fence_result = fence_future.result(timeout=15)
        status, _, final = request(
            'GET', '/api/prospective-closure-writes?request_key='+race_request_key+
            '&operation=series_close&request_sha256='+race_sha, headers=read)
        self.assertEqual(status, 200, final)
        final_status = final['write']['status']
        fence_write_status = fence_result['write']['status']
        with closing(sqlite3.connect(self.path)) as db:
            close_count = db.execute('SELECT count(*) FROM series_closures WHERE series_key=?',
                                     (race_key,)).fetchone()[0]
        if final_status == 'accepted':
            self.assertEqual(close_status, 200, close_result)
            self.assertEqual(close_result['write']['status'], 'accepted')
            self.assertEqual((fence_status, fence_write_status), (200, 'accepted'))
            self.assertEqual(close_count, 1)
        else:
            self.assertEqual(final_status, 'fenced')
            self.assertEqual(close_status, 409, close_result)
            self.assertEqual((fence_status, fence_write_status), (409, 'fenced'))
            self.assertEqual(close_count, 0)

    def test_legacy_oversized_seed_is_exactly_readable_over_http(self):
        series_key = series_fixtures.LEGACY_SERIES_KEY
        original_manifest = deepcopy(self.manifest)
        content = self.series.create(series_key, original_manifest)
        content['manifest']['seeds']['26018']['b'] = 2**64-1
        raw = _canonical(content)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('DROP TRIGGER experiment_series_no_update')
            db.execute('UPDATE experiment_series SET content_json=?,content_sha256=? WHERE series_key=?',
                       (raw, hashlib.sha256(raw).hexdigest(), series_key))
            db.execute("CREATE TRIGGER experiment_series_no_update BEFORE UPDATE ON experiment_series BEGIN SELECT RAISE(ABORT, 'immutable experiment series'); END")
        request, read, write = self.start_server()
        status, _, response = request('GET', f'/api/experiment-series?key={series_key}', headers=read)
        self.assertEqual(status, 200)
        self.assertEqual(response['series']['unsupported_seed_issues'], ['26018'])
        self.assertEqual(response['series']['content']['manifest']['seeds']['26018']['b'], str(2**64-1))


if __name__ == '__main__':
    unittest.main()
