// Memory doubles for IndexedDB and the local declaration endpoints; the real storage engine, the wire, and the
// Python-side digest equality stay covered only by the browser and Python suites.
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash,webcrypto}=require('node:crypto');
const {browserStore,coordinator}=require('../prototype/declaration-write-journal.js');

const ids=['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000004'];
const request={evaluation_key:'a'.repeat(64),kind:'historical',issue:'26122',reason:'本人回忆，没有原始台账'};
const clone=value=>structuredClone(value);
// the journal canonicalises keys itself, so the doubles use an independent form and an independent hash
const stable=value=>Array.isArray(value)?value.map(stable)
  :value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
const canonical=value=>JSON.stringify(stable(value));
const digest=value=>createHash('sha256').update(canonical(value),'utf8').digest('hex');
function http(status,message,extra={}){const error=Error(message);error.status=status;return Object.assign(error,extra);}

function fakeIndexedDB({durability='strict'}={}){
  const databases=new Map();
  function cells(storeName){const db=databases.values().next().value;return db?.objects.get(storeName)?.data??new Map();}
  function fail(tx){if(tx.error===null)tx.error=Error('本机声明暂存事务失败');if(tx.onerror)tx.onerror();if(tx.onabort)tx.onabort();}
  function run(tx,work){
    const req={result:undefined,error:null,onsuccess:null,onerror:null};
    queueMicrotask(()=>{
      if(tx.aborted){fail(tx);return;}
      try{work(req);}catch(error){tx.error=error;tx.aborted=true;fail(tx);return;}
      if(tx.aborted){fail(tx);return;}
      if(req.onsuccess)req.onsuccess();
      if(tx.oncomplete)tx.oncomplete();
    });
    return req;
  }
  function makeDb(){
    const objects=new Map();
    const db={objects,close(){},
      createObjectStore(name,options){objects.set(name,{keyPath:options.keyPath,data:new Map()});return {name};},
      transaction(name){
        const table=objects.get(name);
        const objectStore={
          add:entry=>run(tx,()=>{if(table.data.has(entry[table.keyPath]))throw Error('本机已存在同一事件标识');
            table.data.set(entry[table.keyPath],clone(entry));}),
          put:entry=>run(tx,()=>table.data.set(entry[table.keyPath],clone(entry))),
          delete:key=>run(tx,()=>table.data.delete(key)),
          get:key=>run(tx,req=>{if(table.data.has(key))req.result=clone(table.data.get(key));}),
          getAll:()=>run(tx,req=>{req.result=[...table.data.values()].map(clone);})
        };
        const tx={durability,aborted:false,error:null,oncomplete:null,onabort:null,onerror:null,
          abort(){tx.aborted=true;},objectStore(){return objectStore;}};
        return tx;
      }};
    return db;
  }
  return {databases,cells,
    open(name){
      const req={result:null,error:null,onupgradeneeded:null,onsuccess:null,onerror:null,onblocked:null};
      queueMicrotask(()=>{
        const fresh=!databases.has(name);if(fresh)databases.set(name,makeDb());
        req.result=databases.get(name);
        if(fresh&&req.onupgradeneeded)req.onupgradeneeded();
        if(req.onsuccess)req.onsuccess();
      });
      return req;
    }};
}

function failedIndexedDB(message){
  return {open(){
    const req={result:null,error:Error(message),onupgradeneeded:null,onsuccess:null,onerror:null,onblocked:null};
    queueMicrotask(()=>{if(req.onerror)req.onerror();});
    return req;
  }};
}

function fakeLocks(busy=new Set()){
  return {busy,request:async(name,_options,callback)=>{
    if(busy.has(name))return callback(null);
    busy.add(name);try{return await callback({name});}finally{busy.delete(name);}
  }};
}

