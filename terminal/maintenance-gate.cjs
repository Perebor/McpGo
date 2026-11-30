'use strict';
// A same-user, cross-process admission fence. Claims are published BEFORE
// checking the fence. A coordinator publishes the fence BEFORE checking claims.
// Thus either an operation is admitted and visible to the drain, or it is denied.
// No PID-based reclamation or lease expiry: uncertainty survives process death.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function present(file){
 try{fs.lstatSync(file);return true}catch(e){if(e.code==='ENOENT')return false;throw e}
}
function trustedDir(dir){
 const s=fs.lstatSync(dir);
 if(!s.isDirectory()||s.isSymbolicLink()||fs.realpathSync(dir)!==dir)throw Error('MAINTENANCE_PATH_UNTRUSTED');
}
function createGate(root){
 if(typeof root!=='string'||!path.isAbsolute(root))throw Error('MAINTENANCE_PATH_UNTRUSTED');
 root=path.resolve(root);trustedDir(root);
 const claims=path.join(root,'claims'),marker=path.join(root,'maintenance.json');
 try{fs.mkdirSync(claims,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 function check(){trustedDir(root);trustedDir(claims)}
 function write(file,value){
  const fd=fs.openSync(file,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(value)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 }
 function owned(file,id){
  const s=fs.lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.size>4096)throw Error('MAINTENANCE_STATE_UNKNOWN');
  const r=JSON.parse(fs.readFileSync(file,'utf8'));
  if(r.version!==1||r.id!==id||r.pid!==process.pid)throw Error('MAINTENANCE_OWNER_UNKNOWN');
 }
 return Object.freeze({
  root,
  blocked(){try{check();return present(marker)}catch{return true}},
  // Observer only: the external transaction retains ownership of the fence.
  drainedFor(id){
   try{
    check();const s=fs.lstatSync(marker);
    if(!s.isFile()||s.isSymbolicLink()||s.size>4096)return false;
    const r=JSON.parse(fs.readFileSync(marker,'utf8'));
    return UUID.test(id||'')&&r.version===1&&r.id===id&&Number.isSafeInteger(r.pid)&&r.pid>0&&fs.readdirSync(claims).length===0;
   }catch{return false}
  },
  enter(service){
   if(typeof service!=='string'||!/^[a-z][a-z0-9-]{0,40}$/.test(service))throw Error('MAINTENANCE_SERVICE_INVALID');
   check();if(present(marker))throw Error('MAINTENANCE_ACTIVE');
   const id=crypto.randomUUID(),file=path.join(claims,id+'.json');
   write(file,{version:1,id,pid:process.pid,service,time:Date.now()});
   let released=false;
   const release=()=>{if(released)return;check();owned(file,id);fs.unlinkSync(file);released=true};
   // The first check is an optimization only. This second check closes the race.
   if(present(marker)){release();throw Error('MAINTENANCE_ACTIVE')}
   return release;
  },
  acquire(id){
   if(!UUID.test(id||''))throw Error('MAINTENANCE_REQUEST_INVALID');
   check();
   try{write(marker,{version:1,id,pid:process.pid,time:Date.now()})}
   catch(e){if(e.code==='EEXIST')throw Error('MAINTENANCE_ACTIVE');throw e}
   let released=false;
   function verify(){if(released)throw Error('MAINTENANCE_RELEASED');check();owned(marker,id)}
   return Object.freeze({
    id,assertOwned:verify,
    drained(){verify();return fs.readdirSync(claims).length===0},
    release(){verify();fs.unlinkSync(marker);released=true}
   });
  }
 });
}
function configuredGate(){
 const root=process.env.MCPGO_MAINTENANCE_ROOT;
 return root?createGate(root):null;
}
function guardedHandler(gate,service,handler,allowReadOnly,deny){
 return async(req,res)=>{
  let release;
  try{if(gate&&!allowReadOnly(req))release=gate.enter(service)}
  catch{return deny(res)}
  try{return await handler(req,res)}
  finally{release?.()}
 };
}
module.exports={createGate,configuredGate,guardedHandler};
