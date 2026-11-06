"""AC11: a retried job is a new run that names the original and keeps the original failure log."""
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from dlt.app import LocalServer
from dlt.backtest_jobs import BacktestJobs
from dlt.model_repository import ModelRepository
from dlt.models import ALGORITHM_VERSION, FEATURE_SCHEMA_VERSION, PREPROCESSING_VERSION
from dlt.snapshots import SnapshotStore
from dlt.training_jobs import JobError, TrainingJobs
from test_backtest import protocol, source_data

CRASH = [sys.executable, '-c',
         'import sys; sys.stderr.buffer.write(b"WORKER CRASHED BEFORE PUBLICATION"); raise SystemExit(7)']
HANG = [sys.executable, '-c', 'import time; time.sleep(20)']
TRAINING_WORKER = [sys.executable, '-m', 'dlt.training_worker']
BACKTEST_WORKER = [sys.executable, '-m', 'dlt.backtest_worker']


class TrainingRetryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / '研究.sqlite3'
        self.snapshot = SnapshotStore(self.path).import_official(json.dumps(source_data()).encode(), 'fixture',
                                                                '2026-02-01T12:00:00+08:00')['snapshot_id']
        self.config = {'method': 'tree', 'window': 3, 'train_end': '26014', 'cutoff': '26020',
                       'availability_mode': 'historical_reconstruction', 'snapshot_id': self.snapshot, 'seed': 42,
                       'algorithm_version': ALGORITHM_VERSION['tree'],
                       'feature_schema_version': FEATURE_SCHEMA_VERSION,
                       'preprocessing_version': PREPROCESSING_VERSION['tree'],
                       'parameters': {'max_depth': 2, 'min_leaf': 2}}
        self.args = {'name': '树模型研究', 'config': self.config, 'first_issue': '26001', 'timeout': 15}
        self.jobs = TrainingJobs(self.path)
        self.jobs.initialize()
        self.addCleanup(self.jobs.stop)

    def wait_terminal(self, key):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            job = self.jobs.get(key)
            if job['status'] != 'running':
                return job
            time.sleep(.05)
        self.fail('training did not reach a terminal state')

    def wait_process(self, key):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            with self.jobs.lock:
                if key in self.jobs.processes:
                    return
            time.sleep(.02)
        self.fail('the training worker never started')

    def crash_a_job(self, key):
        self.jobs.worker_command = CRASH
        self.jobs.submit(key, **self.args)
        failed = self.wait_terminal(key)
        self.jobs.worker_command = TRAINING_WORKER
        self.assertEqual(failed['status'], 'failed', failed.get('error'))
        self.assertIn('WORKER CRASHED BEFORE PUBLICATION', failed['error'])
        self.assertIsNone(failed['artifact_id'])
        return failed

    def test_failed_training_retry_links_the_new_run_and_keeps_the_failure_log(self):
        failed = self.crash_a_job('job-original')
        self.jobs.submit('job-retry', retry_of='job-original', **self.args)
        retried = self.wait_terminal('job-retry')
        self.assertEqual(retried['status'], 'complete', retried.get('error'))
        self.assertEqual(retried['request']['retry_of'], 'job-original')
        self.assertEqual(ModelRepository(self.path).get(retried['artifact_id'])['config'], self.config)
        retained = self.jobs.get('job-original')
        self.assertEqual(retained['status'], 'failed')
        self.assertEqual(retained['error'], failed['error'])
        self.assertEqual(retained['finished_at'], failed['finished_at'])
        self.assertIsNone(retained['artifact_id'])
        self.assertEqual({job['request_key'] for job in self.jobs.list()}, {'job-original', 'job-retry'})

    def test_only_a_failed_or_cancelled_original_may_be_linked(self):
        with self.assertRaisesRegex(JobError, '关联的原训练任务不存在'):
            self.jobs.submit('job-unknown', retry_of='job-missing', **self.args)
        self.jobs.worker_command = HANG
        self.jobs.submit('job-running', **self.args)
        self.wait_process('job-running')
        with self.assertRaisesRegex(JobError, '只有失败或已取消的训练任务可以关联重试'):
            self.jobs.submit('job-too-early', retry_of='job-running', **self.args)
        self.assertEqual(self.jobs.cancel('job-running', 'cancel-running')['target_status'], 'cancelled')
        self.assertEqual(self.wait_terminal('job-running')['status'], 'cancelled')
        self.jobs.worker_command = TRAINING_WORKER
        self.jobs.submit('job-success', **self.args)
        self.assertEqual(self.wait_terminal('job-success')['status'], 'complete')
        with self.assertRaisesRegex(JobError, '只有失败或已取消的训练任务可以关联重试'):
            self.jobs.submit('job-retry-of-complete', retry_of='job-success', **self.args)
        for bad in (123, '', '   ', 'x' * 129):
            with self.subTest(retry_of=bad), self.assertRaisesRegex(JobError, '原训练任务标识无效'):
                self.jobs.submit('job-bad-link', retry_of=bad, **self.args)
        self.assertEqual({job['request_key'] for job in self.jobs.list()},
                         {'job-running', 'job-success'})

    def test_retry_must_reuse_the_whole_original_request(self):
        self.crash_a_job('job-drift')
        with self.assertRaisesRegex(JobError, '沿用原训练任务的完整配置'):
            self.jobs.submit('job-seed-drift', retry_of='job-drift',
                             **{**self.args, 'config': {**self.config, 'seed': 43}})
        with self.assertRaisesRegex(JobError, '沿用原训练任务的完整配置'):
            self.jobs.submit('job-name-drift', retry_of='job-drift', **{**self.args, 'name': '改名重试'})
        with self.assertRaisesRegex(JobError, '沿用原训练任务的完整配置'):
            self.jobs.submit('job-timeout-drift', retry_of='job-drift', **{**self.args, 'timeout': 14})
        for key in ('job-seed-drift', 'job-name-drift', 'job-timeout-drift'):
            with self.assertRaises(KeyError):
                self.jobs.get(key)
        self.assertEqual([job['request_key'] for job in self.jobs.list()], ['job-drift'])

    def test_cancelled_original_retries_and_the_retry_key_stays_idempotent(self):
        self.jobs.worker_command = HANG
        self.jobs.submit('job-cancelled', **self.args)
        self.wait_process('job-cancelled')
        self.assertEqual(self.jobs.cancel('job-cancelled', 'cancel-1')['target_status'], 'cancelled')
        self.assertEqual(self.wait_terminal('job-cancelled')['status'], 'cancelled')
        self.jobs.worker_command = TRAINING_WORKER
        self.jobs.submit('job-after-cancel', retry_of='job-cancelled', **self.args)
        retried = self.wait_terminal('job-after-cancel')
        self.assertEqual(retried['status'], 'complete', retried.get('error'))
        self.assertEqual(retried['request']['retry_of'], 'job-cancelled')
        self.assertIsNone(self.jobs.get('job-cancelled')['artifact_id'])
        replay = self.jobs.submit('job-after-cancel', retry_of='job-cancelled', **self.args)
        self.assertEqual((replay['request_key'], replay['status']), ('job-after-cancel', 'complete'))
        self.assertEqual(len(self.jobs.list()), 2)
        with self.assertRaisesRegex(JobError, '请求标识已用于不同配置'):
            self.jobs.submit('job-after-cancel', retry_of='job-cancelled', **{**self.args, 'name': '另一个名称'})


class BacktestRetryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'db.sqlite3'
        raw = (Path(__file__).resolve().parents[1] / 'research/data/official_page1.json').read_bytes()
        self.snapshot = SnapshotStore(self.path).import_official(raw, 'local history',
                                                                '2026-10-29T12:00:00+08:00')['snapshot_id']
        self.cfg = protocol(self.snapshot)
        self.cfg.update(targets=['26122', '26123'], replicas=['a', 'b'], history_periods=12)
        self.cfg['candidate'].update(budget_fen=400, max_tickets=10)
        self.jobs = BacktestJobs(self.path)
        self.jobs.initialize()
        self.addCleanup(self.jobs.stop)

    def wait(self, key):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            job = self.jobs.get(key)
            if job['status'] != 'running':
                return job
            time.sleep(.05)
        self.fail('backtest did not reach a terminal state')

    def test_failed_backtest_retry_links_the_new_run_and_refuses_bad_links(self):
        self.jobs.worker_command = CRASH
        self.jobs.submit('bt-original', self.cfg, 30)
        failed = self.wait('bt-original')
        self.assertEqual(failed['status'], 'failed', failed.get('error'))
        self.assertIn('WORKER CRASHED BEFORE PUBLICATION', failed['error'])
        self.jobs.worker_command = BACKTEST_WORKER
        self.jobs.submit('bt-retry', self.cfg, 30, retry_of='bt-original')
        retried = self.wait('bt-retry')
        self.assertEqual(retried['status'], 'complete', retried.get('error'))
        self.assertEqual(retried['request']['retry_of'], 'bt-original')
        self.assertEqual(retried['result']['report']['planned_periods'], 2)
        retained = self.jobs.get('bt-original')
        self.assertEqual((retained['status'], retained['error']), ('failed', failed['error']))
        self.assertEqual({job['request_key'] for job in self.jobs.list()}, {'bt-original', 'bt-retry'})
        for bad, reason in (('bt-missing', '关联的原回测任务不存在'),
                            ('bt-retry', '只有失败或已取消的回测任务可以关联重试')):
            with self.subTest(retry_of=bad), self.assertRaisesRegex(JobError, reason):
                self.jobs.submit('bt-refused-' + bad, self.cfg, 30, retry_of=bad)
        with self.assertRaisesRegex(JobError, '沿用原回测任务的完整配置'):
            self.jobs.submit('bt-timeout-drift', self.cfg, 29, retry_of='bt-original')
        with self.assertRaisesRegex(JobError, '沿用原回测任务的完整配置'):
            self.jobs.submit('bt-config-drift', {**self.cfg, 'replicas': ['a', 'b', 'c']}, 30, retry_of='bt-original')
        for bad in (123, '', '   ', 'x' * 129):
            with self.subTest(retry_of=bad), self.assertRaisesRegex(JobError, '原回测任务标识无效'):
                self.jobs.submit('bt-bad-link', self.cfg, 30, retry_of=bad)
        self.assertEqual({job['request_key'] for job in self.jobs.list()}, {'bt-original', 'bt-retry'})


