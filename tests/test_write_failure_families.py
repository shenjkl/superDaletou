"""R52 main-database write-failure injection extended to four more families.

AC33 covered snapshot import/fence and plan creation with two filesystem
faults (read-only database file, rollback-journal path occupied by a
directory). This pass applies the same two faults to the remaining write
families named by the acceptance matrix: draft-pair generation, evaluation
submission, fixed-experiment registration and the recovery prepare family.

The mid-transaction fault seam from AC33 is deliberately NOT applied here:
pair generation and evaluation record their exploration exposure in a
separate, deliberately durable transaction before the business write (an
already-permitted statement therefore legitimately survives), while
registration commit and the recovery acceptance ledger each issue a single
write statement, so there is no "second write" to block.
"""
import json
import sqlite3
import unittest
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dlt.integrity import check_database
from dlt.pair_repository import PairRepository
from dlt.prospective import ProspectiveRepository, RegistrationError
from dlt.snapshots import SnapshotStore
from dlt.source_write_protocol import digest as _source_write_digest, status as source_write_status
from test_candidates import config, input_rows
from test_prospective import complete_current_rule
from test_settlement import fixture
from test_write_failure import FAILURE_COPY, WriteFailureHarness

OFFICIAL = Path(__file__).resolve().parents[1] / 'research' / 'data' / 'official_page1.json'


def official_snapshot(path):
    raw = OFFICIAL.read_bytes()
    snapshot = SnapshotStore(path).import_official(raw, 'write-failure families fixture',
                                                    '2026-10-29T12:00:00+08:00')['snapshot_id']
    return snapshot, SnapshotStore(path).get_draws(snapshot)


def registration_material(test, path):
    """Reviewed calendar/rule/tax material with two draft pairs and a protocol."""
    real = datetime.now(timezone.utc)
    test.now = real + timedelta(seconds=30)
    china = timezone(timedelta(hours=8))
    target_day = (test.now.astimezone(china) + timedelta(days=2)).date()
    test.deadline = datetime.combine(target_day, datetime.min.time(), tzinfo=china) + timedelta(hours=20)
    history = input_rows()
    for i, row in enumerate(history):
        row['date'] = (target_day - timedelta(days=18 - i)).isoformat()
    source = {'success': True, 'errorCode': '0', 'value': {'list': [
        {'lotteryGameNum': '85', 'lotteryDrawNum': r['issue'], 'lotteryDrawTime': r['date'],
         'lotteryDrawResult': ' '.join(map(str, r['front'] + r['back'])), 'prizeLevelList': []}
        for r in history]}}
    snapshot = SnapshotStore(path).import_official(json.dumps(source).encode(), 'synthetic fixture',
                                                   (real - timedelta(seconds=1)).isoformat())['snapshot_id']
    base = {**config(), 'snapshot_id': snapshot, 'target_date': target_day.isoformat(), 'budget_fen': 400}
    pairs = PairRepository(path)
    for i in (1, 2):
        pairs.save_draft(f'wf-pair-{i}', {**base, 'seed': i}, history_first_issue='26001',
                         history_cutoff_issue='26016')
    repo = ProspectiveRepository(path, clock=lambda: test.now)
    rule = complete_current_rule(fixture()['rule'])
    rule['version'] = base['rule_version']
    rule['applicable_issues'] = ['26017']
    rule['source'] = 'https://www.sporttery.cn/synthetic-test'
    calendar = {'issue': '26017', 'draw_date': target_day.isoformat(),
                'cutoff_at': test.deadline.isoformat(), 'version': base['calendar_version']}

    def review(kind, extracted):
        return repo.record_source_review(kind=kind, source_url='https://www.sporttery.cn/synthetic-test',
                                         document=b'synthetic test document', extracted=extracted,
                                         reviewer_note='synthetic fixture; not an official document',
                                         confirmed=True)

    protocol = {'hypothesis': 'write-failure probe hypothesis', 'primary_metric': 'paired_net_difference',
                'target_issue': '26017', 'observation_issues': ['26017'],
                'replicas': [{'replica': 'a', 'pair_key': 'wf-pair-1'}, {'replica': 'b', 'pair_key': 'wf-pair-2'}],
                'aggregation': 'arithmetic_mean_v1', 'exclusion_rule': 'record failed pairs',
                'retraining_policy': 'none', 'selection_rule': 'fixed before observation',
                'time_assurance': 'local_clock',
                'internal_deadline': (test.deadline - timedelta(hours=1)).isoformat(),
                'calendar_review_id': review('calendar', calendar),
                'rule_review_id': review('rule', rule),
                'tax_review_id': review('tax', {'tax': rule['tax'], 'applicable_issues': ['26017']}),
                'other_winnings_assumption': 'no_other_same_issue_winnings'}
    return repo, protocol


