'use strict';
// Same-user native mailbox command. No network listener, renderer input,
// executable path or installer launch. Receipt is evidence, not install authority.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const GENERATION=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const KIND='mcpgo-update-handoff',MIN_LEASE=60000,MAX_LEASE=900000;
function validateHandoffRequest(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==4||value.version!==1||value.kind!==KIND||
    !UUID.test(value.requestId||'')||!['prepare','exit'].includes(value.phase))return null;
 return {version:1,kind:KIND,requestId:value.requestId,phase:value.phase};
}
function parseHandoffArgs(args){
 if(!Array.isArray(args))throw Error('INVALID_UPDATE_HANDOFF_ARGUMENTS');
 if(!args.some(a=>typeof a==='string'&&a.startsWith('--mcpgo-')&&/update/.test(a)))return null;
 const m=args.length===1&&/^--mcpgo-(prepare|exit)-update=([a-f0-9-]+)$/.exec(args[0]);
 const result=m&&validateHandoffRequest({version:1,kind:KIND,phase:m[1],requestId:m[2]});
 if(!result)throw Error('INVALID_UPDATE_HANDOFF_ARGUMENTS');
 return result;
}
// Windows readers can briefly deny delete-sharing on an existing receipt.
// Retry only publication of the exact staged bytes, never the handoff itself.
// Synchronous bounded wait keeps the controller's single-writer section intact.
const RECEIPT_RETRY_MS=[10,20,40,80,160,320,640];
function receiptBytes(file){
 const s=fs.lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>4096)throw Error('RECEIPT_UNTRUSTED');
 return {dev:s.dev,ino:s.ino,bytes:fs.readFileSync(file)};
}
function sameReceipt(file,expected){
 try{const actual=receiptBytes(file);return actual.dev===expected.dev&&actual.ino===expected.ino&&actual.bytes.equals(expected.bytes)}
 catch{return false}
}
function publishReceipt(staged,target,previous){
 const payload=receiptBytes(staged);
 for(let attempt=0;;attempt++){
  if(!sameReceipt(staged,payload)||!sameReceipt(target,previous))throw Error('RECEIPT_PUBLICATION_CONFLICT');
  try{fs.renameSync(staged,target);return}
  catch(e){
   if(!['EPERM','EACCES','EBUSY'].includes(e.code)||attempt>=RECEIPT_RETRY_MS.length)throw e;
   if(!sameReceipt(staged,payload)||!sameReceipt(target,previous))throw Error('RECEIPT_PUBLICATION_UNCERTAIN');
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,RECEIPT_RETRY_MS[attempt]);
  }
 }
}
function createUpdateHandoff({profile,preflight,fingerprint,hold,confirmHeld,requestQuit,now=Date.now}){
 let active=null,busy=false;
 const instance=crypto.randomUUID();
 function directory(){
  const root=fs.realpathSync(profile);
  if(!fs.statSync(root).isDirectory()||fs.lstatSync(profile).isSymbolicLink())throw Error('PROFILE_UNTRUSTED');
  const dir=path.join(root,'UpgradeHandoff');
  try{fs.mkdirSync(dir,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(dir)!==dir)throw Error('RECEIPT_DIRECTORY_UNTRUSTED');
  return dir;
 }
 function file(key){return path.join(directory(),key+'.json')}
 function read(key){
  const f=file(key);
  let stat;try{stat=fs.lstatSync(f)}catch(e){if(e.code==='ENOENT')return null;throw e}
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)throw Error('RECEIPT_UNTRUSTED');
  const r=JSON.parse(fs.readFileSync(f,'utf8'));
  if(r.version!==1||r.requestId!==key||!UUID.test(r.controller||'')||!['RESERVED','HELD','BLOCKED','UNKNOWN','EXIT_REQUESTED'].includes(r.status))throw Error('RECEIPT_UNTRUSTED');
  return r;
 }
 function write(key,status,reason,leaseUntil=null,initial=false){
  const f=file(key);
  const r={version:1,requestId:key,controller:instance,status,reason,leaseUntil,time:new Date(now()).toISOString(),canInstall:false};
  const previous=initial?null:receiptBytes(f);
  const dest=initial?f:f+'.'+crypto.randomUUID()+'.tmp';
  const fd=fs.openSync(dest,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(r)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  if(!initial)publishReceipt(dest,f,previous);
  return r;
 }
 const rejected=(status,reason)=>({status,reason,canInstall:false});
 function validProof(p){
  return p&&GENERATION.test(p.generation||'')&&Number.isSafeInteger(p.hostPid)&&p.hostPid>0&&Number.isSafeInteger(p.backendPid)&&p.backendPid>0&&p.hostPid!==p.backendPid&&
   Number.isSafeInteger(p.leaseUntil)&&p.leaseUntil-now()>=MIN_LEASE&&p.leaseUntil-now()<=MAX_LEASE;
 }
 const sameProof=(a,b)=>validProof(a)&&validProof(b)&&a.generation===b.generation&&a.hostPid===b.hostPid&&a.backendPid===b.backendPid&&a.leaseUntil===b.leaseUntil;
 const ready=async key=>{const p=await preflight(key);return p?.status==='READY_FOR_BACKUP'?'READY':p?.status==='BLOCKED'?'BLOCKED':'UNKNOWN'};
 const fp=()=>{const f=fingerprint();if(!/^[a-f0-9]{64}$/.test(f||''))throw Error('STATE_FINGERPRINT_UNKNOWN');return f};
 return {
  async handle(input){
   const req=validateHandoffRequest(input);if(!req)return rejected('BLOCKED','INVALID_REQUEST');
   const key=req.requestId;
   // Same event loop owns this reservation; durable receipt prevents restart replay.
   if(busy)return rejected('BLOCKED','HANDOFF_BUSY');
   busy=true;
   try{
    const old=read(key);
    if(req.phase==='prepare'){
     if(old){
      if(old.status==='RESERVED')return rejected('UNKNOWN','RESERVATION_UNRESOLVED');
      if(old.status==='HELD'&&(old.controller!==instance||active?.key!==key||!validProof(active.proof)))return rejected('UNKNOWN','HISTORICAL_HOLD_ONLY');
      return old;
     }
     if(active)return write(key,'BLOCKED','HANDOFF_BUSY',null,true);
     write(key,'RESERVED','PREFLIGHT_PENDING',null,true);
     let attemptedHold=false;
     try{
      const state=await ready(key);
      if(state!=='READY')return write(key,state,'PREFLIGHT_NOT_READY');
      const before=fp();
      // Once hold is attempted, a lost response never permits another hold.
      active={key,uncertain:true};attemptedHold=true;
      const h=await hold();
      const p=await confirmHeld();
      if(h?.status!=='HELD'||!validProof(p)||h.leaseUntil!==p.leaseUntil||
         await ready(key)!=='READY'||fp()!==before)throw Error('HANDOFF_UNCONFIRMED');
      active={key,proof:p,fingerprint:before,uncertain:false};
      return write(key,'HELD','HOST_AUTHENTICATED',p.leaseUntil);
     }catch{
      if(!attemptedHold)active=null;
      return write(key,'UNKNOWN','PREPARATION_UNCONFIRMED');
     }
    }
    if(old?.status==='EXIT_REQUESTED')return old;
    if(!old||old.status!=='HELD'||old.controller!==instance||!active||active.key!==key||active.uncertain)
     return rejected('BLOCKED','NO_CURRENT_HANDOFF');
    try{
     if(await ready(key)!=='READY'||fp()!==active.fingerprint)throw Error('STATE_CHANGED');
     const p=await confirmHeld();
     if(!sameProof(active.proof,p)||await ready(key)!=='READY'||fp()!==active.fingerprint)throw Error('HANDOFF_CHANGED');
    }catch{
     active={key,uncertain:true};
     return write(key,'BLOCKED','EXIT_PREFLIGHT_CHANGED');
    }
    // Durable exit intent before quit. Never infer process exit or install safety.
    const leaseUntil=active.proof.leaseUntil;
    active={key,uncertain:true};
    const intent=write(key,'EXIT_REQUESTED','VERIFY_CONTROLLER_EXIT_EXTERNALLY',leaseUntil);
    try{requestQuit()}catch{return rejected('UNKNOWN','EXIT_INTENT_RECORDED')}
    return intent;
   }catch{return rejected(req.phase==='exit'?'BLOCKED':'UNKNOWN','HANDOFF_RECEIPT_UNAVAILABLE')}
   finally{busy=false}
  }
 };
}
function measurementQuiescence(profile){
 let db;
 try{
  const dir=path.join(profile,'AutoSend'),file=path.join(dir,'usage.sqlite3');
  if(!fs.existsSync(file))return true;
  if(fs.lstatSync(dir).isSymbolicLink()||fs.lstatSync(file).isSymbolicLink()||!fs.statSync(file).isFile())return false;
  const {DatabaseSync}=require('node:sqlite');db=new DatabaseSync(file,{readOnly:true});
  db.exec('PRAGMA busy_timeout=1000');
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcpgo_auto_cycle_jobs'").get())return true;
  return db.prepare("SELECT COUNT(*) AS n FROM mcpgo_auto_cycle_jobs WHERE phase IS NULL OR phase NOT IN ('OPEN','VERIFIED','UNVERIFIED')").get().n===0;
 }catch{return false}
 finally{db?.close()}
}
module.exports={parseHandoffArgs,validateHandoffRequest,createUpdateHandoff,measurementQuiescence};
