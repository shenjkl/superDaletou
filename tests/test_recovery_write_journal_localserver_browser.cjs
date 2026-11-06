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

const PREPARE_PATH = '/api/encrypted-backup/prepare-candidate';
const FENCE_PATH = '/api/recovery-writes/fence';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const JOURNAL_EXPRESSION = `(async () => {
  const entries = await window.SourceWriteJournal.browserStore(window.indexedDB).list();
  return entries.map(entry => ({ operation: entry.operation, request_key: entry.request_key,
    request_sha256: entry.request_sha256, retry_of: entry.retry_of, phase: entry.phase,
    submission_state: entry.submission_state || null, created_at: entry.created_at,
    request: entry.request, body: entry.body, server_result: entry.server_result || null,
    raw: JSON.stringify(entry) }));
})()`;

const PANEL_EXPRESSION = '(() => {const root=document.getElementById(\'restore-write-journal\');'
  + 'if(!root)return null;return {text:root.textContent,articles:root.querySelectorAll(\'article\').length,'
  + 'actions:[...root.querySelectorAll(\'[data-recovery-write]\')].map(b=>b.dataset.recoveryWrite).sort().join(\'|\'),'
  + 'keys:[...new Set([...root.querySelectorAll(\'[data-recovery-write]\')].map(b=>b.dataset.request))].sort().join(\'|\')};})()';

