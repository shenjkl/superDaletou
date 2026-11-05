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

const LEDGER_QUERY = `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=20)
key = sys.argv[2]
def count(table):
    return db.execute('SELECT COUNT(*) FROM ' + table + ' WHERE request_key = ?', (key,)).fetchone()[0]
rows = db.execute("SELECT COUNT(*) FROM update_write_requests WHERE operation = 'autostart_set_enabled'").fetchone()[0]
print(json.dumps({'requests': count('update_write_requests'), 'fences': count('update_write_fences'),
                  'retries': count('update_write_retries'), 'autostart_rows': rows}))
`;

const JOURNAL_READ = `(async()=>await new Promise((resolve,reject)=>{
  const r=indexedDB.open('dlt-update-write-journal',1);r.onerror=()=>reject(r.error);
  r.onsuccess=()=>{const db=r.result,tx=db.transaction('writes','readonly'),get=tx.objectStore('writes').getAll();
    get.onsuccess=()=>{db.close();resolve(get.result)};get.onerror=()=>{db.close();reject(get.error)}}}))()`;

test('real Chrome recovers Windows logon-startup writes across a LocalServer process restart', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 300000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'autostart-e2e-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'autostart-e2e-data-'));
  const registryState = path.join(dataDirectory, 'registry-state.json');
  const database = path.join(dataDirectory, 'browser-test.sqlite3');
  let serverProcess;
  let chromeProcess;
  let pageSocket;
  let browserSocket;
  let serverOutput = '';
  const enableButton = '#autostart-controls [data-action="toggle-autostart"][data-enable="true"]';
  const disableButton = '#autostart-controls [data-action="toggle-autostart"][data-enable="false"]';
  try {
    fs.writeFileSync(registryState, JSON.stringify({ exists: false, entry: null, writes: 0,
      blind: false, blind_observe: false }));
    const registry = () => JSON.parse(fs.readFileSync(registryState, 'utf8'));
    const setRegistry = patch => {
      const next = { ...registry(), ...patch };
      for (let attempt = 0; ; attempt++) {
        try {
          fs.writeFileSync(registryState, JSON.stringify(next));
          break;
        } catch (error) {
          if (attempt >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
          const wait = Date.now() + 100;
          while (Date.now() < wait) {}
        }
      }
      return registry();
    };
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
        env: { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`,
          DLT_BROWSER_TEST_REGISTRY_STATE: registryState },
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
    const ledger = requestKey => {
      const result = spawnSync(python, ['-c', LEDGER_QUERY, database, requestKey], {
        cwd: repository, encoding: 'utf8', windowsHide: true,
        env: { ...process.env, PYTHONPATH: repository },
      });
      assert.equal(result.status, 0, `ledger query failed: ${result.stderr}`);
      return JSON.parse(result.stdout.trim());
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
    const waitFor = async (description, probe, attempts = 300, interval = 100) => {
      let observed;
      for (let i = 0; i < attempts; i++) {
        observed = await probe();
        if (observed) return observed;
        await new Promise(resolve => setTimeout(resolve, interval));
      }
      throw new Error(`${description} did not happen: ${JSON.stringify(observed)?.slice(0, 600)}`);
    };
    await connection.send('Runtime.enable');
    let dropResponse = false;
    let resolvePaused;
    const armResponseDrop = () => {
      dropResponse = true;
      return new Promise(resolve => { resolvePaused = resolve; });
    };
    let autostartPosts = 0;
    const diagnostics = async () => {
      const page = await evaluate(`JSON.stringify({journal:document.querySelector('#update-write-journal')?.textContent||'',
        controls:document.querySelector('#autostart-controls')?.textContent||'',
        toast:document.querySelector('#toast')?.textContent||'',
        serverStatus:document.body.dataset.serverStatus||''})`).catch(error => `diagnostics failed: ${error.message}`);
      return `${String(page).slice(0, 700)} server=${serverOutput.slice(-500)}`;
    };
    const waitForDroppedResponse = async pausedResponse => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(async () => {
          try { reject(new Error(`logon startup POST did not pause at the browser boundary: ${await diagnostics()}`)); }
          catch (error) { reject(new Error(`logon startup POST did not pause at the browser boundary; ${error.message}`)); }
        }, 20000);
      });
      try { return await Promise.race([pausedResponse, timeout]); }
      finally { clearTimeout(timer); }
    };
    pageSocket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method !== 'Fetch.requestPaused') return;
      const params = message.params;
      if (params.request.method === 'POST' && params.request.url.includes('/api/autostart')) {
        autostartPosts++;
        if (dropResponse) {
          dropResponse = false;
          const resolve = resolvePaused;
          resolvePaused = null;
          resolve(params);
          return;
        }
      }
      connection.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
    });
    await connection.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/api/autostart*`, requestStage: 'Response' }] });
    const panelState = requestKey => evaluate(`(()=>{const root=document.querySelector('#update-write-journal');
      const articles=[...(root?root.querySelectorAll('article'):[])];const article=articles.find(a=>a.textContent.includes('${requestKey}'));
      return {hidden:!root||root.hidden,articles:articles.length,text:article?article.textContent:'',
        buttons:article?[...article.querySelectorAll('[data-update-write-action]')].map(b=>b.dataset.updateWriteAction):[]}})()`);
    const readJournal = () => evaluate(JOURNAL_READ);
    const startupText = () => evaluate(`document.querySelector('#autostart-controls')?.textContent||''`);
    const writeStatus = requestKey => evaluate(`fetch('/api/update-write-requests?key='+encodeURIComponent('${requestKey}'),
      {credentials:'same-origin'}).then(async response=>({http:response.status,body:await response.json().catch(()=>null)}))`);
    const clickJournalAction = (action, requestKey) => evaluate(
      `(()=>{window.confirm=()=>true;const button=document.querySelector('#update-write-journal [data-update-write-action="${action}"][data-request="${requestKey}"]');
        if(!button)return false;button.click();return true})()`);
    const waitForJournalIdle = requestKey => {
      const name = `dlt-update-write:${requestKey}`;
      let clear = 0;
      return waitFor('journal finished the startup request under its Web Lock', async () => {
        const names = await evaluate(`navigator.locks.query().then(state=>state.held.concat(state.pending).map(item=>item.name))`);
        clear = names.includes(name) ? 0 : clear + 1;
        return clear >= 5;
      }, 200, 50);
    };
    const journalDiagnostics = async requestKey => {
      const entries = await readJournal();
      const entry = entries.find(item => item.request_key === requestKey);
      const panel = await panelState(requestKey);
      const toast = await evaluate(`document.querySelector('#toast')?.textContent||''`).catch(() => '');
      const checked = entry ? await writeStatus(requestKey) : null;
      return `phases=${JSON.stringify(entries.map(item => [item.phase, item.error]))} serverStatus=`
        + `${await evaluate(`document.body.dataset.serverStatus||''`).catch(() => 'unknown')} receipt=${JSON.stringify(checked)}`
        + ` toast=${String(toast).slice(0, 200)} panel=${panel.text.slice(0, 300)}`;
    };
    const waitForJournalCleared = (description, requestKey) => waitFor(description, async () => (await readJournal()).length === 0, 100)
      .catch(async error => { throw new Error(`${error.message} | ${await journalDiagnostics(requestKey)}`); });

    await waitFor('logon startup panel ready', async () => (await evaluate(
      "document.body.dataset.serverStatus==='verified' && Boolean(window.UpdateWriteJournal)"
    )) && (await evaluate(`Boolean(document.querySelector('${enableButton}'))`)), 400);
    assert.match(await startupText(), /Windows 登录后启动：未开启/, 'startup panel did not start disabled');
    assert.equal(registry().writes, 0, 'fake registry was touched before any product action');

    // AC76: the committed success response is lost, then the service process restarts.
    const pausedCreation = armResponseDrop();
    const creationClick = await evaluate(`(()=>{const b=document.querySelector('${enableButton}');if(!b)return false;b.click();return true})()`);
    assert.equal(creationClick, true, 'logon startup enable button disappeared before the click');
    const paused = await waitForDroppedResponse(pausedCreation);
    const pausedBody = await connection.send('Fetch.getResponseBody', { requestId: paused.requestId })
      .then(body => String(body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body))
      .catch(() => '');
    assert.equal(paused.responseStatusCode, 200,
      `server did not accept the startup enable (${paused.responseStatusCode}): ${pausedBody.slice(0, 400)}`);
    const expectedCommand = registry().entry[0];
    assert.match(expectedCommand, /pythonw\.exe/, 'startup command did not use pythonw');
    assert.match(expectedCommand, /start-local\.pyw/, 'startup command did not launch the product entry point');
    assert.ok(expectedCommand.includes('browser-test.sqlite3'), 'startup command did not bind this database');
    await connection.send('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'ConnectionReset' });
    const lost = await waitFor('product kept the lost startup request', async () => {
      const entries = await readJournal();
      const entry = entries.find(item => item.operation === 'autostart_set_enabled');
      if (!entry) return false;
      const panel = await panelState(entry.request_key);
      return panel.text.includes('结果待确认') ? { entry, panel } : false;
    });
    assert.equal(lost.entry.request.enabled, true);
    assert.equal(lost.entry.request.port, port, 'product sent a port other than the live service port');
    assert.equal(lost.entry.retry_of, null);
    assert.match(lost.entry.request_key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.match((await evaluate("document.querySelector('#connection-notice')?.textContent||''")), /无法确认/,
      'lost startup response was not reported as an unconfirmed connection');
    assert.equal(registry().writes, 1, 'startup effect was not applied after the lost response');
    const lostReceipt = await writeStatus(lost.entry.request_key);
    assert.equal(lostReceipt.http, 200, 'committed startup receipt was not queryable by the original key');
    assert.equal(lostReceipt.body.write.status, 'accepted');
    assert.deepEqual(ledger(lost.entry.request_key), { requests: 1, fences: 0, retries: 0, autostart_rows: 1 });
    assert.deepEqual(lost.panel.buttons.sort(), ['check', 'continue', 'fence']);
    assert.equal(autostartPosts, 1, 'product UI did not send exactly one startup POST');

    const firstServerPid = serverProcess.pid;
    await stopServer(serverProcess);
    await startServer();
    assert.notEqual(serverProcess.pid, firstServerPid, 'LocalServer was not restarted as a new process');
    await connection.send('Page.reload', { ignoreCache: true });
    await waitFor('application reloaded after restart',
      () => evaluate("document.readyState==='complete' && Boolean(window.UpdateWriteJournal)"), 300, 50);
    const recovered = await waitFor('startup request recovered to accepted', async () => {
      const entries = await readJournal();
      const entry = entries.find(item => item.request_key === lost.entry.request_key);
      const panel = entry ? await panelState(entry.request_key) : null;
      return entry && entry.phase === 'accepted' && panel.buttons.includes('dismiss') ? { entry, panel } : false;
    });
    assert.equal(recovered.entry.result.autostart.state, 'enabled');
    assert.equal((await readJournal()).length, 1, 'recovery created an additional local request');
    assert.equal(recovered.entry.request_key, lost.entry.request_key, 'recovery used a new request key');
    assert.match(recovered.panel.text, /服务端已记录/);
    assert.match(recovered.panel.text, /Windows 登录后启动：已开启。/, 'recovered receipt was not summarised in the product UI');
    await waitFor('startup control shows enabled after recovery', async () => (await startupText()).includes('已开启'), 50);
    assert.match(await startupText(), /Windows 登录后启动：已开启/);
    assert.equal((await evaluate(`Boolean(document.querySelector('${disableButton}'))`)), true,
      'startup panel did not offer the disable action after recovery');
    assert.equal(registry().writes, 1, 'restart recovery repeated the startup effect');
    assert.equal(registry().entry[0], expectedCommand, 'restart rewrote the startup command');
    assert.equal(autostartPosts, 1, 'restart recovery sent another startup POST');
    const acceptedState = await writeStatus(lost.entry.request_key);
    assert.equal(acceptedState.http, 200);
    assert.equal(acceptedState.body.write.status, 'accepted');
    assert.equal(acceptedState.body.write.operation, 'autostart_set_enabled');
    assert.deepEqual(acceptedState.body.write.request, { enabled: true, port });
    assert.equal(acceptedState.body.write.result.autostart.state, 'enabled');
    assert.deepEqual(ledger(lost.entry.request_key), { requests: 1, fences: 0, retries: 0, autostart_rows: 1 });
    await waitForJournalIdle(lost.entry.request_key);
    assert.equal(await clickJournalAction('dismiss', lost.entry.request_key), true);
    await waitForJournalCleared('verified startup request cleaned up', lost.entry.request_key);
    assert.equal((await panelState(lost.entry.request_key)).hidden, true, 'journal panel stayed visible after cleanup');

    // AC77/AC78: the effect applies but the confirming read fails, so nothing is recorded yet.
    setRegistry({ blind_observe: true });
    const disableClick = await evaluate(`(()=>{const b=document.querySelector('${disableButton}');if(!b)return false;b.click();return true})()`);
    assert.equal(disableClick, true, 'logon startup disable button was not available');
    const uncertain = await waitFor('unverifiable startup write stayed pending', async () => {
      const entries = await readJournal();
      const entry = entries.find(item => item.operation === 'autostart_set_enabled' && item.request.enabled === false);
      if (!entry) return false;
      const panel = await panelState(entry.request_key);
      return entry.phase === 'submitted' && panel.text.includes('结果待确认') ? entry : false;
    });
    assert.equal(registry().entry, null, 'disable effect was not applied while the read was blind');
    assert.equal(registry().writes, 2);
    assert.equal(autostartPosts, 2, 'startup disable did not reach the server once');
    const uncertainPanel = await panelState(uncertain.request_key);
    assert.match(uncertainPanel.text, /结果待确认/, 'unverifiable startup write was not kept as pending');
    assert.doesNotMatch(uncertainPanel.text, /已拒绝|失败/, 'unverifiable startup write was reported as a clear failure');
    await connection.send('Page.reload', { ignoreCache: true });
    await waitFor('application reloaded after pending startup write',
      () => evaluate("document.readyState==='complete' && Boolean(window.UpdateWriteJournal)"), 300, 50);
    const refreshed = await waitFor('refresh kept the pending startup request', async () => {
      if (!await evaluate("document.body.dataset.serverStatus==='verified'")) return false;
      const entries = await readJournal();
      const entry = entries.find(item => item.request_key === uncertain.request_key);
      return entry && entry.phase === 'submitted' ? { entry, checked: await writeStatus(entry.request_key) } : false;
    });
    assert.equal(refreshed.checked.http, 404, 'absent startup receipt was treated as recorded');
    assert.equal(autostartPosts, 2, 'refresh resent the pending startup request');
    const pendingPanel = await waitFor('refreshed pending startup request offered the fence action', async () => {
      const panel = await panelState(uncertain.request_key);
      return panel.buttons.includes('fence') ? panel : false;
    }, 100);
    assert.equal(pendingPanel.articles, 1, 'journal rendered more than one startup request');
    assert.match(pendingPanel.text, /结果待确认/);
    assert.match(pendingPanel.text, /查无记录仍不代表原请求未到达服务端/,
      'the missing receipt was presented as proof the request never arrived');
    assert.deepEqual(pendingPanel.buttons.sort(), ['check', 'continue', 'fence']);
    setRegistry({ blind_observe: false });
    assert.equal(await clickJournalAction('check', uncertain.request_key), true);
    const stillPending = await waitFor('startup query kept the original request', async () => {
      const entries = await readJournal();
      const entry = entries.find(item => item.request_key === uncertain.request_key);
      return entry && entry.phase === 'submitted' ? entry : false;
    }, 100);
    assert.equal(stillPending.request_key, uncertain.request_key);
    assert.equal(autostartPosts, 2, 'querying the startup request sent another POST');
    await waitForJournalIdle(uncertain.request_key);
    assert.equal(await clickJournalAction('fence', uncertain.request_key), true);
    const reconciled = await waitFor('startup fence reconciled to the applied effect', async () => {
      const entries = await readJournal();
      const entry = entries.find(item => item.request_key === uncertain.request_key);
      const panel = entry ? await panelState(entry.request_key) : null;
      return entry && entry.phase === 'accepted' && panel.buttons.includes('dismiss') ? { entry, panel } : false;
    }).catch(async error => {
      throw new Error(`${error.message} | ${await journalDiagnostics(uncertain.request_key)}`);
    });
    assert.equal(reconciled.entry.result.autostart.state, 'disabled');
    assert.match(reconciled.panel.text, /Windows 登录后启动：已关闭。/);
    await waitFor('startup control shows disabled after reconciliation', async () => (await startupText()).includes('未开启'), 50);
    assert.equal(registry().writes, 2, 'fence recovery repeated the startup effect');
    assert.deepEqual(ledger(uncertain.request_key), { requests: 1, fences: 0, retries: 0, autostart_rows: 2 });
    assert.equal(autostartPosts, 2, 'startup reconciliation sent an extra POST');
    await waitForJournalIdle(uncertain.request_key);
    assert.doesNotMatch(await evaluate("document.querySelector('#toast')?.textContent||''"), /其他页面/,
      'the fence action was blocked by a stuck Web Lock');
    assert.equal(await clickJournalAction('dismiss', uncertain.request_key), true);
    await waitForJournalCleared('reconciled startup request cleaned up', uncertain.request_key);

    const integrity = await evaluate("fetch('/api/integrity',{credentials:'same-origin'}).then(response=>response.json())");
    assert.equal(integrity.check.status, 'passed', `integrity failed after startup recovery: ${JSON.stringify(integrity).slice(0, 600)}`);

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
