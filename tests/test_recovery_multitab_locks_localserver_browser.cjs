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
const STATUS_PATH = '/api/recovery-write-status';
const FENCE_PATH = '/api/recovery-writes/fence';
const CONTENTION = '同一来源对象正在其他页面处理';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const JOURNAL_EXPRESSION = `(async () => {
  const entries = await window.SourceWriteJournal.browserStore(window.indexedDB).list();
  return entries.map(entry => ({ operation: entry.operation, request_key: entry.request_key,
    request_sha256: entry.request_sha256, retry_of: entry.retry_of, phase: entry.phase,
    submission_state: entry.submission_state || null, created_at: entry.created_at,
    request: entry.request, server_result: entry.server_result || null,
    raw: JSON.stringify(entry) }));
})()`;

const PANEL_EXPRESSION = '(() => {const root=document.getElementById(\'restore-write-journal\');'
  + 'if(!root)return null;return {text:root.textContent,articles:root.querySelectorAll(\'article\').length,'
  + 'actions:[...root.querySelectorAll(\'[data-recovery-write]\')].map(b=>b.dataset.recoveryWrite).sort().join(\'|\'),'
  + 'keys:[...new Set([...root.querySelectorAll(\'[data-recovery-write]\')].map(b=>b.dataset.request))].sort().join(\'|\')};})()';

