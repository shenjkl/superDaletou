const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

// AC64: when a source behind a finished fixed evaluation turns out to have an
// unresolved conflict, the page must not promote that record to the currently
// valid descriptive grade. The seeder builds two finished evaluations on the
// same backtest page — one whose targets stay clean (local_descriptive) and
// one whose target draw is re-imported with conflicting numbers (the reader
// withdraws it to review_required while preserving the report). The browser
// pass then compares the two cards: the clean one holds the green "评估已完成"
// grade and the honest descriptive disclosure, while the conflicted one keeps
// the amber grade, renders the withdrawal notice verbatim with the real
// reason, and folds the historical report behind "查看历史结果" so it is not
// presented as a currently valid result.
const repository = path.resolve(__dirname, '..');
const browser = [
  process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean).find(candidate => fs.existsSync(candidate));
const python = process.env.DLT_PYTHON || path.join(repository, '.venv', 'Scripts', 'python.exe');
const tempRoot = process.env.DLT_BROWSER_TEST_ROOT;

const REVIEW_NOTICE = '结果或依赖需要复核，以下为历史结果，不作为当前有效结果。';
const DESCRIPTIVE_DISCLOSURE = '以下为固定方法后的历史描述结果；来源、时点和独立性均未独立验证；不提供跨期推断区间，也不自动给出采用结论。';
const HISTORY_TOGGLE = '查看历史结果';
const PAIRED_MEAN = '期均配对差额';
const COMPLETED_LABEL = '评估已完成';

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

