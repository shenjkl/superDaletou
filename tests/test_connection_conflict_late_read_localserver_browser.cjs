const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

// AC73/AC74/AC75 browser evidence against the real LocalServer:
// AC75: a held stale GET /api/update-plans response must be discarded after the
//       connection epoch bumps, so a tampered late response never overwrites the
//       re-verified page state.
// AC74: a fenced edit request that arrives late gets a real 409 (write.status
//       fenced), a stale-sha edit gets a real 400 conflict, and neither flips the
//       connection state; the editor keeps the user's input.
// AC73: killing the LocalServer shows the disconnect notice, keeps the open
//       editor's edits and journal "unverified" labels, and the live page
//       (no reload) re-verifies after the server returns on the same port/DB.

const repository = path.resolve(__dirname, '..');
const browser = [
  process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean).find(candidate => fs.existsSync(candidate));
const python = process.env.DLT_PYTHON || path.join(repository, '.venv', 'Scripts', 'python.exe');
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;

const NOTICE_DISCONNECT_TEXT = '本机服务连接或状态无法确认。部分页面的旧状态已隐藏或标为未核验；编辑内容保留，连接恢复后重新核验。';
const EDIT_PENDING_TEXT = '修改请求已保存在本机，结果待确认；请在上方查询或继续原请求。';
const FENCED_ERROR_TEXT = '原请求已封止，服务端将拒绝迟到提交。';
const SERVER_409_TEXT = '该更新操作已被封止，迟到请求不能执行';
const SHA_CONFLICT_TEXT = '计划配置已变化，请重新加载后再编辑';
const UNVERIFIED_LABEL = '本机记录待核验';
const UNVERIFIED_GUIDANCE = '该请求曾有服务端结果，但当前无法核验；不要重发或清理。';
const ACCEPTED_LABEL = '服务端已记录';
const REJECTED_LABEL = '服务端已拒绝';
// Never create the journal database ahead of the product: probe with
// indexedDB.databases() first and keep the product's exact schema if an
// upgrade ever runs, otherwise an empty version-1 database would permanently
// starve the product of its writes store (existing-entry reads would hang).
const IDB_ENTRIES = "new Promise((resolve,reject)=>{(indexedDB.databases?indexedDB.databases():Promise.resolve(null)).then(list=>{if(Array.isArray(list)&&!list.some(d=>d.name==='dlt-update-write-journal')){resolve([]);return;}const r=indexedDB.open('dlt-update-write-journal',1);r.onupgradeneeded=()=>r.result.createObjectStore('writes',{keyPath:'request_key'});r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result;let tx;try{tx=db.transaction('writes','readonly');}catch(error){db.close();resolve([]);return;}const get=tx.objectStore('writes').getAll();get.onsuccess=()=>{db.close();resolve(get.result)};get.onerror=()=>{db.close();reject(get.error)}}}).catch(()=>reject(new Error('indexedDB databases() enumeration failed')))})";

