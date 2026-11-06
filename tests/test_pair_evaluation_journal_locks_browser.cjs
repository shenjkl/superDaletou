const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const repository = path.resolve(__dirname, '..');
const browser = [process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
  .filter(Boolean).find(candidate => fs.existsSync(candidate));
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;
const journalSource = fs.readFileSync(path.join(repository, 'prototype', 'pair-evaluation-journal.js'), 'utf8');

test('pair evaluation write journal keeps read-only reconciliation outside the per-request lock', {
  skip: !browser || !tempRoot, timeout: 120000,
}, async () => {
  const resolvedRoot = path.resolve(tempRoot);
  assert.ok(resolvedRoot.startsWith(path.resolve(repository, '.tmp') + path.sep), 'browser profile root must be inside repository .tmp');
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const profile = fs.mkdtempSync(path.join(resolvedRoot, 'pair-lock-'));
  const writes = new Map();
  let commits = 0, fences = 0, statusQueries = 0;
  let server, child, socket;

  try {
    server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const json = (code, value) => {
        response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(value));
      };
      const readBody = () => new Promise(resolve => {
        let body = ''; request.setEncoding('utf8');
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => resolve(JSON.parse(body || '{}')));
      });
      if (url.pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end('<!doctype html><meta charset="utf-8"><title>Pair evaluation locks</title><script src="/pair-evaluation-journal.js"></script>');
        return;
      }
      if (url.pathname === '/pair-evaluation-journal.js') {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        response.end(journalSource);
        return;
      }
      if (url.pathname === '/_test/commit' && request.method === 'POST') {
        readBody().then(entry => {
          commits++;
          const write = { status: 'accepted', request_key: entry.request_key, operation: entry.operation,
            retry_of: entry.retry_of || null, request: entry.request,
            result: { request: entry.request, pair_key: 'pair-1', snapshot_id: 'snapshot-' + entry.request_key } };
          writes.set(entry.request_key, write);
          json(200, { request_key: entry.request_key, pair_key: 'pair-1', snapshot_id: write.result.snapshot_id });
        });
        return;
      }
      if (url.pathname === '/_test/fence' && request.method === 'POST') {
        readBody().then(entry => {
          fences++;
          const stored = writes.get(entry.request_key);
          json(200, { status: 'fenced', request_key: entry.request_key, retry_of: null,
            request: stored?.request, result: stored?.result });
        });
        return;
      }
      if (url.pathname === '/_test/status') {
        statusQueries++;
        const write = writes.get(url.searchParams.get('request_key'));
        json(200, write || { status: 'unknown' });
        return;
      }
      response.writeHead(404); response.end();
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const origin = `http://127.0.0.1:${server.address().port}`;

    child = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#prospective`], { windowsHide: true, stdio: 'ignore' });
    let devtoolsPort;
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 300; i++) {
      if (child.exitCode !== null) throw new Error(`Chrome exited before DevTools started (${child.exitCode})`);
      if (fs.existsSync(portFile)) {
        devtoolsPort = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
        if (Number.isInteger(devtoolsPort) && devtoolsPort > 0) break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(devtoolsPort, 'Chrome did not expose its DevTools port');
    const target = (await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json())
      .find(item => item.type === 'page' && item.url === `${origin}/#prospective`);
    assert.ok(target?.webSocketDebuggerUrl, 'Chrome page target was not found');

    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let nextId = 1;
    const calls = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (!message.id || !calls.has(message.id)) return;
      const handlers = calls.get(message.id);
      calls.delete(message.id);
      message.error ? handlers.reject(new Error(message.error.message)) : handlers.resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { calls.delete(id); reject(new Error(`${method} timed out`)); }, 20000);
      calls.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await send('Runtime.enable');
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 300; i++) {
      if (await evaluate('Boolean(window.PairEvaluationJournal&&navigator.locks&&indexedDB)')) break;
      await sleep(50);
    }
    assert.equal(await evaluate('Boolean(window.PairEvaluationJournal&&navigator.locks&&indexedDB)'), true,
      'the pair evaluation journal module or the real Web Locks API did not load');

    await evaluate(`(() => {
      const gate = x => x.operation === 'pair_create' ? 'pair:' + (x.body.config?.target_issue || 'new-pair')
        : x.operation === 'bundle_import' ? 'bundle' : x.operation;
      const api = {
        async post(entry) {
          if (window.blockCommitFor === gate(entry)) throw new Error('模拟连接核验前已拦截，未发送');
          const response = await fetch('/_test/commit', {method:'POST',headers:{'content-type':'application/json'},
            body: JSON.stringify({request_key: entry.request_key, operation: entry.operation,
              request: entry.request, retry_of: entry.retry_of || null})});
          const receipt = await response.json();
          if (window.holdPostFor === gate(entry)) {
            window.postStarted = true;
            await new Promise(resolve => { window.releasePost = resolve; });
          }
          return receipt;
        },
        async status(entry) {
          if (window.holdStatusFor === entry.request_key && !window.statusStarted) {
            window.statusStarted = true;
            await new Promise(resolve => { window.releaseStatus = resolve; });
          }
          const response = await fetch('/_test/status?request_key=' + encodeURIComponent(entry.request_key));
          return await response.json();
        },
        async fence(entry) {
          const response = await fetch('/_test/fence', {method:'POST',headers:{'content-type':'application/json'},
            body: JSON.stringify({request_key: entry.request_key})});
          return await response.json();
        }
      };
      let sequence = 1;
      window.journal = window.PairEvaluationJournal.coordinator({
        store: window.PairEvaluationJournal.browserStore(indexedDB), locks: navigator.locks, api,
        uuid: () => '00000000-0000-4000-8000-' + (sequence++).toString(16).padStart(12, '0'),
      });
      window.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      window.settle = async flag => { for (let i = 0; i < 400 && !window[flag]; i++) await window.sleep(10); return Boolean(window[flag]); };
      return 1;
    })()`);

    const overlapping = await evaluate(`(async () => {
      const journal = window.journal;
      window.holdPostFor = 'pair:26017'; window.postStarted = false;
      const first = journal.begin('pair_create', {config: {target_issue: '26017', rule: 'basic'}, samples: 20});
      if (!await window.settle('postStarted')) throw new Error('the held pair draft never reached its POST');
      let sameTargetError = '';
      try { await journal.begin('pair_create', {config: {target_issue: '26017', rule: 'other'}, samples: 20}); } catch (error) { sameTargetError = error.message; }
      const bundle = await journal.begin('bundle_import', {archive_name: 'synthetic.zip', sha256: 'c'.repeat(64)});
      window.holdPostFor = null; window.releasePost();
      const heldEntry = await first;
      return {sameTargetError, bundleKey: bundle.request_key, bundlePhase: bundle.phase,
        heldKey: heldEntry.request_key, heldPhase: heldEntry.phase,
        entries: (await journal.list()).map(x => [x.operation, x.body.config?.target_issue || x.body.archive_name, x.phase])};
    })()`);
    assert.match(overlapping.sameTargetError, /正在其他页面/, 'two overlapping drafts for one target issue must stay mutually exclusive');
    assert.equal(overlapping.heldPhase, 'accepted');
    assert.equal(overlapping.bundlePhase, 'accepted', 'a bundled import write must not wait on the held draft lock');
    assert.equal(overlapping.entries.filter(x => x[0] === 'pair_create' && x[1] === '26017').length, 1,
      'the refused draft still created a local copy');
    assert.equal(commits, 2, `only the two writes that were allowed to run may reach the server, saw ${commits}`);
    assert.equal(statusQueries, 0, `a write refused by the lock must not query status, saw ${statusQueries}`);

    const parked = await evaluate(`(async () => {
      const journal = window.journal, key = '${overlapping.heldKey}';
      window.holdStatusFor = key; window.statusStarted = false;
      const reconciliation = journal.check(key).then(x => ({phase: x.phase}), error => ({error: error.message}));
      if (!await window.settle('statusStarted')) throw new Error('the read-only status query never started');
      let dismissError = '', dismissed = null;
      try { dismissed = await journal.dismiss(key); } catch (error) { dismissError = error.message; }
      let beginError = '', fresh = null;
      try { fresh = await journal.begin('pair_create', {config: {target_issue: '26017', rule: 'later'}, samples: 20}); } catch (error) { beginError = error.message; }
      window.holdStatusFor = null; window.releaseStatus();
      const reconciliationResult = await reconciliation;
      return {dismissError, dismissedKey: dismissed && dismissed.request_key, beginError,
        freshPhase: fresh && fresh.phase, reconciliationResult, key,
        remaining: (await journal.list()).map(x => x.request_key)};
    })()`);
    assert.equal(parked.dismissError, '', `the page refused its own cleanup while its read-only status query was in flight: "${parked.dismissError}"`);
    assert.equal(parked.dismissedKey, parked.key);
    assert.equal(parked.beginError, '', `a read-only query blocked a new draft for the same target issue: "${parked.beginError}"`);
    assert.equal(parked.freshPhase, 'accepted');
    assert.equal(parked.remaining.includes(parked.key), false, 'the reconciled local copy survived cleanup');
    assert.match(parked.reconciliationResult.error || '', /本机找不到这条请求/,
      `the released reconciliation did not report the vanished copy and instead rewrote it: ${JSON.stringify(parked.reconciliationResult)}`);
    assert.equal(commits, 3, `the new draft is the only further commit, saw ${commits}`);
    assert.equal(statusQueries, 2, `the parked query and the cleanup must each reach status once, saw ${statusQueries} queries`);

    const unfired = await evaluate(`(async () => {
      const journal = window.journal;
      window.blockCommitFor = 'bundle';
      let created = null, submitError = '';
      try { created = await journal.begin('bundle_import', {archive_name: 'blocked.zip', sha256: 'd'.repeat(64)}); } catch (error) { submitError = error.message; }
      window.blockCommitFor = null;
      if (!created) created = (await journal.list()).find(x => x.body.archive_name === 'blocked.zip');
      const key = created.request_key;
      window.holdPostFor = 'bundle'; window.postStarted = false;
      const resend = journal.continueOriginal(key);
      if (!await window.settle('postStarted')) throw new Error('the resent bundle import never reached its POST');
      let fenceError = '';
      try { await journal.fence(key); } catch (error) { fenceError = error.message; }
      window.holdPostFor = null; window.releasePost();
      const continued = await resend;
      return {key, submitError, phase: created.phase, fenceError, continuedPhase: continued.phase,
        entries: (await journal.list()).map(x => [x.request_key, x.phase])};
    })()`);
    assert.match(unfired.submitError, /未发送/);
    assert.equal(unfired.phase, 'submitted', 'a blocked submission must stay pending locally');
    assert.match(unfired.fenceError, /正在其他页面/, 'an in-flight resend must still refuse a competing fence for the same request');
    assert.equal(unfired.continuedPhase, 'accepted');
    assert.equal(unfired.entries.filter(x => x[0] === unfired.key && x[1] === 'fenced').length, 0,
      'the refused fence still changed the local phase');
    assert.equal(fences, 0, `a fence refused by the lock must never reach the fence route, saw ${fences}`);
    assert.equal(commits, 4, 'the resend that held the lock is the only further commit');
  } finally {
    try { socket?.close(); } catch {}
    if (child && child.exitCode === null) {
      child.kill();
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))]);
    }
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    const finalProfile = path.resolve(profile);
    assert.ok(finalProfile.startsWith(resolvedRoot + path.sep), 'refuse to remove profile outside test root');
    fs.rmSync(finalProfile, { recursive: true, force: true });
  }
});
