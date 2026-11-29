'use strict';
// Trusted local orchestration only. The installer adapter must be isolated,
// write only a fresh staged payload and independently prove process termination.
// This module is not a CLI, renderer route, or permission to launch production NSIS.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {treeManifest,runDirectoryUpgrade}=require('./upgrade-runner.cjs');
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
 const {gate,requestId,artifactSha,expectedInstalled,expectedCandidate,preflight,inspectHost,prepare,exit,proveOffline,stage,proveInstallerStopped,compatible,verifyInstalled,adoptHost}=opts;
 let {profile,install,candidate,backup,journalRoot,artifact}=opts;
 const blocked=reason=>({status:'BLOCKED',reason,canInstall:false});
 let fence,journal,reserved=false,externalIntent=false,phase='PREFLIGHT',initialHost,adoptAttempted=false,adopted=false,held,profileBefore,installerAttempted=false;
 const record=(status,reason)=>{
  const result={version:1,requestId,status,reason,phase,canInstall:false,time:new Date().toISOString()};
  if(journal&&reserved)write(journal,result);
  return result;
 };
 const drained=()=>{fence.assertOwned();return gate.drainedFor(requestId)&&fence.drained()};
 const offline=async()=>drained()&&await proveOffline()===true&&drained();
 const stable=async min=>sameHost(initialHost,await inspectHost(),min);
 const adopt=async()=>{
  if(adoptAttempted)return false;
  adoptAttempted=true;
  const p=await adoptHost(initialHost.generation);
  adopted=sameHost(initialHost,p)&&await stable(10000);
  return adopted;
 };
 try{
  if(!UUID.test(requestId||'')||![artifactSha,expectedInstalled,expectedCandidate].every(x=>HEX.test(x||''))||
   [preflight,inspectHost,prepare,exit,proveOffline,stage,proveInstallerStopped,compatible,verifyInstalled,adoptHost].some(x=>typeof x!=='function'))return blocked('INVALID_REQUEST');
  profile=exactPath(profile,'directory');install=exactPath(install,'directory');journalRoot=exactPath(journalRoot,'directory');artifact=exactPath(artifact,'file');
  candidate=freshPath(candidate);backup=freshPath(backup);
  disjoint([profile,install,candidate,backup,journalRoot,artifact,exactPath(gate.root,'directory')]);
  journal=path.join(journalRoot,requestId+'.json');
  if(exists(journal))return blocked('ALREADY_RESERVED');
  if(fileDigest(artifact)!==artifactSha||treeManifest(install).digest!==expectedInstalled)return blocked('ARTIFACT_INTEGRITY');
  try{fence=gate.acquire(requestId)}catch{return blocked('MAINTENANCE_UNAVAILABLE')}
  if(!drained()||await preflight(requestId)!==true||!drained()){fence.release();return blocked('OPERATIONS_NOT_QUIESCENT')}
  initialHost=await inspectHost();if(!proof(initialHost)){fence.release();return blocked('HOST_NOT_READY')}
  write(journal,{version:1,requestId,status:'RESERVED',phase,canInstall:false,time:new Date().toISOString()},true);reserved=true;
  if(!drained()||fileDigest(artifact)!==artifactSha)throw Error('PREFLIGHT_CHANGED');
  phase='HOLD';record('IN_PROGRESS','PREPARE_RESERVED');externalIntent=true;
  held=await prepare(requestId);
  if(!receipt(held,requestId,'HELD'))throw Error('HOLD_UNCONFIRMED');
  const hp=await inspectHost();
  if(!sameHost(initialHost,hp,60000)||hp.leaseUntil!==held.leaseUntil||!drained()||await preflight(requestId)!==true||!drained())throw Error('HOLD_UNCONFIRMED');
  phase='EXIT';record('IN_PROGRESS','EXIT_RESERVED');
  const quit=await exit(requestId);
  if(!receipt(quit,requestId,'EXIT_REQUESTED')||quit.controller!==held.controller||quit.leaseUntil!==held.leaseUntil||!await offline()||!await stable(60000))throw Error('EXIT_UNCONFIRMED');
  profileBefore=treeManifest(profile).digest;
  phase='BACKUP';record('IN_PROGRESS','BACKUP_RESERVED');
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
 }catch{
  if(!fence)return blocked('PREFLIGHT_FAILED');
  if(!externalIntent){
   try{const result=record('BLOCKED','PREFLIGHT_FAILED');fence.release();return result}catch{}
  }
  // An external effect may have happened. Never resubmit or reopen admission.
  try{return record('RECOVERY_REQUIRED','EXTERNAL_STATE_UNCONFIRMED')}
  catch{return {status:'RECOVERY_REQUIRED',reason:'JOURNAL_UNAVAILABLE',canInstall:false}}
 }
}
module.exports={runHandoffUpgrade,fileDigest};
