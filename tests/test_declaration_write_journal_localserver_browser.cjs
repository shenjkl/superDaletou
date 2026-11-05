const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const repository = path.resolve(__dirname, '..');
const browser = [
  process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean).find(candidate => fs.existsSync(candidate));
const python = process.env.DLT_PYTHON || path.join(repository, '.venv', 'Scripts', 'python.exe');
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUBMIT_PATH = '/api/custom-origin-declarations';
const FENCE_PATH = '/api/custom-origin-declarations/fence';
const JOURNAL_EXPRESSION = "new Promise((resolve,reject)=>{const r=indexedDB.open('dlt-declaration-write-journal',1);"
  + 'r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result;let all;'
  + "try{all=db.transaction('writes','readonly').objectStore('writes').getAll()}catch(e){db.close();resolve([]);return}"
  + 'all.onsuccess=()=>{db.close();resolve(all.result.sort((a,b)=>a.created_at<b.created_at?-1:1))};'
  + 'all.onerror=()=>{db.close();reject(all.error)}};})';
const PANEL_EXPRESSION = "(() => {const root=document.querySelector('#origin-write-journal');"
  + 'if(!root)return null;return {hidden:root.hidden,text:root.textContent,'
  + "actions:[...root.querySelectorAll('[data-origin-write-action]')].map(b=>b.dataset.originWriteAction).sort().join('|')};})()";