class WriteFailureFamiliesTests(WriteFailureHarness):
    def test_pair_generation_fails_closed_for_both_filesystem_faults(self):
        snapshot, draws = official_snapshot(self.path)
        seeded = {**config(), 'snapshot_id': snapshot, 'target_issue': '26124',
                  'target_date': '2026-10-31', 'budget_fen': 400, 'seed': 1}
        PairRepository(self.path).save_draft('wf-seed-pair', seeded, history_first_issue=draws[0]['issue'],
                                             history_cutoff_issue=draws[-1]['issue'])
        before = self.state()
        probe = {**seeded, 'seed': 2}
        for fault, apply in (('readonly', self.block_permission), ('journal', self.block_journal)):
            with self.subTest(fault=fault):
                key = f'wf-fault-pair-{fault}'
                try:
                    apply()
                    with self.assertRaises(sqlite3.OperationalError) as caught:
                        PairRepository(self.path).save_draft(key, probe,
                                                             history_first_issue=draws[0]['issue'],
                                                             history_cutoff_issue=draws[-1]['issue'])
                finally:
                    self.clear_faults()
                message = str(caught.exception)
                self.assertTrue('readonly database' in message or 'unable to open database file' in message,
                                message)
                self.assertEqual(self.state(), before)
                self.assertEqual(check_database(self.path)['status'], 'passed', fault)
        saved = PairRepository(self.path).save_draft('wf-fault-pair-readonly', probe,
                                                     history_first_issue=draws[0]['issue'],
                                                     history_cutoff_issue=draws[-1]['issue'])
        self.assertEqual(saved['candidate']['cost_fen'], probe['budget_fen'])
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM draft_pairs WHERE request_key='wf-fault-pair-readonly'").fetchone()[0], 1)

    def test_evaluation_submission_fails_closed_for_both_filesystem_faults(self):
        snapshot, draws = official_snapshot(self.path)
        PairRepository(self.path).save_draft('wf-eval-one', {**config(), 'snapshot_id': snapshot,
                                                             'target_issue': '26124', 'target_date': '2026-10-31',
                                                             'budget_fen': 400},
                                             history_first_issue=draws[0]['issue'],
                                             history_cutoff_issue=draws[-1]['issue'])
        before = self.state()
        body = {'request_key': 'wf-eval-fault', 'pair_key': 'wf-eval-one', 'scenario_snapshot_id': snapshot,
                'scenario_issue': '26123', 'samples': 1000, 'seed': 7}
        for fault, apply in (('readonly', self.block_permission), ('journal', self.block_journal)):
            with self.subTest(fault=fault):
                try:
                    apply()
                    status, _, payload = self.write('/api/evaluations', body)
                finally:
                    self.clear_faults()
                self.assertEqual(status, 500, payload)
                self.assertEqual(json.loads(payload), {'error': FAILURE_COPY})
                self.assertEqual(self.state(), before)
                self.assertEqual(check_database(self.path)['status'], 'passed', fault)
        status, _, payload = self.write('/api/evaluations', body)
        self.assertEqual(status, 200, payload)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM draft_evaluations WHERE request_key='wf-eval-fault'").fetchone()[0], 1)

    def test_fixed_registration_fails_closed_for_both_faults(self):
        repo, protocol = registration_material(self, self.path)
        intent = repo.prepare_write('wf-exp', protocol)
        self.assertEqual(intent['status'], 'unknown')
        before = self.state()
        for fault, apply in (('readonly', self.block_permission), ('journal', self.block_journal)):
            with self.subTest(fault=fault):
                try:
                    apply()
                    with self.assertRaises(sqlite3.OperationalError):
                        repo.freeze('wf-exp', protocol, require_intent=True)
                finally:
                    self.clear_faults()
                self.assertEqual(self.state(), before)
                self.assertEqual(repo.write_status('wf-exp', intent['request_sha256'])['status'], 'unknown')
                self.assertEqual(check_database(self.path)['status'], 'passed', fault)
        saved = repo.freeze('wf-exp', protocol, require_intent=True)
        self.assertEqual(saved['status'], 'locally_attested')
        self.assertEqual(repo.write_status('wf-exp', intent['request_sha256'])['status'], 'committed')

    def test_a_failed_registration_still_cannot_slip_past_the_deadline(self):
        repo, protocol = registration_material(self, self.path)
        intent = repo.prepare_write('wf-exp', protocol)
        self.block_journal()
        try:
            with self.assertRaises(sqlite3.OperationalError):
                repo.freeze('wf-exp', protocol, require_intent=True)
        finally:
            self.clear_faults()
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM fixed_experiments').fetchone()[0], 0)
        self.assertEqual(repo.write_status('wf-exp', intent['request_sha256'])['status'], 'unknown')
        # The interrupted submission must not gain any deadline clemency:
        # once the internal deadline passes, the retry is rejected on the merits.
        self.now = self.deadline + timedelta(minutes=1)
        with self.assertRaisesRegex(RegistrationError, 'not eligible'):
            repo.freeze('wf-exp', protocol, require_intent=True)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM fixed_experiments').fetchone()[0], 0)
        self.assertEqual(repo.write_status('wf-exp', intent['request_sha256'])['status'], 'unknown')

    def test_recovery_prepare_survives_a_failed_maindb_receipt_via_in_file_receipt(self):
        status, _, backup_bytes = self.write('/api/encrypted-backup', {'password': 'wf-pass-1234', 'acknowledge': True})
        self.assertEqual(status, 200, backup_bytes)
        backup = self.path.parent / 'wf-backup.dltbak'
        backup.write_bytes(backup_bytes)
        candidate = self.path.parent / 'wf-candidate.sqlite3'
        key = str(uuid.uuid4())
        request = {'source': str(backup), 'destination': str(candidate), 'acknowledge': True}
        body = {**request, 'password': 'wf-pass-1234', 'request_key': key,
                'request_sha256': _source_write_digest(request)}
        before = self.state()
        self.block_journal()
        try:
            status, _, payload = self.write('/api/encrypted-backup/prepare-candidate', body)
        finally:
            self.clear_faults()
        self.assertEqual(status, 500, payload)
        self.assertEqual(json.loads(payload), {'error': FAILURE_COPY})
        self.assertTrue(candidate.is_file(), 'the candidate must exist although the main-db receipt failed')
        self.assertEqual(self.state(), before)
        self.assertEqual(source_write_status(self.path, key, body['request_sha256'])['status'], 'unknown')
        stat_before = (candidate.stat().st_mtime_ns, candidate.stat().st_size)
        status, _, payload = self.write('/api/encrypted-backup/prepare-candidate', body)
        self.assertEqual(status, 200, payload)
        reconciled = json.loads(payload)
        self.assertEqual(reconciled['write']['status'], 'accepted')
        self.assertTrue(reconciled['result'].get('reconciled'),
                        'the retry must reconcile from the in-file receipt, not regenerate')
        self.assertEqual((candidate.stat().st_mtime_ns, candidate.stat().st_size), stat_before)
        self.assertEqual(check_database(self.path)['status'], 'passed')


if __name__ == '__main__':
    unittest.main()
