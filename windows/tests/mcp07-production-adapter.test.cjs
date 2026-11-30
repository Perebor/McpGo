'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {assessProductionEvidence,compareInstalledPayload,exactRegistration,retainedProcesses,createGuardedRegisteredExecutor}=require('../tools/production-upgrade.cjs');
const crypto=require('node:crypto'),p=require('node:path').win32;
const h=x=>crypto.createHash('sha256').update(x).digest('hex');
const row=(name,data)=>({name,kind:'file',size:data.length,sha:h(data)});
const manifest=files=>{files=[...files].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);return {version:1,digest:h(JSON.stringify(files)),files}};
const install='C:\\Users\\Fixture\\AppData\\Local\\Programs\\McpGo',profile='C:\\Users\\Fixture\\AppData\\Roaming\\mcpgo-windows';
const old='2.1.0-preview.44-local.1',next='2.1.0-preview.48-local.1';
const art='E:\\McpGo-builds\\next\\McpGo Setup '+next+'.exe',rollback='E:\\McpGo-builds\\old\\McpGo Setup '+old+'.exe';
const ready=()=>({platform:true,artifactIntegrity:true,registry:true,acl:true,hostBundle:true,nativeProtocol:true,mailboxReady:true,fenceReady:true,rollbackExact:true,candidateExact:true,isolatedProductionProof:true,independentRunner:true,remoteCI:true});
test('compatible Browser Host is insufficient when installed controller has no native protocol or exact rollback',()=>{
 const r=assessProductionEvidence({...ready(),nativeProtocol:false,mailboxReady:false,fenceReady:false,rollbackExact:false,candidateExact:false,isolatedProductionProof:false,remoteCI:false});
 assert.equal(r.status,'BLOCKED');assert.equal(r.canInstall,false);for(const code of ['LEGACY_CONTROLLER_NO_NATIVE_HANDOFF','MAILBOX_NOT_READY','MAINTENANCE_FENCE_NOT_READY','ROLLBACK_NOT_EXACT','CANDIDATE_TREE_UNPROVEN','PRODUCTION_NSIS_SCOPE_UNPROVEN','REMOTE_CI_UNVERIFIED'])assert.ok(r.blockers.includes(code));
 assert.equal(assessProductionEvidence(ready()).status,'READY_FOR_OWNER_REVIEW');assert.equal(assessProductionEvidence(ready()).canInstall,false);
});
test('an ASAR match does not hide modified modules, unexpected files or different uninstaller',()=>{
 const base=manifest([row('McpGo.exe','exe'),row('resources/app.asar','asar'),row('resources/mcpgo-runtime/autosend/server.mjs','old')]);const un=row('Uninstall McpGo.exe','un');
 assert.equal(compareInstalledPayload(manifest([...base.files,un]),base,un).exact,true);
 const drift=manifest([...base.files.filter(x=>!x.name.endsWith('server.mjs')),row('resources/mcpgo-runtime/autosend/server.mjs','hotfix'),un,row('old.bak','backup')]);
 const r=compareInstalledPayload(drift,base,un);assert.equal(r.exact,false);assert.deepEqual(r.changed,['resources/mcpgo-runtime/autosend/server.mjs']);assert.deepEqual(r.extra,['old.bak']);
 assert.equal(compareInstalledPayload(manifest([...base.files,row('Uninstall McpGo.exe','wrong')]),base,un).exact,false);
 assert.equal(compareInstalledPayload(manifest([...base.files,un]),base,null).exact,false);
});
test('production registration is exact per-user GUID scope, no machine or mismatched uninstaller',()=>{
 const r={location:install,version:old,name:'McpGo '+old,uninstall:'"'+p.join(install,'Uninstall McpGo.exe')+'" /currentuser',machine:false};
 assert.equal(exactRegistration(r,install,old),true);assert.equal(exactRegistration({...r,machine:true},install,old),false);assert.equal(exactRegistration({...r,uninstall:'C:\\evil.exe'},install,old),false);assert.equal(exactRegistration(r,install,next),false);
});
test('offline proof permits only the same retained host/backend with stable creation identity',()=>{
 const exe=p.join(profile,'BrowserService','versions','a'.repeat(64),'node','node.exe');
 const host={pid:10,parent:1,exe,created:'host'},backend={pid:11,parent:10,exe,created:'backend'};
 const args={install,profile,host,backend,artifactPaths:[art,rollback]};
 assert.equal(retainedProcesses([host,backend],args),true);
 assert.equal(retainedProcesses([host,backend,{pid:12,parent:1,exe:p.join(install,'McpGo.exe'),created:'x'}],args),false);
 assert.equal(retainedProcesses([host,{...backend,created:'reused'}],args),false);
 assert.equal(retainedProcesses([host,backend,{pid:13,parent:10,exe,created:'third'}],args),false);
 assert.equal(retainedProcesses([host,backend,{pid:14,parent:1,exe:art,created:'installer'}],args),false);
});
test('registered execution binds exact phase/hash, rechecks gate/scope and never replays uncertain launch',async()=>{
 let calls=0,ok=false;const cfg={artifact:art,artifactSha:h('candidate'),rollbackArtifact:rollback,rollbackSha:h('rollback'),verify:async()=>ok,launch:async()=>{calls++;return {status:'UNKNOWN'}}};
 const exec=createGuardedRegisteredExecutor(cfg);assert.equal((await exec({phase:'install',artifact:art,artifactSha:h('candidate')})).status,'BLOCKED');assert.equal(calls,0);
 ok=true;assert.equal((await exec({phase:'install',artifact:rollback,artifactSha:h('rollback')})).status,'BLOCKED');assert.equal(calls,0);
 assert.equal((await exec({phase:'install',artifact:art,artifactSha:h('candidate')})).status,'UNKNOWN');assert.equal(calls,1);
 assert.equal((await exec({phase:'install',artifact:art,artifactSha:h('candidate')})).status,'BLOCKED');assert.equal((await exec({phase:'rollback',artifact:rollback,artifactSha:h('rollback')})).status,'BLOCKED');assert.equal(calls,1);
});
test('one pinned rollback is permitted only after known install exit and fresh independent verification',async()=>{
 const phases=[];const exec=createGuardedRegisteredExecutor({artifact:art,artifactSha:h('candidate'),rollbackArtifact:rollback,rollbackSha:h('rollback'),verify:async()=>true,launch:async(_file,phase)=>{phases.push(phase);return {status:'EXITED',exitCode:0}}});
 const call=(phase,artifact,artifactSha)=>exec({phase,artifact,artifactSha});
 assert.equal((await call('rollback',rollback,h('rollback'))).status,'BLOCKED');assert.equal((await call('install',art,h('candidate'))).status,'EXITED');assert.equal((await call('rollback',rollback,h('rollback'))).status,'EXITED');assert.equal((await call('rollback',rollback,h('rollback'))).status,'BLOCKED');assert.deepEqual(phases,['install','rollback']);
});
test('offline proof rejects any other process inside the retained profile and invalid host identity',()=>{
 const exe=p.join(profile,'BrowserService','versions','a'.repeat(64),'node','node.exe');
 const host={pid:10,parent:1,exe,created:'host'},backend={pid:11,parent:10,exe,created:'backend'};
 const args={install,profile,host,backend,artifactPaths:[art,rollback]};
 assert.equal(retainedProcesses([host,backend,{pid:14,parent:1,exe:p.join(profile,'other','node.exe'),created:'x'}],args),false);
 assert.equal(retainedProcesses([{...host,pid:0},{...backend,parent:0}],{...args,host:{...host,pid:0},backend:{...backend,parent:0}}),false);
});
test('concurrent registered calls and thrown launch cannot cause a second installer action',async()=>{
 let finish,started=0;const exec=createGuardedRegisteredExecutor({artifact:art,artifactSha:h('candidate'),rollbackArtifact:rollback,rollbackSha:h('rollback'),verify:async()=>true,launch:async()=>{started++;await new Promise(r=>{finish=r});throw Error('unknown external result')}});
 const req={phase:'install',artifact:art,artifactSha:h('candidate')};const pending=exec(req);await Promise.resolve();
 assert.equal((await exec(req)).status,'BLOCKED');assert.equal(started,1);finish();assert.equal((await pending).status,'UNKNOWN');
 assert.equal((await exec(req)).status,'BLOCKED');assert.equal((await exec({phase:'rollback',artifact:rollback,artifactSha:h('rollback')})).status,'BLOCKED');assert.equal(started,1);
});

test('installer subprocess receives only OS environment and transaction-specific temporary path',()=>{
 const {installerEnvironment}=require('../tools/production-upgrade.cjs');const e=installerEnvironment({SystemRoot:'C:\\Windows',PATH:'C:\\Windows',APPDATA:'C:\\Users\\Fixture\\AppData\\Roaming',SECRET_TOKEN:'synthetic-secret',PLAYWRIGHT_MCP_EXTENSION_TOKEN:'synthetic-extension',TEMP:'C:\\OldTmp'},'E:\\McpGo-builds\\transaction\\tmp');
 assert.equal(e.SystemRoot,'C:\\Windows');assert.equal(e.APPDATA,'C:\\Users\\Fixture\\AppData\\Roaming');assert.equal(e.TEMP,'E:\\McpGo-builds\\transaction\\tmp');assert.equal(e.TMP,e.TEMP);assert.equal(Object.hasOwn(e,'SECRET_TOKEN'),false);assert.equal(Object.hasOwn(e,'PLAYWRIGHT_MCP_EXTENSION_TOKEN'),false);
});
