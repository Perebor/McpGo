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
function readJson(file){
 const s=fs.lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||s.size>4096)throw Error('UPDATE_FILE_UNTRUSTED');
 return JSON.parse(fs.readFileSync(file,'utf8'));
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
 try{p=paths(profile);m=markerRead(p)}catch{throw Error('CONTROLLER_UNAVAILABLE')}
 if(expectedMarker&&(m.controller!==expectedMarker.controller||m.pid!==expectedMarker.pid))throw Error('CONTROLLER_CHANGED');
 const time=now();
 if(m.updatedAt>time||time-m.updatedAt>MAX_AGE)throw Error('CONTROLLER_UNAVAILABLE');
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
    const req=validateHandoffRequest(box?.request),time=now();
    if(!sameOwner()||box?.version!==1||box.controller!==controller||!Number.isSafeInteger(box.expiresAt)||
       box.expiresAt<=time||box.expiresAt>time+TTL||!req||req.requestId!==match[1]||req.phase!==match[2])continue;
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
  const p=paths(profile),file=path.join(p.dir,requestId+'.json');
  let stat;try{stat=fs.lstatSync(file)}catch(e){if(e.code==='ENOENT')return null;throw e}
  if(stat.nlink!==1)throw Error('RECEIPT_UNTRUSTED');
  const r=readJson(file),time=Date.parse(r?.time||'');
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
   marker=markerRead(paths(profile));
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
