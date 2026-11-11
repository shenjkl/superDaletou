const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

// AC58 (interface half) plus the AC44 boundary on the fixed-experiment detail:
// a series whose only observed issue is frozen but has no paper result is
// closed with a recorded reason. The prospective page must then (a) show the
// closed series with the closure reason, (b) offer no further registration
// entry for it, (c) keep the original protocol visible (per-issue seeds), and
// (d) still allow the already-fixed period to be inspected: its report folds
// out with the "暂无有效结果" grade ("计划 1 期 · 可计入 0 期 · 缺口 1 期")
// and the waiting per-issue status. Opening the fixed-experiment detail must
// render the uncertified-source notice verbatim (AC44 boundary, previously
// only covered by the VM view pass).
const repository = path.resolve(__dirname, '..');
const browser = [
  process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean).find(candidate => fs.existsSync(candidate));
const python = process.env.DLT_PYTHON || path.join(repository, '.venv', 'Scripts', 'python.exe');
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;

const CLOSED_TAG = '已关闭';
const CLOSURE_TAIL = '已登记奖期继续计算。';
const NO_RESULTS = '暂无有效结果';
const SCHEDULE_SUMMARY = '计划 1 期 · 可计入 0 期 · 缺口 1 期';
const WAITING_LABEL = '等待开奖或数据';
const SEEDS_SUMMARY = '查看预定种子';
const UNCERTIFIED_DETAIL = '资料与时间均未经独立认证；采用留存公布奖金，假设纸面组合不会改变新增中奖者分奖或限额；活动期派奖按留存标记、奖金字段和虚拟票面分组计算，不满足条件会阻断。';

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

