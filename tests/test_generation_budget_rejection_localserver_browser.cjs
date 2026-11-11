const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

// AC13, live branch: the server-side generation rejection must reach the user's
// screen with the required cost stated, not a bare reason string. The offline
// page already holds its copy (`candidate-engine.js`); this pass drives the
// connected generation form over the real /api/pairs route: a compound 6/3
// structure at a 2-yuan budget must produce the real 400 whose message names
// the 36-yuan requirement — rendered verbatim in #live-error — while the page
// keeps the form values, stays connected (a 400 is not a disconnect), keeps
// the results panel empty (no empty/over-budget package, no registration
// entry) and records the rejection in the pending-write journal instead of
// claiming the draft was saved.
const repository = path.resolve(__dirname, '..');
const browser = [
  process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean).find(candidate => fs.existsSync(candidate));
const python = process.env.DLT_PYTHON || path.join(repository, '.venv', 'Scripts', 'python.exe');
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;
const REQUIRED_COST_LIVE = '所选结构需要 36 元，超过当前预算 2 元；请增加预算或减少选号。';
const REGISTER_ENTRY = '登记为实验草稿';

const VISUAL_COPY = (rootSelector, needle) => `(async () => {
  const describe = element => [element.tagName.toLowerCase(), String(element.className).slice(0, 30),
    (element.id || '') , (element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 20)].join(':');
  const search = () => {
    const root = document.querySelector(${JSON.stringify(rootSelector)});
    if (!root) return null;
    const matches = [...root.querySelectorAll('*')].filter(element => element.textContent.includes(${JSON.stringify(needle)}));
    const holder = matches.filter(element => !matches.some(child => child !== element && element.contains(child)))[0];
    return holder || (root.textContent.includes(${JSON.stringify(needle)}) ? root : null);
  };
  const rootPresent = () => Boolean(document.querySelector(${JSON.stringify(rootSelector)}));
  let stale = false;
  for (let round = 0; round < 4; round++) {
    const element = search();
    if (!element) return JSON.stringify({ root: rootPresent(), found: false, stale,
      rootText: rootPresent() ? document.querySelector(${JSON.stringify(rootSelector)}).textContent.replace(/\\s+/g, ' ').trim().slice(0, 200) : '' });
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    let rect = element.getBoundingClientRect();
    for (let attempt = 0; attempt < 8 && rect.width === 0; attempt++) {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      rect = element.getBoundingClientRect();
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!element.isConnected) { stale = true; continue; }
    const box = [...element.getClientRects()].sort((a, b) => b.width * b.height - a.width * b.height)[0] || rect;
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const style = getComputedStyle(element);
    return JSON.stringify({ root: true, found: true, stale, tag: element.tagName.toLowerCase(), cls: String(element.className).slice(0, 40),
      computed: { visibility: style.visibility, opacity: style.opacity, display: style.display },
      visible: element.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true }),
      laidOut: rect.width > 0 && rect.height > 0,
      inViewport: box.top >= -1 && box.bottom <= window.innerHeight + 1 && box.left >= -1 && box.right <= window.innerWidth + 1,
      reachable: hit === element || element.contains(hit) || Boolean(hit && hit.contains(element)),
      atPoint: hit ? describe(hit) : 'null',
      text: element.textContent.replace(/\\s+/g, ' ').trim().slice(0, 160) });
  }
  return JSON.stringify({ root: true, found: true, stale: true, visible: false, laidOut: false, inViewport: false, reachable: false });
})()`;

const readCopy = async (evaluateJson, rootSelector, needle, label) => {
  const report = await evaluateJson(VISUAL_COPY(rootSelector, needle));
  assert.ok(report.found, `${label}: ${rootSelector} never rendered ${needle}`);
  assert.equal(report.visible, true, `${label}: ${needle} is in the DOM but not visible (${JSON.stringify(report)})`);
  assert.equal(report.laidOut, true, `${label}: ${needle} has no layout box (${JSON.stringify(report)})`);
  assert.equal(report.inViewport, true, `${label}: ${needle} stayed outside the viewport after scrolling (${JSON.stringify(report)})`);
  assert.equal(report.reachable, true, `${label}: ${needle} is painted over by another element (${JSON.stringify(report)})`);
  return report;
};

