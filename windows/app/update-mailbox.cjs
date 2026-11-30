'use strict';
// A same-user, fixed-profile mailbox, not a network server or command executor.
// Every claim is durable; a stale controller marker is fail-closed.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {validateHandoffRequest}=require('./update-handoff.cjs');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REQUEST_NAME=/^([a-f0-9-]{36})\.(prepare|exit)\.json$/;
const MAX_AGE=10000,TTL=15000;
function trustedDirectory(dir,create=false){
 if(create)try{fs.mkdirSync(dir,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 const s=fs.lstatSync(dir);
 if(!s.isDirectory()||s.isSymbolicLink()||fs.realpathSync(dir)!==dir)throw Error('UPDATE_DIRECTORY_UNTRUSTED');
 return dir;
}
function paths(profile,create=false){
 const root=fs.realpathSync(profile);
 if(fs.lstatSync(profile).isSymbolicLink()||!fs.statSync(root).isDirectory())throw Error('PROFILE_UNTRUSTED');
 const dir=trustedDirectory(path.join(root,'UpgradeHandoff'),create);
 return {dir,marker:path.join(dir,'controller.json'),inbox:trustedDirectory(path.join(dir,'Inbox'),create),claimed:trustedDirectory(path.join(dir,'Claimed'),create)};
}
// Read-only operations can collide with Windows atomic replacement.
// Retry only OS-level transient errors, never invalid JSON or a mutation.
const READ_RETRY_MS=[10,20,40,80];
function retryRead(fn){
 for(let attempt=0;;attempt++){
  try{return fn()}
  catch(e){
   if(!['EPERM','EACCES','EBUSY','ENOENT'].includes(e.code)||attempt>=READ_RETRY_MS.length)throw e;
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,READ_RETRY_MS[attempt]);
  }
 }
}
// Separate Windows processes may observe wall-clock ticks out of order.
// Wait briefly for a small lag to resolve; never accept a future timestamp,
// extend a command TTL, or use wall time for the wait deadline.
function observeNotBefore(notBefore,now){
 const limit=150,deadline=performance.now()+limit;
 let time=now();
 if(!Number.isSafeInteger(time)||!Number.isSafeInteger(notBefore)||notBefore-time>limit)return null;
 while(time<notBefore){
  const remaining=deadline-performance.now();
  if(remaining<=0)return null;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(notBefore-time,remaining));
  time=now();
  if(!Number.isSafeInteger(time)||notBefore-time>limit)return null;
 }
 return time;
}
function readJson(file,{optional=false,singleLink=false}={}){
 return retryRead(()=>{
  let s;try{s=fs.lstatSync(file)}catch(e){if(optional&&e.code==='ENOENT')return undefined;throw e}
  if(!s.isFile()||s.isSymbolicLink()||s.size>4096||(singleLink&&s.nlink!==1))throw Error('UPDATE_FILE_UNTRUSTED');
  return JSON.parse(fs.readFileSync(file,'utf8'));
 });
}
function writeNew(file,obj){
 const fd=fs.openSync(file,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(obj)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
}
function markerValid(m){
 return m&&m.version===1&&UUID.test(m.controller||'')&&Number.isSafeInteger(m.pid)&&m.pid>0&&Number.isSafeInteger(m.updatedAt);
}
function markerRead(p){
 const m=readJson(p.marker);if(!markerValid(m))throw Error('CONTROLLER_UNAVAILABLE');return m;
}
function atomicallyPublish(file,obj,replace=false){
 const tmp=file+'.'+crypto.randomUUID()+'.tmp';
 writeNew(tmp,obj);
 try{
  if(replace)fs.renameSync(tmp,file);
  else fs.linkSync(tmp,file); // exclusive publication of complete bytes on local NTFS
 }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
}
function submitUpdateRequest(profile,input,{now=Date.now,expectedMarker=null}={}){
 const req=validateHandoffRequest(input);if(!req)throw Error('INVALID_UPDATE_HANDOFF_ARGUMENTS');
 let p,m;
 try{p=retryRead(()=>paths(profile));m=markerRead(p)}catch(e){throw Error('CONTROLLER_UNAVAILABLE',{cause:e})}
 if(expectedMarker&&(m.controller!==expectedMarker.controller||m.pid!==expectedMarker.pid))throw Error('CONTROLLER_CHANGED');
 const time=observeNotBefore(m.updatedAt,now);
 if(time===null||time-m.updatedAt>MAX_AGE)throw Error('CONTROLLER_UNAVAILABLE',{cause:Error(time===null?'MARKER_FUTURE':'MARKER_STALE')});
 const name=req.requestId+'.'+req.phase+'.json',claim=path.join(p.claimed,name),file=path.join(p.inbox,name);
 if(fs.existsSync(claim))throw Error('ALREADY_CLAIMED');
 try{atomicallyPublish(file,{version:1,controller:m.controller,expiresAt:time+TTL,request:req})}
 catch(e){if(e.code==='EEXIST')throw Error('ALREADY_QUEUED');throw e}
 return {status:'QUEUED',requestId:req.requestId};
}
function startUpdateMailbox({profile,handle,now=Date.now,intervalMs=1000}){
 if(typeof handle!=='function')throw Error('INVALID_UPDATE_HANDLER');
 const p=paths(profile,true),controller=crypto.randomUUID(),pid=process.pid;
 const own=()=>({version:1,controller,pid,updatedAt:now()});
 try{writeNew(p.marker,own())}catch(e){if(e.code==='EEXIST')throw Error('CONTROLLER_EXISTS');throw e}
 let closed=false,busy=false,timer;
 const sameOwner=()=>{try{const m=markerRead(p);return m.controller===controller&&m.pid===pid}catch{return false}};
 async function poll(){
  if(closed||busy)return false;
  busy=true;
  try{
   const current=paths(profile);
   if(current.dir!==p.dir||current.inbox!==p.inbox||current.claimed!==p.claimed||!sameOwner())return false;
   atomicallyPublish(p.marker,own(),true);
   for(const name of fs.readdirSync(p.inbox)){
    const match=REQUEST_NAME.exec(name);
    if(!match||!UUID.test(match[1]))continue;
    const source=path.join(p.inbox,name),target=path.join(p.claimed,name);
    if(fs.existsSync(target))continue; // never replay an uncertain claim
    const stat=fs.lstatSync(source);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)continue;
    try{fs.linkSync(source,target)}catch(e){if(e.code==='EEXIST')continue;throw e}
    fs.unlinkSync(source);
    let box;try{box=readJson(target)}catch{continue}
    const req=validateHandoffRequest(box?.request);
    if(box?.version!==1||box.controller!==controller||!Number.isSafeInteger(box.expiresAt)||!req||req.requestId!==match[1]||req.phase!==match[2])continue;
    const time=observeNotBefore(box.expiresAt-TTL,now);
    if(time===null||box.expiresAt<=time||!sameOwner())continue;
    const latest=now();if(!Number.isSafeInteger(latest)||latest<box.expiresAt-TTL||latest>=box.expiresAt)continue;
    await handle(req,box.expiresAt);
    return true;
   }
   return false;
  }catch{return false}
  finally{busy=false}
 }
 function close(){
  if(closed)return;closed=true;clearInterval(timer);
  // Never remove a marker belonging to another controller.
  try{if(sameOwner())fs.unlinkSync(p.marker)}catch{}
 }
 timer=setInterval(()=>{void poll()},intervalMs);timer.unref?.();
 return {poll,close};
}
// External same-user coordinator: one submission per phase; only receipt
// polling is repeatable. This grants no installer or process authority.
function createUpdateMailboxClient(profile,requestId,{timeoutMs=12000,pollMs=50}={}){
 if(!UUID.test(requestId||'')||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000||!Number.isInteger(pollMs)||pollMs<10||pollMs>1000)throw Error('INVALID_UPDATE_CLIENT');
 let marker,held;const attempted=new Set();
 const receipt=()=>{
  const p=retryRead(()=>paths(profile)),file=path.join(p.dir,requestId+'.json');
  const r=readJson(file,{optional:true,singleLink:true});if(r===undefined)return null;
  const time=Date.parse(r?.time||'');
  if(r?.version!==1||r.requestId!==requestId||!UUID.test(r.controller||'')||r.canInstall!==false||!['RESERVED','HELD','EXIT_REQUESTED','BLOCKED','UNKNOWN'].includes(r.status)||!Number.isFinite(time)||time>Date.now()+1000)throw Error('RECEIPT_UNTRUSTED');
  return r;
 };
 async function phase(name){
  if(attempted.has(name))throw Error('ALREADY_ATTEMPTED');
  if(name==='exit'&&!held)throw Error('HOLD_UNCONFIRMED');
  attempted.add(name);
  const old=receipt();
  if(name==='prepare'){
   if(old)throw Error('ALREADY_RESERVED');
   marker=markerRead(retryRead(()=>paths(profile)));
  }else if(!old||old.status!=='HELD'||old.controller!==held.controller||old.leaseUntil!==held.leaseUntil)throw Error('HOLD_UNCONFIRMED');
  const req={version:1,kind:'mcpgo-update-handoff',requestId,phase:name};
  if(submitUpdateRequest(profile,req,{expectedMarker:marker}).status!=='QUEUED')throw Error('SUBMISSION_UNKNOWN');
  const end=performance.now()+timeoutMs;
  while(performance.now()<end){
   const r=receipt();
   if(r){
    if(name==='exit'&&r.controller!==held.controller)throw Error('CONTROLLER_CHANGED');
    if(['BLOCKED','UNKNOWN'].includes(r.status))return r;
    if(name==='prepare'&&r.status==='HELD'){held=r;return r}
    if(name==='exit'&&r.status==='EXIT_REQUESTED')return r;
    if(name==='prepare'&&r.status==='EXIT_REQUESTED')throw Error('RECEIPT_UNTRUSTED');
   }
   await new Promise(resolve=>setTimeout(resolve,pollMs));
  }
  throw Error('RECEIPT_TIMEOUT');
 }
 return Object.freeze({prepare:()=>phase('prepare'),exit:()=>phase('exit')});
}
module.exports={startUpdateMailbox,submitUpdateRequest,createUpdateMailboxClient};
