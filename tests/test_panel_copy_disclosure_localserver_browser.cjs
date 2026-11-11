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

// AC18, AC31, AC35, AC36, AC65 and AC71 are judged on copy the user can actually see, so the pass
// is split by the branch that renders it: `#comparison` and `#evidence` only expose their
// probability table and limit notice on the offline file:// page, while the overview notice, the
// quarantine panel and the saved-draft scenario notice require a real LocalServer origin. Every
// string is checked as a visible element (hit-tested after scroll), never as a template string.
// AC18 additionally freezes the exact-versus-simulated split: the offline recalculation is
// combinatorial and must stay in exact language, while the live Monte Carlo panels must disclose
// their sample count, seed and interval method. AC65 reads the compare response inside the page
// and requires every budget/cost/balance cell to match that data. The same representative copy is
// re-checked at a 600px viewport (below the 680px mobile breakpoint that stows the sidebar
// off-canvas), so the disclosures cannot hide behind the narrow-screen reflow.
const HINT = '包含未中奖及罕见大奖';
const HINTED = '理论平均奖金（税前）';
const OFFLINE_DISCLOSURE = '条形统一使用 0—100% 刻度；整期盈利指税后总奖金超过该方案实际成本。投入不同的方案不作收益排名。';
const NO_EXTRA_CHART = '重新计算不放大旧图表';
const OFFLINE_ASSUMPTION = '按已公布单注奖金固定结算，未重算假设新增中奖注导致的浮动奖均分、奖池及限额变化。';
const SCENARIO_NOTE = '事后情景，不代表下一期奖金。';
const EVIDENCE_LIMIT = '30 期用于流程检查；100 期作描述性回顾，达到期数不自动获得显著性或盈利认证。';
const OVERVIEW_DISCLOSURE = '训练完成或出现中奖结果，都不自动证明方法优于随机或可以盈利。';
const EVIDENCE_TAG = '尚未形成采用结论';
const EVIDENCE_DISCLOSURE = '当前没有自动推荐或显著性结论。';
const QUARANTINE_HEAD = '不符合开奖格式或页面范围的官方响应只留存核对，不会进入可研究快照。';
const QUARANTINE_TAIL = '下载不会改变隔离记录或可用快照。';
const SCENARIO_NOTICE = '使用历史公布奖金或自定义奖金作为固定情景，按均匀随机开奖假设计算；不重算新增中奖者分奖或限额，不含派奖。票价取草稿中的人工假设。';
const NOT_PREDICTION = '此计算不是下一期奖金预测。';
const DRAFT_NOTICE = '草稿不是前瞻实验，也不是购买建议。';
const EVALUATION_RANKING = '固定奖金与税费条件均为研究假设，不用于方案收益排名。';
const SCENARIO_ASSUMPTION = '固定公布单注奖金；不重算新增中奖者分奖或限额；无其他同期开奖中奖收入';
// AC71 forbids presenting any of this as the official forecast for the target issue.
const FORBIDDEN = '官方预测';

// AC72: the full-backup panel must state exactly that sensitive originals are
// retained and that the encrypted file is not a sanitised export.
const BACKUP_SENSITIVE_NOTICE = '快照可能包含个人信息、凭据或路径。加密文件不是脱敏导出；解密候选包含明文。';
const BACKUP_ACKNOWLEDGE = '我已了解快照包含原始资料，口令遗失后无法恢复';
const CANDIDATE_ACKNOWLEDGE = '我确认候选为包含敏感原文的明文文件';
const RESTORE_ACKNOWLEDGE = '我确认恢复副本包含明文敏感资料';

// A result cell mixes the value with an explanation (`0.00%精确概率`), so the numeric part is read
// from the metric element or the leading text node instead of the whole cell.
const CELLS = `const readValue=cell=>(cell.querySelector('.probability-value')
  ||{textContent:(cell.firstChild&&cell.firstChild.nodeType===3?cell.firstChild.textContent:cell.textContent)}).textContent.replace(/\\s+/g,' ').trim();
  const readRow=row=>({name:row.children[0].textContent.replace(/\\s+/g,' ').trim().slice(0,60),
  values:[...row.children].slice(1).map(readValue)});`;

// The connected pages re-render their panels on the three second refresh loop, so a node captured
// before the scroll can be detached by the time it is measured. Each round re-searches the copy and
// only reports once the same node is still in the document.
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

