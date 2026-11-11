"""Seed a private browser-test database for the AC58 series-closure pass.

Reuses the prospective fixture harness to build one experiment series whose
single observed issue is frozen (paper result still waiting for the draw) and
whose series is then closed with a recorded reason. The production describe()
reader must grade that series no_results (zero attestable periods); the fixed
experiment itself keeps its waiting paper result and its protocol, so the
pages can show: the closed series with no registration entry, the "暂无有效
结果" report, the closure reason, the retained schedule of seeds, and the
fixed-experiment detail's uncertified-source notice (AC44 boundary).
"""
from contextlib import closing
from copy import deepcopy
from datetime import timedelta
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

from dlt.prospective_series import SeriesRepository
from dlt.recovery import protect_private_directory
import test_prospective as fixtures


class _Harness:
    review = fixtures.ProspectiveTests.review
    import_draw = __import__('test_prospective_settlement', fromlist=['PaperResultsTests']).PaperResultsTests.import_draw

    def __init__(self):
        self.tmp = None
        self._cleanups = []

    def addCleanup(self, function, *args, **kwargs):
        self._cleanups.append((function, args, kwargs))

    def close(self):
        while self._cleanups:
            function, args, kwargs = self._cleanups.pop()
            function(*args, **kwargs)
        if self.tmp:
            self.tmp.cleanup()


SERIES_KEY = '00000000-0000-4000-8000-000000000041'


def main():
    directory = Path(sys.argv[1]).resolve()
    harness = _Harness()
    try:
        fixtures.ProspectiveTests.setUp(harness)
    except Exception:
        harness.close()
        raise
    try:
        manifest = {key: harness.protocol[key] for key in
                    ('hypothesis', 'primary_metric', 'observation_issues', 'aggregation', 'exclusion_rule',
                     'retraining_policy', 'selection_rule', 'time_assurance', 'other_winnings_assumption')}
        manifest['observation_issues'] = ['26017']
        manifest['replica_ids'] = ['a', 'b']
        manifest['seeds'] = {'26017': {'a': 1, 'b': 2}}
        manifest['retraining_policy'] = 'fixed_artifact_or_untrained_v1'
        manifest['template_pair_key'] = 'pair-1'
        manifest['first_calendar_review_id'] = harness.cal_id
        series = SeriesRepository(harness.path, clock=lambda: harness.now)
        protocol = {**harness.protocol, 'retraining_policy': 'fixed_artifact_or_untrained_v1'}
        series.create(SERIES_KEY, manifest)
        harness.repo.freeze('series-closure-period-1', protocol, series_key=SERIES_KEY)
        reason = '观察期内没有可计入的结果，停止后续登记'
        series.close(SERIES_KEY, reason)
        report = series.describe(SERIES_KEY)
        if report['completeness'] != 'no_results':
            raise RuntimeError(f'seeded series graded {report["completeness"]} instead of no_results')
        if report['periods'][0]['status'] != 'waiting':
            raise RuntimeError(f'seeded period is {report["periods"][0]["status"]} instead of waiting')
        from dlt.prospective_settlement import PaperResults
        paper_status = PaperResults(harness.path, clock=lambda: harness.now).inspect_current(
            'series-closure-period-1')['status']
        if paper_status != 'waiting':
            raise RuntimeError(f'seeded experiment paper result is {paper_status} instead of waiting')
        directory.mkdir(parents=True, exist_ok=True)
        protect_private_directory(directory)
        target = directory / 'browser-test.sqlite3'
        if target.exists():
            target.unlink()
        shutil.copy(harness.path, target)
        print(json.dumps({
            'series_key': SERIES_KEY,
            'experiment_key': 'series-closure-period-1',
            'closure_reason': reason,
            'completeness': report['completeness'],
            'planned': report['planned'],
            'valid': report['valid'],
            'missing': report['missing'],
            'period_status': report['periods'][0]['status'],
            'snapshot_id': harness.snapshot,
        }, ensure_ascii=False))
    finally:
        harness.close()


if __name__ == '__main__':
    main()