test('two Chrome tabs share one recovery write journal, contend per destination on the Web Lock and survive a store version change', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 600000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.join(path.resolve(repository, '.tmp'), 'recovery-browser');
  assert.ok(root.startsWith(allowed + path.sep) || root === allowed,
    'recovery browser test directory must be inside repository .tmp\\recovery-browser');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'multitab-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'multitab-data-'));
  const stageFile = path.join(root, 'multitab-e2e-stage.txt');
  let stage = 'seed encrypted snapshot';
  const mark = value => { stage = value; fs.writeFileSync(stageFile, `${value}\n`); };
  mark(stage);
  const seedEnv = { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf-8' };
  const runSeed = args => spawnSync(python, [path.join(__dirname, 'seed_recovery_browser.py'), dataDirectory, ...args], {
    cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
  });

  let serverProcess;
  let chromeProcess;
  let serverOutput = '';
  const sockets = [];

  try {
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port: available } = probe.address();
        probe.close(error => (error ? reject(error) : resolve(available)));
      });
    });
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
    await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error(`LocalServer startup timed out: ${serverOutput}`)), 30000);
      serverProcess.once('error', error => { clearTimeout(timer); reject(error); });
      serverProcess.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(); }
        else if (serverProcess.exitCode !== null) { clearTimeout(timer); reject(new Error(`LocalServer exited: ${serverOutput}`)); }
      });
    });
    const origin = `http://127.0.0.1:${port}`;

    mark('seed encrypted snapshot');
    const seeded = runSeed([]);
    if (seeded.status !== 0) {
      fs.writeFileSync(path.join(root, 'multitab-e2e-last-error.txt'), `seed\n${seeded.stdout}\n${seeded.stderr}`);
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

    mark('Chrome startup');
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/?tab=a#data`], { windowsHide: true, stdio: 'ignore' });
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
    const listTargets = async () => (await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json())
      .filter(target => target.type === 'page');
    const waitForTarget = async url => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const found = (await listTargets()).find(target => target.url === url);
        if (found?.webSocketDebuggerUrl) return found;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`the ${url} page target was never published`);
    };
    // Headless Chrome binds only the first command line URL to a tab, so the second page is
    // created over the browser level Target domain instead of a second positional argument.
    const createTarget = async url => {
      const version = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();
      assert.ok(version.webSocketDebuggerUrl, 'Chrome did not expose a browser level DevTools endpoint');
      return new Promise((resolve, reject) => {
        const socket = new WebSocket(version.webSocketDebuggerUrl);
        const timer = setTimeout(() => { socket.close(); reject(new Error('Target.createTarget timed out')); }, 20000);
        socket.addEventListener('error', error => { clearTimeout(timer); socket.close(); reject(error); }, { once: true });
        socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url } })));
        socket.addEventListener('message', event => {
          const message = JSON.parse(event.data);
          if (message.id !== 1) return;
          clearTimeout(timer);
          socket.close();
          message.error ? reject(new Error(message.error.message)) : resolve(message.result);
        });
      });
    };

    const openSession = async targetUrl => {
      const info = await waitForTarget(targetUrl);
      const ws = new WebSocket(info.webSocketDebuggerUrl);
      const session = { ws, targetUrl, pending: new Map(), paused: [], nextId: 1,
        counts: { prepare: 0, activate: 0, fence: 0, status: 0 }, outbound: { prepare: [], fence: [] } };
      session.release = params => {
        const atResponse = typeof params.responseStatusCode === 'number';
        return atResponse
          ? session.send('Fetch.continueResponse', { requestId: params.requestId })
            .then(() => undefined)
            .catch(() => session.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {}))
          : session.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      };
      session.send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = session.nextId++;
        const timer = setTimeout(() => {
          session.pending.delete(id);
          reject(new Error(`DevTools command ${method} timed out on ${targetUrl}`));
        }, 20000);
        session.pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
      session.evaluate = async expression => {
        let result;
        try { result = await session.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); }
        catch (error) { throw new Error(`${error.message}; expression=${expression.slice(0, 160)}`); }
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
        }
        return result.result.value;
      };
      session.waitFor = async (expression, description, rounds = 300, pause = 100) => {
        for (let attempt = 0; attempt < rounds; attempt++) {
          if (await session.evaluate(expression)) return;
          await new Promise(resolve => setTimeout(resolve, pause));
        }
        throw new Error(`timed out waiting for ${description} (stage: ${stage}, target: ${targetUrl}, `
          + `state: ${await session.diagnostics().catch(() => 'unavailable')}, server: ${serverOutput.slice(-400)})`);
      };
      session.poll = async (check, description, rounds = 300) => {
        for (let attempt = 0; attempt < rounds; attempt++) {
          const value = await check();
          if (value) return value;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error(`timed out waiting for ${description} (stage: ${stage}, target: ${targetUrl}, `
          + `state: ${await session.diagnostics().catch(() => 'unavailable')})`);
      };
      session.diagnostics = async () => {
        const view = await session.evaluate('(() => {const root=document.getElementById(\'restore-write-journal\');'
          + 'const toast=document.getElementById(\'toast\');'
          + 'return {hash:location.hash,url:location.href,serverStatus:document.body.dataset.serverStatus,'
          + 'panel:root?root.textContent.slice(0,400):\'(no panel)\','
          + 'prepareStatus:(document.getElementById(\'restore-prepare-status\')||{}).textContent,'
          + 'toast:toast && !toast.hidden ? toast.textContent : \'\'};})()')
          .catch(error => ({ evaluateFailed: String(error.message).slice(0, 200) }));
        const journal = await session.evaluate(JOURNAL_EXPRESSION).catch(error => ({ readFailed: String(error.message).slice(0, 160) }));
        return JSON.stringify({ view, counts: session.counts,
          journal: Array.isArray(journal) ? journal.map(entry => ({
            destination: entry.request?.destination, key: entry.request_key, phase: entry.phase,
            submission: entry.submission_state })) : journal }).slice(0, 1800);
      };
      sockets.push(ws);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`DevTools WebSocket open timed out on ${targetUrl}`)), 10000);
        ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
      });
      ws.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.method === 'Fetch.requestPaused') {
          for (const handler of session.paused) handler(message.params);
          return;
        }
        if (!message.id || !session.pending.has(message.id)) return;
        const handlers = session.pending.get(message.id);
        session.pending.delete(message.id);
        clearTimeout(handlers.timer);
        message.error ? handlers.reject(new Error(message.error.message)) : handlers.resolve(message.result);
      });
      ws.addEventListener('close', () => {
        for (const handlers of session.pending.values()) {
          clearTimeout(handlers.timer);
          handlers.reject(new Error(`DevTools socket closed while a command was in flight on ${targetUrl}`));
        }
        session.pending.clear();
      });
      await session.send('Runtime.enable');
      return session;
    };

    mark('DevTools sessions for both tabs');
    const firstUrl = `${origin}/?tab=a#data`;
    const secondUrl = `${origin}/?tab=b#data`;
    const a = await openSession(firstUrl);
    await createTarget(secondUrl);
    const b = await openSession(secondUrl);

    // Tab A intercepts its own prepare at the request stage and is then left paused, which keeps the
    // Web Lock and the IndexedDB copy held for as long as the test needs the contention window.
    const hold = { resolve: null, params: null };
    // Phase 8 holds this page's own reconciliation queries mid-flight. That is the only way to prove
    // a submit is refused by the page it belongs to, because no other page touches the destination.
    const statusHold = { on: false, paused: [] };
    a.paused.push(params => {
      const atResponse = typeof params.responseStatusCode === 'number';
      const pathname = new URL(params.request.url).pathname;
      if (!atResponse && pathname === STATUS_PATH && params.request.method === 'GET') {
        a.counts.status++;
        if (statusHold.on) {
          statusHold.paused.push(params);
          return;
        }
        return a.release(params);
      }
      if (atResponse || pathname !== PREPARE_PATH) {
        if (!atResponse && pathname === FENCE_PATH && params.request.method === 'POST') a.counts.fence++;
        return a.release(params);
      }
      a.counts.prepare++;
      a.outbound.prepare.push(String(params.request.postData || ''));
      if (hold.resolve) {
        const resolve = hold.resolve;
        hold.resolve = null;
        resolve(params);
        return;
      }
      return a.release(params);
    });
    await a.send('Fetch.enable', { patterns: [
      { urlPattern: `${origin}${PREPARE_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${origin}${PREPARE_PATH}*`, requestStage: 'Response' },
      { urlPattern: `${origin}${STATUS_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${origin}${FENCE_PATH}*`, requestStage: 'Request' },
    ] });
    // Tab B is intercepted only to count what actually leaves that page; every request is released,
    // so a zero counter there means the second tab never attempted the write at all.
    b.paused.push(params => {
      if (typeof params.responseStatusCode === 'number') return b.release(params);
      const url = new URL(params.request.url);
      if (url.pathname === PREPARE_PATH && params.request.method === 'POST') {
        b.counts.prepare++;
        b.outbound.prepare.push(String(params.request.postData || ''));
      } else if (url.pathname === FENCE_PATH && params.request.method === 'POST') {
        b.counts.fence++;
        b.outbound.fence.push(String(params.request.postData || ''));
      } else if (url.pathname === STATUS_PATH && params.request.method === 'GET') b.counts.status++;
      return b.release(params);
    });
    await b.send('Fetch.enable', { patterns: [
      { urlPattern: `${origin}${PREPARE_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${origin}${FENCE_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${origin}${STATUS_PATH}*`, requestStage: 'Request' },
    ] });

    mark('waiting for both data pages');
    const bootCondition = 'document.readyState===\'complete\''
      + ' && document.body.dataset.serverStatus===\'verified\''
      + ' && Boolean(window.SourceWriteJournal) && Boolean(navigator.locks)'
      + ' && Boolean(document.getElementById(\'restore-prepare-form\'))'
      + ' && Boolean(document.getElementById(\'restore-write-journal\'))';
    await a.waitFor(bootCondition, 'the first tab to boot against LocalServer', 900);
    await b.waitFor(bootCondition, 'the second tab to boot against LocalServer', 900);

    const journal = session => session.evaluate(JOURNAL_EXPRESSION);
    const panel = session => session.evaluate(PANEL_EXPRESSION);
    const peekToast = session => session.evaluate('(() => {const toast=document.getElementById(\'toast\');'
      + 'return toast && !toast.hidden ? toast.textContent : \'\';})()');
    const clearToast = session => session.evaluate('(() => {const toast=document.getElementById(\'toast\');'
      + 'const text=toast && !toast.hidden ? toast.textContent : \'\';'
      + 'if(toast){toast.hidden=true;toast.textContent=\'\';}return text;})()');
    const panelHas = key => `(() => {const root=document.getElementById('restore-write-journal');`
      + `return Boolean(root) && root.textContent.includes(${JSON.stringify(key)});})()`;
    const clickPanel = (session, action, requestKey, rounds = 600) => session.waitFor('(() => {const button=document.querySelector('
      + JSON.stringify(`#restore-write-journal [data-recovery-write="${action}"][data-request="${requestKey}"]`)
      + ');if(!button)return false;window.confirm=()=>true;button.click();return true;})()',
      `the ${action} control for ${requestKey} never became available`, rounds);
    const prepareStatus = session => session.evaluate('(() => {const s=document.getElementById(\'restore-prepare-status\');'
      + 'return s ? s.textContent : \'\';})()');
    const prepareFormState = session => session.evaluate('(() => {const form=document.getElementById(\'restore-prepare-form\');'
      + 'if(!form)return {missing:true};const status=form.querySelector(\'[role=status]\');'
      + 'const button=form.querySelector(\'button[type=submit]\');'
      + 'return {busy:form.dataset.busy||null,disabled:button?button.disabled:null,valid:form.checkValidity(),'
      + 'connected:form.isConnected,destination:form.querySelector(\'[name=destination]\').value,'
      + 'source:form.querySelector(\'[name=source]\').value,'
      + 'passwordLength:form.querySelector(\'[name=password]\').value.length,'
      + 'status:status?status.textContent:\'\'};})()');
    const fillPrepare = (session, destination) => session.evaluate('(() => {const form=document.getElementById(\'restore-prepare-form\');'
      + 'if(!form)return null;const details=form.closest(\'details\');if(details)details.open=true;'
      + `form.querySelector('[name=source]').value=${JSON.stringify(fixture.snapshot)};`
      + `form.querySelector('[name=destination]').value=${JSON.stringify(destination)};`
      + `form.querySelector('[name=password]').value=${JSON.stringify(password)};`
      + 'const box=form.querySelector("[name=acknowledge]");box.checked=true;'
      + 'box.dispatchEvent(new Event("change",{bubbles:true}));'
      + 'delete form.dataset.busy;return form.checkValidity();})()');
    const submitPrepare = session => session.evaluate('document.getElementById(\'restore-prepare-form\').requestSubmit(); 1');
    const rowFor = async (session, destination) => {
      const entries = await journal(session);
      return entries.find(entry => entry.request.destination === destination) || null;
    };
    // navigator.locks.query() is deliberately not used here. Measured in this same headless Chrome,
    // it reports an empty held and pending list even while a lock is provably exclusive, so a query
    // based wait would pass instantly and prove nothing. Contention is asserted behaviourally: the
    // page's own refusal message plus the request counters of the tab that was refused.
    const expectRefused = async (session, action, requestKey, description) => {
      for (let round = 0; round < 2; round++) {
        await clearToast(session);
        await clickPanel(session, action, requestKey, 200);
        let text = '';
        for (let attempt = 0; attempt < 30; attempt++) {
          text = await peekToast(session);
          if (text.includes(CONTENTION)) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (!text.includes(CONTENTION)) {
          throw new Error(`the ${description} click on ${requestKey} was not refused with the lock message `
            + `(stage: ${stage}, round: ${round + 1}, toast: ${JSON.stringify(text)}, state: ${await session.diagnostics()})`);
        }
        assert.equal(text, `恢复请求核对失败：${CONTENTION}`,
          `the ${description} refusal must be the page's own lock message, got ${JSON.stringify(text)}`);
        await clearToast(session);
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    };
    // A click whose refusal must be a storage failure rather than object contention. The message is
    // returned so the caller can name the exact underlying error in its own assertion text.
    const readJournalState = session => session.evaluate(`(async () => {
      try { const entries = await window.SourceWriteJournal.browserStore(window.indexedDB).list();
        return JSON.stringify({ outcome: 'READABLE', count: entries.length }); }
      catch (error) { return JSON.stringify({ outcome: 'THREW', message: String(error && error.message) }); }
    })()`);
    const restorePath = name => path.join(dataDirectory, 'restore', name);
    const releaseHeldStatus = async () => {
      const held = statusHold.paused.splice(0, statusHold.paused.length);
      statusHold.on = false;
      for (const params of held) await a.release(params);
      return held.length;
    };

    mark('phase 1: hold the first tab prepare request before it reaches LocalServer');
    const firstCandidate = restorePath('candidate-mt-1.sqlite');
    const secondCandidate = restorePath('candidate-mt-2.sqlite');
    assert.equal((await fillPrepare(a, firstCandidate)), true, 'the first tab prepare form was not fillable');
    await a.waitFor("document.body.dataset.serverStatus==='verified'", 'the first tab to verify its connection', 300);
    const holdArmed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `the held prepare never reached the request interception point; stage=${stage}; server=${serverOutput.slice(-400)}`)), 40000);
      hold.resolve = params => { clearTimeout(timer); hold.params = params; resolve(params); };
    });
    await submitPrepare(a);
    const held = await holdArmed;
    assert.equal(held.request.method, 'POST');
    assert.ok(a.outbound.prepare[0].includes('"password"'),
      'the held request must really be the passphrase bearing prepare submit');
    assert.equal(a.counts.prepare, 1, 'the first tab must attempt the prepare exactly once');
    assert.ok(!fs.existsSync(firstCandidate), 'a paused request must not have created the candidate file');
    assert.deepEqual(ledger().requests, [], 'a request held inside the browser must not reach the ledger');
    const heldRow = await a.poll(async () => {
      const entries = await journal(a);
      return entries.length === 1 ? entries[0] : null;
    }, 'the in-flight prepare was not stored on the machine', 200);
    assert.equal(heldRow.operation, 'recovery_prepare');
    assert.match(heldRow.request_key, UUID_V4);
    assert.equal(heldRow.phase, 'submitted', 'a request still in flight must stay awaiting confirmation');
    assert.equal(heldRow.submission_state, null, 'a request that really left the page is not "not sent"');
    assert.equal(heldRow.retry_of, null);
    assert.ok(!heldRow.raw.includes('password'), 'the machine copy must not store the passphrase');

    // Gate the hold before relying on it: a mutating action on the object this page is still writing
    // must be refused, which is the exact mechanism the other tab's refusal depends on. A refusal here
    // also rules out a deferred lock in a background tab, which would otherwise make the cross page
    // assertions pass for the wrong reason.
    await expectRefused(a, 'fence', heldRow.request_key, 'the writing page\'s own fence');
    assert.equal(a.counts.fence, 0, 'the self refused fence must never reach LocalServer');
    assert.equal(a.counts.prepare, 1, 'the self refused action must not resend the held prepare');
    // Reading the same object is not a competing write. The query has to be answered while the write is
    // still in flight, because a page may neither block on nor blame another page for reconciling.
    await clearToast(a);
    await clickPanel(a, 'check', heldRow.request_key, 200);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const selfQuery = await peekToast(a);
    assert.ok(!selfQuery.includes(CONTENTION),
      `the page refused its own read-only query while writing: ${JSON.stringify(selfQuery)}`);
    assert.equal(a.counts.fence, 0, 'a read-only query must not fence the in-flight write');
    assert.equal(a.counts.prepare, 1, 'a read-only query must not resend the held prepare');
    assert.equal((await rowFor(a, firstCandidate)).phase, 'submitted',
      'a read-only query while the write is in flight must leave the copy awaiting confirmation');

    mark('phase 2: the second tab reads the same copy and is refused on that destination');
    const sharedRow = await b.poll(async () => {
      const entries = await journal(b);
      return entries.length === 1 && entries[0].request_key === heldRow.request_key ? entries[0] : null;
    }, 'the second tab did not read the first tab\'s machine copy from the shared IndexedDB store', 200);
    assert.equal(sharedRow.phase, 'submitted');
    assert.equal(sharedRow.request_sha256, heldRow.request_sha256);
    assert.equal(sharedRow.request.destination, firstCandidate);
    await b.waitFor(panelHas(heldRow.request_key),
      'the second tab\'s recovery panel to render the other tab\'s in-flight row', 900);

    await expectRefused(b, 'fence', heldRow.request_key, 'the other page\'s fence');
    assert.equal(b.counts.fence, 0, 'a lock refused fence must never reach LocalServer');
    assert.equal(b.counts.prepare, 0, 'the refused fence must not turn into a resubmit');
    // The other page may read the pending object freely: a status query is not a competing write, so
    // it must be answered without touching either write route and without rewriting the held copy.
    await clearToast(b);
    await clickPanel(b, 'check', heldRow.request_key, 200);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const otherQuery = await peekToast(b);
    assert.ok(!otherQuery.includes(CONTENTION),
      `the second tab was refused a read-only query on the object the first tab is writing: ${JSON.stringify(otherQuery)}`);
    assert.equal(b.counts.fence, 0, 'a read-only query must never fence the in-flight write');
    assert.equal(b.counts.prepare, 0, 'a read-only query must never resend the in-flight write');
    assert.deepEqual(ledger().fences, [], 'a refused fence must not write a fence row');
    assert.equal((await rowFor(b, firstCandidate)).phase, 'submitted',
      'the read-only query must leave the other tab\'s copy awaiting confirmation');

    await clearToast(b);
    assert.equal((await fillPrepare(b, firstCandidate)), true, 'the second tab prepare form was not fillable');
    await b.waitFor("document.body.dataset.serverStatus==='verified'", 'the second tab to verify its connection', 300);
    await submitPrepare(b);
    await b.waitFor(`(() => {const s=document.getElementById('restore-prepare-status');`
      + `return s.textContent.includes(${JSON.stringify(CONTENTION)});})()`,
      'the second tab to refuse an identical submit on the locked destination', 300);
    assert.equal(await prepareStatus(b), `结果待核实：${CONTENTION}`,
      'a refused submit must report the lock message in the form status');
    assert.equal(b.counts.prepare, 0, 'a refused submit must never reach the network');
    assert.equal((await journal(b)).length, 1, 'a refused submit must not add a machine copy');
    assert.equal((await rowFor(b, firstCandidate)).request_key, heldRow.request_key,
      'the refused submit must leave the other tab\'s copy as the only row');

    // The lock is keyed per destination, so a different destination has to succeed while the first
    // one is held; if the guard were global this positive control is what fails.
    assert.equal((await fillPrepare(b, secondCandidate)), true, 'the second destination form was not fillable');
    await b.evaluate('(() => {const s=document.querySelector(\'#restore-prepare-form [role=status]\');'
      + 'if(s)s.textContent=\'\';return 1;})()');
    const beforeSecond = await prepareFormState(b);
    assert.equal(beforeSecond.busy, null, `the prepare form must not still be busy: ${JSON.stringify(beforeSecond)}`);
    assert.equal(beforeSecond.destination, secondCandidate,
      `the form must carry the second destination at submit time: ${JSON.stringify(beforeSecond)}`);
    assert.equal(beforeSecond.valid, true, `the second destination form must be valid: ${JSON.stringify(beforeSecond)}`);
    await submitPrepare(b);
    // The page writes its own in-flight status before the machine copy appears, so only a status that
    // is no longer the in-flight wording counts as the submit having been settled without a copy.
    const inFlight = '正在执行本机恢复操作…';
    const secondStart = await b.poll(async () => {
      const entry = await rowFor(b, secondCandidate);
      if (entry) return { entry };
      const status = (await prepareFormState(b)).status;
      return status && status !== inFlight ? { state: { status } } : null;
    }, 'the second destination neither created a machine copy nor reported an error, so the submit was dropped', 400);
    assert.ok(!secondStart.state,
      `the unlocked destination was refused before leaving the page (form: ${JSON.stringify(secondStart.state || beforeSecond)})`);
    const secondRow = await b.poll(async () => {
      const entry = await rowFor(b, secondCandidate);
      return entry && entry.phase === 'accepted' ? entry : null;
    }, 'a different destination was not accepted while the first one stayed held', 900);
    assert.equal(b.counts.prepare, 1, 'the unlocked destination must be sent exactly once');
    assert.equal(b.counts.fence, 0, 'nothing here may fence a request');
    assert.notEqual(secondRow.request_key, heldRow.request_key, 'each destination keeps its own request key');
    assert.equal(secondRow.server_result.status, 'prepared');
    assert.ok(fs.existsSync(secondCandidate), 'the accepted prepare must create a real candidate file');
    assert.ok(!fs.existsSync(firstCandidate), 'the held destination must still not exist');
    assert.equal((await journal(b)).length, 2, 'both destinations must share one machine store');
    await b.waitFor('(() => {const root=document.getElementById(\'restore-write-journal\');'
      + 'return root && root.querySelectorAll(\'article\').length===2;})()',
      'the second tab panel to render both rows after its own refresh cycles', 900);
    const heldPanel = await panel(b);
    assert.ok(heldPanel.text.includes(heldRow.request_key),
      'the panel must keep the other tab\'s in-flight row visible across contention, not blank it');
    assert.ok(!heldPanel.text.includes(password), 'the passphrase must never appear in the panel');
    assert.equal((await rowFor(b, firstCandidate)).phase, 'submitted',
      'finishing the second destination must not change the held destination');

    mark('phase 3: release the held request and let both tabs converge');
    await a.send('Fetch.continueRequest', { requestId: held.requestId });
    const releasedRow = await a.poll(async () => {
      const entry = await rowFor(a, firstCandidate);
      return entry && entry.phase === 'accepted' ? entry : null;
    }, 'the released prepare was not recorded as accepted', 900);
    assert.equal(releasedRow.request_key, heldRow.request_key, 'releasing must finish the original request key');
    assert.equal(a.counts.prepare, 1, 'the released request must be sent once, never re-tried');
    assert.ok(a.outbound.prepare[0].includes(heldRow.request_key), 'the outbound body must reuse the machine key');
    assert.ok(fs.existsSync(firstCandidate), 'the released prepare must create the real candidate file');
    const converged = await b.poll(async () => {
      const entries = await journal(b);
      return entries.length === 2 && entries.every(entry => entry.phase === 'accepted') ? entries : null;
    }, 'the second tab did not converge on both accepted copies through the shared store', 900);
    assert.deepEqual(converged.map(entry => entry.request_key).sort(),
      [heldRow.request_key, secondRow.request_key].sort());

    const landed = await b.poll(() => {
      const current = ledger();
      return current.requests.length === 2 ? current : null;
    }, 'LocalServer did not record exactly one receipt per destination', 200);
    assert.deepEqual(landed.requests.map(row => row.request_key).sort(),
      [heldRow.request_key, secondRow.request_key].sort());
    assert.equal(landed.requests.every(row => row.operation === 'recovery_prepare'), true);
    assert.deepEqual(landed.requests.map(row => row.request.destination).sort(),
      [firstCandidate, secondCandidate].sort());
    for (const row of landed.requests) {
      const machine = converged.find(entry => entry.request_key === row.request_key);
      assert.equal(row.request_sha256, machine.request_sha256, 'the ledger receipt must bind to the machine digest');
      assert.equal(row.result.status, 'prepared');
    }
    assert.deepEqual(landed.fences, [], 'cross page contention must not fence anything');
    assert.deepEqual(landed.retries, []);
    assert.deepEqual(landed.candidates.map(entry => entry.name).sort(),
      ['candidate-mt-1.sqlite', 'candidate-mt-2.sqlite']);
    for (const entry of landed.candidates) {
      assert.equal(entry.quarantined, true, 'a prepared candidate must stay quarantined');
      assert.equal(entry.receipts.length, 1, 'each candidate must carry exactly its own prepare receipt');
      const owner = landed.requests.find(row => row.request.destination.replace(/\\/g, '/')
        .toLowerCase().endsWith(`/${entry.name.toLowerCase()}`));
      assert.deepEqual(entry.receipts[0], { request_key: owner.request_key,
        operation: 'recovery_prepare', request_sha256: owner.request_sha256 });
    }

    mark('phase 4: an identical resubmit from the second tab reuses the accepted copy');
    const postsBefore = b.counts.prepare;
    assert.equal((await fillPrepare(b, firstCandidate)), true, 'the reuse form was not fillable');
    await submitPrepare(b);
    await b.waitFor('(() => {const s=document.getElementById(\'restore-prepare-status\');'
      + 'return s.textContent.includes(\'隔离候选已创建\');})()',
      'the second tab to reuse the accepted copy instead of writing twice', 900);
    assert.equal(b.counts.prepare, postsBefore, 'a reused submit must not send a second prepare POST');
    assert.equal((await journal(b)).length, 2, 'a reused submit must not add a machine copy');
    const afterReuse = await journal(b);
    assert.deepEqual(afterReuse.map(entry => entry.request_key).sort(),
      [heldRow.request_key, secondRow.request_key].sort(), 'reuse must keep the original request keys');
    assert.equal(afterReuse.every(entry => entry.phase === 'accepted'), true);
    assert.equal(ledger().requests.length, 2, 'the ledger must still hold exactly one receipt per destination');

    mark('phase 5: the same query that was refused now runs free');
    const freeToast = await b.poll(async () => {
      await clearToast(b);
      await clickPanel(b, 'check', heldRow.request_key, 60);
      await new Promise(resolve => setTimeout(resolve, 300));
      const text = await peekToast(b);
      return text.includes(CONTENTION) ? null : (text || 'clean');
    }, 'the released destination stayed refused, so the lock was never observed as free', 200);
    assert.ok(!String(freeToast).includes(CONTENTION), `the released object must be checkable, got ${freeToast}`);
    assert.equal(b.counts.fence, 0, 'no tab may fence a request in this scenario');
    const stillAccepted = await rowFor(b, firstCandidate);
    assert.equal(stillAccepted.phase, 'accepted', 'a free status query must not demote the accepted copy');

    mark('phase 6: both tabs clear through the product UI and integrity stays passed');
    for (const requestKey of [heldRow.request_key, secondRow.request_key]) {
      await clickPanel(b, 'dismiss', requestKey, 300);
      await b.poll(async () => ((await journal(b)).every(entry => entry.request_key !== requestKey) ? true : null),
        `the dismissed copy ${requestKey} was not removed from the shared store`, 200);
    }
    assert.equal((await journal(a)).length, 0, 'the first tab must see the copies cleared by the second tab');
    await a.waitFor('(() => {const root=document.getElementById(\'restore-write-journal\');'
      + 'return root && !root.textContent.trim();})()',
      'the first tab panel to clear after the second tab removed both copies', 900);
    const finalLedger = ledger();
    assert.equal(finalLedger.requests.length, 2, 'clearing machine copies must not remove server receipts');
    assert.deepEqual(finalLedger.fences, []);
    assert.deepEqual(finalLedger.retries, []);
    assert.equal(finalLedger.candidates.length, 2, 'the real candidate files must survive the cleanup');
    const integrity = await a.evaluate("fetch('/api/integrity',{credentials:'same-origin'}).then(response => response.json())");
    assert.equal(integrity.check?.status, 'passed', `integrity check reported ${JSON.stringify(integrity).slice(0, 300)}`);

    mark('phase 7: another page upgrading the shared store version fails loudly in both tabs');
    // The store was emptied by the cleanup above, so write one more accepted copy first: the version
    // conflict has to be tested against a journal that really holds a row.
    const thirdCandidate = restorePath('candidate-mt-3.sqlite');
    assert.equal((await fillPrepare(a, thirdCandidate)), true, 'the third destination form was not fillable');
    await a.waitFor("document.body.dataset.serverStatus==='verified'", 'the first tab to verify its connection', 300);
    const preparesBeforeBump = a.counts.prepare;
    await submitPrepare(a);
    const thirdRow = await a.poll(async () => {
      const entry = await rowFor(a, thirdCandidate);
      return entry && entry.phase === 'accepted' ? entry : null;
    }, 'the copy written after the cleanup was not accepted', 600);
    assert.equal(a.counts.prepare, preparesBeforeBump + 1, 'the third destination must be sent exactly once');
    await a.waitFor(panelHas(thirdRow.request_key), 'the first tab panel to render the third copy', 900);
    // The page's own refresh loop queries the status of every stored copy, so the counter has to be
    // demonstrably live before the bump; otherwise "no status query after the bump" is vacuous.
    const statusBeforeProbe = a.counts.status;
    await new Promise(resolve => setTimeout(resolve, 4000));
    assert.ok(a.counts.status > statusBeforeProbe,
      'the refresh loop must have been querying status before the bump for the later zero to mean anything');

    // The upgrade can only complete because the product closes its own connection on versionchange;
    // a handler that kept it open would leave this request blocked until the timeout below fires.
    const bumped = await b.evaluate(`(async () => {
      window.__bump = { events: [] };
      return await new Promise((resolve, reject) => {
        const request = indexedDB.open('dlt-source-write-journal', 2);
        request.onupgradeneeded = event => window.__bump.events.push('upgrade:' + event.oldVersion + '->' + event.newVersion);
        request.onblocked = () => window.__bump.events.push('blocked');
        request.onerror = () => reject(new Error('the version 2 open failed: ' + JSON.stringify(String(request.error))));
        request.onsuccess = () => {
          window.__bump.connection = request.result;
          resolve(JSON.stringify({ version: request.result.version, stores: [...request.result.objectStoreNames],
            events: window.__bump.events }));
        };
        setTimeout(() => reject(new Error('the shared store never released version 1; events='
          + window.__bump.events.join(','))), 12000);
      });
    })()`);
    const upgrade = JSON.parse(bumped);
    assert.equal(upgrade.version, 2, 'the other page must really have taken the shared store to version 2');
    assert.deepEqual(upgrade.stores, ['writes'], 'the product object store must still be the only store');
    assert.ok(upgrade.events.includes('upgrade:1->2'),
      `the store was never upgraded, events: ${JSON.stringify(upgrade.events)}`);

    // One database, so the conflict has to reach both pages, and neither may answer it by pretending
    // the journal is empty or by touching LocalServer.
    const aRead = JSON.parse(await readJournalState(a));
    const bRead = JSON.parse(await readJournalState(b));
    assert.equal(aRead.outcome, 'THREW', 'the first tab must not read a version 1 store as if it were empty');
    assert.equal(bRead.outcome, 'THREW', 'the second tab shares exactly the same version conflict');
    assert.match(aRead.message, /version/i, `the underlying IndexedDB error must be surfaced, got ${aRead.message}`);
    assert.equal(aRead.message, bRead.message, 'both pages must fail on the same stored version');
    assert.equal(a.counts.fence, 0, 'a storage failure must not fence any request');
    // The panel must swap to its own read failure notice instead of going blank, and the loop must
    // then stop sending status queries for the row it can no longer read.
    await a.waitFor('(() => {const root=document.getElementById(\'restore-write-journal\');'
      + 'if(!root)return false;const text=root.textContent;'
      + 'return text.includes(\'恢复待确认记录读取失败\') && /version/i.test(text);})()',
      'the first tab panel to report the store read failure instead of hiding it', 900);
    assert.ok(!(await panel(a)).text.includes(thirdRow.request_key),
      'the failure notice replaces the rows, so the panel must not keep claiming a readable copy');
    // Status queries that were already in flight when the version changed still land, so the baseline
    // for the later zero is taken after that settles; the window is three refresh cycles long.
    await new Promise(resolve => setTimeout(resolve, 4000));
    const statusAtBump = a.counts.status;
    await new Promise(resolve => setTimeout(resolve, 10000));
    assert.equal(a.counts.status, statusAtBump,
      `a store version conflict must stop every status query, saw ${a.counts.status - statusAtBump} more`);
    assert.equal(a.counts.prepare, preparesBeforeBump + 1, 'a storage failure must never resend the accepted write');

    mark('phase 7: removing the version conflict reopens the store and writes again');
    await b.evaluate('(() => { if(window.__bump.connection) window.__bump.connection.close(); return 1; })()');
    const deleted = await b.evaluate(`(async () => { return await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase('dlt-source-write-journal');
      request.onblocked = () => { window.__deleteBlocked = true; };
      request.onerror = () => reject(new Error('the store could not be deleted: ' + JSON.stringify(String(request.error))));
      request.onsuccess = () => resolve('deleted');
      setTimeout(() => reject(new Error('deleteDatabase timed out; blocked=' + Boolean(window.__deleteBlocked))), 12000);
    }); })()`);
    assert.equal(deleted, 'deleted', 'the version 2 database must be removable once every connection is closed');
    const fourthCandidate = restorePath('candidate-mt-4.sqlite');
    const preparesBeforeRecovery = a.counts.prepare;
    assert.equal((await fillPrepare(a, fourthCandidate)), true, 'the fourth destination form was not fillable');
    await a.waitFor("document.body.dataset.serverStatus==='verified'", 'the first tab to verify its connection', 300);
    await submitPrepare(a);
    const fourthRow = await a.poll(async () => {
      const entry = await rowFor(a, fourthCandidate);
      return entry && entry.phase === 'accepted' ? entry : null;
    }, 'the store was not reopened and writable again after the version conflict was removed', 600);
    assert.equal(a.counts.prepare, preparesBeforeRecovery + 1, 'the reopened store must be sent exactly once');
    assert.match(fourthRow.request_key, UUID_V4);
    assert.equal(fourthRow.phase, 'accepted');
    const reopened = JSON.parse(await readJournalState(a));
    assert.equal(reopened.outcome, 'READABLE', 'the reopened store must be readable again');
    assert.equal(reopened.count, 1, 'only the copy written after the conflict may survive on the machine');
    await a.waitFor('(() => {const root=document.getElementById(\'restore-write-journal\');'
      + 'return root && !root.textContent.includes(\'恢复待确认记录读取失败\') '
      + `&& root.textContent.includes(${JSON.stringify(fourthRow.request_key)});})()`,
      'the first tab panel to render the recovered copy instead of the read failure', 900);
    const recovered = await ledger();
    assert.deepEqual(recovered.requests.map(row => row.request.destination).sort(),
      [firstCandidate, secondCandidate, thirdCandidate, fourthCandidate].sort(),
      'every accepted prepare must keep exactly one server receipt');
    assert.equal(recovered.requests.some(row => row.request_key === thirdRow.request_key), true,
      'losing the machine copy in the conflict must not lose the server receipt of that write');
    assert.deepEqual(recovered.fences, [], 'a store version conflict must not fence anything');
    assert.deepEqual(recovered.candidates.map(entry => entry.name).sort(),
      ['candidate-mt-1.sqlite', 'candidate-mt-2.sqlite', 'candidate-mt-3.sqlite', 'candidate-mt-4.sqlite']);
    const finalIntegrity = await a.evaluate("fetch('/api/integrity',{credentials:'same-origin'}).then(response => response.json())");
    assert.equal(finalIntegrity.check?.status, 'passed',
      `integrity after the version conflict reported ${JSON.stringify(finalIntegrity).slice(0, 300)}`);

    mark('phase 8: this page own reconciliation query must not refuse this page submit');
    // Everything below happens in the first tab alone, and the second tab sends nothing at all, so a
    // refusal that names "another page" would blame a provably idle page.
    const bPreparesBeforeSelf = b.counts.prepare;
    statusHold.on = true;
    await a.poll(async () => (statusHold.paused.length ? true : null),
      'a status query of the first tab to stay in flight, so the submit had a real reconciliation to contend with', 300);
    const preparesBeforeSelf = a.counts.prepare;
    assert.equal((await fillPrepare(a, fourthCandidate)), true, 'the reuse form was not fillable a second time');
    await a.waitFor("document.body.dataset.serverStatus==='verified'", 'the first tab to verify its connection', 300);
    await submitPrepare(a);
    const selfInFlight = await a.poll(async () => {
      const formState = await prepareFormState(a);
      return formState.busy === 'true' && formState.status.includes(inFlight) ? formState : null;
    }, 'the submit neither showed the in-flight text nor kept the form busy, so it was refused or dropped', 100);
    assert.ok(!selfInFlight.status.includes(CONTENTION),
      `the page refused its own submit at once, while only its reconciliation query was running: ${selfInFlight.status}`);
    await new Promise(resolve => setTimeout(resolve, 4000));
    const stillHeld = await prepareFormState(a);
    assert.ok(!stillHeld.status.includes(CONTENTION),
      `the page refused its own submit while its reconciliation query was in flight: ${stillHeld.status}`);
    assert.equal(stillHeld.busy, 'true', 'the submit must still be waiting for its own status answer');
    assert.equal(a.counts.prepare, preparesBeforeSelf, 'a submit waiting on reconciliation must not reach the write route');
    assert.equal(b.counts.prepare, bPreparesBeforeSelf, 'the idle second tab must not hold this object');
    const released = await releaseHeldStatus();
    assert.ok(released > 0, 'no status query was ever held, so the contention window was never real');
    await a.waitFor('(() => {const s=document.querySelector(\'#restore-prepare-form [role=status]\');'
      + 'return s.textContent.includes(\'隔离候选已创建\');})()',
      'the submit to finish as a reuse once its own status query was answered', 900);
    assert.equal(a.counts.prepare, preparesBeforeSelf, 'a reused accepted copy must not send a second prepare POST');
    assert.equal(b.counts.prepare, bPreparesBeforeSelf, 'the second tab must stay idle through the whole reuse');
    const afterSelf = await journal(a);
    assert.equal(afterSelf.length, 1, 'a reuse must not add a machine copy');
    assert.equal(afterSelf[0].request_key, fourthRow.request_key, 'the reuse must keep the reopened copy');
    assert.equal(afterSelf[0].phase, 'accepted', 'a finished reuse must stay accepted');
    assert.equal(a.counts.fence, 0, 'a reconciliation query must never fence a request');
    const selfLedger = await ledger();
    assert.equal(selfLedger.requests.length, 4, 'the reuse must leave exactly one receipt per destination');
    stage = 'passed';
  } catch (error) {
    try {
      fs.writeFileSync(path.join(root, 'multitab-e2e-last-error.txt'),
        `stage: ${stage}\n${error && error.stack ? error.stack : String(error)}\n`);
    } catch { /* best effort */ }
    throw error;
  } finally {
    mark(`final: ${stage}`);
    for (const socket of sockets) {
      try { if (socket.readyState === 1) socket.close(); } catch { /* best effort */ }
    }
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