test('Chrome recovers encrypted-snapshot candidate writes across LocalServer restart, fence and re-targeted retry', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 240000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.join(path.resolve(repository, '.tmp'), 'recovery-browser');
  assert.ok(root.startsWith(allowed + path.sep) || root === allowed,
    'recovery browser test directory must be inside repository .tmp\\recovery-browser');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'recovery-e2e-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'recovery-e2e-data-'));
  const stageFile = path.join(root, 'recovery-e2e-stage.txt');
  let stage = 'seed encrypted snapshot';
  const mark = value => { stage = value; fs.writeFileSync(stageFile, `${value}\n`); };
  mark(stage);
  const seedEnv = { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf-8' };
  const runSeed = args => {
    const result = spawnSync(python, [path.join(__dirname, 'seed_recovery_browser.py'), dataDirectory, ...args], {
      cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
    });
    return result;
  };

  let serverProcess;
  let chromeProcess;
  let pageSocket;
  let serverOutput = '';

  const stopServer = async proc => {
    if (!proc || proc.exitCode !== null) return;
    proc.kill();
    await new Promise(resolve => {
      let timer;
      const done = () => { clearTimeout(timer); resolve(); };
      timer = setTimeout(done, 8000);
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
        probe.close(error => (error ? reject(error) : resolve(available)));
      });
    });
    const startServer = () => {
      serverOutput = '';
      serverProcess = spawn(python, [path.join(__dirname, 'browser_local_server.py'), dataDirectory, String(port)], {
        cwd: repository,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf-8' },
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
    mark('server startup');
    await startServer();

    mark('seed encrypted snapshot');
    const seeded = runSeed([]);
    if (seeded.status !== 0) {
      fs.writeFileSync(path.join(root, 'recovery-e2e-last-error.txt'), `seed\n${seeded.stdout}\n${seeded.stderr}`);
    }
    assert.equal(seeded.status, 0, `could not seed the encrypted snapshot: ${seeded.stderr}`);
    const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(fixture.created.status, 'encrypted_snapshot_created');
    assert.ok(fs.existsSync(fixture.snapshot), 'the seeded encrypted snapshot is missing');
    const password = fixture.password;
    const ledger = () => {
      const result = runSeed(['--verify']);
      assert.equal(result.status, 0, `could not read the recovery ledger: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    };
    const baseline = ledger();
    assert.deepEqual(baseline.requests, [], 'the shared write ledger must start empty for this family');
    assert.deepEqual(baseline.fences, []);
    assert.deepEqual(baseline.retries, []);
    assert.deepEqual(baseline.candidates, [], 'no candidate file may exist before the first prepare');

    const origin = `http://127.0.0.1:${port}`;
    mark('Chrome startup');
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#data`], { windowsHide: true, stdio: 'ignore' });
    const activePortFile = path.join(profile, 'DevToolsActivePort');
    let devtoolsPort;
    for (let attempt = 0; attempt < 300; attempt++) {
      if (chromeProcess.exitCode !== null) throw new Error(`Chrome exited before DevTools started (${chromeProcess.exitCode})`);
      if (fs.existsSync(activePortFile)) {
        devtoolsPort = Number(fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]);
        if (Number.isInteger(devtoolsPort) && devtoolsPort > 0) break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(devtoolsPort, 'Chrome did not expose its DevTools port');
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    const page = targets.find(target => target.type === 'page' && target.url === `${origin}/#data`);
    assert.ok(page?.webSocketDebuggerUrl, 'the data page target was not found');

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    pageSocket = ws;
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
      for (const handlers of pending.values()) {
        clearTimeout(handlers.timer);
        handlers.reject(new Error('DevTools socket closed while a command was in flight'));
      }
      pending.clear();
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`DevTools command ${method} timed out`));
      }, 20000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      let result;
      try { result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); }
      catch (error) { throw new Error(`${error.message}; expression=${expression.slice(0, 160)}`); }
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
      }
      return result.result.value;
    };
    const waitFor = async (expression, description, rounds = 300, pause = 100) => {
      for (let attempt = 0; attempt < rounds; attempt++) {
        if (await evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, pause));
      }
      const context = await evaluate('document.body.dataset.serverStatus').catch(() => 'unknown');
      throw new Error(`timed out waiting for ${description} (stage: ${stage}, serverStatus: ${context}, `
        + `server output: ${serverOutput.slice(-500)})`);
    };
    const poll = async (check, description, rounds = 300) => {
      for (let attempt = 0; attempt < rounds; attempt++) {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`timed out waiting for ${description} (stage: ${stage})`);
    };
    mark('DevTools connected');
    await send('Runtime.enable');

    // Cutting only happens at the browser boundary; LocalServer keeps running its real handlers,
    // so an arrival counted here is a request the real server actually received and processed.
    let dropResponseFor = null;
    let blockRequestFor = null;
    let resolveCut = null;
    const attempts = { prepare: 0, fence: 0 };
    const arrivals = { prepare: 0, fence: 0 };
    const outbound = { prepare: [], fence: [] };
    const operationOf = pathname => pathname === PREPARE_PATH ? 'prepare' : pathname === FENCE_PATH ? 'fence' : null;
    const arm = (kind, operation) => {
      if (kind === 'response') dropResponseFor = operation;
      else blockRequestFor = operation;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolveCut = null;
          reject(new Error(`recovery ${operation} never reached the ${kind} interception point; `
            + `stage=${stage}; server=${serverOutput.slice(-400)}`));
        }, 40000);
        resolveCut = value => { clearTimeout(timer); resolve(value); };
      });
    };
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method !== 'Fetch.requestPaused') return;
      const params = message.params;
      const atResponse = typeof params.responseStatusCode === 'number';
      const operation = params.request.method === 'POST' ? operationOf(new URL(params.request.url).pathname) : null;
      // A response-stage pause must be released with continueResponse; keep the request-stage
      // path as the fallback so a non-targeted request is never left hanging in the browser.
      const release = () => (atResponse
        ? send('Fetch.continueResponse', { requestId: params.requestId })
          .then(() => undefined)
          .catch(() => send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {}))
        : send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {}));
      if (!operation) return release();
      if (!atResponse) {
        attempts[operation]++;
        outbound[operation].push(String(params.request.postData || ''));
      }
      if (!atResponse && blockRequestFor === operation) {
        blockRequestFor = null;
        const cut = resolveCut;
        resolveCut = null;
        cut({ stage: 'request', params });
        send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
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
    await send('Fetch.enable', { patterns: [
      { urlPattern: `${origin}${PREPARE_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${origin}${PREPARE_PATH}*`, requestStage: 'Response' },
      { urlPattern: `${origin}${FENCE_PATH}*`, requestStage: 'Request' },
    ] });

    mark('waiting for the data page');
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + ' && Boolean(window.SourceWriteJournal) && Boolean(document.getElementById(\'restore-prepare-form\'))'
      + ' && Boolean(document.getElementById(\'restore-write-journal\'))',
      'the data page and recovery panel to boot against LocalServer', 600);

    const readJournal = () => evaluate(JOURNAL_EXPRESSION);
    const panel = () => evaluate(PANEL_EXPRESSION);
    const waitForPanelText = (needles, description) => {
      const condition = needles.map(needle => `text.includes(${JSON.stringify(needle)})`).join(' && ');
      return waitFor(`(() => {const root=document.getElementById('restore-write-journal');if(!root)return false;`
        + `const text=root.textContent;return (${condition});})()`, description, 600);
    };
    const waitForPanelActions = (expected, description) => waitFor(
      '(() => {const root=document.getElementById(\'restore-write-journal\');if(!root)return false;'
      + 'const actions=[...root.querySelectorAll(\'[data-recovery-write]\')]'
      + '.map(b=>b.dataset.recoveryWrite).sort().join(\'|\');'
      + `return actions===${JSON.stringify(expected)};})()`,
      description || `the recovery panel did not offer exactly ${expected}`);
    const waitForJournalIdle = () => waitFor('navigator.locks.query().then(state => '
      + '!state.held.concat(state.pending).some(lock => lock.name.startsWith(\'dlt-source-write:\')))',
      'recovery write locks never released', 600);
    const clickAction = (action, requestKey, rounds = 600) => waitFor('(() => {const button=document.querySelector('
      + JSON.stringify(`#restore-write-journal [data-recovery-write="${action}"][data-request="${requestKey}"]`)
      + ');if(!button)return false;window.confirm=()=>true;button.click();return true;})()',
      `the ${action} control for ${requestKey} never became available`, rounds);
    const readToast = () => evaluate('(() => {const toast=document.getElementById(\'toast\');'
      + 'const text=toast && !toast.hidden ? toast.textContent : \'\';'
      + 'if(toast){toast.hidden=true;toast.textContent=\'\';}return text;})()');
    const readFormStatus = () => evaluate('(() => {const s=document.getElementById(\'restore-prepare-status\');'
      + 'return s ? s.textContent : \'\';})()');
    const diagnostics = async () => {
      const page = await evaluate('(() => {const root=document.getElementById(\'restore-write-journal\');'
        + 'const toast=document.getElementById(\'toast\');'
        + 'return {hash:location.hash,serverStatus:document.body.dataset.serverStatus,'
        + 'panel:root?root.innerHTML.slice(0,700):\'(no panel)\','
        + 'toast:toast && !toast.hidden ? toast.textContent : \'\'};})()')
        .catch(error => ({ evaluateFailed: String(error.message).slice(0, 200) }));
      const journal = await readJournal()
        .catch(error => ({ readFailed: String(error.message).slice(0, 200) }));
      return JSON.stringify({ page, journal: Array.isArray(journal)
        ? journal.map(entry => ({ key: entry.request_key, phase: entry.phase, submission: entry.submission_state }))
        : journal }).slice(0, 2000);
    };
    // Every panel action starts with a guarded status query, so a click can fail inside the page
    // and never reach the network. Retrying while the counter is still zero keeps the acceptance
    // honest (the write must be sent exactly once) and keeps the page's own error as the evidence.
    const clickUntilSent = async (action, requestKey, counter, description) => {
      const errors = [];
      for (let round = 0; round < 12; round++) {
        await readToast();
        let clickFailure = null;
        try { await clickAction(action, requestKey, 50); }
        catch (error) { clickFailure = error.message; }
        await waitForJournalIdle();
        if (counter() > 0) return;
        errors.push(`round ${round + 1}: ${clickFailure || (await readToast()) || '(nothing happened)'}`);
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      throw new Error(`the ${description} action never reached LocalServer (stage: ${stage}, `
        + `attempts: ${JSON.stringify(errors).slice(0, 900)}, state: ${await diagnostics()})`);
    };
    const fillPrepare = destination => evaluate('(() => {const form=document.getElementById(\'restore-prepare-form\');'
      + 'if(!form)return null;const details=form.closest(\'details\');if(details)details.open=true;'
      + `form.querySelector('[name=source]').value=${JSON.stringify(fixture.snapshot)};`
      + `form.querySelector('[name=destination]').value=${JSON.stringify(destination)};`
      + `form.querySelector('[name=password]').value=${JSON.stringify(password)};`
      + 'const box=form.querySelector(\'[name=acknowledge]\');box.checked=true;'
      + 'box.dispatchEvent(new Event(\'change\',{bubbles:true}));'
      + 'return {valid:form.checkValidity(),status:document.getElementById(\'restore-prepare-status\').textContent};})()');
    const candidatePath = name => path.join(dataDirectory, 'restore', name);

    mark('phase 1: prepare a candidate and lose the committed response');
    const firstCandidate = candidatePath('candidate-1.sqlite');
    assert.equal((await fillPrepare(firstCandidate)).valid, true,
      'the recovery prepare form must be fillable through the product fields');
    const dropped = arm('response', 'prepare');
    await evaluate('document.getElementById(\'restore-prepare-form\').requestSubmit(); 1');
    const cut = await dropped;
    assert.equal(cut.stage, 'response');
    assert.equal(cut.params.responseStatusCode, 200, 'LocalServer did not accept the prepare request');
    await send('Fetch.failRequest', { requestId: cut.params.requestId, errorReason: 'ConnectionReset' });
    await waitForJournalIdle();

    const pendingRow = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 1 ? entries[0] : null;
    }, 'the interrupted prepare request was not retained in real IndexedDB');
    assert.equal(pendingRow.operation, 'recovery_prepare');
    assert.match(pendingRow.request_key, UUID_V4);
    assert.match(pendingRow.request_sha256, /^[0-9a-f]{64}$/);
    assert.equal(pendingRow.phase, 'submitted', 'a lost response must stay awaiting confirmation');
    assert.equal(pendingRow.retry_of, null);
    assert.notEqual(pendingRow.submission_state, 'not_sent', 'the request really left the browser');
    assert.deepEqual(pendingRow.request, { source: fixture.snapshot,
      destination: firstCandidate, acknowledge: true },
    'the machine copy must keep exactly the digest-bound request fields');
    assert.deepEqual(pendingRow.body, pendingRow.request, 'the outbound body must equal the hashed request');
    assert.ok(!pendingRow.raw.includes('password'), 'the recovery passphrase must never be stored on the machine');
    assert.equal(attempts.prepare, 1);
    assert.equal(arrivals.prepare, 1);
    assert.ok(outbound.prepare[0].includes('"password"'), 'the outbound prepare body must carry the passphrase');
    assert.ok(outbound.prepare[0].includes(pendingRow.request_key), 'the outbound body must reuse the machine request key');

    await waitForPanelText(['准备候选', 'submitted', pendingRow.request_key],
      'the pending prepare row was not shown as awaiting confirmation');
    await waitForPanelActions('check|continue|fence', 'a submitted recovery row must offer query, continue and fence');
    const pendingPanel = await panel();
    assert.equal(pendingPanel.articles, 1);
    assert.deepEqual(pendingPanel.keys.split('|'), [pendingRow.request_key]);
    assert.ok(!pendingPanel.text.includes(password), 'the passphrase must never reach the pending panel');

    mark('phase 1: the side effect really landed');
    const landed = await poll(() => {
      const current = ledger();
      return current.requests.length === 1 ? current : null;
    }, 'LocalServer did not record an accepted prepare receipt');
    assert.equal(landed.requests.length, 1);
    assert.equal(landed.requests[0].request_key, pendingRow.request_key);
    assert.equal(landed.requests[0].operation, 'recovery_prepare');
    assert.equal(landed.requests[0].request_sha256, pendingRow.request_sha256);
    assert.equal(landed.requests[0].retry_of, null);
    assert.equal(landed.requests[0].result.status, 'prepared', 'the prepared receipt must describe the real outcome');
    assert.deepEqual(landed.fences, []);
    assert.deepEqual(landed.retries, []);
    assert.equal(landed.candidates.length, 1, 'exactly one plaintext candidate file must exist');
    assert.equal(landed.candidates[0].name, 'candidate-1.sqlite');
    assert.equal(landed.candidates[0].quarantined, true, 'a prepared candidate must stay quarantined');
    assert.deepEqual(landed.candidates[0].receipts, [{ request_key: pendingRow.request_key,
      operation: 'recovery_prepare', request_sha256: pendingRow.request_sha256 }],
    'the target database must carry the immutable write receipt bound to the request');

    mark('phase 1: restart LocalServer as a new process and reload the page');
    const oldPid = serverProcess.pid;
    await stopServer(serverProcess);
    await startServer();
    assert.notEqual(serverProcess.pid, oldPid, 'LocalServer was not restarted as a new OS process');
    await send('Page.reload', { ignoreCache: true });
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + ' && Boolean(document.getElementById(\'restore-write-journal\'))',
      'the data page to boot again after the LocalServer restart', 600);
    await waitForPanelText([pendingRow.request_key], 'the recovery panel did not recover the machine copy after restart');
    const recoveredRow = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 1 && entries[0].phase === 'accepted' ? entries[0] : null;
    }, 'the pending prepare was not recovered to accepted from real IndexedDB');
    assert.equal(recoveredRow.request_key, pendingRow.request_key, 'recovery must reuse the original request key');
    assert.equal(recoveredRow.request_sha256, pendingRow.request_sha256);
    assert.equal(recoveredRow.operation, 'recovery_prepare');
    assert.equal(recoveredRow.server_result.status, 'prepared', 'the recovered receipt must match the server result');
    assert.ok(!recoveredRow.raw.includes('password'), 'the recovered machine copy must still hold no passphrase');
    assert.equal(arrivals.prepare, 1, 'reloading after a restart must not resend the prepare POST');
    assert.equal(attempts.prepare, 1);
    assert.equal(attempts.fence, 0);
    await waitForPanelActions('check|dismiss', 'a recovered accepted row must offer query and verified cleanup');
    await waitForPanelText(['准备候选', 'accepted', pendingRow.request_key],
      'the recovered row must be labelled as an accepted prepare');

    const directStatus = await evaluate('fetch(\'/api/recovery-write-status?\' + new URLSearchParams('
      + `{request_key:${JSON.stringify(pendingRow.request_key)},operation:'recovery_prepare',`
      + `request_sha256:${JSON.stringify(pendingRow.request_sha256)}}),{credentials:'same-origin'})`
      + '.then(response => response.json())');
    assert.equal(directStatus.write.status, 'accepted');
    assert.equal(directStatus.write.operation, 'recovery_prepare');
    assert.equal(directStatus.write.retry_of, null);
    assert.equal(directStatus.write.result.status, 'prepared');

    mark('phase 1: verified cleanup keeps the append-only ledger');
    await clickAction('dismiss', pendingRow.request_key);
    await waitForJournalIdle();
    await poll(async () => ((await readJournal()).length === 0 ? true : null),
      'the verified machine copy was not cleaned from the product UI');
    const afterCleanup = ledger();
    assert.equal(afterCleanup.candidates.length, 1, 'cleanup must not delete the candidate file');
    assert.equal(afterCleanup.requests.length, 1, 'cleanup must not remove the append-only server receipt');
    const emptyPanel = await panel();
    assert.equal(emptyPanel.text.trim(), '', 'the recovery panel must clear once no machine copy remains');

    mark('phase 2: a prepare the server never received');
    const secondCandidate = candidatePath('candidate-2.sqlite');
    assert.equal((await fillPrepare(secondCandidate)).valid, true,
      'the second prepare form must be fillable through the product fields');
    const refused = arm('request', 'prepare');
    await evaluate('document.getElementById(\'restore-prepare-form\').requestSubmit(); 1');
    const refusedCut = await refused;
    assert.equal(refusedCut.stage, 'request', 'the blocked prepare must be cut before it leaves the browser');
    await waitForJournalIdle();
    assert.equal(attempts.prepare, 2, 'the blocked prepare was attempted once more');
    assert.equal(arrivals.prepare, 1, 'the blocked prepare must never reach LocalServer');
    const neverSent = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 1 && entries[0].request.destination === secondCandidate
        ? entries[0] : null;
    }, 'the blocked prepare was not retained in real IndexedDB');
    assert.notEqual(neverSent.request_key, pendingRow.request_key);
    assert.equal(neverSent.phase, 'submitted');
    const blockedLedger = ledger();
    assert.equal(blockedLedger.requests.length, 1, 'a blocked prepare must not add a server receipt');
    assert.deepEqual(blockedLedger.candidates.map(candidate => candidate.name), ['candidate-1.sqlite'],
      'a blocked prepare must not create a candidate file');
    assert.equal(fs.existsSync(secondCandidate), false, 'the second candidate file must not exist');
    await waitForPanelText(['准备候选', 'submitted', neverSent.request_key],
      'the blocked prepare row was not shown as awaiting confirmation');
    await waitForPanelActions('check|continue|fence');

    mark('phase 2: querying an unknown request must not resend it');
    await clickAction('check', neverSent.request_key);
    await waitForJournalIdle();
    await waitFor("document.body.dataset.serverStatus==='verified'", 'the page to re-verify the local connection', 600);
    await clickAction('check', neverSent.request_key);
    await waitForJournalIdle();
    assert.equal(attempts.prepare, 2, 'a status query must never turn into a new prepare POST');
    assert.equal(arrivals.prepare, 1);
    const stillPending = await readJournal();
    assert.equal(stillPending.length, 1);
    assert.equal(stillPending[0].phase, 'submitted', 'an unknown server state must stay awaiting confirmation');
    assert.deepEqual(ledger().requests.length, 1);

    mark('phase 2: fence the never-arrived request');
    await clickUntilSent('fence', neverSent.request_key, () => attempts.fence, 'recovery fence');
    assert.equal(attempts.fence, 1, 'the fence must be sent exactly once');
    assert.equal(arrivals.fence, 1, 'the fence must reach LocalServer once');
    assert.equal(attempts.prepare, 2, 'fencing must not resend the original prepare');
    const fencedRow = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 1 && entries[0].phase === 'fenced' ? entries[0] : null;
    }, 'the blocked prepare was not fenced by the product UI');
    assert.equal(fencedRow.request_key, neverSent.request_key);
    assert.equal(fencedRow.request_sha256, neverSent.request_sha256);
    const fenceLedger = ledger();
    assert.equal(fenceLedger.fences.length, 1, 'the fence must be recorded exactly once');
    assert.equal(fenceLedger.fences[0].request_key, neverSent.request_key);
    assert.equal(fenceLedger.fences[0].request_sha256, neverSent.request_sha256);
    assert.deepEqual(fenceLedger.fences[0].request, fencedRow.request);
    assert.equal(fenceLedger.requests.length, 1, 'fencing must not touch the accepted phase-1 receipt');
    assert.deepEqual(fenceLedger.retries, []);
    await waitForPanelActions('check|retry', 'a fenced recovery row must offer the re-targeted retry');
    await waitForPanelText(['准备候选', 'fenced', neverSent.request_key], 'the fenced row must be shown as fenced');

    mark('phase 2: retry against a different destination');
    const thirdCandidate = candidatePath('candidate-3.sqlite');
    const armRetry = () => evaluate('(() => {const form=document.getElementById(\'restore-prepare-form\');'
      + 'if(!form)return null;const details=form.closest(\'details\');'
      + `form.querySelector('[name=destination]').value=${JSON.stringify(thirdCandidate)};`
      + `form.querySelector('[name=password]').value=${JSON.stringify(password)};`
      + 'const box=form.querySelector(\'[name=acknowledge]\');box.checked=true;'
      + 'box.dispatchEvent(new Event(\'change\',{bubbles:true}));'
      + 'document.getElementById(\'restore-prepare-status\').textContent=\'\';'
      + 'return {open:details?details.open:true,source:form.querySelector(\'[name=source]\').value,'
      + 'destination:form.querySelector(\'[name=destination]\').value,valid:form.checkValidity()};})()');
    await clickAction('retry', neverSent.request_key);
    const prefilled = await poll(async () => {
      const state = await evaluate('(() => {const form=document.getElementById(\'restore-prepare-form\');'
        + 'return form && form.closest(\'details\').open && form.querySelector(\'[name=destination]\').value ? '
        + '{destination:form.querySelector(\'[name=destination]\').value,'
        + 'source:form.querySelector(\'[name=source]\').value} : null;})()');
      return state ? state : null;
    }, 'the retry control did not prefill the prepare form from the fenced machine copy');
    assert.equal(prefilled.source, fencedRow.request.source,
      'the retry control must prefill the snapshot source from the fenced machine copy');
    assert.equal(prefilled.destination, fencedRow.request.destination);
    const reTargeted = await armRetry();
    assert.equal(reTargeted.valid, true, 'the re-targeted retry form must stay valid');
    const prepareAttempts = attempts.prepare;
    const retryErrors = [];
    const formFields = () => evaluate('(() => {const form=document.getElementById(\'restore-prepare-form\');'
      + 'if(!form)return null;const details=form.closest(\'details\');'
      + 'return {open:details?details.open:true,source:form.querySelector(\'[name=source]\').value,'
      + 'destination:form.querySelector(\'[name=destination]\').value};})()');
    for (let round = 0; round < 12 && attempts.prepare === prepareAttempts; round++) {
      // The product only routes a submit through the linked retry while the retry control has
      // armed the form, and it silently falls back to a fresh unlinked request otherwise, so
      // every round first proves the control really re-prefilled the fenced machine copy.
      await waitFor("document.body.dataset.serverStatus==='verified'", 'the page to re-verify before the retry', 200);
      await clickAction('retry', neverSent.request_key, 100);
      const armed = await poll(async () => {
        const fields = await formFields();
        return fields && fields.open && fields.source === fencedRow.request.source
          && fields.destination === fencedRow.request.destination ? fields : null;
      }, 'the retry control to re-arm the form from the fenced machine copy', 30).catch(() => null);
      if (!armed) {
        retryErrors.push(`round ${round + 1}: not armed, toast=«${await readToast()}» `
          + `form=«${await readFormStatus()}» fields=${JSON.stringify(await formFields())}`);
        continue;
      }
      const reTargeted = await armRetry();
      assert.equal(reTargeted.valid, true, `the re-targeted retry form was invalid (round ${round + 1})`);
      await readToast();
      await evaluate('document.getElementById(\'restore-prepare-form\').requestSubmit(); 1');
      await waitForJournalIdle();
      if (attempts.prepare > prepareAttempts) break;
      retryErrors.push(`round ${round + 1}: form=«${await readFormStatus()}» toast=«${await readToast()}» `
        + `status=${await evaluate('document.body.dataset.serverStatus')}`);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.notEqual(attempts.prepare, prepareAttempts,
      `the re-targeted retry never reached LocalServer (stage: ${stage}, attempts: ${JSON.stringify(retryErrors).slice(0, 1600)})`);
    assert.equal(attempts.prepare, prepareAttempts + 1, 'the linked retry must be sent exactly once');
    assert.equal(arrivals.prepare, 2, 'the retry must submit exactly once');
    const withRetry = await poll(async () => {
      const entries = await readJournal();
      return entries.length === 2 && entries.some(entry => entry.phase === 'accepted') ? entries : null;
    }, 'the re-targeted retry was not recorded as accepted');
    const retryRow = withRetry.find(entry => entry.phase === 'accepted');
    const keptFence = withRetry.find(entry => entry.phase === 'fenced');
    assert.equal(keptFence.request_key, neverSent.request_key, 'the fenced copy must remain for reconciliation');
    assert.match(retryRow.request_key, UUID_V4);
    assert.notEqual(retryRow.request_key, neverSent.request_key, 'a linked retry must mint a new request key');
    assert.equal(retryRow.retry_of, neverSent.request_key, 'the retry must point at the fenced request');
    assert.equal(retryRow.request.source, fencedRow.request.source, 'a retry may only change the destination');
    assert.equal(retryRow.request.acknowledge, true);
    assert.equal(retryRow.request.destination, thirdCandidate);
    assert.notEqual(retryRow.request.destination, fencedRow.request.destination,
      'a recovery retry must target a different file');
    assert.notEqual(retryRow.request_sha256, fencedRow.request_sha256,
      'the digest is bound to the request, so a re-targeted retry hashes differently');
    assert.ok(!retryRow.raw.includes('password'), 'the retry copy must not store the passphrase either');
    assert.ok(outbound.prepare.at(-1).includes('"retry_of"'), 'the retry body must carry retry_of');
    assert.ok(outbound.prepare.at(-1).includes('"password"'), 'the retry must re-supply the passphrase over the wire only');

    const retryLedger = await poll(() => {
      const current = ledger();
      return current.retries.length === 1 ? current : null;
    }, 'the linked retry was not registered in the server ledger');
    assert.equal(retryLedger.requests.length, 2, 'phase 1 and the retry each hold one accepted receipt');
    assert.deepEqual(retryLedger.retries, [{ request_key: retryRow.request_key, retry_of: neverSent.request_key,
      operation: 'recovery_prepare' }]);
    assert.equal(retryLedger.fences.length, 1);
    assert.deepEqual(retryLedger.candidates.map(candidate => candidate.name).sort(),
      ['candidate-1.sqlite', 'candidate-3.sqlite'], 'the fenced destination must never have been created');
    const third = retryLedger.candidates.find(candidate => candidate.name === 'candidate-3.sqlite');
    assert.equal(third.quarantined, true, 'a retried candidate stays quarantined');
    assert.deepEqual(third.receipts, [{ request_key: retryRow.request_key, operation: 'recovery_prepare',
      request_sha256: retryRow.request_sha256 }]);
    const bothRows = await panel();
    assert.equal(bothRows.articles, 2, 'the panel must show the accepted retry beside the fenced original');
    assert.deepEqual(bothRows.actions.split('|').sort(), ['check', 'check', 'dismiss', 'retry']);
    assert.ok(!bothRows.text.includes(password), 'the passphrase must never appear in the panel');

    mark('phase 3: both machine copies survive a reload and integrity stays passed');
    await send('Page.reload', { ignoreCache: true });
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + ' && Boolean(document.getElementById(\'restore-write-journal\'))',
      'the data page to boot again before the reload assertions', 600);
    await waitForPanelText([retryRow.request_key, neverSent.request_key],
      'the recovery panel did not recover both machine copies after reload');
    const afterReload = await readJournal();
    assert.equal(afterReload.length, 2);
    assert.deepEqual(afterReload.map(entry => entry.phase).sort(), ['accepted', 'fenced']);
    assert.equal(arrivals.prepare, 2, 'a reload must not resend any prepare POST');
    assert.equal(arrivals.fence, 1, 'a reload must not resend the fence POST');
    assert.ok(afterReload.every(entry => !entry.raw.includes('password')),
      'no machine copy may persist the recovery passphrase across a reload');

    const integrity = await evaluate("fetch('/api/integrity',{credentials:'same-origin'}).then(response => response.json())");
    assert.equal(integrity.check?.status, 'passed', `integrity check reported ${JSON.stringify(integrity).slice(0, 300)}`);

    mark('phase 3: clearing the store empties the recovery panel');
    await evaluate(`(async () => {
      const store = window.SourceWriteJournal.browserStore(window.indexedDB);
      for (const entry of await store.list()) await store.remove(entry.request_key);
    })()`);
    await waitFor("(() => { const panel = document.getElementById('restore-write-journal'); "
      + 'return panel && !panel.textContent.trim(); })()',
      'the recovery panel to clear once the machine store is empty', 600);
    const finalLedger = ledger();
    assert.equal(finalLedger.requests.length, 2, 'clearing machine copies must not remove server receipts');
    assert.equal(finalLedger.fences.length, 1);
    assert.equal(finalLedger.retries.length, 1);
    stage = 'passed';
  } catch (error) {
    try {
      fs.writeFileSync(path.join(root, 'recovery-e2e-last-error.txt'),
        `stage: ${stage}\n${error && error.stack ? error.stack : String(error)}\n`);
    } catch { /* best effort */ }
    throw error;
  } finally {
    mark(`final: ${stage}`);
    if (pageSocket && pageSocket.readyState === 1) pageSocket.close();
    for (const proc of [chromeProcess, serverProcess]) {
      if (!proc || proc.exitCode !== null) continue;
      const killed = spawnSync('taskkill', ['/T', '/F', '/PID', String(proc.pid)], { windowsHide: true, encoding: 'utf8' });
      if (killed.status !== 0) proc.kill();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 8000);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    for (const directory of [profile, dataDirectory]) {
      try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* Windows file locks */ }
    }
  }
});
