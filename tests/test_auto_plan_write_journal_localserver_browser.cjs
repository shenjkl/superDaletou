const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const repository = path.resolve(__dirname, '..');
const browser = [process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
  .filter(Boolean).find(candidate => fs.existsSync(candidate));
const python = process.env.DLT_PYTHON || path.join(repository, '.tmp', 'python312-full', 'python.exe');
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;
const seedScript = path.join(__dirname, 'seed_auto_plan_browser.py');

/*
 * The create family is the only auto plan family whose canonical request carries a timestamp.
 * dlt/rolling_training.py:119, dlt/rolling_registration.py:159 and dlt/static_registration.py:190
 * store it as `datetime.astimezone(utc).isoformat()`, which omits a zero fraction, while
 * `toISOString()` always writes `.000`; journal line 27 compares the two strings verbatim, so a
 * create receipt that kept the suffix could never be confirmed, cleaned, continued or fenced on the
 * real product path. prototype/rolling-plan-write-journal.js stamp() drops the zero fraction, and
 * phases 1-3 below require the real panel to confirm, clean and recover a create copy end to end.
 */
test('Chrome drives the real auto plan panel against LocalServer, and one parked status query never blocks its own object', {
  skip: !browser || !tempRoot || !fs.existsSync(python), timeout: 300000,
}, async () => {
  const root = path.resolve(tempRoot);
  assert.ok(root.startsWith(path.resolve(repository, '.tmp') + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'auto-plan-e2e-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'auto-plan-e2e-data-'));
  const dbPath = path.join(dataDirectory, 'browser-test.sqlite3');
  const stageFile = path.join(root, 'auto-plan-e2e-stage.txt');
  let stage = 'seed rolling series with two future calendar reviews';
  const mark = value => { stage = value; fs.writeFileSync(stageFile, value); };
  mark(stage);
  const pythonPath = [path.join(repository, '.venv', 'Lib', 'site-packages'), repository, path.join(repository, 'tests')].join(';');
  const env = { ...process.env, PYTHONPATH: pythonPath, TEMP: path.join(repository, '.tmp', 'pytemp'), TMP: path.join(repository, '.tmp', 'pytemp') };
  let chromeProcess, serverProcess, pageSocket, browserSocket, serverOutput = '';
  try {
    const seeded = spawnSync(python, [seedScript, dbPath], { cwd: repository, encoding: 'utf8', windowsHide: true, timeout: 240000, env });
    assert.equal(seeded.status, 0, 'fixture seed failed: ' + seeded.stderr);
    const seed = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    const calendars = {};
    for (const plan of seed.plans) calendars[plan.issue] = plan;
    assert.ok(calendars['26017'] && calendars['26018'], 'the seed must expose two eligible issues: ' + seeded.stdout);
    mark('LocalServer startup');
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const available = probe.address().port;
        probe.close(error => error ? reject(error) : resolve(available));
      });
    });
    const startServer = () => {
      serverOutput = '';
      serverProcess = spawn(python, [path.join(__dirname, 'browser_local_server.py'), dataDirectory, String(port)], {
        cwd: repository, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
      });
      serverProcess.stderr.setEncoding('utf8');
      serverProcess.stderr.on('data', chunk => { serverOutput += chunk; });
      return new Promise((resolve, reject) => {
        let stdout = '';
        const child = serverProcess;
        const timer = setTimeout(() => reject(new Error('LocalServer startup timed out: ' + serverOutput)), 30000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.stdout.on('data', chunk => {
          stdout += chunk;
          if (stdout.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(child); }
        });
        child.once('exit', code => { if (code !== 0) { clearTimeout(timer); reject(new Error(`LocalServer exited ${code}: ${serverOutput}`)); } });
      });
    };
    const stopServer = async child => {
      if (!child || child.exitCode !== null) return;
      child.kill();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'LocalServer did not stop before restart');
    };
    await startServer();
    const origin = `http://127.0.0.1:${port}`;
    mark('Chrome startup');
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#prospective`], { windowsHide: true, stdio: 'ignore' });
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
    const connect = async url => {
      const socket = new WebSocket(url);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DevTools WebSocket open timed out')), 10000);
        socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
      });
      let nextId = 1;
      const pending = new Map();
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (!message.id || !pending.has(message.id)) return;
        const handlers = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(handlers.timer);
        message.error ? handlers.reject(new Error(message.error.message)) : handlers.resolve(message.result);
      });
      socket.addEventListener('close', () => {
        for (const handlers of pending.values()) { clearTimeout(handlers.timer); handlers.reject(new Error('DevTools closed')); }
        pending.clear();
      });
      return { socket, send: (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, 20000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      }) };
    };
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    const page = targets.find(item => item.type === 'page' && item.url === `${origin}/#prospective`);
    assert.ok(page && page.webSocketDebuggerUrl, 'prospective page target was not found');
    const connection = await connect(page.webSocketDebuggerUrl);
    pageSocket = connection.socket;
    await connection.send('Runtime.enable');
    const evaluate = async expression => {
      const result = await connection.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.result?.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async (expression, description, attempts = 300) => {
      for (let i = 0; i < attempts; i++) {
        const value = await evaluate(expression);
        if (value) return value;
        await sleep(100);
      }
      throw new Error(description + ' — waiting for ' + expression);
    };

    // One Fetch.enable carrying every pattern: a later call would replace this whole set.
    const postCounts = { create: 0, cancel: 0 };
    let dropRoute = null, resolveDropped = null;
    let statusQueries = 0, parkKey = null, heldStatus = null;
    pageSocket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method !== 'Fetch.requestPaused') return;
      const params = message.params;
      const url = new URL(params.request.url);
      if (params.request.method === 'GET' && url.pathname === '/api/rolling-training-plan-writes') {
        statusQueries++;
        if (parkKey && url.searchParams.get('key') === parkKey && !heldStatus) {
          parkKey = null;
          heldStatus = params;
          return;
        }
      } else if (params.request.method === 'POST') {
        const route = url.pathname === '/api/rolling-training-plans' ? 'create'
          : url.pathname === '/api/rolling-training-plans/cancel' ? 'cancel' : null;
        if (route) {
          postCounts[route]++;
          if (dropRoute === route && params.responseStatusCode === 200) {
            dropRoute = null;
            const resolve = resolveDropped;
            resolveDropped = null;
            resolve(params);
            return;
          }
        }
      }
      connection.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
    });
    await connection.send('Fetch.enable', { patterns: [
      { urlPattern: `${origin}/api/rolling-training-plans*`, requestStage: 'Response' },
      { urlPattern: `${origin}/api/rolling-training-plan-writes*`, requestStage: 'Request' },
    ] });
    const armDrop = route => {
      dropRoute = route;
      return new Promise(resolve => { resolveDropped = resolve; });
    };
    const waitDropped = async promise => {
      let timer;
      try {
        return await Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the write never reached LocalServer (create=${postCounts.create}, cancel=${postCounts.cancel}): ${serverOutput}`)), 30000);
        })]);
      } finally { clearTimeout(timer); }
    };

    const idbAll = "new Promise((resolve,reject)=>{const r=indexedDB.open('dlt-rolling-plan-write-journal',1);r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result,q=db.transaction('writes','readonly').objectStore('writes').getAll();q.onsuccess=()=>{db.close();resolve(q.result)};q.onerror=()=>{db.close();reject(q.error)}}})";
    const readJournal = () => evaluate(idbAll);
    const control = (action, key) => `#rolling-plan-write-journal [data-rolling-write="${action}"][data-request="${key}"]`;
    const entryText = key => evaluate(`(()=>{const a=[...document.querySelectorAll('#rolling-plan-write-journal article')].find(x=>x.textContent.includes(${JSON.stringify(key)}));return a?a.textContent:''})()`);
    const acceptedPanel = key => `(()=>{const a=[...document.querySelectorAll('#rolling-plan-write-journal article')].find(x=>x.textContent.includes(${JSON.stringify(key)}));return Boolean(a)&&/服务端已受理/.test(a.textContent)&&Boolean(a.querySelector('[data-rolling-write="dismiss"]'))})()`;
    const clickControl = (action, key) => evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(control(action, key))});if(!b)return false;b.click();return true})()`);
    const peekToast = () => evaluate("(()=>{const t=document.getElementById('toast');return t&&!t.hidden?t.textContent:''})()");
    const armConfirm = () => evaluate("(()=>{const t=document.getElementById('toast');if(t){t.hidden=true;t.textContent=''}window.confirm=()=>true;return 1})()");
    // The page only exposes the journal module, not the app's private coordinator, so the harness
    // builds one with the product module, the product IndexedDB store, the product locks and the
    // product routes; the panel keeps rendering and polling through the app's own instance.
    const harness = `(async()=>{if(window.__autoPlanJournal)return 1;const J=window.RollingPlanWriteJournal;
      if(!J)throw new Error('the product auto plan journal module is not loaded on the page');
      const routes={create:'/api/rolling-training-plans',cancel:'/api/rolling-training-plans/cancel',retry:'/api/rolling-training-plans/retry'};
      const send=async(url,body)=>{const csrf=await fetch('/api/session',{credentials:'same-origin'}).then(r=>r.json()).then(x=>x.csrf);
        const r=await fetch(url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-DLT-CSRF':csrf},body:JSON.stringify(body)});
        const j=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(j.error||('写入失败 '+r.status));e.write=j.write;e.notSent=false;throw e;}return j;};
      window.__autoPlanJournal=J.coordinator({store:J.browserStore(window.indexedDB),locks:navigator.locks,uuid:()=>crypto.randomUUID(),api:{
        post:(operation,body)=>send(routes[operation],body),
        fence:body=>send('/api/rolling-training-plan-writes/fence',body).then(x=>x.write),
        status:key=>fetch('/api/rolling-training-plan-writes?key='+encodeURIComponent(key),{credentials:'same-origin'}).then(async r=>{
          if(!r.ok)throw new Error('自动计划请求状态无法核验');return r.json();})}});
      return 1;})()`;
    const armJournal = async () => assert.equal(await evaluate(harness), 1, 'the product journal harness never loaded');
    const begin = async request => {
      await armJournal();
      return evaluate(`(async()=>{try{const e=await window.__autoPlanJournal.begin(${JSON.stringify(request)});return {phase:e.phase,key:e.request_key,operation:e.operation,canonical:e.canonical_request,error:''}}catch(e){return {phase:'',key:'',operation:'',canonical:null,error:String(e&&e.message||e)}}})()`);
    };
    const beginOperation = async (operation, request) => {
      await armJournal();
      return evaluate(`(async()=>{try{const e=await window.__autoPlanJournal.beginOperation(${JSON.stringify(operation)},${JSON.stringify(request)});return {phase:e.phase,key:e.request_key,error:''}}catch(e){return {phase:'',key:'',error:String(e&&e.message||e)}}})()`);
    };
    const continueOriginal = async key => {
      await armJournal();
      return evaluate(`(async()=>{try{const e=await window.__autoPlanJournal.continueOriginal(${JSON.stringify(key)});return {phase:e.phase,error:''}}catch(e){return {phase:'',error:String(e&&e.message||e)}}})()`);
    };
    const serverPlans = () => evaluate("fetch('/api/rolling-training-plans',{credentials:'same-origin'}).then(r=>r.json())");
    const statusRoute = key => evaluate(`fetch('/api/rolling-training-plan-writes?key=${key}',{credentials:'same-origin'}).then(async r=>({status:r.status,body:await r.json()}))`);
    // The product form sends a minute precision +08:00 string; both seeded deadlines are days away.
    const createRequest = issue => ({ series_key: seed.series_key, issue,
      calendar_review_id: calendars[issue].calendar_review_id, expected_cutoff_issue: calendars[issue].expected_cutoff_issue,
      start_at: new Date(Date.now() + 2 * 3600e3 + 8 * 3600e3).toISOString().slice(0, 16) + ':00+08:00',
      timeout: 20, confirmed: true });

    const verified = "document.body.dataset.serverStatus==='verified'";
    mark('the real prospective panel loads');
    await waitFor(`${verified} && Boolean(document.querySelector('#rolling-plan-write-journal'))`,
      'the real auto plan panel never appeared');

    /* Phase 1: a real create write lands on the real product panel. */
    mark('phase 1: create through the product journal against LocalServer');
    const first = createRequest('26017');
    const created = await begin(first);
    assert.equal(created.error, '', 'the seeded auto plan was refused by the real service: ' + JSON.stringify(created));
    assert.equal(created.phase, 'accepted');
    assert.equal(postCounts.create, 1, 'exactly one create POST may leave the page');
    const planOne = (await serverPlans()).plans.find(item => item.issue === '26017');
    assert.ok(planOne, `the accepted plan is absent from GET /api/rolling-training-plans: ${JSON.stringify(await serverPlans())}`);
    await waitFor(acceptedPanel(created.key), 'the panel never rendered the accepted create entry');
    let copies = await readJournal();
    assert.equal(copies.length, 1, 'the journal must hold exactly one local copy: ' + JSON.stringify(copies));
    assert.equal(copies[0].request_key, created.key);
    assert.equal(copies[0].operation, 'create');
    assert.equal(copies[0].phase, 'accepted');
    const createdReceipt = await statusRoute(created.key);
    assert.equal(createdReceipt.body.status, 'accepted', JSON.stringify(createdReceipt.body));
    assert.equal(copies[0].canonical_request.start_at, createdReceipt.body.request.start_at,
      'the journal canonical start_at must be the exact bytes the service stored, or no create receipt can ever be reconciled');

    mark('phase 1: 核实后清理 on an accepted copy of the same panel');
    const cancelled = await beginOperation('cancel', { id: planOne.id });
    assert.equal(cancelled.phase, 'accepted', 'cancelling the seeded plan failed: ' + cancelled.error);
    assert.equal(postCounts.cancel, 1);
    copies = await readJournal();
    assert.equal(copies.length, 2, 'create and cancel must each keep one local copy: ' + JSON.stringify(copies));
    const cancelKey = copies.find(x => x.operation === 'cancel').request_key;
    await waitFor(acceptedPanel(cancelKey), 'the accepted cancel copy never reached the accepted panel state');
    await armConfirm();
    assert.equal(await clickControl('dismiss', cancelKey), true, 'the product never offered the accepted copy for cleanup');
    for (let i = 0; i < 200; i++) {
      const toast = await peekToast();
      assert.equal(/正在其他页面/.test(toast), false,
        `the page refused its own cleanup of an accepted copy: "${toast}"`);
      if (!(await readJournal()).some(x => x.request_key === cancelKey)) break;
      await sleep(100);
    }
    assert.equal((await readJournal()).some(x => x.request_key === cancelKey), false,
      '核实后清理 did not remove the accepted local copy');
    assert.ok((await serverPlans()).plans.some(item => item.id === planOne.id),
      'cleaning the local copy must not remove the server side plan');
    const orphan = (await readJournal()).find(x => x.request_key === created.key);
    assert.equal(orphan.phase, 'accepted', 'the create copy must survive untouched');

    /* Phase 2: a real create response is lost although the server committed it. */
    mark('phase 2: lose the create response after the server committed');
    const second = createRequest('26018');
    let dropped = armDrop('create');
    await armJournal();
    // The completion value must not be the pending promise: awaitPromise would hold this evaluate
    // until the response lands, and the response only lands once the paused one is failed below.
    await evaluate(`(()=>{window.secondBegin=window.__autoPlanJournal.begin(${JSON.stringify(second)}).then(e=>({phase:e.phase,key:e.request_key}),err=>({error:String(err&&err.message||err)}));return 1})()`);
    let paused = await waitDropped(dropped);
    assert.equal(paused.responseStatusCode, 200, 'the dropped create never committed successfully');
    await connection.send('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'ConnectionReset' });
    const secondOutcome = await evaluate('window.secondBegin');
    const planTwo = (await serverPlans()).plans.find(item => item.issue === '26018');
    assert.ok(planTwo, `the lost response still had to commit the plan: ${JSON.stringify(await serverPlans())}`);
    await waitFor(verified, 'the product never re-verified its local connection after the lost response');
    let pending = (await readJournal()).find(x => x.operation === 'create' && x.canonical_request.issue === '26018');
    assert.ok(pending, 'the lost create response lost its local copy: ' + JSON.stringify(secondOutcome));
    assert.ok(['submitted', 'accepted'].includes(pending.phase),
      `the lost create response must stay pending locally, saw ${pending.phase}`);
    const pendingCreateKey = pending.request_key;

    mark('phase 2: lose a cancel response after the server committed');
    dropped = armDrop('cancel');
    await armJournal();
    await evaluate(`(()=>{window.secondCancel=window.__autoPlanJournal.beginOperation('cancel',{id:${JSON.stringify(planTwo.id)}}).then(e=>({phase:e.phase,key:e.request_key}),err=>({error:String(err&&err.message||err)}));return 1})()`);
    paused = await waitDropped(dropped);
    assert.equal(paused.responseStatusCode, 200);
    await connection.send('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'ConnectionReset' });
    const cancelOutcome = await evaluate('window.secondCancel');
    pending = (await readJournal()).find(x => x.operation === 'cancel');
    assert.ok(pending, 'the lost cancel response lost its local copy: ' + JSON.stringify(cancelOutcome));
    assert.ok(['submitted', 'accepted'].includes(pending.phase), `the lost cancel must stay pending locally, saw ${pending.phase}`);
    const pendingCancelKey = pending.request_key;
    assert.equal(postCounts.create, 2, `no create may be resent after a lost response, saw ${postCounts.create}`);
    assert.equal(postCounts.cancel, 2, `no cancel may be resent after a lost response, saw ${postCounts.cancel}`);

    mark('phase 2: restart LocalServer and reload the product page');
    const previousPid = serverProcess.pid;
    await stopServer(serverProcess);
    await startServer();
    assert.notEqual(serverProcess.pid, previousPid, 'LocalServer was not restarted');
    await connection.send('Page.reload', { ignoreCache: true });
    await waitFor(`${verified} && Boolean(document.querySelector('#rolling-plan-write-journal'))`,
      'the prospective panel did not come back after the LocalServer restart');
    await waitFor(acceptedPanel(pendingCancelKey), 'the product poll never recovered the lost cancel write');
    await waitFor(acceptedPanel(pendingCreateKey),
      'the product poll never recovered the lost create write: its canonical receipt does not match the bytes the service stored');
    for (const key of [pendingCreateKey, pendingCancelKey]) {
      const receipt = await statusRoute(key);
      assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
      assert.equal(receipt.body.status, 'accepted', `${key}: ${JSON.stringify(receipt.body)}`);
      assert.equal(receipt.body.request_key, key);
      assert.equal(receipt.body.operation, key === pendingCreateKey ? 'create' : 'cancel');
    }
    assert.equal(postCounts.create, 2, `the restart provoked a resend, saw ${postCounts.create} create posts`);
    assert.equal(postCounts.cancel, 2, `the restart provoked a resend, saw ${postCounts.cancel} cancel posts`);

    /* Phase 3: the pinned fix - a parked read-only query must never block its own object. */
    mark('phase 3: prove the product polls the status route on its own three second loop');
    for (let i = 0; i < 300 && !statusQueries; i++) await sleep(100);
    assert.ok(statusQueries > 0, `the product never polled the auto plan status route by itself: ${serverOutput}`);
    const acceptedCreate = (await readJournal()).find(x => x.request_key === created.key);
    assert.equal(acceptedCreate.phase, 'accepted');

    mark('phase 3: park the product status query of the accepted create copy');
    parkKey = created.key;
    for (let i = 0; i < 300 && !heldStatus; i++) await sleep(100);
    assert.ok(heldStatus, 'the product read-only status query was never parked');
    assert.equal(heldStatus.request.url, `${origin}/api/rolling-training-plan-writes?key=${created.key}`);
    const beforeCreateQuery = statusQueries;

    const sameObject = await begin(first);
    assert.equal(/正在其他页面/.test(sameObject.error), false,
      `a parked read-only query blocked a new plan for the same series and issue: "${sameObject.error}"`);
    assert.ok(statusQueries > beforeCreateQuery,
      'the same-object plan never reached the read-only status route of its own, so it never reconciled');
    assert.equal(postCounts.create, 2, `a parked read-only query provoked a resend, saw ${postCounts.create} create posts`);
    assert.equal(postCounts.cancel, 2, `a parked read-only query provoked a resend, saw ${postCounts.cancel} cancel posts`);

    await armConfirm();
    assert.equal(await clickControl('check', created.key), true, 'the product never offered 查询状态 for the accepted copy');
    for (let i = 0; i < 40 && !(await entryText(created.key)).includes('服务端已受理'); i++) await sleep(100);
    const checkToast = await peekToast();
    assert.equal(/正在其他页面/.test(checkToast), false,
      `the page refused its own 查询状态 while its read-only status query was in flight: "${checkToast}"`);
    assert.equal(/核对失败|内容不符/.test(checkToast), false,
      `the accepted create receipt could not be matched against the request bytes the service stored: "${checkToast}"`);

    mark('phase 3: 核实后清理 on the accepted create copy while its own query is parked');
    assert.equal(await clickControl('dismiss', created.key), true, 'the product never offered 核实后清理 for the accepted create copy');
    for (let i = 0; i < 200; i++) {
      const toast = await peekToast();
      assert.equal(/核对失败|内容不符|正在其他页面/.test(toast), false,
        `cleanup of an accepted create copy was refused on the real product path: "${toast}"`);
      if (!(await readJournal()).some(x => x.request_key === created.key)) break;
      await sleep(100);
    }
    assert.equal((await readJournal()).some(x => x.request_key === created.key), false,
      '核实后清理 did not remove the accepted create copy on the real product path');
    assert.ok((await serverPlans()).plans.some(item => item.issue === '26017'),
      'cleaning the local copy must keep the server side plan');

    mark('phase 3: park the product status query of the accepted cancel copy');
    await connection.send('Fetch.continueRequest', { requestId: heldStatus.requestId });
    heldStatus = null;
    for (let i = 0; i < 300 && !heldStatus; i++) {
      parkKey = pendingCancelKey;
      await sleep(100);
    }
    assert.ok(heldStatus, 'the recovered cancel query was never parked');
    const beforeCancelQuery = statusQueries;

    const again = await beginOperation('cancel', { id: planTwo.id });
    assert.equal(again.error, '', `a parked read-only query blocked a same-object write: "${again.error}"`);
    assert.equal(again.phase, 'accepted', 'the same-object write must reconcile to the accepted copy it found');
    assert.ok(statusQueries > beforeCancelQuery, 'the same-object write never reached the read-only status route of its own');

    assert.equal(await clickControl('dismiss', pendingCancelKey), true, 'the product never offered 核实后清理 again');
    for (let i = 0; i < 80; i++) {
      const toast = await peekToast();
      assert.equal(/正在其他页面/.test(toast), false,
        `the page refused its own cleanup while a read-only query was parked: "${toast}"`);
      if (!(await readJournal()).some(x => x.request_key === pendingCancelKey)) break;
      await sleep(100);
    }
    assert.equal((await readJournal()).some(x => x.request_key === pendingCancelKey), false,
      'the accepted cancel copy survived cleanup although only a read-only query was parked');

    mark('phase 3: release the parked query and require an honest reconciliation');
    await connection.send('Fetch.continueRequest', { requestId: heldStatus.requestId });
    heldStatus = null;
    parkKey = null;
    for (let i = 0; i < 40; i++) await sleep(100);
    copies = await readJournal();
    assert.equal(copies.some(x => x.request_key === pendingCancelKey), false,
      'the released read-only query resurrected the local copy the operator had just cleared');
    const survivor = copies.find(x => x.request_key === pendingCreateKey);
    assert.equal(survivor?.phase, 'accepted', 'the released query destroyed the recovered create copy: ' + JSON.stringify(copies));
    assert.equal(copies.length, 1, 'only the recovered create copy may remain: ' + JSON.stringify(copies));
    assert.equal(postCounts.create, 2, `still no resend after the release, saw ${postCounts.create} create posts`);
    assert.equal(postCounts.cancel, 2, `still no resend after the release, saw ${postCounts.cancel} cancel posts`);
    assert.equal((await statusRoute(pendingCancelKey)).body.status, 'accepted',
      'the server must still hold the write whose local copy was cleaned');

    const version = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();
    const browserConnection = await connect(version.webSocketDebuggerUrl);
    browserSocket = browserConnection.socket;
    await browserConnection.send('Browser.close');
    await new Promise(resolve => {
      const timer = setTimeout(() => { if (chromeProcess.exitCode === null) chromeProcess.kill(); resolve(); }, 8000);
      chromeProcess.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  } catch (error) {
    fs.writeFileSync(path.join(root, 'auto-plan-e2e-last-error.txt'), stage + '\n' + (error && error.stack || error) + '\n' + serverOutput);
    console.error(error && error.stack || error);
    throw error;
  } finally {
    try { pageSocket?.close(); } catch {}
    try { browserSocket?.close(); } catch {}
    for (const child of [chromeProcess, serverProcess]) {
      if (child && child.exitCode === null) {
        child.kill();
        await new Promise(resolve => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
      }
    }
    for (const target of [profile, dataDirectory]) {
      const absolute = path.resolve(target);
      assert.ok(absolute.startsWith(root + path.sep), 'refuse cleanup outside .tmp');
      fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});
