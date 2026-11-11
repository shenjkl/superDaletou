"""Real LocalServer socket checks for credential-bearing source originals across export routes.

AC72: a source original that contains credentials or machine paths and cannot
be safely sanitised must stay out of every research export, while the full
encrypted backup keeps it only under its explicit sensitive-original notice.
"""
import base64
from contextlib import closing
import http.client
import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from dlt.app import LocalServer
from dlt.encrypted_backup import prepare_encrypted_snapshot
from dlt.paper_replay import build_paper_replay
from dlt.recovery import protect_private_directory
import test_prospective_settlement as fixtures


PASSWORD = 'synthetic-long-test-password'
CREDENTIALS = b'PRIVATE_TOKEN=fixture_secret C:\\Users\\private\\native-file.txt'
RETENTION_COPY = '来源原文保留在本机；原样下载暂不可用，请使用本人保存的原文件核对'
ACKNOWLEDGE_COPY = '请确认加密快照包含原始资料，且口令遗失后无法恢复'


class SourceExportHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workspace = Path(__file__).resolve().parents[1]
        cls.root_directory = tempfile.TemporaryDirectory(dir=workspace)
        protect_private_directory(cls.root_directory.name)
        cls.previous_tempdir = tempfile.tempdir
        tempfile.tempdir = cls.root_directory.name

    @classmethod
    def tearDownClass(cls):
        tempfile.tempdir = cls.previous_tempdir
        cls.root_directory.cleanup()

    def setUp(self):
        # The sandbox cannot inspect temp-directory ACLs; ACL enforcement is
        # covered separately from these route-level HTTP contracts.
        self._acl_patch = patch('dlt.recovery._require_private_acl')
        self._acl_patch.start()
        self.addCleanup(self._acl_patch.stop)
        fixtures.PaperResultsTests.setUp(self)
        protect_private_directory(self.path.parent)
        self.directory = tempfile.TemporaryDirectory(dir=self.root_directory.name)
        self.addCleanup(self.directory.cleanup)
        protect_private_directory(self.directory.name)
    import_draw = fixtures.PaperResultsTests.import_draw
    review = fixtures.PaperResultsTests.review

    def test_credential_source_original_across_real_http_export_routes(self):
        sensitive_id = self.repo.record_source_review(kind='calendar',
            source_url='https://www.sporttery.cn/synthetic-test',
            document=CREDENTIALS, extracted={}, reviewer_note='synthetic', confirmed=True,
            document_name='fixture.txt')
        published = self.paper.process_one('exp', self.import_draw(self.draw))
        self.assertEqual(published['status'], 'complete')

        server = LocalServer(0, self.path)
        server.jobs.recover_interrupted(); server.backtests.recover_interrupted()
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), server.jobs.stop(),
                                 server.backtests.stop(), thread.join(timeout=3)))

        def request(method, path, body=None, headers=None):
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=30)
            try:
                conn.request(method, path, body=body, headers=headers or {})
                response = conn.getresponse()
                return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
            finally:
                conn.close()

        _, headers, raw = request('GET', '/api/session')
        cookie = headers['set-cookie'].split(';')[0]
        session = json.loads(raw)
        write_headers = {'Cookie': cookie, 'Origin': server.origin, 'X-DLT-CSRF': session['csrf'],
                         'Content-Type': 'application/json'}
        read_headers = {'Cookie': cookie}

        # The credential-bearing original is never served for download: no
        # attachment headers, an honest retention notice, and no leak of the
        # credential or the machine path in the raw response bytes.
        status, _, _ = request('GET', f'/api/source-review-document?id={sensitive_id}')
        self.assertEqual(status, 401, 'an unauthenticated request must not read source originals')
        status, headers, raw = request('GET', f'/api/source-review-document?id={sensitive_id}',
                                       headers=read_headers)
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(raw)['error'], RETENTION_COPY)
        self.assertNotIn(b'fixture_secret', raw)
        self.assertNotIn(b'Users', raw)
        self.assertNotIn(b'attachment', headers.get('content-disposition', '').encode())

        # The research replay export carries the paper settlement but no part
        # of the credential-bearing original.  The replay bound to the fixture
        # clock, exactly as the route-level unit test does.
        with patch('dlt.app.build_paper_replay',
                   side_effect=lambda path, key: build_paper_replay(path, key, clock=lambda: self.now)):
            status, _, raw = request('POST', '/api/paper-replay', json.dumps({'experiment_key': 'exp'}).encode(),
                                     write_headers)
        self.assertEqual(status, 200)
        package = base64.b64decode(json.loads(raw)['package_base64'])
        self.assertNotIn(b'fixture_secret', package)
        self.assertNotIn(b'Users', package)
        self.assertNotIn(b'native-file', package)

        # The full encrypted backup refuses to run without the explicit
        # sensitive-original acknowledgement...
        status, _, raw = request('POST', '/api/encrypted-backup',
                                 json.dumps({'password': PASSWORD, 'acknowledge': False}).encode(), write_headers)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)['error'], ACKNOWLEDGE_COPY)
        # ...and with it, the ciphertext hides the credentials while the
        # decrypted candidate still retains the exact original bytes locally.
        status, headers, raw = request('POST', '/api/encrypted-backup',
                                       json.dumps({'password': PASSWORD, 'acknowledge': True}).encode(),
                                       write_headers)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get('content-type'), 'application/octet-stream')
        self.assertIn("filename*=UTF-8''research-snapshot.dltbak", headers.get('content-disposition', ''))
        self.assertNotIn(b'fixture_secret', raw)
        self.assertNotIn(b'SQLite format 3\x00', raw)
        snapshot = Path(self.directory.name) / 'ac72-snapshot.dltbak'
        snapshot.write_bytes(raw)
        candidate = Path(self.directory.name) / 'ac72-candidate.sqlite3'
        self.assertEqual(prepare_encrypted_snapshot(snapshot, candidate, PASSWORD,
                                                    acknowledge_plaintext=True)['status'], 'prepared')
        with closing(sqlite3.connect(candidate)) as restored:
            self.assertEqual(restored.execute('SELECT document FROM reviewed_sources WHERE id=?',
                                              (sensitive_id,)).fetchone()[0], CREDENTIALS)
        # Live database unchanged: the original stays where the retention copy says it is.
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT document FROM reviewed_sources WHERE id=?',
                                        (sensitive_id,)).fetchone()[0], CREDENTIALS)


if __name__ == '__main__':
    unittest.main()