// mirrors dlt/custom_origin.py: the write digest is recomputed from the received body, a taken fence answers 409 with
// the fenced write, and a refused request surfaces as an HTTP error carrying its status.
function server(){
  const declarations=new Map(),fences=new Map(),retries=new Map(),calls=[];let mode='success';
  function normalize(body){
    const {evaluation_key:evaluationKey,kind,issue,reason,confirmed}=body;
    if(typeof evaluationKey!=='string'||!evaluationKey.trim()||evaluationKey.length>128
      ||!['synthetic','historical'].includes(kind)||confirmed!==true
      ||typeof reason!=='string'||!reason.trim()||reason.trim().length>1000
      ||(kind==='synthetic'&&issue!==null)
      ||(kind==='historical'&&(typeof issue!=='string'||!/^\d{5}$/.test(issue))))
      throw http(400,'请填写来源、说明和确认；历史来源需五位期号');
    return {evaluation_key:evaluationKey,kind,issue:kind==='historical'?issue:null,reason:reason.trim(),confirmed:true};
  }
  function stateOf(eventId,retryOf,bodyRequest){
    const sha256=digest(bodyRequest);
    if(declarations.has(eventId)){
      const saved=declarations.get(eventId);
      if(canonical(saved.request)!==canonical(bodyRequest))throw http(400,'请求标识已用于不同声明');
      return {status:'accepted',event_id:eventId,request_sha256:sha256,record:saved.record};
    }
    if(fences.has(eventId)){
      const fence=fences.get(eventId);
      if(fence.request_sha256!==sha256||canonical(fence.request)!==canonical(bodyRequest))throw http(400,'请求标识已用于不同封止内容');
      return {status:'fenced',event_id:eventId,request_sha256:sha256,retry_of:retryOf};
    }
    return {status:'unknown',event_id:eventId,request_sha256:sha256,retry_of:retryOf};
  }
  function checkRetry(eventId,bodyRequest,retryOf){
    const raw=canonical(bodyRequest),sha256=digest(bodyRequest);
    if(retryOf===null||retryOf===undefined){
      if(retries.has(eventId))throw http(400,'该请求必须继续使用已保存的关联重试');return;
    }
    if(retryOf===eventId)throw http(400,'来源声明不能关联自身重试');
    const fence=fences.get(retryOf);
    if(!fence||fence.request_sha256!==sha256||canonical(fence.request)!==raw)throw http(400,'关联重试必须指向同内容且已封止的来源声明');
    if([...retries.values()].some(item=>item.retry_of===retryOf&&item.event_id!==eventId))
      throw http(400,'原来源声明请求已有直接重试，请先核对该重试');
    retries.set(eventId,{event_id:eventId,retry_of:retryOf,request_sha256:sha256,request_json:raw});
  }
  return {declarations,fences,retries,calls,set mode(value){mode=value;},
    async submit(body){
      const eventId=body.event_id,bodyRequest=normalize(body),retryOf=body.retry_of??null;
      // a request refused before it left the machine never reaches the wire, so it is not counted as a call
      if(mode==='not-sent'){const error=http(400,'本机服务尚未完成连接核验，请稍后重试；请求未发送。');error.notSent=true;throw error;}
      calls.push(['submit',clone(body)]);
      const current=stateOf(eventId,retryOf,bodyRequest);
      if(current.status==='accepted')return {declaration:current.record,write:current};
      if(current.status==='fenced')throw http(409,'该来源声明请求已封止，迟到请求不能保存',{write:current});
      if(mode==='send-lost-before')throw Error('网络中断，请求可能未到达服务端');
      checkRetry(eventId,bodyRequest,retryOf);
      const record={version:'custom-origin-v1',event_id:eventId,...bodyRequest,created_at:'now',
        assurance:'user_declared_not_verified'};
      declarations.set(eventId,{request:bodyRequest,record});
      if(mode==='send-lost-after'){mode='success';throw Error('服务端已保存但响应丢失');}
      return {declaration:record,write:{status:'accepted',event_id:eventId,request_sha256:digest(bodyRequest),record}};
    },
    async fence(body){calls.push(['fence',clone(body)]);
      const eventId=body.event_id,bodyRequest=normalize(body),sha256=digest(bodyRequest),retryOf=body.retry_of??null;
      if(body.request_sha256!==sha256)throw http(400,'来源声明请求摘要不匹配');
      const current=stateOf(eventId,retryOf,bodyRequest);
      if(current.status==='accepted')return {write:current};
      if(current.status==='fenced')throw http(409,'来源声明请求已封止，迟到提交将被拒绝',{write:current});
      checkRetry(eventId,bodyRequest,retryOf);
      fences.set(eventId,{event_id:eventId,request_sha256:sha256,request:bodyRequest});
      throw http(409,'来源声明请求已封止，迟到提交将被拒绝',
        {write:{status:'fenced',event_id:eventId,request_sha256:sha256,retry_of:retryOf}});
    },
    async status(eventId,requestSha){calls.push(['status',eventId,requestSha]);
      try{
        if(declarations.has(eventId)){
          const saved=declarations.get(eventId);
          if(digest(saved.request)!==requestSha)throw Error('请求摘要与已保存来源声明不匹配');
          return {status:'accepted',event_id:eventId,request_sha256:requestSha,record:saved.record};
        }
        if(fences.has(eventId)){
          const fence=fences.get(eventId);
          if(fence.request_sha256!==requestSha)throw Error('封止请求摘要不匹配');
          return {status:'fenced',event_id:eventId,request_sha256:requestSha};
        }
        return {status:'unknown',event_id:eventId,request_sha256:requestSha};
      }catch{throw http(409,'来源声明请求状态无法核验');}
    }};
}