test('real Chrome states the required cost on the live generation rejection (AC13)', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 240000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const breadcrumb = path.join(root, 'budget-live-last-error.txt');
  try { fs.rmSync(breadcrumb, { force: true }); } catch { /* stale breadcrumb */ }
  const profile = fs.mkdtempSync(path.join(root, 'budget-live-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'budget-live-data-'));
  const registryState = path.join(dataDirectory, 'registry-state.json');
  const seedEnv = { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf8' };
  let serverProcess;
  let chromeProcess;
  let socket;
  let serverOutput = '';
  let stage = 'seed';
  const mark = value => { stage = value; };
  const notes = [];
  const note = value => { notes.push(value); };

  try {
    const seeded = spawnSync(python, [path.join(__dirname, 'seed_panel_copy_browser.py'), dataDirectory], {
      cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
    });
    if (seeded.status !== 0) fs.writeFileSync(breadcrumb, `seed database\n${seeded.stdout}\n${seeded.stderr}`);
    assert.equal(seeded.status, 0, `could not seed the budget-live database: ${seeded.stderr}`);
    const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    assert.ok(fixture.snapshot_id, 'the seed fixture lost its snapshot id');
    assert.ok(fixture.history_first_issue && fixture.history_cutoff_issue, 'the seed fixture lost its snapshot bounds');
    note(`fixture target ${fixture.target_issue} / ${fixture.history_first_issue}—${fixture.history_cutoff_issue}`);
    mark('server startup');
    fs.writeFileSync(registryState, JSON.stringify({ exists: false, entry: null, writes: 0, blind: false, blind_observe: false }));
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port: available } = probe.address();
        probe.close(error => (error ? reject(error) : resolve(available)));
      });
    });
    serverProcess = spawn(python, [path.join(__dirname, 'browser_local_server.py'), dataDirectory, String(port)], {
      cwd: repository, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...seedEnv, DLT_BROWSER_TEST_REGISTRY_STATE: registryState },
    });
    serverProcess.stderr.setEncoding('utf8');
    serverProcess.stderr.on('data', chunk => { serverOutput += chunk; });
    await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error(`LocalServer startup timed out: ${serverOutput}`)), 30000);
      serverProcess.once('error', error => { clearTimeout(timer); reject(error); });
      serverProcess.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(); }
      });
    });
    const origin = `http://127.0.0.1:${port}`;

    mark('chrome startup');
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, `${origin}/#generation`], { windowsHide: true, stdio: 'ignore' });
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
    const page = targets.find(target => target.type === 'page' && target.url === `${origin}/#generation`);
    assert.ok(page?.webSocketDebuggerUrl, 'the connected generation page target was not found');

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
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
    const evaluate = async expression => {
      let result;
      try { result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); }
      catch (error) { throw new Error(`${error.message}; expression=${expression.slice(0, 160)}`); }
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
      }
      return result.result.value;
    };
    const evaluateJson = async expression => JSON.parse(await evaluate(expression));
    const waitFor = async (description, expression, attempts = 600, interval = 100) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await evaluate(expression)) return;
        await sleep(interval);
      }
      const context = await evaluate('JSON.stringify([location.href,document.body.dataset.serverStatus])').catch(() => 'unknown');
      throw new Error(`timed out waiting for ${description} (stage: ${stage}, page: ${context}, server: ${serverOutput.slice(-300)})`);
    };
    await send('Runtime.enable');

    mark('connected generation form ready');
    await waitFor('the connected generation form and snapshot options',
      "document.readyState==='complete'&&Boolean(document.body)"
      + "&&document.body.dataset.serverStatus==='verified'&&Boolean(document.querySelector('#live-generation-form'))"
      + `&&[...document.querySelectorAll('#live-snapshot option')].some(option=>option.value===${JSON.stringify(fixture.snapshot_id)})`);
    await waitFor('the form to show both seeded drafts in the history panel',
      "Boolean(document.querySelector('#live-history'))"
      + "&&[...document.querySelectorAll('#live-history [data-action=\"load-saved-pair\"]')].length>=2");

    mark('fill the budget-breaking compound structure');
    await evaluate(`(() => {
      const structure=document.querySelector('#live-structure');
      structure.value='compound';
      structure.dispatchEvent(new Event('change',{bubbles:true}));
      return true;})()`);
    await waitFor('the compound front/back inputs after the structure switch',
      "document.querySelectorAll('#live-generation-form [name=\"front\"],#live-generation-form [name=\"back\"]').length===2");
    const filled = await evaluateJson(`(() => {
      const form=document.querySelector('#live-generation-form');
      form.querySelector('[name="budget"]').value='2';
      form.querySelector('[name="target"]').value=${JSON.stringify(fixture.target_issue)};
      form.querySelector('[name="date"]').value='2026-11-07';
      form.querySelector('[name="first"]').value=${JSON.stringify(fixture.history_first_issue)};
      form.querySelector('[name="cutoff"]').value=${JSON.stringify(fixture.history_cutoff_issue)};
      form.querySelector('[name="front"]').value='6';
      form.querySelector('[name="back"]').value='3';
      form.querySelector('[name="window"]').value='60';
      form.querySelector('[name="base"]').value='2';
      form.querySelector('[name="additionalPrice"]').value='3';
      return JSON.stringify({structure:form.querySelector('[name="structure"]').value,
        budget:form.querySelector('[name="budget"]').value,
        method:form.querySelector('[name="method"]').value,
        target:form.querySelector('[name="target"]').value,
        valid:form.checkValidity()})})()`);
    assert.equal(filled.structure, 'compound', 'the structure select did not switch to compound');
    assert.equal(filled.budget, '2', 'the budget field did not hold the two-yuan limit');
    assert.equal(filled.method, 'random', 'the method select should default to a non-model method');
    assert.equal(filled.valid, true, `the live generation form is invalid: ${JSON.stringify(filled)}`);
    const pairsBefore = await evaluate("fetch('/api/pairs',{credentials:'same-origin'}).then(response=>response.json())");
    assert.equal(pairsBefore.pairs.length, 2, `the seeded database should hold exactly two drafts: ${pairsBefore.pairs.length}`);

    mark('submit the over-budget generation');
    await evaluate("document.querySelector('#live-generation-form').requestSubmit()");
    await waitFor('the required-cost rejection to render in #live-error',
      `Boolean(document.querySelector('#live-error'))`
      + `&&document.querySelector('#live-error').textContent.includes('所选结构需要 36 元')`);
    const rejected = await evaluate(`(() => ({error:document.querySelector('#live-error')?.textContent||'',
      status:document.body.dataset.serverStatus,
      liveResults:document.querySelector('#live-results')?.textContent.replace(/\\s+/g,' ').trim()||'',
      tables:document.querySelectorAll('#live-results table').length,
      tickets:document.querySelectorAll('#live-results .portfolio-tickets').length,
      registerEntry:[...document.querySelectorAll('#live-results [data-action],#live-results button')].map(b=>b.textContent.trim()).filter(Boolean),
      budget:document.querySelector('#live-generation-form [name="budget"]')?.value||'',
      structure:document.querySelector('#live-generation-form [name="structure"]')?.value||'',
      front:document.querySelector('#live-generation-form [name="front"]')?.value||'',
      back:document.querySelector('#live-generation-form [name="back"]')?.value||''}))()`);
    assert.equal(rejected.error, REQUIRED_COST_LIVE,
      `#live-error must render the server rejection verbatim with the amount: ${JSON.stringify(rejected.error)}`);
    await readCopy(evaluateJson, 'form#live-generation-form', '所选结构需要 36 元，超过当前预算 2 元',
      'AC13 live required-cost copy');
    assert.equal(rejected.status, 'verified', 'a real 400 rejection is not a connection failure');
    assert.equal(rejected.tables, 0, 'a rejected generation must not render a ticket table');
    assert.equal(rejected.tickets, 0, 'a rejected generation must not render ticket groups');
    assert.deepEqual(rejected.registerEntry, [], 'a rejected generation must not expose the registration entry');
    // The structure switch marks the panel's previous state stale, so the honest
    // panel copy here is the stale guard, never a result table.
    assert.ok(rejected.liveResults.includes('设置已变更，请重新生成')
      || rejected.liveResults.includes('等待生成候选方案'),
      `the results panel must stay in a non-result state: ${rejected.liveResults.slice(0, 120)}`);
    assert.equal(rejected.budget, '2', 'the failed submit must keep the form budget');
    assert.equal(rejected.structure, 'compound', 'the failed submit must keep the compound structure');
    assert.equal(rejected.front, '6', 'the failed submit must keep the front pool');
    assert.equal(rejected.back, '3', 'the failed submit must keep the back pool');

    mark('journal records the rejection, no draft is stored');
    await waitFor('the pending-write journal to hold the rejected pair creation',
      `document.querySelector('#pair-evaluation-journal')?.textContent.includes('已明确拒绝')`);
    const journal = await evaluate(`(() => ({text:document.querySelector('#pair-evaluation-journal')?.textContent.replace(/\\s+/g,' ').trim()||''}))()`);
    assert.ok(journal.text.includes('组合草稿生成'), 'the journal must label the entry as a draft generation');
    assert.ok(journal.text.includes('已明确拒绝'), 'the journal must show the definite rejection phase');
    assert.ok(journal.text.includes('所选结构需要 36 元'),
      `the journal entry must carry the required-cost message: ${journal.text.slice(0, 300)}`);
    await readCopy(evaluateJson, '#pair-evaluation-journal', '所选结构需要 36 元，超过当前预算 2 元',
      'AC13 journal rejection copy');
    const pairsAfter = await evaluate("fetch('/api/pairs',{credentials:'same-origin'}).then(response=>response.json())");
    assert.equal(pairsAfter.pairs.length, 2,
      `the rejected generation must not store a draft: ${pairsAfter.pairs.length}`);
    const savedLabels = await evaluate(`(() => ({history:[...document.querySelectorAll('#live-history [data-action="load-saved-pair"]')].map(btn=>btn.getAttribute('data-pair-key'))}))()`);
    assert.deepEqual(savedLabels.history.slice().sort(),
      pairsAfter.pairs.map(pair => pair.request_key).sort(),
      'the saved-draft history must list exactly the two seeded drafts');

    note(`live rejection rendered: ${rejected.error}`);
  } catch (error) {
    const context = `stage=${stage}\nnotes=${JSON.stringify(notes)}\nserver=${serverOutput.slice(-4000)}\n${error.stack}`;
    try { fs.writeFileSync(breadcrumb, context); } catch { /* reporting only */ }
    throw new Error(`${error.message} (stage: ${stage}; notes: ${JSON.stringify(notes).slice(0, 600)})`);
  } finally {
    try { socket?.close(); } catch { /* closing */ }
    for (const proc of [chromeProcess, serverProcess]) {
      if (proc && proc.exitCode === null) {
        proc.kill();
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 5000);
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    for (const target of [profile, dataDirectory]) {
      const absolute = path.resolve(target);
      assert.ok(absolute.startsWith(root + path.sep), 'refuse to remove test data outside the browser test root');
      try { fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows lock */ }
    }
  }
});