test('real Chrome blocks further registration on the closed no-result series (AC58, AC44 detail)', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 420000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const breadcrumb = path.join(root, 'series-closure-last-error.txt');
  try { fs.rmSync(breadcrumb, { force: true }); } catch { /* stale breadcrumb */ }
  const profile = fs.mkdtempSync(path.join(root, 'series-closure-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'series-closure-data-'));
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
    const seeded = spawnSync(python, [path.join(__dirname, 'seed_series_closure_browser.py'), dataDirectory], {
      cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
    });
    if (seeded.status !== 0) fs.writeFileSync(breadcrumb, `seed database\n${seeded.stdout}\n${seeded.stderr}`);
    assert.equal(seeded.status, 0, `could not seed the series-closure database: ${seeded.stderr}`);
    const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(fixture.completeness, 'no_results', 'the seeded series lost its no-result grade');
    assert.equal(fixture.period_status, 'waiting', 'the seeded period is not waiting for its draw');
    note(`fixture ${fixture.series_key} reason ${fixture.closure_reason}`);
    mark('server startup');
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
      env: seedEnv,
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
    assert.ok(page?.webSocketDebuggerUrl, 'the connected prospective page target was not found');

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
    // Panel re-renders swap nodes, so every action re-queries, scrolls and
    // hit-tests first. CDP Input.dispatchMouseEvent proved inert on this page
    // (neither the native <summary> toggle nor the data-action handler fire),
    // so activation goes through the element's native click() after the same
    // reachability check; synthetic mouse dispatch is not used here.
    const click = async (selector, label) => {
      for (let attempt = 0; attempt < 24; attempt++) {
        const outcome = await evaluate(`(() => {const element=document.querySelector(${JSON.stringify(selector)});
          if(!element||element.disabled)return null;element.scrollIntoView({block:'center',inline:'center'});
          const box=element.getBoundingClientRect();const hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
          const reachable=hit===element||element.contains(hit)||Boolean(hit&&hit.contains(element));
          if(!reachable)return JSON.stringify({reachable:false});
          element.click();return JSON.stringify({reachable:true,clicked:true});})()`);
        if (outcome) return;
        await sleep(150);
      }
      throw new Error(`${label}: ${selector} was not clickable`);
    };
    await send('Runtime.enable');

    mark('closed series card');
    await waitFor('the prospective page and series list',
      "document.readyState==='complete'&&Boolean(document.body)"
      + "&&document.body.dataset.serverStatus==='verified'&&Boolean(document.querySelector('#series-list'))");
    await waitFor('the closed series card to render',
      `document.querySelector('#series-list')?.textContent.includes(${JSON.stringify(fixture.closure_reason)})`
      + `&&document.querySelector('#series-list')?.textContent.includes('26017')`
      + `&&document.querySelector('#series-list')?.textContent.includes('已登记 1 / 1 期')`);
    const card = await evaluate(`(() => {
      const cards=[...document.querySelectorAll('#series-list .correction-record')];
      const card=cards.find(item=>item.textContent.includes('synthetic test hypothesis'));
      if(!card)return null;
      const tags=[...card.querySelectorAll('.tag')].map(tag=>({text:tag.textContent.trim(),cls:tag.className}));
      return {text:card.textContent.replace(/\\s+/g,' ').trim().slice(0,400),tags,
        registerEntry:card.querySelectorAll('[data-action="prepare-series-period"],[data-action="prepare-rolling-plan"],[data-action="prepare-static-registration"]').length,
        closeForm:card.querySelectorAll('form.series-close-form').length,
        seedsToggle:card.textContent.includes('${SEEDS_SUMMARY}')};})()`);
    assert.ok(card, 'the seeded series card was not found in the series list');
    note(`card tags ${JSON.stringify(card.tags)}`);
    assert.ok(card.tags.some(tag => tag.text === CLOSED_TAG), `the series card must carry the closed tag: ${JSON.stringify(card.tags)}`);
    assert.ok(card.text.includes(`关闭原因：${fixture.closure_reason}；${CLOSURE_TAIL}`),
      `the closure reason must render verbatim: ${card.text.slice(0, 200)}`);
    assert.equal(card.registerEntry, 0, 'a closed series must not offer a registration entry');
    assert.equal(card.closeForm, 0, 'a closed series must not offer another close form');
    assert.ok(card.seedsToggle, 'the closed series must keep its fixed seed schedule');
    await readCopy(evaluateJson, '#series-list', `关闭原因：${fixture.closure_reason}`, 'AC58 closure reason copy');

    mark('retained protocol seeds');
    // CDP synthetic clicks do not flip the native <summary> toggle, so details
    // are unfolded the same way the panel-copy family does: set .open directly
    // (the browser fires the toggle event loadSeriesReport listens to) and keep
    // real mouse dispatches for the buttons below.
    await evaluate(`(() => {const summary=document.querySelector('#series-list .correction-record details summary.text-button');
      const details=summary.closest('details');details.open=true;return details.open;})()`);
    await waitFor('the seed schedule to unfold',
      `[...document.querySelectorAll('#series-list .correction-record details')].some(d=>d.open&&d.querySelector('table')&&d.textContent.includes('26017'))`);
    await readCopy(evaluateJson, '#series-list', SEEDS_SUMMARY, 'AC58 retained seed schedule');

    mark('no-result report');
    const reportReady = `[...document.querySelectorAll('#series-list details.series-report')].length>0`;
    await waitFor('the series report fold', reportReady);
    await evaluate(`(() => {const details=document.querySelector('#series-list details.series-report[data-series="${fixture.series_key}"]');details.open=true;return details.open;})()`);
    await waitFor(`the no-result report to load`, `document.querySelector('#series-list')?.textContent.includes('${NO_RESULTS}')`
      + `&&document.querySelector('#series-list')?.textContent.includes('${SCHEDULE_SUMMARY}')`);
    await readCopy(evaluateJson, '#series-list', NO_RESULTS, 'AC58 no-results grade');
    await readCopy(evaluateJson, '#series-list', SCHEDULE_SUMMARY, 'AC58 planned/valid/missing schedule');
    await readCopy(evaluateJson, '#series-list', WAITING_LABEL, 'AC58 waiting period status');

    mark('fixed experiment detail (AC44 boundary)');
    await waitFor('the fixed experiment entry',
      `Boolean(document.querySelector('#fixed-experiment-list [data-action="view-fixed-experiment"][data-experiment="${fixture.experiment_key}"]'))`);
    await click(`#fixed-experiment-list [data-action="view-fixed-experiment"][data-experiment="${fixture.experiment_key}"]`,
      'open the fixed experiment detail');
    await waitFor('the fixed experiment detail to load',
      `document.querySelector('#fixed-detail-${fixture.experiment_key}')?.textContent.includes('资料与时间均未经独立认证')`);
    await readCopy(evaluateJson, `#fixed-detail-${fixture.experiment_key}`, UNCERTIFIED_DETAIL,
      'AC44 uncertified-source detail notice');
    const detail = await evaluate(`document.querySelector('#fixed-detail-${fixture.experiment_key}')?.textContent.replace(/\\s+/g,' ').trim().slice(0,300)`);
    assert.ok(detail.includes('纸面结果：等待开奖'), `the detail must report the waiting paper result: ${detail}`);
    note(`detail rendered with uncertified notice`);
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
