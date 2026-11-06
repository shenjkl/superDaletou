"""Seed a private browser-test database where a real auto training plan POST can succeed.

The seeded series uses the rolling retraining policy and stays open: no series closure and no
registered period, so issues 26017 and 26018 are both eligible for `POST /api/rolling-training-plans`.
Each eligible issue owns a calendar review whose cutoff is several days in the future, because the
browser test lets the real service compare that cutoff with the un-frozen wall clock.
"""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import sys
from contextlib import closing

from dlt.recovery import protect_private_directory
import test_rolling_policy as rolling
from test_prospective_series import SERIES_KEY

CHINA = timezone(timedelta(hours=8))
ELIGIBLE = (('26017', 3), ('26018', 5))
CUTOFF_ISSUE = '26016'


def summary(database):
    """Re-read a seeded database and describe the conditions RollingTraining.create checks."""
    with closing(sqlite3.connect(database)) as db:
        manifest = db.execute('SELECT manifest_json FROM experiment_series WHERE series_key=?',
                              (SERIES_KEY,)).fetchone()
        issues = {issue for issue, _ in ELIGIBLE}
        calendars = []
        for review_id, raw in db.execute('SELECT id,record_json FROM reviewed_sources'):
            record = json.loads(raw)
            extracted = record.get('extracted') or {}
            if record.get('kind') != 'calendar' or extracted.get('issue') not in issues:
                continue
            calendars.append({
                'issue': extracted['issue'],
                'calendar_review_id': review_id,
                # A review stays its own effective version unless a correction points at it.
                'corrected_forward_to': db.execute(
                    'SELECT new_review_id FROM source_corrections WHERE old_review_id=?',
                    (review_id,)).fetchone(),
                'cutoff_at': extracted.get('cutoff_at'),
                'draw_date': extracted.get('draw_date'),
                'reviewed_at': record.get('reviewed_at'),
                'registered_period': db.execute('SELECT 1 FROM series_periods WHERE series_key=? AND issue=?',
                                                (SERIES_KEY, extracted['issue'])).fetchone() is not None,
                'draw_version_present': db.execute('SELECT 1 FROM draw_versions WHERE issue=? LIMIT 1',
                                                   (extracted['issue'],)).fetchone() is not None,
            })
        return {
            'series_key': SERIES_KEY,
            'series_exists': manifest is not None,
            'retraining_policy': (json.loads(manifest[0]).get('retraining_policy') if manifest else None),
            'observation_issues': (json.loads(manifest[0]).get('observation_issues') if manifest else None),
            'series_closures': db.execute('SELECT count(*) FROM series_closures WHERE series_key=?',
                                          (SERIES_KEY,)).fetchone()[0],
            'series_periods': db.execute('SELECT count(*) FROM series_periods WHERE series_key=?',
                                         (SERIES_KEY,)).fetchone()[0],
            'rolling_plans': db.execute('SELECT count(*) FROM rolling_training_plans').fetchone()[0],
            'rolling_plan_writes': db.execute('SELECT count(*) FROM rolling_training_write_requests').fetchone()[0],
            'calendars': sorted(calendars, key=lambda item: item['issue']),
        }


def main():
    target = Path(sys.argv[1]).resolve()
    if len(sys.argv) > 2 and sys.argv[2] == '--verify':
        print(json.dumps(summary(target), ensure_ascii=False, sort_keys=True))
        return
    protect_private_directory(target.parent)
    fixture = rolling.RollingPolicyTests('test_template_requires_completed_training_job')
    fixture.setUp()
    try:
        seeded_at = datetime.now(timezone.utc)
        frozen_now = fixture.now
        # A calendar review recorded after the test starts would disqualify itself, so the seeded
        # reviews are deliberately stamped in the past instead of relying on a frozen clock.
        fixture.now = seeded_at - timedelta(days=1)
        calendars = []
        for issue, days_ahead in ELIGIBLE:
            cutoff = (seeded_at + timedelta(days=days_ahead)).astimezone(CHINA).replace(
                hour=20, minute=0, second=0, microsecond=0)
            calendar_id = fixture.review('calendar', {
                'issue': issue, 'draw_date': cutoff.date().isoformat(), 'cutoff_at': cutoff.isoformat(),
                'version': fixture.config['calendar_version']})
            calendars.append({'issue': issue, 'expected_cutoff_issue': CUTOFF_ISSUE,
                              'calendar_review_id': calendar_id, 'cutoff_at': cutoff.isoformat()})
        fixture.now = frozen_now
        fixture.series.create(SERIES_KEY, fixture.manifest)
        with closing(sqlite3.connect(fixture.path)) as source, sqlite3.connect(target) as destination:
            source.backup(destination)
    finally:
        fixture.doCleanups()
    print(json.dumps({'seeded_at': seeded_at.isoformat(), 'series_key': SERIES_KEY, 'plans': calendars},
                     ensure_ascii=False, sort_keys=True))


if __name__ == '__main__':
    main()