function setup(options={}){
  const indexedDB=fakeIndexedDB(options),store=browserStore(indexedDB),locks=fakeLocks(),api=server();let cursor=0;
  const create=()=>coordinator({store,locks,api,uuid:()=>ids[cursor++],cryptoApi:webcrypto});
  // a second tab shares the origin's lock manager and the same local database
  const second=()=>coordinator({store:browserStore(indexedDB),locks:fakeLocks(locks.busy),api,
    uuid:()=>ids[cursor++],cryptoApi:webcrypto});
  return {indexedDB,store,locks,api,create,second,journal:create()};
}

test('the identifier and the whole declaration are stored before the request leaves',async()=>{
  const {journal,store,api}=setup();
  const result=await journal.begin({...request,reason:request.reason+'   '});
  assert.equal(result.phase,'accepted');assert.equal(result.event_id,ids[0]);
  assert.deepEqual(api.calls.map(x=>x[0]),['submit']);
  const body=api.calls[0][1];
  // only business fields plus the journal-owned identity travel; the digest is sent only with a fence
  assert.deepEqual({...body},{...request,confirmed:true,event_id:ids[0],retry_of:null});
  assert.equal(Object.hasOwn(body,'request_sha256'),false);
  const stored=await store.get(ids[0]);
  assert.equal(stored.request.reason,request.reason);
  // the accepted write echoes the digest the server recomputed, so a reordered copy has to hash the same
  assert.equal(stored.request_sha256,digest({confirmed:true,reason:request.reason,kind:'historical',issue:'26122',
    evaluation_key:request.evaluation_key}));
  await journal.dismiss(ids[0]);
  assert.equal((await store.list()).length,0);
});

test('a lost response keeps the original identifier and continuing resends the same request',async()=>{
  const {journal,store,api,create}=setup();api.mode='send-lost-before';
  await assert.rejects(journal.begin(request),/网络中断/);
  const [pending]=await store.list();
  assert.equal(pending.phase,'submitted');assert.equal(pending.event_id,ids[0]);
  assert.equal(api.declarations.size,0);
  // a reload builds a new coordinator over the same local storage, so the pending row has to survive it
  api.mode='success';
  const resumed=await create().continueOriginal(pending.event_id);
  assert.equal(resumed.phase,'accepted');assert.equal(resumed.event_id,ids[0]);
  assert.deepEqual(api.calls.map(x=>x[0]),['submit','status','submit']);
  assert.deepEqual(api.calls[2][1],api.calls[0][1]);
  assert.equal(api.declarations.size,1);
  // the same content on the same machine may never open a second declaration
  const again=await create().begin(request);
  assert.equal(again.phase,'accepted');assert.equal(again.event_id,ids[0]);
  assert.equal(api.calls.filter(x=>x[0]==='submit').length,2);
  assert.equal((await store.list()).length,1);
});

test('a declaration the server already saved is recovered by querying the original identifier',async()=>{
  const {journal,store,api}=setup();api.mode='send-lost-after';
  await assert.rejects(journal.begin(request),/响应丢失/);
  const [pending]=await store.list();
  assert.equal(pending.phase,'submitted');assert.equal(api.declarations.size,1);
  const checked=await journal.check(pending.event_id);
  assert.equal(checked.phase,'accepted');
  assert.equal((await store.get(pending.event_id)).phase,'accepted');
  await journal.dismiss(pending.event_id);
  assert.equal((await store.list()).length,0);
});

test('a request blocked before sending keeps its identifier for the retry',async()=>{
  const {journal,store,api}=setup();api.mode='not-sent';
  await assert.rejects(journal.begin(request),/连接核验/);
  const [entry]=await store.list();
  assert.equal(entry.phase,'submitted');assert.equal(entry.submission_state,'not_sent');
  assert.match(entry.error,/请求未发送/);
  assert.equal(api.calls.length,0);
  api.mode='success';
  const resumed=await journal.continueOriginal(entry.event_id);
  assert.equal(resumed.phase,'accepted');assert.equal(resumed.event_id,entry.event_id);
  assert.equal(resumed.submission_state,null);
  assert.equal(api.declarations.size,1);
});

