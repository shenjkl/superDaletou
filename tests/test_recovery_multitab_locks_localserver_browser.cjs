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

test('two Chrome tabs share one recovery write journal and contend per destination on the Web Lock', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 420000,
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
    a.paused.push(params => {
      const atResponse = typeof params.responseStatusCode === 'number';
      if (atResponse || new URL(params.request.url).pathname !== PREPARE_PATH) return a.release(params);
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
    const restorePath = name => path.join(dataDirectory, 'restore', name);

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

    // Gate the hold before relying on it: the same page must refuse its own follow up query on the
    // object it is still writing, which is the exact mechanism the other tab's refusal depends on.
    // A refusal here also rules out a deferred lock in a background tab, which would otherwise make
    // the cross page assertions pass for the wrong reason.
    await expectRefused(a, 'check', heldRow.request_key, 'the writing page\'s own query');
    assert.equal(a.counts.prepare, 1, 'the self refused query must not resend the held prepare');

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
    await expectRefused(b, 'check', heldRow.request_key, 'the other page\'s status query');
    assert.deepEqual(ledger().fences, [], 'a refused fence must not write a fence row');
    assert.equal((await rowFor(b, firstCandidate)).phase, 'submitted',
      'the refused actions must leave the other tab\'s copy awaiting confirmation');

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