test('real Chrome keeps the conflicted fixed evaluation out of the valid grade (AC64)', {
  skip: !browser || !tempRoot || !fs.existsSync(python),
  timeout: 420000,
}, async () => {
  const root = path.resolve(tempRoot);
  const allowed = path.resolve(repository, '.tmp');
  assert.ok(root.startsWith(allowed + path.sep), 'browser test directory must be inside repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const breadcrumb = path.join(root, 'fixed-review-last-error.txt');
  try { fs.rmSync(breadcrumb, { force: true }); } catch { /* stale breadcrumb */ }
  const profile = fs.mkdtempSync(path.join(root, 'fixed-review-chrome-'));
  const dataDirectory = fs.mkdtempSync(path.join(root, 'fixed-review-data-'));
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
    const seeded = spawnSync(python, [path.join(__dirname, 'seed_fixed_review_browser.py'), dataDirectory], {
      cwd: repository, encoding: 'utf8', windowsHide: true, env: seedEnv,
    });
    if (seeded.status !== 0) fs.writeFileSync(breadcrumb, `seed database\n${seeded.stdout}\n${seeded.stderr}`);
    assert.equal(seeded.status, 0, `could not seed the fixed-review database: ${seeded.stderr}`);
    const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(fixture.clean_grade, 'local_descriptive', 'the clean reservation lost its grade in the fixture');
    assert.ok(fixture.review_reason, 'the review reason was lost in the fixture');
    note(`fixture clean ${fixture.clean_reservation.slice(0, 8)} review ${fixture.review_reservation.slice(0, 8)} reason ${fixture.review_reason}`);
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
      `--user-data-dir=${profile}`, `${origin}/#backtest`], { windowsHide: true, stdio: 'ignore' });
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
    const page = targets.find(target => target.type === 'page' && target.url === `${origin}/#backtest`);
    assert.ok(page?.webSocketDebuggerUrl, 'the connected backtest page target was not found');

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

    mark('reservation cards rendered');
    await waitFor('the connected backtest page',
      "document.readyState==='complete'&&Boolean(document.body)"
      + "&&document.body.dataset.serverStatus==='verified'&&Boolean(document.querySelector('#holdout-reservations'))");
    await waitFor('both reservation cards to render',
      "document.querySelector('#holdout-reservations')?.textContent.includes('26122—26123 期')"
      + "&&document.querySelector('#holdout-reservations')?.textContent.includes('26105—26106 期')");

    mark('grade comparison between the two cards');
    const cards = await evaluate(`(() => {
      const root=document.querySelector('#holdout-reservations');
      const rows=[...root.querySelectorAll('.section-space')];
      return rows;})()`).catch(() => null);
    const cardState = await evaluate(`(() => {
      const root=document.querySelector('#holdout-reservations');
      const rows=[...root.querySelectorAll('.section-space')];
      const describe=(row,label)=>{const tagRow=row.closest('.section-space');
        const tag=tagRow?.querySelector('.tag');
        return {range:label,tagText:tag?.textContent.trim()||'',tagClass:tag?.className||'',
          text:tagRow?.textContent.replace(/\\s+/g,' ').trim().slice(0,160)||''};};
      const review=rows.find(row=>row.textContent.includes('26122—26123'));
      const clean=rows.find(row=>row.textContent.includes('26105—26106'));
      if(!review||!clean)return null;
      return {review:describe(review,'26122—26123'),clean:describe(clean,'26105—26106')};})()`);
    assert.ok(cardState, 'the two reservation cards were not found in the panel');
    note(`review tag ${cardState.review.tagClass} clean tag ${cardState.clean.tagClass}`);
    assert.equal(cardState.review.tagText, COMPLETED_LABEL, 'the conflicted card must still state the evaluation completed');
    assert.ok(cardState.review.tagClass.includes('amber'), `the conflicted card must keep the amber grade: ${cardState.review.tagClass}`);
    assert.ok(!cardState.review.tagClass.includes('green'), `the conflicted card must not promote to the valid grade: ${cardState.review.tagClass}`);
    assert.equal(cardState.clean.tagText, COMPLETED_LABEL, 'the clean card must state the evaluation completed');
    assert.ok(cardState.clean.tagClass.includes('green'), `the clean card must hold the valid grade: ${cardState.clean.tagClass}`);

    mark('review-required disclosure');
    await readCopy(evaluateJson, '#holdout-reservations', REVIEW_NOTICE, 'AC64 review withdrawal notice');
    await readCopy(evaluateJson, '#holdout-reservations', `原因：${fixture.review_reason}`, 'AC64 real conflict reason');
    const reviewFold = await evaluateJson(`(() => {
      const root=document.querySelector('#holdout-reservations');
      const rows=[...root.querySelectorAll('.section-space')];
      const review=rows.find(row=>row.textContent.includes('26122—26123'));
      const details=[...review.querySelectorAll('details')];
      const history=details.find(d=>d.textContent.includes('${HISTORY_TOGGLE}'));
      return JSON.stringify({hasHistoryFold:Boolean(history),historyOpen:history?history.open:null,
        historyInMain:review.querySelector('.section-subtext+.table-wrap, .section-space .table-wrap')?.textContent||'',
        directTable:review.querySelector('.table-wrap')?.parentElement?.className||'none',
        pairedMeanInReview:review.textContent.includes('${PAIRED_MEAN}'),
        descriptiveCopyInReview:review.textContent.includes('以下为固定方法后的历史描述结果')});})()`);
    assert.equal(reviewFold.hasHistoryFold, true, 'the historical report must fold behind 查看历史结果');
    assert.equal(reviewFold.historyOpen, false, 'the historical fold must stay closed by default');
    assert.equal(reviewFold.descriptiveCopyInReview, false,
      'the conflicted card must not carry the valid descriptive disclosure');
    await readCopy(evaluateJson, '#holdout-reservations', HISTORY_TOGGLE, 'AC64 history fold control');

    mark('clean comparison card');
    await readCopy(evaluateJson, '#holdout-reservations', DESCRIPTIVE_DISCLOSURE, 'AC64 descriptive disclosure copy');
    const cleanCard = await evaluateJson(`(() => {
      const root=document.querySelector('#holdout-reservations');
      const rows=[...root.querySelectorAll('.section-space')];
      const clean=rows.find(row=>row.textContent.includes('26105—26106'));
      return JSON.stringify({pairedMeanInClean:clean.textContent.includes('${PAIRED_MEAN}'),
        reviewNoticeInClean:clean.textContent.includes('${REVIEW_NOTICE}')});})()`);
    assert.equal(cleanCard.pairedMeanInClean, true, 'the clean card must still render its descriptive table');
    assert.equal(cleanCard.reviewNoticeInClean, false, 'the clean card must not show the withdrawal notice');

    note(`review reason rendered: ${fixture.review_reason}`);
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
