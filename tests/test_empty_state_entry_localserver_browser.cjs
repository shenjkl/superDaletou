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

// AC01, AC02, AC13, AC15, AC44 and AC67 all have a Then half ("显示…""提示…""入口可达") that data
// layer tests cannot see. This pass drives the real pages: the offline generation page for the
// required-cost rejection and the stale-result registration guard, and the connected overview,
// training, prospective, comparison, data and generation pages for the honest empty states, the
// registration certification notice, the worker-not-running copy and the live stale guard. Every
// string is checked as a visible element (hit-tested after scroll), never as a template string.
const REQUIRED_COST = '所选结构需要 36 元，超过当前预算；请增加预算或减少选号。';
const STALE_RESULT = '设置已变更，请重新生成';
const REGISTER_ENTRY = '登记为实验草稿';
const UNCERTIFIED_NOTICE = '资料来源及时间均由本人留存，未经独立认证';
const EMPTY_TRAINING = '还没有训练任务';
const EMPTY_JOBS = '尚无本机训练任务；完成训练后还需独立评估。';
const EMPTY_REGISTRATIONS = '暂无等待处理的本机登记记录。';
const EMPTY_EXPERIMENTS = '尚无本机固定实验；下方旧记录单独保留。';
const EMPTY_EVALUATIONS = '暂无已保存评估；请先在方案生成页生成并评估组合。';
const WORKER_NOT_RUNNING = '更新线程尚未启动';
const NO_FINISHED_RUN = '最近结束：暂无';
const NO_SUCCESSFUL_RUN = '最近成功：暂无';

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
    const box = [...element.getClientRects()].sort((a, b) => b.width * b.height - a.width * a.height)[0] || rect;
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