test('Chrome recovers legacy source declarations across LocalServer restart, fence and linked retry', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 180000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'declaration-e2e-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'declaration-e2e-data-'));
  const database = path.join(dataDirectory, 'browser-test.sqlite3');
  const stageFile = path.join(root, 'declaration-e2e-stage.txt');
  let stage = 'seed database';
  const mark = value => { stage = value; fs.writeFileSync(stageFile, value); };
  mark(stage);
  const seedEnv = { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf8' };
  const seeded = spawnSync(python, [path.join(__dirname, 'seed_declaration_browser.py'), dataDirectory], {
    cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
  });
  if (seeded.status !== 0) fs.writeFileSync(path.join(root, 'declaration-e2e-last-error.txt'), `seed database\n${seeded.stderr}`);
  assert.equal(seeded.status, 0, `could not seed declaration database: ${seeded.stderr}`);
  const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(fixture.evaluation_key, 'declaration-browser-legacy');
  const ledger = () => {
    const result = spawnSync(python, [path.join(__dirname, 'seed_declaration_browser.py'), dataDirectory, '--verify'], {
      cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
    });
    assert.equal(result.status, 0, `could not read the declaration ledger: ${result.stderr}`);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  };
  assert.deepEqual(ledger(), { declarations: [], fences: [], retries: [] });

  let serverProcess;
  let chromeProcess;
  let pageSocket;
  let serverOutput = '';
  mark('server startup');
  const stopServer = async proc => {
    if (!proc || proc.exitCode !== null) return;
    proc.kill();
    await new Promise(resolve => {
      let timer;
      const done = () => { clearTimeout(timer); resolve(); };
      timer = setTimeout(done, 5000);
      proc.once('exit', done);
      if (proc.exitCode !== null) done();
    });
    assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'LocalServer did not stop before restart');
  };
  try {
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port: available } = probe.address();
        probe.close(error => error ? reject(error) : resolve(available));
      });
    });
    const startServer = () => {
      serverOutput = '';
      serverProcess = spawn(python, [path.join(__dirname, 'browser_local_server.py'), dataDirectory, String(port)], {
        cwd: repository,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}` },
      });
      serverProcess.stdout.setEncoding('utf8');
      serverProcess.stderr.setEncoding('utf8');
      serverProcess.stderr.on('data', chunk => { serverOutput += chunk; });
      return new Promise((resolve, reject) => {
        let stdout = '';
        const proc = serverProcess;
        const timer = setTimeout(() => reject(new Error(`LocalServer startup timed out: ${serverOutput}`)), 30000);
        proc.once('error', error => { clearTimeout(timer); reject(error); });
        proc.stdout.on('data', chunk => {
          stdout += chunk;
          if (stdout.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(proc); }
          else if (proc.exitCode !== null) { clearTimeout(timer); reject(new Error(`LocalServer exited: ${serverOutput}`)); }
        });
        proc.once('exit', code => {
          if (code !== 0) { clearTimeout(timer); reject(new Error(`LocalServer exited with ${code}: ${serverOutput}`)); }
        });
      });
    };
    await startServer();
    mark('LocalServer started');
    mark('Chrome startup');
    const origin = `http://127.0.0.1:${port}`;
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#backtest`], { windowsHide: true, stdio: 'ignore' });
    const activePortFile = path.join(profile, 'DevToolsActivePort');
    let devtoolsPort;
    for (let i = 0; i < 300; i++) {
      if (chromeProcess.exitCode !== null) throw new Error(`Chrome exited before DevTools started (${chromeProcess.exitCode})`);
      if (fs.existsSync(activePortFile)) {
        devtoolsPort = Number(fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]);
        if (Number.isInteger(devtoolsPort) && devtoolsPort > 0) break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(devtoolsPort, 'Chrome did not expose its DevTools port');
    mark('Chrome DevTools ready');
    const connectDevtools = async url => {
      const ws = new WebSocket(url);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DevTools WebSocket open timed out')), 10000);
        ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
      });
      let nextId = 1;
      const pending = new Map();
      ws.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (!message.id || !pending.has(message.id)) return;
        const handlers = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(handlers.timer);
        message.error ? handlers.reject(new Error(message.error.message)) : handlers.resolve(message.result);
      });
      ws.addEventListener('close', () => {
        for (const [id, handlers] of pending) {
          clearTimeout(handlers.timer);
          handlers.reject(new Error(`DevTools socket closed while waiting for command ${id}`));
        }
        pending.clear();
      });
      const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`DevTools command ${method} timed out`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
      return { socket: ws, send };
    };
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    const page = targets.find(target => target.type === 'page' && target.url === `${origin}/#backtest`);
    assert.ok(page?.webSocketDebuggerUrl, 'backtest page target was not found');
    let connection = await connectDevtools(page.webSocketDebuggerUrl);
    pageSocket = connection.socket;
    mark('connected to backtest page');
    const evaluate = async expression => {
      let result;
      try { result = await connection.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); }
      catch (error) { throw new Error(`${error.message}; expression=${expression.slice(0, 150)}`); }
      if (result.exceptionDetails) throw new Error(result.result?.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await connection.send('Runtime.enable');
    const waitFor = async (expression, description) => {
      for (let i = 0; i < 300; i++) {
        const value = await evaluate(expression);
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`${description} timed out`);
    };
    const poll = async (check, description) => {
      for (let i = 0; i < 300; i++) {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`${description} timed out`);
    };

    // Requests are only ever cut at the browser boundary; LocalServer keeps running its real handlers.
    let dropResponseFor = null;
    let blockRequestFor = null;
    let resolveCut = null;
    const arrivals = { submit: 0, fence: 0 };
    const attempts = { submit: 0, fence: 0 };
    const operationOf = pathname => pathname === SUBMIT_PATH ? 'submit' : pathname === FENCE_PATH ? 'fence' : null;
    const arm = (kind, operation) => {
      if (kind === 'response') dropResponseFor = operation;
      else blockRequestFor = operation;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolveCut = null;
          reject(new Error(`declaration ${operation} never reached the ${kind} interception point`));
        }, 15000);
        resolveCut = value => { clearTimeout(timer); resolve(value); };
      });
    };
    pageSocket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method !== 'Fetch.requestPaused') return;
      const params = message.params;
      const atResponse = typeof params.responseStatusCode === 'number';
      const operation = params.request.method === 'POST' ? operationOf(new URL(params.request.url).pathname) : null;
      const release = () => connection.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      if (!operation) return release();
      if (!atResponse) attempts[operation]++;
      if (!atResponse && blockRequestFor === operation) {
        blockRequestFor = null;
        const cut = resolveCut;
        resolveCut = null;
        cut({ stage: 'request', params });
        connection.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
        return;
      }
      if (atResponse && dropResponseFor === operation && params.responseStatusCode === 200) {
        dropResponseFor = null;
        const cut = resolveCut;
        resolveCut = null;
        cut({ stage: 'response', params });
        return;
      }
      if (!atResponse) arrivals[operation]++;
      release();
    });
    await connection.send('Fetch.enable', { patterns: [
      { urlPattern: `${origin}${SUBMIT_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${origin}${SUBMIT_PATH}*`, requestStage: 'Response' },
    ] });

    mark('waiting for the backtest page');
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + ' && Boolean(window.DeclarationWriteJournal) && Boolean(document.querySelector(\'#origin-write-journal\'))',
      'backtest page did not become ready against LocalServer');
    const formSelector = `form.legacy-origin-form[data-evaluation="${fixture.evaluation_key}"]`;
    await waitFor(`!!document.querySelector(${JSON.stringify(formSelector)})`, 'the legacy source declaration form was not rendered');
    const readJournal = () => evaluate(JOURNAL_EXPRESSION);
    const panel = () => evaluate(PANEL_EXPRESSION);
    const waitForPanelText = (needles, description) => {
      const condition = needles.map(needle => `text.includes(${JSON.stringify(needle)})`).join(' && ');
      return waitFor(`(() => {const root=document.querySelector('#origin-write-journal');if(!root||root.hidden)return false;`
        + `const text=root.textContent;return (${condition});})()`, description);
    };
    const waitForPanelActions = expected => waitFor(
      "(() => {const root=document.querySelector('#origin-write-journal');if(!root||root.hidden)return false;"
      + "const actions=[...root.querySelectorAll('[data-origin-write-action]')].map(b=>b.dataset.originWriteAction).sort().join('|');"
      + `return actions===${JSON.stringify(expected)};})()`, `the pending panel did not offer exactly ${expected}`);
    const clickAction = (action, eventId) => waitFor(
      '(() => {const button=document.querySelector('
      + JSON.stringify(`#origin-write-journal [data-origin-write-action="${action}"][data-event="${eventId}"]`)
      + ');if(!button)return false;window.confirm=()=>true;button.click();return true;})()',
      `the ${action} control for ${eventId} never became available`);
    const waitForJournalIdle = () => waitFor('navigator.locks.query().then(state => '
      + '!state.held.concat(state.pending).some(lock => lock.name.startsWith(\'dlt-declaration-write:\')))',
      'declaration write locks never released');
    const fillForm = ({ kind, issue, reason }) => evaluate(`(() => {const form=document.querySelector(${JSON.stringify(formSelector)});`
      + 'if(!form)return null;const details=form.closest(\'details\');if(details)details.open=true;'
      + `const select=form.querySelector('[name=kind]');select.value=${JSON.stringify(kind)};`
      + 'select.dispatchEvent(new Event(\'change\',{bubbles:true}));'
      + `const issueInput=form.querySelector('[name=issue]');issueInput.value=${JSON.stringify(issue || '')};`
      + `const reasonInput=form.querySelector('[name=reason]');reasonInput.value=${JSON.stringify(reason)};`
      + 'reasonInput.dispatchEvent(new Event(\'input\',{bubbles:true}));'
      + 'const confirmInput=form.querySelector(\'[name=confirm]\');confirmInput.checked=true;'
      + 'confirmInput.dispatchEvent(new Event(\'change\',{bubbles:true}));'
      + 'return {valid:form.checkValidity(),issueDisabled:issueInput.disabled};})()');

    mark('phase 1: committed declaration with a lost response');
    const savedReason = '浏览器恢复验收：已保存但响应中断';
    assert.deepEqual(await fillForm({ kind: 'synthetic', reason: savedReason }), { valid: true, issueDisabled: true });
    const dropped = arm('response', 'submit');
    await evaluate(`document.querySelector(${JSON.stringify(formSelector)}).requestSubmit()`);
    const cut = await dropped;
    assert.equal(cut.stage, 'response');
    assert.equal(cut.params.responseStatusCode, 200, 'the declaration was not accepted by LocalServer');
    await connection.send('Fetch.failRequest', { requestId: cut.params.requestId, errorReason: 'ConnectionReset' });
    await waitForJournalIdle();
    const pending = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 1 ? entries[0] : null;
    }, 'the pending declaration was not retained in real IndexedDB');
    assert.match(pending.event_id, UUID_V4);
    assert.equal(pending.version, 1);
    assert.equal(pending.phase, 'submitted');
    assert.equal(pending.retry_of, null);
    assert.equal(pending.request.reason, savedReason);
    assert.equal(pending.request.kind, 'synthetic');
    assert.equal(pending.request.issue, null);
    assert.equal(pending.request.confirmed, true);
    assert.equal(pending.request.evaluation_key, fixture.evaluation_key);
    assert.match(pending.request_sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(pending.submission_state, 'not_sent');
    assert.equal(attempts.submit, 1);
    assert.equal(arrivals.submit, 1);
    assert.equal(arrivals.fence, 0);
    const rows = await poll(() => {
      const current = ledger();
      return current.declarations.length === 1 ? current : null;
    }, 'LocalServer did not save the declaration the browser lost');
    assert.equal(rows.declarations[0].event_id, pending.event_id);
    assert.equal(rows.declarations[0].reason, savedReason);
    assert.deepEqual(rows.fences, []);
    assert.deepEqual(rows.retries, []);
    mark('phase 1: restart LocalServer and reload');

    const oldPid = serverProcess.pid;
    await stopServer(serverProcess);
    await startServer();
    assert.notEqual(serverProcess.pid, oldPid, 'LocalServer was not restarted as a new process');
    await connection.send('Page.reload', { ignoreCache: true });
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + ' && Boolean(window.DeclarationWriteJournal)', 'the application did not reload after the server restart');
    await waitForPanelText(['服务端已保存', pending.event_id, '人工设定的假设值', savedReason],
      'the recovered declaration was not shown as saved after the restart');
    await waitForPanelActions('check|dismiss');
    const recovered = await readJournal();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].event_id, pending.event_id, 'recovery must reuse the original request id');
    assert.equal(recovered[0].phase, 'accepted');
    assert.equal(recovered[0].request_sha256, pending.request_sha256);
    assert.equal(arrivals.submit, 1, 'the reload must not resend the declaration POST');
    assert.equal(attempts.submit, 1);

    const statusQuery = await evaluate(`fetch('/api/custom-origin-declaration-writes?' + new URLSearchParams(`
      + `{event_id:${JSON.stringify(pending.event_id)},request_sha256:${JSON.stringify(pending.request_sha256)}}),`
      + "{credentials:'same-origin'}).then(response => response.json())");
    assert.equal(statusQuery.write.status, 'accepted');
    assert.equal(statusQuery.write.record.reason, savedReason);
    assert.equal(statusQuery.write.retry_of, null);

    mark('phase 1: cleanup after verification');
    await clickAction('dismiss', pending.event_id);
    await waitForJournalIdle();
    await poll(async () => (await readJournal()).length === 0, 'the verified IndexedDB copy was not cleaned from the product UI');
    assert.equal((await panel()).hidden, true, 'the pending panel must hide once every copy is verified');
    assert.equal(ledger().declarations.length, 1, 'cleanup must not remove the server-side append-only record');
    assert.equal(arrivals.submit, 1);

    mark('phase 2: a declaration the server never received');
    const blockedReason = '浏览器封止验收：连接中断前确定未发送';
    const blocked = arm('request', 'submit');
    assert.deepEqual(await fillForm({ kind: 'historical', issue: fixture.history_cutoff_issue, reason: blockedReason }),
      { valid: true, issueDisabled: false });
    await evaluate(`document.querySelector(${JSON.stringify(formSelector)}).requestSubmit()`);
    assert.equal((await blocked).stage, 'request', 'the never-sent declaration must be cut before the wire');
    await waitForJournalIdle();
    const neverSent = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 1 ? entries[0] : null;
    }, 'the never-sent declaration was not retained in real IndexedDB');
    assert.equal(neverSent.phase, 'submitted');
    assert.equal(neverSent.retry_of, null);
    assert.equal(neverSent.request.kind, 'historical');
    assert.equal(neverSent.request.issue, fixture.history_cutoff_issue);
    assert.notEqual(neverSent.event_id, pending.event_id);
    assert.equal(attempts.submit, 2, 'the blocked attempt is the only extra submission');
    assert.equal(arrivals.submit, 1, 'the blocked declaration must never reach LocalServer');
    // Phase 1's declaration is append-only and stays in the ledger; only its count must not grow.
    const baseline = ledger();
    assert.equal(baseline.declarations.length, 1);
    assert.deepEqual(baseline.declarations.map(row => row.event_id), [pending.event_id]);

    // Deliberately no reload: the page's own reconnect loop has to re-verify before the pending copy is actionable.
    mark('phase 2: waiting for the page to reconnect on its own');
    await waitFor("document.body.dataset.serverStatus==='verified'", 'the page did not recover its own connection');
    await waitForPanelText(['提交结果待确认', neverSent.event_id, '查无记录仍表示结果未知'],
      'the pending declaration was not shown as awaiting confirmation');
    await waitForPanelActions('check|continue|fence');
    assert.equal(arrivals.submit, 1, 're-verification must not resend the blocked declaration');
    assert.equal(ledger().declarations.length, 1, 'the blocked declaration left a server-side record');

    mark('phase 2: querying the unknown request');
    await clickAction('check', neverSent.event_id);
    await waitForJournalIdle();
    assert.equal(arrivals.submit, 1, 'a status query must never turn into a new declaration');
    assert.equal(ledger().declarations.length, 1, 'a status query must not save a declaration');
    await waitForPanelText(['提交结果待确认'], 'an unknown declaration must stay awaiting confirmation');

    mark('phase 2: fence the never-sent request');
    await clickAction('fence', neverSent.event_id);
    await waitForJournalIdle();
    assert.equal(arrivals.fence, 1);
    assert.equal(arrivals.submit, 1, 'fencing must not resend the original declaration');
    await waitForPanelText(['原请求已封止', '原请求已无法提交；关联重试会沿用同一声明内容。'],
      'the fenced declaration was not shown as fenced');
    await waitForPanelActions('check|dismiss|retry');
    assert.deepEqual(ledger().fences, [{ event_id: neverSent.event_id, request_sha256: neverSent.request_sha256 }]);
    assert.equal(ledger().declarations.length, 1, 'a fence must not save the declaration');

    mark('phase 2: linked retry of the fenced request');
    await clickAction('retry', neverSent.event_id);
    await waitForJournalIdle();
    assert.equal(arrivals.submit, 2, 'the linked retry must submit exactly once');
    const withRetry = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 2 ? entries : null;
    }, 'the linked retry was not stored in real IndexedDB');
    const [fencedParent, retried] = withRetry;
    assert.equal(fencedParent.event_id, neverSent.event_id);
    assert.equal(fencedParent.phase, 'fenced');
    assert.equal(retried.retry_of, neverSent.event_id);
    assert.match(retried.event_id, UUID_V4);
    assert.notEqual(retried.event_id, neverSent.event_id, 'a linked retry must mint a new request id');
    assert.equal(retried.phase, 'accepted');
    assert.equal(retried.request_sha256, neverSent.request_sha256);
    assert.equal(retried.request.reason, blockedReason);
    await waitForPanelText(['服务端已保存', `关联原请求 ${neverSent.event_id}`],
      'the linked retry was not shown as saved together with its original request');
    const afterRetry = ledger();
    assert.equal(afterRetry.declarations.length, 2);
    const savedRetry = afterRetry.declarations.find(row => row.event_id === retried.event_id);
    assert.equal(afterRetry.declarations[0].event_id, pending.event_id, 'the first declaration must stay untouched');
    assert.equal(savedRetry.kind, 'historical');
    assert.equal(savedRetry.issue, fixture.history_cutoff_issue);
    assert.equal(savedRetry.reason, blockedReason);
    assert.deepEqual(afterRetry.retries, [{ event_id: retried.event_id, retry_of: neverSent.event_id }]);

    mark('phase 2: a second retry of the same fence is refused');
    await clickAction('retry', neverSent.event_id);
    await waitForJournalIdle();
    assert.equal(arrivals.submit, 3, 'the second retry attempt did reach the server and was refused there');
    const withDuplicate = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 3 ? entries : null;
    }, 'the refused retry was not retained locally');
    const duplicate = withDuplicate[2];
    assert.equal(duplicate.phase, 'rejected');
    assert.equal(duplicate.retry_of, neverSent.event_id);
    assert.notEqual(duplicate.event_id, retried.event_id);
    await waitForPanelText(['服务端已拒绝'], 'the refused retry was not shown as rejected');
    const refused = ledger();
    assert.equal(refused.declarations.length, 2, 'the refused second retry must not save a third declaration');
    assert.equal(refused.declarations.some(row => row.event_id === duplicate.event_id), false,
      'the refused retry left a server-side declaration even though the write was rejected');
    assert.deepEqual(refused.retries, [{ event_id: retried.event_id, retry_of: neverSent.event_id }]);
    assert.deepEqual(refused.fences, [{ event_id: neverSent.event_id, request_sha256: neverSent.request_sha256 }]);

    mark('phase 2: cleanup of every local copy');
    for (const entry of withDuplicate) {
      await clickAction('dismiss', entry.event_id);
      await waitForJournalIdle();
    }
    await poll(async () => (await readJournal()).length === 0, 'local copies survived after every confirmation');
    assert.equal((await panel()).hidden, true);
    const final = ledger();
    assert.equal(final.declarations.length, 2, 'both accepted declarations must stay append-only');
    assert.deepEqual(final.declarations.map(row => row.kind), ['synthetic', 'historical']);
    assert.equal(final.fences.length, 1);
    assert.equal(final.retries.length, 1);
    assert.equal(arrivals.fence, 1);
    assert.equal(arrivals.submit, 3);

    const integrity = await evaluate("fetch('/api/integrity',{credentials:'same-origin'}).then(response => response.json())");
    assert.equal(integrity.check.status, 'passed', JSON.stringify(integrity.check.failures || integrity.check));
  } catch (error) {
    fs.writeFileSync(stageFile, `failed at: ${stage}`);
    fs.writeFileSync(path.join(root, 'declaration-e2e-last-error.txt'), `${stage}\n${error?.stack || error}\n${serverOutput}`);
    console.error(error?.stack || error);
    throw error;
  } finally {
    mark(`cleanup start (chrome=${chromeProcess?.exitCode}, server=${serverProcess?.exitCode})`);
    try {
      if (pageSocket && pageSocket.readyState === WebSocket.OPEN) pageSocket.close();
      if (chromeProcess && chromeProcess.exitCode === null) {
        chromeProcess.kill();
        const exited = await Promise.race([
          new Promise(resolve => chromeProcess.once('exit', () => resolve(true))),
          new Promise(resolve => setTimeout(() => resolve(false), 5000)),
        ]);
        if (!exited && chromeProcess.pid) {
          spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/T', '/F', '/PID', String(chromeProcess.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        }
      }
      if (serverProcess && serverProcess.exitCode === null) await stopServer(serverProcess);
      mark('cleanup complete');
    } catch (error) {
      fs.writeFileSync(path.join(root, 'declaration-e2e-last-error.txt'), `cleanup: ${error?.stack || error}\n${serverOutput}`);
      throw error;
    }
  }
});
