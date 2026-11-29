'use strict';
// Owner-local fixture only. Fixed paths, hashes and namespace from the prior
// verified standard NSIS run. No generic installer runner or production launch.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict'),net=require('node:net');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {DatabaseSync}=require('node:sqlite');
const {FIXTURE}=require('./nsis-fixture-config.cjs');
const {createGate}=require('../../terminal/maintenance-gate.cjs');
const {treeManifest}=require('../app/upgrade-runner.cjs');
const {runHandoffUpgrade,runNativeRegisteredUpgrade,fileDigest}=require('../app/upgrade-orchestrator.cjs');
const {BrowserServiceClient}=require('../app/browser-service.cjs');
const {submitUpdateRequest}=require('../app/update-mailbox.cjs');
const root='E:\\McpGo-builds\\registered-nsis-handoff-20261129',install=FIXTURE.install;
const evidence=path.join(FIXTURE.root,'evidence'),oldBackup='E:\\McpGo-backups\\namespaced-nsis-20261129\\fixture-v1\\installed';
const tags=['v1','v2'],sha={
 v1:'16705db465dfb1c4298d0a5e537d7bec09fe322da0a9fddd9b848a16361e2cdd',
 v2:'ef177b37ddc708eca5cee77a8de21004a36401ea78f8681c6f28b9755e657f6a'
};
const exe=tag=>path.join(FIXTURE.root,tag,'McpGo-NsisFixture-'+tag+'.exe');
const payload=tag=>path.join(FIXTURE.root,tag,'win-unpacked');
const unname='Uninstall McpGo-NsisFixture-20261129.exe',appname=FIXTURE.executableName+'.exe';
const ver=tag=>'2.1.0-preview.46-fixture.'+(tag==='v1'?1:2);
const json=p=>JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const hash=p=>fileDigest(p);
const q=s=>"'"+s.replace(/'/g,"''")+"'";
const ps=code=>execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',code],{windowsHide:true,encoding:'utf8',timeout:30000}).trim();
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(read,check,ms=12000){const end=Date.now()+ms;while(Date.now()<end){try{const x=await read();if(check(x))return x}catch{}await delay(50)}throw Error('FIXTURE_EVIDENCE_TIMEOUT')}
async function port(){const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p}
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|USERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
function run(exe,args,extra={}){const p=spawn(exe,args,{cwd:root,env:{...env,...extra},windowsHide:true,stdio:['ignore','pipe','pipe']});let out='';p.stdout.on('data',b=>{out=(out+b).slice(-2000)});p.stderr.on('data',b=>{out=(out+b).slice(-2000)});return {p,done:once(p,'close').then(([exitCode,signal])=>({status:'EXITED',exitCode,signal,out}))}}
const guid=FIXTURE.guid,reg='HKCU:\\Software\\'+guid,unreg='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+guid;
function registration(){
 return JSON.parse(ps("$r=Get-ItemProperty "+q(reg)+" -ErrorAction SilentlyContinue;$u=Get-ItemProperty "+q(unreg)+" -ErrorAction SilentlyContinue;[ordered]@{location=$r.InstallLocation;version=$u.DisplayVersion;name=$u.DisplayName;uninstall=$u.UninstallString}|ConvertTo-Json -Compress"));
}
function exactRegistration(tag){const r=registration();return r.location===install&&r.version===ver(tag)&&r.name===FIXTURE.productName+' '+ver(tag)&&r.uninstall==='"'+path.join(install,unname)+'" /currentuser'}
const baseline=json(path.join(evidence,'isolation-baseline.json'));
function scope(){
 if(ps("(Get-Acl -LiteralPath "+q(root)+").AreAccessRulesProtected")!=='True')return false;
 for(const p of [root,FIXTURE.root,install].filter(fs.existsSync))if(fs.lstatSync(p).isSymbolicLink()||fs.realpathSync(p).toLowerCase()!==p.toLowerCase())return false;
 const result=ps("$ErrorActionPreference='Stop';$base=Get-Content "+q(path.join(evidence,'isolation-baseline.json'))+" -Raw|ConvertFrom-Json;$app=Join-Path $env:LOCALAPPDATA 'Programs\\McpGo';foreach($p in $base.productionFiles.PSObject.Properties){if((Get-FileHash (Join-Path $app $p.Name)).Hash -ne $p.Value){throw 'PRODUCTION_FILE_CHANGED'}};foreach($p in $base.productionRegistry.PSObject.Properties){$item=Get-Item $p.Name;$values=[ordered]@{};foreach($n in ($item.GetValueNames()|Sort-Object)){$values[$n]=$item.GetValue($n)};$bytes=[Text.Encoding]::UTF8.GetBytes(($values|ConvertTo-Json -Compress -Depth 4));if([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-','') -ne $p.Value){throw 'PRODUCTION_REGISTRY_CHANGED'}};$log=Join-Path $env:APPDATA 'McpGo\\Onboarding\\Logs\\installer-events.log';if(Test-Path $log){throw 'PRODUCTION_LOG_CHANGED'};foreach($k in @("+['HKLM:\\Software\\'+guid,'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+guid,'HKLM:\\Software\\WOW6432Node\\'+guid,'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+guid].map(q).join(',')+")){if(Test-Path $k){throw 'MACHINE_INSTALL'}};'SCOPE_OK'");
 return result==='SCOPE_OK';
}
function stopped(){
 return ps("$prefix="+q(FIXTURE.root+'\\')+";$p=@(Get-CimInstance Win32_Process|Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)});$p.Count")==='0';
}
function verifyPayload(tag){
 assert.equal(exactRegistration(tag),true);
 const actual=treeManifest(install),expected=treeManifest(payload(tag)),map=new Map(actual.files.map(x=>[x.name,x]));
 for(const row of expected.files)assert.deepEqual(map.get(row.name),row);
 const extras=actual.files.filter(x=>!expected.files.some(y=>y.name===x.name));
 assert.deepEqual(extras.map(x=>x.name).sort(),[unname,'fixture-install.log'].sort());
 const prior=json(path.join(evidence,tag==='v1'?'install-v1.result.json':'upgrade-v2.result.json'));
 assert.equal(hash(path.join(install,unname)),prior.proof.uninstallerSHA.toLowerCase());
 assert.equal(hash(path.join(install,'fixture-install.log')),hash(path.join(oldBackup,'fixture-install.log')));
 return actual.digest;
}
async function installer(tag,phase){
 assert.equal(scope(),true);assert.equal(stopped(),true);assert.equal(hash(exe(tag)),sha[tag]);
 const marker=path.join(root,phase+'.intent.json');
 fs.writeFileSync(marker,JSON.stringify({tag,phase,sha:sha[tag],time:Date.now()}),{flag:'wx'});
 // Start-Process -Wait on Windows waits the spawned process tree. Independent
 // exact namespace process and installed-state checks follow before any rollback.
 const cmd="$ErrorActionPreference='Stop';$p=Start-Process -FilePath "+q(exe(tag))+" -ArgumentList @('/S','/currentuser',"+q('/D='+install)+") -WindowStyle Hidden -Wait -PassThru;exit $p.ExitCode";
 const r=await run('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',cmd]).done;
 if(r.signal!==null||!stopped())return {status:'UNKNOWN'};
 fs.writeFileSync(path.join(root,phase+'.exit.json'),JSON.stringify({exitCode:r.exitCode}),{flag:'wx'});
 return r;
}
async function scenario(from,to,forceFailure,digests,suffix='',shared=false){
 const name=from+'-to-'+to+(forceFailure?'-forced-rollback':'-success')+suffix,dir=path.join(root,name);fs.mkdirSync(dir);
 const profile=path.join(dir,'profile'),hostRuntime=shared?profile:path.join(dir,'host'),resource=path.join(dir,'host-resources'),gateRoot=path.join(dir,'gate'),journalRoot=path.join(dir,'journal'),backup=path.join(dir,'backup');
 for(const d of new Set([profile,hostRuntime,resource,gateRoot,journalRoot]))fs.mkdirSync(d);
 const taskfile=path.join(profile,shared?'AutoSend/tasks.json':'tasks.json');
 if(shared){
  fs.mkdirSync(path.join(profile,'AutoSend'));fs.mkdirSync(path.join(profile,'Messaging'));fs.mkdirSync(path.join(profile,'browser-artifacts','autosend'),{recursive:true});
  fs.writeFileSync(path.join(profile,'AutoSend','control-token'),'synthetic-control-token');fs.writeFileSync(path.join(profile,'AutoSend','message-key'),'synthetic-message-key');
  fs.writeFileSync(path.join(profile,'settings.json'),JSON.stringify({fixture:true,paused:true}));
  fs.writeFileSync(path.join(profile,'AutoSend','tab-consent.json'),JSON.stringify({fixture:true}));
  const messages=new DatabaseSync(path.join(profile,'Messaging','messages.sqlite3'));messages.exec("CREATE TABLE messages(id TEXT PRIMARY KEY);INSERT INTO messages VALUES('synthetic')");messages.close();
 }
 fs.writeFileSync(taskfile,JSON.stringify({tasks:[{id:'fixture',enabled:false,delivery_count:13}]}));
 const dbfile=path.join(profile,shared?'AutoSend/usage.sqlite3':'usage.sqlite3'),db=new DatabaseSync(dbfile);db.exec("CREATE TABLE receipts(id TEXT PRIMARY KEY);INSERT INTO receipts VALUES('fixture')");db.close();
 const dh=hash(dbfile),th=hash(taskfile);
 const cli=path.join(resource,'playwright','node_modules','@playwright','mcp','cli.js');fs.mkdirSync(path.dirname(cli),{recursive:true});fs.mkdirSync(path.join(resource,'node'));
 fs.copyFileSync(process.execPath,path.join(resource,'node','node.exe'));
 fs.writeFileSync(cli,"const http=require('node:http');const a=process.argv;const p=Number(a[a.indexOf('--port')+1]);http.createServer((q,r)=>r.end(JSON.stringify({pid:process.pid}))).listen(p,'127.0.0.1');");
 const p=await port(),gate=createGate(gateRoot),requestId=crypto.randomUUID();
 const config={resourceRoot:resource,userData:hostRuntime,token:'synthetic-registered-nsis-fixture-only',
 args:['--host','127.0.0.1','--port',String(p),'--extension','--background','--shared-browser-context'],
 environment:{PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend',PLAYWRIGHT_MCP_SESSION_COLOR:'blue'},leaseMs:120000,holdMs:600000};
 const script=path.join(dir,'controller.cjs'),modules=Object.fromEntries(['browser-service','update-handoff','update-mailbox','upgrade-safety'].map(n=>[n,path.resolve(__dirname,'../app/'+n+'.cjs')]));
 fs.writeFileSync(script,[
 "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
 "const {BrowserServiceClient}=require("+JSON.stringify(modules['browser-service'])+");",
 "const {createUpdateHandoff}=require("+JSON.stringify(modules['update-handoff'])+");",
 "const {snapshotSensitiveState}=require("+JSON.stringify(modules['upgrade-safety'])+");",
 "const {startUpdateMailbox}=require("+JSON.stringify(modules['update-mailbox'])+");",
 "const {createGate}=require("+JSON.stringify(path.resolve(__dirname,'../../terminal/maintenance-gate.cjs'))+");",
 "const {config,profile,gateRoot,shared,taskfile}=JSON.parse(process.env.FIXTURE_CONFIG);",
 "(async()=>{const gate=createGate(gateRoot),client=new BrowserServiceClient(config),first=await client.ensure();let mailbox;",
 "const c=createUpdateHandoff({profile,preflight:async id=>({status:gate.drainedFor(id)?'READY_FOR_BACKUP':'BLOCKED'}),fingerprint:()=>crypto.createHash('sha256').update(shared?JSON.stringify(snapshotSensitiveState(profile)):fs.readFileSync(taskfile)).digest('hex'),",
 "hold:async()=>{const h=await client.hold(first.generation);return {status:'HELD',leaseUntil:h.leaseUntil}},",
 "confirmHeld:async()=>{const h=await client.inspect();return {generation:h.generation,hostPid:h.hostPid,backendPid:h.pid,leaseUntil:h.leaseUntil}},",
 "requestQuit:()=>setImmediate(()=>{mailbox.close();process.exit(0)})});",
 "mailbox=startUpdateMailbox({profile,handle:r=>c.handle(r),intervalMs:50});fs.writeFileSync(path.join(profile,'fixture-ready.json'),JSON.stringify(first));setInterval(()=>{},1000);",
 "})().catch(e=>{console.error(e.message);process.exitCode=1});"
 ].join('\n'));
 const controller=run(process.execPath,[script],{FIXTURE_CONFIG:JSON.stringify({config,profile,gateRoot,shared,taskfile})});let client=new BrowserServiceClient(config),before;
 try{
  before=await wait(()=>json(path.join(profile,'fixture-ready.json')),x=>x.state==='READY');
  const backend=async()=>await (await fetch('http://127.0.0.1:'+p)).json();
  assert.equal((await backend()).pid,before.pid);
  const request=async phase=>{assert.equal(submitUpdateRequest(profile,{version:1,kind:'mcpgo-update-handoff',requestId,phase}).status,'QUEUED');return wait(()=>json(path.join(profile,'UpgradeHandoff',requestId+'.json')),x=>['BLOCKED','UNKNOWN',phase==='prepare'?'HELD':'EXIT_REQUESTED'].includes(x.status))};
  const calls=[];
  const opts={gate,profile,install,candidate:payload(to),backup,journalRoot,requestId,artifact:exe(to),artifactSha:sha[to],expectedInstalled:digests[from],expectedCandidate:digests[to],
   preflight:async()=>gate.drainedFor(requestId)&&hash(taskfile)===th&&hash(dbfile)===dh,
   inspectHost:()=>client.inspect(),prepare:()=>request('prepare'),
   exit:async()=>{const receipt=await request('exit');assert.equal((await controller.done).exitCode,0);return receipt},
   proveOffline:async()=>controller.p.exitCode===0,
   compatible:async(a,b)=>{
    for(const n of ['node','playwright/node_modules']){const rel=path.join('resources','mcpgo-runtime',n);if(treeManifest(path.join(a,rel)).digest!==treeManifest(path.join(b,rel)).digest)return false}
    const asar=require('@electron/asar');return asar.extractFile(path.join(a,'resources','app.asar'),'app/browser-service.cjs').equals(asar.extractFile(path.join(b,'resources','app.asar'),'app/browser-service.cjs'));
   },
   verifyInstalled:async()=>{assert.equal((await backend()).pid,before.pid);return !forceFailure},
   adoptHost:async gen=>{assert.equal(gate.blocked(),true);client=new BrowserServiceClient(config);return client.attach(gen)},
   standard:{rollbackArtifact:exe(from),rollbackSha:sha[from],hostRuntime,scope:async()=>scope(),proveStopped:async()=>stopped(),
    verifyRegistration:async tag=>exactRegistration(tag==='old'?from:to),
    execute:async({artifact,phase})=>{try{assert.equal(gate.blocked(),true);assert.throws(()=>gate.enter('autosend'),/MAINTENANCE/);assert.equal(treeManifest(path.join(backup,'installed')).digest,digests[from]);const tag=phase==='install'?to:from;assert.equal(artifact,exe(tag));calls.push(phase);const r=await installer(tag,name+'-'+phase);assert.equal((await backend()).pid,before.pid);return r}catch(e){console.error('FIXTURE_EXECUTE_ERROR',e.message);throw e}}}
  };
  const result=shared?await runNativeRegisteredUpgrade({...opts,browserClient:client,waitForControllerExit:async()=>{const r=await controller.done;return r.exitCode===0&&r.signal===null}}):await runHandoffUpgrade(opts);assert.equal(result.status,forceFailure?'ROLLED_BACK':'VERIFIED',JSON.stringify(result));
  assert.deepEqual(calls,forceFailure?['install','rollback']:['install']);assert.equal(verifyPayload(forceFailure?from:to),digests[forceFailure?from:to]);
  assert.equal(hash(dbfile),dh);assert.equal(hash(taskfile),th);assert.equal(gate.blocked(),false);
  const after=await client.inspect();assert.equal(after.hostPid,before.hostPid);assert.equal(after.pid,before.pid);assert.equal(after.generation,before.generation);assert.equal((await backend()).pid,before.pid);
  if(shared){
   const manifest=json(path.join(backup,'manifest.json'));
   assert.equal(manifest.profileMode,'retained-browser-lease-v1');
   assert.equal(treeManifest(profile,{omitBrowserLease:true}).digest,manifest.profile.digest);
   assert.equal(treeManifest(path.join(backup,'profile')).digest,manifest.profile.digest);
   assert.equal(fs.existsSync(path.join(backup,'profile','AutoSend','browser-generation.json')),false);
   assert.equal(json(path.join(profile,'AutoSend','browser-generation.json')).leaseUntil,after.leaseUntil);
   const md=new DatabaseSync(path.join(profile,'Messaging','messages.sqlite3'),{readOnly:true});assert.equal(md.prepare('PRAGMA integrity_check').get().integrity_check,'ok');md.close();
  }
  const rd=new DatabaseSync(dbfile,{readOnly:true});assert.equal(rd.prepare('PRAGMA integrity_check').get().integrity_check,'ok');rd.close();
  const proof={name,status:result.status,hostPid:after.hostPid,backendPid:after.pid,generation:after.generation,calls,profilePreserved:true,registryVerified:true,sharedProfile:shared,nativeBridge:shared,requestId};
  fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(proof,null,2),{flag:'wx'});console.log(JSON.stringify(proof));
 }finally{
  // Only owned fixture controller/host; preserve all evidence if any failure.
  if(controller.p.exitCode===null&&!controller.p.killed){controller.p.kill();await Promise.race([controller.done,delay(2000)])}
  if(before){const h=await client.inspect();if(h.state==='READY'&&h.generation===before.generation)assert.equal(await client.stopAndWait(h.generation),true)}
 }
}
(async()=>{
 assert.equal(process.platform,'win32');const mode=process.argv[2];assert.ok(['--run-isolated','--continue-reconciled-v1','--diagnose-reconciled-v2','--same-profile-v1'].includes(mode));assert.equal(process.argv.length,3);
 if(mode==='--same-profile-v1'){
  const digests=json(path.join(root,'pinned-installed-trees.json'));
  for(const [name,status,old] of [['v2-to-v1-forced-rollback-diagnostic-20261129b','ROLLED_BACK','v2'],['v2-to-v1-success-diagnostic-20261129b','VERIFIED','v2']]){
   const prior=path.join(root,name),result=json(path.join(prior,'result.json')),manifest=json(path.join(prior,'backup','manifest.json'));
   assert.equal(result.status,status);assert.equal(treeManifest(path.join(prior,'backup','installed')).digest,digests[old]);
   assert.equal(treeManifest(path.join(prior,'profile')).digest,manifest.profile.digest);assert.equal(treeManifest(path.join(prior,'backup','profile')).digest,manifest.profile.digest);
   assert.equal(fs.existsSync(path.join(prior,'gate','maintenance.json')),false);
   const revoked=json(path.join(prior,'host','AutoSend','browser-generation.json'));assert.equal(revoked.pid,0);assert.equal(revoked.leaseUntil,0);
  }
  assert.equal(scope(),true);assert.equal(stopped(),true);assert.equal(verifyPayload('v1'),digests.v1);
  const proc=ps("$prefix="+q(root+'\\')+";$p=@(Get-CimInstance Win32_Process|Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)});$p.Count");assert.equal(proc,'0');
  await scenario('v1','v2',true,digests,'-same-profile-20261129c',true);
  assert.equal(verifyPayload('v1'),digests.v1);
  await scenario('v1','v2',false,digests,'-same-profile-20261129c',true);
  assert.equal(verifyPayload('v2'),digests.v2);assert.equal(scope(),true);assert.equal(stopped(),true);
  console.log('REGISTERED_NSIS_SAME_PROFILE_NATIVE_VERIFIED');return;
 }
 if(mode==='--diagnose-reconciled-v2'){
  // New requests, not a replay of either unresolved handoff. Preserve both old
  // fences and prove the latest installed effect and stopped fixture processes.
  const digests=json(path.join(root,'pinned-installed-trees.json'));
  for(const [name,old] of [['v2-to-v1-success','v2'],['v1-to-v2-forced-rollback','v1']]){
   const prior=path.join(root,name),marker=json(path.join(prior,'gate','maintenance.json'));
   const outcome=json(path.join(prior,'journal',marker.id+'.json')),exit=json(path.join(root,name+'-install.exit.json'));
   assert.equal(outcome.status,'RECOVERY_REQUIRED');assert.equal(exit.exitCode,0);
   const revoked=json(path.join(prior,'host','AutoSend','browser-generation.json'));assert.equal(revoked.pid,0);assert.equal(revoked.leaseUntil,0);
   const manifest=json(path.join(prior,'backup','manifest.json'));
   assert.equal(treeManifest(path.join(prior,'backup','installed')).digest,digests[old]);
   assert.equal(treeManifest(path.join(prior,'profile')).digest,manifest.profile.digest);
   assert.equal(treeManifest(path.join(prior,'backup','profile')).digest,manifest.profile.digest);
  }
  assert.equal(scope(),true);assert.equal(stopped(),true);assert.equal(verifyPayload('v2'),digests.v2);
  const proc=ps("$prefix="+q(root+'\\')+";$p=@(Get-CimInstance Win32_Process|Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)});$p.Count");assert.equal(proc,'0');
  const suffix='-diagnostic-20261129b';
  fs.writeFileSync(path.join(root,'diagnostic-20261129b-reconciliation.json'),JSON.stringify({status:'INSTALLATION_RECONCILED_HOSTS_STOPPED',oldFencesRetained:true,actual:digests.v2}),{flag:'wx'});
  await scenario('v2','v1',true,digests,suffix);
  assert.equal(verifyPayload('v2'),digests.v2);
  await scenario('v2','v1',false,digests,suffix);
  assert.equal(verifyPayload('v1'),digests.v1);assert.equal(scope(),true);assert.equal(stopped(),true);
  console.log('REGISTERED_NSIS_DIAGNOSTIC_VERIFIED');return;
 }
 if(mode==='--continue-reconciled-v1'){
  const prior=path.join(root,'v2-to-v1-success'),marker=json(path.join(prior,'gate','maintenance.json'));
  const outcome=json(path.join(prior,'journal',marker.id+'.json')),exit=json(path.join(root,'v2-to-v1-success-install.exit.json'));
  assert.equal(outcome.status,'RECOVERY_REQUIRED');assert.equal(exit.exitCode,0);
  assert.equal(scope(),true);assert.equal(stopped(),true);
  const proc=ps("$prefix="+q(root+'\\')+";$p=@(Get-CimInstance Win32_Process|Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)});$p.Count");assert.equal(proc,'0');
  const revoked=json(path.join(prior,'host','AutoSend','browser-generation.json'));assert.equal(revoked.pid,0);assert.equal(revoked.leaseUntil,0);
  const digests=json(path.join(root,'pinned-installed-trees.json')),manifest=json(path.join(prior,'backup','manifest.json'));
  assert.equal(verifyPayload('v1'),digests.v1);assert.equal(treeManifest(oldBackup).digest,digests.v1);assert.equal(treeManifest(path.join(prior,'backup','installed')).digest,digests.v2);assert.equal(treeManifest(path.join(prior,'profile')).digest,manifest.profile.digest);assert.equal(treeManifest(path.join(prior,'backup','profile')).digest,manifest.profile.digest);
  fs.writeFileSync(path.join(root,'prior-reconciliation.json'),JSON.stringify({status:'INSTALLATION_RECONCILED_HOST_STOPPED',oldRequest:marker.id,oldFenceRetained:true,actual:digests.v1,newWork:'DISTINCT_REVERSE_FIXTURE_ONLY'}),{flag:'wx'});
  await scenario('v1','v2',true,digests);
  assert.equal(scope(),true);assert.equal(verifyPayload('v1'),digests.v1);
  await scenario('v1','v2',false,digests);
  assert.equal(scope(),true);assert.equal(verifyPayload('v2'),digests.v2);
  const un=path.join(install,unname),unsha=json(path.join(evidence,'upgrade-v2.result.json')).proof.uninstallerSHA.toLowerCase();assert.equal(hash(un),unsha);
  fs.writeFileSync(path.join(root,'uninstall-v2.intent.json'),JSON.stringify({unsha}),{flag:'wx'});
  const result=await run('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',"$p=Start-Process -FilePath "+q(un)+" -ArgumentList @('/S','/currentuser') -Wait -WindowStyle Hidden -PassThru;exit $p.ExitCode"]).done;
  assert.equal(result.exitCode,0);assert.equal(fs.existsSync(install),false);assert.equal(registration().version,null);assert.equal(scope(),true);
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({status:'VERIFIED',scope:'ISOLATED_STANDARD_NSIS_AND_SIMULATED_BROWSER_BACKEND',digests,priorTest:'RECOVERY_REQUIRED_RECONCILED_NOT_ACCEPTED',uninstalled:true}),{flag:'wx'});console.log('REGISTERED_NSIS_HANDOFF_VERIFIED');return;
 }
 assert.equal(scope(),true);assert.equal(stopped(),true);assert.equal(fs.existsSync(install),false);assert.equal(registration().version,null);
 for(const tag of tags)assert.equal(hash(exe(tag)),sha[tag]);
 const init=await installer('v2','initial-v2');assert.equal(init.exitCode,0);
 const digests={v1:treeManifest(oldBackup).digest,v2:verifyPayload('v2')};
 fs.writeFileSync(path.join(root,'pinned-installed-trees.json'),JSON.stringify(digests),{flag:'wx'});
 await scenario('v2','v1',false,digests);
 await scenario('v1','v2',true,digests);
 assert.equal(scope(),true);assert.equal(stopped(),true);
 // Uninstall only the exact independently verified isolated v1.
 assert.equal(verifyPayload('v1'),digests.v1);
 const un=path.join(install,unname),unsha=json(path.join(evidence,'install-v1.result.json')).proof.uninstallerSHA.toLowerCase();
 assert.equal(hash(un),unsha);fs.writeFileSync(path.join(root,'uninstall.intent.json'),JSON.stringify({unsha}),{flag:'wx'});
 const result=await run('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',"$p=Start-Process -FilePath "+q(un)+" -ArgumentList @('/S','/currentuser') -Wait -WindowStyle Hidden -PassThru;exit $p.ExitCode"]).done;
 assert.equal(result.exitCode,0);assert.equal(fs.existsSync(install),false);assert.equal(registration().version,null);assert.equal(scope(),true);
 fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({status:'VERIFIED',scope:'ISOLATED_STANDARD_NSIS_AND_SIMULATED_BROWSER_BACKEND',digests,uninstalled:true}),{flag:'wx'});console.log('REGISTERED_NSIS_HANDOFF_VERIFIED');
})().catch(e=>{console.error(e.stack);process.exitCode=1});
