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

const PAGES = ['data', 'prospective', 'evidence', 'training', 'generation', 'comparison', 'backtest', 'overview'];
const WIDTHS = [1440, 920, 390];

// Every visible control is scrolled into view, re-resolved after the layout settles and then hit-tested, so a
// control that another element paints over cannot pass as reachable. Closed <details> bodies keep stale layout
// boxes in Chrome, so they are filtered out instead of being reported as unreachable.
const GEOMETRY = `(async () => {
  const selector = 'button, a, input, select, summary';
  const label = element => [element.tagName.toLowerCase(), element.id || '',
    element.dataset.action || element.dataset.updateWriteAction || element.dataset.planAction || '',
    String(element.textContent || element.value || element.getAttribute('aria-label') || '')
      .trim().replace(/\\s+/g, ' ').slice(0, 26)].join(':');
  const laidOut = element => element.getClientRects().length > 0;
  const shown = element => element.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true });
  const collapsed = element => { const owner = element.closest('details'); return Boolean(owner) && !owner.open; };
  // The skip link is parked above the viewport until it has focus, so the keyboard pass checks it instead.
  const live = () => [...document.querySelectorAll(selector)]
    .filter(element => laidOut(element) && shown(element) && !collapsed(element) && !element.disabled
      && !element.matches('.skip-link'));
  // Controls that keep a layout box but are hidden (off-canvas, collapsed form bodies) are excluded from the pass;
  // the count is reported so a pass that filtered away more than it checked cannot look like a result.
  const hiddenCount = [...document.querySelectorAll(selector)]
    .filter(element => laidOut(element) && !element.disabled).length - live().length;
  const before = document.documentElement.scrollWidth;
  const unreachable = [];
  let checked = 0;
  for (let index = 0; index < 240; index++) {
    const control = live()[index];
    if (!control) break;
    checked++;
    control.scrollIntoView({ block: 'center', inline: 'center' });
    let reached = false;
    let where = null;
    for (let attempt = 0; attempt < 8 && !reached; attempt++) {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const current = live()[index] || control;
      const rect = current.getBoundingClientRect();
      // An inline control that wraps has one client rectangle per line box, and the union rectangle's centre falls
      // in the leading between lines, so each line box is hit-tested instead.
      for (const box of [...current.getClientRects()].slice(0, 6)) {
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        reached = hit === current || Boolean(hit && current.contains(hit));
        if (reached) break;
        where = { rect: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)],
          box: [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)],
          viewport: [window.innerWidth, window.innerHeight],
          hit: hit ? label(hit) : 'null' };
      }
    }
    if (!reached) unreachable.push({ control: label(control), ...where });
  }
  const scrollers = [...document.querySelectorAll('main .table-wrap, main [style*="overflow-x"]')]
    .filter(box => box.scrollWidth > box.clientWidth + 1)
    .map(box => ({ cls: String(box.className).slice(0, 30), scrollWidth: box.scrollWidth, clientWidth: box.clientWidth,
      table: Boolean(box.querySelector('table')) }));
  const overflowingTables = [...document.querySelectorAll('main table')].filter(table => {
    const wrapper = table.closest('.table-wrap') || table.closest('[style*="overflow-x"]');
    if (table.getBoundingClientRect().width <= document.documentElement.clientWidth + 1) return false;
    return !wrapper || !['auto', 'scroll'].includes(getComputedStyle(wrapper).overflowX);
  }).map(label);
  // A cramped page must not cost the user the pending-write actions, so they are named instead of only counted.
  const pendingActions = live().filter(element => element.matches('[data-update-write-action]'))
    .map(element => element.dataset.updateWriteAction);
  window.scrollTo(0, 0);
  return JSON.stringify({ innerWidth: window.innerWidth, scrollWidthBefore: before,
    scrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth,
    checked, hiddenCount, unreachable, overflowingTables, scrollers, pendingActions });
})()`;

const FOCUS = `(() => {const active=document.activeElement;
  if(!active||active===document.body)return JSON.stringify({tag:'body'});
  const rect=active.getBoundingClientRect();
  return JSON.stringify({tag:active.tagName.toLowerCase(),id:active.id||'',
    action:active.dataset.action||active.dataset.updateWriteAction||active.dataset.planAction||'',
    href:active.getAttribute&&active.getAttribute('href')||'',
    text:String(active.textContent||'').trim().replace(/\\s+/g,' ').slice(0,24),
    inSidebar:Boolean(active.closest&&active.closest('#sidebar')),inMain:Boolean(active.closest&&active.closest('main')),
    rect:[Math.round(rect.left),Math.round(rect.top),Math.round(rect.right),Math.round(rect.bottom)],
    viewport:[window.innerWidth,window.innerHeight]})})()`;

