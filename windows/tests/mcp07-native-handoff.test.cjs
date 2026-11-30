'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {parseHandoffArgs,validateHandoffRequest,createUpdateHandoff}=require('../app/update-handoff.cjs');
const id=()=>crypto.randomUUID();
const request=(requestId,phase='prepare')=>({version:1,kind:'mcpgo-update-handoff',requestId,phase});
function fixture(t){
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-update-handoff-'));
 t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
 const clock={now:Date.now()},state={status:'READY_FOR_BACKUP',fingerprint:'a'.repeat(64),held:null,holdCalls:0,quitCalls:0};
 const proof={generation:id(),hostPid:12345,backendPid:12346,leaseUntil:clock.now+900000};
 const deps={profile,now:()=>clock.now,preflight:async()=>({status:state.status,reason:state.status==='READY_FOR_BACKUP'?'QUIESCENT':'ACTIVE_LOCAL_OPERATION'}),fingerprint:()=>state.fingerprint,
  hold:async()=>{state.holdCalls++;state.held=proof;return {status:'HELD',leaseUntil:proof.leaseUntil}},
  confirmHeld:async()=>state.held,requestQuit:()=>{state.quitCalls++}};
 return {profile,clock,state,proof,deps,controller:createUpdateHandoff(deps),read:key=>JSON.parse(fs.readFileSync(path.join(profile,'UpgradeHandoff',key+'.json'),'utf8'))};
}
test('native arguments are exact and have no path, command or installer authority',()=>{
 const key=id();
 assert.deepEqual(parseHandoffArgs(['--mcpgo-prepare-update='+key]),request(key));
 assert.deepEqual(parseHandoffArgs(['--mcpgo-exit-update='+key]),request(key,'exit'));
 assert.equal(parseHandoffArgs([]),null);
 for(const args of [['--mcpgo-prepare-update=../../evil'],['--mcpgo-exit-update='+key,'--other'],['--mcpgo-prepare-update='+key,'--mcpgo-exit-update='+key]])assert.throws(()=>parseHandoffArgs(args),/INVALID/);
 assert.equal(validateHandoffRequest({...request(key),path:'C:\\bad.exe'}),null);
});
test('headless preparation holds exactly once, exit rechecks and leaves durable intent rather than claiming success',async t=>{
 const f=fixture(t),key=id();
 const p=await f.controller.handle(request(key));
 assert.equal(p.status,'HELD');assert.equal(f.read(key).status,'HELD');assert.equal(f.state.holdCalls,1);assert.equal(f.state.quitCalls,0);
 assert.equal((await f.controller.handle(request(key))).status,'HELD');assert.equal(f.state.holdCalls,1);
 const x=await f.controller.handle(request(key,'exit'));
 assert.equal(x.status,'EXIT_REQUESTED');assert.equal(f.read(key).status,'EXIT_REQUESTED');assert.equal(f.state.quitCalls,1);
 assert.equal((await f.controller.handle(request(key,'exit'))).status,'EXIT_REQUESTED');assert.equal(f.state.quitCalls,1);
});
test('blocked or unknown preflight does not hold or quit',async t=>{
 const f=fixture(t);
 for(const status of ['BLOCKED','UNKNOWN']){
  f.state.status=status;const key=id();
  assert.equal((await f.controller.handle(request(key))).status,status);
  assert.equal(f.read(key).status,status);
 }
 assert.equal(f.state.holdCalls,0);assert.equal(f.state.quitCalls,0);
});
test('changed tasks, changed host, stale lease and renewed activity all refuse exit',async t=>{
 for(const mutate of [f=>f.state.fingerprint='b'.repeat(64),f=>f.state.held={...f.proof,backendPid:999},f=>f.clock.now=f.proof.leaseUntil-1000,f=>f.state.status='BLOCKED']){
  const f=fixture(t),key=id();await f.controller.handle(request(key));mutate(f);
  assert.equal((await f.controller.handle(request(key,'exit'))).status,'BLOCKED');
  assert.equal(f.state.quitCalls,0);
 }
});
test('restart cannot reuse prior hold, concurrent commands do not duplicate it, lost hold reply is unknown',async t=>{
 const f=fixture(t),key=id();
 let release;f.deps.hold=async()=>{f.state.holdCalls++;await new Promise(r=>release=r);throw Error('uncertain')};
 const c=createUpdateHandoff(f.deps),pending=c.handle(request(key));
 while(!release)await new Promise(r=>setImmediate(r));
 assert.equal((await c.handle(request(id()))).status,'BLOCKED');
 release();assert.equal((await pending).status,'UNKNOWN');assert.equal(f.state.holdCalls,1);
 assert.equal((await c.handle(request(key))).status,'UNKNOWN');assert.equal(f.state.holdCalls,1);
 assert.equal((await c.handle(request(id()))).status,'BLOCKED');
 const other=fixture(t),k=id();await other.controller.handle(request(k));
 const restarted=createUpdateHandoff(other.deps);
 assert.equal((await restarted.handle(request(k,'exit'))).status,'BLOCKED');assert.equal(other.state.quitCalls,0);
});
test('receipt file or directory redirection cannot authorize exit',async t=>{
 const f=fixture(t),key=id();
 await f.controller.handle(request(key));
 const file=path.join(f.profile,'UpgradeHandoff',key+'.json');
 fs.writeFileSync(file,JSON.stringify({...f.read(key),requestId:id()}));
 assert.equal((await f.controller.handle(request(key,'exit'))).status,'BLOCKED');assert.equal(f.state.quitCalls,0);
});

