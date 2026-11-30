'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {DatabaseSync}=require('node:sqlite');
const {createGate}=require('../../terminal/maintenance-gate.cjs');
const {treeManifest,runDirectoryUpgrade}=require('../app/upgrade-runner.cjs');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-maint-txn-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const gateRoot=path.join(root,'gate'),profile=path.join(root,'profile'),install=path.join(root,'installed'),candidate=path.join(root,'candidate'),backup=path.join(root,'backup');
 for(const d of [gateRoot,profile,install,candidate])fs.mkdirSync(d);
 fs.mkdirSync(path.join(profile,'AutoSend'));
 fs.writeFileSync(path.join(profile,'AutoSend','tasks.json'),JSON.stringify({version:1,tasks:[{id:'fixture',enabled:false,status:'paused',delivery_count:10,next_task_seen:['receipt-a']}]}));
 fs.writeFileSync(path.join(profile,'AutoSend','message-key'),'fixture-key');
 const db=new DatabaseSync(path.join(profile,'AutoSend','usage.sqlite3'));
 db.exec("CREATE TABLE receipts(id TEXT PRIMARY KEY);INSERT INTO receipts VALUES('receipt-a')");db.close();
 fs.writeFileSync(path.join(install,'version.txt'),'old');fs.writeFileSync(path.join(candidate,'version.txt'),'new');
 const gate=createGate(gateRoot),candidateManifest=treeManifest(candidate),before=treeManifest(profile),old=treeManifest(install);
 const state={offline:true,checkCalls:0};
 const opts={gate,profile,install,candidate,backup,requestId:crypto.randomUUID(),expectedCandidate:candidateManifest.digest,expectedInstalled:old.digest,
   proveOffline:async()=>state.offline,verifyInstalled:async()=>{state.checkCalls++;return fs.readFileSync(path.join(install,'version.txt'),'utf8')==='new'}};
 return {root,gateRoot,gate,profile,install,candidate,backup,before,old,candidateManifest,state,opts};
}
test('fence blocks new admission, waits for existing cross-process claims and cannot be stolen',async t=>{
 const f=fixture(t),m=path.resolve(__dirname,'../../terminal/maintenance-gate.cjs');
 const child=spawn(process.execPath,['-e',"const g=require(process.argv[1]).createGate(process.argv[2]);const r=g.enter('terminal');console.log('entered');process.stdin.once('data',()=>{r();process.exit(0)})",m,f.gateRoot],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 t.after(()=>{if(child.exitCode===null)child.kill()});
 await once(child.stdout,'data');
 const fence=f.gate.acquire(crypto.randomUUID());
 assert.equal(fence.drained(),false);
 assert.throws(()=>f.gate.enter('browser'),/MAINTENANCE/);
 assert.throws(()=>f.gate.acquire(crypto.randomUUID()),/MAINTENANCE/);
 child.stdin.end('done');assert.equal((await once(child,'exit'))[0],0);
 assert.equal(fence.drained(),true);fence.release();
 const release=f.gate.enter('browser');release();
});
test('successful offline directory upgrade preserves byte-identical profile including SQLite and backup',async t=>{
 const f=fixture(t);const result=await runDirectoryUpgrade(f.opts);
 assert.equal(result.status,'VERIFIED');assert.equal(treeManifest(f.install).digest,f.candidateManifest.digest);
 assert.equal(treeManifest(f.profile).digest,f.before.digest);
 assert.equal(treeManifest(path.join(f.backup,'profile')).digest,f.before.digest);
 assert.equal(treeManifest(path.join(f.backup,'installed')).digest,f.old.digest);
 const db=new DatabaseSync(path.join(f.profile,'AutoSend','usage.sqlite3'),{readOnly:true});assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n,1);db.close();
 assert.equal(f.state.checkCalls,1);const release=f.gate.enter('terminal');release();
});
test('preflight refuses active claim or offline uncertainty without modifying installation',async t=>{
 const f=fixture(t),release=f.gate.enter('autosend');
 assert.equal((await runDirectoryUpgrade(f.opts)).status,'BLOCKED');release();
 assert.equal(treeManifest(f.install).digest,f.old.digest);assert.equal(fs.existsSync(f.backup),false);
 f.state.offline=false;assert.equal((await runDirectoryUpgrade({...f.opts,requestId:crypto.randomUUID()})).status,'BLOCKED');
 assert.equal(treeManifest(f.install).digest,f.old.digest);
});
test('failed post-install verification restores old install and exact profile, keeps backup and records failure',async t=>{
 const f=fixture(t);f.opts.verifyInstalled=async()=>false;
 const result=await runDirectoryUpgrade(f.opts);
 assert.equal(result.status,'ROLLED_BACK');
 assert.equal(treeManifest(f.install).digest,f.old.digest);assert.equal(treeManifest(f.profile).digest,f.before.digest);
 assert.equal(treeManifest(path.join(f.backup,'installed')).digest,f.old.digest);
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.backup,'transaction.json'),'utf8')).status,'ROLLED_BACK');
 const release=f.gate.enter('autosend');release();
});
test('unknown after replacement preserves fence and rollback material; no automatic replay or overwrite',async t=>{
 const f=fixture(t);f.opts.verifyInstalled=async()=>{f.state.offline=false;throw Error('uncertain')};
 const result=await runDirectoryUpgrade(f.opts);
 assert.equal(result.status,'RECOVERY_REQUIRED');
 assert.throws(()=>f.gate.enter('terminal'),/MAINTENANCE/);
 assert.equal(treeManifest(path.join(f.backup,'installed')).digest,f.old.digest);
 assert.equal((await runDirectoryUpgrade(f.opts)).status,'BLOCKED');
});
test('candidate tampering fails closed',async t=>{
 const f=fixture(t);fs.appendFileSync(path.join(f.candidate,'version.txt'),'tamper');
 assert.equal((await runDirectoryUpgrade(f.opts)).status,'BLOCKED');
 assert.equal(treeManifest(f.install).digest,f.old.digest);
});

