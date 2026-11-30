'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),net=require('node:net');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {createGate}=require('../../terminal/maintenance-gate.cjs');
const source=path.resolve(__dirname,'../..');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function port(){
 const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;
}
function setup(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-maint-services-')),gateRoot=path.join(root,'gate');fs.mkdirSync(gateRoot);
 const gate=createGate(gateRoot),children=[];
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|USERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
 env.MCPGO_MAINTENANCE_ROOT=gateRoot;env.NODE_ENV='test';
 function child(exe,args,extra={}){
  const p=spawn(exe,args,{cwd:root,env:{...env,...extra},stdio:['ignore','pipe','pipe'],windowsHide:true});children.push(p);
  p.stdout.resume();p.fixtureError='';p.stderr.on('data',b=>{p.fixtureError=(p.fixtureError+b).slice(-2000)});return p;
 }
 t.after(async()=>{for(const p of children)if(p.exitCode===null&&!p.killed){const done=once(p,'exit');p.kill();await Promise.race([done,delay(2000)])}fs.rmSync(root,{recursive:true,force:true})});
 return {root,gate,child};
}
async function wait(read,check=x=>x?.ok){
 for(let i=0;i<200;i++){try{const x=await read();if(check(x))return x}catch{}await delay(30)}
 throw Error('FIXTURE_NOT_READY');
}
const post=(url,body,headers={})=>fetch(url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
test('real AutoSend and Browser Proxy refuse new operations under shared maintenance fence',{timeout:20000},async t=>{
 const f=setup(t),ap=await port(),bp=await port(),unused=await port(),state=path.join(f.root,'AutoSend','tasks.json');
 const a=f.child(process.execPath,[path.join(source,'autosend','server.mjs')],{MCPHUB_AUTOSEND_PORT:String(ap),MCPHUB_AUTOSEND_STATE:state,
  MCPHUB_AUTOSEND_BROWSER_PORT:String(unused),MCPHUB_AUTOSEND_BROWSER_MCP_URL:'http://127.0.0.1:'+unused+'/mcp',MCPHUB_AUTOSEND_REQUIRE_MANAGED_BROWSER:'1',MCPHUB_AUTOSEND_CHECK_MS:'100'});
 const b=f.child(process.execPath,[path.join(source,'playwright','restricted-proxy.mjs'),'shared'],{MCPGO_PROXY_PORT:String(bp),MCPGO_BACKEND_PORT:String(unused),MCPGO_ACTION_ROOT:path.join(f.root,'actions')});
 const auto='http://127.0.0.1:'+ap,proxy='http://127.0.0.1:'+bp;
 const auth=()=>({'X-MCPHub-Client':'native','X-MCPHub-Token':fs.readFileSync(path.join(path.dirname(state),'control-token'),'utf8').trim()});
 await wait(()=>fetch(auto+'/api/status',{headers:auth()}));await wait(()=>fetch(proxy+'/healthz'));
 const fce=f.gate.acquire(crypto.randomUUID());await wait(()=>fce.drained(),v=>v===true);
 const before=fs.readFileSync(state);
 const ar=await post(auto+'/api/tasks',{action:'probe_extension'},auth());assert.equal(ar.status,503);
 const br=await post(proxy+'/mcp',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}});assert.equal(br.status,503);
 await delay(350);assert.deepEqual(fs.readFileSync(state),before);assert.equal(fce.drained(),true);
 assert.equal((await fetch(auto+'/api/status',{headers:auth()})).status,200);assert.equal((await fetch(proxy+'/healthz')).status,200);
 assert.equal(a.exitCode,null);assert.equal(b.exitCode,null);
 fce.release();assert.notEqual((await post(auto+'/api/tasks',{action:'probe_extension'},auth())).status,503);
});
test('Terminal fence blocks new MCP requests while durable detached jobs remain visible',{timeout:90000,skip:process.platform!=='win32'},async t=>{
 const f=setup(t),p=await port(),config=path.join(f.root,'config.json'),route='exec/'+crypto.randomBytes(32).toString('hex');
 fs.writeFileSync(config,JSON.stringify({mcpPath:route}));
 f.child(process.execPath,[path.join(source,'terminal','stateless_server.js')],{MCPGO_ONESHOT_PORT:String(p),MCPGO_ONESHOT_CONFIG:config,
  MCPGO_JOB_ROOT:path.join(f.root,'jobs'),MCPGO_TERMINAL_CONFIG:path.join(f.root,'interactive.json'),MCPGO_ENABLE_FILES:'0'});
 const base='http://127.0.0.1:'+p,health=async()=>await (await fetch(base+'/health')).json();
 await wait(health);
 // Explicit fixture barrier: the child cannot finish before the fence checks.
 // PowerShell launch latency is not the behavior under test.
 const command="$deadline=[DateTime]::UtcNow.AddSeconds(40); while(-not (Test-Path -LiteralPath 'fixture-release.flag')) { if([DateTime]::UtcNow -ge $deadline){throw 'FIXTURE_RELEASE_TIMEOUT'}; Start-Sleep -Milliseconds 50 }; Write-Output FIXTURE_DONE";
 const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'job_start',arguments:{command,cwd:f.root,timeout_ms:60000,request_id:'fixture-maintenance-'+crypto.randomUUID()}}};
 const started=await post(base+'/'+route,request);assert.equal(started.status,200);const body=await started.json();assert.equal(body.result?.isError,undefined);
 const receipt=JSON.parse(body.result.content[0].text);assert.ok(receipt.job_id);
 const fence=f.gate.acquire(crypto.randomUUID());
 assert.equal((await health()).durable_jobs_idle,false);
 assert.equal((await post(base+'/'+route,{...request,id:2})).status,503);
 assert.equal(fence.drained(),true,'HTTP claim drained, detached job still active');
 fs.writeFileSync(path.join(f.root,'fixture-release.flag'),'release',{flag:'wx'});
 const deadline=Date.now()+65000;
 let last=null;
 do{
  last=await health();
  if(last.durable_jobs_idle===true)break;
  await delay(100);
 }while(Date.now()<deadline);
 if(last?.durable_jobs_idle!==true){
  const folder=path.join(f.root,'jobs',receipt.job_id);
  const read=name=>{try{return JSON.parse(fs.readFileSync(path.join(folder,name),'utf8'))}catch{return null}};
  const meta=read('status.json'),result=read('result.json');
  const safe=x=>x&&({state:x.state,exit_code:x.exit_code,timed_out:x.timed_out===true,finished:!!x.finished_at,result_write_error:!!x.result_write_error});
  assert.fail('DETACHED_JOB_NOT_IDLE '+JSON.stringify({status:safe(meta),result:safe(result)}));
 }
 fence.release();
 const status=await post(base+'/'+route,{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'job_status',arguments:{job_id:receipt.job_id}}});
 const end=JSON.parse((await status.json()).result.content[0].text);
 const folder=path.join(f.root,'jobs',receipt.job_id),done=JSON.parse(fs.readFileSync(path.join(folder,'result.json'),'utf8'));
 const evidence=JSON.stringify({state:end.state,exit_code:end.exit_code,timed_out:end.timed_out,spawn_error:!!end.spawn_error,duration_ms:end.duration_ms,receipt_state:done.state,receipt_exit:done.exit_code,receipt_timed_out:done.timed_out});
 assert.equal(end.state,'exited',evidence);assert.equal(end.timed_out,false,evidence);assert.equal(end.exit_code,0,evidence);
 assert.equal(done.job_id,receipt.job_id);assert.equal(done.state,'exited',evidence);assert.equal(done.timed_out,false,evidence);assert.equal(done.exit_code,0,evidence);
 assert.equal(fs.readFileSync(path.join(folder,'stdout.log'),'utf8').trim(),'FIXTURE_DONE');
});
const python=process.env.MCPGO_TEST_PYTHON_EXE;
test('Python Messaging obeys the same Node-owned fence across processes',{timeout:15000,skip:!python},async t=>{
 const f=setup(t),p=await port(),data=path.join(f.root,'Messaging','messages.sqlite3');
 const script="import sys;sys.path.insert(0,sys.argv[1]);import hub;from http.server import ThreadingHTTPServer;hub.ensure_owner_token();ThreadingHTTPServer(('127.0.0.1',int(sys.argv[2])),hub.Handler).serve_forever()";
 const py=f.child(python,['-B','-c',script,path.join(source,'messaging'),String(p)],{MCPHUB_MESSAGE_DB:data});
 const base='http://127.0.0.1:'+p;
 const auth=()=>({Host:'127.0.0.1:8971','X-MCPHub-Client':'native','X-MCPHub-Token':fs.readFileSync(path.join(path.dirname(data),'control-token'),'utf8').trim()});
 const call=(route,body)=>new Promise((resolve,reject)=>{
  const data=body===undefined?null:Buffer.from(JSON.stringify(body));
  const req=require('node:http').request(base+route,{method:data?'POST':'GET',headers:{...auth(),...(data?{'Content-Type':'application/json','Content-Length':data.length}:{})},timeout:2000},res=>{res.resume();res.on('end',()=>resolve({ok:res.statusCode>=200&&res.statusCode<300,status:res.statusCode}))});
  req.on('error',reject);req.on('timeout',()=>req.destroy());req.end(data);
 });
 try{await wait(()=>call('/api/status'))}catch(e){throw Error('MESSAGING_FIXTURE '+py.exitCode+' '+py.fixtureError)}
 const fence=f.gate.acquire(crypto.randomUUID());
 await wait(()=>fence.drained(),x=>x===true);
 const r=await call('/api/agents',{id:'QA',label:'Fixture'});assert.equal(r.status,503);
 fence.release();
 assert.equal((await call('/api/agents',{id:'QA',label:'Fixture'})).status,201);
});