test('native entrypoint uses fixed-profile mailbox and same readiness gate, not renderer automation',()=>{
 const main=fs.readFileSync(path.join(__dirname,'../app/main.cjs'),'utf8');
 assert.match(main,/submitUpdateRequest\(app\.getPath\('userData'\),nativeRequest\)/);
 assert.match(main,/startUpdateMailbox\(\{profile:app\.getPath\('userData'\),handle:handleNativeUpdate\}/);
 assert.match(main,/preflight:upgradeReadiness/);
 assert.match(main,/confirmHeld:\(\)=>runtime\.confirmBrowserUpdate\(\)/);
 assert.match(main,/catch\{app\.quit\(\);process\.exit\(2\)\}/);
});
test('native preparation is blocked by actual in-flight local measurement work',t=>{
 const {measurementQuiescence}=require('../app/update-handoff.cjs'),{DatabaseSync}=require('node:sqlite');
 const f=fixture(t),dir=path.join(f.profile,'AutoSend');fs.mkdirSync(dir);const file=path.join(dir,'usage.sqlite3');
 const db=new DatabaseSync(file);db.exec('CREATE TABLE mcpgo_auto_cycle_jobs(phase TEXT)');
 db.exec("INSERT INTO mcpgo_auto_cycle_jobs VALUES('OPEN')");assert.equal(measurementQuiescence(f.profile),true);
 db.exec("INSERT INTO mcpgo_auto_cycle_jobs VALUES('COMPLETE_RUNNING')");assert.equal(measurementQuiescence(f.profile),false);
 db.exec("UPDATE mcpgo_auto_cycle_jobs SET phase='BEGIN_RUNNING'");assert.equal(measurementQuiescence(f.profile),false);db.close();
});
const electron=process.env.MCPGO_TEST_ELECTRON_EXE||path.resolve(__dirname,'../node_modules/electron/dist/electron.exe');
test('real Electron native mailbox command prepares and exits an isolated controller without a window',{timeout:30000,skip:process.platform!=='win32'||!fs.existsSync(electron)},async t=>{
 const {spawn}=require('node:child_process'),{once}=require('node:events');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-electron-handoff-')),profile=path.join(root,'profile');fs.mkdirSync(profile);
 const modulePath=path.resolve(__dirname,'../app/update-handoff.cjs'),mailboxPath=path.resolve(__dirname,'../app/update-mailbox.cjs');
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|USERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
 const main=`const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {parseHandoffArgs,createUpdateHandoff}=require(${JSON.stringify(modulePath)}),{startUpdateMailbox,submitUpdateRequest}=require(${JSON.stringify(mailboxPath)});
const profile=process.env.MCPGO_FIXTURE_PROFILE;app.setPath('userData',profile);app.disableHardwareAcceleration();
const req=parseHandoffArgs(process.argv.slice(2));
if(req){try{submitUpdateRequest(profile,req);app.quit();process.exit(0)}catch{app.quit();process.exit(2)}}
if(!app.requestSingleInstanceLock()){app.quit();process.exit(0)}
let held=null;const controller=createUpdateHandoff({profile,preflight:async()=>({status:'READY_FOR_BACKUP'}),fingerprint:()=> 'a'.repeat(64),hold:async()=>{held={generation:crypto.randomUUID(),hostPid:11,backendPid:12,leaseUntil:Date.now()+900000};return {status:'HELD',leaseUntil:held.leaseUntil}},confirmHeld:async()=>held,requestQuit:()=>{fs.writeFileSync(path.join(profile,'window-count'),String(BrowserWindow.getAllWindows().length));app.quit()}});
let mailbox;app.on('before-quit',()=>mailbox?.close());
app.on('window-all-closed',()=>{});app.whenReady().then(()=>{mailbox=startUpdateMailbox({profile,handle:r=>controller.handle(r),intervalMs:50});setInterval(()=>{},1000);fs.writeFileSync(path.join(profile,'ready'),'ready')});`;
 fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'mcpgo-native-handoff-fixture',version:'1.0.0',main:'main.cjs'}));fs.writeFileSync(path.join(root,'main.cjs'),main);
 const children=[];let errors='';
 function launch(...args){const p=spawn(electron,[root,...args],{env:{...env,MCPGO_FIXTURE_PROFILE:profile},windowsHide:true,stdio:['ignore','pipe','pipe']});children.push(p);p.stderr.on('data',b=>{errors=(errors+b).slice(-2000)});return p}
 t.after(async()=>{for(const p of children)if(p.exitCode===null&&!p.killed){p.kill();await Promise.race([once(p,'exit'),new Promise(r=>setTimeout(r,2000))])}fs.rmSync(root,{recursive:true,force:true})});
 const primary=launch();const exited=once(primary,'exit');
 const waitFile=async(p,predicate)=>{for(let i=0;i<200;i++){if(fs.existsSync(p)){try{const x=predicate(fs.readFileSync(p,'utf8'));if(x)return x}catch{}}await new Promise(r=>setTimeout(r,50))}assert.fail('fixture evidence missing: '+path.basename(p)+' '+errors)};
 await waitFile(path.join(profile,'ready'),s=>s==='ready');assert.equal(primary.exitCode,null,'primary died before secondary');const key=id(),receipt=path.join(profile,'UpgradeHandoff',key+'.json');
 const secondary=launch('--mcpgo-prepare-update='+key);assert.equal((await once(secondary,'exit'))[0],0,errors);
 await waitFile(receipt,s=>JSON.parse(s).status==='HELD');assert.equal(primary.exitCode,null);
 const exit=launch('--mcpgo-exit-update='+key);assert.equal((await once(exit,'exit'))[0],0,errors);
 assert.equal((await exited)[0],0,errors);assert.equal(JSON.parse(fs.readFileSync(receipt,'utf8')).status,'EXIT_REQUESTED');assert.equal(fs.readFileSync(path.join(profile,'window-count'),'utf8'),'0');
 const orphan=launch('--mcpgo-prepare-update='+id());assert.equal((await once(orphan,'exit'))[0],2,errors);
});
test('owner-local mailbox binds requests to the running controller, claims once and rejects stale commands',async t=>{
 const {startUpdateMailbox,submitUpdateRequest}=require('../app/update-mailbox.cjs');
 const f=fixture(t),calls=[],key=id();
 const mailbox=startUpdateMailbox({profile:f.profile,handle:async r=>{calls.push(r.phase);return f.controller.handle(r)},now:()=>f.clock.now,intervalMs:20});
 t.after(()=>mailbox.close());
 assert.throws(()=>startUpdateMailbox({profile:f.profile,handle:()=>{}}),/CONTROLLER_EXISTS/);
 submitUpdateRequest(f.profile,request(key),{now:()=>f.clock.now});
 await mailbox.poll();assert.equal(f.read(key).status,'HELD');assert.deepEqual(calls,['prepare']);
 assert.throws(()=>submitUpdateRequest(f.profile,request(key),{now:()=>f.clock.now}),/ALREADY_CLAIMED/);
 submitUpdateRequest(f.profile,request(key,'exit'),{now:()=>f.clock.now});await mailbox.poll();assert.equal(f.read(key).status,'EXIT_REQUESTED');assert.deepEqual(calls,['prepare','exit']);
 mailbox.close();assert.throws(()=>submitUpdateRequest(f.profile,request(id()),{now:()=>f.clock.now}),/CONTROLLER_UNAVAILABLE/);
});
test('mailbox ignores expired and wrong-controller requests without side effects',async t=>{
 const {startUpdateMailbox,submitUpdateRequest}=require('../app/update-mailbox.cjs');
 const f=fixture(t),calls=[];const m=startUpdateMailbox({profile:f.profile,handle:r=>calls.push(r),now:()=>f.clock.now,intervalMs:10000});t.after(()=>m.close());
 const a=id();submitUpdateRequest(f.profile,request(a),{now:()=>f.clock.now});f.clock.now+=20000;await m.poll();assert.equal(calls.length,0);
 const b=id();submitUpdateRequest(f.profile,request(b),{now:()=>f.clock.now});
 const file=path.join(f.profile,'UpgradeHandoff','Inbox',b+'.prepare.json');const raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.controller=id();fs.writeFileSync(file,JSON.stringify(raw));
 await m.poll();assert.equal(calls.length,0);
});
test('native coordinator mailbox client submits each phase once and requires fresh matching receipts',async t=>{
 const {startUpdateMailbox,createUpdateMailboxClient}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id();const mailbox=startUpdateMailbox({profile:f.profile,handle:r=>f.controller.handle(r),intervalMs:10});t.after(()=>mailbox.close());
 const client=createUpdateMailboxClient(f.profile,key,{timeoutMs:1000,pollMs:10});
 const p=await client.prepare();assert.equal(p.status,'HELD');assert.equal(f.state.holdCalls,1);
 await assert.rejects(client.prepare(),/ALREADY_ATTEMPTED/);
 const x=await client.exit();assert.equal(x.status,'EXIT_REQUESTED');assert.equal(x.controller,p.controller);assert.equal(f.state.quitCalls,1);
 await assert.rejects(client.exit(),/ALREADY_ATTEMPTED/);
});
test('native coordinator does not replay a queued phase when the receipt never arrives',async t=>{
 const {startUpdateMailbox,createUpdateMailboxClient}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id();let claims=0;const mailbox=startUpdateMailbox({profile:f.profile,handle:async()=>{claims++},intervalMs:10});t.after(()=>mailbox.close());
 const client=createUpdateMailboxClient(f.profile,key,{timeoutMs:100,pollMs:10});
 await assert.rejects(client.prepare(),/RECEIPT_TIMEOUT/);assert.equal(claims,1);
 await assert.rejects(client.prepare(),/ALREADY_ATTEMPTED/);await assert.rejects(client.exit(),/HOLD_UNCONFIRMED/);assert.equal(claims,1);
});