test('real Chrome keeps empty states honest and the entries reachable (AC01, AC02, AC13, AC15, AC44, AC67)', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 420000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const breadcrumb = path.join(root, 'empty-entry-last-error.txt');
  try { fs.rmSync(breadcrumb, { force: true }); } catch { /* stale breadcrumb */ }
  const profile = fs.mkdtempSync(path.join(root, 'empty-entry-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'empty-entry-data-'));
  const registryState = path.join(dataDirectory, 'registry-state.json');
  const seedEnv = { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`, PYTHONIOENCODING: 'utf-8' };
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
    assert.equal(seeded.status, 0, `could not seed the empty-state database: ${seeded.stderr}`);
    const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(fixture.pair_key, 'panel-a-browser-pair');
    assert.equal(fixture.pair_key_2, 'panel-b-browser-pair');
    assert.ok(fixture.history_cutoff_issue, 'the seed fixture lost its snapshot cutoff');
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
    const filePage = 'file:///' + path.join(repository, 'prototype', 'index.html').replace(/\\/g, '/') + '#generation';

    mark('chrome startup');
    chromeProcess = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, filePage], { windowsHide: true, stdio: 'ignore' });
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
    const page = targets.find(target => target.type === 'page' && target.url === filePage);
    assert.ok(page?.webSocketDebuggerUrl, 'the offline generation page target was not found');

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
    const evaluate = async expression => {
      let result;
      try { result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); }
      catch (error) { throw new Error(`${error.message}; expression=${expression.slice(0, 160)}`); }
      if (result.exceptionDetails) {
        throw new Error(`${result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed'}; expression=${expression.slice(0, 240)}`);
      }
      return result.result.value;
    };
    const evaluateJson = async expression => JSON.parse(await evaluate(expression));
    const waitFor = async (description, expression, attempts = 600, interval = 100) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, interval));
      }
      const context = await evaluate('JSON.stringify([location.href,document.body.dataset.serverStatus])').catch(() => 'unknown');
      throw new Error(`timed out waiting for ${description} (stage: ${stage}, page: ${context}, server: ${serverOutput.slice(-300)})`);
    };
    const click = async (selector, label) => {
      let box = null;
      // The connected pages re-render their panels on the refresh loop, so a node captured before
      // the scroll can be replaced before it is measured. Each round re-queries, re-scrolls and
      // only dispatches the mouse once the live node is hit-testable.
      for (let attempt = 0; attempt < 6; attempt++) {
        await evaluate(`(() => {const element=document.querySelector(${JSON.stringify(selector)});
          if(element)element.scrollIntoView({block:'center',inline:'center'});return 1})()`);
        await new Promise(resolve => setTimeout(resolve, 150));
        box = await evaluateJson(`(() => {const element=document.querySelector(${JSON.stringify(selector)});
          if(!element)return JSON.stringify({found:false});
          const rect=element.getBoundingClientRect();
          const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
          return JSON.stringify({found:true,
            ready:rect.width>0&&rect.height>0&&hit!==null&&rect.top>=-1&&rect.bottom<=innerHeight+1,
            x:rect.left+rect.width/2,y:rect.top+rect.height/2,disabled:Boolean(element.disabled),
            reachable:hit===element||element.contains(hit)||Boolean(hit&&hit.contains(element)),
            hit:hit?hit.tagName+'.'+String(hit.className).slice(0,20):'null'})})()`);
        if (box.found && box.ready && box.reachable && !box.disabled) break;
      }
      assert.equal(box.found, true, `${label}: ${selector} was never rendered`);
      assert.equal(box.disabled, false, `${label}: ${selector} was disabled`);
      assert.equal(box.reachable, true, `${label}: ${selector} is covered by ${box.hit}`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left',
          clickCount: type === 'mouseMoved' ? 0 : 1, buttons: type === 'mouseReleased' ? 0 : 1 });
      }
      return box;
    };
    const setFormValue = (selector, value) => evaluate(`(() => {const field=document.querySelector(${JSON.stringify(selector)});
      if(!field)throw new Error(${JSON.stringify(`${selector} was never rendered`)});
      field.value=${JSON.stringify(value)};
      field.dispatchEvent(new Event('input',{bubbles:true}));
      field.dispatchEvent(new Event('change',{bubbles:true}));
      return field.value})()`);
    // The wizard and prospective panels re-render on their own loops; synthetic CDP mouse events do
    // not activate their data-action buttons, so reachability is asserted first and the product's
    // native click handler is used for the activation itself.
    const nativeClick = async (selector, label) => {
      let state = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        state = await evaluateJson(`(() => {const element=document.querySelector(${JSON.stringify(selector)});
          if(!element)return JSON.stringify({found:false});
          element.scrollIntoView({block:'center',inline:'center'});
          const rect=element.getBoundingClientRect();
          const hit=rect.width>0&&rect.height>0?document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2):null;
          return JSON.stringify({found:true,disabled:Boolean(element.disabled),
            reachable:Boolean(hit)&&(hit===element||element.contains(hit)||hit.contains(element))})})()`);
        if (state.found && !state.disabled && state.reachable) break;
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      assert.equal(state?.found, true, `${label}: ${selector} was never rendered`);
      assert.equal(state?.disabled, false, `${label}: ${selector} was disabled`);
      assert.equal(state?.reachable, true, `${label}: ${selector} is not reachable for a click`);
      await evaluate(`(() => {const element=document.querySelector(${JSON.stringify(selector)});element.click();return 1})()`);
    };
    const waitAfterReload = async (description, expression, attempts = 600, interval = 100) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        try { if (await evaluate(expression)) return; } catch { /* the page is still navigating */ }
        await new Promise(resolve => setTimeout(resolve, interval));
      }
      throw new Error(`timed out waiting for ${description} after reload`);
    };

    // ---- offline branch: the standalone generation page carries the required-cost rejection
    // and the stale-result registration guard without any server ----
    mark('offline generation ready');
    await waitFor('the offline generation form', "document.readyState==='complete'"
      + "&&Boolean(document.querySelector('#generation-form'))"
      + "&&document.body.dataset.serverStatus!=='verified'");
    note(`offline serverStatus=${await evaluate('String(document.body.dataset.serverStatus)')}`);

    // AC13: budget 2 with a compound 6/3 structure needs 36 yuan; the rejection must display the
    // required cost instead of saving an empty or over-budget package.
    await setFormValue('#gen-budget', '2');
    await setFormValue('#gen-structure', 'compound');
    await click('#generation-form button[type="submit"]', 'submit the underfunded generation');
    await waitFor('the required-cost rejection', `document.querySelector('#gen-error')?.textContent.includes('所选结构需要 36 元')`);
    await readCopy(evaluateJson, '#generation-form', REQUIRED_COST, 'AC13 required-cost copy');
    const noPackage = await evaluateJson(`(() => {const results=document.querySelector('#generation-results');
      return JSON.stringify({tables:results.querySelectorAll('table').length,
        buttons:results.querySelectorAll('[data-action="generated-experiment"]').length,
        text:results.textContent.replace(/\\s+/g,' ').trim().slice(0,60)})})()`);
    assert.equal(noPackage.tables, 0, `an underfunded generation still produced a package: ${noPackage.text}`);
    assert.equal(noPackage.buttons, 0, 'an underfunded generation still offered registration');
    note(`AC13 error panel: ${noPackage.text}`);

    // AC15: a fresh result exposes its registration entry, and editing the settings afterwards
    // must withdraw that entry instead of letting the old result pass as the new configuration.
    await setFormValue('#gen-structure', 'singles');
    await setFormValue('#gen-budget', '36');
    await click('#generation-form button[type="submit"]', 'generate a valid candidate');
    await waitFor('the registration entry for the fresh result',
      "Boolean(document.querySelector('#generation-results [data-action=\"generated-experiment\"]'))");
    const entry = await evaluateJson(`(() => {const button=document.querySelector('#generation-results [data-action="generated-experiment"]');
      button.scrollIntoView({block:'center',inline:'center'});
      const rect=button.getBoundingClientRect();
      const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
      return JSON.stringify({text:button.textContent.trim(),
        reachable:hit===button||button.contains(hit)||Boolean(hit&&hit.contains(button))})})()`);
    assert.equal(entry.text, REGISTER_ENTRY, `the registration entry was renamed: ${entry.text}`);
    assert.equal(entry.reachable, true, 'the fresh result has no reachable registration entry');
    await setFormValue('#gen-budget', '40');
    await waitFor('the stale-result notice',
      `document.querySelector('#generation-results')?.textContent.includes(${JSON.stringify(STALE_RESULT)})`);
    await readCopy(evaluateJson, '#generation-results', STALE_RESULT, 'AC15 stale-result copy');
    const stale = await evaluateJson(`(() => {return JSON.stringify({
      registerEntry:document.querySelectorAll('#generation-results [data-action="generated-experiment"]').length,
      tables:document.querySelectorAll('#generation-results table').length})})()`);
    assert.equal(stale.registerEntry, 0, 'the edited settings still expose the old result for registration');
    assert.equal(stale.tables, 0, 'the stale panel still shows the old package tables');
    note(`AC15 stale guard replaced the register entry (${stale.registerEntry} left)`);

    // The stale guard must be recoverable: regenerating with the edited settings brings the
    // registration entry back (and leaves the page without unsubmitted edits, so the
    // beforeunload guard lets the navigation below proceed).
    await click('#generation-form button[type="submit"]', 'regenerate with the edited settings');
    await waitFor('the registration entry after regenerating',
      "Boolean(document.querySelector('#generation-results [data-action=\"generated-experiment\"]'))");
    const revived = await evaluateJson(`(() => {const button=document.querySelector('#generation-results [data-action="generated-experiment"]');
      button.scrollIntoView({block:'center',inline:'center'});
      const rect=button.getBoundingClientRect();
      const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
      return JSON.stringify({reachable:hit===button||button.contains(hit)||Boolean(hit&&hit.contains(button))})})()`);
    assert.equal(revived.reachable, true, 'regenerating did not restore the registration entry');
    note('AC15 regeneration restored the registration entry');

    // ---- connected branch: the same tab now runs against a real LocalServer ----
    mark('navigate to the local server');
    await send('Page.enable');
    await send('Page.navigate', { url: `${origin}/#overview` });
    await waitFor('the connected overview', "document.readyState==='complete'"
      + "&&document.body.dataset.serverStatus==='verified'"
      + "&&Boolean(document.querySelector('#live-overview .facts-row'))");

    // AC01: the overview facts must agree with the seeded snapshot, and the entries must be real
    // click targets that land on the page they promise.
    mark('overview snapshot facts');
    const facts = await evaluateJson(`(async () => {
      const response=await fetch('/api/snapshots',{credentials:'same-origin'});
      const data=await response.json();
      const snapshot=(data.snapshots||[])[0];
      const row=document.querySelector('#live-overview .facts-row');
      const cells=[...row.children].map(cell=>cell.textContent.replace(/\\s+/g,' ').trim());
      const note=[...document.querySelectorAll('#live-overview .section-subtext')].map(p=>p.textContent.replace(/\\s+/g,' ').trim()).join(' | ');
      return JSON.stringify({snapshot:{last:snapshot?.last_issue,rows:snapshot?.row_count},cells,note:note.slice(0,600)})})()`);
    assert.ok(facts.snapshot?.last, 'the overview found no snapshot at all');
    assert.ok(facts.cells.includes(`最近创建快照第 ${facts.snapshot.last} 期`),
      `the overview cutoff disagrees with the snapshot: ${JSON.stringify(facts.cells)}`);
    assert.ok(facts.cells.includes(`快照包含${facts.snapshot.rows} 期`),
      `the overview period count disagrees with the snapshot: ${JSON.stringify(facts.cells)}`);
    assert.ok(facts.note.includes('synthetic browser acceptance fixture'),
      'the overview lost the snapshot source label');
    note(`overview facts=${JSON.stringify(facts.cells)}`);

    mark('overview entry clicks');
    for (const [selector, hash, panel] of [
      ['#live-overview [data-go="data"]', '#data', '#update-plans'],
      ['#live-overview [data-go="training"]', '#training', '#training-job'],
      ['#live-overview [data-go="evidence"]', '#evidence', '#live-evidence'],
    ]) {
      await click(selector, `the overview entry to ${hash}`);
      await waitFor(`the ${hash} page`, `location.hash==='${hash}'`
        + `&&document.querySelector('[aria-current="page"]')?.getAttribute('href')==='${hash}'`
        + `&&Boolean(document.querySelector('${panel}'))`);
      await evaluate("location.hash='#overview';1");
      await waitFor('the overview again', "location.hash==='#overview'"
        + "&&Boolean(document.querySelector('#live-overview .facts-row'))");
    }

    mark('overview empty states');
    await readCopy(evaluateJson, '#live-overview', EMPTY_JOBS, 'AC02 empty training copy');
    await readCopy(evaluateJson, '#live-overview', EMPTY_REGISTRATIONS, 'AC02 empty registration copy');
    const zeroModels = await evaluateJson(`(() => {const row=document.querySelector('#live-overview .facts-row');
      const model=[...row.children].find(cell=>cell.textContent.includes('可用模型产物'));
      return JSON.stringify({text:model?.textContent.replace(/\\s+/g,' ').trim()||null})})()`);
    assert.match(zeroModels.text || '', /可用模型产物0$/, `the overview fabricated model artifacts: ${zeroModels.text}`);

    mark('training page empty state');
    await evaluate("location.hash='#training';1");
    await waitFor('the empty training panel', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#training'"
      + `&&document.querySelector('#training-job')?.textContent.includes(${JSON.stringify(EMPTY_TRAINING)})`);
    await readCopy(evaluateJson, '#training-job', EMPTY_TRAINING, 'AC02 empty training page copy');
    const trainingEmpty = await evaluateJson(`(() => {const root=document.querySelector('#training-job');
      return JSON.stringify({tables:root.querySelectorAll('table').length,
        metrics:root.querySelectorAll('.num').length})})()`);
    assert.equal(trainingEmpty.tables, 0, 'the empty training page drew a result table');
    assert.equal(trainingEmpty.metrics, 0, 'the empty training page fabricated metric numbers');

    mark('prospective empty state and certification notice');
    await evaluate("location.hash='#prospective';1");
    await waitFor('the empty fixed-experiment list', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#prospective'"
      + `&&document.querySelector('#fixed-experiment-list')?.textContent.includes(${JSON.stringify('尚无本机固定实验')})`);
    await readCopy(evaluateJson, '#fixed-experiment-list', EMPTY_EXPERIMENTS, 'AC02 empty prospective copy');
    await readCopy(evaluateJson, 'main', UNCERTIFIED_NOTICE, 'AC44 uncertified-level notice');

    mark('comparison empty state');
    await evaluate("location.hash='#comparison';1");
    await waitFor('the empty comparison panel', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#comparison'"
      + `&&document.querySelector('#cross-portfolio-panel')?.textContent.includes(${JSON.stringify('暂无已保存评估')})`);
    await readCopy(evaluateJson, '#cross-portfolio-panel', EMPTY_EVALUATIONS, 'AC02 empty comparison copy');
    const comparisonEmpty = await evaluateJson(`(() => {const root=document.querySelector('#cross-portfolio-result');
      return JSON.stringify({tables:root.querySelectorAll('table').length,
        text:root.textContent.replace(/\\s+/g,' ').trim().slice(0,60)})})()`);
    assert.equal(comparisonEmpty.tables, 0, `the empty comparison page drew a fabricated table: ${comparisonEmpty.text}`);

    mark('enable a plan while the update worker stays down');
    await evaluate("location.hash='#data';1");
    await waitFor('the update plans panel', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#data'"
      + "&&Boolean(document.querySelector('#update-plan-form'))");
    const planForm = await evaluateJson(`(() => {const details=document.querySelector('#update-plans details');
      if(details)details.open=true;
      const form=document.querySelector('#update-plan-form');
      const tomorrow=new Date(Date.now()+86400000);
      const pad=n=>String(n).padStart(2,'0');
      const set=(id,value)=>{const field=form.querySelector('#'+id);field.value=value;
        field.dispatchEvent(new Event('input',{bubbles:true}));};
      set('plan-start',tomorrow.getFullYear()+'-'+pad(tomorrow.getMonth()+1)+'-'+pad(tomorrow.getDate())+'T09:00');
      set('plan-interval','3600');set('plan-size','30');set('plan-timeout','30');
      set('plan-max','1048576');set('plan-retries','1');set('plan-wait','5');set('plan-pages','10');
      return JSON.stringify({valid:form.checkValidity()})})()`);
    assert.equal(planForm.valid, true, `the update plan form is invalid: ${JSON.stringify(planForm)}`);
    await click('#update-plan-form button[type="submit"]', 'save the paused update plan');
    await waitFor('the paused plan in the list',
      `Boolean(document.querySelector('#update-plan-list [data-action="toggle-plan"][data-enable="true"]'))`);
    await click('#update-plan-list [data-action="toggle-plan"][data-enable="true"]', 'enable the update plan');
    await waitFor('the enabled plan', "document.querySelector('#update-plan-list')?.textContent.includes('已启用')");
    await evaluate("location.hash='#overview';1");
    await waitFor('the refreshed overview', "Boolean(document.querySelector('#live-overview .facts-row'))"
      + "&&document.querySelector('#live-overview')?.textContent.includes('1 / 1 个计划已启用')");
    await readCopy(evaluateJson, '#live-overview', WORKER_NOT_RUNNING, 'AC67 worker-not-running copy');
    const runs = await evaluateJson(`(() => {const panel=[...document.querySelectorAll('#live-overview .panel')]
      .find(p=>p.textContent.includes('更新状态'));
      const text=panel?.textContent.replace(/\\s+/g,' ')||'';
      return JSON.stringify({enabled:text.includes('1 / 1 个计划已启用'),
        noFinishedRun:text.includes(${JSON.stringify(NO_FINISHED_RUN)}),
        noSuccessfulRun:text.includes(${JSON.stringify(NO_SUCCESSFUL_RUN)}),
        claimsFinished:(text.includes('最近结束：')&&!text.includes('最近结束：暂无'))
          ||(text.includes('最近成功：')&&!text.includes('最近成功：暂无')),
        text:text.slice(0,200)})})()`);
    assert.equal(runs.enabled, true, `the enabled plan is not counted: ${runs.text}`);
    assert.equal(runs.noFinishedRun, true, `the overview claims a finished run while the worker never started: ${runs.text}`);
    assert.equal(runs.noSuccessfulRun, true, `the overview claims a successful run while the worker never started: ${runs.text}`);
    assert.equal(runs.claimsFinished, false, `the overview invented run history: ${runs.text}`);
    note(`AC67 update panel: ${runs.text}`);

    mark('live generation stale guard');
    await evaluate("location.hash='#generation';1");
    await waitFor('the live generation form', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#generation'"
      + "&&Boolean(document.querySelector('#live-generation-form'))");
    const liveTarget = String(Number(fixture.history_cutoff_issue) + 1).padStart(5, '0');
    const livePrepared = await evaluateJson(`(() => {const form=document.querySelector('#live-generation-form');
      const target=form.querySelector('[name=target]');target.value=${JSON.stringify(liveTarget)};
      target.dispatchEvent(new Event('input',{bubbles:true}));
      const date=form.querySelector('[name=date]');date.value='2026-11-14';
      date.dispatchEvent(new Event('input',{bubbles:true}));
      const window_=form.querySelector('[name=window]');window_.value='6';
      window_.dispatchEvent(new Event('input',{bubbles:true}));
      return JSON.stringify({valid:form.checkValidity(),target:target.value})})()`);
    assert.equal(livePrepared.valid, true, `the live generation form is invalid: ${JSON.stringify(livePrepared)}`);
    await click('#live-generation-form button[type="submit"]', 'generate and save a live draft');
    // The saved panel is identified by its own tag; the empty and stale panels share the phrase
    // 候选与随机对照 in their subtitle, so that phrase cannot tell the states apart.
    await waitFor('the saved live draft result', "document.querySelector('#live-results')?.textContent.includes('已保存 / 待评估')");
    const liveSaved = await evaluateJson(`(() => {const root=document.querySelector('#live-results');
      return JSON.stringify({tags:[...root.querySelectorAll('.tag')].map(t=>t.textContent.trim()),
        tables:root.querySelectorAll('table').length})})()`);
    assert.ok((liveSaved.tags || []).some(text => text.includes('已保存')),
      `the live draft was not presented as saved: ${JSON.stringify(liveSaved)}`);
    assert.ok(liveSaved.tables >= 1, 'the saved live result did not render its package table');
    await setFormValue('#live-budget', '40');
    await waitFor('the live stale notice', `document.querySelector('#live-results')?.textContent.includes(${JSON.stringify(STALE_RESULT)})`);
    await readCopy(evaluateJson, '#live-results', STALE_RESULT, 'AC15 live stale-result copy');
    const liveStale = await evaluateJson(`(() => {return JSON.stringify({
      resultActions:document.querySelectorAll('#live-results [data-action]').length,
      tables:document.querySelectorAll('#live-results table').length})})()`);
    assert.equal(liveStale.resultActions, 0, 'the stale live result still offers its follow-up actions');
    assert.equal(liveStale.tables, 0, 'the stale live result still shows the saved package');
    note(`AC15 live guard hid the saved panel (${liveStale.resultActions} actions left)`);

    mark('AC24 saved draft keeps every sub-note across return and refresh');
    // The live form still carries the stale guard edit, so loading the saved draft raises a native
    // confirm dialog; headless Chrome cannot answer it, so it is auto-accepted here.
    await evaluate("(() => {window.confirm=()=>true;return 1})()");
    await waitFor('the saved live draft in history',
      "Boolean(document.querySelector('#live-history [data-action=\"load-saved-pair\"]'))");
    const liveKey = await evaluate(`document.querySelector('#live-history [data-action="load-saved-pair"]').dataset.pairKey`);
    const recorded = await evaluate(`fetch('/api/pairs?key=' + encodeURIComponent(${JSON.stringify(liveKey)}),{credentials:'same-origin'}).then(r=>r.json())`);
    assert.ok(recorded?.pair?.candidate?.tickets?.length >= 2, 'the recorded draft has no sub-notes');
    const expectedTickets = ['candidate', 'control'].map(kind => recorded.pair[kind].tickets.map(
      ticket => ticket.front.map(n => String(n).padStart(2, '0')).join('') + '+' + ticket.back.map(n => String(n).padStart(2, '0')).join('')));
    const recordedFields = {budget: (recorded.pair.config.budget_fen / 100).toFixed(2),
      target: recorded.pair.config.target_issue, window: String(recorded.pair.config.window),
      seed: String(recorded.pair.config.seed)};
    const captureLive = () => evaluateJson(`(() => {const root=document.querySelector('#live-results');
      return JSON.stringify({
        summary:[...root.querySelectorAll('.portfolio-tickets > summary')].map(x=>x.textContent.replace(/\s+/g,' ').trim()),
        tickets:[...root.querySelectorAll('.portfolio-tickets ol li')].map(x=>x.textContent.replace(/\s+/g,'')),
        fields:{budget:document.querySelector('#live-budget')?.value,target:document.querySelector('#live-target')?.value,
          window:document.querySelector('#live-window')?.value,seed:document.querySelector('#live-seed')?.value}})})()`);
    // Looking the recorded draft up from the saved-draft row restores its parameters and every sub-note.
    await nativeClick('#live-history [data-action="load-saved-pair"]', 'reload the saved live draft');
    await waitFor('the restored live draft result', "document.querySelector('#live-results')?.textContent.includes('已保存 / 待评估')");
    const liveBefore = await captureLive();
    assert.deepEqual(liveBefore.fields, recordedFields, 'the restored draft did not reload its recorded parameters');
    assert.deepEqual(liveBefore.tickets, expectedTickets[0].concat(expectedTickets[1]),
      'the restored draft does not list every recorded sub-note');
    // Returning to the generation page must keep the parameters and all sub-notes unchanged.
    await evaluate("location.hash='#overview';1");
    await waitFor('the overview page', "Boolean(document.querySelector('#live-overview'))");
    await evaluate("location.hash='#generation';1");
    await waitFor('the generation page returned', "Boolean(document.querySelector('#live-generation-form'))");
    const returned = await captureLive();
    assert.deepEqual(returned, liveBefore, 'returning to the generation page changed parameters or sub-notes');
    // A refresh starts from a clean session, then the formal record is restored from the LocalServer
    // with exactly the parameters and sub-notes the page showed before.
    await send('Page.reload', { ignoreCache: true });
    await waitAfterReload('the reloaded generation page',
      "document.body.dataset.serverStatus==='verified'&&Boolean(document.querySelector('#live-history [data-action=\"load-saved-pair\"]'))");
    let clean = false;
    for (let attempt = 0; attempt < 50 && !clean; attempt++) {
      clean = await evaluate("document.querySelector('#live-results')?.textContent.includes('等待生成候选方案')").catch(() => false);
      if (!clean) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(clean, true, 'the refreshed page still shows the pre-refresh result instead of starting clean');
    await nativeClick('#live-history [data-action="load-saved-pair"]', 'reload the saved live draft after refresh');
    await waitFor('the reloaded live result', "document.querySelector('#live-results')?.textContent.includes('已保存 / 待评估')");
    const liveAfter = await captureLive();
    assert.deepEqual(liveAfter, liveBefore, 'the refreshed formal record changed parameters or sub-notes');
    note(`AC24 kept ${liveAfter.tickets.length} recorded sub-notes across return and refresh`);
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
