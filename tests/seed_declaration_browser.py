"""Seed a private browser-test database with one legacy custom-payout evaluation.

The evaluation row is written through the repository API because the product HTTP
routes only accept custom scenarios that already carry provenance, so the
provenance-less legacy shape this write family targets cannot be produced by the UI.
"""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

from dlt.custom_scenarios import PAYOUT_KEYS, custom_scenario
from dlt.evaluation_repository import EvaluationRepository
from dlt.pair_repository import PairRepository
from dlt.recovery import protect_private_directory
from dlt.snapshots import SnapshotStore

EVALUATION_KEY = 'declaration-browser-legacy'
PAIR_KEY = 'declaration-browser-pair'


def rows_as_records(database):
    output = {}
    with closing(sqlite3.connect(database)) as db:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'custom_origin_declarations' in tables:
            output['declarations'] = [json.loads(raw) for (raw,) in db.execute(
                'SELECT content_json FROM custom_origin_declarations ORDER BY rowid')]
        else:
            output['declarations'] = []
        if 'custom_origin_write_fences' in tables:
            output['fences'] = [{'event_id': event_id, 'request_sha256': digest} for (event_id, digest) in
                                db.execute('SELECT event_id,request_sha256 FROM custom_origin_write_fences ORDER BY rowid')]
        else:
            output['fences'] = []
        if 'custom_origin_write_retries' in tables:
            output['retries'] = [{'event_id': event_id, 'retry_of': retry_of} for (event_id, retry_of) in
                                 db.execute('SELECT event_id,retry_of FROM custom_origin_write_retries ORDER BY rowid')]
        else:
            output['retries'] = []
    return output


def main():
    directory = Path(sys.argv[1]).resolve()
    database = directory / 'browser-test.sqlite3'
    if len(sys.argv) > 2 and sys.argv[2] == '--verify':
        print(json.dumps(rows_as_records(database), ensure_ascii=False))
        return
    directory.mkdir(parents=True, exist_ok=True)
    protect_private_directory(directory)
    if database.exists():
        database.unlink()
    source = Path(__file__).resolve().parents[1] / 'research' / 'data' / 'official_page1.json'
    store = SnapshotStore(database)
    snapshot = store.import_official(source.read_bytes(), 'synthetic browser acceptance fixture',
                                     '2026-10-29T12:00:00+08:00')['snapshot_id']
    draws = store.get_draws(snapshot)
    first_issue, cutoff = draws[0]['issue'], draws[-1]['issue']
    config = {'method': 'random', 'structure': 'singles', 'target_issue': f'{int(cutoff) + 1:05d}',
              'target_date': '2026-11-07', 'snapshot_id': snapshot, 'rule_version': 'synthetic-price-v1',
              'calendar_version': 'synthetic-calendar-v1', 'budget_fen': 400, 'base_price_fen': 200,
              'additional_price_fen': 300, 'additional': False, 'window': 6, 'seed': 42,
              'front_count': 7, 'back_count': 3, 'max_tickets': 180, 'max_sampling_attempts': 10000,
              'score_temperature': 1.0}
    pair = PairRepository(database).save_draft(PAIR_KEY, config, history_first_issue=first_issue,
                                               history_cutoff_issue=cutoff)
    scenario = custom_scenario(pair, {'label': '旧奖金', 'payouts': {key: '100' for key in PAYOUT_KEYS}})
    EvaluationRepository(database)._run_new(EVALUATION_KEY, PAIR_KEY, scenario=scenario, samples=100, seed=7,
                                            max_samples=1000, max_ticket_draws=10000)
    print(json.dumps({'snapshot_id': snapshot, 'evaluation_key': EVALUATION_KEY, 'pair_key': PAIR_KEY,
                      'target_issue': config['target_issue'], 'history_cutoff_issue': cutoff}, ensure_ascii=False))


if __name__ == '__main__':
    main()
