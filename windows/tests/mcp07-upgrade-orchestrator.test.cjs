'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {createGate}=require('../../terminal/maintenance-gate.cjs');
const {treeManifest}=require('../app/upgrade-runner.cjs');
const {runHandoffUpgrade}=require('../app/upgrade-orchestrator.cjs');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-orchestrator-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const gateRoot=path.join(root,'gate'),profile=path.join(root,'profile'),install=path.join(root,'installed'),payload=path.join(root,'payload'),candidate=path.join(root,'staged'),backup=path.join(root,'backup'),journalRoot=path.join(root,'journal');
 for(const d of [gateRoot,profile,install,payload,journalRoot])fs.mkdirSync(d);
 fs.writeFileSync(path.join(profile,'tasks.json'),'fixture receipts');
 fs.writeFileSync(path.join(install,'version.txt'),'old');fs.writeFileSync(path.join(payload,'version.txt'),'new');
 const artifact=path.join(root,'fixture.exe');fs.writeFileSync(artifact,'synthetic installer bytes');
 const sha=crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
 const gate=createGate(gateRoot),requestId=crypto.randomUUID(),controller=crypto.randomUUID(),generation=crypto.randomUUID();
 const host={state:'READY',generation,hostPid:12,pid:13,leaseUntil:Date.now()+120000};
 const state={offline:false,prepare:0,exit:0,installer:0,adopt:0};
 const held=()=>({version:1,requestId,controller,status:'HELD',leaseUntil:host.leaseUntil,canInstall:false});
 const expectedInstalled=treeManifest(install).digest,expectedCandidate=treeManifest(payload).digest,profileDigest=treeManifest(profile).digest;
 const opts={gate,profile,install,candidate,backup,journalRoot,requestId,artifact,artifactSha:sha,expectedInstalled,expectedCandidate,
  preflight:async()=>gate.drainedFor(requestId),
  inspectHost:async()=>({...host}),
  prepare:async()=>{state.prepare++;return held()},
  exit:async()=>{state.exit++;state.offline=true;return {...held(),status:'EXIT_REQUESTED'}},
  proveOffline:async()=>state.offline,
  stage:async()=>{state.installer++;fs.cpSync(payload,candidate,{recursive:true});return {status:'EXITED',exitCode:0}},
  proveInstallerStopped:async()=>true,compatible:async()=>true,
  verifyInstalled:async()=>true,
  adoptHost:async()=>{state.adopt++;return {...host}}};
 return {root,gate,profile,install,payload,candidate,backup,journalRoot,requestId,host,state,opts,expectedInstalled,expectedCandidate,profileDigest};
}
test('one fenced handoff transaction commits payload and releases only after identity and installation proof',async t=>{
 const f=fixture(t);
 const result=await runHandoffUpgrade(f.opts);
 assert.equal(result.status,'VERIFIED');
 assert.equal(treeManifest(f.install).digest,f.expectedCandidate);
 assert.equal(treeManifest(f.profile).digest,f.profileDigest);
 assert.equal(f.gate.blocked(),false);
 assert.deepEqual(f.state,{offline:true,prepare:1,exit:1,installer:1,adopt:1});
 assert.equal((await runHandoffUpgrade(f.opts)).status,'BLOCKED');
 assert.equal(f.state.installer,1);
});
test('busy claim or tampered installer refuses before any host operation',async t=>{
 const f=fixture(t),release=f.gate.enter('terminal');
 assert.equal((await runHandoffUpgrade(f.opts)).status,'BLOCKED');release();
 fs.appendFileSync(f.opts.artifact,'modified');
 assert.equal((await runHandoffUpgrade(f.opts)).status,'BLOCKED');
 assert.equal(f.state.prepare,0);assert.equal(f.state.installer,0);assert.equal(f.gate.blocked(),false);
});
test('unknown exit receipt is not retried, no installer starts, fence persists',async t=>{
 const f=fixture(t);f.opts.exit=async()=>{f.state.exit++;throw Error('lost receipt')};
 assert.equal((await runHandoffUpgrade(f.opts)).status,'RECOVERY_REQUIRED');
 assert.equal(f.gate.blocked(),true);assert.equal(f.state.installer,0);
 assert.equal((await runHandoffUpgrade(f.opts)).status,'BLOCKED');assert.equal(f.state.exit,1);
});
test('installer uncertain remains fenced without replacing installation',async t=>{
 const f=fixture(t);f.opts.stage=async()=>{f.state.installer++;return {status:'UNKNOWN'}};
 assert.equal((await runHandoffUpgrade(f.opts)).status,'RECOVERY_REQUIRED');assert.equal(f.gate.blocked(),true);
 assert.equal(treeManifest(f.install).digest,f.expectedInstalled);
});
test('failed postinstall check rolls back and verifies same host before release',async t=>{
 const f=fixture(t);f.opts.verifyInstalled=async()=>false;
 const result=await runHandoffUpgrade(f.opts);
 assert.equal(result.status,'ROLLED_BACK');assert.equal(treeManifest(f.install).digest,f.expectedInstalled);
 assert.equal(treeManifest(f.profile).digest,f.profileDigest);assert.equal(f.state.adopt,1);assert.equal(f.gate.blocked(),false);
});
test('changed host identity prevents releasing maintenance even if payload rolled back',async t=>{
 const f=fixture(t);f.opts.adoptHost=async()=>({...f.host,pid:999});
 const result=await runHandoffUpgrade(f.opts);
 assert.equal(result.status,'RECOVERY_REQUIRED');assert.equal(f.gate.blocked(),true);
 assert.equal(treeManifest(f.install).digest,f.expectedInstalled);
});

test('installer cannot begin until complete verified backup exists; profile drift during staging is not blessed',async t=>{
 const f=fixture(t),stage=f.opts.stage;
 let sawBackup=false;
 f.opts.stage=async args=>{
  sawBackup=treeManifest(path.join(f.backup,'installed')).digest===f.expectedInstalled&&treeManifest(path.join(f.backup,'profile')).digest===f.profileDigest;
  fs.appendFileSync(path.join(f.profile,'tasks.json'),'unexpected drift');return stage(args);
 };
 assert.equal((await runHandoffUpgrade(f.opts)).status,'RECOVERY_REQUIRED');
 assert.equal(sawBackup,true);assert.equal(f.gate.blocked(),true);
 assert.equal(treeManifest(f.install).digest,f.expectedInstalled);
 assert.equal(treeManifest(path.join(f.backup,'profile')).digest,f.profileDigest);
 assert.ok(fs.readFileSync(path.join(f.profile,'tasks.json'),'utf8').endsWith('unexpected drift'));
});
test('profile drift during rollback adoption cannot reopen admission',async t=>{
 const f=fixture(t);f.opts.verifyInstalled=async()=>false;
 f.opts.adoptHost=async()=>{fs.appendFileSync(path.join(f.profile,'tasks.json'),'changed after rollback');return {...f.host}};
 assert.equal((await runHandoffUpgrade(f.opts)).status,'RECOVERY_REQUIRED');
 assert.equal(f.gate.blocked(),true);assert.equal(treeManifest(f.install).digest,f.expectedInstalled);
});