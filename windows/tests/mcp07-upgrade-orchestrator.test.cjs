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
function registered(t){
 const f=fixture(t),rollbackArtifact=path.join(f.root,'rollback.exe'),hostRuntime=path.join(f.root,'live-host');
 fs.mkdirSync(hostRuntime);fs.writeFileSync(rollbackArtifact,'old installer');
 const calls=[];let version='old';
 const standard={rollbackArtifact,rollbackSha:crypto.createHash('sha256').update(fs.readFileSync(rollbackArtifact)).digest('hex'),hostRuntime,
  verifyRegistration:async tag=>version===tag,scope:async()=>true,
  execute:async({artifact,phase})=>{assert.equal(f.gate.blocked(),true);assert.equal(treeManifest(path.join(f.backup,'installed')).digest,f.expectedInstalled);calls.push(phase);version=phase==='install'?'new':'old';fs.writeFileSync(path.join(f.install,'version.txt'),version);return {status:'EXITED',exitCode:0}},
  proveStopped:async()=>true};
 Object.assign(f.opts,{standard,candidate:f.payload});return {...f,standard,calls};
}
test('registered installer runs inside one fence and verifies registration before adoption',async t=>{
 const f=registered(t);assert.equal((await runHandoffUpgrade(f.opts)).status,'VERIFIED');assert.deepEqual(f.calls,['install']);assert.equal(treeManifest(f.install).digest,f.expectedCandidate);assert.equal(f.gate.blocked(),false);
});
test('registered installer known verification failure restores via pinned old installer once',async t=>{
 const f=registered(t);f.opts.verifyInstalled=async()=>false;
 assert.equal((await runHandoffUpgrade(f.opts)).status,'ROLLED_BACK');assert.deepEqual(f.calls,['install','rollback']);assert.equal(treeManifest(f.install).digest,f.expectedInstalled);assert.equal(f.gate.blocked(),false);assert.equal(f.state.adopt,1);
});
test('registered installer unknown process status never starts rollback or releases fence',async t=>{
 const f=registered(t);f.standard.execute=async()=>{f.calls.push('install');return {status:'UNKNOWN'}};
 assert.equal((await runHandoffUpgrade(f.opts)).status,'RECOVERY_REQUIRED');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});
test('registered installer refuses live host nested in durable backup scope and wrong rollback hash before hold',async t=>{
 const f=registered(t);f.standard.hostRuntime=f.profile;assert.equal((await runHandoffUpgrade(f.opts)).status,'BLOCKED');assert.equal(f.state.prepare,0);
 f.standard.hostRuntime=path.join(f.root,'live-host');f.standard.rollbackSha='0'.repeat(64);assert.equal((await runHandoffUpgrade(f.opts)).status,'BLOCKED');assert.equal(f.state.prepare,0);
});
test('registered installer profile drift stops even a known failed installation without rollback',async t=>{
 const f=registered(t),execute=f.standard.execute;f.standard.execute=async args=>{const r=await execute(args);fs.appendFileSync(path.join(f.profile,'tasks.json'),'drift');return r};f.opts.verifyInstalled=async()=>false;
 assert.equal((await runHandoffUpgrade(f.opts)).status,'RECOVERY_REQUIRED');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});
test('registered installer distinguishes unknown validation callback from confirmed negative validation',async t=>{
 const f=registered(t);f.opts.verifyInstalled=async()=>{throw Error('fixture validation unavailable')};
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'RECOVERY_REQUIRED');assert.equal(r.reason,'STANDARD_VALIDATION_UNKNOWN');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});
test('registered installer rejects non-boolean validation instead of treating it as known failure',async t=>{
 const f=registered(t);f.opts.verifyInstalled=async()=>undefined;
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'RECOVERY_REQUIRED');assert.equal(r.reason,'STANDARD_VALIDATION_UNKNOWN');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});
test('registered postinstall scope exception is fail-closed with bounded stage-specific evidence',async t=>{
 const f=registered(t);f.standard.scope=async()=>{if(f.calls.length)throw Error('private fixture detail');return true};
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'RECOVERY_REQUIRED');assert.equal(r.reason,'STANDARD_POSTINSTALL_SCOPE_UNKNOWN');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});
test('registered rollback refuses host identity drift during expensive scope validation',async t=>{
 const f=registered(t);let verifying=false;f.opts.verifyInstalled=async()=>{verifying=true;return false};
 f.standard.scope=async()=>{if(verifying)f.host.pid=999;return true};
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'RECOVERY_REQUIRED');assert.equal(r.reason,'STANDARD_ROLLBACK_HOST_UNKNOWN');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});

