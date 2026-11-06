(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.RollingPlanWriteJournal=api;
})(globalThis,function(){
  'use strict';
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function copy(value){return JSON.parse(JSON.stringify(value));}
  function stable(value){if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));return value;}
  function browserStore(indexedDB){
    if(!indexedDB)throw new Error('本机待确认存储不可用，未发送请求');let opening;
    function open(){if(!opening)opening=new Promise((resolve,reject)=>{let abandoned=false;const r=indexedDB.open('dlt-rolling-plan-write-journal',1);
      r.onupgradeneeded=()=>r.result.createObjectStore('writes',{keyPath:'request_key'});
      r.onsuccess=()=>{if(abandoned){r.result.close();return;}r.result.onversionchange=()=>{r.result.close();opening=null;};resolve(r.result);};
      r.onerror=()=>{opening=null;reject(r.error||new Error('本机待确认存储打开失败'));};
      r.onblocked=()=>{abandoned=true;opening=null;reject(new Error('本机待确认存储被其他页面阻塞'));};});return opening;}
    async function tx(mode,work){const db=await open();return new Promise((resolve,reject)=>{const t=mode==='readwrite'?db.transaction('writes',mode,{durability:'strict'}):db.transaction('writes',mode);let result;
      t.oncomplete=()=>resolve(result);t.onabort=t.onerror=()=>reject(t.error||new Error('本机待确认存储操作失败'));
      if(mode==='readwrite'&&t.durability!=='strict'){t.abort();reject(new Error('浏览器不支持可靠的本机持久写入，未发送请求'));return;}
      try{work(t.objectStore('writes'),v=>result=v);}catch(e){t.abort();reject(e);}});}
    return {add:x=>tx('readwrite',s=>s.add(x)),put:x=>tx('readwrite',s=>s.put(x)),get:k=>tx('readonly',(s,d)=>{const r=s.get(k);r.onsuccess=()=>d(r.result||null);}),remove:k=>tx('readwrite',s=>s.delete(k)),list:()=>tx('readonly',(s,d)=>{const r=s.getAll();r.onsuccess=()=>d(r.result);})};
  }
  function coordinator({store,locks,api,uuid:makeUuid}){
    if(!store||!api||typeof makeUuid!=='function')throw new Error('滚动训练计划写入协调器配置无效');
    async function locked(key,work){if(!locks?.request)throw new Error('浏览器不支持跨页面写入保护，未发送请求');return locks.request('dlt-rolling-plan-write:'+key,{ifAvailable:true},lock=>{if(!lock)throw new Error('该计划正在其他页面核对，请稍后重试');return work();});}
    function valid(x){if(!x||x.version!==1||!uuid.test(x.request_key||'')||!['create','cancel','retry','registration_create','registration_cancel','registration_retry','static_create','static_cancel','static_retry'].includes(x.operation)||!x.request||typeof x.request!=='object'||!['submitted','accepted','fenced'].includes(x.phase)||(x.retry_of!=null&&!uuid.test(x.retry_of)))throw new Error('本机自动计划请求无法核验');return x;}
    async function read(x){const state=await api.status(x.request_key,x);if(!state||!['unknown','accepted','fenced'].includes(state.status))throw new Error('滚动训练计划请求状态无法核验');if(['accepted','fenced'].includes(state.status)&&(state.operation!==x.operation||state.request_key!==x.request_key||JSON.stringify(stable(state.request))!==JSON.stringify(stable(x.canonical_request))||(state.retry_of||null)!==(x.retry_of||null)))throw new Error('请求键对应内容不符，本机记录已保留');return state;}
    async function send(x){x={...x,phase:'submitted',submission_state:null};await store.put(x);try{const body={...copy(x.request),request_key:x.request_key,...(x.retry_of?{retry_of:x.retry_of}:{})};const result=await api.post(x.operation,body);if(result?.write?.request_key!==x.request_key||result.write.status!=='accepted'||result.write.operation!==x.operation)throw new Error('自动计划提交结果无法核验，请查询原请求');x={...x,phase:'accepted'};await store.put(x);return x;}catch(error){if(error.notSent===true){x={...x,submission_state:'not_sent'};await store.put(x);throw error;}if(error.write?.status==='fenced'){x={...x,phase:'fenced'};await store.put(x);}throw error;}}
    // The service stores these fields as datetime.astimezone(utc).isoformat(), which omits a zero
    // fraction; toISOString always writes .000, so that suffix has to go or the receipts never match.
    function stamp(value){const iso=new Date(value).toISOString();return (iso.endsWith('.000Z')?iso.slice(0,-5):iso.slice(0,-1))+'+00:00';}
    function normalize(operation,request){const value=copy(request);if(operation==='create'){value.start_at=stamp(value.start_at);delete value.confirmed;}if(operation==='registration_create'){value.internal_deadline=stamp(value.internal_deadline);delete value.confirmed;}if(operation==='static_create'){for(const k of ['start_at','internal_deadline'])value[k]=stamp(value[k]);delete value.confirmed;}return value;}
    return {browserStore,
      async fenceOriginal(key){const first=valid(await store.get(key));if(!first)throw new Error('本机找不到该自动计划请求');const objectKey=['create','static_create'].includes(first.operation)?first.request.series_key+':'+first.request.issue:first.operation==='registration_create'?first.request.training_plan_id:first.request.id;return locked(first.operation+':'+objectKey,async()=>{const x=valid(await store.get(key)),state=await read(x);if(state.status!=='unknown'){if(state.status==='accepted'){const done={...x,phase:'accepted'};await store.put(done);return done;}const done={...x,phase:'fenced'};await store.put(done);return done;}const write=await api.fence({request_key:x.request_key,operation:x.operation,request:x.canonical_request,...(x.retry_of?{retry_of:x.retry_of}:{})});if(!write||!['accepted','fenced'].includes(write.status)||write.request_key!==x.request_key||write.operation!==x.operation)throw new Error('封止结果无法核验');const done={...x,phase:write.status};await store.put(done);return done;});},
      async retryFenced(key){const original=valid(await store.get(key));if(!original||original.phase!=='fenced')throw new Error('只有已封止请求可以关联重试');const state=await read(original);if(state.status!=='fenced')throw new Error('服务端未确认请求已封止');return this.beginOperation(original.operation,original.request,{retryOf:original.request_key});},
      async begin(request){return this.beginOperation('create',request);},
      async beginOperation(operation,request,{retryOf=null}={}){if(!['create','cancel','retry','registration_create','registration_cancel','registration_retry','static_create','static_cancel','static_retry'].includes(operation))throw new Error('自动计划操作无效');const objectKey=['create','static_create'].includes(operation)?request.series_key+':'+request.issue:['registration_create'].includes(operation)?request.training_plan_id:request.id;return locked(operation+':'+objectKey,async()=>{const entries=(await store.list()).map(valid),existing=entries.find(x=>x.operation===operation&&JSON.stringify(stable(x.request))===JSON.stringify(stable(request))&&(x.retry_of||null)===(retryOf||null));if(existing){const state=await read(existing);if(state.status==='accepted'){const done={...existing,phase:'accepted'};await store.put(done);return done;}if(state.status==='fenced')throw new Error('该请求已封止，请查询原记录');return send(existing);}const entry={version:1,operation,request_key:makeUuid(),request:copy(request),canonical_request:normalize(operation,request),retry_of:retryOf,phase:'submitted',created_at:new Date().toISOString()};await store.add(entry);return send(entry);});},
      async list(){return (await store.list()).map(valid);},
      async check(key){const first=await store.get(key);if(!first)throw new Error('本机找不到该自动计划请求');valid(first);const s=await read(first);if(s.status!=='accepted')return first;const objectKey=['create','static_create'].includes(first.operation)?first.request.series_key+':'+first.request.issue:first.operation==='registration_create'?first.request.training_plan_id:first.request.id;return locked(first.operation+':'+objectKey,async()=>{const again=await store.get(key);if(!again)throw new Error('本机找不到该自动计划请求');const x=valid(again),done={...x,phase:'accepted'};await store.put(done);return done;});},
      async continueOriginal(key){const first=valid(await store.get(key));if(!first)throw new Error('本机找不到该自动计划请求');const objectKey=['create','static_create'].includes(first.operation)?first.request.series_key+':'+first.request.issue:first.operation==='registration_create'?first.request.training_plan_id:first.request.id;return locked(first.operation+':'+objectKey,async()=>{const x=valid(await store.get(key)),s=await read(x);if(s.status==='accepted'){const done={...x,phase:'accepted'};await store.put(done);return done;}return send(x);});},
      async dismiss(key){return locked(key,async()=>{const x=valid(await store.get(key));if(!x)throw new Error('本机找不到该滚动训练计划请求');if((await read(x)).status!=='accepted')throw new Error('服务端状态未知，不能清理本机记录');await store.remove(key);return x;})}
    };
  }
  return {browserStore,coordinator};
});
