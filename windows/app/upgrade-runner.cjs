'use strict';
// Offline directory-distribution transaction. Never starts an installer,
// kills a process, reads credentials as text, or restores unknown profile drift.
// The caller must independently prove offline state and Windows ACL isolation.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const HEX=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const normalize=p=>process.platform==='win32'?p.toLowerCase():p;
const exists=p=>{try{fs.lstatSync(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}};
function directory(p){
 if(typeof p!=='string'||!path.isAbsolute(p))throw Error('UPGRADE_PATH_INVALID');
 const full=path.resolve(p),s=fs.lstatSync(full);
 if(!s.isDirectory()||s.isSymbolicLink()||normalize(fs.realpathSync(full))!==normalize(full))throw Error('UPGRADE_PATH_UNTRUSTED');
 return full;
}
function separate(paths){
 for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++){
  const a=normalize(paths[i]),b=normalize(paths[j]);
  if(a===b||a.startsWith(b+path.sep)||b.startsWith(a+path.sep))throw Error('UPGRADE_PATH_OVERLAP');
 }
}
const BROWSER_LEASE_RELATIVE="AutoSend/browser-generation.json";
function treeManifest(root,{omitBrowserLease=false}={}){
 root=directory(root);const rows=[];let total=0;
 function visit(relative){
  const dir=relative?path.join(root,...relative.split('/')):root;
  directory(dir);
  for(const name of fs.readdirSync(dir).sort()){
   if(!name||name==='.'||name==='..'||/[\\/:]/.test(name))throw Error('UPGRADE_PATH_UNTRUSTED');
   const rel=relative?relative+'/'+name:name,file=path.join(dir,name),s=fs.lstatSync(file);
   if(s.isSymbolicLink())throw Error('UPGRADE_PATH_UNTRUSTED');
   // Only the exact legacy managed-host lease is volatile. Never omit any
   // other entry, even a temporary file or an unexpected directory here.
   if(omitBrowserLease&&rel===BROWSER_LEASE_RELATIVE){
    if(!s.isFile()||s.nlink!==1||s.size>4096)throw Error('UPGRADE_LEASE_UNTRUSTED');
    continue;
   }
   if(s.isDirectory()){rows.push({name:rel,kind:'directory'});visit(rel)}
   else{
    if(!s.isFile()||s.nlink!==1||s.size>1024*1024*1024)throw Error('UPGRADE_FILE_UNTRUSTED');
    // Chunked synchronous hashing avoids unbounded memory on large binaries.
    const hash=crypto.createHash('sha256'),fd=fs.openSync(file,'r'),buf=Buffer.allocUnsafe(1024*1024);let bytes=0;
    try{for(;;){const n=fs.readSync(fd,buf,0,buf.length,null);if(!n)break;bytes+=n;hash.update(buf.subarray(0,n))}}finally{fs.closeSync(fd)}
    const current=fs.lstatSync(file);
    if(bytes!==s.size||current.size!==s.size||current.mtimeMs!==s.mtimeMs||current.ino!==s.ino||current.isSymbolicLink())throw Error('UPGRADE_TREE_CHANGED');
    total+=bytes;rows.push({name:rel,kind:'file',size:bytes,sha:hash.digest('hex')});
   }
   if(rows.length>50000||total>16*1024*1024*1024)throw Error('UPGRADE_TREE_TOO_LARGE');
  }
 }
 visit('');
 rows.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
 return {version:1,digest:sha(JSON.stringify(rows)),files:rows};
}
function verifiedCopy(source,dest,manifest,{omitBrowserLease=false}={}){
 if(exists(dest))throw Error('UPGRADE_DESTINATION_EXISTS');
 fs.mkdirSync(dest,{mode:0o700});
 for(const r of manifest.files){
  const src=path.join(source,...r.name.split('/')),target=path.join(dest,...r.name.split('/'));
  if(r.kind==='directory')fs.mkdirSync(target,{mode:0o700});
  else fs.copyFileSync(src,target,fs.constants.COPYFILE_EXCL);
 }
 if(treeManifest(dest).digest!==manifest.digest||treeManifest(source,{omitBrowserLease}).digest!==manifest.digest)throw Error('UPGRADE_BACKUP_INTEGRITY');
}
function persist(file,value){
 const tmp=file+'.'+crypto.randomUUID()+'.tmp',fd=fs.openSync(tmp,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 fs.renameSync(tmp,file);
}
async function runDirectoryUpgrade({gate,profile,install,candidate,backup,requestId,expectedCandidate,expectedInstalled,proveOffline,verifyInstalled,heldFence=null,materializeCandidate=null,expectedProfile=null}={}){
 let fence,journal,stage,old,failed,base,original,desired,profileBefore,phase='PREFLIGHT',movedOld=false,movedNew=false;
 const blocked=reason=>({status:'BLOCKED',reason,canInstall:false});
 const finish=(status,reason)=>{
  const result={version:1,requestId,status,reason,phase,canInstall:false,time:new Date().toISOString()};
  if(journal)persist(journal,result);
  return result;
 };
 const releaseFence=()=>{if(!heldFence)fence.release()};
 const unchanged=()=>treeManifest(profile).digest===profileBefore.digest;
 const offline=async()=>{fence.assertOwned();return fence.drained()&&await proveOffline()===true&&fence.drained()};
 try{
  if(!UUID.test(requestId||'')||!HEX.test(expectedCandidate||'')||!HEX.test(expectedInstalled||'')||typeof proveOffline!=='function'||typeof verifyInstalled!=='function'||(materializeCandidate!==null&&typeof materializeCandidate!=='function')||(expectedProfile!==null&&!HEX.test(expectedProfile)))return blocked('INVALID_REQUEST');
  profile=directory(profile);install=directory(install);
  if(materializeCandidate){
   if(typeof candidate!=='string'||!path.isAbsolute(candidate))return blocked('INVALID_CANDIDATE');
   candidate=path.join(directory(path.dirname(candidate)),path.basename(candidate));
   if(exists(candidate))return blocked('CANDIDATE_EXISTS');
  }else candidate=directory(candidate);
  if(typeof backup!=='string'||!path.isAbsolute(backup))return blocked('INVALID_BACKUP');
  backup=path.join(directory(path.dirname(backup)),path.basename(backup));base=directory(path.dirname(install));
  separate([profile,install,candidate,backup,directory(gate.root)]);
  if(exists(backup))return blocked('BACKUP_EXISTS');
  stage=path.join(base,'.mcpgo-stage-'+requestId);old=path.join(base,'.mcpgo-old-'+requestId);failed=path.join(base,'.mcpgo-failed-'+requestId);
  separate([profile,install,candidate,backup,gate.root,stage,old,failed]);
  if([stage,old,failed].some(exists))return blocked('TRANSACTION_ALREADY_ATTEMPTED');
  try{
   if(heldFence){
    if(heldFence.id!==requestId||!gate.drainedFor(requestId))return blocked('MAINTENANCE_UNAVAILABLE');
    heldFence.assertOwned();fence=heldFence;
   }else fence=gate.acquire(requestId);
  }catch{return blocked('MAINTENANCE_UNAVAILABLE')}
  if(!await offline()){releaseFence();return blocked('OPERATIONS_NOT_QUIESCENT')}
  original=treeManifest(install);desired=materializeCandidate?null:treeManifest(candidate);profileBefore=treeManifest(profile);
  if(original.digest!==expectedInstalled||(desired&&desired.digest!==expectedCandidate)||(expectedProfile&&profileBefore.digest!==expectedProfile)){releaseFence();return blocked('VERSION_INTEGRITY')}
  fs.mkdirSync(backup,{mode:0o700});journal=path.join(backup,'transaction.json');
  phase='BACKUP';finish('IN_PROGRESS','BACKUP_STARTED');
  verifiedCopy(install,path.join(backup,'installed'),original);
  verifiedCopy(profile,path.join(backup,'profile'),profileBefore);
  const manifestFile=path.join(backup,'manifest.json');
  persist(manifestFile,{version:1,requestId,installed:original,profile:profileBefore,candidate:desired||{expectedDigest:expectedCandidate}});
  if(materializeCandidate){
   if(!await offline()||!unchanged()||treeManifest(install).digest!==original.digest||
      treeManifest(path.join(backup,'installed')).digest!==original.digest||treeManifest(path.join(backup,'profile')).digest!==profileBefore.digest)throw Error('PRESTAGE_BACKUP_UNCONFIRMED');
   phase='STAGE';finish('IN_PROGRESS','INSTALLER_STAGE_RESERVED');
   if(await materializeCandidate()!==true||!await offline()||!unchanged()||treeManifest(install).digest!==original.digest)throw Error('INSTALLER_STAGE_UNCONFIRMED');
   desired=treeManifest(candidate);
   if(desired.digest!==expectedCandidate)throw Error('CANDIDATE_INTEGRITY');
   persist(manifestFile,{version:1,requestId,installed:original,profile:profileBefore,candidate:desired});
  }
  verifiedCopy(candidate,stage,desired);
  if(!await offline()||!unchanged()||treeManifest(install).digest!==original.digest||treeManifest(path.join(backup,'installed')).digest!==original.digest||treeManifest(path.join(backup,'profile')).digest!==profileBefore.digest||treeManifest(stage).digest!==desired.digest)throw Error('PREINSTALL_STATE_CHANGED');
  phase='REPLACE';finish('IN_PROGRESS','REPLACE_RESERVED');
  fs.renameSync(install,old);movedOld=true;
  fs.renameSync(stage,install);movedNew=true;
  phase='VERIFY';finish('IN_PROGRESS','CANDIDATE_PRESENT');
  if(treeManifest(install).digest!==desired.digest||!unchanged())throw Error('INSTALLED_STATE_CHANGED');
  if(await verifyInstalled()!==true)throw Error('POSTINSTALL_VERIFICATION_FAILED');
  if(!await offline()||!unchanged()||treeManifest(install).digest!==desired.digest)throw Error('POSTINSTALL_STATE_CHANGED');
  phase='COMPLETE';const result=finish('VERIFIED','INSTALL_AND_PROFILE_VERIFIED');
  releaseFence();return result;
 }catch(e){
  // Never infer that an uncertain external process has stopped. No live overwrite.
  if(!fence)return blocked('PREFLIGHT_FAILED');
  try{
   if(!movedOld){
    if(journal)finish('BLOCKED','PREINSTALL_FAILED');
    releaseFence();return blocked('PREINSTALL_FAILED');
   }
   if(!await offline()||!unchanged()||treeManifest(old).digest!==original.digest||
      treeManifest(path.join(backup,'installed')).digest!==original.digest||
      treeManifest(path.join(backup,'profile')).digest!==profileBefore.digest)throw Error('ROLLBACK_UNSAFE');
   if(movedNew){
    if(treeManifest(install).digest!==desired.digest||exists(failed))throw Error('ROLLBACK_CONFLICT');
    phase='ROLLBACK';finish('IN_PROGRESS','ROLLBACK_RESERVED');fs.renameSync(install,failed);
   }else if(exists(install))throw Error('ROLLBACK_CONFLICT');
   fs.renameSync(old,install);
   if(treeManifest(install).digest!==original.digest||!unchanged())throw Error('ROLLBACK_INTEGRITY');
   phase='COMPLETE';const result=finish('ROLLED_BACK','ORIGINAL_INSTALL_AND_PROFILE_VERIFIED');
   releaseFence();return result;
  }catch{
   // Keep the fence, all backups, the original directory, and any candidate.
   try{return finish('RECOVERY_REQUIRED','ROLLBACK_NOT_PROVEN')}
   catch{return {status:'RECOVERY_REQUIRED',reason:'JOURNAL_UNAVAILABLE',canInstall:false}}
  }
 }
}
module.exports={treeManifest,runDirectoryUpgrade,verifiedCopy};
