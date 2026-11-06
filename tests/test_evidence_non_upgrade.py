"""AC31: finished training, wins and period counts never upgrade the stored conclusion."""
from datetime import date, timedelta
from fractions import Fraction
import unittest

from dlt.candidates import generate_pair
from dlt.paired_description import describe_pairs


DESCRIPTIVE_KEYS = {'version', 'planned', 'included', 'missing', 'completeness', 'positive', 'zero',
                    'negative', 'mean_fraction', 'min_fraction', 'p25_fraction', 'median_fraction',
                    'p75_fraction', 'max_fraction', 'leave_one_out_min_fraction',
                    'leave_one_out_max_fraction', 'largest_absolute_issue', 'largest_absolute_share_fraction'}

UPGRADE_VOCABULARY = ('signific', 'efficac', 'certif', 'conclu', 'recommend', 'adopt', 'superior',
                      'profit', 'verdict', 'grade', 'level', 'promot')


def history(count=16):
    return [{'issue': f'26{i+1:03}', 'date': (date(2026, 1, 1) + timedelta(days=i)).isoformat(),
             'front': [1, 2, 3, 4, 5 + i % 6], 'back': [1, 2 + i % 4]} for i in range(count)]


def config(method='random'):
    return {'method': method, 'structure': 'singles', 'target_issue': '26017', 'target_date': '2026-01-17',
            'snapshot_id': 'a' * 64, 'rule_version': 'synthetic-price-v1', 'calendar_version': 'synthetic-calendar-v1',
            'budget_fen': 12600, 'base_price_fen': 200, 'additional_price_fen': 300,
            'additional': False, 'window': 6, 'seed': 42, 'front_count': 7, 'back_count': 3,
            'max_tickets': 180, 'max_sampling_attempts': 10000, 'score_temperature': 1.0}


SCORES = {'front_scores': [float(i) / 35 for i in range(35)], 'back_scores': [float(i) / 12 for i in range(12)],
          'artifact_sha256': 'b' * 64}


class PairedDescriptionNonUpgradeTests(unittest.TestCase):
    def assert_descriptive_only(self, summary):
        self.assertEqual(set(summary), DESCRIPTIVE_KEYS)
        for key in summary:
            self.assertFalse(any(word in key.lower() for word in UPGRADE_VOCABULARY), key)
        for value in summary.values():
            if isinstance(value, str):
                self.assertFalse(any(word in value.lower() for word in UPGRADE_VOCABULARY), value)

    def test_reaching_30_or_100_periods_completes_the_range_without_a_conclusion(self):
        for planned in (30, 100):
            with self.subTest(planned=planned):
                observations = [(f'26{400+i}', Fraction(200)) for i in range(planned)]
                summary = describe_pairs(observations, planned=planned)
                self.assert_descriptive_only(summary)
                self.assertEqual((summary['included'], summary['missing']), (planned, 0))
                self.assertEqual(summary['completeness'], 'complete')
                self.assertEqual(summary['positive'], planned)

    def test_a_largest_single_win_stays_a_descriptive_share_of_the_total(self):
        observations = [(f'26{400+i}', Fraction(100)) for i in range(99)]
        observations.append(('26999', Fraction(5_000_000)))
        summary = describe_pairs(observations, planned=100)
        self.assert_descriptive_only(summary)
        self.assertEqual(summary['largest_absolute_issue'], '26999')
        self.assertEqual(summary['completeness'], 'complete')
        self.assertGreaterEqual(summary['positive'], 100)

    def test_partial_and_empty_ranges_are_reported_as_incomplete_data_not_weak_evidence(self):
        for planned, filled in ((100, 0), (100, 30)):
            with self.subTest(filled=filled):
                observations = [(f'26{400+i}', Fraction(100)) for i in range(filled)]
                summary = describe_pairs(observations, planned=planned)
                self.assert_descriptive_only(summary)
                self.assertEqual(summary['completeness'], 'no_results' if not filled else 'partial')
                self.assertEqual(summary['missing'], planned - filled)


class CandidateConclusionNonUpgradeTests(unittest.TestCase):
    def test_a_trained_model_artifact_leaves_evidence_and_recommendation_unchanged(self):
        plain = generate_pair(history=history(), config=config('random'))
        trained = generate_pair(history=history(), config=config('tree'), model_scores=SCORES)
        self.assertIsNone(plain['model_artifact_id'])
        self.assertEqual(trained['model_artifact_id'], 'b' * 64)
        for pair in (plain, trained):
            self.assertEqual(pair['evidence'], 'pending')
            self.assertEqual(pair['recommendation'], 'no evidence supporting preferential adoption')
            self.assertFalse(any(word in key.lower() for key in pair
                                 for word in ('conclusion', 'certified', 'superior', 'adopted')))