test('real Chrome renders the disclosure copy AC31, AC35, AC36, AC71 and AC03 judge', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 420000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const breadcrumb = path.join(root, 'panel-copy-last-error.txt');
  try { fs.rmSync(breadcrumb, { force: true }); } catch { /* stale breadcrumb */ }
  const profile = fs.mkdtempSync(path.join(root, 'panel-copy-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'panel-copy-data-'));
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
    assert.equal(seeded.status, 0, `could not seed the panel copy database: ${seeded.stderr}`);
    const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    assert.match(fixture.quarantine.reason, /^invalid number combination: \d{5}$/, 'quarantine fixture lost its machine reason');
    assert.equal(fixture.pair_key, 'panel-a-browser-pair');
  assert.equal(fixture.pair_key_2, 'panel-b-browser-pair');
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
    const filePage = 'file:///' + path.join(repository, 'prototype', 'index.html').replace(/\\/g, '/') + '#comparison';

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
    assert.ok(page?.webSocketDebuggerUrl, 'the offline comparison page target was not found');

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
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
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
    // Every action below is a real mouse event on a hit-tested point, so a copy panel cannot pass
    // by being present but unclickable.
    const click = async (selector, label) => {
      const where = await evaluateJson(`(() => {const element=document.querySelector(${JSON.stringify(selector)});
        if(!element)return JSON.stringify({found:false});
        element.scrollIntoView({block:'center',inline:'center'});return JSON.stringify({found:true})})()`);
      assert.equal(where.found, true, `${label}: ${selector} was never rendered`);
      await new Promise(resolve => setTimeout(resolve, 120));
      const box = await evaluateJson(`(() => {const element=document.querySelector(${JSON.stringify(selector)});
        const rect=element.getBoundingClientRect();const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
        return JSON.stringify({x:rect.left+rect.width/2,y:rect.top+rect.height/2,disabled:Boolean(element.disabled),
        reachable:hit===element||element.contains(hit)||Boolean(hit&&hit.contains(element)),
        hit:hit?hit.tagName+'.'+String(hit.className).slice(0,20):'null'})})()`);
      assert.equal(box.disabled, false, `${label}: ${selector} was disabled`);
      assert.equal(box.reachable, true, `${label}: ${selector} is covered by ${box.hit}`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left',
          clickCount: type === 'mouseMoved' ? 0 : 1, buttons: type === 'mouseReleased' ? 0 : 1 });
      }
      return box;
    };
    const accessibilityOf = async selector => {
      const evaluated = await send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
      assert.ok(evaluated.result?.objectId, `${selector} did not resolve to a node`);
      const tree = await send('Accessibility.getPartialAXTree', { objectId: evaluated.result.objectId, fetchRelatives: true });
      return tree.nodes.filter(node => !node.ignored).map(node => ({
        role: node.role?.value || '', name: node.name?.value || '', description: node.description?.value || '' }));
    };
    await send('Runtime.enable');
    await send('Accessibility.enable');

    // ---- offline branch: the probability table only exists on the file:// page ----
    mark('offline comparison ready');
    await waitFor('the offline comparison panel', "document.readyState==='complete'"
      + "&&Boolean(document.querySelector('#calculation-panel [data-action=\"recalculate\"]'))"
      + "&&document.body.dataset.serverStatus!=='verified'");
    note(`offline serverStatus=${await evaluate('String(document.body.dataset.serverStatus)')}`);

    await click('#calculation-panel [data-action="recalculate"]', 'recalculate');
    await waitFor('the recalculation result table', "Boolean(document.querySelector('#comparison-results .prize-expectation-label'))");
    const table = await evaluateJson(`(() => {${CELLS}const label=document.querySelector('#comparison-results .prize-expectation-label');
      const wrap=document.querySelector('#comparison-results .table-wrap');
      return JSON.stringify({text:label.textContent.replace(/\\s+/g,' ').trim(),title:label.getAttribute('title'),
        aria:label.getAttribute('aria-description'),tabindex:label.getAttribute('tabindex'),
        labels:document.querySelectorAll('#comparison-results .prize-expectation-label').length,
        tables:document.querySelectorAll('#comparison-results table').length,
        media:[...document.querySelectorAll('#comparison-results svg,#comparison-results canvas,#comparison-results img')].map(node=>node.tagName),
        bars:document.querySelectorAll('#comparison-results .probability-fill').length,
        headerRole:wrap.getAttribute('role'),
        rows:[...document.querySelectorAll('#comparison-results tbody tr')].map(readRow)})})()`);
    assert.equal(table.text, HINTED, 'the hinted column name is not the theoretical average prize column');
    assert.equal(table.title, HINT, 'the hover hint attribute was dropped from the rendered column name');
    assert.equal(table.aria, HINT, 'screen readers lose the column hint because aria-description is absent');
    assert.equal(table.tabindex, '0', 'the hint is unreachable from the keyboard');
    assert.equal(table.labels, 1, 'the theoretical average prize column hint rendered more than once');
    // AC36's "没有重复图表": the recalculated panel must not grow a second picture of the same result.
    assert.deepEqual(table.media, [], `the recalculation drew media inside the result panel: ${table.media}`);
    assert.ok(table.bars >= 2, `the result table drew ${table.bars} probability bars, so the media check proves nothing`);
    assert.equal(table.tables, 1, 'the recalculation produced more than one result table');
    assert.equal(table.headerRole, 'region', 'the scrollable table lost its landmark role');
    note(`offline bars=${table.bars} media=${JSON.stringify(table.media)}`);

    // AC18: the offline recalculation is combinatorial, so its table must stay in exact language
    // and never borrow the simulated-interval wording reserved for the Monte Carlo panels.
    const offlineExact = await evaluateJson(`(() => {const root=document.querySelector('#comparison-results');
      const text=root.textContent.replace(/\\s+/g,' ');
      return JSON.stringify({exact:text.includes('精确概率'),simulated:text.includes('模拟区间')})})()`);
    assert.equal(offlineExact.exact, true, 'the offline exact table dropped its exact-probability marker');
    assert.equal(offlineExact.simulated, false, 'the offline exact table speaks in simulated intervals');

    const idleRow = table.rows.find(row => row.name.startsWith('不参与购买'));
    assert.ok(idleRow, `the offline result table lost the no-purchase row: ${JSON.stringify(table.rows)}`);
    assert.match(idleRow.name, /实际成本 0 元/, `the no-purchase row does not cost zero: ${JSON.stringify(idleRow)}`);
    assert.deepEqual(idleRow.values, ['0.00%', '0.00%', '0.00 元', '0%'],
      `the no-purchase row is not a flat zero baseline: ${JSON.stringify(idleRow)}`);
    const dirty = table.rows.map(row => [row.name, ...row.values]).flat().filter(cell => /Infinity|NaN|∞|除零/.test(cell));
    assert.deepEqual(dirty, [], `the offline table ranked with a divide-by-zero value: ${JSON.stringify(dirty)}`);

    for (const [selector, needle, label] of [
      ['#comparison-results', OFFLINE_DISCLOSURE, 'AC35 non-ranking copy'],
      ['#comparison-results', OFFLINE_ASSUMPTION, 'AC71 fixed-payout assumption'],
      ['main', NO_EXTRA_CHART, 'AC36 no-repeat-chart copy'],
      ['main', SCENARIO_NOTE, 'AC71 after-the-fact scenario note'],
    ]) await readCopy(evaluateJson, selector, needle, label);

    const offlineForbidden = await evaluateJson(`(() => {const main=document.querySelector('main');
      return JSON.stringify({mentions:main.textContent.includes(${JSON.stringify(FORBIDDEN)}),
        length:main.textContent.replace(/\\s+/g,' ').trim().length})})()`);
    assert.equal(offlineForbidden.mentions, false, 'the offline comparison page calls the calculation an official forecast');

    // AC36 is judged on hover and on what a screen reader announces, so both are taken from the
    // accessibility tree the browser computed for the live node, not from the attributes above.
    const hintNodes = await accessibilityOf('#comparison-results .prize-expectation-label');
    const hintedNode = hintNodes.find(node => node.role === 'generic' && node.description === HINT);
    assert.ok(hintedNode, `the live accessibility tree never exposes ${HINT}: ${JSON.stringify(hintNodes).slice(0, 600)}`);
    assert.ok(hintNodes.some(node => node.role === 'columnheader' && node.name === HINTED),
      `the hint is not attached to the ${HINTED} column header: ${JSON.stringify(hintNodes).slice(0, 600)}`);
    note(`ax offline roles=${hintNodes.map(node => node.role).join(',')}`);

    await evaluate('window.scrollTo(0,0);document.activeElement?.blur();1');
    let reached = -1;
    for (let stop = 1; stop <= 60 && reached < 0; stop++) {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      }
      reached = (await evaluateJson(`(() => {const active=document.activeElement,
        label=document.querySelector('#comparison-results .prize-expectation-label');
        const rect=label.getBoundingClientRect();
        return JSON.stringify({hit:active===label,text:label?String(label.textContent).trim():'',
        visible:label.checkVisibility({contentVisibilityAuto:true,opacityProperty:true,visibilityProperty:true}),
        inViewport:rect.top>=-1&&rect.bottom<=window.innerHeight+1})})()`)).hit ? stop : -1;
    }
    assert.ok(reached > 0, `Tab never focused the column hint within 60 stops (${JSON.stringify(notes)})`);
    note(`tab stops to hint=${reached}`);

    mark('offline evidence disclosure');
    await evaluate("location.hash='#evidence';1");
    await waitFor('the offline evidence page', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#evidence'"
      + "&&document.body.textContent.includes('30 期用于流程检查')");
    await readCopy(evaluateJson, 'main', EVIDENCE_LIMIT, 'AC31 offline evidence limit copy');

    // ---- connected branch: the same Chrome tab now runs against a real LocalServer ----
    mark('navigate to the local server');
    await send('Page.enable');
    await send('Page.navigate', { url: `${origin}/#overview` });
    await waitFor('the connected overview', "document.readyState==='complete'"
      + "&&document.body.dataset.serverStatus==='verified'"
      + "&&Boolean(document.querySelector('#live-overview'))");
    await waitFor('the overview research snapshot to load', "Boolean(document.querySelector('#live-overview .notice.amber'))");

    mark('connected overview disclosure');
    await waitFor('the overview non-upgrade notice', "document.querySelector('#live-overview')?.textContent.includes("
      + JSON.stringify(OVERVIEW_DISCLOSURE) + ')');
    await readCopy(evaluateJson, '#live-overview', OVERVIEW_DISCLOSURE, 'AC31 overview non-upgrade copy');
    const overviewFacts = await evaluateJson(`(() => {const facts=document.querySelector('#live-overview .facts-row');
      if(!facts)return JSON.stringify({missing:true});
      return JSON.stringify({missing:false,text:facts.textContent.replace(/\\s+/g,' ').trim(),cells:facts.children.length})})()`);
    assert.equal(overviewFacts.missing, false, 'the overview never rendered its fact row');
    assert.equal(/暂无/.test(overviewFacts.text), false, `the overview disclosure proved nothing over an empty record: ${overviewFacts.text}`);
    assert.equal(overviewFacts.cells, 4, `the overview fact row showed ${overviewFacts.cells} facts: ${overviewFacts.text}`);

    mark('quarantine panel');
    await evaluate("location.hash='#data';1");
    await waitFor('the quarantine panel with its record', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#data'"
      + "&&Boolean(document.querySelector('#source-quarantine-panel tbody tr'))");
    const panel = await evaluateJson(`(() => {const panel=document.querySelector('#source-quarantine-panel');
      const rows=[...panel.querySelectorAll('tbody tr')].map(row=>[...row.children].map(cell=>cell.textContent.replace(/\\s+/g,' ').trim()));
      return JSON.stringify({rows,
        downloads:[...panel.querySelectorAll('[data-quarantine-download]')].map(button=>button.getAttribute('data-quarantine-download')),
        tail:[...panel.querySelectorAll('p')].map(p=>p.textContent.trim()).join(' ')})})()`);
    assert.equal(panel.rows.length, 1, `the quarantine panel rendered ${panel.rows.length} rows for one retained record`);
    assert.ok(panel.rows[0].includes(fixture.quarantine.reason),
      `the panel lost the machine reason the product stored: ${JSON.stringify(panel.rows)}`);
    assert.ok(panel.rows[0].some(cell => cell.startsWith(fixture.quarantine.raw_sha256.slice(0, 8))),
      `the panel does not show the retained digest: ${JSON.stringify(panel.rows)}`);
    assert.equal(panel.rows[0][2], String(fixture.quarantine.size), 'the panel shows a byte count that is not the quarantined payload');
    assert.deepEqual(panel.downloads, [fixture.quarantine.id],
      'the download action is not wired to the retained record');
    assert.match(panel.tail, /下载不会改变隔离记录或可用快照/, 'the quarantine panel lost its non-mutation note');
    await readCopy(evaluateJson, '#source-quarantine-panel', QUARANTINE_HEAD, 'AC03 quarantine scope copy');
    await readCopy(evaluateJson, '#source-quarantine-panel', QUARANTINE_TAIL, 'AC03 quarantine download copy');
    await readCopy(evaluateJson, 'main', '隔离的开奖来源', 'AC03 quarantine panel heading');

    // AC72: the full-backup panel must disclose the sensitive-original retention
    // and never call the encrypted file a sanitised export, so that reading it
    // stays an explicit, informed choice.
    mark('AC72 sensitive-original backup notice');
    await readCopy(evaluateJson, 'main', BACKUP_SENSITIVE_NOTICE, 'AC72 sensitive-original backup notice');
    const backupNotice = await evaluateJson(`(() => {
      const read = selector => document.querySelector(selector)?.closest('label')?.textContent.replace(/\\s+/g,' ').trim() || '';
      return JSON.stringify({backup: read('#encrypted-backup-form [name=acknowledge]'),
        candidate: read('#restore-prepare-form [name=acknowledge]'),
        restore: read('#restore-activate-form [name=acknowledge]'),
        opens: Boolean(document.querySelector('#encrypted-backup-form'))})})()`);
    assert.equal(backupNotice.opens, true, 'AC72: the encrypted backup form was not rendered on the data page');
    assert.match(backupNotice.backup, new RegExp(BACKUP_ACKNOWLEDGE), 'AC72: the backup acknowledgement lost its sensitive-original clause');
    assert.match(backupNotice.candidate, new RegExp(CANDIDATE_ACKNOWLEDGE), 'AC72: the candidate acknowledgement lost its plaintext clause');
    assert.match(backupNotice.restore, new RegExp(RESTORE_ACKNOWLEDGE), 'AC72: the restored-copy acknowledgement lost its plaintext clause');

    mark('connected evidence disclosure');
    await evaluate("location.hash='#evidence';1");
    await waitFor('the connected evidence content', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#evidence'"
      + "&&Boolean(document.querySelector('#live-evidence'))");
    await readCopy(evaluateJson, '#live-evidence', EVIDENCE_DISCLOSURE, 'AC31 connected evidence copy');
    await readCopy(evaluateJson, '#live-evidence', EVIDENCE_TAG, 'AC31 evidence state tag');

    mark('saved draft scenario notice');
    await evaluate("location.hash='#generation';1");
    await waitFor('the saved draft action', `document.querySelector('[aria-current="page"]')?.getAttribute('href')==='#generation'`
      + `&&Boolean(document.querySelector('[data-action="load-saved-pair"][data-pair-key="${fixture.pair_key}"]'))`);
    await click(`[data-action="load-saved-pair"][data-pair-key="${fixture.pair_key}"]`, 'load saved draft');
    await waitFor('the loaded draft to render its scenario panel', "Boolean(document.querySelector('#live-evaluation-form'))"
      + "&&document.querySelector('#live-results')?.textContent.includes('此计算不是下一期奖金预测')");
    for (const [selector, needle, label] of [
      ['#live-results', SCENARIO_NOTICE, 'AC71 scenario assumptions'],
      ['#live-results', NOT_PREDICTION, 'AC71 not-a-forecast copy'],
      ['#live-results', DRAFT_NOTICE, 'AC71 draft status copy'],
    ]) await readCopy(evaluateJson, selector, needle, label);
    const connectedForbidden = await evaluateJson(`(() => {const main=document.querySelector('main');
      return JSON.stringify({mentions:main.textContent.includes(${JSON.stringify(FORBIDDEN)})})})()`);
    assert.equal(connectedForbidden.mentions, false, 'the connected generation page calls the scenario an official forecast');

    mark('evaluate the saved draft through the product form');
    const prepared = await evaluateJson(`(() => {const form=document.querySelector('#live-evaluation-form');
      const source=form.querySelector('[name=scenario]');
      const wanted=${JSON.stringify(`${fixture.snapshot_id}|${fixture.history_cutoff_issue}`)};
      if(![...source.options].some(option=>option.value===wanted))return JSON.stringify({ready:false,
        options:[...source.options].map(option=>option.value)});
      source.value=wanted;
      form.querySelector('[name=samples]').value='1000';
      form.querySelector('[name=samples]').dispatchEvent(new Event('input',{bubbles:true}));
      source.dispatchEvent(new Event('change',{bubbles:true}));
      return JSON.stringify({ready:true,valid:form.checkValidity(),source:source.value,
        seed:form.querySelector('[name=seed]').value})})()`);
    assert.equal(prepared.ready, true, `the seeded snapshot is not offered as a payout scenario: ${JSON.stringify(prepared)}`);
    assert.equal(prepared.valid, true, `the product evaluation form is invalid: ${JSON.stringify(prepared)}`);
    await click('#live-evaluation-form button[type="submit"]', 'evaluate saved draft');
    await waitFor('the evaluation table with its zero-cost row', "Boolean(document.querySelector('#live-eval-result table tbody tr'))"
      + "&&document.querySelector('#live-eval-result')?.textContent.includes('不参与购买')");
    const evaluation = await evaluateJson(`(() => {${CELLS}const root=document.querySelector('#live-eval-result');
      const hint=root.querySelector('[title="${HINT}"]');
      return JSON.stringify({hint:hint?{text:hint.textContent.trim(),aria:hint.getAttribute('aria-description'),
        tabindex:hint.getAttribute('tabindex')}:null,
        media:[...root.querySelectorAll('svg,canvas,img')].map(node=>node.tagName),
        rows:[...root.querySelectorAll('tbody tr')].map(readRow)})})()`);
    assert.ok(evaluation.hint, 'the evaluation table has no theoretical average prize column');
    assert.equal(evaluation.hint.text, HINTED, 'the evaluation hint sits on the wrong column name');
    assert.equal(evaluation.hint.aria, HINT, 'the evaluation column name hides its hint from screen readers');
    assert.equal(evaluation.hint.tabindex, '0', 'the evaluation hint is not focusable');
    assert.deepEqual(evaluation.media, [], `the evaluation panel drew its own chart: ${JSON.stringify(evaluation.media)}`);
    const idleEvaluationRow = evaluation.rows.find(row => row.name.startsWith('不参与购买'));
    assert.ok(idleEvaluationRow, `the evaluation lost the no-purchase row: ${JSON.stringify(evaluation.rows)}`);
    assert.ok(idleEvaluationRow.values.every(cell => ['0.00 元', '—'].includes(cell)),
      `the no-purchase row is not a flat zero baseline: ${JSON.stringify(idleEvaluationRow)}`);
    assert.equal(idleEvaluationRow.values.filter(cell => cell === '0.00 元').length, 3,
      `the no-purchase row must still price cost, average prize and net quantiles at zero: ${JSON.stringify(idleEvaluationRow)}`);
    const evaluationCells = evaluation.rows.map(row => [row.name, ...row.values]).flat()
      .filter(cell => /Infinity|NaN|∞/.test(cell));
    assert.deepEqual(evaluationCells, [], `the evaluation ranked with a divide-by-zero value: ${JSON.stringify(evaluationCells)}`);
    await readCopy(evaluateJson, '#live-eval-result', EVALUATION_RANKING, 'AC35 evaluation non-ranking copy');
    await readCopy(evaluateJson, '#live-eval-result', `情景假设：${SCENARIO_ASSUMPTION}`, 'AC71 library scenario assumption');
    const assumption = await evaluateJson(`(() => {const node=document.querySelector('#live-eval-result [data-scenario-assumption]');
      return JSON.stringify({text:node?.textContent.trim()||null})})()`);
    assert.equal(assumption.text, `情景假设：${SCENARIO_ASSUMPTION}`,
      'the evaluation panel did not render the library adjustment assumption verbatim');
    const evaluationHintNodes = await accessibilityOf(`#live-eval-result [title="${HINT}"]`);
    assert.ok(evaluationHintNodes.some(node => node.description === HINT),
      `the live evaluation table exposes no accessible hint: ${JSON.stringify(evaluationHintNodes).slice(0, 600)}`);

    // AC18: a Monte Carlo panel must say so — sample count, seed and the sampling-error interval
    // method are visible, and every interval cell is labelled as simulated rather than exact.
    const simulation = await evaluateJson(`(() => {const root=document.querySelector('#live-eval-result');
      const text=root.textContent.replace(/\\s+/g,' ');
      return JSON.stringify({summary:text.includes(${JSON.stringify(`模拟 1,000 次 / 种子 ${prepared.seed}`)}),
        intervalCopy:text.includes('95% 区间只反映模拟抽样误差'),
        intervalCells:[...root.querySelectorAll('tbody td')].filter(td=>td.textContent.includes('95% 模拟区间')).length})})()`);
    assert.equal(simulation.summary, true, `the evaluation panel hides its sample count or seed: ${JSON.stringify(simulation)}`);
    assert.equal(simulation.intervalCopy, true, 'the evaluation panel dropped its sampling-error disclosure');
    assert.ok(simulation.intervalCells >= 4, `only ${simulation.intervalCells} evaluation cells label their interval as simulated`);
    await readCopy(evaluateJson, '#live-eval-result', '95% 区间只反映模拟抽样误差', 'AC18 sampling-error copy');

    mark('second scenario for the AC36 comparison panel');
    const second = await evaluateJson(`(() => {const form=document.querySelector('#live-evaluation-form');
      const source=form.querySelector('[name=scenario]'),current=source.value;
      const wanted=[...source.options].map(option=>option.value)
        .find(value=>/^[0-9a-f]{64}\\|\\d{5}$/.test(value)&&value!==current);
      if(!wanted)return JSON.stringify({ready:false,options:[...source.options].map(option=>option.value)});
      source.value=wanted;
      form.querySelector('[name=samples]').value='1000';
      form.querySelector('[name=samples]').dispatchEvent(new Event('input',{bubbles:true}));
      source.dispatchEvent(new Event('change',{bubbles:true}));
      return JSON.stringify({ready:true,valid:form.checkValidity(),source:wanted})})()`);
    assert.equal(second.ready, true, `the seeded snapshot offers no second historical scenario: ${JSON.stringify(second)}`);
    assert.equal(second.valid, true, `the second product evaluation form is invalid: ${JSON.stringify(second)}`);
    await click('#live-evaluation-form button[type="submit"]', 'evaluate the second scenario');
    await waitFor('two evaluated scenarios', "document.querySelectorAll('[data-compare-evaluation]').length>=2"
      + "&&Boolean(document.querySelector('#live-eval-result table tbody tr'))");
    await evaluate(`(() => {const details=document.querySelector('#live-eval-history details');if(details)details.open=true;
      const inputs=[...document.querySelectorAll('[data-compare-evaluation]')].slice(0,2);
      for(const input of inputs){if(!input.checked)input.click();}
      const button=document.querySelector('[data-action="compare-evaluations"]');if(button)button.click();
      return inputs.length})()`);
    await waitFor('the scenario comparison table', "Boolean(document.querySelector('#live-eval-comparison .prize-expectation-label'))");
    const comparison = await evaluateJson(`(() => {const root=document.querySelector('#live-eval-comparison');
      const label=root.querySelector('.prize-expectation-label');const note=root.querySelector('[data-scenario-assumptions]');
      return JSON.stringify({text:label?.textContent.trim()||null,title:label?.getAttribute('title')||null,
        aria:label?.getAttribute('aria-description')||null,tabindex:label?.getAttribute('tabindex')||null,
        labels:root.querySelectorAll('.prize-expectation-label').length,tables:root.querySelectorAll('table').length,
        assumptions:note?.textContent.trim()||null})})()`);
    assert.equal(comparison.text, HINTED, 'the comparison panel put the hint on the wrong column');
    assert.equal(comparison.title, HINT, 'the comparison column lost its hover hint');
    assert.equal(comparison.aria, HINT, 'the comparison column hides its hint from screen readers');
    assert.equal(comparison.tabindex, '0', 'the comparison hint is not focusable');
    assert.equal(comparison.labels, 1, 'the comparison panel repeated the hint label');
    assert.equal(comparison.tables, 1, 'the comparison panel drew more than one table');
    assert.match(comparison.assumptions || '', new RegExp(SCENARIO_ASSUMPTION),
      'the comparison panel did not render the library adjustment assumption');
    await readCopy(evaluateJson, '#live-eval-comparison', `情景假设：${SCENARIO_ASSUMPTION}`,
      'AC71 comparison scenario assumption');
    const comparisonHintNodes = await accessibilityOf('#live-eval-comparison .prize-expectation-label');
    assert.ok(comparisonHintNodes.some(node => node.description === HINT),
      `the comparison table exposes no accessible hint: ${JSON.stringify(comparisonHintNodes).slice(0, 600)}`);

    mark('second pair for the AC36 saved-portfolio comparison');
    await evaluate("location.hash='#generation';1");
    await waitFor('the second saved draft action',
      `Boolean(document.querySelector('[data-action="load-saved-pair"][data-pair-key="${fixture.pair_key_2}"]'))`);
    await click(`[data-action="load-saved-pair"][data-pair-key="${fixture.pair_key_2}"]`, 'load the second saved draft');
    await new Promise(resolve => setTimeout(resolve, 500));
    await waitFor('the second saved draft scenario form', "Boolean(document.querySelector('#live-evaluation-form'))");
    const secondPair = await evaluateJson(`(() => {const form=document.querySelector('#live-evaluation-form');
      const source=form.querySelector('[name=scenario]');
      const wanted=${JSON.stringify(`${fixture.snapshot_id}|${fixture.history_cutoff_issue}`)};
      if(![...source.options].some(option=>option.value===wanted))return JSON.stringify({ready:false,
        options:[...source.options].map(option=>option.value)});
      source.value=wanted;
      form.querySelector('[name=samples]').value='1000';
      form.querySelector('[name=samples]').dispatchEvent(new Event('input',{bubbles:true}));
      source.dispatchEvent(new Event('change',{bubbles:true}));
      return JSON.stringify({ready:true,valid:form.checkValidity()})})()`);
    assert.equal(secondPair.ready, true, `the second draft has no seeded scenario: ${JSON.stringify(secondPair)}`);
    assert.equal(secondPair.valid, true, `the second draft evaluation form is invalid: ${JSON.stringify(secondPair)}`);
    await click('#live-evaluation-form button[type="submit"]', 'evaluate the second saved draft');
    await waitFor('the second saved draft evaluation',
      "document.querySelectorAll('[data-compare-evaluation]').length>=1"
      + "&&Boolean(document.querySelector('#live-eval-result [data-scenario-assumption]'))");
    await evaluate("location.hash='#comparison';1");
    await waitFor('the saved-portfolio options', "document.querySelectorAll('[data-cross-evaluation]').length>=3");
    await evaluate("(() => {const details=document.querySelector('#cross-portfolio-panel details');if(details)details.open=true;return 1})()");
    const chosen = await evaluateJson(`(() => {const inputs=[...document.querySelectorAll('[data-cross-evaluation]')];
      const wanted=${JSON.stringify([fixture.pair_key.slice(0, 8), fixture.pair_key_2.slice(0, 8)])};
      const picked=wanted.map(prefix=>inputs.find(input=>{const text=input.closest('label')?.textContent||'';
        return text.includes('草稿 '+prefix)&&text.includes('历史第 26123 期')}));
      if(picked.some(input=>!input))return JSON.stringify({ready:false,
        labels:inputs.map(input=>(input.closest('label')?.textContent||'').replace(/\\s+/g,' ').slice(0,140))});
      return JSON.stringify({ready:true,keys:picked.map(input=>input.dataset.crossEvaluation)})})()`);
    assert.equal(chosen.ready, true, `the cross-portfolio options lost a saved draft: ${JSON.stringify(chosen)}`);
    assert.equal(chosen.keys.length, 2, 'the saved-portfolio comparison did not find two distinct drafts');
    for (const key of chosen.keys) {
      await click(`[data-cross-evaluation="${key}"]`, `select saved evaluation ${key}`);
    }
    await waitFor('two saved evaluations selected',
      "document.querySelectorAll('[data-cross-evaluation]:checked').length===2");
    const compareButton = await evaluateJson(`(() => {const button=document.querySelector('[data-action="cross-compare"]');
      return JSON.stringify({present:!!button,disabled:button?.disabled??null})})()`);
    assert.equal(compareButton.present, true, 'the saved-portfolio compare button disappeared');
    assert.equal(compareButton.disabled, false, 'the saved-portfolio compare button stayed disabled');
    await click('[data-action="cross-compare"]', 'compare saved portfolios');
    await waitFor('the saved-portfolio comparison table',
      "Boolean(document.querySelector('#cross-portfolio-result .prize-expectation-label'))");
    const cross = await evaluateJson(`(() => {const root=document.querySelector('#cross-portfolio-result');
      const label=root.querySelector('.prize-expectation-label'),note=root.querySelector('[data-scenario-assumption]');
      return JSON.stringify({text:label?.textContent.trim()||null,title:label?.getAttribute('title')||null,
        aria:label?.getAttribute('aria-description')||null,tabindex:label?.getAttribute('tabindex')||null,
        labels:root.querySelectorAll('.prize-expectation-label').length,tables:root.querySelectorAll('table').length,
        assumptions:note?.textContent.trim()||null})})()`);
    assert.equal(cross.text, HINTED, 'the saved-portfolio panel put the hint on the wrong column');
    assert.equal(cross.title, HINT, 'the saved-portfolio column lost its hover hint');
    assert.equal(cross.aria, HINT, 'the saved-portfolio column hides its hint from screen readers');
    assert.equal(cross.tabindex, '0', 'the saved-portfolio hint is not focusable');
    assert.equal(cross.labels, 1, 'the saved-portfolio panel repeated the hint label');
    assert.equal(cross.tables, 1, 'the saved-portfolio panel drew more than one table');
    assert.match(cross.assumptions || '', new RegExp(SCENARIO_ASSUMPTION),
      'the saved-portfolio panel did not render the library adjustment assumption');
    await readCopy(evaluateJson, '#cross-portfolio-result', `情景假设：${SCENARIO_ASSUMPTION}`,
      'AC71 saved-portfolio scenario assumption');
    const crossHintNodes = await accessibilityOf('#cross-portfolio-result .prize-expectation-label');
    assert.ok(crossHintNodes.some(node => node.description === HINT),
      `the saved-portfolio table exposes no accessible hint: ${JSON.stringify(crossHintNodes).slice(0, 600)}`);

    // AC65: every portfolio row must carry its own budget/cost/balance straight from the compare
    // response, the no-purchase row stays a flat zero baseline, and the panel refuses to rank.
    const spend = await evaluateJson(`(async () => {
      const keys=[...document.querySelectorAll('[data-cross-evaluation]:checked')].map(input=>input.dataset.crossEvaluation);
      if(keys.length<2)return JSON.stringify({ready:false,reason:'checked keys',keys});
      const query=keys.map(key=>'key='+encodeURIComponent(key)).join('&');
      const response=await fetch('/api/evaluations/compare?'+query,{credentials:'same-origin'});
      if(!response.ok)return JSON.stringify({ready:false,reason:'http '+response.status});
      const data=await response.json();
      const entries=Array.isArray(data.entries)?data.entries:[];
      if(entries.length!==keys.length)return JSON.stringify({ready:false,reason:'entries',entries:entries.length});
      const yuan=fen=>(Number(fen)/100).toFixed(2)+' 元';
      const expected=entries.flatMap(entry=>['candidate','control'].map(key=>{
        const side=entry.pair[key];
        return yuan(entry.pair.config.budget_fen)+' / '+yuan(side.cost_fen)+' / '+yuan(side.remaining_fen);}));
      const rows=[...document.querySelectorAll('#cross-portfolio-result tbody tr')];
      const actual=rows.slice(0,expected.length).map(row=>row.children[1].textContent.replace(/\\s+/g,' ').trim());
      const mismatches=expected.map((want,i)=>({want,got:actual[i]})).filter(x=>x.want!==x.got);
      const amounts=[...new Set(entries.map(e=>e.pair.candidate.cost_fen))];
      const notice=[...document.querySelectorAll('#cross-portfolio-result .notice')].map(n=>n.textContent.replace(/\\s+/g,' ').trim()).join(' ');
      const idle=rows[rows.length-1];
      return JSON.stringify({ready:true,rows:rows.length,mismatches,sameCost:amounts.length===1,
        notice:notice.slice(0,200),
        idleSpend:idle?.children[1]?.textContent.replace(/\\s+/g,' ').trim()||null,
        idleMean:idle?.children[6]?.textContent.replace(/\\s+/g,' ').trim()||null,
        idleNet:idle?.children[7]?.textContent.replace(/\\s+/g,' ').trim()||null})})()`);
    assert.equal(spend.ready, true, 'the saved-portfolio comparison data was not available');
    assert.deepEqual(spend.mismatches, [], `budget/cost/balance cells diverge from the response data: ${JSON.stringify(spend.mismatches)}`);
    assert.equal(spend.idleSpend, '— / 0.00 元 / —', `the no-purchase row is not the flat zero baseline: ${spend.idleSpend}`);
    assert.equal(spend.idleMean, '0.00 元', `the no-purchase row prices a prize without buying: ${spend.idleMean}`);
    assert.equal(spend.idleNet, '0.00 元', `the no-purchase row earns a net prize: ${spend.idleNet}`);
    const rankingCopy = spend.sameCost ? '各组合实际投入相同；结果不构成收益排名或购买建议。'
      : '各组合实际投入不同，列出成本与余额，不进行收益排名。';
    assert.ok(spend.notice.includes(rankingCopy), `the comparison panel lost its non-ranking copy: ${spend.notice}`);
    await readCopy(evaluateJson, '#cross-portfolio-result', '区间只表示模拟抽样误差，不用于显著性判断',
      'AC65 interval-not-significance copy');

    // ---- narrow-viewport branch: the same disclosure copy must stay visible and hit-tested at
    // 600px, where the 680px CSS breakpoint stows the sidebar off-canvas and reflows every panel ----
    mark('600px narrow viewport');
    await send('Emulation.setDeviceMetricsOverride', { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
    // The 680px breakpoint hides the sidebar through a delayed visibility transition, so wait for
    // the reflow to settle instead of sampling it the instant the override applies.
    await waitFor('the 680px mobile breakpoint to settle at 600px',
      `(() => {const menu=document.querySelector('#menu-button');const sidebar=document.querySelector('#sidebar');
        return window.innerWidth===600&&menu&&getComputedStyle(menu).display==='grid'
          &&sidebar&&getComputedStyle(sidebar).visibility==='hidden'})()`);
    const narrowLayout = await evaluateJson(`(() => {const menu=document.querySelector('#menu-button');
      const sidebar=document.querySelector('#sidebar');
      return JSON.stringify({width:window.innerWidth,
        menuDisplayed:menu?getComputedStyle(menu).display:'missing',
        sidebarVisibility:sidebar?getComputedStyle(sidebar).visibility:'missing'})})()`);
    assert.equal(narrowLayout.width, 600, 'the emulated narrow viewport did not apply');
    assert.equal(narrowLayout.menuDisplayed, 'grid', '600px did not activate the 680px mobile breakpoint');
    assert.equal(narrowLayout.sidebarVisibility, 'hidden', 'the sidebar is not stowed off-canvas at 600px');
    for (const [selector, needle, label] of [
      ['#cross-portfolio-result', '区间只表示模拟抽样误差，不用于显著性判断', 'AC65 narrow non-significance copy'],
      ['#cross-portfolio-result', `情景假设：${SCENARIO_ASSUMPTION}`, 'AC71 narrow scenario assumption'],
    ]) await readCopy(evaluateJson, selector, needle, label);

    await evaluate("location.hash='#data';1");
    await waitFor('the narrow quarantine panel', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#data'"
      + "&&Boolean(document.querySelector('#source-quarantine-panel tbody tr'))");
    await readCopy(evaluateJson, '#source-quarantine-panel', QUARANTINE_HEAD, 'AC03 narrow quarantine scope copy');

    await evaluate("location.hash='#evidence';1");
    await waitFor('the narrow evidence content', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#evidence'"
      + "&&Boolean(document.querySelector('#live-evidence'))");
    await readCopy(evaluateJson, '#live-evidence', EVIDENCE_DISCLOSURE, 'AC31 narrow evidence copy');

    await evaluate("location.hash='#overview';1");
    await waitFor('the narrow overview content', "document.querySelector('[aria-current=\"page\"]')?.getAttribute('href')==='#overview'"
      + "&&Boolean(document.querySelector('#live-overview'))");
    // Entering the overview resets its cached data, and only the three second refresh loop repaints
    // the loaded panels, so wait for the disclosure to actually arrive before hit-testing it.
    await waitFor('the narrow overview non-upgrade notice', "document.querySelector('#live-overview')?.textContent.includes("
      + JSON.stringify(OVERVIEW_DISCLOSURE) + ')');
    await readCopy(evaluateJson, '#live-overview', OVERVIEW_DISCLOSURE, 'AC31 narrow overview copy');
    await send('Emulation.clearDeviceMetricsOverride');
    note('narrow 600px copy re-checked');

    const ledger = () => {
      const result = spawnSync(python, [path.join(__dirname, 'seed_panel_copy_browser.py'), dataDirectory, '--verify'], {
        cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
      });
      assert.equal(result.status, 0, `could not read the panel copy ledger: ${result.stderr}`);
      return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    };
    const after = ledger();
    assert.equal(after.quarantine.reason, fixture.quarantine.reason, 'rendering the quarantine panel changed the retained record');
    assert.equal(after.quarantine.raw_sha256, fixture.quarantine.raw_sha256, 'the quarantined payload changed during the pass');
    assert.equal(after.pairs, 2, 'the saved drafts the panel read are no longer two rows');
    assert.equal(after.snapshots, 1, 'reading the quarantine panel created or lost a usable snapshot');
    note(`ledger ${JSON.stringify({ quarantines: after.quarantine ? 1 : 0, pairs: after.pairs, snapshots: after.snapshots })}`);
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