const NAV_STATE = `(()=>{const sidebar=document.querySelector('#sidebar');const active=document.activeElement||{};
  return JSON.stringify({active:[active.tagName,active.id||'',(active.dataset&&(active.dataset.action||active.dataset.updateWriteAction))||'',
    String(active.textContent||'').trim().replace(/\\s+/g,' ').slice(0,20)],
    open:sidebar.classList.contains('mobile-open'),visibility:getComputedStyle(sidebar).visibility,
    scrimHidden:document.querySelector('#scrim').hidden,
    expanded:document.querySelector('#menu-button').getAttribute('aria-expanded'),hash:location.hash})})()`;

test('real Chrome keeps AC34 page actions reachable without widening the page at desktop and narrow widths', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 420000,
}, async (t) => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'ac34-e2e-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'ac34-e2e-data-'));
  const registryState = path.join(dataDirectory, 'registry-state.json');
  let serverProcess;
  let chromeProcess;
  let pageSocket;
  let browserSocket;
  let serverOutput = '';
  try {
    fs.writeFileSync(registryState, JSON.stringify({ exists: false, entry: null, writes: 0,
      blind: false, blind_observe: false }));
    const registry = () => JSON.parse(fs.readFileSync(registryState, 'utf8'));
    const setRegistry = patch => {
      const next = { ...registry(), ...patch };
      for (let attempt = 0; ; attempt++) {
        try { fs.writeFileSync(registryState, JSON.stringify(next)); break; }
        catch (error) {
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
    serverOutput = '';
    // AC34 data-seeded pass: the geometry pass now has to hold with a real record
    // load on the prospective page (a fixed experiment, its closure form inputs, a
    // closed series and its detail fold), not only over an empty database.
    const seededDatabase = spawnSync(python, [path.join(__dirname, 'seed_series_closure_browser.py'), dataDirectory], {
      cwd: repository, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}` },
    });
    if (seededDatabase.status !== 0) throw new Error(`series-closure seed failed: ${seededDatabase.stderr}`);
    const seriesSeed = JSON.parse(seededDatabase.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(seriesSeed.completeness, 'no_results', 'seeded series is not the no-results series');
    serverProcess = spawn(python, [path.join(__dirname, 'browser_local_server.py'), dataDirectory, String(port)], {
      cwd: repository,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONPATH: `${repository};${path.join(repository, 'tests')}`,
        DLT_BROWSER_TEST_REGISTRY_STATE: registryState },
    });
    serverProcess.stderr.setEncoding('utf8');
    serverProcess.stderr.on('data', chunk => { serverOutput += chunk; });
    await new Promise((resolve, reject) => {
      let stdout = '';
      const proc = serverProcess;
      const timer = setTimeout(() => reject(new Error(`LocalServer startup timed out: ${serverOutput}`)), 30000);
      proc.once('error', error => { clearTimeout(timer); reject(error); });
      proc.stdout.on('data', chunk => {
        stdout += chunk;
        if (stdout.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(proc); }
      });
    });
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
        }, 20000);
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
    const evaluateJson = async expression => JSON.parse(await evaluate(expression));
    const waitFor = async (description, probe, attempts = 300, interval = 100) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        // The page keeps re-rendering on its refresh loop, so a probe evaluation can be aborted
        // mid-navigation; an aborted probe counts as "not ready yet" instead of failing the case.
        try { if (await probe()) return; }
        catch { /* the page is between renders */ }
        await new Promise(resolve => setTimeout(resolve, interval));
      }
      throw new Error(`timeout waiting for ${description}`);
    };
    const setWidth = async width => {
      await connection.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await new Promise(resolve => setTimeout(resolve, 250));
    };
    const openPage = async name => {
      await evaluate(`location.hash='#${name}';1`);
      await waitFor(`#${name} to become the current page`, async () => evaluate(
        `document.querySelector('[aria-current="page"]')?.getAttribute('href')==='#${name}'`
        + `&&document.body.dataset.serverStatus==='verified'`));
      await new Promise(resolve => setTimeout(resolve, 400));
    };
    // Chrome only fires the click that activates a focused button when the Enter key is followed by a text input
    // event, so keyDown/keyUp alone silently does nothing.
    const press = async (key, code, keyCode, text) => {
      const types = text === undefined ? ['keyDown', 'keyUp'] : ['keyDown', 'char', 'keyUp'];
      for (const type of types) {
        await connection.send('Input.dispatchKeyEvent', {
          type,
          key: type === 'char' ? undefined : key,
          code,
          text: type === 'char' ? text : undefined,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        });
      }
    };
    const tab = () => press('Tab', 'Tab', 9);
    const enter = () => press('Enter', 'Enter', 13, '\r');

    await waitFor('the logon-startup control to render', () => evaluate(
      `document.body.dataset.serverStatus==='verified'`
      + `&&Boolean(document.querySelector('#autostart-controls [data-action="toggle-autostart"][data-enable="true"]'))`));

    // A startup write whose confirming read fails leaves the journal panel open with 继续/封止/核对 actions, so the
    // geometry pass has to cover the panel as well as the static page controls.
    setRegistry({ blind_observe: true });
    assert.equal(await evaluate(`(()=>{const button=document.querySelector(
      '#autostart-controls [data-action="toggle-autostart"][data-enable="true"]');if(!button)return false;
      button.scrollIntoView({block:'center'});button.click();return true})()`), true);
    await waitFor('the logon-startup write to stay pending in the journal panel', () => evaluate(`(()=>{
      const root=document.querySelector('#update-write-journal');
      return Boolean(root)&&!root.hidden&&root.querySelectorAll('[data-update-write-action]').length>=3})()`));
    const pendingJournal = await evaluateJson(`(()=>{const root=document.querySelector('#update-write-journal');
      const article=root.querySelector('article');
      return JSON.stringify({articles:root.querySelectorAll('article').length,
        buttons:[...article.querySelectorAll('[data-update-write-action]')].map(button=>button.dataset.updateWriteAction),
        text:String(article.textContent||'').trim().replace(/\\s+/g,' ').slice(0,120)})})()`);
    assert.equal(pendingJournal.articles, 1, 'the pending startup write rendered more than one journal article');
    assert.deepEqual(pendingJournal.buttons.sort(), ['check', 'continue', 'fence']);

    // The seeded records must be live on the prospective page before the geometry pass counts as a
    // real-data test; without this an empty page would keep satisfying every control check silently.
    await openPage('prospective');
    let seriesReady = false;
    for (let attempt = 0; attempt < 300 && !seriesReady; attempt++) {
      seriesReady = await evaluate(
        "Boolean(document.querySelector('#series-list'))"
        + "&&document.querySelector('#series-list')?.textContent.includes('已关闭')"
        + "&&Boolean(document.querySelector('#fixed-experiment-list [data-action=\"view-fixed-experiment\"]'))").catch(() => false);
      if (!seriesReady) await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!seriesReady) {
      const diagSeries = await evaluate(`(()=>{const root=document.querySelector('#series-list');
        return JSON.stringify({exists:Boolean(root),text:(root?.textContent||'').replace(/\\s+/g,' ').slice(0,260),
        page:location.hash,status:document.body.dataset.serverStatus,
        fixed:document.querySelectorAll('#fixed-experiment-list [data-action="view-fixed-experiment"]').length})})()`);
      throw new Error('SERIES NOT READY: ' + diagSeries);
    }
    // The cross-period report only loads when its own details fold is opened; the panel-copy family
    // opens it the same way because synthetic mouse events do not flip a native <summary>.
    let reportFold = false;
    for (let attempt = 0; attempt < 60 && !reportFold; attempt++) {
      reportFold = await evaluate(
        "(() => {const details=document.querySelector('#series-list details.series-report');"
        + "if(!details)return false;details.open=true;return details.open})()").catch(() => false);
      if (!reportFold) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(reportFold, true, 'the seeded series report fold could not be opened');
    let reportReady = false;
    for (let attempt = 0; attempt < 300 && !reportReady; attempt++) {
      reportReady = await evaluate(
        "document.querySelector('#series-list')?.textContent.includes('暂无有效结果')"
        + "&&document.querySelector('#series-list')?.textContent.includes('计划 1 期 · 可计入 0 期 · 缺口 1 期')").catch(() => false);
      if (!reportReady) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(reportReady, true,
      'the seeded no-results report never loaded after unfolding the series detail');
    const seededPage = await evaluateJson(`(() => {const list=document.querySelector('#fixed-experiment-list');
      const detail=document.querySelector('[data-action="view-fixed-experiment"]');
      let detailOpened=false;
      if(detail){detail.click();detailOpened=true;}
      return JSON.stringify({experiments:list?list.querySelectorAll('[data-action="view-fixed-experiment"]').length:0,
        closedTag:document.body.textContent.includes('已关闭'),
        noResults:document.body.textContent.includes('暂无有效结果'),
        closureReason:document.body.textContent.includes('已登记奖期继续计算'),
        detailOpened})})()`);
    assert.equal(seededPage.experiments, 1, 'the seeded fixed experiment is not listed on the prospective page');
    assert.equal(seededPage.closedTag, true, 'the seeded closed series lost its closed tag');
    assert.equal(seededPage.noResults, true, 'the seeded series report lost its no-results wording');
    assert.equal(seededPage.closureReason, true, 'the seeded closure reason tail is not shown');
    assert.equal(seededPage.detailOpened, true, 'the seeded experiment detail could not be opened');

    const reports = {};
    for (const width of WIDTHS) {
      await setWidth(width);
      for (const name of PAGES) {
        await openPage(name);
        const report = await evaluateJson(GEOMETRY);
        reports[`${width}:${name}`] = report;
        assert.ok(report.checked + report.hiddenCount >= 1,
          `${name} at ${width} has no control at all to check`);
        assert.equal(report.unreachable.length, 0,
          `${name} at ${width} has controls another element paints over (${report.checked} checked, `
          + `${report.hiddenCount} hidden/collapsed excluded): ${JSON.stringify(report.unreachable).slice(0, 700)}`);
        assert.deepEqual(report.overflowingTables, [],
          `${name} at ${width} has a table wider than the page outside its own scroll container: ${report.overflowingTables}`);
        assert.ok(report.scrollWidth <= report.innerWidth + 1,
          `${name} at ${width} widened the page: ${JSON.stringify({ scrollWidth: report.scrollWidth,
            bodyScrollWidth: report.bodyScrollWidth, innerWidth: report.innerWidth, before: report.scrollWidthBefore })}`);
        if (name === 'data') {
          // Together with the unreachable assertion this says the three pending-write actions were hit-tested here.
          assert.deepEqual(report.pendingActions.slice().sort(), ['check', 'continue', 'fence'],
            `the pending startup write actions were not all live controls on the data page at ${width}: `
            + JSON.stringify(report.pendingActions));
        }
      }
    }
    const totalChecked = Object.values(reports).reduce((sum, report) => sum + report.checked, 0);
    assert.ok(totalChecked >= 60,
      `the geometry pass only reached ${totalChecked} controls across ${PAGES.length} pages and ${WIDTHS.length} widths`);
    t.diagnostic(`AC34 hit-test pass checked ${totalChecked} live controls (`
      + Object.entries(reports).map(([key, report]) => `${key}=${report.checked}/${report.hiddenCount}`).join(' ')
      + '); excluded = hidden or collapsed');
    // The empty-database run only exposed two live controls on the prospective page at 390; with the
    // seeded records the same page has to still exercise a real control load, and its data tables
    // have to stay inside their own scroll containers at the narrowest width.
    const seededNarrow = reports['390:prospective'];
    const seededWide = reports['1440:prospective'];
    assert.ok(seededNarrow.checked + seededNarrow.hiddenCount >= 4,
      `the seeded prospective page only reached ${seededNarrow.checked}/${seededNarrow.hiddenCount} controls (live/hidden) at 390, `
      + `so the real-data geometry pass degenerated back towards the empty-database run`);
    assert.ok(seededWide.checked + seededWide.hiddenCount >= 8,
      `the seeded prospective page only reached ${seededWide.checked}/${seededWide.hiddenCount} controls (live/hidden) at 1440, `
      + `so the real-data geometry pass never exercised the seeded records`);
    for (const [key, report] of Object.entries(reports)) {
      if (!key.endsWith(':prospective')) continue;
      assert.ok(report.scrollWidth <= report.innerWidth + 1,
        `the seeded prospective page widened the page at ${key}`);
    }
    for (const name of ['data', 'evidence']) {
      const narrow = reports[`390:${name}`];
      assert.ok(narrow.scrollers.some(box => box.table),
        `${name} at 390 did not scroll its table inside the page: ${JSON.stringify(narrow.scrollers)}`);
      assert.ok(reports[`1440:${name}`].scrollWidth <= 1441, `${name} widened the desktop page`);
    }

    // Keyboard path at the narrowest width: the menu button, the navigation it reveals and a page action all have
    // to be reachable with Tab and operable with Enter, and the collapsed navigation must not stay in the order.
    await setWidth(390);
    await openPage('data');
    assert.equal(await evaluate("document.querySelector('#sidebar').classList.contains('mobile-open')"), false);
    await evaluate('window.scrollTo(0,0);document.activeElement?.blur();1');
    const order = [];
    let onMenuButton = false;
    for (let i = 0; i < 20 && !onMenuButton; i++) {
      await tab();
      const focused = await evaluateJson(FOCUS);
      order.push(focused);
      if (focused.id === 'menu-button') onMenuButton = true;
    }
    assert.equal(order[0]?.text, '跳到主要内容', `the first Tab stop is not the skip link: ${JSON.stringify(order[0])}`);
    assert.ok(order[0].rect[1] >= 0 && order[0].rect[3] <= order[0].viewport[1]
      && order[0].rect[0] >= 0 && order[0].rect[2] <= order[0].viewport[0] + 1,
      `the skip link did not appear inside the narrow viewport once focused: ${JSON.stringify(order[0])}`);
    assert.ok(onMenuButton, `Tab never reached the narrow-screen menu button: ${JSON.stringify(order).slice(0, 900)}`);
    assert.deepEqual(order.filter(focused => focused.inSidebar), [],
      'the off-canvas mobile navigation kept its links in the keyboard order');

    await enter();
    await waitFor('the opened navigation drawer', () => evaluate(`(()=>{const sidebar=document.querySelector('#sidebar');
      return sidebar.classList.contains('mobile-open')&&!document.querySelector('#scrim').hidden
        &&document.querySelector('#menu-button').getAttribute('aria-expanded')==='true'
        &&getComputedStyle(sidebar).visibility==='visible'
        &&Math.abs(sidebar.getBoundingClientRect().left)<1})()`))
      .catch(async error => {
        throw new Error(`${error.message} | ${await evaluate(NAV_STATE)} | walk=${JSON.stringify(order).slice(0, 500)}`);
      });
    let navFocus = null;
    const navWalk = [];
    // The seeded records lengthen the data page's focus order before the sidebar links, so the
    // walk budget here has to cover the longer real-data tab sequence.
    for (let i = 0; i < 60 && !navFocus; i++) {
      await tab();
      const focused = await evaluateJson(FOCUS);
      navWalk.push(focused);
      if (focused.inSidebar && focused.href.startsWith('#')) navFocus = focused;
    }
    assert.ok(navFocus, `Tab never reached a navigation link after opening the drawer: ${JSON.stringify(navWalk).slice(0, 900)}`);
    assert.ok(navFocus.rect[0] >= 0 && navFocus.rect[2] <= navFocus.viewport[0] + 1,
      `the focused navigation link is off-canvas: ${JSON.stringify(navFocus)}`);
    const target = navFocus.href;
    await enter();
    await waitFor(`${target} to open from the keyboard`, () => evaluate(
      `document.querySelector('[aria-current="page"]')?.getAttribute('href')===${JSON.stringify(target)}`));

    await press('Escape', 'Escape', 27);
    await openPage('data');
    let actionFocus = null;
    const actionWalk = [];
    for (let i = 0; i < 40 && !actionFocus; i++) {
      await tab();
      const focused = await evaluateJson(FOCUS);
      actionWalk.push(focused);
      if (focused.action === 'data-quality') actionFocus = focused;
    }
    assert.ok(actionFocus, `Tab never reached the verification-record action: ${JSON.stringify(actionWalk).slice(0, 900)}`);
    await enter();
    await waitFor('the verification drawer to open from the keyboard', () => evaluate(
      `Boolean(document.querySelector('#drawer'))&&!document.querySelector('#drawer').hidden`));
    const drawer = await evaluateJson(`(()=>{const panel=document.querySelector('#drawer');const rect=panel.getBoundingClientRect();
      const close=document.querySelector('#drawer-close');const box=close.getBoundingClientRect();
      const hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
      return JSON.stringify({rect:[Math.round(rect.left),Math.round(rect.right)],viewport:[window.innerWidth,window.innerHeight],
        title:String(document.querySelector('#drawer-title').textContent||'').slice(0,40),
        closeReachable:hit===close||close.contains(hit)})})()`);
    assert.equal(drawer.closeReachable, true, 'the drawer close button was not hit-test reachable at 390');
    assert.ok(drawer.rect[0] >= -1 && drawer.rect[1] <= drawer.viewport[0] + 1,
      `the drawer widened the narrow page: ${JSON.stringify(drawer)}`);
    assert.ok(drawer.title.length > 0, 'the drawer opened without a title');
    await press('Escape', 'Escape', 27);
    await waitFor('Escape to close the drawer', () => evaluate(
      `Boolean(document.querySelector('#drawer'))&&document.querySelector('#drawer').hidden`));

    const version = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();
    const browserConnection = await connectDevtools(version.webSocketDebuggerUrl);
    browserSocket = browserConnection.socket;
    await browserConnection.send('Browser.close');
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