function sameProfileRegistered(t){
 const f=registered(t);f.standard.hostRuntime=f.profile;f.standard.profileMode='retained-browser-lease-v1';
 const auto=path.join(f.profile,'AutoSend');fs.mkdirSync(auto);fs.writeFileSync(path.join(auto,'tasks.json'),'durable receipts');
 const lease=path.join(auto,'browser-generation.json');
 const publish=()=>fs.writeFileSync(lease,JSON.stringify({version:1,managed:true,generation:f.host.generation,pid:f.host.pid,leaseUntil:f.host.leaseUntil}));
 publish();f.opts.adoptHost=async()=>{f.state.adopt++;f.host.leaseUntil+=1000;publish();return {...f.host}};
 return {...f,lease,publish};
}
test('registered same-profile upgrade separates only the proven mutable lease and preserves durable files',async t=>{
 const f=sameProfileRegistered(t);const r=await runHandoffUpgrade(f.opts);
 assert.equal(r.status,'VERIFIED');assert.equal(f.gate.blocked(),false);assert.equal(f.state.adopt,1);
 assert.equal(fs.existsSync(path.join(f.backup,'profile','AutoSend','browser-generation.json')),false);
 assert.equal(fs.readFileSync(path.join(f.backup,'profile','AutoSend','tasks.json'),'utf8'),'durable receipts');
 assert.equal(JSON.parse(fs.readFileSync(f.lease)).leaseUntil,f.host.leaseUntil);
});
test('registered same-profile rollback still rejects mutation of durable AutoSend data',async t=>{
 const f=sameProfileRegistered(t);const execute=f.standard.execute;
 f.standard.execute=async args=>{const r=await execute(args);fs.appendFileSync(path.join(f.profile,'AutoSend','tasks.json'),'changed');return r};
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'RECOVERY_REQUIRED');assert.deepEqual(f.calls,['install']);assert.equal(f.gate.blocked(),true);
});
test('registered same-profile refuses mismatched lease proof before hold',async t=>{
 const f=sameProfileRegistered(t);fs.writeFileSync(f.lease,JSON.stringify({version:1,managed:true,generation:f.host.generation,pid:999,leaseUntil:f.host.leaseUntil}));
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'BLOCKED');assert.equal(f.state.prepare,0);assert.deepEqual(f.calls,[]);
});
test('registered same-profile rollback retains host and does not restore stale lease bytes',async t=>{
 const f=sameProfileRegistered(t);f.opts.verifyInstalled=async()=>false;
 const r=await runHandoffUpgrade(f.opts);assert.equal(r.status,'ROLLED_BACK');assert.deepEqual(f.calls,['install','rollback']);assert.equal(f.gate.blocked(),false);
 assert.equal(JSON.parse(fs.readFileSync(f.lease)).leaseUntil,f.host.leaseUntil);assert.equal(fs.existsSync(path.join(f.backup,'profile','AutoSend','browser-generation.json')),false);
});

test('native registered bridge refuses unbound BrowserService client before any maintenance or installer action',async t=>{
 const {runNativeRegisteredUpgrade}=require('../app/upgrade-orchestrator.cjs');const f=registered(t);
 const result=await runNativeRegisteredUpgrade({...f.opts,browserClient:{inspect:async()=>f.host,attach:async()=>f.host},waitForControllerExit:async()=>true});
 assert.equal(result.status,'BLOCKED');assert.equal(result.reason,'NATIVE_ADAPTER_INVALID');assert.equal(f.gate.blocked(),false);assert.equal(f.state.prepare,0);assert.deepEqual(f.calls,[]);
});
