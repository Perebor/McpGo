import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {beginLocalCycle,completeLocalCycle,readLocalProductivity} from '../local-cycle-ledger.mjs';
import {readModelUsageSummary} from '../model-use-ledger.mjs';
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-local-cycle-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const repo=path.join(dir,'repo');fs.mkdirSync(repo);
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 const write=(name,body)=>{const f=path.join(repo,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,body)};
 git('init','-q');git('config','user.name','Local fixture');git('config','user.email','fixture@example.invalid');git('remote','add','origin','https://github.com/Perebor/McpGo.git');
 write('autosend/fixture.mjs','export const value=1;\n');
 write('autosend/tests/fixture.test.mjs',"import test from 'node:test';import assert from 'node:assert/strict';import {value} from '../fixture.mjs';test('actual assertion',()=>assert.ok(value>0));");
 write('windows/tests/fixture.test.cjs',"require('node:test')('actual Windows assertion',()=>require('node:assert/strict').equal(1,1));");
 git('add','.');git('commit','-qm','baseline');
 const ledger=path.join(dir,'usage.sqlite3'),taskId=crypto.randomUUID();
 const db=new DatabaseSync(ledger);db.exec('CREATE TABLE autosend_observations(event_id TEXT PRIMARY KEY,project TEXT,agent TEXT,task_id TEXT,outcome TEXT,observed_at TEXT,source_kind TEXT,event_fingerprint TEXT)');db.close();
 const receipt=(outcome='CHAT_RESPONSE_OBSERVED',time=new Date().toISOString(),tamper=false)=>{
  const event={version:1,event_id:'autosend:'+crypto.randomUUID(),project:'task:'+taskId,agent:'chatgpt_autosend',task_id:taskId,outcome,observed_at:time,source_kind:'LOCAL_AUTOSEND_RECEIPT_NOT_PROVIDER_SIGNED'};
  const fp=crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
  const db=new DatabaseSync(ledger);db.prepare('INSERT INTO autosend_observations VALUES(?,?,?,?,?,?,?,?)').run(event.event_id,event.project,event.agent,event.task_id,event.outcome,event.observed_at,event.source_kind,tamper?'f'.repeat(64):fp);db.close();return event.event_id;
 };
 const receiptId=receipt(),opts={repo,ledger,taskId,receiptId};
 const commit=(name,body)=>{write(name,body);git('add','.');git('commit','-qm','fixture change');return git('rev-parse','HEAD')};
 return {opts,git,write,commit,receipt};
}
test('real Git delta and actual Node tests are linked once to an exact observed receipt',t=>{
 const f=fixture(t),start=beginLocalCycle(f.opts);
 assert.equal(start.baseline,f.git('rev-parse','HEAD'));
 const head=f.commit('autosend/fixture.mjs','export const value=2;\n');
 const result=completeLocalCycle(f.opts);
 assert.equal(result.head,head);assert.equal(result.sourceFiles,1);assert.equal(result.codeCommits,1);assert.equal(result.testsPassed,2);
 assert.equal(result.outcome,'CODE_AND_TESTS_VERIFIED');
 assert.equal(completeLocalCycle(f.opts).head,head);
 assert.equal(readLocalProductivity(f.opts.ledger,f.opts.taskId).codeCommits,1);
 const summary=readModelUsageSummary(f.opts.ledger)[0];
 assert.equal(summary.local_productivity.codeCommits,1);
 assert.equal(summary.local_productivity.testsPassed,2);
 assert.equal(summary.provider_confirmed_model_calls,null);
 assert.equal(readLocalProductivity(f.opts.ledger,f.opts.taskId).providerConfirmedCalls,null);
});
test('dirty baseline, foreign receipt and invalid fingerprint cannot start a cycle',t=>{
 const f=fixture(t);
 assert.throws(()=>beginLocalCycle({...f.opts,taskId:crypto.randomUUID()}),/receipt/i);
 const bad=f.receipt('CHAT_RESPONSE_OBSERVED',new Date(Date.now()+1).toISOString(),true);
 assert.throws(()=>beginLocalCycle({...f.opts,receiptId:bad}),/receipt/i);
 f.write('untracked.mjs','dirty');
 assert.throws(()=>beginLocalCycle(f.opts),/dirty/i);
});
test('new receipt blocks ambiguous attribution; no credit for failed real tests',t=>{
 const f=fixture(t);beginLocalCycle(f.opts);
 f.commit('autosend/fixture.mjs','export const value=-1;\n');
 assert.throws(()=>completeLocalCycle(f.opts),/test/i);
 assert.equal(readLocalProductivity(f.opts.ledger,f.opts.taskId).codeCommits,0);
 f.commit('autosend/fixture.mjs','export const value=2;\n');
 f.receipt('CHAT_RESPONSE_OBSERVED',new Date(Date.now()+1000).toISOString());
 assert.throws(()=>completeLocalCycle(f.opts),/receipt/i);
 assert.equal(readLocalProductivity(f.opts.ledger,f.opts.taskId).completedCycles,0);
});
test('documentation-only commits cannot inflate code output',t=>{
 const f=fixture(t);beginLocalCycle(f.opts);f.commit('README.md','doc only');
 const r=completeLocalCycle(f.opts);assert.equal(r.outcome,'TEST_ONLY');assert.equal(r.codeCommits,0);assert.equal(r.sourceFiles,0);assert.equal(r.testsPassed,2);
});
test('a later cycle cannot count an already credited commit or reset an existing baseline',t=>{
 const f=fixture(t);beginLocalCycle(f.opts);f.commit('autosend/fixture.mjs','export const value=2;\n');
 assert.throws(()=>beginLocalCycle(f.opts),/baseline|checkpoint/i);completeLocalCycle(f.opts);
 const next={...f.opts,receiptId:f.receipt('CHAT_RESPONSE_OBSERVED',new Date().toISOString())};
 beginLocalCycle(next);const r=completeLocalCycle(next);assert.equal(r.codeCommits,0);
 const summary=readLocalProductivity(f.opts.ledger,f.opts.taskId);assert.equal(summary.completedCycles,2);assert.equal(summary.codeCommits,1);
});
