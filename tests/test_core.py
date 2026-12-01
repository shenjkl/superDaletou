from itertools import combinations
from pathlib import Path
import tempfile
import unittest

from dlt.analytics import analyze_history
from dlt.backtester import run_rolling_backtest
from dlt.official import parse_official_payload
from dlt.optimizer import (
    OptimizationError,
    evaluate_portfolio_probabilities,
    generate_portfolio,
    passes_filters,
)
from dlt.prize_rules import payouts_from_draw, settle_tickets
from dlt.store import DltStore


class CoreModuleTests(unittest.TestCase):
    def test_prize_rules_2026_and_legacy_and_tax(self):
        # 2026 rule: 4+2 -> 501 (5000), 5+2 additional with '---' fallback -> floor(0.8*base)
        levels_2026 = [
            {'sort': 101, 'stakeAmount': '5,000,000'},
            {'sort': 201, 'stakeAmount': '---'},
            {'sort': 501, 'stakeAmount': '5,000'},
            {'sort': 901, 'stakeAmount': '5'},
        ]
        payouts, est = payouts_from_draw('26014', levels_2026)
        self.assertFalse(est)
        self.assertEqual(int(payouts['201']), 4000000)

        res = settle_tickets(
            [
                {'front': [1, 2, 3, 4, 5], 'back': [1, 2], 'additional': True, 'multiplier': 1},
                {'front': [1, 2, 3, 4, 9], 'back': [1, 2], 'additional': False, 'multiplier': 1},
            ],
            [1, 2, 3, 4, 5],
            [1, 2],
            issue='26014',
            prize_levels=levels_2026,
        )
        # 5,000,000 + 4,000,000 + 5,000 = 9,005,000 -> 20% tax = 1,801,000 -> cost 5 -> net 7,203,995
        self.assertEqual(res['gross_yuan'], 9005000.0)
        self.assertEqual(res['tax_yuan'], 1801000.0)
        self.assertEqual(res['net_yuan'], 7203995.0)
        self.assertEqual(res['winning_lines'], 2)

        # Legacy rule (< 26014): 4+2 -> 601 (3,000), 4+0 -> 901 (100)
        levels_legacy = [
            {'sort': 601, 'stakeAmount': '3,000'},
            {'sort': 901, 'stakeAmount': '100'},
        ]
        res_old = settle_tickets(
            [{'front': [1, 2, 3, 4, 10], 'back': [1, 2], 'additional': False, 'multiplier': 1}],
            [1, 2, 3, 4, 5],
            [1, 2],
            issue='26013',
            prize_levels=levels_legacy,
        )
        self.assertEqual(res_old['gross_yuan'], 3000.0)
        self.assertEqual(res_old['tax_yuan'], 0.0)

    def test_store_seed_and_auto_settle(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / 'test.sqlite3'
            store = DltStore(db_path)
            store.initialize(seed_bundled=True)
            summary = store.draw_summary()
            self.assertGreaterEqual(summary['total_draws'], 2900)
            self.assertEqual(summary['draws_with_prizes'], 200)
            self.assertEqual(summary['last_issue'], '26123')
            self.assertEqual(summary['next_draw']['issue'], '26124')
            self.assertEqual(summary['next_draw']['draw_date'], '2026-10-31')
            self.assertEqual(summary['next_draw']['weekday'], '周六')
            self.assertEqual(summary['next_draw']['draw_time'], '21:25')

            # Resolve schedule for future and drawn issues
            sch_future = store.resolve_issue_schedule('26125')
            self.assertEqual(sch_future['status'], 'estimated')
            self.assertEqual(sch_future['formatted_date'], '2026年11月2日')
            self.assertEqual(sch_future['weekday'], '周一')
            sch_past = store.resolve_issue_schedule('26123')
            self.assertEqual(sch_past['status'], 'drawn')
            self.assertEqual(sch_past['formatted_date'], '2026年10月28日')

            # Save a plan targeting 26123 (which is already drawn) -> auto-settles
            draw_26123 = store.get_draw('26123')
            plan = store.save_plan(
                name='test hit',
                target_issue='26123',
                strategy='balanced',
                structure='singles',
                additional=False,
                cost_yuan=2.0,
                tickets=[{'front': draw_26123['front'], 'back': draw_26123['back'], 'additional': False, 'multiplier': 1}],
            )
            self.assertIsNotNone(plan['settlement'])
            self.assertGreater(plan['settlement']['gross_yuan'], 1000000)

            # Save a plan for future issue 26999 -> pending until draw arrives
            future_plan = store.save_plan(
                name='future',
                target_issue='26999',
                strategy='balanced',
                structure='singles',
                additional=False,
                cost_yuan=2.0,
                tickets=[{'front': [1, 2, 3, 4, 5], 'back': [1, 2], 'additional': False, 'multiplier': 1}],
            )
            self.assertIsNone(future_plan['settlement'])
            store.upsert_draws([{
                'issue': '26999',
                'draw_date': '2026-12-01',
                'front': [1, 2, 3, 10, 11],
                'back': [1, 2],
                'prize_levels': [{'sort': 901, 'stakeAmount': '5'}, {'sort': 801, 'stakeAmount': '15'}, {'sort': 701, 'stakeAmount': '150'}],
            }])
            settled = store.settle_pending_plans()
            self.assertEqual(settled, 1)
            reloaded = store.get_plan(future_plan['id'])
            self.assertEqual(reloaded['settlement']['gross_yuan'], 150.0)

    def test_analytics_and_optimizer_structures_and_wheel_guarantee(self):
        with tempfile.TemporaryDirectory() as td:
            store = DltStore(Path(td) / 'test.sqlite3')
            store.initialize(seed_bundled=True)
            draws = store.list_draws(ascending=True)

            report = analyze_history(draws, window=100)
            self.assertEqual(report['window'], 100)
            self.assertEqual(len(report['front_stats']), 35)
            self.assertEqual(len(report['back_stats']), 12)
            self.assertIn('sum_min', report['recommended_filters'])

            # Flexible dantuo (2 front dan, 4 front drag; 1 back dan, 2 back drag -> C(4,3)*C(2,1) = 8 tickets)
            dantuo = generate_portfolio(draws, {
                'strategy': 'balanced',
                'structure': 'dantuo',
                'budget_yuan': 100,
                'front_dan': [5, 18],
                'front_drag': [1, 10, 22, 31],
                'back_dan': [3],
                'back_drag': [6, 11],
            })
            self.assertEqual(dantuo['candidate']['meta']['ticket_count'], 8)
            for t in dantuo['candidate']['tickets']:
                self.assertTrue({5, 18}.issubset(set(t['front'])))
                self.assertIn(3, t['back'])

            # Covering wheel: 9-ball front pool, guarantee 4-if-5
            wheel_pool = [2, 6, 11, 15, 19, 23, 27, 30, 34]
            wheel = generate_portfolio(draws, {
                'strategy': 'balanced',
                'structure': 'wheel',
                'budget_yuan': 500,
                'front_pool': wheel_pool,
                'back_pool': [2, 7, 11],
                'guarantee': 4,
            })
            front_lines = [set(t['front']) for t in wheel['candidate']['tickets']]
            self.assertLess(len(front_lines), 126)  # Much smaller than C(9,5)=126
            # Verify 100% 4-if-5 guarantee across all C(9,5)=126 combinations
            for target5 in combinations(wheel_pool, 5):
                tset = set(target5)
                self.assertTrue(any(len(fl & tset) >= 4 for fl in front_lines))

            # Filters work cleanly
            filtered = generate_portfolio(draws, {
                'strategy': 'hot',
                'structure': 'singles',
                'budget_yuan': 20,
                'filters': {'sum_min': 70, 'sum_max': 110, 'odd_counts': [2, 3], 'max_consecutive': 1},
            })
            self.assertEqual(len(filtered['candidate']['tickets']), 10)
            for t in filtered['candidate']['tickets']:
                self.assertTrue(passes_filters(t['front'], t['back'], {'sum_min': 70, 'sum_max': 110, 'odd_counts': [2, 3], 'max_consecutive': 1}))

            # Probability evaluation runs fast and returns valid bounds
            ev = evaluate_portfolio_probabilities(filtered['candidate']['tickets'], samples=5000)
            self.assertGreater(ev['p_any_prize_pct'], 0.0)
            self.assertGreater(ev['mean_gross_yuan'], 0.0)

    def test_backtester_zero_leakage(self):
        with tempfile.TemporaryDirectory() as td:
            store = DltStore(Path(td) / 'test.sqlite3')
            store.initialize(seed_bundled=True)
            draws = store.list_draws(ascending=True)
            bt = run_rolling_backtest(draws, {
                'strategy': 'balanced',
                'structure': 'singles',
                'budget_yuan': 20,
                'window': 60,
                'test_periods': 15,
                'only_with_prizes': True,
            })
            self.assertEqual(bt['summary']['completed_periods'], 15)
            self.assertEqual(bt['summary']['candidate']['total_cost'], 300.0)
            self.assertEqual(bt['summary']['control']['total_cost'], 300.0)

    def test_parse_official_payload_rejects_bad(self):
        with self.assertRaises(Exception):
            parse_official_payload({'success': False})
        rows = parse_official_payload({
            'success': True,
            'value': {
                'list': [{
                    'lotteryDrawNum': '26125',
                    'lotteryDrawResult': '01 05 12 24 35 02 11',
                    'lotteryDrawTime': '2026-11-23',
                    'totalSaleAmount': '300,000,000',
                    'poolBalanceAfterdraw': '800,000,000.50',
                    'lotteryPromotionFlag': 0,
                    'prizeLevelList': [],
                }]
            }
        })
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['front'], [1, 5, 12, 24, 35])
        self.assertEqual(rows[0]['back'], [2, 11])
