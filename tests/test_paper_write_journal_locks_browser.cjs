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
const scripts = ['source-write-journal.js', 'paper-write-journal.js']
  .map(name => ({ name, source: fs.readFileSync(path.join(repository, 'prototype', name), 'utf8') }));

test('paper write journal keeps read-only reconciliation outside the per-object write lock', {
  skip: !browser || !tempRoot, timeout: 120000,
}, async () => {
  const resolvedRoot = path.resolve(tempRoot);
  assert.ok(resolvedRoot.startsWith(path.resolve(repository, '.tmp') + path.sep), 'browser profile root must be inside repository .tmp');
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const profile = fs.mkdtempSync(path.join(resolvedRoot, 'paper-lock-'));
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
        response.end('<!doctype html><meta charset="utf-8"><title>Paper write locks</title>'
          + scripts.map(script => `<script src="/${script.name}"></script>`).join(''));
        return;
      }
      const script = scripts.find(item => url.pathname === `/${item.name}`);
      if (script) {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        response.end(script.source);
        return;
      }
      if (url.pathname === '/_test/commit' && request.method === 'POST') {
        readBody().then(entry => {
          commits++;
          const write = { status: 'accepted', operation: entry.operation, request_key: entry.request_key,
            request_sha256: entry.request_sha256, retry_of: entry.retry_of || null, request: entry.request,
            result: { recalculations: { status: 'complete' } } };
          writes.set(entry.request_key, write);
          json(200, { write });
        });
        return;
      }
      if (url.pathname === '/_test/fence' && request.method === 'POST') {
        readBody().then(entry => {
          fences++;
          const stored = writes.get(entry.request_key);
          const write = { status: 'fenced', operation: stored?.operation, request_key: entry.request_key,
            request_sha256: stored?.request_sha256, retry_of: null, request: stored?.request };
          if (stored) writes.set(entry.request_key, { ...stored, status: 'fenced' });
          json(200, { write });
        });
        return;
      }
      if (url.pathname === '/_test/status') {
        statusQueries++;
        const write = writes.get(url.searchParams.get('request_key'));
        json(200, { write: write ? { ...write, status: write.status === 'fenced' ? 'fenced' : 'accepted' } : { status: 'unknown' } });
        return;
      }
      response.writeHead(404); response.end();
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const origin = `http://127.0.0.1:${server.address().port}`;

    child = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#data`], { windowsHide: true, stdio: 'ignore' });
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
      .find(item => item.type === 'page' && item.url === `${origin}/#data`);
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
      if (await evaluate('Boolean(window.PaperWriteJournal&&window.SourceWriteJournal&&navigator.locks&&indexedDB)')) break;
      await sleep(50);
    }
    assert.equal(await evaluate('Boolean(window.PaperWriteJournal&&window.SourceWriteJournal&&navigator.locks&&indexedDB)'), true,
      'the paper journal module or the real Web Locks API did not load');

    await evaluate(`(() => {
      const api = {
        digest: request => window.SourceWriteJournal.digest(request),
        objectKey: (operation, request) => String(request.issue),
        async post(entry) {
          if (window.blockCommitFor === String(entry.request.issue)) throw new Error('模拟连接核验前已拦截，未发送');
          const response = await fetch('/_test/commit', {method:'POST',headers:{'content-type':'application/json'},
            body: JSON.stringify({request_key: entry.request_key, operation: entry.operation,
              request: entry.request, request_sha256: entry.request_sha256, retry_of: entry.retry_of || null})});
          const receipt = await response.json();
          if (window.holdPostFor === String(entry.request.issue)) {
            window.postStarted = true;
            await new Promise(resolve => { window.releasePost = resolve; });
          }
          if (window.loseResponseFor === String(entry.request.issue)) throw new Error('模拟服务端已落库但响应丢失');
          return receipt;
        },
        async status(entry) {
          if (window.holdStatusFor === entry.request_key && !window.statusStarted) {
            window.statusStarted = true;
            await new Promise(resolve => { window.releaseStatus = resolve; });
          }
          const response = await fetch('/_test/status?request_key=' + encodeURIComponent(entry.request_key));
          return (await response.json()).write;
        },
        async fence(entry) {
          const response = await fetch('/_test/fence', {method:'POST',headers:{'content-type':'application/json'},
            body: JSON.stringify({request_key: entry.request_key})});
          return (await response.json()).write;
        }
      };
      let sequence = 1;
      window.journal = window.PaperWriteJournal.coordinator({
        store: window.PaperWriteJournal.browserStore(indexedDB), locks: navigator.locks, api,
        uuid: () => '00000000-0000-4000-8000-' + (sequence++).toString(16).padStart(12, '0'),
      });
      window.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      window.settle = async flag => { for (let i = 0; i < 400 && !window[flag]; i++) await window.sleep(10); return Boolean(window[flag]); };
      return 1;
    })()`);

    const held = await evaluate(`(async () => {
      const journal = window.journal;
      window.holdPostFor = '26017'; window.postStarted = false;
      const first = journal.begin('draw_resolve', {issue: 26017, snapshot_id: 'snap-1'});
      if (!await window.settle('postStarted')) throw new Error('the held paper write never reached its POST');
      let sameObjectError = '';
      try { await journal.begin('draw_resolve', {issue: 26017, snapshot_id: 'snap-2'}); } catch (error) { sameObjectError = error.message; }
      const other = await journal.begin('issue_recalculate', {issue: 26999, snapshot_id: 'snap-1'});
      window.holdPostFor = null; window.releasePost();
      const heldEntry = await first;
      return {sameObjectError, otherKey: other.request_key, otherPhase: other.phase,
        heldKey: heldEntry.request_key, heldPhase: heldEntry.phase,
        entries: (await journal.list()).map(x => [x.operation, x.request.issue, x.request.snapshot_id, x.phase])};
    })()`);
    assert.match(held.sameObjectError, /正在其他页面/, 'two overlapping writes for one issue must stay mutually exclusive');
    assert.equal(held.heldPhase, 'accepted');
    assert.equal(held.otherPhase, 'accepted', 'a write for another issue must not wait on the held lock');
    assert.equal(held.entries.filter(x => x[1] === 26017 && x[2] === 'snap-2').length, 0,
      'the refused write still created a local copy');
    assert.equal(commits, 2, `only the two writes that were allowed to run may reach the server, saw ${commits}`);
    assert.equal(statusQueries, 0, `a write refused by the lock must not query status, saw ${statusQueries}`);
    assert.equal(fences, 0);

    const parked = await evaluate(`(async () => {
      const journal = window.journal, key = '${held.heldKey}';
      window.holdStatusFor = key; window.statusStarted = false;
      const reconciliation = journal.check(key).then(x => ({phase: x.phase}), error => ({error: error.message}));
      if (!await window.settle('statusStarted')) throw new Error('the read-only status query never started');
      let dismissError = '', dismissed = null;
      try { dismissed = await journal.dismiss(key); } catch (error) { dismissError = error.message; }
      let beginError = '', fresh = null;
      try { fresh = await journal.begin('issue_recalculate', {issue: 26017, snapshot_id: 'snap-9'}); } catch (error) { beginError = error.message; }
      window.holdStatusFor = null; window.releaseStatus();
      const reconciliationResult = await reconciliation;
      return {dismissError, dismissedKey: dismissed && dismissed.request_key, beginError,
        freshPhase: fresh && fresh.phase, reconciliationResult,
        remaining: (await journal.list()).map(x => x.request_key), key};
    })()`);
    assert.equal(parked.dismissError, '', `the page refused its own cleanup while its read-only status query was in flight: "${parked.dismissError}"`);
    assert.equal(parked.dismissedKey, parked.key);
    assert.equal(parked.beginError, '', `a read-only query blocked a new write for the same issue: "${parked.beginError}"`);
    assert.equal(parked.freshPhase, 'accepted');
    assert.equal(parked.remaining.includes(parked.key), false, 'the reconciled local copy survived cleanup');
    assert.match(parked.reconciliationResult.error || '', /找不到本机纸面结果请求/,
      `the released reconciliation did not report the vanished copy and instead rewrote it: ${JSON.stringify(parked.reconciliationResult)}`);
    assert.equal(commits, 3, `the new write for the same issue is the only further commit, saw ${commits} commits`);
    assert.equal(statusQueries, 2, `the parked query and the cleanup must each reach status once, saw ${statusQueries} queries`);

    const unfired = await evaluate(`(async () => {
      const journal = window.journal;
      window.blockCommitFor = '26017';
      let created = null, submitError = '';
      try { created = await journal.begin('draw_resolve', {issue: 26017, snapshot_id: 'snap-3'}); } catch (error) { submitError = error.message; }
      window.blockCommitFor = null;
      if (!created) created = (await journal.list()).find(x => x.request.snapshot_id === 'snap-3');
      const key = created.request_key;
      window.holdPostFor = '26017'; window.postStarted = false;
      const resend = journal.continueOriginal(key);
      if (!await window.settle('postStarted')) throw new Error('the resent paper write never reached its POST');
      let fenceError = '';
      try { await journal.fence(key); } catch (error) { fenceError = error.message; }
      window.holdPostFor = null; window.releasePost();
      const continued = await resend;
      return {key, submitError, phase: created.phase, fenceError, continuedPhase: continued.phase,
        entries: (await journal.list()).map(x => [x.request_key, x.phase])};
    })()`);
    assert.match(unfired.submitError, /未发送/);
    assert.equal(unfired.phase, 'submitted', 'a blocked submission must stay pending locally');
    assert.match(unfired.fenceError, /正在其他页面/, 'an in-flight resend must still refuse a competing fence for the same issue');
    assert.equal(unfired.continuedPhase, 'accepted');
    assert.equal(unfired.entries.filter(x => x[0] === unfired.key && x[1] === 'fenced').length, 0,
      'the refused fence still changed the local phase');
    assert.equal(fences, 0, `a write refused by the lock must never reach the fence route, saw ${fences} fences`);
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