class JobRetryHttpTests(unittest.TestCase):
    def setUp(self):
        # Server start-up inspects private-directory ACLs, which the managed sandbox cannot query.
        self.acl_patch = patch('dlt.recovery._require_private_acl')
        self.acl_patch.start()
        self.addCleanup(self.acl_patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'research.sqlite3'
        self.server = LocalServer(0, self.path)
        self.server.daemon_threads = False
        self.server.jobs.recover_interrupted()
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
        self.thread.join(timeout=3)

    def request(self, method, path, *, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=20)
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

    def read_job(self, key):
        status, _, payload = self.request('GET', '/api/jobs?key=' + key, headers={'Cookie': self.cookie})
        self.assertEqual(status, 200, payload)
        return json.loads(payload)['job']

    def wait_job(self, key):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            job = self.read_job(key)
            if job['status'] != 'running':
                return job
            time.sleep(.1)
        self.fail('training job stayed running over HTTP')

    def test_http_retry_associates_the_failure_and_refuses_invalid_links(self):
        snapshot = SnapshotStore(self.path).import_official(json.dumps(source_data()).encode(), 'fixture',
                                                            '2026-02-01T12:00:00+08:00')['snapshot_id']
        config = {'method': 'tree', 'window': 3, 'train_end': '26014', 'cutoff': '26020',
                  'availability_mode': 'historical_reconstruction', 'snapshot_id': snapshot, 'seed': 42,
                  'algorithm_version': ALGORITHM_VERSION['tree'],
                  'feature_schema_version': FEATURE_SCHEMA_VERSION,
                  'preprocessing_version': PREPROCESSING_VERSION['tree'],
                  'parameters': {'max_depth': 2, 'min_leaf': 2}}
        base = {'name': 'HTTP 训练重试', 'config': config, 'first_issue': '26001', 'timeout': 15}
        self.assertEqual(self.request('GET', '/api/jobs')[0], 401)
        self.server.jobs.worker_command = CRASH
        status, _, payload = self.write('/api/jobs', {**base, 'request_key': 'http-original'})
        self.assertEqual(status, 200, payload)
        failed = self.wait_job('http-original')
        self.assertEqual(failed['status'], 'failed', failed.get('error'))
        self.assertIn('WORKER CRASHED BEFORE PUBLICATION', failed['error'])
        self.server.jobs.worker_command = TRAINING_WORKER
        status, _, payload = self.write('/api/jobs', {**base, 'request_key': 'http-retry',
                                                      'retry_of': 'http-original'})
        self.assertEqual(status, 200, payload)
        retried = self.wait_job('http-retry')
        self.assertEqual(retried['status'], 'complete', retried.get('error'))
        self.assertEqual(retried['request']['retry_of'], 'http-original')
        self.assertEqual((retried['artifact_status'], retried['artifact_reason']), ('ready', None))
        retained = self.read_job('http-original')
        self.assertEqual((retained['status'], retained['error'], retained['finished_at']),
                         ('failed', failed['error'], failed['finished_at']))
        self.assertIsNone(retained['artifact_id'])
        replay = self.write('/api/jobs', {**base, 'request_key': 'http-retry', 'retry_of': 'http-original'})
        self.assertEqual((replay[0], json.loads(replay[2])['status']), (200, 'complete'))
        for suffix, changes, reason in (
                ('missing', {'retry_of': 'http-nope'}, '关联的原训练任务不存在'),
                ('success', {'retry_of': 'http-retry'}, '只有失败或已取消的训练任务可以关联重试'),
                ('drift', {'retry_of': 'http-original', 'name': '改了名称'}, '沿用原训练任务的完整配置'),
                ('blank', {'retry_of': '  '}, '原训练任务标识无效')):
            status, _, payload = self.write('/api/jobs', {**base, 'request_key': 'http-refused-' + suffix, **changes})
            self.assertEqual(status, 400, (changes, payload))
            self.assertIn(reason, json.loads(payload)['error'], changes)
            self.assertEqual(self.request('GET', '/api/jobs?key=http-refused-' + suffix,
                                          headers={'Cookie': self.cookie})[0], 404)
        status, _, payload = self.request('GET', '/api/jobs', headers={'Cookie': self.cookie})
        self.assertEqual(status, 200)
        listed = json.loads(payload)['jobs']
        self.assertEqual({job['request_key'] for job in listed}, {'http-original', 'http-retry'})
        self.assertEqual({job['status'] for job in listed}, {'failed', 'complete'})
        status, _, payload = self.request('GET', '/api/integrity', headers={'Cookie': self.cookie})
        self.assertEqual((status, json.loads(payload)['check']['status']), (200, 'passed'))


if __name__ == '__main__':
    unittest.main()