test('a fenced declaration retries once with identical content linked to the original',async()=>{
  const {journal,store,api}=setup();api.mode='send-lost-before';
  await assert.rejects(journal.begin(request),/网络中断/);
  const [original]=await store.list();
  assert.equal((await journal.check(original.event_id)).phase,'submitted');
  const fenced=await journal.fence(original.event_id);
  assert.equal(fenced.phase,'fenced');assert.equal(api.fences.size,1);assert.equal(api.declarations.size,0);
  await assert.rejects(journal.continueOriginal(original.event_id),/不能继续提交/);
  api.mode='success';
  const retry=await journal.retry(original.event_id);
  assert.equal(retry.phase,'accepted');assert.equal(retry.event_id,ids[1]);assert.equal(retry.retry_of,ids[0]);
  assert.deepEqual({...retry.request},{...original.request});
  assert.equal(retry.request_sha256,original.request_sha256);
  assert.equal(api.retries.get(ids[1]).retry_of,ids[0]);
  assert.deepEqual(api.calls.filter(x=>x[0]==='submit').at(-1)[1],{...original.request,event_id:ids[1],retry_of:ids[0]});
  assert.equal(api.declarations.size,1);
  // one fence allows exactly one direct retry, and the refused attempt stays visible instead of vanishing
  await assert.rejects(journal.retry(original.event_id),/已有直接重试/);
  const rejected=(await store.list()).find(x=>x.event_id===ids[2]);
  assert.equal(rejected.phase,'rejected');assert.match(rejected.error,/已有直接重试/);
});

test('a retry may never reuse the identifier of the declaration it replaces',async()=>{
  const {journal,store,api}=setup();api.mode='send-lost-before';
  await assert.rejects(journal.begin(request),/网络中断/);
  assert.equal((await journal.fence(ids[0])).phase,'fenced');
  const writes=()=>api.calls.filter(x=>x[0]==='submit'||x[0]==='fence').length;
  const before=writes();
  const reused=coordinator({store,locks:fakeLocks(),api,uuid:()=>ids[0],cryptoApi:webcrypto});
  await assert.rejects(reused.retry(ids[0]),/请求标识无效/);
  assert.equal(writes(),before);
  assert.deepEqual((await store.list()).map(x=>x.event_id),[ids[0]]);
});

test('a declaration the server already saved is never reported as fenced',async()=>{
  const {journal,store,api}=setup();api.mode='send-lost-after';
  await assert.rejects(journal.begin(request),/响应丢失/);
  const [pending]=await store.list();
  assert.equal(api.declarations.size,1);
  const result=await journal.fence(pending.event_id);
  assert.equal(result.phase,'accepted');assert.equal(api.fences.size,0);
  assert.equal((await store.get(pending.event_id)).phase,'accepted');
});

test('a submit that lands after the fence is refused and reported as fenced',async()=>{
  const {journal,store,api}=setup();
  let release,entered,gated=false;
  const wait=new Promise(resolve=>{release=resolve;}),reached=new Promise(resolve=>{entered=resolve;});
  const submit=api.submit.bind(api);
  api.submit=async body=>{if(!gated){gated=true;entered();await wait;}return submit(body);};
  const inFlight=journal.begin(request);
  await reached;
  // the user fences while the original request is still on the wire
  assert.equal((await journal.fence(ids[0])).phase,'fenced');
  release();
  const result=await inFlight;
  assert.equal(result.phase,'fenced');assert.equal(result.event_id,ids[0]);
  assert.equal(api.declarations.size,0);
  assert.equal((await store.get(ids[0])).phase,'fenced');
});

test('a local copy whose content no longer matches its digest is neither accepted nor fenceable',async()=>{
  const {journal,store,api,indexedDB}=setup();api.mode='send-lost-before';
  await assert.rejects(journal.begin(request),/网络中断/);
  api.mode='success';
  const stored=await store.get(ids[0]);
  indexedDB.cells('writes').set(ids[0],{...stored,request:{...stored.request,reason:'后来改的说明'}});
  await assert.rejects(journal.fence(ids[0]),/摘要不匹配/);
  assert.equal((await store.get(ids[0])).phase,'submitted');
  await assert.rejects(journal.continueOriginal(ids[0]),/无法核验，请查询原请求/);
  assert.equal((await store.get(ids[0])).phase,'submitted');
  // the server did save the body it received, so the local copy must stay pending instead of claiming success
  assert.equal(api.declarations.size,1);
  await assert.rejects(journal.check(ids[0]),/状态无法核验/);
});