test('profile drift during candidate verification is not overwritten, and the fence survives',async t=>{
 const f=fixture(t),file=path.join(f.profile,'AutoSend','tasks.json');
 f.opts.verifyInstalled=async()=>{fs.appendFileSync(file,'fixture changed');return false};
 const result=await runDirectoryUpgrade(f.opts);assert.equal(result.status,'RECOVERY_REQUIRED');
 assert.ok(fs.readFileSync(file,'utf8').endsWith('fixture changed'));
 assert.equal(f.gate.blocked(),true);assert.equal(treeManifest(path.join(f.backup,'profile')).digest,f.before.digest);
});
test('a previous transaction backup cannot authorize another transaction',async t=>{
 const f=fixture(t);fs.mkdirSync(f.backup);fs.writeFileSync(path.join(f.backup,'fixture.txt'),'preserve');
 assert.equal((await runDirectoryUpgrade(f.opts)).status,'BLOCKED');assert.equal(fs.readFileSync(path.join(f.backup,'fixture.txt'),'utf8'),'preserve');assert.equal(f.gate.blocked(),false);
});
test('crashed operation claim and mismatched transaction ID remain fail-closed',async t=>{
 const f=fixture(t),m=path.resolve(__dirname,'../../terminal/maintenance-gate.cjs');
 const p=spawn(process.execPath,['-e',"const g=require(process.argv[1]).createGate(process.argv[2]);g.enter('terminal');process.exit(0)",m,f.gateRoot],{windowsHide:true,stdio:'ignore'});assert.equal((await once(p,'exit'))[0],0);
 const id=crypto.randomUUID(),fence=f.gate.acquire(id);assert.equal(fence.drained(),false);assert.equal(f.gate.drainedFor(id),false);assert.equal(f.gate.drainedFor(crypto.randomUUID()),false);fence.release();
});