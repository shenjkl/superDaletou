const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const repo = path.resolve(__dirname, '..');
const chrome = [process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
  .filter(Boolean).find(file => fs.existsSync(file));
const python = process.env.DLT_PYTHON || path.join(repo, '.tmp', 'python312-full', 'python.exe');
const testRoot = process.env.DLT_BROWSER_TEST_ROOT;

test('draw review publication failure reports the failed recalculation, keeps the write honest and preserves the original records', {
  skip: !chrome || !testRoot || !fs.existsSync(python), timeout: 180000,
}, async () => {
  const root = path.resolve(testRoot);
  assert.ok(root.startsWith(path.resolve(repo, '.tmp') + path.sep), 'test files must remain under repository .tmp');
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, 'paper-publication-failure-chrome-'));
  const data = fs.mkdtempSync(path.join(root, 'paper-publication-failure-data-'));
  const dbPath = path.join(data, 'browser-test.sqlite3');
  const pythonPath = [path.join(repo, '.venv', 'Lib', 'site-packages'), repo, path.join(repo, 'tests')].join(';');
  const env = { ...process.env, PYTHONPATH: pythonPath, TEMP: path.join(repo, '.tmp', 'pytemp'), TMP: path.join(repo, '.tmp', 'pytemp') };
  let chromeProc, serverProc, pageSocket, browserSocket, serverLog = '';
  try {
    const seeded = spawnSync(python, [path.join(__dirname, 'seed_paper_publication_failure_browser.py'), dbPath],
      { cwd: repo, encoding: 'utf8', env });
    assert.equal(seeded.status, 0, `fixture seed failed: ${seeded.stderr}`);
    const [originalSnapshot, selectedSnapshot, originalGroup] = seeded.stdout.trim().split(/\s+/);
    assert.ok(originalSnapshot && selectedSnapshot && originalGroup, `bad seed output: ${seeded.stdout}`);
    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer(); probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => { const value = probe.address().port; probe.close(e => e ? reject(e) : resolve(value)); });
    });
    serverProc = spawn(python, [path.join(__dirname, 'browser_local_server.py'), data, String(port)], {
      cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, DLT_BROWSER_TEST_PAPER_CLOCK_OFFSET_DAYS: '5' },
    });
    serverProc.stderr.setEncoding('utf8'); serverProc.stderr.on('data', x => { serverLog += x; });
    await new Promise((resolve, reject) => {
      let out = ''; const child = serverProc;
      const timer = setTimeout(() => reject(new Error(`server startup timed out: ${serverLog}`)), 30000);
      child.once('error', e => { clearTimeout(timer); reject(e); });
      child.stdout.on('data', chunk => { out += chunk; if (out.split(/\r?\n/)[0] === String(port)) { clearTimeout(timer); resolve(); } });
      child.once('exit', code => { if (code !== 0) { clearTimeout(timer); reject(new Error(`server exited ${code}: ${serverLog}`)); } });
    });
    const origin = `http://127.0.0.1:${port}`;
    chromeProc = spawn(chrome, ['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--no-first-run','--no-default-browser-check','--remote-debugging-port=0',`--user-data-dir=${profile}`,`${origin}/#data`],
    { windowsHide:true, stdio:'ignore' });
    const activePortFile = path.join(profile,'DevToolsActivePort'); let devtoolsPort;
    for (let i=0;i<300;i++) {
      if (chromeProc.exitCode!==null) throw new Error(`Chrome exited (${chromeProc.exitCode})`);
      if (fs.existsSync(activePortFile)) { devtoolsPort=Number(fs.readFileSync(activePortFile,'utf8').split(/\r?\n/)[0]); if(devtoolsPort>0)break; }
      await new Promise(r=>setTimeout(r,50));
    }
    assert.ok(devtoolsPort,'Chrome DevTools port missing');
    const connect = async url => {
      const socket=new WebSocket(url);
      await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('DevTools open timeout')),10000);
        socket.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
        socket.addEventListener('error',e=>{clearTimeout(timer);reject(e);},{once:true});});
      let id=1; const pending=new Map();
      socket.addEventListener('message',event=>{const m=JSON.parse(event.data);if(!m.id||!pending.has(m.id))return;const p=pending.get(m.id);pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);});
      socket.addEventListener('close',()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('DevTools closed'));}pending.clear();});
      return {socket,send:(method,params={})=>new Promise((resolve,reject)=>{const n=id++,timer=setTimeout(()=>{pending.delete(n);reject(new Error(`${method} timeout`));},15000);pending.set(n,{resolve,reject,timer});socket.send(JSON.stringify({id:n,method,params}));})};
    };
    const targets=await(await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    const page=targets.find(x=>x.type==='page'&&x.url===`${origin}/#data`); assert.ok(page?.webSocketDebuggerUrl);
    const c=await connect(page.webSocketDebuggerUrl); pageSocket=c.socket; await c.send('Runtime.enable');
    const evaluate=async expression=>{const r=await c.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.result?.exception?.description||r.exceptionDetails.text);return r.result.value;};
    let ready=false;for(let i=0;i<300;i++){try{ready=await evaluate("document.body?.dataset?.serverStatus==='verified'");}catch{ready=false;}if(ready)break;await new Promise(r=>setTimeout(r,100));}
    assert.equal(ready,true,`local app not ready: ${serverLog}`);
    await evaluate(`document.querySelector('[data-action="review-draw"][data-issue="26017"]')?.click()`);
    let formReady=false;for(let i=0;i<300;i++){formReady=await evaluate("Boolean(document.querySelector('#draw-review-form input[name=snapshot]'))");if(formReady)break;await new Promise(r=>setTimeout(r,100));}
    assert.equal(formReady,true,'conflict review form did not load');
    const form=await evaluate(`(()=>{const options=[...document.querySelectorAll('#draw-review-form input[name=snapshot]')];const selected=options.find(x=>x.value==='${selectedSnapshot}');if(!selected)throw Error('selected snapshot absent');selected.checked=true;document.querySelector('#draw-review-note').value='publication failure review';document.querySelector('#draw-review-form input[name=confirmed]').checked=true;return {valid:document.querySelector('#draw-review-form').checkValidity(),count:options.length}})()`);
    assert.equal(form.valid,true);assert.ok(form.count>=2);
    await evaluate("document.querySelector('#draw-review-form').requestSubmit()");
    let panel=null,retryEntry=false;
    for(let i=0;i<300;i++){
      panel=await evaluate(`(()=>{const x=document.getElementById('draw-review-outcomes');return x&&!x.hidden?x.textContent.trim():null})()`);
      retryEntry=await evaluate(`Boolean(document.querySelector('#draw-review-form [data-action="retry-draw-calculation"][data-issue="26017"]'))`);
      if(panel&&retryEntry)break;
      await new Promise(r=>setTimeout(r,100));
    }
    assert.ok(panel,`failed-recalculation outcome panel never reported the error: ${serverLog}`);
    assert.ok(retryEntry,'the product never offered a manual retry for the failed recalculation');
    assert.ok(panel.includes('复核已留存。'),'the panel must honestly state the resolution was retained');
    assert.ok(panel.includes('提交时的实验复算结果如下：'),'the panel must list per-experiment recalculation results');
    assert.ok(panel.includes('exp：复算失败 / unexpected recalculation error: injected'),
      `expected the injected publication failure to surface verbatim, got: ${panel}`);
    assert.ok(!panel.includes('已计算'),'the panel must not claim the recalculation succeeded');
    assert.ok(!panel.includes('仍被阻断'),'the failure must not be softened into a blocked status');
    assert.ok(!panel.includes('（失败记录未能保存）'),'the failure record was stored, so the unsaved-record clause must stay absent');
    const verified=await evaluate("document.body.dataset.serverStatus==='verified'");
    assert.equal(verified,true,'a handled publication failure must not demote the server connection');
    let journal=null;
    for(let i=0;i<200;i++){journal=await evaluate(`new Promise((resolve,reject)=>{const r=indexedDB.open('dlt-paper-write-journal',1);r.onerror=()=>reject(r.error);r.onsuccess=()=>{const d=r.result,t=d.transaction('writes','readonly'),q=t.objectStore('writes').getAll();q.onsuccess=()=>{d.close();resolve(q.result)};q.onerror=()=>reject(q.error)}})`);if(journal.some(x=>x.operation==='draw_resolve'&&x.phase==='accepted'))break;await new Promise(r=>setTimeout(r,100));}
    const write=journal.find(x=>x.operation==='draw_resolve');
    assert.equal(write?.phase,'accepted','the draw resolve write never reached its accepted phase');
    const status=await evaluate(`fetch('/api/paper-results/write-status?request_key=${write.request_key}&operation=draw_resolve&request_sha256=${write.request_sha256}',{credentials:'same-origin'}).then(r=>r.json())`);
    assert.equal(status.write.request.snapshot_id,selectedSnapshot,JSON.stringify(status.write.request));
    assert.equal(status.write.result.recalculations.exp.status,'error',JSON.stringify(status.write.result));
    assert.equal(status.write.result.recalculations.exp.reason,'unexpected recalculation error: injected',JSON.stringify(status.write.result));
    assert.equal(status.write.result.recalculations.exp.recorded,true,'the stored write must retain the recorded failure for later retry');
    const history=await evaluate("fetch('/api/experiment-history?key=exp',{credentials:'same-origin'}).then(r=>r.json())");
    assert.equal(history.history.publications.length,1,`a failed publication must not append history: ${JSON.stringify(history.history.publications.map(x=>x.group_id))}`);
    assert.equal(history.history.publications[0].group_id,originalGroup,'the original publication must survive untouched');
    assert.ok(history.history.publications[0].result,'the original group content must remain readable');
    assert.equal(history.history.current.status,'review_required',JSON.stringify(history.history.current));
    assert.equal(history.history.current.reason,'reviewed correction awaits recalculation',JSON.stringify(history.history.current));
    const version=await(await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();const bc=await connect(version.webSocketDebuggerUrl);browserSocket=bc.socket;await bc.send('Browser.close');
    await new Promise(resolve=>{const timer=setTimeout(()=>{if(chromeProc.exitCode===null)chromeProc.kill();resolve();},8000);chromeProc.once('exit',()=>{clearTimeout(timer);resolve();});});
  } finally {
    try{pageSocket?.close();}catch{}try{browserSocket?.close();}catch{}
    for(const child of [chromeProc,serverProc])if(child&&child.exitCode===null){child.kill();await new Promise(r=>{const timer=setTimeout(r,3000);child.once('exit',()=>{clearTimeout(timer);r();});});}
    for(const target of [profile,data]){const abs=path.resolve(target);assert.ok(abs.startsWith(root+path.sep),'refuse cleanup outside .tmp');fs.rmSync(abs,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
  }
});