test('native coordinator rejects controller replacement after HELD without queueing exit',async t=>{
 const {startUpdateMailbox,createUpdateMailboxClient}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id();const original=startUpdateMailbox({profile:f.profile,handle:r=>f.controller.handle(r),intervalMs:10});t.after(()=>original.close());
 const client=createUpdateMailboxClient(f.profile,key,{timeoutMs:1000,pollMs:10});assert.equal((await client.prepare()).status,'HELD');original.close();
 let claims=0;const next=startUpdateMailbox({profile:f.profile,handle:async()=>{claims++},intervalMs:10});t.after(()=>next.close());
 await assert.rejects(client.exit(),/CONTROLLER_CHANGED/);assert.equal(claims,0);assert.equal(f.state.quitCalls,0);
});


test('transient EXIT receipt rename failure retries publication, never the hold or quit',async t=>{
 const f=fixture(t),key=id();await f.controller.handle(request(key));
 const file=path.join(f.profile,'UpgradeHandoff',key+'.json'),rename=fs.renameSync;let calls=0;
 t.mock.method(fs,'renameSync',(from,to)=>{
  if(to===file&&JSON.parse(fs.readFileSync(from,'utf8')).status==='EXIT_REQUESTED'&&++calls<=2)
   throw Object.assign(Error('fixture sharing violation'),{code:'EPERM'});
  return rename(from,to);
 });
 const r=await f.controller.handle(request(key,'exit'));
 assert.equal(r.status,'EXIT_REQUESTED');assert.equal(f.read(key).status,'EXIT_REQUESTED');
 assert.equal(calls,3);assert.equal(f.state.holdCalls,1);assert.equal(f.state.quitCalls,1);
 assert.equal((await f.controller.handle(request(key,'exit'))).status,'EXIT_REQUESTED');assert.equal(f.state.quitCalls,1);
});
test('permanent receipt failure is bounded and fail-closed, preserving staged evidence',async t=>{
 const f=fixture(t),key=id();await f.controller.handle(request(key));
 const file=path.join(f.profile,'UpgradeHandoff',key+'.json'),rename=fs.renameSync;let calls=0;
 t.mock.method(fs,'renameSync',(from,to)=>{if(to===file){calls++;throw Object.assign(Error('fixture lock'),{code:'EBUSY'})}return rename(from,to)});
 const r=await f.controller.handle(request(key,'exit'));assert.equal(r.status,'BLOCKED');
 assert.equal(calls,8);assert.equal(f.read(key).status,'HELD');assert.equal(f.state.quitCalls,0);
 assert.equal((await f.controller.handle(request(key,'exit'))).status,'BLOCKED');assert.equal(calls,8);
 assert.equal(fs.readdirSync(path.dirname(file)).filter(x=>x.startsWith(key+'.json.')&&x.endsWith('.tmp')).length,1);
});
test('changed destination or uncertain rename effect is never overwritten or retried',async t=>{
 for(const applied of [false,true]){
  const f=fixture(t),key=id();await f.controller.handle(request(key));
  const file=path.join(f.profile,'UpgradeHandoff',key+'.json'),rename=fs.renameSync;let calls=0;
  const mock=t.mock.method(fs,'renameSync',(from,to)=>{
   if(to!==file)return rename(from,to);calls++;
   if(applied)rename(from,to);else fs.writeFileSync(to,JSON.stringify({...f.read(key),reason:'FIXTURE_CONFLICT'}));
   throw Object.assign(Error('fixture uncertain outcome'),{code:'EPERM'});
  });
  const r=await f.controller.handle(request(key,'exit'));assert.equal(r.status,'BLOCKED');assert.equal(calls,1);assert.equal(f.state.quitCalls,0);
  assert.equal(f.read(key).reason,applied?'VERIFY_CONTROLLER_EXIT_EXTERNALLY':'FIXTURE_CONFLICT');mock.mock.restore();
 }
});


