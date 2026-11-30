'use strict';
// Local trusted production adapter. No CLI/IPC/MCP endpoint or launch on import.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync,execFile}=require('node:child_process');
const {treeManifest}=require('../app/upgrade-runner.cjs');
const {fileDigest,runNativeRegisteredUpgrade}=require('../app/upgrade-orchestrator.cjs');
const {createGate}=require('../../terminal/maintenance-gate.cjs');
const WIN=path.win32,GUID='e9bd078d-ed23-53f1-a8c9-80da97d0e2c9',UN='Uninstall McpGo.exe';
const HEX=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/;
const VERSION=/^2\.1\.0-preview\.(\d+)-local\.\d+$/;
const BUILD_ROOT='E:\\McpGo-builds',BACKUP_ROOT='E:\\McpGo-backups';
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const norm=x=>WIN.normalize(x).toLowerCase();
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&norm(a)===norm(b);
const inside=(a,b)=>typeof a==='string'&&typeof b==='string'&&norm(a).startsWith(norm(b)+'\\');
const present=p=>{try{fs.lstatSync(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}};
const blocked=reason=>({status:'BLOCKED',reason,canInstall:false});
const GATES=Object.freeze({
 platform:'WINDOWS_REQUIRED',artifactIntegrity:'ARTIFACT_INTEGRITY_UNPROVEN',registry:'PRODUCTION_REGISTRATION_UNPROVEN',
 acl:'SCOPE_ACL_UNPROVEN',hostBundle:'BROWSER_BUNDLE_INCOMPATIBLE',nativeProtocol:'LEGACY_CONTROLLER_NO_NATIVE_HANDOFF',
 mailboxReady:'MAILBOX_NOT_READY',fenceReady:'MAINTENANCE_FENCE_NOT_READY',rollbackExact:'ROLLBACK_NOT_EXACT',
 candidateExact:'CANDIDATE_TREE_UNPROVEN',isolatedProductionProof:'PRODUCTION_NSIS_SCOPE_UNPROVEN',
 independentRunner:'INDEPENDENT_RUNNER_UNPROVEN',remoteCI:'REMOTE_CI_UNVERIFIED'
});
function assessProductionEvidence(e={}){
 const blockers=Object.entries(GATES).filter(([k])=>e[k]!==true).map(([,v])=>v);
 return {status:blockers.length?'BLOCKED':'READY_FOR_OWNER_REVIEW',blockers,canInstall:false};
}
function validFileRow(row,name){
 return row?.name===name&&row.kind==='file'&&Number.isSafeInteger(row.size)&&row.size>0&&HEX.test(row.sha||'');
}
function compareInstalledPayload(actual,payload,uninstaller){
 const expected=new Map(payload.files.map(r=>[r.name,r]));
 const unproven=!validFileRow(uninstaller,UN)||expected.has(UN);
 if(!unproven)expected.set(UN,uninstaller);
 const got=new Map(actual.files.map(r=>[r.name,r])),changed=[],missing=[],extra=[];
 for(const [name,row] of expected){if(!got.has(name))missing.push(name);else if(JSON.stringify(got.get(name))!==JSON.stringify(row))changed.push(name)}
 for(const name of got.keys())if(!expected.has(name))extra.push(name);
 return {exact:!unproven&&!changed.length&&!missing.length&&!extra.length,changed:changed.sort(),missing:missing.sort(),extra:extra.sort(),uninstallerProven:!unproven};
}
function expectedTree(payload,uninstaller){
 if(!validFileRow(uninstaller,UN)||payload.files.some(r=>r.name===UN))return null;
 const files=[...payload.files,uninstaller].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
 return sha(JSON.stringify(files));
}
function exactRegistration(r,install,version){
 return r?.machine===false&&same(r.location,install)&&r.version===version&&r.name==='McpGo '+version&&r.uninstall==='"'+WIN.join(install,UN)+'" /currentuser';
}
function retainedProcesses(rows,{install,profile,host,backend,artifactPaths}){
 if(!Array.isArray(rows)||!host||!backend||!host.created||!backend.created||!Number.isSafeInteger(host.pid)||host.pid<=0||!Number.isSafeInteger(backend.pid)||backend.pid<=0||host.pid===backend.pid||backend.parent!==host.pid)return false;
 const base=WIN.join(profile,'BrowserService','versions'),re=/^[a-f0-9]{64}\\node\\node\.exe$/i;
 if(!inside(host.exe,base)||!re.test(WIN.relative(base,host.exe))||!same(host.exe,backend.exe))return false;
 const match=(a,b)=>a.pid===b.pid&&a.parent===b.parent&&same(a.exe,b.exe)&&a.created===b.created;
 if(rows.filter(r=>r.pid===host.pid).length!==1||rows.filter(r=>r.pid===backend.pid).length!==1||
    !rows.some(r=>match(r,host))||!rows.some(r=>match(r,backend)))return false;
 return !rows.some(r=>{
  if(r.pid===host.pid||r.pid===backend.pid)return false;
  const name=String(r.name||WIN.basename(r.exe||'')).toLowerCase();
  if(!r.exe)return ['mcpgo.exe','node.exe','python.exe','pythonw.exe','tunnel-client.exe',UN.toLowerCase(),...artifactPaths.map(p=>WIN.basename(p).toLowerCase())].includes(name);
  return inside(r.exe,install)||inside(r.exe,profile)||artifactPaths.some(p=>same(r.exe,p))||name==='mcpgo.exe'||name===UN.toLowerCase()||artifactPaths.some(p=>WIN.basename(p).toLowerCase()===name);
 });
}
// A failed verification before launch may be corrected. An attempted launch
// permanently reserves that phase, even on a throw or time-out.
function createGuardedRegisteredExecutor({artifact,artifactSha,rollbackArtifact,rollbackSha,verify,launch}){
 let attempted=false,installKnown=false,rollbackAttempted=false,busy=false;
 return async({phase,artifact:file,artifactSha:hash}={})=>{
  const isInstall=phase==='install',isRollback=phase==='rollback';
  if(busy||(!isInstall&&!isRollback)||!same(file,isInstall?artifact:rollbackArtifact)||
     hash!==(isInstall?artifactSha:rollbackSha)||!HEX.test(hash||'')||
     (isInstall?attempted:!installKnown||rollbackAttempted))return blocked('REGISTERED_PHASE_REJECTED');
  busy=true;
  try{
   if(await verify(phase)!==true)return blocked('REGISTERED_SCOPE_NOT_PROVEN');
   if(isInstall)attempted=true;else rollbackAttempted=true;
   let r;try{r=await launch(isInstall?artifact:rollbackArtifact,phase)}catch{return {status:'UNKNOWN'}}
   if(r?.status!=='EXITED'||!Number.isInteger(r.exitCode))return {status:'UNKNOWN'};
   if(isInstall)installKnown=true;
   return {status:'EXITED',exitCode:r.exitCode};
  }catch{return blocked('REGISTERED_SCOPE_NOT_PROVEN')}
  finally{busy=false}
 };
}


function exact(p,kind){
 if(typeof p!=='string'||!WIN.isAbsolute(p))throw Error('PATH_UNTRUSTED');
 const st=fs.lstatSync(p);
 if(st.isSymbolicLink()||!same(fs.realpathSync(p),p)||(kind==='dir'?!st.isDirectory():!st.isFile()||st.nlink!==1))throw Error('PATH_UNTRUSTED');
 return p;
}
function fixedRoots(){
 if(process.platform!=='win32')throw Error('WINDOWS_REQUIRED');
 return {install:exact(WIN.join(process.env.LOCALAPPDATA,'Programs','McpGo'),'dir'),profile:exact(WIN.join(process.env.APPDATA,'mcpgo-windows'),'dir')};
}
function resolveBuild(spec){
 const v=VERSION.exec(spec?.version||'');
 if(!v||!new RegExp('^preview'+v[1]+'-\\d{8}$').test(spec?.buildDir||'')||
    !HEX.test(spec?.installerSha||'')||!HEX.test(spec?.asarSha||''))throw Error('BUILD_DESCRIPTOR_INVALID');
 const root=exact(WIN.join(BUILD_ROOT,spec.buildDir),'dir'),artifacts=exact(WIN.join(root,'artifacts'),'dir');
 const payload=exact(WIN.join(artifacts,'win-unpacked'),'dir'),artifact=exact(WIN.join(artifacts,'McpGo Setup '+spec.version+'.exe'),'file');
 const asar=exact(WIN.join(payload,'resources','app.asar'),'file');
 return {...spec,root,artifacts,payload,artifact,asar};
}
const q=s=>"'"+s.replace(/'/g,"''")+"'";
function powershell(code){
 const executable=WIN.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const command="[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$ErrorActionPreference='Stop';"+code;
 return {executable,args:['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')]};
}
function psJson(code){
 const p=powershell(code);
 return JSON.parse(execFileSync(p.executable,p.args,{windowsHide:true,encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024}).trim());
}
function windowsObservation(aclPaths){
 const keys=['HKLM:\\Software\\'+GUID,'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+GUID,'HKLM:\\Software\\WOW6432Node\\'+GUID,'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+GUID];
 return psJson("$r=Get-ItemProperty "+q('HKCU:\\Software\\'+GUID)+" -ErrorAction SilentlyContinue;"+
 "$u=Get-ItemProperty "+q('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+GUID)+" -ErrorAction SilentlyContinue;"+
 "$machine=$false;foreach($k in @("+keys.map(q).join(',')+")){if(Test-Path -LiteralPath $k){$machine=$true}};"+
 "$allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544');$aclOk=$true;"+
 "foreach($p in @("+aclPaths.map(q).join(',')+")){$i=Get-Item -LiteralPath $p;$a=Get-Acl -LiteralPath $p;if($i.Attributes -band [IO.FileAttributes]::ReparsePoint){$aclOk=$false};if($allowed -notcontains $a.GetOwner([Security.Principal.SecurityIdentifier]).Value){$aclOk=$false};foreach($e in $a.Access){if($e.AccessControlType -ne 'Allow' -or $allowed -notcontains $e.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value){$aclOk=$false}}};"+
 "$proc=@(Get-CimInstance Win32_Process|ForEach-Object {[ordered]@{pid=$_.ProcessId;parent=$_.ParentProcessId;exe=$_.ExecutablePath;name=$_.Name;created=if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{$null}}});"+
 "[ordered]@{registration=[ordered]@{location=$r.InstallLocation;version=$u.DisplayVersion;name=$u.DisplayName;uninstall=$u.UninstallString;machine=$machine};acl=$aclOk;processes=$proc}|ConvertTo-Json -Depth 5 -Compress");
}
function readNativeCapabilities(asarFile){
 const a=require('@electron/asar'),extract=n=>a.extractFile(asarFile,'app/'+n+'.cjs').toString('utf8');
 const version=JSON.parse(a.extractFile(asarFile,'package.json')).version;
 const main=extract('main'),runtime=extract('runtime'),browser=sha(a.extractFile(asarFile,'app/browser-service.cjs'));
 let native=false;try{native=main.includes('startUpdateMailbox')&&main.includes('maintenanceGate')&&runtime.includes('maintenanceGate')&&extract('update-mailbox').includes('submitUpdateRequest')&&extract('update-handoff').includes('createUpdateHandoff')}catch{}
 return {version,browser,native};
}
function markerReady(profile,rows,install){
 try{
  const file=exact(WIN.join(profile,'UpgradeHandoff','controller.json'),'file');
  if(fs.statSync(file).size>4096)return false;
  const m=JSON.parse(fs.readFileSync(file,'utf8')),age=Date.now()-m.updatedAt;
  return m.version===1&&UUID.test(m.controller||'')&&Number.isSafeInteger(m.pid)&&Number.isSafeInteger(m.updatedAt)&&age>=0&&age<=10000&&rows.some(r=>r.pid===m.pid&&same(r.exe,WIN.join(install,'McpGo.exe'))&&r.created);
 }catch{return false}
}
function fenceReady(profile){
 try{
  const root=exact(profile+'-maintenance','dir');exact(WIN.join(root,'claims'),'dir');
  return !present(WIN.join(root,'maintenance.json'));
 }catch{return false}
}


function independentRunner(rows,install,profile,builds){
 const byId=new Map(rows.map(r=>[r.pid,r]));let row=byId.get(process.pid),seen=new Set();
 if(!row||!same(row.exe,process.execPath))return false;
 while(row){
  if(seen.has(row.pid)||!row.exe||inside(row.exe,install)||inside(row.exe,profile)||builds.some(b=>inside(row.exe,b)))return false;
  seen.add(row.pid);
  if(same(row.exe,WIN.join(process.env.SystemRoot||'C:\\Windows','explorer.exe')))return true;
  if(row.parent===0)return true;
  const parent=byId.get(row.parent);if(!parent||!parent.created||!row.created||Date.parse(parent.created)>Date.parse(row.created))return false;
  row=parent;
 }
 return false;
}
function reviewedPair(pair,old,next,oldPayload,newPayload){
 if(pair?.version!==1||pair.namespace!==GUID||pair.environment!=='ISOLATED_WINDOWS_PRODUCTION_NAMESPACE'||
    pair.old?.installerSha!==old.installerSha||pair.next?.installerSha!==next.installerSha||
    pair.rollbackInstallerSha!==old.installerSha||pair.installScopeVerified!==true||pair.rollbackScopeVerified!==true||
    pair.noAutostartVerified!==true||pair.registryAndShortcutsVerified!==true||pair.logBoundaryVerified!==true||
    pair.retainedHostVerified!==true)return false;
 return HEX.test(pair.old.installedTreeSha||'')&&HEX.test(pair.next.installedTreeSha||'')&&
   expectedTree(oldPayload,pair.old.uninstaller)===pair.old.installedTreeSha&&
   expectedTree(newPayload,pair.next.uninstaller)===pair.next.installedTreeSha&&
   pair.rollbackTreeSha===pair.old.installedTreeSha;
}
function observeProduction(plan){
 const roots=fixedRoots(),old=resolveBuild(plan.old),next=resolveBuild(plan.next);
 const installedAsar=exact(WIN.join(roots.install,'resources','app.asar'),'file');
 const oldCap=readNativeCapabilities(installedAsar),newCap=readNativeCapabilities(next.asar);
 const installed=treeManifest(roots.install),oldPayload=treeManifest(old.payload),newPayload=treeManifest(next.payload);
 const oldAsarSha=fileDigest(installedAsar),actualUn=installed.files.find(r=>r.name===UN);
 const pair=plan.reviewedPair,isolated=reviewedPair(pair,old,next,oldPayload,newPayload);
 // A current uninstaller row is diagnostic, not independent rollback evidence.
 const diff=compareInstalledPayload(installed,oldPayload,isolated?pair.old.uninstaller:actualUn);
 const artifactIntegrity=fileDigest(old.artifact)===old.installerSha&&fileDigest(next.artifact)===next.installerSha&&
   fileDigest(old.asar)===old.asarSha&&fileDigest(next.asar)===next.asarSha&&oldAsarSha===old.asarSha&&
   oldCap.version===old.version&&newCap.version===next.version;
 const bundlePaths=['resources/mcpgo-runtime/node','resources/mcpgo-runtime/playwright/node_modules'];
 const hostBundle=oldCap.browser===newCap.browser&&bundlePaths.every(rel=>treeManifest(WIN.join(roots.install,rel)).digest===treeManifest(WIN.join(next.payload,rel)).digest);
 const aclPaths=[roots.install,roots.profile,old.root,old.artifacts,old.artifact,old.payload,next.root,next.artifacts,next.artifact,next.payload];
 const obs=windowsObservation(aclPaths);
 const evidence={platform:true,artifactIntegrity,registry:exactRegistration(obs.registration,roots.install,old.version),acl:obs.acl===true,hostBundle,
  nativeProtocol:oldCap.native&&newCap.native,mailboxReady:markerReady(roots.profile,obs.processes,roots.install),fenceReady:fenceReady(roots.profile),
  rollbackExact:isolated&&diff.exact&&installed.digest===pair.old.installedTreeSha,candidateExact:isolated,
  isolatedProductionProof:isolated,independentRunner:independentRunner(obs.processes,roots.install,roots.profile,[old.root,next.root]),
  remoteCI:/^[a-f0-9]{40}$/.test(next.source||'')&&plan.reviewedCI?.source===next.source&&plan.reviewedCI?.artifactSha===next.installerSha&&plan.reviewedCI?.status==='VERIFIED'};
 return {roots,old,next,installed,oldPayload,newPayload,aclPaths,obs,evidence,diff};
}
function inspectProductionUpgrade(plan){
 try{
  const o=observeProduction(plan);
  return {...assessProductionEvidence(o.evidence),evidence:o.evidence,versions:{installed:o.old.version,candidate:o.next.version},
   installedTreeSha:o.installed.digest,oldPayloadSha:o.oldPayload.digest,candidatePayloadSha:o.newPayload.digest,
   rollbackPayloadDiff:{...o.diff,uninstallerProven:o.evidence.isolatedProductionProof}};
 }catch{return blocked('PRODUCTION_OBSERVATION_UNAVAILABLE')}
}

// Fixed per-user silent standard NSIS command; /D is last, no /FORCERUN,
// no arbitrary arguments, no elevated invocation. Waits the process tree.
// A missing/invalid receipt is UNKNOWN, even when the shell exited.
function installerEnvironment(source,temp){
 const allowed=/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERNAME|USERDOMAIN|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i;
 return {...Object.fromEntries(Object.entries(source).filter(([k,v])=>allowed.test(k)&&typeof v==='string')),TEMP:temp,TMP:temp};
}
function launchStandard(artifact,install,workRoot){
 const p=powershell("$p=Start-Process -FilePath "+q(artifact)+" -ArgumentList @('/S','/currentuser',"+q('/D='+install)+") -WindowStyle Hidden -Wait -PassThru;[ordered]@{status='EXITED';exitCode=$p.ExitCode}|ConvertTo-Json -Compress");
 return new Promise(resolve=>execFile(p.executable,p.args,{windowsHide:true,timeout:600000,maxBuffer:65536,cwd:workRoot,env:installerEnvironment(process.env,WIN.join(workRoot,'tmp'))},(err,out)=>{
  if(err)return resolve({status:'UNKNOWN'});
  try{const r=JSON.parse(out.trim());resolve(r.status==='EXITED'&&Number.isInteger(r.exitCode)?r:{status:'UNKNOWN'})}
  catch{resolve({status:'UNKNOWN'})}
 }));
}
// Trusted owner-local invocation only. The caller must independently verify
// the reviewed pair/CI evidence and possess the actual scoped owner grant.
// Merely manufacturing an approval object is not authorization. There is no
// exposed command or automatic legacy bootstrap.
async function runProductionUpgrade(input,{approval,browserClient,requestId,workRoot,backup,verifyInstalled}={}){
 let o,plan;
 try{plan=JSON.parse(JSON.stringify(input));o=observeProduction(plan)}
 catch{return blocked('PRODUCTION_OBSERVATION_UNAVAILABLE')}
 const review=assessProductionEvidence(o.evidence);
 if(review.status!=='READY_FOR_OWNER_REVIEW')return review;
 if(!UUID.test(requestId||'')||approval?.requestId!==requestId||approval?.artifactSha!==o.next.installerSha||
    approval?.rollbackSha!==o.old.installerSha||approval?.installedTreeSha!==o.installed.digest||approval?.scope!=='MCPGO_LOCAL_REGISTERED_UPGRADE'||
    typeof verifyInstalled!=='function')return blocked('OWNER_APPROVAL_REQUIRED');
 let opts;
 try{
  const {BrowserServiceClient}=require('../app/browser-service.cjs');
  const {roots,old,next,aclPaths}=o;
  exact(workRoot,'dir');exact(WIN.join(workRoot,'tmp'),'dir');exact(WIN.dirname(backup),'dir');
  if(!inside(workRoot,BUILD_ROOT)||inside(workRoot,old.root)||inside(workRoot,next.root)||same(workRoot,old.root)||same(workRoot,next.root)||!inside(backup,BACKUP_ROOT)||present(backup)||
     !(browserClient instanceof BrowserServiceClient)||!same(browserClient.config.userData,roots.profile))return blocked('PRODUCTION_ADAPTER_SCOPE_INVALID');
  const extended=[...aclPaths,workRoot,WIN.join(workRoot,'tmp'),WIN.dirname(backup),roots.profile+'-maintenance',WIN.join(roots.profile+'-maintenance','claims')];
  const observe=()=>windowsObservation(extended);
  const scope=async()=>{
   try{
    for(const dir of [roots.install,roots.profile,old.root,old.payload,next.root,next.payload,workRoot,WIN.dirname(backup)])exact(dir,'dir');
    const v=observe();
    return v.acl===true&&v.registration.machine===false&&
     (exactRegistration(v.registration,roots.install,old.version)||exactRegistration(v.registration,roots.install,next.version))&&
     fileDigest(old.artifact)===old.installerSha&&fileDigest(next.artifact)===next.installerSha&&
     treeManifest(next.payload).digest===o.newPayload.digest;
   }catch{return false}
  };
  if(!await scope())return blocked('PRODUCTION_ADAPTER_SCOPE_INVALID');
  const hp=await browserClient.inspect(),rows=observe().processes;
  const host=rows.find(r=>r.pid===hp.hostPid),backend=rows.find(r=>r.pid===hp.pid);
  if(!host||!backend||!host.created||!backend.created||backend.parent!==host.pid)return blocked('RETAINED_HOST_UNPROVEN');
  const gate=createGate(roots.profile+'-maintenance');
  const offline=async()=>retainedProcesses(observe().processes,{...roots,host,backend,artifactPaths:[old.artifact,next.artifact]});
  const waitForControllerExit=async()=>{const end=performance.now()+30000;while(performance.now()<end){if(await offline())return true;await new Promise(r=>setTimeout(r,250))}return false};
  const registration=async tag=>exactRegistration(observe().registration,roots.install,tag==='old'?old.version:next.version);
  const execute=createGuardedRegisteredExecutor({artifact:next.artifact,artifactSha:next.installerSha,rollbackArtifact:old.artifact,rollbackSha:old.installerSha,
   verify:async phase=>gate.drainedFor(requestId)&&await scope()===true&&await offline()===true&&await registration(phase==='install'?'old':'new')===true&&
     treeManifest(roots.install).digest===(phase==='install'?o.installed.digest:plan.reviewedPair.next.installedTreeSha)&&gate.drainedFor(requestId),
   launch:file=>launchStandard(file,roots.install,workRoot)});
  opts={gate,requestId,profile:roots.profile,install:roots.install,candidate:next.payload,backup,journalRoot:workRoot,
   artifact:next.artifact,artifactSha:next.installerSha,expectedInstalled:o.installed.digest,expectedCandidate:plan.reviewedPair.next.installedTreeSha,
   browserClient,waitForControllerExit,proveOffline:offline,preflight:async()=>gate.drainedFor(requestId)&&await scope()===true,
   compatible:async()=>o.evidence.hostBundle===true,verifyInstalled,
   standard:{rollbackArtifact:old.artifact,rollbackSha:old.installerSha,hostRuntime:roots.profile,scope,execute,proveStopped:offline,verifyRegistration:registration}};
 }catch{return blocked('PRODUCTION_ADAPTER_UNAVAILABLE')}
 // Do not transform an uncertain execution into a clean preflight refusal.
 try{return await runNativeRegisteredUpgrade(opts)}
 catch{return {status:'RECOVERY_REQUIRED',reason:'COORDINATOR_RESULT_UNKNOWN',canInstall:false}}
}
module.exports={assessProductionEvidence,compareInstalledPayload,exactRegistration,retainedProcesses,createGuardedRegisteredExecutor,inspectProductionUpgrade,runProductionUpgrade,installerEnvironment};
