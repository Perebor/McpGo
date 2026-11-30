/** Optional, owner-configured MCP-12 observer. No chat text or test command comes from the browser. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fp=/^[a-f0-9]{64}$/;
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const maxJobMs=480000;
const worker=fileURLToPath(new URL('./local-cycle-ledger.mjs',import.meta.url));
const schema="CREATE TABLE IF NOT EXISTS mcpgo_auto_cycle_jobs(receipt TEXT PRIMARY KEY, task_id TEXT NOT NULL, anchor TEXT NOT NULL, root_fp TEXT NOT NULL, branch TEXT NOT NULL, policy_fp TEXT NOT NULL, phase TEXT NOT NULL, run_token TEXT NOT NULL, deadline INTEGER NOT NULL, created_at INTEGER NOT NULL, failure TEXT)";
export function validateLocalCyclePolicy(p){
 if(!p||p.version!==1||!uuid.test(p.taskId||'')||typeof p.url!=='string'||
    !/^https:\/\/chatgpt\.com\/g\/g-p-[a-f0-9]{32}-mcpgo\/c\/[a-f0-9-]{36}$/i.test(p.url)||
    !uuid.test(p.url.split('/').at(-1))||typeof p.repo!=='string'||!path.isAbsolute(p.repo)||
    /^\\\\/.test(p.repo)||typeof p.branch!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,199}$/.test(p.branch)||
    Object.keys(p).some(k=>!['version','taskId','url','repo','branch'].includes(k)))throw Error('LOCAL_CYCLE_POLICY_INVALID');
 const repo=fs.realpathSync(p.repo);
 if(!fs.statSync(repo).isDirectory()||fs.lstatSync(p.repo).isSymbolicLink())throw Error('LOCAL_CYCLE_POLICY_INVALID');
 return Object.freeze({version:1,taskId:p.taskId,url:p.url,repo,branch:p.branch});
}
export function loadLocalCyclePolicy(file){
 if(!fs.existsSync(file))return null;
 const s=fs.lstatSync(file);
 if(!s.isFile()||s.isSymbolicLink()||s.size>8192)throw Error('LOCAL_CYCLE_POLICY_INVALID');
 return validateLocalCyclePolicy(JSON.parse(fs.readFileSync(file,'utf8')));
}
function workerEnv(){
 // Never inherit Browser/Terminal credentials into the source test process.
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|LANG|LC_ALL|TZ|USERNAME|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
 return env;
}
function captureBaseline(policy){
 return new Promise((resolve,reject)=>{
  execFile(process.execPath,[worker,'snapshot',policy.repo,policy.branch],{cwd:policy.repo,env:workerEnv(),windowsHide:true,timeout:10000,maxBuffer:16384},(err,out)=>{
   if(err){reject(Error('BASELINE_CAPTURE_FAILED'));return}
   try{resolve(JSON.parse(out))}catch{reject(Error('BASELINE_CAPTURE_INVALID'))}
  });
 });
}
function launchWorker({phase,ledger,policy,receipt,token}){
 const env=workerEnv();
 return new Promise(resolve=>{
  const child=spawn(process.execPath,[worker,phase==='BEGIN_RUNNING'?'auto-begin':'auto-complete',ledger,policy.taskId,receipt,policy.repo,policy.branch,token],{cwd:policy.repo,env,windowsHide:true,stdio:'ignore',timeout:maxJobMs-5000});
  child.once('error',()=>resolve(false));child.once('exit',code=>resolve(code===0));
 });
}
export function createLocalCycleAutomation({ledger,policy,launch=launchWorker,now=Date.now}){
 const p=policy?validateLocalCyclePolicy(policy):null;
 const noop={beforeSend:async()=>false,onVerified:()=>false,beforeNext:()=>true};
 if(!p)return noop;
 const policyFp=hash(JSON.stringify(p)),rootFp=hash(p.repo);
 const matches=t=>t?.id===p.taskId&&t.url===p.url&&t.next_task_mode===true&&
  t.schedule_mode==='interval'&&t.interval_seconds===60&&t.interval_offset_seconds===0&&!t.smart_v2_project&&!t.handoff_archived_at&&!t.force_remove_requested_at;
 function withDb(fn){
  if(!fs.existsSync(ledger)||!fs.lstatSync(ledger).isFile()||fs.lstatSync(ledger).isSymbolicLink())throw Error('LOCAL_CYCLE_LEDGER_UNAVAILABLE');
  const db=new DatabaseSync(ledger);try{db.exec('PRAGMA busy_timeout=1000');db.exec(schema);
   db.exec("CREATE TABLE IF NOT EXISTS mcpgo_pre_send_baselines(slot TEXT PRIMARY KEY, task_id TEXT NOT NULL, policy_fp TEXT NOT NULL, root_fp TEXT NOT NULL, branch TEXT NOT NULL, baseline TEXT NOT NULL, captured_at TEXT NOT NULL, bound_receipt TEXT UNIQUE)");
   return fn(db)}finally{db.close()}
 }
 function tx(fn){return withDb(db=>{db.exec('BEGIN IMMEDIATE');try{const r=fn(db);db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}})}
 function fail(receipt,token,reason){
  try{withDb(db=>db.prepare("UPDATE mcpgo_auto_cycle_jobs SET phase='UNVERIFIED',failure=? WHERE receipt=? AND run_token=? AND phase IN ('BEGIN_RUNNING','COMPLETE_RUNNING')").run(reason,receipt,token))}catch{}
 }
 function start(job){
  try{Promise.resolve(launch({phase:job.phase,ledger,policy:p,receipt:job.receipt,token:job.run_token})).then(()=>fail(job.receipt,job.run_token,'WORKER_INCOMPLETE'),()=>fail(job.receipt,job.run_token,'WORKER_FAILED'))}
  catch{fail(job.receipt,job.run_token,'WORKER_FAILED')}
 }
 return {
  async beforeSend(task,slot){
   if(!matches(task)||!/^[a-f0-9]{32}$/.test(slot||''))return false;
   try{
    // Parent persists only a successful child result, before receipt reservation.
    const s=await captureBaseline(p),captured=Date.parse(s.capturedAt);
    if(s.rootFp!==rootFp||s.branch!==p.branch||!/^[a-f0-9]{40}$/.test(s.head||'')||
       !Number.isFinite(captured)||captured>Date.now()||Date.now()-captured>15000)return false;
    return tx(db=>db.prepare('INSERT OR IGNORE INTO mcpgo_pre_send_baselines VALUES(?,?,?,?,?,?,?,NULL)').run(slot,p.taskId,policyFp,rootFp,p.branch,s.head,s.capturedAt).changes===1);
   }catch{return false}
  },
  onVerified(task,attempt){
   if(!matches(task)||attempt?.task_id!==task.id||attempt.result!=='verified'||!uuid.test(attempt.id||'')||!/^[a-f0-9]{32}$/.test(attempt.slot_id||''))return false;
   const e=attempt.diagnostic;
   if(e?.messageFound!==true||e.urlMatched!==true||e.lastTextMatched!==true||e.clickCommitted!==true||!fp.test(e.verifiedUserIdHash||''))return false;
   try{
    const job=tx(db=>{
     const receipt='autosend:'+attempt.id;
     const r=db.prepare("SELECT event_id, observed_at FROM autosend_observations WHERE event_id=? AND task_id=? AND project=? AND agent='chatgpt_autosend' AND outcome='CHAT_RESPONSE_OBSERVED'").get(receipt,p.taskId,'task:'+p.taskId);
     if(!r)return null;
     const b=db.prepare('SELECT * FROM mcpgo_pre_send_baselines WHERE slot=? AND task_id=? AND policy_fp=? AND root_fp=? AND branch=? AND bound_receipt IS NULL').get(attempt.slot_id,p.taskId,policyFp,rootFp,p.branch);
     const elapsed=Date.parse(r.observed_at)-Date.parse(b?.captured_at);
     if(!b||!Number.isFinite(elapsed)||elapsed<0||elapsed>600000)return null;
     const token=crypto.randomUUID(),time=now();
     const result=db.prepare("INSERT OR IGNORE INTO mcpgo_auto_cycle_jobs VALUES(?,?,?,?,?,?,'BEGIN_RUNNING',?,?,?,NULL)").run(receipt,p.taskId,e.verifiedUserIdHash,rootFp,p.branch,policyFp,token,time+maxJobMs,time);
     if(result.changes!==1)return null;
     if(db.prepare('UPDATE mcpgo_pre_send_baselines SET bound_receipt=? WHERE slot=? AND bound_receipt IS NULL').run(receipt,b.slot).changes!==1)throw Error('BASELINE_BIND_CONFLICT');
     return {receipt,run_token:token,phase:'BEGIN_RUNNING'};
    });
    if(!job)return false;start(job);return true;
   }catch{return false}
  },
  beforeNext(task,userAnchor,matchesOutbound=true){
   if(!matches(task)||!fp.test(userAnchor||''))return true;
   try{
    const decision=tx(db=>{
     // Select only the latest unambiguous observation for this task, never an old result.
     const rows=db.prepare('SELECT event_id,outcome,observed_at FROM autosend_observations WHERE task_id=? ORDER BY observed_at DESC LIMIT 2').all(p.taskId);
     if(!rows.length||rows[0].outcome!=='CHAT_RESPONSE_OBSERVED'||rows[0].observed_at===rows[1]?.observed_at)return {ready:true};
     const j=db.prepare('SELECT * FROM mcpgo_auto_cycle_jobs WHERE receipt=? AND task_id=?').get(rows[0].event_id,p.taskId);
     if(!j||['VERIFIED','UNVERIFIED'].includes(j.phase))return {ready:true};
     if(j.policy_fp!==policyFp||j.anchor!==userAnchor||matchesOutbound!==true){
      db.prepare("UPDATE mcpgo_auto_cycle_jobs SET phase='UNVERIFIED',failure='SCOPE_OR_REPLY_CHANGED' WHERE receipt=?").run(j.receipt);return {ready:true};
     }
     if(j.phase==='BEGIN_RUNNING'||j.phase==='COMPLETE_RUNNING'){
      if(now()<j.deadline)return {ready:false};
      db.prepare("UPDATE mcpgo_auto_cycle_jobs SET phase='UNVERIFIED',failure='MEASUREMENT_TIMEOUT' WHERE receipt=?").run(j.receipt);return {ready:true};
     }
     if(j.phase!=='OPEN')return {ready:true};
     const token=crypto.randomUUID();
     db.prepare("UPDATE mcpgo_auto_cycle_jobs SET phase='COMPLETE_RUNNING',run_token=?,deadline=? WHERE receipt=? AND phase='OPEN'").run(token,now()+maxJobMs,j.receipt);
     return {ready:false,job:{receipt:j.receipt,phase:'COMPLETE_RUNNING',run_token:token}};
    });
    if(decision.job)start(decision.job);return decision.ready;
   }catch{return false}
  }
 };
}
