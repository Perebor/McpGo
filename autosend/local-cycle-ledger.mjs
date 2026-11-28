/**
 * Owner-local McpGo productivity checkpoints. A receipt is observed delivery,
 * not billed model invocation. The measured Git interval is temporal evidence,
 * not proof of authorship. No chat contents, Git patch contents or tokens stored.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA=/^[0-9a-f]{40}$/;
const SOURCE='LOCAL_AUTOSEND_RECEIPT_NOT_PROVIDER_SIGNED';
const REPO='https://github.com/Perebor/McpGo.git';
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_|^NODE_OPTIONS$|^NODE_PATH$|^NODE_TEST_CONTEXT$/i.test(k)));
const now=()=>new Date().toISOString();
const schema="CREATE TABLE IF NOT EXISTS mcpgo_local_cycles(receipt TEXT PRIMARY KEY, task_id TEXT NOT NULL, receipt_time TEXT NOT NULL, receipt_fp TEXT NOT NULL, root_fp TEXT NOT NULL, branch TEXT NOT NULL, baseline TEXT NOT NULL, started_at TEXT NOT NULL, result_json TEXT); CREATE TABLE IF NOT EXISTS mcpgo_local_cycle_commits(sha TEXT PRIMARY KEY, receipt TEXT NOT NULL REFERENCES mcpgo_local_cycles(receipt))";
function open(file,readOnly=false){
 if(typeof file!=='string'||!file.endsWith('.sqlite3')||!fs.existsSync(file)||!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink()||fs.lstatSync(path.dirname(file)).isSymbolicLink())throw Error('Existing safe usage ledger required');
 const db=new DatabaseSync(file,{readOnly});
 db.exec('PRAGMA busy_timeout=10000');
 if(!readOnly){db.exec('PRAGMA foreign_keys=ON');db.exec(schema)}
 return db;
}
function transaction(db,fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
function git(repo,...args){
 const p=spawnSync('git',['-c','core.fsmonitor=false','-C',repo,...args],{env,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:8*1024*1024});
 if(p.error||p.status!==0)throw Error('Git check failed: '+args[0]);
 return p.stdout;
}
function snapshot(repo){
 const root=fs.realpathSync(repo);
 const top=fs.realpathSync(git(root,'rev-parse','--show-toplevel').trim());
 if(root!==top||git(root,'remote','get-url','origin').trim()!==REPO)throw Error('McpGo repository scope mismatch');
 if(git(root,'status','--porcelain=v1','-z','--untracked-files=all').length)throw Error('Dirty working tree');
 const branch=git(root,'symbolic-ref','--short','HEAD').trim(),head=git(root,'rev-parse','HEAD').trim();
 if(git(root,'status','--porcelain=v1','-z','--untracked-files=all').length||
    git(root,'rev-parse','HEAD').trim()!==head||git(root,'symbolic-ref','--short','HEAD').trim()!==branch)throw Error('Git snapshot changed');
 if(!SHA.test(head)||!branch)throw Error('Invalid HEAD');
 return {root,rootFp:hash(root),branch,head};
}
function receipt(db,taskId,receiptId){
 if(!UUID.test(taskId||'')||!UUID.test(String(receiptId||'').replace(/^autosend:/,''))||!String(receiptId).startsWith('autosend:'))throw Error('Invalid receipt scope');
 const r=db.prepare('SELECT * FROM autosend_observations WHERE event_id=?').get(receiptId);
 if(!r||r.task_id!==taskId||r.project!=='task:'+taskId||r.agent!=='chatgpt_autosend'||r.outcome!=='CHAT_RESPONSE_OBSERVED'||r.source_kind!==SOURCE)throw Error('Receipt is not a matching observed delivery');
 const event={version:1,event_id:r.event_id,project:r.project,agent:r.agent,task_id:r.task_id,outcome:r.outcome,observed_at:r.observed_at,source_kind:r.source_kind};
 const ms=Date.parse(r.observed_at);
 if(hash(JSON.stringify(event))!==r.event_fingerprint||!Number.isFinite(ms)||ms>Date.now()+1000)throw Error('Invalid receipt fingerprint or time');
 // Unknown/manual or another verified delivery at the same or later time is
 // ambiguous. Never attribute old work to an arbitrary most recent message.
 const rows=db.prepare('SELECT event_id, observed_at FROM autosend_observations WHERE task_id=?').all(taskId);
 if(rows.some(x=>x.event_id!==receiptId&&(!Number.isFinite(Date.parse(x.observed_at))||Date.parse(x.observed_at)>=ms)))throw Error('Receipt superseded or ambiguous');
 return r;
}
const publicStart=r=>({receipt:r.receipt,taskId:r.task_id,baseline:r.baseline,branch:r.branch,startedAt:r.started_at,receiptTime:r.receipt_time});
function autoGuard(db,{taskId,receiptId,autoToken,expectedBranch},s,phase){
 if(expectedBranch!==undefined&&expectedBranch!==s.branch)throw Error('Checkpoint branch mismatch');
 const table=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcpgo_auto_cycle_jobs'").get();
 const j=table?db.prepare('SELECT * FROM mcpgo_auto_cycle_jobs WHERE receipt=?').get(receiptId):null;
 if(!j&&!autoToken)return null;
 if(!j||!UUID.test(autoToken||'')||j.run_token!==autoToken||j.task_id!==taskId||
    j.root_fp!==s.rootFp||j.branch!==s.branch||j.phase!==phase||
    !Number.isSafeInteger(j.deadline)||j.deadline<=Date.now())throw Error('Automatic checkpoint not authorized or expired');
 return j;
}
function advanceAuto(db,j,phase){
 if(j&&db.prepare('UPDATE mcpgo_auto_cycle_jobs SET phase=?,failure=NULL WHERE receipt=? AND run_token=? AND phase=?').run(phase,j.receipt,j.run_token,j.phase).changes!==1)
  throw Error('Automatic checkpoint transition conflict');
}
export function beginLocalCycle({repo,ledger,taskId,receiptId,expectedBranch,autoToken}){
 // Automatic starts must use an immutable snapshot captured before Send.
 const manual=autoToken?null:snapshot(repo),db=open(ledger);
 try{return transaction(db,()=>{
  let s=manual,startedAt=now();
  if(autoToken){
   const b=db.prepare('SELECT * FROM mcpgo_pre_send_baselines WHERE bound_receipt=? AND task_id=?').get(receiptId,taskId);
   if(!b||!SHA.test(b.baseline)||b.branch!==expectedBranch||b.root_fp!==hash(fs.realpathSync(repo)))throw Error('Missing matching pre-Send baseline');
   s={rootFp:b.root_fp,branch:b.branch,head:b.baseline};startedAt=b.captured_at;
  }
  const job=autoGuard(db,{taskId,receiptId,autoToken,expectedBranch},s,'BEGIN_RUNNING');
  const r=receipt(db,taskId,receiptId);
  const old=db.prepare('SELECT * FROM mcpgo_local_cycles WHERE receipt=?').get(receiptId);
  if(old){if(job)throw Error('Existing checkpoint cannot be claimed automatically');if(old.task_id!==taskId||old.root_fp!==s.rootFp||old.branch!==s.branch||old.baseline!==s.head||old.receipt_fp!==r.event_fingerprint)throw Error('Checkpoint baseline conflict');return publicStart(old)}
  if(autoToken&&(!Number.isFinite(Date.parse(startedAt))||Date.parse(startedAt)>Date.parse(r.observed_at)||Date.parse(r.observed_at)-Date.parse(startedAt)>600000))throw Error('Invalid pre-Send timing');
  db.prepare('INSERT INTO mcpgo_local_cycles VALUES(?,?,?,?,?,?,?,?,NULL)').run(receiptId,taskId,r.observed_at,r.event_fingerprint,s.rootFp,s.branch,s.head,startedAt);
  advanceAuto(db,job,'OPEN');
  return publicStart(db.prepare('SELECT * FROM mcpgo_local_cycles WHERE receipt=?').get(receiptId));
 })}finally{db.close()}
}
const sourceFile=f=>/^(?:autosend\/|windows\/app\/|execution\/|messaging\/|terminal\/|playwright\/|onboarding\/|tools\/)/.test(f)&&!/(?:^|\/)(?:tests?|fixtures?|vendor|node_modules)\//.test(f)&&!/\.(?:test|spec)\./i.test(f)&&/\.(?:[cm]?js|tsx?|py|css|html|ps1)$/.test(f);
const names=x=>x.split('\0').filter(Boolean);
function runTests(root){
 const files=names(git(root,'ls-files','-z','--','autosend/tests','windows/tests')).filter(f=>/^autosend\/tests\/[^/]+\.test\.mjs$|^windows\/tests\/[^/]+\.test\.cjs$/.test(f)).sort();
 if(!files.some(f=>f.startsWith('autosend/'))||!files.some(f=>f.startsWith('windows/')))throw Error('Required test suites missing');
 const p=spawnSync(process.execPath,['--test','--test-reporter=tap',...files],{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:220000,maxBuffer:24*1024*1024});
 const log=p.stdout||'',read=k=>{const m=[...log.matchAll(new RegExp('^# '+k+' (\\d+)\\s*$','gm'))];return m.length?Number(m.at(-1)[1]):NaN};
 const tests=read('tests'),passed=read('pass'),failed=read('fail'),skipped=read('skipped'),cancelled=read('cancelled'),todo=read('todo');
 if(p.error||p.status!==0||![tests,passed,failed,skipped,cancelled,todo].every(Number.isSafeInteger)||failed||cancelled||todo||passed<1||passed+skipped!==tests)throw Error('Tests failed or test evidence incomplete');
 return {testsPassed:passed,testsSkipped:skipped,testLogSha256:hash(log),testSuiteSha256:hash(JSON.stringify(files)),testCommand:'node --test --test-reporter=tap (tracked AutoSend + Windows suites)'};
}
export function completeLocalCycle({repo,ledger,taskId,receiptId,expectedBranch,autoToken}){
 const db=open(ledger);
 try{
  const c=db.prepare('SELECT * FROM mcpgo_local_cycles WHERE receipt=? AND task_id=?').get(receiptId,taskId);
  if(!c)throw Error('Missing checkpoint');
  const before=snapshot(repo);
  autoGuard(db,{taskId,receiptId,autoToken,expectedBranch},before,'COMPLETE_RUNNING');
  if(c.root_fp!==before.rootFp||c.branch!==before.branch)throw Error('Checkpoint repo or branch mismatch');
  if(c.result_json){const result=JSON.parse(c.result_json);if(result.head!==before.head)throw Error('Completed checkpoint cannot be reused');return result}
  const r=receipt(db,taskId,receiptId);
  if(r.event_fingerprint!==c.receipt_fp||r.observed_at!==c.receipt_time)throw Error('Receipt changed');
  git(before.root,'merge-base','--is-ancestor',c.baseline,before.head);
  const range=c.baseline+'..'+before.head;
  if(git(before.root,'rev-list','--merges',range).trim())throw Error('Merge attribution unsupported');
  const net=names(git(before.root,'diff','--no-ext-diff','--name-only','-z',c.baseline,before.head)).filter(sourceFile);
  const commits=git(before.root,'rev-list','--reverse',range).trim().split(/\r?\n/).filter(Boolean);
  if(commits.length>100||commits.some(x=>!SHA.test(x)))throw Error('Invalid or oversized commit interval');
  const credited=net.length?commits.filter(sha=>names(git(before.root,'diff-tree','--root','--no-commit-id','--name-only','-r','-z',sha)).some(sourceFile)):[];
  const proof=autoToken&&!credited.length?{testsPassed:0,testsSkipped:0,testLogSha256:null,testSuiteSha256:null,testCommand:null,testsState:'NOT_RUN_NO_CODE_CHANGE'}:{...runTests(before.root),testsState:'PASS'};
  const after=snapshot(repo);
  if(JSON.stringify(before)!==JSON.stringify(after))throw Error('Git changed during tests');
  return transaction(db,()=>{
   const job=autoGuard(db,{taskId,receiptId,autoToken,expectedBranch},before,'COMPLETE_RUNNING');
   const fresh=receipt(db,taskId,receiptId);
   if(fresh.event_fingerprint!==c.receipt_fp)throw Error('Receipt changed');
   const current=db.prepare('SELECT * FROM mcpgo_local_cycles WHERE receipt=?').get(receiptId);
   if(!current||current.result_json||current.baseline!==c.baseline)throw Error('Checkpoint completion conflict');
   // Git snapshot was checked immediately before this SQLite-only transaction.
   const put=db.prepare('INSERT INTO mcpgo_local_cycle_commits(sha,receipt) VALUES(?,?)');
   for(const sha of credited)put.run(sha,receiptId);
   const preSend=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcpgo_pre_send_baselines'").get()&&db.prepare('SELECT 1 FROM mcpgo_pre_send_baselines WHERE bound_receipt=? AND task_id=? AND baseline=? AND captured_at=?').get(receiptId,taskId,c.baseline,c.started_at);
   const result={...publicStart(c),baselineTiming:preSend?'BEFORE_SEND':'AFTER_RECEIPT',head:before.head,sourceFiles:new Set(net).size,codeCommits:credited.length,commits:credited,...proof,completedAt:now(),outcome:credited.length?'CODE_AND_TESTS_VERIFIED':autoToken?'NO_CODE_CHANGE':'TEST_ONLY',evidenceSource:'LOCAL_GIT_AND_TEST_TEMPORAL_LINK',providerConfirmedCalls:null};
   db.prepare('UPDATE mcpgo_local_cycles SET result_json=? WHERE receipt=?').run(JSON.stringify(result),receiptId);
   advanceAuto(db,job,'VERIFIED');
   return result;
  });
 }finally{db.close()}
}
export function readLocalProductivity(ledger,taskId){
 if(!UUID.test(taskId||''))throw Error('Invalid task scope');
 const db=open(ledger,true);
 try{
  const summary={checkpointedCycles:0,completedCycles:0,productiveCycles:0,codeCommits:0,sourceFiles:0,testsPassed:0,testsSkipped:0,providerConfirmedCalls:null,measurement:'LOCAL_TEMPORAL_LINK_NOT_CAUSAL_PROOF'};
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcpgo_auto_cycle_jobs'").get()){
   const jobs=db.prepare('SELECT phase,COUNT(*) AS n FROM mcpgo_auto_cycle_jobs WHERE task_id=? GROUP BY phase').all(taskId);
   summary.autoJobs=jobs.reduce((n,j)=>n+Number(j.n),0);
   summary.autoVerified=Number(jobs.find(j=>j.phase==='VERIFIED')?.n||0);
   summary.autoUnverified=Number(jobs.find(j=>j.phase==='UNVERIFIED')?.n||0);
   summary.autoPending=summary.autoJobs-summary.autoVerified-summary.autoUnverified;
  }
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcpgo_local_cycles'").get())return summary;
  for(const row of db.prepare('SELECT result_json FROM mcpgo_local_cycles WHERE task_id=?').all(taskId)){
   summary.checkpointedCycles++;if(!row.result_json)continue;
   const r=JSON.parse(row.result_json);summary.completedCycles++;if(r.outcome==='CODE_AND_TESTS_VERIFIED')summary.productiveCycles++;
   for(const k of ['codeCommits','sourceFiles','testsPassed','testsSkipped'])summary[k]+=r[k];
  }
  return summary;
 }finally{db.close()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 try{
  const [cmd,ledger,taskId,receiptId,repo,expectedBranch,autoToken]=process.argv.slice(2);
  if(cmd==='snapshot'){
   const s=snapshot(ledger);
   if(s.branch!==taskId)throw Error('Checkpoint branch mismatch');
   console.log(JSON.stringify({rootFp:s.rootFp,branch:s.branch,head:s.head,capturedAt:now()}));
  }else{
  if(!['begin','complete','summary','auto-begin','auto-complete'].includes(cmd))throw Error('Usage: begin|complete|summary ledger taskId [receiptId repo]');
  if(cmd.startsWith('auto-')&&(!expectedBranch||!UUID.test(autoToken||'')))throw Error('Missing automatic checkpoint authority');
  const opts={repo,ledger,taskId,receiptId,...(cmd.startsWith('auto-')?{expectedBranch,autoToken}:{})};
  console.log(JSON.stringify(cmd==='summary'?readLocalProductivity(ledger,taskId):cmd.endsWith('begin')?beginLocalCycle(opts):completeLocalCycle(opts)));
  }
 }catch(e){console.error(String(e.message));process.exitCode=2}
}
