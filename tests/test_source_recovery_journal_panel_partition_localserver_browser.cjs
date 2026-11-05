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

// The source-review/correction family and the encrypted-recovery family deliberately share one
// IndexedDB database and one server-side write ledger. Only the panels must be partitioned: a
// pending recovery row may not be rendered, labelled or wired by the source-write panel.
const WRITE_ROUTES = ['/api/source-reviews', '/api/source-corrections', '/api/source-writes/fence',
  '/api/encrypted-backup/prepare-candidate', '/api/encrypted-backup/activate-candidate', '/api/recovery-writes/fence'];

test('real Chrome renders pending recovery writes only in the recovery panel', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 150000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  try { fs.rmSync(path.join(root, 'journal-partition-last-error.txt'), { force: true }); } catch { /* stale breadcrumb */ }
  const profile = fs.mkdtempSync(path.join(root, 'journal-partition-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'journal-partition-data-'));
  let serverProcess;
  let chromeProcess;
  let socket;
  let serverOutput = '';
  let stage = 'startup';
  const notes = [];
  const mark = value => { stage = value; notes.push(value); };

  try {
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port: available } = probe.address();
        probe.close(error => (error ? reject(error) : resolve(available)));
      });
    });
    mark('phase 0: start LocalServer');
    serverProcess = await new Promise((resolve, reject) => {
      const proc = spawn(python, [path.join(__dirname, 'browser_local_server.py'), dataDirectory, String(port)], {
        cwd: repository,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf-8' },
      });
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => { serverOutput += chunk; });
      let stdout = '';
      const timer = setTimeout(() => reject(new Error(`LocalServer startup timed out: ${serverOutput}`)), 30000);
      proc.once('error', error => { clearTimeout(timer); reject(error); });
      proc.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(proc); }
      });
      proc.once('exit', code => {
        if (code !== 0) { clearTimeout(timer); reject(new Error(`LocalServer exited with ${code}: ${serverOutput}`)); }
      });
    });
    const origin = `http://127.0.0.1:${port}`;

    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#prospective`], { windowsHide: true, stdio: 'ignore' });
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
    const page = targets.find(target => target.type === 'page' && target.url === `${origin}/#prospective`);
    assert.ok(page?.webSocketDebuggerUrl, 'the prospective page target was not found');

    mark('phase 0: connect DevTools');
    socket = new WebSocket(page.webSocketDebuggerUrl);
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
      socket.send(JSON.stringify({ id, method, params }));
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
    const waitFor = async (expression, description, attempts = 400) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const context = await evaluate('document.body.dataset.serverStatus').catch(() => 'unknown');
      throw new Error(`timed out waiting for ${description} (stage: ${stage}, serverStatus: ${context}, `
        + `server output: ${serverOutput.slice(-400)})`);
    };
    await send('Runtime.enable');

    // app.js runs inside an IIFE, so the panels are only driven by the product itself:
    // its 3 second refresh loop re-renders both journals from the real IndexedDB store.
    mark('phase 0: prospective page ready');
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + ' && Boolean(window.SourceWriteJournal) && Boolean(document.getElementById(\'source-write-journal\'))',
      'the prospective page to boot against LocalServer');

    mark('phase 1: store one pending recovery row beside two pending source rows');
    const rows = await evaluate(`(async () => {
      window.__spy = [];
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (url.includes('/api/')) {
          window.__spy.push({ method: String((init && init.method) || (input && input.method) || 'GET').toUpperCase(), url });
        }
        return nativeFetch(input, init);
      };
      const store = window.SourceWriteJournal.browserStore(window.indexedDB);
      const specs = [
        { operation: 'source_review', request: { kind: 'calendar', document_sha256: 'c'.repeat(64),
          url: '${origin}/official/calendar', extracted: { draw_date: '2026-11-07' }, note: '分区验收复核', confirmed: true } },
        { operation: 'source_correction', request: { issue: '26123', old_review_id: 'partition-old-review-1',
          kind: 'rule', document_sha256: 'd'.repeat(64), reason: '分区验收更正', confirmed: true } },
        { operation: 'recovery_prepare', request: { source: 'D:/dlt-partition/backup.dltenc',
          destination: 'D:/dlt-partition/candidate.db', acknowledge: true } },
      ];
      const created = [];
      for (const spec of specs) {
        const requestKey = crypto.randomUUID();
        const requestSha256 = await window.SourceWriteJournal.digest(spec.request);
        await store.add({ version: 1, operation: spec.operation, request_key: requestKey, request_sha256: requestSha256,
          request: spec.request, body: { ...spec.request }, retry_of: null, phase: 'submitted',
          created_at: new Date().toISOString() });
        created.push({ operation: spec.operation, request_key: requestKey });
      }
      return created;
    })()`);
    assert.equal(rows.length, 3, 'the fixture must create two source rows and one recovery row');
    const recovery = rows.find(row => row.operation === 'recovery_prepare');
    const sourceKeys = rows.filter(row => row.operation.startsWith('source_')).map(row => row.request_key);
    assert.equal(sourceKeys.length, 2);

    mark('phase 1: the shared real IndexedDB store holds both families');
    const sharedStore = await evaluate(`(async () => {
      const entries = await window.SourceWriteJournal.browserStore(window.indexedDB).list();
      return entries.map(entry => entry.operation).sort();
    })()`);
    assert.deepEqual(sharedStore, ['recovery_prepare', 'source_correction', 'source_review'],
      'one IndexedDB database is shared by the source and recovery write families');

    mark('phase 1: the product renders the source rows in its own panel');
    await waitFor(`(() => { const panel = document.getElementById('source-write-journal');
      return panel && panel.textContent.includes('${sourceKeys[0]}')
        && panel.textContent.includes('${sourceKeys[1]}'); })()`,
      'the source panel to render both source rows');
    const sourcePanel = await evaluate(`(() => {
      const panel = document.getElementById('source-write-journal');
      const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
      return { html: panel.innerHTML, text: panel.textContent,
        articles: panel.querySelectorAll('article').length,
        entries: Array.from(panel.querySelectorAll('article > p:first-child')).map(node => {
          const label = node.textContent.split(' · ')[0];
          const found = node.textContent.match(uuid);
          return { label, request_key: found ? found[0] : null };
        }),
        wiredKeys: Array.from(new Set(Array.from(panel.querySelectorAll('[data-source-write]'))
          .map(button => button.dataset.request))).sort(),
        actions: Array.from(panel.querySelectorAll('[data-source-write]')).map(button => button.dataset.sourceWrite).sort(),
        buttons: Array.from(panel.querySelectorAll('button')).map(button => button.textContent).sort() };
    })()`);
    const spy = await evaluate('window.__spy.slice()');

    assert.equal(sourcePanel.articles, 2,
      `the source panel must render exactly the two source rows, not ${sourcePanel.articles}`);
    const labelByKey = new Map(sourcePanel.entries.map(entry => [entry.request_key, entry.label]));
    assert.deepEqual(sourcePanel.entries.map(entry => entry.request_key).sort(), [...sourceKeys].sort(),
      'each rendered source row must carry its own request key');
    assert.equal(labelByKey.get(rows[0].request_key), '来源复核', 'the review row must be labelled 来源复核');
    assert.equal(labelByKey.get(rows[1].request_key), '来源更正', 'the correction row must be labelled 来源更正');
    assert.deepEqual(sourcePanel.wiredKeys, [...sourceKeys].sort(),
      'every source panel button must target a source-family request key');
    assert.ok(!sourcePanel.text.includes(recovery.request_key),
      'the pending recovery row leaked into the source-write panel');
    assert.ok(!sourcePanel.html.includes(recovery.request_key),
      'the pending recovery row must not be marked up inside the source panel');
    assert.deepEqual(sourcePanel.actions, ['check', 'check', 'continue', 'continue', 'fence', 'fence'],
      'two submitted source rows should offer query, continue and fence actions');

    mark('phase 1: two rows render without stray separators');
    assert.ok(!sourcePanel.html.includes(',</article>'), 'rendered rows must be concatenated without comma separators');
    assert.ok(!/,/.test(sourcePanel.text),
      `the source panel text carries a stray comma separator: ${sourcePanel.text.slice(0, 400)}`);

    mark('phase 1: the source panel never touches the recovery key over the network');
    assert.ok(spy.every(entry => !entry.url.includes(recovery.request_key)),
      'the source panel must not status-query or fence the recovery request key');
    const sourceStatusQueries = spy.filter(entry => entry.url.includes('/api/source-write-status'));
    assert.ok(sourceStatusQueries.length >= 2, 'the source panel should status-query its own rows');
    assert.ok(sourceStatusQueries.every(entry => sourceKeys.some(key => entry.url.includes(key))),
      'source status queries must carry only source request keys');
    assert.deepEqual(spy.filter(entry => entry.method === 'POST' && WRITE_ROUTES.some(route => entry.url.includes(route))), [],
      'rendering pending rows must not send any write or fence request');

    mark('phase 2: the recovery row is rendered only by the recovery panel');
    const spyLengthBefore = await evaluate('window.__spy.length');
    await evaluate('window.confirm=()=>true; location.hash=\'#data\'; 1');
    await waitFor(`(() => { const panel = document.getElementById('restore-write-journal');
      return panel && panel.textContent.includes('${recovery.request_key}'); })()`,
      'the recovery panel to render the recovery row on the data page');
    await waitFor("document.body.dataset.serverStatus==='verified'", 'the data page connection to be verified', 200);
    const recoveryPanel = await evaluate(`(() => {
      const panel = document.getElementById('restore-write-journal');
      return { articles: panel.querySelectorAll('article').length, text: panel.textContent,
        wiredKeys: Array.from(new Set(Array.from(panel.querySelectorAll('[data-recovery-write]'))
          .map(button => button.dataset.request))).sort(),
        actions: Array.from(panel.querySelectorAll('[data-recovery-write]')).map(button => button.dataset.recoveryWrite).sort() };
    })()`);
    assert.equal(recoveryPanel.articles, 1, `the recovery panel should render only its own row: ${recoveryPanel.text.slice(0, 300)}`);
    assert.ok(recoveryPanel.text.includes('准备候选'), 'the recovery row must be labelled by operation');
    assert.deepEqual(recoveryPanel.wiredKeys, [recovery.request_key], 'recovery buttons must target the recovery request key');
    assert.deepEqual(recoveryPanel.actions, ['check', 'continue', 'fence'],
      'a submitted recovery row should offer query, continue and fence actions');
    assert.ok(!sourceKeys.some(key => recoveryPanel.text.includes(key)),
      'the recovery panel must not render source-family rows');
    await waitFor(`window.__spy.some(entry => entry.url.includes('/api/recovery-write-status')`
      + ` && entry.url.includes('${recovery.request_key}'))`,
      'the recovery panel to status-query the recovery request key', 400);
    const recoverySpy = (await evaluate('window.__spy.slice()')).slice(spyLengthBefore);
    const seen = recoverySpy.map(entry => `${entry.method} ${entry.url.slice(-120)}`);
    assert.ok(recoverySpy.filter(entry => entry.url.includes('/api/recovery-write-status'))
      .every(entry => !sourceKeys.some(key => entry.url.includes(key))),
    `recovery status queries must carry only the recovery request key; after navigation: ${JSON.stringify(seen).slice(0, 1200)}`);
    assert.ok(recoverySpy.filter(entry => entry.url.includes('/api/recovery-write-status'))
      .every(entry => !sourceKeys.some(key => entry.url.includes(key))),
      'recovery status queries must carry only the recovery request key');

    mark('phase 3: both families are recovered from real IndexedDB after a reload');
    await evaluate('location.reload()');
    await waitFor("document.readyState==='complete' && document.body.dataset.serverStatus==='verified'"
      + " && Boolean(document.getElementById('restore-write-journal'))",
      'the data page to boot again after reload');
    await waitFor(`(() => { const panel = document.getElementById('restore-write-journal');
      return panel && panel.textContent.includes('${recovery.request_key}'); })()`,
      'the recovery panel to recover the pending row after reload');
    const afterReload = await evaluate(`(async () => {
      const entries = await window.SourceWriteJournal.browserStore(window.indexedDB).list();
      const panel = document.getElementById('restore-write-journal');
      return { operations: entries.map(entry => entry.operation).sort(),
        articles: panel.querySelectorAll('article').length,
        passwordStored: entries.some(entry => JSON.stringify(entry).includes('password')) };
    })()`);
    assert.deepEqual(afterReload.operations, ['recovery_prepare', 'source_correction', 'source_review'],
      'the real IndexedDB store must still hold both families after a reload');
    assert.equal(afterReload.articles, 1, 'the recovery row must be recovered into its own panel after reload');
    assert.equal(afterReload.passwordStored, false, 'a passphrase field must never be persisted in the shared store');

    mark('phase 3: integrity after the partition acceptance');
    const integrity = await evaluate("fetch('/api/integrity',{credentials:'same-origin'}).then(response => response.json())");
    assert.equal(integrity.check?.status, 'passed', `integrity check reported ${JSON.stringify(integrity).slice(0, 300)}`);

    mark('phase 4: clearing the store empties the recovery panel');
    await evaluate(`(async () => {
      const store = window.SourceWriteJournal.browserStore(window.indexedDB);
      for (const entry of await store.list()) await store.remove(entry.request_key);
    })()`);
    await waitFor("(() => { const panel = document.getElementById('restore-write-journal'); return panel && !panel.textContent.trim(); })()",
      'the recovery panel to clear once the store is empty');

    stage = 'passed';
  } catch (error) {
    try {
      fs.writeFileSync(path.join(root, 'journal-partition-last-error.txt'),
        `stage: ${stage}\n${error && error.stack ? error.stack : String(error)}\n`);
    } catch { /* best effort */ }
    throw error;
  } finally {
    try {
      fs.writeFileSync(path.join(root, 'journal-partition-last-stage.txt'), `${stage}\n${notes.join('\n')}\n`);
    } catch { /* breadcrumb only */ }
    if (socket && socket.readyState === 1) socket.close();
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
