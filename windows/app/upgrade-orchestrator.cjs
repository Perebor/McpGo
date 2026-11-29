'use strict';
// Trusted local orchestration only. The installer adapter must be isolated,
// write only a fresh staged payload and independently prove process termination.
// This module is not a CLI, renderer route, or permission to launch production NSIS.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {treeManifest,runDirectoryUpgrade,verifiedCopy}=require('./upgrade-runner.cjs');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{64}$/;
const norm=p=>process.platform==='win32'?p.toLowerCase():p;
const exists=p=>{try{fs.lstatSync(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}};
function exactPath(p,kind){
 if(typeof p!=='string'||!path.isAbsolute(p))throw Error('PATH_UNTRUSTED');
 const resolved=path.resolve(p),s=fs.lstatSync(resolved);
 if(s.isSymbolicLink()||norm(fs.realpathSync(resolved))!==norm(resolved)||
   (kind==='directory'?!s.isDirectory():!s.isFile()||s.nlink!==1))throw Error('PATH_UNTRUSTED');
 return resolved;
}
function freshPath(p){
 if(typeof p!=='string'||!path.isAbsolute(p))throw Error('PATH_UNTRUSTED');
 const resolved=path.resolve(p);
 exactPath(path.dirname(resolved),'directory');
 if(exists(resolved))throw Error('DESTINATION_EXISTS');
 return resolved;
}
function disjoint(paths){
 for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++){
  const a=norm(paths[i]),b=norm(paths[j]);
  if(a===b||a.startsWith(b+path.sep)||b.startsWith(a+path.sep))throw Error('PATH_OVERLAP');
 }
}
function fileDigest(file){
 exactPath(file,'file');const fd=fs.openSync(file,'r'),h=crypto.createHash('sha256'),buf=Buffer.allocUnsafe(1024*1024);
 try{
  const before=fs.fstatSync(fd);
  if(before.size>1024*1024*1024)throw Error('INSTALLER_TOO_LARGE');
  let total=0;for(;;){const n=fs.readSync(fd,buf,0,buf.length,null);if(!n)break;total+=n;h.update(buf.subarray(0,n))}
  const after=fs.lstatSync(file);
  if(total!==before.size||after.size!==before.size||after.ino!==before.ino||after.mtimeMs!==before.mtimeMs||after.isSymbolicLink())throw Error('INSTALLER_CHANGED');
  return h.digest('hex');
 }finally{fs.closeSync(fd)}
}
function proof(p,minLease=10000){
 const remaining=p?.leaseUntil-Date.now();
 return p?.state==='READY'&&UUID.test(p.generation||'')&&Number.isSafeInteger(p.hostPid)&&p.hostPid>0&&Number.isSafeInteger(p.pid)&&p.pid>0&&p.hostPid!==p.pid&&Number.isSafeInteger(p.leaseUntil)&&remaining>=minLease&&remaining<=900000;
}
function sameHost(a,b,minLease=10000){
 return proof(b,minLease)&&a.generation===b.generation&&a.hostPid===b.hostPid&&a.pid===b.pid;
}
// A retained legacy host still publishes its lease at this fixed profile path.
// This proof is deliberately separate from the durable profile digest.
function profileLeaseMatches(profile,host){
 try{
  const dir=exactPath(path.join(profile,'AutoSend'),'directory');
  const file=exactPath(path.join(dir,'browser-generation.json'),'file');
  const st=fs.lstatSync(file);
  if(st.nlink!==1||st.size>4096)return false;
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  return Object.keys(v).sort().join(',')==='generation,leaseUntil,managed,pid,version'&&v.version===1&&v.managed===true&&v.generation===host.generation&&v.pid===host.pid&&v.leaseUntil===host.leaseUntil;
 }catch{return false;}
}
function receipt(r,id,status){
 return r?.version===1&&r.requestId===id&&UUID.test(r.controller||'')&&r.status===status&&r.canInstall===false&&Number.isSafeInteger(r.leaseUntil)&&r.leaseUntil-Date.now()>=60000&&r.leaseUntil-Date.now()<=900000;
}
function write(file,value,initial=false){
 const dest=initial?file:file+'.'+crypto.randomUUID()+'.tmp';
 const fd=fs.openSync(dest,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 if(!initial)fs.renameSync(dest,file);
}
async function runHandoffUpgrade(opts={}){
 const {gate,requestId,artifactSha,expectedInstalled,expectedCandidate,preflight,inspectHost,prepare,exit,proveOffline,stage,proveInstallerStopped,compatible,verifyInstalled,adoptHost,standard=null}=opts;
 let {profile,install,candidate,backup,journalRoot,artifact}=opts;
 const blocked=reason=>({status:'BLOCKED',reason,canInstall:false});
 let retainedProfile=false;
 let fence,journal,reserved=false,externalIntent=false,phase='PREFLIGHT',initialHost,adoptAttempted=false,adopted=false,held,profileBefore,installerAttempted=false;
 const record=(status,reason)=>{
  const result={version:1,requestId,status,reason,phase,canInstall:false,time:new Date().toISOString()};
  if(journal&&reserved)write(journal,result);
  return result;
 };
 const drained=()=>{fence.assertOwned();return gate.drainedFor(requestId)&&fence.drained()};
 const offline=async()=>drained()&&await proveOffline()===true&&drained();
 const hostLeaseMatches=p=>!retainedProfile||profileLeaseMatches(profile,p);
 const stable=async min=>{const p=await inspectHost();return sameHost(initialHost,p,min)&&hostLeaseMatches(p)};
 const durableManifest=()=>treeManifest(profile,{omitBrowserLease:retainedProfile});
 const adopt=async()=>{
  if(adoptAttempted)return false;
  adoptAttempted=true;
  const p=await adoptHost(initialHost.generation);
  adopted=sameHost(initialHost,p)&&await stable(10000);
  return adopted;
 };
 try{
  if(!UUID.test(requestId||'')||![artifactSha,expectedInstalled,expectedCandidate].every(x=>HEX.test(x||''))||
   [preflight,inspectHost,prepare,exit,proveOffline,compatible,verifyInstalled,adoptHost,...(standard?[]:[stage,proveInstallerStopped])].some(x=>typeof x!=='function'))return blocked('INVALID_REQUEST');
  profile=exactPath(profile,'directory');install=exactPath(install,'directory');journalRoot=exactPath(journalRoot,'directory');artifact=exactPath(artifact,'file');
  candidate=standard?exactPath(candidate,'directory'):freshPath(candidate);backup=freshPath(backup);
  if(standard){
   if(!HEX.test(standard.rollbackSha||'')||[standard.scope,standard.execute,standard.proveStopped,standard.verifyRegistration].some(x=>typeof x!=='function'))return blocked('STANDARD_ADAPTER_INVALID');
   const oldArtifact=exactPath(standard.rollbackArtifact,'file'),hostRuntime=exactPath(standard.hostRuntime,'directory');
   retainedProfile=standard.profileMode==='retained-browser-lease-v1';
   if(standard.profileMode!==undefined&&!retainedProfile)return blocked('STANDARD_PROFILE_MODE_INVALID');
   if(retainedProfile&&hostRuntime!==profile)return blocked('STANDARD_PROFILE_MODE_INVALID');
   disjoint([profile,install,candidate,backup,journalRoot,artifact,exactPath(gate.root,'directory'),oldArtifact,...(retainedProfile?[]:[hostRuntime])]);
   if(fileDigest(oldArtifact)!==standard.rollbackSha||await standard.scope()!==true||await compatible(install,candidate)!==true||await standard.verifyRegistration('old')!==true)return blocked('STANDARD_PREFLIGHT_FAILED');
  }
  disjoint([profile,install,candidate,backup,journalRoot,artifact,exactPath(gate.root,'directory')]);
  journal=path.join(journalRoot,requestId+'.json');
  if(exists(journal))return blocked('ALREADY_RESERVED');
  if(fileDigest(artifact)!==artifactSha||treeManifest(install).digest!==expectedInstalled)return blocked('ARTIFACT_INTEGRITY');
  try{fence=gate.acquire(requestId)}catch{return blocked('MAINTENANCE_UNAVAILABLE')}
  if(!drained()||await preflight(requestId)!==true||!drained()){fence.release();return blocked('OPERATIONS_NOT_QUIESCENT')}
  initialHost=await inspectHost();if(!proof(initialHost)||!hostLeaseMatches(initialHost)){fence.release();return blocked('HOST_NOT_READY')}
  write(journal,{version:1,requestId,status:'RESERVED',phase,canInstall:false,time:new Date().toISOString()},true);reserved=true;
  if(!drained()||fileDigest(artifact)!==artifactSha)throw Error('PREFLIGHT_CHANGED');
  phase='HOLD';record('IN_PROGRESS','PREPARE_RESERVED');externalIntent=true;
  held=await prepare(requestId);
  if(!receipt(held,requestId,'HELD'))throw Error('HOLD_UNCONFIRMED');
  const hp=await inspectHost();
  if(!sameHost(initialHost,hp,60000)||!hostLeaseMatches(hp)||hp.leaseUntil!==held.leaseUntil||!drained()||await preflight(requestId)!==true||!drained())throw Error('HOLD_UNCONFIRMED');
  phase='EXIT';record('IN_PROGRESS','EXIT_RESERVED');
  const quit=await exit(requestId);
  if(!receipt(quit,requestId,'EXIT_REQUESTED')||quit.controller!==held.controller||quit.leaseUntil!==held.leaseUntil||!await offline()||!await stable(60000))throw Error('EXIT_UNCONFIRMED');
  profileBefore=durableManifest().digest;
  phase='BACKUP';record('IN_PROGRESS','BACKUP_RESERVED');
  if(standard){
   const original=treeManifest(install),durable=durableManifest();
   if(original.digest!==expectedInstalled||durable.digest!==profileBefore||!await offline()||await standard.scope()!==true||await standard.verifyRegistration('old')!==true)throw Error('STANDARD_PREBACKUP_CHANGED');
   fs.mkdirSync(backup,{mode:0o700});verifiedCopy(install,path.join(backup,'installed'),original);verifiedCopy(profile,path.join(backup,'profile'),durable,{omitBrowserLease:retainedProfile});
   write(path.join(backup,'manifest.json'),{version:1,requestId,installed:original,profile:durable,profileMode:retainedProfile?'retained-browser-lease-v1':'disjoint',artifactSha,rollbackSha:standard.rollbackSha,expectedCandidate},true);
   const protectedState=()=>durableManifest().digest===profileBefore&&treeManifest(path.join(backup,'profile')).digest===profileBefore&&treeManifest(path.join(backup,'installed')).digest===expectedInstalled;
   const safe=async(min,stage)=>{
     // Expensive scope/tree checks must not leave the final host proof stale.
     const check=async(kind,fn)=>{let ok;try{ok=await fn()}catch{}if(ok!==true)throw Error('STANDARD_'+stage+'_'+kind+'_UNKNOWN')};
     await check('OFFLINE',offline);
     await check('HOST',()=>stable(min));
     await check('SCOPE',()=>standard.scope());
     await check('BACKUP',protectedState);
     await check('OFFLINE',offline);
     await check('HOST',()=>stable(min));
     return true;
    };
   const run=async(phaseName,exe,sha)=>{
    if(!await safe(60000,phaseName==='rollback'?'ROLLBACK':'PREINSTALL')||fileDigest(exe)!==sha)throw Error('STANDARD_PREINSTALL_CHANGED');
    phase=phaseName==='install'?'INSTALL':'ROLLBACK';record('IN_PROGRESS',phase+'_RESERVED');
    const result=await standard.execute({artifact:exe,artifactSha:sha,phase:phaseName});
    if(result?.status!=='EXITED'||!Number.isInteger(result.exitCode))throw Error('STANDARD_EFFECT_UNKNOWN');
    if(await standard.proveStopped()!==true)throw Error('STANDARD_PROCESS_UNKNOWN');
    if(!await safe(30000,phaseName==='rollback'?'POSTROLLBACK':'POSTINSTALL'))throw Error('STANDARD_POSTINSTALL_STATE_UNKNOWN');
    return result.exitCode;
   };
   if(treeManifest(install).digest!==expectedInstalled||await standard.verifyRegistration('old')!==true)throw Error('STANDARD_OLD_CHANGED');
   const code=await run('install',artifact,artifactSha);
   // Only a positively identified complete new installation permits the old
   // installer to run automatically. Partial/unknown changes need recovery.
   if(treeManifest(install).digest!==expectedCandidate||await standard.verifyRegistration('new')!==true)throw Error('STANDARD_INSTALL_UNCONFIRMED');
   phase='VERIFY';record('IN_PROGRESS','REGISTERED_INSTALL_VERIFIED');
   let validation=false;
   if(code===0){
    try{validation=await verifyInstalled(install)}catch{throw Error('STANDARD_VALIDATION_UNKNOWN')}
    if(typeof validation!=='boolean')throw Error('STANDARD_VALIDATION_UNKNOWN');
   }
   const verified=code===0&&validation===true;
   let status='VERIFIED';
   if(!verified){
    if(!await safe(60000,'ROLLBACK')||treeManifest(install).digest!==expectedCandidate||await standard.verifyRegistration('new')!==true)throw Error('STANDARD_ROLLBACK_UNSAFE');
    const rc=await run('rollback',standard.rollbackArtifact,standard.rollbackSha);
    if(rc!==0||treeManifest(install).digest!==expectedInstalled||await standard.verifyRegistration('old')!==true)throw Error('STANDARD_ROLLBACK_UNCONFIRMED');
    status='ROLLED_BACK';
   }
   phase='ADOPT';record('IN_PROGRESS','ADOPTION_RESERVED');
   if(!await safe(10000,'PRE_ADOPTION'))throw Error('STANDARD_PRE_ADOPTION_UNKNOWN');
   if(!await adopt())throw Error('STANDARD_ADOPTION_UNKNOWN');
   if(!await safe(10000,'FINAL')||await standard.proveStopped()!==true||treeManifest(install).digest!==(status==='VERIFIED'?expectedCandidate:expectedInstalled)||await standard.verifyRegistration(status==='VERIFIED'?'new':'old')!==true)throw Error('STANDARD_FINAL_UNCONFIRMED');
   if(!await offline()||!await stable(10000))throw Error('STANDARD_FINAL_HOST_UNKNOWN');
   phase='COMPLETE';const done=record(status,'REGISTERED_INSTALL_AND_HOST_VERIFIED');fence.release();return done;
  }
  const result=await runDirectoryUpgrade({gate,heldFence:fence,profile,install,candidate,backup,requestId,expectedInstalled,expectedCandidate,expectedProfile:profileBefore,
   proveOffline:async()=>await proveOffline()===true&&(!installerAttempted||await proveInstallerStopped()===true),
   materializeCandidate:async()=>{
    phase='STAGE';record('IN_PROGRESS','INSTALLER_RESERVED');
    if(fileDigest(artifact)!==artifactSha||!await offline()||!await stable(60000))throw Error('STAGE_PREFLIGHT_CHANGED');
    installerAttempted=true;
    const staged=await stage({artifact,candidate,artifactSha});
    if(staged?.status!=='EXITED'||staged.exitCode!==0||await proveInstallerStopped()!==true||!await offline()||!await stable(30000))throw Error('INSTALLER_UNCONFIRMED');
    if(treeManifest(candidate).digest!==expectedCandidate||await compatible(install,candidate)!==true)throw Error('CANDIDATE_UNCONFIRMED');
    phase='REPLACE';record('IN_PROGRESS','REPLACEMENT_RESERVED');return true;
   },
   verifyInstalled:async()=>{
    if(!drained()||!await stable(10000)||await verifyInstalled(install)!==true)return false;
    return adopt();
   }});
  if(!['VERIFIED','ROLLED_BACK'].includes(result.status))throw Error('DIRECTORY_TRANSACTION_UNCONFIRMED');
  if(result.status==='ROLLED_BACK'&&!adoptAttempted)await adopt();
  if(!adopted||!await stable(10000)||!await offline()||await proveInstallerStopped()!==true||
     treeManifest(profile).digest!==profileBefore||treeManifest(path.join(backup,'profile')).digest!==profileBefore||
     treeManifest(path.join(backup,'installed')).digest!==expectedInstalled||
     treeManifest(install).digest!==(result.status==='VERIFIED'?expectedCandidate:expectedInstalled))throw Error('FINAL_HOST_OR_INSTALL_UNCONFIRMED');
  phase='COMPLETE';const done=record(result.status,'DIRECTORY_AND_HOST_VERIFIED');
  fence.release();return done;
 }catch(error){
  if(!fence)return blocked('PREFLIGHT_FAILED');
  if(!externalIntent){
   try{const result=record('BLOCKED','PREFLIGHT_FAILED');fence.release();return result}catch{}
  }
  // An external effect may have happened. Never resubmit or reopen admission.
  const known=new Set(['STANDARD_PREBACKUP_CHANGED','STANDARD_PREINSTALL_CHANGED','STANDARD_EFFECT_UNKNOWN','STANDARD_PROCESS_UNKNOWN','STANDARD_POSTINSTALL_STATE_UNKNOWN','STANDARD_OLD_CHANGED','STANDARD_INSTALL_UNCONFIRMED','STANDARD_VALIDATION_UNKNOWN','STANDARD_ROLLBACK_UNSAFE','STANDARD_ROLLBACK_UNCONFIRMED','STANDARD_PRE_ADOPTION_UNKNOWN','STANDARD_ADOPTION_UNKNOWN','STANDARD_FINAL_UNCONFIRMED']);
  try{return record('RECOVERY_REQUIRED',(known.has(error?.message)||/^STANDARD_(?:PREINSTALL|POSTINSTALL|ROLLBACK|POSTROLLBACK|PRE_ADOPTION|FINAL)_(?:OFFLINE|HOST|SCOPE|BACKUP)_UNKNOWN$/.test(error?.message||''))?error.message:'EXTERNAL_STATE_UNCONFIRMED')}
  catch{return {status:'RECOVERY_REQUIRED',reason:'JOURNAL_UNAVAILABLE',canInstall:false}}
 }
}
// Native Windows bridge: reuse the existing application mailbox and the
// authenticated BrowserService client. The trusted external runner supplies
// separately scoped installer and independent controller/service-exit proofs.
// This is not a remotely callable installer endpoint or an auto-launch path.
async function runNativeRegisteredUpgrade(opts={}){
 const blocked=()=>({status:'BLOCKED',reason:'NATIVE_ADAPTER_INVALID',canInstall:false});
 const {BrowserServiceClient}=require('./browser-service.cjs');
 const {createUpdateMailboxClient}=require('./update-mailbox.cjs');
 const {browserClient,waitForControllerExit,standard,profile,requestId}=opts;
 let mailbox;
 try{
  if(process.platform!=='win32'||!(browserClient instanceof BrowserServiceClient)||typeof waitForControllerExit!=='function'||!standard||typeof opts.proveOffline!=='function')return blocked();
  const root=exactPath(profile,'directory');
  if(norm(exactPath(browserClient.config.userData,'directory'))!==norm(root))return blocked();
  if(standard.hostRuntime!==undefined&&norm(exactPath(standard.hostRuntime,'directory'))!==norm(root))return blocked();
  if(standard.profileMode!==undefined&&standard.profileMode!=='retained-browser-lease-v1')return blocked();
  mailbox=createUpdateMailboxClient(root,requestId);
 }catch{return blocked()}
 return runHandoffUpgrade({...opts,standard:{...standard,hostRuntime:profile,profileMode:'retained-browser-lease-v1'},
  inspectHost:()=>browserClient.inspect(),prepare:()=>mailbox.prepare(),
  exit:async()=>{const receipt=await mailbox.exit();if(receipt.status==='EXIT_REQUESTED'&&await waitForControllerExit()!==true)throw Error('CONTROLLER_EXIT_UNKNOWN');return receipt},
  adoptHost:generation=>browserClient.attach(generation)});
}
module.exports={runHandoffUpgrade,runNativeRegisteredUpgrade,fileDigest};