test('a damaged local declaration is neither sent nor silently removed',async()=>{
  const {journal,api,indexedDB}=setup();
  await journal.list();
  const base={version:1,event_id:ids[0],retry_of:null,phase:'submitted',created_at:'now',error:null,
    request_sha256:'f'.repeat(64),
    request:{evaluation_key:'a'.repeat(64),kind:'historical',issue:'26122',reason:'本人回忆',confirmed:true}};
  const damaged=[['版本无效',{version:2}],['事件标识无效',{event_id:'not-a-uuid'}],['摘要无效',{request_sha256:'abc'}],
    ['阶段无效',{phase:'committed'}],['缺少确认',{request:{...base.request,confirmed:false}}],
    ['多余字段',{request:{...base.request,note:'临时字段'}}],
    ['假设值带期号',{request:{...base.request,kind:'synthetic',issue:'26122'}}],
    ['历史期号无效',{request:{...base.request,issue:'2612'}}],
    ['说明超长',{request:{...base.request,reason:'说'.repeat(1001)}}],
    ['关联重试标识无效',{retry_of:'nope'}]];
  for(const [label,patch] of damaged){
    indexedDB.cells('writes').set(base.event_id,{...base,...patch});
    await assert.rejects(journal.list(),/无法核验/,label);
    await assert.rejects(journal.check(base.event_id),/无法核验/,label);
    await assert.rejects(journal.dismiss(base.event_id),/无法核验/,label);
    await assert.rejects(journal.retry(base.event_id),/无法核验/,label);
  }
  assert.equal(api.calls.length,0);
  assert.equal(indexedDB.cells('writes').size,1);
});

test('a second page cannot start a duplicate declaration while one is in flight',async()=>{
  const {journal,store,api,second}=setup();
  let release,entered,gated=false;
  const wait=new Promise(resolve=>{release=resolve;}),reached=new Promise(resolve=>{entered=resolve;});
  const submit=api.submit.bind(api);
  api.submit=async body=>{if(!gated){gated=true;entered();await wait;}return submit(body);};
  const first=journal.begin(request);
  await reached;
  const other=second();
  await assert.rejects(other.begin(request),/其他页面核对/);
  assert.equal(api.declarations.size,0);
  release();
  assert.equal((await first).phase,'accepted');
  // once the first page is done the same content resolves to the stored declaration instead of a second write
  const after=await other.begin(request);
  assert.equal(after.phase,'accepted');assert.equal(after.event_id,ids[0]);
  assert.equal(api.calls.filter(x=>x[0]==='submit').length,1);
  assert.equal(api.declarations.size,1);
  assert.equal((await store.list()).length,1);
});

test('the request is never sent when storage or cross-page protection is missing',async()=>{
  const {api,indexedDB}=setup();
  const unprotected=coordinator({store:browserStore(indexedDB),locks:null,api,uuid:()=>ids[0],cryptoApi:webcrypto});
  await assert.rejects(unprotected.begin(request),/跨页面声明写入保护/);
  assert.equal(api.calls.length,0);assert.equal(indexedDB.cells('writes').size,0);
  const unusable=coordinator({store:browserStore(failedIndexedDB('本机声明暂存打开失败')),locks:fakeLocks(),api,
    uuid:()=>ids[0],cryptoApi:webcrypto});
  await assert.rejects(unusable.begin(request),/声明暂存打开失败/);
  assert.equal(api.calls.length,0);
});

test('storage without strict durability refuses the write before anything is sent',async()=>{
  const {journal,api,indexedDB}=setup({durability:'relaxed'});
  await assert.rejects(journal.begin(request),/可靠的本机持久写入/);
  assert.equal(api.calls.length,0);assert.equal(indexedDB.cells('writes').size,0);
});

test('a saved declaration cannot be cleaned against a different database',async()=>{
  const {journal,store}=setup();
  const saved=await journal.begin(request);
  const other=coordinator({store,locks:fakeLocks(),api:server(),uuid:()=>ids[1],cryptoApi:webcrypto});
  await assert.rejects(other.dismiss(saved.event_id),/与本机结果不符/);
  assert.equal((await store.list()).length,1);
  assert.equal((await store.get(saved.event_id)).phase,'accepted');
});

test('later edits to the form object cannot change the stored snapshot',async()=>{
  const {journal,store,api}=setup();
  let release,entered,gated=false;
  const wait=new Promise(resolve=>{release=resolve;}),reached=new Promise(resolve=>{entered=resolve;});
  const list=store.list.bind(store);
  store.list=async()=>{const rows=await list();if(!gated){gated=true;entered();await wait;}return rows;};
  const changing={...request};
  const pending=journal.begin(changing);
  await reached;
  changing.reason='后来改的说明';release();
  const result=await pending;
  assert.equal(result.phase,'accepted');
  assert.equal((await store.get(result.event_id)).request.reason,request.reason);
  assert.equal(api.calls[0][1].reason,request.reason);
});
