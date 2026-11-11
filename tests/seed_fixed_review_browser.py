"""Seed a private browser-test database for the AC64 review-grade pass.

Two fixed evaluations are created through the production repositories on the
same backtest page:

* reservation A targets two untouched issues and finishes local_descriptive
  (the only grade that renders as a currently valid descriptive result);
* reservation B shares the page but one of its target issues is re-imported
  with conflicting numbers afterwards, so the production scenario lookup
  ('奖期来源存在差异，需先复核') must withdraw B's validity to
  review_required while keeping its stored report.

The fixture output reports both gradings so the browser pass can prove the
review-required record does not promote to the valid grade on screen.
"""
from contextlib import closing
from copy import deepcopy
from pathlib import Path
import json
import sys
import time

from dlt.fixed_evaluation import FixedEvaluations
from dlt.holdout_reservation import reserve_range
from dlt.recovery import protect_private_directory
from dlt.snapshots import SnapshotStore


def wait_complete(service, reservation):
    until = time.monotonic() + 60
    while time.monotonic() < until:
        result = service.get(reservation)
        if result['status'] != 'running':
            return result
        time.sleep(0.05)
    raise RuntimeError('seeded fixed evaluation did not finish')


def main():
    directory = Path(sys.argv[1]).resolve()
    database = directory / 'browser-test.sqlite3'
    if len(sys.argv) > 2 and sys.argv[2] == '--verify':
        service = FixedEvaluations(database)
        try:
            payload = {'evaluations': [
                {key: service.get(reservation)[key] for key in ('status', 'validity', 'validity_reason')}
                for reservation in (sys.argv[3], sys.argv[4])]}
        finally:
            service.stop()
        print(json.dumps(payload, ensure_ascii=False))
        return
    directory.mkdir(parents=True, exist_ok=True)
    protect_private_directory(directory)
    if database.exists():
        database.unlink()
    source = Path(__file__).resolve().parents[1] / 'research' / 'data' / 'official_page1.json'
    store = SnapshotStore(database)
    snapshot = store.import_official(source.read_bytes(), 'synthetic browser acceptance fixture',
                                     '2026-10-29T12:00:00+08:00')['snapshot_id']

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from test_backtest import protocol
    def build_methods(targets):
        base = protocol(snapshot)
        base.update(replicas=['a', 'b'], history_periods=12)
        base['candidate'].update(budget_fen=400, max_tickets=10)
        built = []
        for method in ('hot', 'cold'):
            spec = deepcopy(base)
            spec['candidate']['method'] = method
            spec['targets'] = targets
            built.append({'id': method, 'protocol': spec})
        return built

    service = FixedEvaluations(database)
    try:
        grades = {}
        # Freeze the higher-issue range first and keep the clean range out of its
        # history reach: the review evaluation (targets 26122—26123, 12-period
        # history back to 26110) marks that window as used, and any evaluation
        # window intersecting another reservation's range is refused.
        for label, start, end in (('review', '26122', '26123'), ('clean', '26105', '26106')):
            targets = [start] if start == end else [start, end]
            reservation = reserve_range(database, snapshot, start, end, confirmed=True)['id']
            methods = build_methods(targets)
            service.freeze(reservation, methods, hypothesis=f'固定比较热号与冷号（{label}）',
                           timeout=30, confirmed=True)
            service.start(reservation, request_key=f'seed-{label}-run')
            finished = wait_complete(service, reservation)
            if finished['status'] != 'complete':
                raise RuntimeError(f'{label} evaluation failed: {finished["error"]}')
            if finished['validity'] != 'local_descriptive':
                raise RuntimeError(f'{label} evaluation was not graded local_descriptive: '
                                   f'{finished.get("validity_reason")}')
            grades[label] = reservation

        changed = json.loads(source.read_bytes())
        draw = next(item for item in changed['value']['list'] if item['lotteryDrawNum'] == '26122')
        original_numbers = draw['lotteryDrawResult']
        draw['lotteryDrawResult'] = ('01 02 03 04 05 01 02' if original_numbers != '01 02 03 04 05 01 02'
                                    else '06 07 08 09 10 03 04')
        store.import_official(json.dumps(changed, ensure_ascii=False).encode(), 'conflicting fixture',
                              '2026-10-30T12:00:00+08:00')

        restarted = FixedEvaluations(database)
        try:
            clean = restarted.get(grades['clean'])
            review = restarted.get(grades['review'])
        finally:
            restarted.stop()
        if clean['validity'] != 'local_descriptive':
            raise RuntimeError(f'clean evaluation lost its grade after the conflict import: '
                               f'{clean.get("validity_reason")}')
        if review['validity'] != 'review_required':
            raise RuntimeError(f'review evaluation did not degrade after the conflict import: '
                               f'{review["validity"]} / {review.get("validity_reason")}')
        reason = review.get('validity_reason') or ''
        # The withdrawal must come from the source conflict on the re-imported
        # target; the exact layer depends on which check trips first.
        if not any(marker in reason for marker in ('来源存在差异', 'conflict')):
            raise RuntimeError(f'unexpected review reason: {reason}')
        print(json.dumps({
            'snapshot_id': snapshot,
            'clean_reservation': grades['clean'],
            'review_reservation': grades['review'],
            'review_reason': reason,
            'clean_grade': clean['validity'],
        }, ensure_ascii=False))
    finally:
        service.stop()


if __name__ == '__main__':
    main()
