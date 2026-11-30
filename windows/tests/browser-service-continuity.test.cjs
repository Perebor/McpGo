'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const hostModule=path.resolve(__dirname,'../app/browser-service.cjs');
async function port(){
 const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');
 const p=s.address().port;await new Promise(r=>s.close(r));return p;
}
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-browser-host-'));
 const install=path.join(root,'install'),profile=path.join(root,'profile');
 const nodeDir=path.join(install,'node'),cli=path.join(install,'playwright','node_modules','@playwright','mcp','cli.js');
 fs.mkdirSync(nodeDir,{recursive:true});fs.mkdirSync(path.dirname(cli),{recursive:true});fs.mkdirSync(profile);
 // Real executable copied into the independent runtime; no real browser.
 fs.copyFileSync(process.execPath,path.join(nodeDir,process.platform==='win32'?'node.exe':'node'));
 if(process.platform!=='win32')fs.chmodSync(path.join(nodeDir,'node'),0o700);
 const backend="const http=require('node:http');const a=process.argv;const p=Number(a[a.indexOf('--port')+1]);http.createServer((q,r)=>r.end(JSON.stringify({pid:process.pid,requestGc:process.env.MCPGO_REQUEST_DISPATCHER_GC===String(1)}))).listen(p,'127.0.0.1');";
 fs.writeFileSync(cli,backend);
 const f={root,install,profile,cli,backend};
 t.after(async()=>{if(f.cleanup)await f.cleanup();fs.rmSync(root,{recursive:true,force:true});});
 return f;
}
test('content-addressed browser runtime survives replacement of installation, detects corruption',t=>{
 const {stageBrowserBundle}=require(hostModule);
 const f=fixture(t);
 const first=stageBrowserBundle({resourceRoot:f.install,userData:f.profile});
 assert.ok(first.directory.startsWith(f.profile+path.sep));
 assert.ok(!first.directory.startsWith(f.install+path.sep));
 assert.ok(fs.existsSync(first.executable));assert.ok(fs.existsSync(first.cli));
 assert.equal(stageBrowserBundle({resourceRoot:f.install,userData:f.profile}).id,first.id);
 fs.rmSync(f.install,{recursive:true,force:true});
 assert.equal(fs.readFileSync(first.cli,'utf8'),f.backend);
 // Recreate a new installation with the same exact browser content.
 fs.mkdirSync(path.dirname(f.cli),{recursive:true});fs.writeFileSync(f.cli,f.backend);
 fs.mkdirSync(path.join(f.install,'node'),{recursive:true});
 fs.copyFileSync(process.execPath,path.join(f.install,'node',process.platform==='win32'?'node.exe':'node'));
 assert.equal(stageBrowserBundle({resourceRoot:f.install,userData:f.profile}).id,first.id);
 fs.appendFileSync(first.cli,'// drift');
 assert.throws(()=>stageBrowserBundle({resourceRoot:f.install,userData:f.profile}),/BUNDLE_INTEGRITY/);
});
test('independent host reattaches across controller exit and install replacement, never adopts mismatched configuration',{timeout:45000},async t=>{
 const {stageBrowserBundle,BrowserServiceClient}=require(hostModule);
 const f=fixture(t),p=await port();
 const secret='fixture-only-not-a-real-extension-credential';
 const config={resourceRoot:f.install,userData:f.profile,token:secret,
  args:['--host','127.0.0.1','--port',String(p),'--extension','--background','--shared-browser-context'],
  environment:{PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend',PLAYWRIGHT_MCP_SESSION_COLOR:'blue'},leaseMs:15000,holdMs:120000};
 let client=new BrowserServiceClient(config);
 f.cleanup=async()=>{try{const s=await client.inspect();if(s.state==='READY')await client.stop(s.generation);for(let i=0;i<80;i++){try{await fetch('http://127.0.0.1:'+p);await delay(50)}catch{break}}}catch{}};
 // First controller is a separate process, which exits after an authenticated handoff.
 const script="const {BrowserServiceClient}=require("+JSON.stringify(hostModule)+");(async()=>{const c=new BrowserServiceClient(JSON.parse(process.env.FIXTURE_CONFIG));const s=await c.ensure();await c.hold(s.generation);console.log(JSON.stringify(s));})().catch(e=>{console.error(e.message);process.exitCode=1;});";
 const controller=spawn(process.execPath,['-e',script],{env:{...process.env,FIXTURE_CONFIG:JSON.stringify(config)},stdio:['ignore','pipe','pipe'],windowsHide:true});
 let output='',errors='';controller.stdout.on('data',b=>output+=b);controller.stderr.on('data',b=>errors+=b);
 const [exit]=await once(controller,'close');assert.equal(exit,0,errors);
 const before=JSON.parse(output.trim());assert.equal(before.state,'READY');
 const readBackend=async()=>await (await fetch('http://127.0.0.1:'+p)).json();
 assert.equal((await readBackend()).requestGc,true);
 assert.equal((await readBackend()).pid,before.pid);
 const bundle=stageBrowserBundle({resourceRoot:f.install,userData:f.profile});
 fs.rmSync(f.install,{recursive:true,force:true});
 assert.equal((await readBackend()).pid,before.pid,'backend survives installer directory removal');
 fs.mkdirSync(path.dirname(f.cli),{recursive:true});fs.writeFileSync(f.cli,f.backend);
 fs.mkdirSync(path.join(f.install,'node'),{recursive:true});
 fs.copyFileSync(process.execPath,path.join(f.install,'node',process.platform==='win32'?'node.exe':'node'));
 client=new BrowserServiceClient(config);
 const after=await client.ensure();
 assert.equal(after.pid,before.pid);assert.equal(after.generation,before.generation);assert.equal(after.hostPid,before.hostPid);
 assert.equal(stageBrowserBundle({resourceRoot:f.install,userData:f.profile}).id,bundle.id);
 const wrong=new BrowserServiceClient({...config,token:'wrong-fixture-credential-123456'});
 await assert.rejects(wrong.ensure(),/HOST_AUTH/);
 const changed=new BrowserServiceClient({...config,environment:{...config.environment,PLAYWRIGHT_MCP_SESSION_COLOR:'red'}});
 await assert.rejects(changed.ensure(),/HOST_INCOMPATIBLE/);
 assert.equal((await readBackend()).pid,before.pid);
 await assert.rejects(client.stop('00000000-0000-4000-8000-000000000000'),/HOST_STALE/);
 assert.equal((await client.inspect()).pid,before.pid);
 const {readBrowserGeneration}=await import('../../autosend/browser-generation.mjs');
 const generationFile=path.join(f.profile,'AutoSend','browser-generation.json');
 assert.equal(readBrowserGeneration(generationFile,{requireManaged:true}),after.generation);
 // Inject a lost renewal response on the controller, while the actual host
 // and its owned HTTP child remain alive. The same authenticated pipe must
 // renew the same generation after the normal retry delay.
 const {Runtime}=require('../app/runtime.cjs');
 const controllerRuntime=new Runtime({resourceRoot:f.install,userData:f.profile,nodeExecutable:process.execPath,credentials:async()=>null});
 let attempts=0;
 const record={state:'running',child:{pid:after.pid,exitCode:null},hostGeneration:after.generation,hostPid:after.hostPid,hostBackendPid:after.pid,hostLeaseUntil:after.leaseUntil,renewAt:0,renewFailures:0,browserService:{attach:async g=>{attempts++;const result=await client.attach(g);if(attempts===1)throw Error('HOST_UNKNOWN');return result;}}};
 controllerRuntime.running=true;controllerRuntime.entries.set('autosendBrowser',record);
 await controllerRuntime.renewManagedBrowser();
 assert.equal(record.state,'error: HOST_LEASE_RETRY');assert.equal(record.child,null);
 assert.equal((await readBackend()).pid,before.pid);
 await controllerRuntime.renewManagedBrowser();assert.equal(attempts,1);
 await delay(Math.max(0,record.renewAt-Date.now())+50);
 await controllerRuntime.renewManagedBrowser();
 assert.equal(attempts,2);assert.equal(record.state,'running');assert.equal(record.child.pid,before.pid);
 const recovered=await client.inspect();assert.equal(recovered.generation,before.generation);assert.equal(recovered.hostPid,before.hostPid);assert.equal((await readBackend()).pid,before.pid);
 assert.equal(readBrowserGeneration(generationFile,{requireManaged:true}),after.generation);
 // Exercise the new coordinator with the real authenticated independent host.
 // Controller stop leaves the backend intact; no raw host PID kill is used.
 const {createUpdateHandoff}=require('../app/update-handoff.cjs');
 const {assessUpgradeSafety}=require('../app/upgrade-safety.cjs');
 const crypto=require('node:crypto'),stateFile=path.join(f.profile,'AutoSend','tasks.json');
 const task={id:'fixture-task',enabled:false,status:'paused',delivery_count:0};
 fs.writeFileSync(stateFile,JSON.stringify({version:1,tasks:[task],attempts:[]}));
 const preflight=()=>assessUpgradeSafety({stateFile,live:{ok:true,tasks:[task]},healthEvidence:{checkedAt:Date.now(),th:{active:0,interactive_sessions:0},bh:{browserQueue:{active:false,waiting:0}}}});
 record.browserService=client;
 let stopping;
 const coord=createUpdateHandoff({profile:f.profile,preflight,fingerprint:()=>crypto.createHash('sha256').update(fs.readFileSync(stateFile)).digest('hex'),hold:()=>controllerRuntime.prepareBrowserUpdate(),confirmHeld:()=>controllerRuntime.confirmBrowserUpdate(),requestQuit:()=>{stopping=controllerRuntime.stop(new Set(),{preserveForUpdate:true})}});
 const req={version:1,kind:'mcpgo-update-handoff',requestId:crypto.randomUUID(),phase:'prepare'};
 const h=await coord.handle(req);assert.equal(h.status,'HELD');
 assert.equal((await coord.handle({...req,phase:'exit'})).status,'EXIT_REQUESTED');assert.equal(await stopping,true);
 assert.equal((await readBackend()).pid,before.pid);
 const retained=await client.inspect();assert.equal(retained.hostPid,before.hostPid);assert.equal(retained.generation,before.generation);
 const attached=await client.ensure();assert.equal(attached.pid,before.pid);assert.equal(attached.generation,before.generation);
 assert.equal(await client.stopAndWait(after.generation),true);
 assert.equal(readBrowserGeneration(generationFile,{requireManaged:true}),null);
 await assert.rejects(readBackend());
});
test('foreign listener on browser port is not adopted or killed',{timeout:30000},async t=>{
 const {BrowserServiceClient}=require(hostModule);const f=fixture(t);
 const server=net.createServer(s=>s.end());server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(r=>server.close(r)));
 const client=new BrowserServiceClient({resourceRoot:f.install,userData:f.profile,token:'fixture-secret-abcdefghijklmnop',args:['--host','127.0.0.1','--port',String(server.address().port),'--extension','--background','--shared-browser-context'],environment:{PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend'}});
 await assert.rejects(client.ensure(),/HOST_PORT_OCCUPIED/);
 assert.equal(server.listening,true);
});


test('Windows independent backend starts from a bundle whose CLI directory exceeds MAX_PATH',{skip:process.platform!=='win32',timeout:45000},async t=>{
 const {stageBrowserBundle,BrowserServiceClient}=require(hostModule);
 const f=fixture(t),p=await port();
 const target=path.join(f.root,'p'.repeat(Math.max(8,134-f.root.length-1)));
 fs.renameSync(f.profile,target);f.profile=target;
 const bundle=stageBrowserBundle({resourceRoot:f.install,userData:f.profile});
 assert.ok(path.dirname(bundle.cli).length>=260,'exercise Win32 cwd limit');
 assert.ok(bundle.directory.length<260,'short bundle cwd is available');
 const client=new BrowserServiceClient({resourceRoot:f.install,userData:f.profile,token:'fixture-long-cwd-not-live-credential',args:['--host','127.0.0.1','--port',String(p),'--extension','--background','--shared-browser-context'],environment:{PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend'}});
 f.cleanup=async()=>{try{const s=await client.inspect();if(s.state==='READY')await client.stopAndWait(s.generation)}catch(e){if(e.message!=='HOST_ABSENT')throw e}};
 const ready=await client.ensure();
 assert.equal(ready.state,'READY');
 assert.equal((await (await fetch('http://127.0.0.1:'+p)).json()).pid,ready.pid);
 assert.equal(await client.stopAndWait(ready.generation),true);
});