test('real Chrome discards late stale reads, keeps real 409/400 conflicts local, and recovers live', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 300000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'connection-conflict-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'connection-conflict-data-'));
  let serverProcess;
  let chromeProcess;
  let pageSocket;
  let browserSocket;
  let serverOutput = '';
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
    await startServer();
    const origin = `http://127.0.0.1:${port}`;
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#data`], { windowsHide: true, stdio: 'ignore' });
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
    const connectDevtools = async url => {
      const ws = new WebSocket(url);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DevTools WebSocket open timed out')), 10000);
        ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
      });
      let nextId = 1;
      const pending = new Map();
      const eventListeners = [];
      ws.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.method && !message.id) {
          for (const listener of eventListeners) {
            try { listener(message); } catch {}
          }
          return;
        }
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
      return { socket: ws, send, onEvent: listener => eventListeners.push(listener) };
    };
    const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    const page = targets.find(target => target.type === 'page' && target.url === `${origin}/#data`);
    assert.ok(page?.webSocketDebuggerUrl, 'data and rules page target was not found');
    const connection = await connectDevtools(page.webSocketDebuggerUrl);
    pageSocket = connection.socket;
    const evaluate = async expression => {
      let result;
      try { result = await connection.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); }
      catch (error) { throw new Error(`${error.message}; expression=${expression.slice(0, 140)}`); }
      if (result.exceptionDetails) throw new Error(result.result?.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await connection.send('Runtime.enable');
    const withTimeout = (promise, milliseconds, label) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(label)), milliseconds)),
    ]);
    const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
    const readEntries = () => evaluate(IDB_ENTRIES);
    const poll = async (work, check, { interval = 150, attempts = 100, label = 'condition' } = {}) => {
      let last;
      for (let i = 0; i < attempts; i++) {
        last = await work();
        if (check(last)) return last;
        await sleep(interval);
      }
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)?.slice(0, 500)}`);
    };
    const articleText = key => evaluate(`(() => { const a=[...document.querySelectorAll('#update-write-journal article')].find(a=>a.textContent.includes('${key}')); return a?a.textContent:''; })()`);
    const editorSnapshot = () => evaluate(`(() => { const f=document.querySelector('#update-plan-edit-form'); if(!f) return {exists:false,status:document.body.dataset.serverStatus}; return {exists:true,plan:f.dataset.plan,sha:f.dataset.sha,value:f.querySelector('[name="interval"]').value,dirty:f.dataset.dirty||'',error:f.querySelector('[data-plan-edit-error]')?.textContent||'',status:document.body.dataset.serverStatus}; })()`);
    const noticeSnapshot = () => evaluate(`(() => { const n=document.getElementById('connection-notice'); return {hidden:n.hidden,text:n.textContent}; })()`);

    const held = { getPlans: null, pauseEdit: null, failToggle: null };
    const capturedEditResponses = [];
    const armHoldGet = () => new Promise(resolve => { held.getPlans = resolve; });
    const armPauseEdit = () => new Promise(resolve => { held.pauseEdit = resolve; });
    const armFailToggle = () => new Promise(resolve => { held.failToggle = resolve; });
    let holdGetArmed = false, pauseEditArmed = false, failToggleArmed = false;
    connection.onEvent(message => {
      if (message.method !== 'Fetch.requestPaused') return;
      const params = message.params;
      const url = params.request.url, method = params.request.method;
      const responseStage = params.responseStatusCode !== undefined;
      if (!responseStage) {
        if (method === 'POST' && url === `${origin}/api/update-plans/edit` && pauseEditArmed) {
          pauseEditArmed = false;
          const resolve = held.pauseEdit; held.pauseEdit = null;
          resolve(params);
          return;
        }
        if (method === 'POST' && url === `${origin}/api/update-plans/set-enabled` && failToggleArmed) {
          failToggleArmed = false;
          const resolve = held.failToggle; held.failToggle = null;
          resolve(params);
          return;
        }
      } else {
        if (method === 'GET' && url === `${origin}/api/update-plans` && holdGetArmed) {
          holdGetArmed = false;
          const resolve = held.getPlans; held.getPlans = null;
          resolve(params);
          return;
        }
        if (method === 'POST' && url === `${origin}/api/update-plans/edit`) {
          connection.send('Fetch.getResponseBody', { requestId: params.requestId }).then(
            bodyResult => {
              const raw = bodyResult.base64Encoded === false
                ? bodyResult.body
                : Buffer.from(bodyResult.body, 'base64').toString('utf8');
              try { capturedEditResponses.push({ status: params.responseStatusCode, body: JSON.parse(raw) }); }
              catch { capturedEditResponses.push({ status: params.responseStatusCode, body: null }); }
              connection.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
            },
            () => connection.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {}));
          return;
        }
      }
      connection.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
    });
    await connection.send('Fetch.enable', { patterns: [
      { urlPattern: `${origin}/api/update-plans`, requestStage: 'Response' },
      { urlPattern: `${origin}/api/update-plans/edit*`, requestStage: 'Request' },
      { urlPattern: `${origin}/api/update-plans/edit*`, requestStage: 'Response' },
      { urlPattern: `${origin}/api/update-plans/set-enabled*`, requestStage: 'Request' },
    ] });

    const fillPlanForm = interval => evaluate(`(() => {
      const form=document.querySelector('#update-plan-form');form.closest('details').open=true;
      document.querySelector('#plan-start').value='2099-01-01T00:00';
      document.querySelector('#plan-interval').value='${interval}';
      document.querySelector('#plan-size').value='1';
      document.querySelector('#plan-timeout').value='1';
      document.querySelector('#plan-max').value='1048576';
      document.querySelector('#plan-retries').value='0';
      document.querySelector('#plan-wait').value='1';
      document.querySelector('#plan-pages').value='3';
      return {valid:form.checkValidity(),values:Object.fromEntries(new FormData(form))};
    })()`);

    let formReady = false;
    for (let i = 0; i < 300; i++) {
      formReady = await evaluate("Boolean(document.querySelector('#update-plan-form') && document.body.dataset.serverStatus==='verified')");
      if (formReady) break;
      await sleep(100);
    }
    assert.equal(formReady, true, 'update-plan form did not become ready against LocalServer');

    // ---------- Phase A (AC75): a held stale plans response must not survive an epoch bump ----------
    const filledA = await fillPlanForm(3600);
    assert.equal(filledA.valid, true, `synthetic plan form is invalid: ${JSON.stringify(filledA)}`);
    await evaluate("document.querySelector('#update-plan-form').requestSubmit()");
    const createA = await poll(async () => {
      const entries = await readEntries();
      return entries.find(entry => entry.operation === 'update_plan_create' && entry.phase === 'accepted'
        && entry.request.config.interval_seconds === 3600);
    }, entry => Boolean(entry?.result?.id), { label: 'plan A creation receipt' });
    const planAId = createA.result.id;
    const plansA = await poll(() => evaluate(`(() => ({status:document.body.dataset.serverStatus,list:document.querySelector('#update-plan-list')?.textContent||''}))()`),
      state => state.status === 'verified' && state.list.includes('每 3600 秒'),
      { label: 'plan A rendered in list' });

    holdGetArmed = true;
    const heldGetPromise = armHoldGet();
    const pausedGet = await withTimeout(heldGetPromise, 12000, 'periodic plans GET was not paused at the response stage');
    assert.equal(pausedGet.request.method, 'GET');
    assert.equal(pausedGet.responseStatusCode, 200, 'held plans GET did not succeed on the server');
    const heldBody = await connection.send('Fetch.getResponseBody', { requestId: pausedGet.requestId });
    const plansPayload = JSON.parse(Buffer.from(heldBody.body, 'base64').toString('utf8'));
    const realPlanA = plansPayload.plans.find(plan => plan.id === planAId);
    assert.ok(realPlanA, 'held response did not contain the created plan');
    const tamperedPayload = { ...plansPayload, plans: [...plansPayload.plans, {
      ...realPlanA,
      id: 'deadbeef'.repeat(8),
      config: { ...realPlanA.config, interval_seconds: 987654 },
    }] };
    assert.equal(tamperedPayload.plans.length, plansPayload.plans.length + 1);

    failToggleArmed = true;
    const heldTogglePromise = armFailToggle();
    await evaluate(`document.querySelector('#update-plan-list [data-action="toggle-plan"][data-plan="${planAId}"]').click()`);
    const pausedToggle = await withTimeout(heldTogglePromise, 12000, 'plan toggle POST was not paused at the request stage');
    await connection.send('Fetch.failRequest', { requestId: pausedToggle.requestId, errorReason: 'ConnectionReset' });
    const unverifiedA = await poll(() => evaluate("document.body.dataset.serverStatus"),
      status => status === 'unverified', { label: 'connection marked unverified after reset' });
    assert.equal(unverifiedA, 'unverified');
    const noticeA = await noticeSnapshot();
    assert.equal(noticeA.hidden, false, 'disconnect notice must be visible while unverified');
    assert.equal(noticeA.text, NOTICE_DISCONNECT_TEXT, 'disconnect notice copy changed');

    await connection.send('Fetch.fulfillRequest', { requestId: pausedGet.requestId, responseCode: 200,
      responseHeaders: pausedGet.responseHeaders, body: Buffer.from(JSON.stringify(tamperedPayload)).toString('base64') });
    let sawMarker = false;
    let recovered = null;
    for (let i = 0; i < 160; i++) {
      recovered = await evaluate(`(() => ({status:document.body.dataset.serverStatus,list:document.querySelector('#update-plan-list')?.textContent||''}))()`);
      if (recovered.list.includes('deadbeef') || recovered.list.includes('987654')) sawMarker = true;
      if (recovered.status === 'verified' && recovered.list.includes('每 3600 秒') && !recovered.list.includes('deadbeef')) break;
      await sleep(150);
    }
    assert.equal(sawMarker, false, 'stale late plans response overwrote the re-verified page state');
    assert.equal(recovered.status, 'verified', 'live page did not re-verify after the injected connection failure');
    assert.ok(recovered.list.includes('每 3600 秒'), 're-verified plan list lost the real plan');
    assert.ok(!recovered.list.includes('987654'), 'tampered plan interval leaked into the plan list');
    const noticeGone = await noticeSnapshot();
    assert.equal(noticeGone.hidden, true, 'disconnect notice must hide after re-verification');

    // ---------- Phase B (AC74): real 409 for a fenced late edit, real 400 for a stale sha, connection stays verified ----------
    const filledB = await fillPlanForm(1800);
    assert.equal(filledB.valid, true, `synthetic plan B form is invalid: ${JSON.stringify(filledB)}`);
    await evaluate("document.querySelector('#update-plan-form').requestSubmit()");
    const createB = await poll(async () => {
      const entries = await readEntries();
      return entries.find(entry => entry.operation === 'update_plan_create' && entry.phase === 'accepted'
        && entry.request.config.interval_seconds === 1800);
    }, entry => Boolean(entry?.result?.id), { label: 'plan B creation receipt' });
    const planBId = createB.result.id;
    const plansB = await poll(() => evaluate(`(() => ({status:document.body.dataset.serverStatus,list:document.querySelector('#update-plan-list')?.textContent||''}))()`),
      state => state.status === 'verified' && state.list.includes('每 1800 秒'),
      { label: 'plan B rendered in list' });

    await evaluate(`document.querySelector('#update-plan-list [data-action="edit-plan"][data-plan="${planBId}"]').click()`);
    const openedEditor = await poll(editorSnapshot, snap => snap.exists === true, { label: 'plan editor opened' });
    const originalSha = openedEditor.sha;
    assert.match(originalSha, /^[0-9a-f]{64}$/, 'editor form did not carry the current config sha');
    await evaluate(`(() => { const f=document.querySelector('#update-plan-edit-form'); const i=f.querySelector('[name="interval"]'); i.value='4500'; i.dispatchEvent(new Event('input',{bubbles:true})); return {value:i.value,dirty:f.dataset.dirty||''}; })()`);
    pauseEditArmed = true;
    const heldEditPromise = armPauseEdit();
    await evaluate("document.querySelector('#update-plan-edit-form').requestSubmit()");
    const pausedEdit = await withTimeout(heldEditPromise, 12000, 'plan edit POST was not paused at the request stage');
    const k1Entry = await poll(async () => {
      const entries = await readEntries();
      const matches = entries.filter(entry => entry.operation === 'update_plan_edit' && entry.phase === 'submitted');
      return matches;
    }, matches => matches.length === 1, { label: 'paused edit request retained locally' });
    const editKey = k1Entry[0].request_key;
    const fenceButton = await poll(
      () => evaluate(`Boolean(document.querySelector('#update-write-journal [data-update-write-action="fence"][data-request="${editKey}"]'))`),
      present => present === true, { attempts: 70, label: 'fence button for the paused edit' });
    assert.equal(fenceButton, true, 'journal did not offer fencing for the in-flight edit');
    await evaluate(`window.confirm=()=>true;document.querySelector('#update-write-journal [data-update-write-action="fence"][data-request="${editKey}"]').click()`);
    const fencedLocal = await poll(async () => {
      const entries = await readEntries();
      return entries.find(entry => entry.request_key === editKey);
    }, entry => entry?.phase === 'fenced', { label: 'edit request fenced locally' });
    assert.equal(fencedLocal.phase, 'fenced');

    await connection.send('Fetch.continueRequest', { requestId: pausedEdit.requestId });
    const late409 = await poll(() => capturedEditResponses.find(response => response.status === 409),
      response => Boolean(response), { label: 'late edit got a real 409' });
    assert.equal(late409.body.error, SERVER_409_TEXT, 'server 409 message mismatch');
    assert.equal(late409.body.write.status, 'fenced');
    assert.equal(late409.body.write.request_key, editKey);
    assert.equal(late409.body.write.operation, 'update_plan_edit');
    const after409 = await poll(editorSnapshot,
      snap => snap.exists === true && snap.error === EDIT_PENDING_TEXT && snap.status === 'verified',
      { label: 'editor after the real 409' });
    assert.equal(after409.value, '4500', 'editor lost the pending edit value after the 409');
    assert.equal(after409.dirty, 'true', 'editor must stay dirty after the 409');
    const k1Article = await poll(() => articleText(editKey),
      text => text.includes(FENCED_ERROR_TEXT), { label: 'fenced journal copy after the 409' });
    assert.ok(k1Article.includes('原请求已封止'), 'journal label must mark the request as fenced');
    const serverStatus409 = await evaluate("document.body.dataset.serverStatus");
    assert.equal(serverStatus409, 'verified', 'a real 409 must not flip the connection state');

    await evaluate(`document.querySelector('#update-write-journal [data-update-write-action="retry"][data-request="${editKey}"]').click()`);
    const retryEntry = await poll(async () => {
      const entries = await readEntries();
      return entries.find(entry => entry.operation === 'update_plan_edit' && entry.retry_of === editKey);
    }, entry => entry?.phase === 'accepted', { label: 'linked retry accepted' });
    const retryKey = retryEntry.request_key;
    const committed = await poll(() => evaluate(`(() => ({status:document.body.dataset.serverStatus,list:document.querySelector('#update-plan-list')?.textContent||''}))()`),
      state => state.status === 'verified' && state.list.includes('每 4500 秒'),
      { label: 'committed interval 4500 rendered' });
    const staleEditor = await editorSnapshot();
    assert.equal(staleEditor.exists, true, 'editor must survive the linked retry committed from the journal');
    assert.equal(staleEditor.sha, originalSha, 'editor must keep the stale config sha it was opened with');
    assert.equal(staleEditor.value, '4500');
    const retryArticle = await articleText(retryKey);
    assert.ok(retryArticle.includes(ACCEPTED_LABEL), 'retry request must show the accepted label');

    await evaluate(`(() => { const f=document.querySelector('#update-plan-edit-form'); const i=f.querySelector('[name="interval"]'); i.value='5100'; i.dispatchEvent(new Event('input',{bubbles:true})); return {value:i.value,dirty:f.dataset.dirty||''}; })()`);
    await evaluate("document.querySelector('#update-plan-edit-form').requestSubmit()");
    const conflict = await poll(() => capturedEditResponses.find(response => response.status === 400),
      response => Boolean(response), { label: 'stale-sha edit got a real 400' });
    assert.equal(conflict.body.error, SHA_CONFLICT_TEXT, 'server 400 conflict message mismatch');
    const conflictEntry = await poll(async () => {
      const entries = await readEntries();
      return entries.find(entry => entry.operation === 'update_plan_edit'
        && entry.request.config.interval_seconds === 5100 && entry.request.expected_sha256 === originalSha);
    }, entry => entry?.phase === 'rejected', { label: 'conflicting edit rejected locally' });
    assert.equal(conflictEntry.phase, 'rejected');
    const conflictEditor = await poll(editorSnapshot,
      snap => snap.exists === true && snap.error === SHA_CONFLICT_TEXT && snap.status === 'verified',
      { label: 'editor after the real 400' });
    assert.equal(conflictEditor.value, '5100', 'editor must keep the conflicting input after the 400');
    assert.equal(conflictEditor.dirty, 'true');
    const conflictArticle = await articleText(conflictEntry.request_key);
    assert.ok(conflictArticle.includes(REJECTED_LABEL), 'rejected journal label missing for the conflicting edit');
    assert.equal(conflictEditor.status, 'verified', 'a real 400 must not flip the connection state');
    assert.equal(capturedEditResponses.length, 3, 'unexpected extra edit responses captured');
    assert.deepEqual(capturedEditResponses.map(response => response.status), [409, 200, 400]);

    // ---------- Phase C (AC73): disconnect notice, retained edits, live recovery without reload ----------
    await stopServer(serverProcess);
    const down = await poll(() => evaluate(`(() => ({status:document.body.dataset.serverStatus}))()`),
      state => state.status === 'unverified', { attempts: 70, label: 'page noticed the LocalServer is down' });
    const downNotice = await noticeSnapshot();
    assert.equal(downNotice.hidden, false);
    assert.equal(downNotice.text, NOTICE_DISCONNECT_TEXT, 'disconnect notice copy changed');
    const downEditor = await editorSnapshot();
    assert.equal(downEditor.exists, true, 'open editor must survive the disconnect');
    assert.equal(downEditor.value, '5100', 'editor edits must be retained while disconnected');
    assert.equal(downEditor.dirty, 'true');
    const downAccepted = await poll(() => articleText(retryKey),
      text => text.includes(UNVERIFIED_LABEL) && text.includes(UNVERIFIED_GUIDANCE),
      { label: 'accepted journal entry marked unverified while disconnected' });
    const downRejected = await articleText(conflictEntry.request_key);
    assert.ok(downRejected.includes(REJECTED_LABEL), 'rejected entry must not pretend to be re-verified');

    await startServer();
    const up = await poll(() => evaluate(`(() => ({status:document.body.dataset.serverStatus,list:document.querySelector('#update-plan-list')?.textContent||''}))()`),
      state => state.status === 'verified' && state.list.includes('每 4500 秒') && !state.list.includes('每 5100 秒'),
      { attempts: 100, label: 'live page re-verified after the server returned' });
    const upNotice = await noticeSnapshot();
    assert.equal(upNotice.hidden, true, 'disconnect notice must hide after live re-verification');
    assert.equal(upNotice.text, '');
    const upEditor = await editorSnapshot();
    assert.equal(upEditor.exists, true, 'open editor must survive the live recovery');
    assert.equal(upEditor.value, '5100', 'unsaved editor input must survive the live recovery');
    assert.equal(upEditor.dirty, 'true');
    assert.ok(up.list.includes('每 3600 秒') && up.list.includes('每 4500 秒'), 're-verified list must show server state');
    assert.ok(!up.list.includes('每 5100 秒'), 'unsaved editor input must not leak into the server-verified list');
    const upAccepted = await poll(() => articleText(retryKey),
      text => text.includes(ACCEPTED_LABEL) && !text.includes(UNVERIFIED_LABEL),
      { label: 'accepted journal entry re-verified after recovery' });

    const version = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();
    const browserConnection = await connectDevtools(version.webSocketDebuggerUrl);
    browserSocket = browserConnection.socket;
    await browserConnection.send('Browser.close');
    await new Promise(resolve => {
      let timer;
      const done = () => { clearTimeout(timer); resolve(); };
      timer = setTimeout(() => { if (chromeProcess.exitCode === null) chromeProcess.kill(); setTimeout(done, 2000); }, 8000);
      chromeProcess.once('exit', done);
      if (chromeProcess.exitCode !== null || chromeProcess.signalCode !== null) done();
    });
  } finally {
    try { pageSocket?.close(); } catch {}
    try { browserSocket?.close(); } catch {}
    for (const proc of [chromeProcess, serverProcess]) {
      if (proc && proc.exitCode === null) {
        proc.kill();
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 3000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    for (const target of [profile, dataDirectory]) {
      const absolute = path.resolve(target);
      assert.ok(absolute.startsWith(root + path.sep), 'refuse to remove test data outside .tmp test root');
      fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});
