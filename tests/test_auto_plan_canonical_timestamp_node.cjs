const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const repository = path.resolve(__dirname, '..');
const python = process.env.DLT_PYTHON || path.join(repository, '.tmp', 'python312-full', 'python.exe');
const journal = require(path.join(repository, 'prototype', 'rolling-plan-write-journal.js'));
const requestKey = '0f4c9a62-6f1d-4c3b-9a7e-2b5c8d1e4f60';
const uuid = () => requestKey;

// dlt/rolling_training.py:119, dlt/rolling_registration.py:159 and dlt/static_registration.py:190
// store every timestamp as dlt.prospective._time(value).isoformat(), and write_status answers with
// those stored bytes. The journal compares that answer with its own canonical copy, so the two
// strings must be equal character by character or no create receipt can ever be reconciled.
const serverForm = values => {
  const script = [
    'import json,sys',
    'from dlt.prospective import _time',
    'print(json.dumps({k:_time(v).isoformat() for k,v in json.loads(sys.argv[1]).items()}))',
  ].join('\n');
  const run = spawnSync(python, ['-c', script, JSON.stringify(values)], {
    cwd: repository, encoding: 'utf8', windowsHide: true, timeout: 120000,
    env: { ...process.env, PYTHONPATH: [path.join(repository, '.venv', 'Lib', 'site-packages'), repository].join(';') },
  });
  assert.equal(run.status, 0, 'the service timestamp form failed: ' + run.stderr);
  return JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
};

const memory = () => {
  const rows = new Map();
  return {
    rows,
    add: async x => { rows.set(x.request_key, x); },
    put: async x => { rows.set(x.request_key, x); },
    get: async k => rows.get(k) || null,
    remove: async k => { rows.delete(k); },
    list: async () => [...rows.values()],
  };
};
const locks = { request: async (name, options, work) => work({ name, held: true }) };

const CASES = [
  ['create', { series_key: 'S1', issue: '26017', calendar_review_id: 'a'.repeat(64),
    expected_cutoff_issue: '26016', start_at: '2026-11-08T20:00:00+08:00', timeout: 20, confirmed: true },
  ['start_at']],
  ['registration_create', { training_plan_id: 'e'.repeat(64), rule_review_id: 'f'.repeat(64),
    tax_review_id: '0'.repeat(64), internal_deadline: '2026-12-31T18:00:00+08:00', confirmed: true },
  ['internal_deadline']],
  ['static_create', { series_key: 'S1', issue: '26018', calendar_review_id: 'b'.repeat(64),
    rule_review_id: 'c'.repeat(64), tax_review_id: 'd'.repeat(64), expected_cutoff_issue: '26017',
    history_periods: 120, start_at: '2027-01-05T09:30:00+08:00', internal_deadline: '2027-01-05T19:30:00+08:00',
    timeout: 20, confirmed: true },
  ['start_at', 'internal_deadline']],
];

for (const [operation, request, stamped] of CASES) {
  test(`the real service can reconcile an accepted ${operation} copy through 查询状态 and 核实后清理`, {
    skip: fs.existsSync(python) ? false : 'repository python required', timeout: 180000,
  }, async () => {
    const expected = serverForm(Object.fromEntries(stamped.map(key => [key, request[key]])));
    const serverRequest = Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'confirmed'));
    Object.assign(serverRequest, expected);

    const store = memory();
    const coordinator = journal.coordinator({
      store, locks, uuid,
      api: {
        post: async (op, body) => ({ write: { request_key: body.request_key, status: 'accepted', operation: op } }),
        status: async key => ({ request_key: key, status: 'accepted', operation, request: serverRequest, retry_of: null }),
        fence: async () => { throw new Error('unused by this case'); },
      },
    });

    const entry = await coordinator.beginOperation(operation, request);
    const stored = await store.get(requestKey);
    for (const key of stamped) {
      assert.equal(stored.canonical_request[key], expected[key],
        `the journal canonical ${key} is not the string the service stores, so read() throws 请求键对应内容不符`);
    }
    const checked = await coordinator.check(entry.request_key);
    assert.equal(checked.phase, 'accepted', 'the product poll must confirm an accepted create copy');
    await coordinator.dismiss(entry.request_key);
    assert.equal(store.rows.size, 0, '核实后清理 must drop a create copy the service has accepted');

    // A lost response leaves the copy submitted; the service still answers with its own bytes.
    const retryStore = memory();
    const retryCoordinator = journal.coordinator({
      store: retryStore, locks, uuid,
      api: {
        post: async () => { const error = new Error('连接被重置'); error.notSent = false; throw error; },
        status: async key => ({ request_key: key, status: 'accepted', operation, request: serverRequest, retry_of: null }),
        fence: async () => { throw new Error('unused by this case'); },
      },
    });
    await retryCoordinator.beginOperation(operation, request).catch(() => {});
    const parked = await retryStore.get(requestKey);
    assert.equal(parked.phase, 'submitted', 'a lost response must leave the copy waiting for its own key');
    const recovered = await retryCoordinator.continueOriginal(requestKey);
    assert.equal(recovered.phase, 'accepted', '断线后的原请求必须能凭请求标识确认，而不是停在待确认');
  });
}
