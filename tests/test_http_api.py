import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.request import Request, urlopen

from dlt.app import DltServer


class HttpApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / 'test.sqlite3'
        self.server = DltServer(0, self.db_path)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = self.server.origin

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def _get(self, path):
        with urlopen(f'{self.base}{path}', timeout=10) as r:
            return r.status, r.headers.get('Content-Type'), r.read()

    def _post(self, path, payload):
        req = Request(
            f'{self.base}{path}',
            data=json.dumps(payload).encode('utf-8'),
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        with urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read().decode('utf-8'))

    def test_static_and_full_api_flow(self):
        # 1. Static web assets served cleanly
        for asset in ('/', '/styles.css', '/js/app.js', '/js/analytics.js', '/js/generator.js', '/js/backtest.js', '/js/plans.js'):
            status, _, data = self._get(asset)
            self.assertEqual(status, 200)
            self.assertGreater(len(data), 100)

        # 2. Health & analytics
        status, _, raw = self._get('/api/health')
        self.assertEqual(status, 200)
        health = json.loads(raw)
        self.assertTrue(health['ok'])
        self.assertGreaterEqual(health['total_draws'], 2900)

        status, _, raw = self._get('/api/issue-schedule?issue=26125')
        self.assertEqual(status, 200)
        sch = json.loads(raw)
        self.assertEqual(sch['formatted_date'], '2026年11月2日')

        status, _, raw = self._get('/api/analytics?window=100')
        self.assertEqual(status, 200)
        analytics = json.loads(raw)
        self.assertEqual(analytics['window'], 100)

        # 3. Generate wheel portfolio + probabilities
        status, gen = self._post('/api/generate', {
            'strategy': 'balanced',
            'structure': 'wheel',
            'budget_yuan': 200,
            'front_count': 8,
            'back_count': 3,
            'guarantee': 4,
            'eval_samples': 3000,
        })
        self.assertEqual(status, 200)
        tickets = gen['candidate']['tickets']
        self.assertGreater(len(tickets), 0)
        self.assertIn('p_any_prize_pct', gen['candidate']['metrics'])

        # 4. Save plan -> list -> settle -> delete
        status, saved = self._post('/api/plans', {
            'name': 'API测试方案',
            'target_issue': '26123',
            'strategy': 'balanced',
            'structure': 'wheel',
            'additional': False,
            'cost_yuan': gen['candidate']['meta']['cost_yuan'],
            'tickets': tickets,
        })
        self.assertEqual(status, 200)
        self.assertIsNotNone(saved['settlement'])

        status, _, raw = self._get('/api/plans')
        self.assertEqual(len(json.loads(raw)['plans']), 1)

        status, deleted = self._post('/api/plans/delete', {'id': saved['id']})
        self.assertTrue(deleted['deleted'])

        # 5. Backtest
        status, bt = self._post('/api/backtest', {
            'strategy': 'balanced',
            'structure': 'singles',
            'budget_yuan': 20,
            'test_periods': 10,
            'window': 60,
        })
        self.assertEqual(status, 200)
        self.assertEqual(bt['summary']['completed_periods'], 10)
