"""A really killed update worker is recovered exactly once (AC47).

An update worker child process is terminated mid-run while an earlier
committed update already exists. After the real lease expiry, two surviving
workers claim the recovery at the same time; exactly one may execute it, the
killed run stays interrupted (never reported as success), and the snapshot
history is not duplicated across the recoveries.
"""
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

from dlt.recovery import protect_private_directory
from dlt.scheduler import Scheduler
from dlt.snapshots import SnapshotStore
from test_backtest import source_data
from test_scheduler import configuration


RAW = json.dumps(source_data()).encode()
EXPECTED_DRAWS = len(source_data()['value']['list'])

WORKER_SOURCE = '''import sys, time
from datetime import datetime, timezone
from pathlib import Path
from dlt.scheduler import Scheduler

database, plan_id, gate_path, payload_path = sys.argv[1:5]
gate = Path(gate_path)
payload = Path(payload_path).read_bytes()

def slow_updater(store, *, page_size, timeout_seconds, max_bytes, transaction_guard=None, **kwargs):
    # Sit inside the claimed run until the test opens the gate, then import the
    # fixture payload through the production import path.
    while not gate.exists():
        if time.monotonic() > START + 150:
            raise RuntimeError('gate never opened during the test')
        time.sleep(0.05)
    return store.import_official(payload, 'synthetic fixture',
                                 datetime.now(timezone.utc).isoformat(),
                                 transaction_guard=transaction_guard)

START = time.monotonic()
scheduler = Scheduler(database)
claim = None
while time.monotonic() < START + 45 and claim is None:
    claim = scheduler.claim(plan_id)
    if claim is None:
        time.sleep(1.0)
if claim is None:
    print('NONE', flush=True)
    raise SystemExit(0)
print(claim['run_id'], flush=True)
scheduler.execute(claim, updater=slow_updater)
print('DONE', flush=True)
'''


class SchedulerKillRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        protect_private_directory(self.tmp.name)
        self.directory = Path(self.tmp.name)
        self.path = self.directory / 'data.sqlite3'
        SnapshotStore(self.path).initialize()
        self.payload = self.directory / 'payload.json'
        self.payload.write_bytes(RAW)
        self.worker = self.directory / 'ac47-worker.py'
        self.worker.write_text(WORKER_SOURCE, encoding='utf-8')
        self.env = {**os.environ, 'PYTHONIOENCODING': 'utf-8'}
        self.workers = []
        self.addCleanup(self._reap_workers)  # runs before tmp.cleanup (LIFO)
        self.scheduler = Scheduler(self.path)
        # interval 1s, no retries, minimal timeout: the real lease is 31s.
        self.plan = self.scheduler.create_plan({**configuration(), 'interval_seconds': 1,
                                                'timeout_seconds': 1, 'retry_count': 0,
                                                'retry_wait_seconds': 1})
        self.scheduler.set_enabled(self.plan, True)

    def _reap_workers(self):
        """Fail-safe termination: a worker that outlived the test must not keep
        the database open when the temporary directory is removed."""
        for process in self.workers:
            if process.poll() is None:
                print(f'worker still alive at cleanup: pid={process.pid}', flush=True)
                process.kill()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                print(f'worker refused to die: pid={process.pid}', flush=True)
            for stream in (process.stdout, process.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass

    def spawn_worker(self, gate):
        process = subprocess.Popen([sys.executable, str(self.worker), str(self.path), self.plan,
                                    str(gate), str(self.payload)],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   cwd=self.directory, env=self.env)
        self.workers.append(process)
        return process

    @staticmethod
    def next_output(process, timeout=60):
        """Block for the worker's next stdout line (run id, NONE or DONE)."""
        import threading
        line = []
        reader = threading.Thread(target=lambda: line.append(process.stdout.readline()), daemon=True)
        reader.start()
        reader.join(timeout=timeout)
        if not line:
            raise AssertionError(f'worker output timed out (alive={process.poll() is None})')
        return line[0].decode('utf-8').strip()

    def test_killed_worker_is_recovered_once_and_published_snapshots_are_not_duplicated(self):
        # Phase A: one normal committed update.
        first_gate = self.directory / 'gate-1'
        first = self.spawn_worker(first_gate)
        first_run = self.next_output(first, timeout=30)
        self.assertTrue(first_run and first_run != 'NONE', f'the first worker never claimed: {first_run}')
        first_gate.touch()
        self.assertEqual(first_run and self.next_output(first, timeout=30), 'DONE')
        self.assertEqual(first.wait(timeout=10), 0, first.stderr.read().decode('utf-8'))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT status FROM update_runs WHERE id=?", (first_run,)).fetchone()[0],
                             'success')
            first_snapshot = db.execute("SELECT snapshot_id FROM update_runs WHERE id=?", (first_run,)).fetchone()[0]
            self.assertEqual(db.execute('SELECT COUNT(*) FROM draw_versions').fetchone()[0], EXPECTED_DRAWS)

        # Phase B: a second, mid-run worker is SIGKILLed, leaving a dangling lease.
        time.sleep(1.3)  # let the 1s interval make the plan due again
        blocked_gate = self.directory / 'gate-2'
        killed = self.spawn_worker(blocked_gate)
        killed_run = self.next_output(killed, timeout=30)
        self.assertTrue(killed_run and killed_run != 'NONE', f'the second worker never claimed: {killed_run}')
        time.sleep(0.3)  # the worker now sits inside its gated updater
        killed.kill()
        killed.wait(timeout=10)
        self.assertNotEqual(killed.returncode, 0, 'the SIGKILLed worker exited cleanly')
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT status FROM update_runs WHERE id=?", (killed_run,)).fetchone()[0],
                             'running')

        # Phase C: after the real lease expiry two surviving workers race for the
        # recovery; exactly one of them may execute it.
        recovery_gate = self.directory / 'gate-3'
        survivor_a = self.spawn_worker(recovery_gate)
        survivor_b = self.spawn_worker(recovery_gate)
        outcomes = []
        outcomes.append(self.next_output(survivor_a))
        outcomes.append(self.next_output(survivor_b))
        claims = [value for value in outcomes if value != 'NONE']
        self.assertEqual(sorted(value == 'NONE' for value in outcomes), [False, True],
                         f'both surviving workers claimed the recovery: {outcomes}')
        recovery_run = claims[0]
        loser = survivor_b if outcomes[0] != 'NONE' else survivor_a

        winner = survivor_a if outcomes[0] != 'NONE' else survivor_b
        recovery_gate.touch()
        self.assertEqual(self.next_output(winner, timeout=30), 'DONE')

        with closing(sqlite3.connect(self.path)) as db:
            runs = db.execute('SELECT id, status, error FROM update_runs ORDER BY started_at').fetchall()
            statuses = [row[1] for row in runs]
            self.assertEqual(statuses.count('success'), 2, runs)
            self.assertEqual(statuses.count('interrupted'), 1, runs)
            self.assertFalse(any(row[1] in ('running', 'failed') for row in runs), runs)
            killed_row = next(row for row in runs if row[0] == killed_run)
            self.assertEqual(killed_row[1], 'interrupted')
            self.assertEqual(killed_row[2], 'worker lease expired; recovery required')
            recovery_row = next(row for row in runs if row[0] == recovery_run)
            self.assertEqual(recovery_row[1], 'success', recovery_row)
            snapshots = [row[0] for row in db.execute(
                'SELECT snapshot_id FROM update_runs WHERE status=?', ('success',))]
            self.assertEqual(snapshots.count(first_snapshot), 2,
                             'the recovered run republished a different snapshot')
            draws = db.execute('SELECT COUNT(*) FROM draw_versions').fetchone()[0]
        self.assertEqual(draws, EXPECTED_DRAWS,
                         'the recovery duplicated published snapshot history')
        loser.wait(timeout=10)
        for process in self.workers:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)


if __name__ == '__main__':
    unittest.main()