test('actual Windows delete-sharing lock releases EXIT publication without repeating quit',{skip:process.platform!=='win32',timeout:15000},async t=>{
 const {spawn}=require('node:child_process'),{once}=require('node:events');
 const {setTimeout:delay}=require('node:timers/promises');
 let child,done,release;
 t.after(async()=>{if(child&&child.exitCode===null){if(release)fs.writeFileSync(release,'release');await Promise.race([done,delay(1000)]);if(child.exitCode===null){child.kill();await done}}});
 const f=fixture(t),key=id();await f.controller.handle(request(key));
 const file=path.join(f.profile,'UpgradeHandoff',key+'.json'),ready=path.join(f.profile,'lock-ready');release=path.join(f.profile,'lock-release');
 const script="$ErrorActionPreference='Stop';$f=[IO.File]::Open($env:FIXTURE_RECEIPT,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);try{[IO.File]::WriteAllText($env:FIXTURE_READY,'ready');$end=[DateTime]::UtcNow.AddSeconds(5);while(-not [IO.File]::Exists($env:FIXTURE_RELEASE) -and [DateTime]::UtcNow -lt $end){Start-Sleep -Milliseconds 5}}finally{$f.Dispose()}";
 const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
 child=spawn(exe,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',script],{env:{...process.env,FIXTURE_RECEIPT:file,FIXTURE_READY:ready,FIXTURE_RELEASE:release},windowsHide:true,stdio:'ignore'});
 done=once(child,'close');
 for(let i=0;i<200&&!fs.existsSync(ready);i++)await delay(20);
 assert.ok(fs.existsSync(ready),'native file lock ready');
 const rename=fs.renameSync;let violations=0;
 t.mock.method(fs,'renameSync',(from,to)=>{
  try{return rename(from,to)}
  catch(e){if(to===file&&['EPERM','EACCES','EBUSY'].includes(e.code)){violations++;fs.writeFileSync(release,'release')}throw e}
 });
 const r=await f.controller.handle(request(key,'exit'));
 assert.ok(violations>=1,'real Windows sharing violation observed');
 assert.equal(r.status,'EXIT_REQUESTED');assert.equal(f.read(key).status,'EXIT_REQUESTED');
 assert.equal(f.state.holdCalls,1);assert.equal(f.state.quitCalls,1);assert.equal((await done)[0],0);
});


test('transient controller marker read failure is retried before a single mailbox publication',async t=>{
 const {startUpdateMailbox,submitUpdateRequest}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id(),calls=[];
 const m=startUpdateMailbox({profile:f.profile,handle:r=>{calls.push(r.phase);return f.controller.handle(r)},now:()=>f.clock.now,intervalMs:10000});t.after(()=>m.close());
 const marker=path.join(f.profile,'UpgradeHandoff','controller.json'),read=fs.readFileSync;
 let failures=0;
 t.mock.method(fs,'readFileSync',(file,...args)=>{
  if(file===marker&&failures<2){failures++;throw Object.assign(Error('fixture sharing violation'),{code:failures===1?'EPERM':'ENOENT'})}
  return read(file,...args);
 });
 assert.equal(submitUpdateRequest(f.profile,request(key),{now:()=>f.clock.now}).status,'QUEUED');
 assert.equal(failures,2);assert.equal(fs.readdirSync(path.join(f.profile,'UpgradeHandoff','Inbox')).length,1);
 await m.poll();assert.deepEqual(calls,['prepare']);assert.equal(f.state.holdCalls,1);
 assert.throws(()=>submitUpdateRequest(f.profile,request(key),{now:()=>f.clock.now}),/ALREADY_CLAIMED/);
});
test('persistent marker read failure does not queue a command or change controller ownership',t=>{
 const {startUpdateMailbox,submitUpdateRequest}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id(),m=startUpdateMailbox({profile:f.profile,handle:()=>assert.fail('unexpected claim'),now:()=>f.clock.now,intervalMs:10000});t.after(()=>m.close());
 const marker=path.join(f.profile,'UpgradeHandoff','controller.json'),read=fs.readFileSync;
 const original=read(marker,'utf8');let attempts=0;
 const mock=t.mock.method(fs,'readFileSync',(file,...args)=>{if(file===marker){attempts++;throw Object.assign(Error('fixture read lock'),{code:'EACCES'})}return read(file,...args)});
 assert.throws(()=>submitUpdateRequest(f.profile,request(key),{now:()=>f.clock.now}),/CONTROLLER_UNAVAILABLE/);assert.equal(attempts,5);
 assert.equal(fs.readdirSync(path.join(f.profile,'UpgradeHandoff','Inbox')).length,0);
 mock.mock.restore();assert.equal(read(marker,'utf8'),original);
});
test('coordinator polls through a transient receipt read error without resubmitting its phase',async t=>{
 const {startUpdateMailbox,createUpdateMailboxClient}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id(),m=startUpdateMailbox({profile:f.profile,handle:r=>f.controller.handle(r),intervalMs:10});t.after(()=>m.close());
 const file=path.join(f.profile,'UpgradeHandoff',key+'.json'),read=fs.readFileSync;
 let failed=false;
 t.mock.method(fs,'readFileSync',(p,...args)=>{
  const raw=read(p,...args);
  if(p===file&&!failed&&JSON.parse(raw).status==='HELD'){failed=true;throw Object.assign(Error('fixture receipt read lock'),{code:'EPERM'})}
  return raw;
 });
 const c=createUpdateMailboxClient(f.profile,key,{timeoutMs:1000,pollMs:10});
 assert.equal((await c.prepare()).status,'HELD');assert.ok(failed);assert.equal(f.state.holdCalls,1);
 await assert.rejects(c.prepare(),/ALREADY_ATTEMPTED/);
 assert.equal((await c.exit()).status,'EXIT_REQUESTED');assert.equal(f.state.quitCalls,1);
});


test('invalid null receipt is not equivalent to an absent receipt and cannot queue prepare',async t=>{
 const {startUpdateMailbox,createUpdateMailboxClient}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id(),m=startUpdateMailbox({profile:f.profile,handle:()=>assert.fail('unexpected claim'),intervalMs:10000});t.after(()=>m.close());
 fs.writeFileSync(path.join(f.profile,'UpgradeHandoff',key+'.json'),'null');
 const c=createUpdateMailboxClient(f.profile,key,{timeoutMs:100,pollMs:10});
 await assert.rejects(c.prepare(),/RECEIPT_UNTRUSTED/);
 assert.equal(fs.readdirSync(path.join(f.profile,'UpgradeHandoff','Inbox')).length,0);
});


test('small inter-process clock lag waits for marker time without extending age or accepting a future marker',async t=>{
 const {startUpdateMailbox,submitUpdateRequest}=require('../app/update-mailbox.cjs');
 const f=fixture(t),key=id(),calls=[];
 const m=startUpdateMailbox({profile:f.profile,handle:r=>calls.push(r),now:()=>f.clock.now,intervalMs:10000});t.after(()=>m.close());
 let reads=0;
 const r=submitUpdateRequest(f.profile,request(key),{now:()=>++reads===1?f.clock.now-8:f.clock.now});
 assert.equal(r.status,'QUEUED');assert.ok(reads>=2);
 const file=path.join(f.profile,'UpgradeHandoff','Inbox',key+'.prepare.json');
 assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).expiresAt,f.clock.now+15000);
 assert.throws(()=>submitUpdateRequest(f.profile,request(id()),{now:()=>f.clock.now-1000}),/CONTROLLER_UNAVAILABLE/);
 assert.equal(fs.readdirSync(path.dirname(file)).length,1);await m.poll();assert.equal(calls.length,1);
});
test('small claim clock lag waits until issuedAt; far-future claims stay blocked and TTL unchanged',async t=>{
 const {startUpdateMailbox,submitUpdateRequest}=require('../app/update-mailbox.cjs');
 const f=fixture(t),base=f.clock.now,calls=[];let lag=false,reads=0;
 const now=()=>lag&&++reads>2?base+8:base;
 const m=startUpdateMailbox({profile:f.profile,handle:(r,expiresAt)=>calls.push({r,expiresAt,observed:now()}),now,intervalMs:10000});t.after(()=>m.close());
 const key=id();submitUpdateRequest(f.profile,request(key),{now:()=>base+8});lag=true;await m.poll();
 assert.equal(calls.length,1);assert.equal(calls[0].r.requestId,key);assert.equal(calls[0].expiresAt,base+8+15000);assert.ok(calls[0].observed>=base+8);
 const far=id();submitUpdateRequest(f.profile,request(far),{now:()=>base+1000});
 await m.poll();assert.equal(calls.length,1);assert.ok(fs.existsSync(path.join(f.profile,'UpgradeHandoff','Claimed',far+'.prepare.json')));
});


test('EXIT publication tolerates a lock beyond the initial short retry window',async t=>{
 const f=fixture(t),key=id();await f.controller.handle(request(key));
 const file=path.join(f.profile,'UpgradeHandoff',key+'.json'),rename=fs.renameSync;let calls=0;
 t.mock.method(fs,'renameSync',(from,to)=>{
  if(to===file&&++calls<=5)throw Object.assign(Error('fixture prolonged sharing violation'),{code:'EPERM'});
  return rename(from,to);
 });
 const r=await f.controller.handle(request(key,'exit'));
 assert.equal(r.status,'EXIT_REQUESTED');
 assert.equal(f.read(key).status,'EXIT_REQUESTED');
 assert.equal(calls,6);assert.equal(f.state.holdCalls,1);assert.equal(f.state.quitCalls,1);
});
