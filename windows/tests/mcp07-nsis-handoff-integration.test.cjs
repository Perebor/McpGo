'use strict';
// A real NSIS payload installer, deliberately NOT the production Setup.exe.
// It writes only a compiled-in fresh staging path, no registry, app identity,
// shortcuts, auto-start, uninstall, network, or existing-user data.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),net=require('node:net');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {DatabaseSync}=require('node:sqlite');
const {createGate}=require('../../terminal/maintenance-gate.cjs');
const {treeManifest}=require('../app/upgrade-runner.cjs');
const {runHandoffUpgrade,fileDigest}=require('../app/upgrade-orchestrator.cjs');
const {BrowserServiceClient,stageBrowserBundle}=require('../app/browser-service.cjs');
const {submitUpdateRequest}=require('../app/update-mailbox.cjs');
const compiler=process.env.MCPGO_TEST_NSIS_EXE,compilerSha=process.env.MCPGO_TEST_NSIS_SHA;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function port(){
 const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;
}
async function wait(read,check,ms=12000){
 const deadline=Date.now()+ms;while(Date.now()<deadline){
  try{const x=await read();if(check(x))return x}catch{}
  await delay(50);
 }
 throw Error('FIXTURE_EVIDENCE_TIMEOUT');
}
const cleanEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|USERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
const q=s=>{if(/[$"\r\n]/.test(s))throw Error('UNSAFE_FIXTURE_PATH');return '"'+s+'"'};
const pausedFile=f=>path.join(f,'AutoSend','tasks.json');
const digestFile=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function run(exe,args,env,cwd){
 const p=spawn(exe,args,{cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 let output='';p.stdout.on('data',b=>{output=(output+b).slice(-2000)});p.stderr.on('data',b=>{output=(output+b).slice(-2000)});
 const done=once(p,'close').then(([exitCode,signal])=>({status:'EXITED',exitCode,signal,output}));
 return {p,done};
}
for(const fail of [false,true]){
 test('actual NSIS payload + native mailbox + independent Browser Host '+(fail?'rollback':'upgrade'),{timeout:180000,skip:process.platform!=='win32'||!compiler||!compilerSha},async t=>{
  assert.equal(fileDigest(compiler),compilerSha);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-nsis-handoff-'));
  const d=n=>path.join(root,n),install=d('installed'),payload=d('payload'),candidate=d('staged'),profile=d('profile'),hostProfile=d('host-profile'),gateRoot=d('gate'),journalRoot=d('journal'),backup=d('backup');
  for(const p of [install,payload,profile,hostProfile,gateRoot,journalRoot])fs.mkdirSync(p);
  fs.mkdirSync(path.join(profile,'AutoSend'));
  fs.writeFileSync(pausedFile(profile),JSON.stringify({version:1,tasks:[{id:'fixture',enabled:false,status:'paused',delivery_count:11,next_task_seen:['receipt-a']}],attempts:[{id:'receipt-a',result:'verified'}]}));
  const durableHash=digestFile(pausedFile(profile));
  fs.writeFileSync(path.join(profile,'AutoSend','control-token'),'synthetic-token');
  fs.writeFileSync(path.join(profile,'AutoSend','message-key'),'synthetic-key');
  fs.writeFileSync(path.join(profile,'AutoSend','approved-chat-tabs.json'),JSON.stringify({version:1,chats:[]}));
  const database=path.join(profile,'AutoSend','usage.sqlite3');const db=new DatabaseSync(database);
  db.exec("CREATE TABLE receipts(id TEXT PRIMARY KEY);INSERT INTO receipts VALUES('receipt-a')");db.close();
  const dbHash=digestFile(database);
  const cli=path.join(install,'playwright','node_modules','@playwright','mcp','cli.js');
  fs.mkdirSync(path.dirname(cli),{recursive:true});fs.mkdirSync(path.join(install,'node'));
  fs.copyFileSync(process.execPath,path.join(install,'node','node.exe'));
  fs.writeFileSync(cli,"const http=require('node:http');const a=process.argv;const p=Number(a[a.indexOf('--port')+1]);http.createServer((q,r)=>r.end(JSON.stringify({pid:process.pid}))).listen(p,'127.0.0.1');");
  fs.writeFileSync(path.join(install,'version.txt'),'old');
  // Full matching independent-host runtime plus one changed app file.
  fs.cpSync(install,payload,{recursive:true});fs.writeFileSync(path.join(payload,'version.txt'),'new');
  const expectedInstalled=treeManifest(install).digest,expectedCandidate=treeManifest(payload).digest;
  const artifact=d('fixture-setup.exe'),script=d('fixture.nsi');
  fs.writeFileSync(script,[
   'Unicode true','Name "McpGo isolated payload fixture"','RequestExecutionLevel user','SilentInstall silent','AutoCloseWindow true',
   'SetCompress off','OutFile '+q(artifact),'InstallDir '+q(candidate),'Section','SetOutPath '+q(candidate),'SetOverwrite off','File /r '+q(path.join(payload,'*')),'SectionEnd',''
  ].join('\r\n'));
  const compilerRun=run(compiler,['/V2',script],{...cleanEnv(),NSISDIR:path.dirname(path.dirname(compiler))},root);
  const compiled=await compilerRun.done;assert.equal(compiled.exitCode,0,compiled.output);
  const artifactSha=fileDigest(artifact);
  const p=await port(),gate=createGate(gateRoot),requestId=crypto.randomUUID();
  const config={resourceRoot:install,userData:hostProfile,token:'synthetic-nsis-fixture-not-a-live-token',
   args:['--host','127.0.0.1','--port',String(p),'--extension','--background','--shared-browser-context'],
   environment:{PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend',PLAYWRIGHT_MCP_SESSION_COLOR:'blue'},leaseMs:120000,holdMs:240000};
  const modules=Object.fromEntries(['browser-service','update-handoff','update-mailbox'].map(n=>[n,path.resolve(__dirname,'../app/'+n+'.cjs')]));
  const controllerScript=d('controller.cjs');
  fs.writeFileSync(controllerScript,[
   "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
   "const {BrowserServiceClient}=require("+JSON.stringify(modules['browser-service'])+");",
   "const {createUpdateHandoff}=require("+JSON.stringify(modules['update-handoff'])+");",
   "const {startUpdateMailbox}=require("+JSON.stringify(modules['update-mailbox'])+");",
   "const {createGate}=require("+JSON.stringify(path.resolve(__dirname,'../../terminal/maintenance-gate.cjs'))+");",
   "const {config,profile,gateRoot}=JSON.parse(process.env.FIXTURE_CONFIG);",
   "(async()=>{const gate=createGate(gateRoot),client=new BrowserServiceClient(config),first=await client.ensure();let mailbox;",
   "const coordinator=createUpdateHandoff({profile,preflight:async id=>({status:gate.drainedFor(id)?'READY_FOR_BACKUP':'BLOCKED'}),fingerprint:()=>crypto.createHash('sha256').update(fs.readFileSync(path.join(profile,'AutoSend','tasks.json'))).digest('hex'),",
   "hold:async()=>{const h=await client.hold(first.generation);return {status:'HELD',leaseUntil:h.leaseUntil}},",
   "confirmHeld:async()=>{const h=await client.inspect();return {generation:h.generation,hostPid:h.hostPid,backendPid:h.pid,leaseUntil:h.leaseUntil}},",
   "requestQuit:()=>setImmediate(()=>{mailbox.close();process.exit(0)})});",
   "mailbox=startUpdateMailbox({profile,handle:r=>coordinator.handle(r),intervalMs:50});",
   "fs.writeFileSync(path.join(profile,'fixture-ready.json'),JSON.stringify(first));setInterval(()=>{},1000);",
   "})().catch(e=>{console.error(e.message);process.exitCode=1});"
  ].join('\n'));
  const controller=run(process.execPath,[controllerScript],{...cleanEnv(),FIXTURE_CONFIG:JSON.stringify({config,profile,gateRoot})},root);
  let client=new BrowserServiceClient(config),before,installer,installerReceipt,finished=false;
  t.after(async()=>{
   if(controller.p.exitCode===null&&!controller.p.killed){controller.p.kill();await Promise.race([controller.done,delay(2000)])}
   let safe=false;
   try{const actual=await client.inspect();if(actual.state==='READY'&&(!before||actual.generation===before.generation))safe=await client.stopAndWait(actual.generation)}catch(e){safe=e.message==='HOST_ABSENT'}
   // Keep unknown or failed fixture evidence. Successful tests can remove only their own temporary tree.
   if(safe&&finished&&(!installer||installer.p.exitCode!==null))fs.rmSync(root,{recursive:true,force:true});
  });
  before=await wait(()=>JSON.parse(fs.readFileSync(path.join(profile,'fixture-ready.json'),'utf8')),x=>x.state==='READY');
  const backend=async()=>await (await fetch('http://127.0.0.1:'+p)).json();
  assert.equal((await backend()).pid,before.pid);
  const mailboxReceipt=phase=>JSON.parse(fs.readFileSync(path.join(profile,'UpgradeHandoff',requestId+'.json'),'utf8'));
  const request=async phase=>{
   let r;try{r=submitUpdateRequest(profile,{version:1,kind:'mcpgo-update-handoff',requestId,phase})}catch(e){console.log(JSON.stringify({fixture:'mailbox-submit',phase,code:e.code||null,reason:e.message,causeCode:e.cause?.code||null,causeType:e.cause?.name||null,causeReason:e.cause?.message||null}));throw e}assert.equal(r.status,'QUEUED');
   try{return await wait(()=>mailboxReceipt(phase),x=>['BLOCKED','UNKNOWN',phase==='prepare'?'HELD':'EXIT_REQUESTED'].includes(x.status))}catch(e){console.log(JSON.stringify({fixture:'mailbox-receipt',phase,code:e.code||null,reason:e.message}));throw e}
  };
  const opts={gate,profile,install,candidate,backup,journalRoot,requestId,artifact,artifactSha,expectedInstalled,expectedCandidate,
   preflight:async()=>gate.drainedFor(requestId)&&digestFile(pausedFile(profile))===durableHash,
   inspectHost:()=>client.inspect(),prepare:()=>request('prepare'),
   exit:async()=>{const receipt=await request('exit');const done=await controller.done;assert.equal(done.exitCode,0,done.output);return receipt},
   proveOffline:async()=>controller.p.exitCode===0,
   stage:async({artifact:a,candidate:c})=>{
    assert.equal(a,artifact);assert.equal(c,candidate);assert.equal(fs.existsSync(c),false);assert.equal(gate.blocked(),true);
    assert.throws(()=>gate.enter('autosend'),/MAINTENANCE/);
    assert.equal(treeManifest(path.join(backup,'installed')).digest,expectedInstalled);
    assert.equal(digestFile(pausedFile(path.join(backup,'profile'))),durableHash);
    assert.equal(digestFile(path.join(backup,'profile','AutoSend','usage.sqlite3')),dbHash);
    installer=run(a,['/S'],cleanEnv(),root);installerReceipt=await installer.done;
    assert.equal((await backend()).pid,before.pid);return installerReceipt;
   },
   proveInstallerStopped:async()=>installerReceipt?.status==='EXITED'&&installer.p.exitCode===installerReceipt.exitCode&&installerReceipt.signal===null,
   compatible:async(a,b)=>stageBrowserBundle({resourceRoot:a,userData:hostProfile}).id===stageBrowserBundle({resourceRoot:b,userData:hostProfile}).id,
   verifyInstalled:async()=>{assert.equal((await backend()).pid,before.pid);assert.equal(fs.readFileSync(path.join(install,'version.txt'),'utf8'),'new');return !fail},
   adoptHost:async generation=>{assert.equal(gate.blocked(),true);client=new BrowserServiceClient(config);return client.attach(generation)}
  };
  const outcome=await runHandoffUpgrade(opts);
  assert.equal(outcome.status,fail?'ROLLED_BACK':'VERIFIED',JSON.stringify(outcome));
  assert.equal(installerReceipt.exitCode,0);
  assert.equal(treeManifest(install).digest,fail?expectedInstalled:expectedCandidate);
  assert.equal(treeManifest(path.join(backup,'installed')).digest,expectedInstalled);
  assert.equal(digestFile(pausedFile(profile)),durableHash);assert.equal(digestFile(database),dbHash);
  assert.equal(digestFile(pausedFile(path.join(backup,'profile'))),durableHash);
  const restored=new DatabaseSync(database,{readOnly:true});assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM receipts').get().n,1);restored.close();
  const after=await client.inspect();assert.equal(after.generation,before.generation);assert.equal(after.hostPid,before.hostPid);assert.equal(after.pid,before.pid);
  assert.equal((await backend()).pid,before.pid);assert.equal(gate.blocked(),false);
  console.log(JSON.stringify({scope:'NSIS_PAYLOAD_FIXTURE_NO_PRODUCTION_SETUP',status:outcome.status,nsisExit:installerReceipt.exitCode,hostPid:after.hostPid,backendPid:after.pid,generation:after.generation,profilePreserved:true,backupVerified:true,artifactSha,requestId}));
  finished=true;
 });
}
