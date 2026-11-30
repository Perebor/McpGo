'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {mcpReady,tunnelReady,extensionProfile,Runtime,assertTunnelId,clientArgs,terminalEndpoint,runtimePaths,CORE_SERVICES}=require('../app/runtime.cjs');
test('tunnel keys never appear in command arguments',()=>{
 const args=clientArgs({tunnelId:'tunnel_secure_4',url:'http://127.0.0.1:8940/mcp',
   config:'C:\\tunnel.yaml',healthFile:'C:\\health.url'});
 assert.equal(args.includes('super-secret'),false);
 assert.deepEqual(args.slice(0,2),['run','--config']);
 assert.equal(args[args.indexOf('--control-plane.api-key')+1],'env:CONTROL_PLANE_API_KEY');
 for(const unsafe of ['http://evil/mcp','http://0.0.0.0:8940/mcp','http://127.0.0.1:8940/secret'])
   assert.throws(()=>clientArgs({tunnelId:'tunnel_valid',url:unsafe}),/INVALID_LOCAL_MCP_URL/);
 assert.throws(()=>assertTunnelId('tunnel_../bad'),/INVALID_TUNNEL_ID/);
});
test('private terminal endpoint is validated and never hardcoded',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-win-test-'));
 try{
  const config=path.join(root,'config.json');
  assert.throws(()=>terminalEndpoint(config),/ENOENT/);
  fs.writeFileSync(config,JSON.stringify({mcpPath:'exec/'+'a'.repeat(64)}));
  assert.equal(terminalEndpoint(config),'http://127.0.0.1:12848/exec/'+'a'.repeat(64));
  fs.writeFileSync(config,JSON.stringify({mcpPath:'../../secrets'}));
  assert.throws(()=>terminalEndpoint(config),/INVALID_LOCAL_MCP_CONFIG/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
test('Windows plans reuse existing MCP source rather than a second fork',async()=>{
 const root='C:\\McpGo';
 const p=runtimePaths(root,'C:\\User\\McpGo');
 assert.match(p.terminal,/stateless_server.js$/);
 assert.match(p.browser,/cli.js$/);
 const runtime=new Runtime({resourceRoot:root,userData:'C:\\User\\McpGo',
   nodeExecutable:'McpGo.exe',credentials:()=>null,browser:'msedge'});
 assert.deepEqual((await runtime.plan('terminal')).args.slice(0,1),[p.terminal]);
 assert.equal((await runtime.plan('terminal')).env.ELECTRON_RUN_AS_NODE,'1');
 assert.ok((await runtime.plan('terminal')).env.MCPGO_NODE_PTY_MODULE);
 assert.equal('stateful' in runtime.state(),false);
 assert.equal(await runtime.plan('terminalTunnel'),null);
});


test('dedicated AutoSend browser is a core Windows service, isolated from Browser MCP',async t=>{
 assert.ok(CORE_SERVICES.includes('autosendBrowser'));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-windows-browser-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const cli=path.join(root,'playwright','node_modules','@playwright','mcp','cli.js');
 fs.mkdirSync(path.dirname(cli),{recursive:true});
 fs.writeFileSync(cli,'');
 const calls=[];
 const secret='abcdefghijklmnopqrstuvwxyz012345';
 const runtime=new Runtime({resourceRoot:root,userData:path.join(root,'data'),
  nodeExecutable:'node.exe',credentials:async name=>{
   calls.push(name);
   return name==='playwrightExtension'?{token:secret}:null;
  },browser:'msedge'});
 const agent=await runtime.plan('browser');
 const autosend=await runtime.plan('autosendBrowser');
 assert.ok(agent.args.includes('--extension'));
 assert.ok(autosend.args.includes('--extension'));
 assert.ok(agent.args.includes('--shared-browser-context'));
 assert.ok(autosend.args.includes('--shared-browser-context'));
 assert.equal(agent.args[agent.args.indexOf('--port')+1],'8931');
 assert.equal(autosend.args[autosend.args.indexOf('--port')+1],'8932');
 assert.equal(autosend.env.PLAYWRIGHT_MCP_SESSION_NAME,'MCPGO AutoSend');
 assert.equal(autosend.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN,secret);
 assert.equal(agent.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN,secret);
 assert.ok(!autosend.args.includes(secret),'never leak browser token in command arguments');
 assert.ok(!agent.args.includes(secret),'never leak browser token in command arguments');
 assert.ok(calls.every(name=>name==='playwrightExtension'));
});
test('Windows fails closed when official Extension token has not been configured',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-windows-browser-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const cli=path.join(root,'playwright','node_modules','@playwright','mcp','cli.js');
 fs.mkdirSync(path.dirname(cli),{recursive:true});
 fs.writeFileSync(cli,'');
 const runtime=new Runtime({resourceRoot:root,userData:path.join(root,'data'),
  nodeExecutable:'node.exe',credentials:async()=>null,browser:'chrome'});
 assert.equal(await runtime.plan('browser'),null);
 assert.equal(await runtime.plan('autosendBrowser'),null);
});

test('Windows invalid extension credentials block both browser roles without retry',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-invalid-extension-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const runtime=new Runtime({resourceRoot:root,userData:path.join(root,'data'),
  nodeExecutable:process.execPath,credentials:async()=>({token:'invalid token'})});
 fs.mkdirSync(path.dirname(runtime.paths.browser),{recursive:true});
 fs.writeFileSync(runtime.paths.browser,'');
 runtime.running=true;
 for(const role of ['browser','autosendBrowser']){
  await assert.rejects(runtime.plan(role),/INVALID_ENCRYPTED_EXTENSION_TOKEN/);
  await runtime.launch(role);
  assert.equal(runtime.state()[role],'error: INVALID_ENCRYPTED_EXTENSION_TOKEN');
  assert.equal(runtime.entries.get(role).timer,null);
  assert.equal(runtime.entries.get(role).child,null);
 }
 await assert.rejects(runtime.verifyExtension('invalid token'),/INVALID_EXTENSION_TOKEN/);
 runtime.stop();
});

test('Windows selects the unique profile with the official extension in Chrome and Edge',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-extension-profile-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const add=(browser,profile)=>fs.mkdirSync(path.join(root,...(browser==='msedge'?['Microsoft','Edge','User Data']:['Google','Chrome','User Data']),profile,'Extensions','mmlmfjhmonkocbjadbfplnigmagldckm','1.0.0_0'),{recursive:true});
 add('chrome','Profile 3');
 add('msedge','Profile 4');
 assert.equal(extensionProfile('chrome',root),'Profile 3');
 assert.equal(extensionProfile('msedge',root),'Profile 4');
 add('chrome','Default');
 assert.equal(extensionProfile('chrome',root),null);
});

test('MCP readiness rejects a mere HTTP listener and missing required tools',async()=>{
 const url='http://127.0.0.1:8940/mcp';
 assert.equal(await mcpReady(url,['browser_tabs'],async()=>({ok:true,text:async()=>'<html>ok</html>'})),false);
 const mock=async(_url,opts)=>{
  const request=JSON.parse(opts.body);
  assert.equal(opts.headers['mcp-method'],request.method);
  return {ok:true,text:async()=>JSON.stringify({result:{resultType:'complete',
   supportedVersions:['2026-07-28'],tools:[{name:'browser_tabs'}]}})};
 };
 assert.equal(await mcpReady(url,['browser_tabs'],mock),true);
 assert.equal(await mcpReady(url,['browser_snapshot'],mock),false);
});
test('Tunnel readiness validates loopback URL and both health endpoints',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-health-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'health.url');
 fs.writeFileSync(file,'http://example.com:9000',{mode:0o600});
 assert.equal(await tunnelReady(file,()=>{throw Error('must not fetch')}),false);
 fs.writeFileSync(file,'http://127.0.0.1:9000');
 assert.equal(await tunnelReady(file,async url=>({status:url.endsWith('/readyz')?503:200})),false);
 assert.equal(await tunnelReady(file,async()=>({status:200})),true);
});

test('Windows readiness drops on Chrome disconnect without a PID change',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-health-state-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null});
 const names=['terminal','terminalTunnel','browser','proxy','browserTunnel'];
 names.forEach((name,i)=>agent.entries.set(name,{child:{pid:i+1,exitCode:null}}));
 const now=Date.now();
 agent.healthEvidence={key:'1:2:3:4:5',checkedAt:now,t:true,b:true,tt:'ready',bt:'ready',
  bh:{browser:'connected',transport:'ready',lastConnectedAt:new Date(now).toISOString()}};
 assert.equal(agent.connectionState().browser.state,'ready');
 agent.healthEvidence.bh.browser='degraded';
 assert.equal(agent.connectionState().browser.state,'degraded');
 assert.equal(agent.readinessState().chrome,false);
 assert.equal(agent.connectionState().terminal.state,'ready');
 agent.healthEvidence.bh.browser='connected';
 agent.entries.get('browser').child.pid=99;
 assert.equal(agent.connectionState().browser.state,'unknown');
 assert.equal(agent.readinessState().chrome,null);
});

// No real Chrome or user tasks: exercise the lifecycle with owned fake children.
test('settings-only restart retains the unchanged AutoSend service pair and browser generation',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-preserve-session-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null});
 const plan={file:'node.exe',args:['cli.js','--extension'],cwd:root,env:{PLAYWRIGHT_MCP_EXTENSION_TOKEN:'fixture-token',PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend'}};
 const browser={state:'running',child:{pid:0,exitCode:null,killed:false},timer:null,planIdentity:require('../app/runtime.cjs').servicePlanIdentity?.(plan)};
 const scheduler={state:'running',child:{pid:0,exitCode:null,killed:false},timer:null};
 agent.entries.set('autosendBrowser',browser);agent.entries.set('autosend',scheduler);
 agent.entries.set('terminal',{state:'running',child:{pid:0,exitCode:null}});
 agent.running=true;
 agent.plan=async name=>{assert.equal(name,'autosendBrowser');return plan};
 agent.start=async()=>{agent.running=true};
 const generation=require('../app/runtime.cjs').writeBrowserGeneration(root,12345);
 await agent.restart({preserveAutoSend:true});
 assert.equal(agent.entries.get('autosendBrowser'),browser);
 assert.equal(agent.entries.get('autosend'),scheduler);
 assert.equal(agent.entries.has('terminal'),false);
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'AutoSend','browser-generation.json'))).generation,generation);
});
test('changed browser plan, unavailable scheduler, or ordinary full stop never retain the service pair',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-restart-boundary-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const {servicePlanIdentity}=require('../app/runtime.cjs');
 const old={file:'node.exe',args:['cli.js','--browser','chrome'],cwd:root,env:{PLAYWRIGHT_MCP_EXTENSION_TOKEN:'fixture-old'}};
 for(const kind of ['changed','unavailable','full']){
  const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null});
  agent.running=true;agent.start=async()=>{};
  agent.plan=async()=>kind==='changed'?{...old,env:{PLAYWRIGHT_MCP_EXTENSION_TOKEN:'fixture-new'}}:old;
  agent.entries.set('autosendBrowser',{state:'running',child:{pid:0,exitCode:null},planIdentity:servicePlanIdentity?.(old)});
  agent.entries.set('autosend',{state:'running',child:kind==='unavailable'?null:{pid:0,exitCode:null}});
  await agent.restart({preserveAutoSend:kind!=='full'});
  assert.equal(agent.entries.has('autosendBrowser'),false,kind);
  assert.equal(agent.entries.has('autosend'),false,kind);
 }
});
// A managed host owns its own process. Runtime must never use raw PID kill
// or rewrite the browser generation when adopting that authenticated host.
test('MCP-03 Runtime uses authenticated independent browser host and holds it for a confirmed update',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-managed-runtime-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const generation='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const calls=[];
 const proof={state:'READY',pid:98765,hostPid:98764,generation,leaseUntil:Date.now()+120000};
 const client={ensure:async()=>{calls.push('ensure');return proof},attach:async g=>{assert.equal(g,generation);calls.push('attach');return proof},hold:async g=>{assert.equal(g,generation);calls.push('hold');return {...proof,leaseUntil:Date.now()+900000}},stopAndWait:async g=>{assert.equal(g,generation);calls.push('stop');return true}};
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null,portProbe:async()=>true,browserServiceFactory:config=>{assert.equal(config.args[0],'--host');return client}});
 agent.running=true;
 agent.plan=async()=>({file:process.execPath,args:['cli.js','--host','127.0.0.1','--port','8932','--extension','--background','--shared-browser-context'],cwd:root,env:{PLAYWRIGHT_MCP_EXTENSION_TOKEN:'fixture-token-123456',PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend',PLAYWRIGHT_MCP_SESSION_COLOR:'blue'}});
 await agent.launch('autosendBrowser');assert.equal(agent.state().autosendBrowser,'running');
 assert.equal(agent.entries.get('autosendBrowser').child.pid,proof.pid);
 assert.equal(fs.existsSync(path.join(root,'AutoSend','browser-generation.json')),false);
 const held=await agent.prepareBrowserUpdate();assert.equal(held.status,'HELD');assert.ok(held.leaseUntil>Date.now());
 assert.equal(await agent.stop(new Set(),{preserveForUpdate:true}),true);
 assert.deepEqual(calls,['ensure','hold']);
 // New GUI/controller may attach the same host; ordinary exit must stop it.
 agent.running=true;await agent.launch('autosendBrowser');
 assert.equal(await agent.stop(),true);assert.deepEqual(calls,['ensure','hold','ensure','stop']);
});
test('MCP-03 managed host failure does not spawn fallback browser or start scheduler on unproved backend',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-managed-fail-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null,portProbe:async()=>true,browserServiceFactory:()=>({ensure:async()=>{throw Error('HOST_INCOMPATIBLE')}})});
 agent.running=true;agent.plan=async()=>({file:process.execPath,args:['cli.js','--host','127.0.0.1','--port','8932'],cwd:root,env:{PLAYWRIGHT_MCP_EXTENSION_TOKEN:'fixture-token-123456',PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend'}});
 await agent.launch('autosendBrowser');assert.match(agent.state().autosendBrowser,/HOST_INCOMPATIBLE/);assert.equal(agent.entries.get('autosendBrowser').child,null);
 assert.equal(agent.entries.get('autosendBrowser').timer,null);assert.equal(await agent.stop(),true);
});
test('MCP-03 startup with an unproved managed backend blocks AutoSend before any launch',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-managed-start-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null,browserServiceFactory:()=>({})});
 const launched=[];agent.launch=async name=>{launched.push(name);agent.entries.set(name,{state:'unconfigured',child:null,timer:null})};
 await agent.start();assert.equal(launched.includes('autosend'),false);assert.equal(agent.state().autosend,'blocked: BROWSER_HOST_REQUIRED');
 assert.equal(await agent.stop(),true);
});
// MCP-06: failure to renew is not evidence that the owned host has died.
function leaseFixture(t,attach){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-lease-retry-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const generation='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const proof={state:'READY',pid:98765,hostPid:98764,generation,leaseUntil:Date.now()+120000};
 const calls=[];
 const client={ensure:async()=>proof,attach:async g=>{calls.push(g);return attach(g,proof,calls.length)},stopAndWait:async()=>true};
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null,browserServiceFactory:()=>client});
 agent.running=true;
 agent.plan=async()=>({file:process.execPath,args:['cli.js','--host','127.0.0.1','--port','8932'],cwd:root,env:{PLAYWRIGHT_MCP_EXTENSION_TOKEN:'fixture-token-123456',PLAYWRIGHT_MCP_SESSION_NAME:'MCPGO AutoSend'}});
 return {agent,proof,calls,async start(){await agent.launch('autosendBrowser');return agent.entries.get('autosendBrowser')}};
}
test('MCP-06 transient renewal failure retries the same authenticated generation and recovers',async t=>{
 const f=leaseFixture(t,async(g,proof,n)=>{if(n===1)throw Error('HOST_UNKNOWN');return {...proof,leaseUntil:Date.now()+120000}});
 const r=await f.start();r.renewAt=0;await f.agent.renewManagedBrowser();
 assert.notEqual(r.state,'running');assert.equal(r.child,null);assert.ok(r.renewAt>Date.now());
 await f.agent.renewManagedBrowser();assert.equal(f.calls.length,1,'no tight retry');
 r.renewAt=0;await f.agent.renewManagedBrowser();assert.equal(r.state,'running');assert.equal(r.child.pid,f.proof.pid);assert.deepEqual(f.calls,[f.proof.generation,f.proof.generation]);
 await f.agent.stop();
});
test('MCP-06 renewal refuses changed identity and never retries permanent authentication error',async t=>{
 for(const kind of ['auth','pid','generation','expired']){
  const f=leaseFixture(t,async(g,proof)=>{if(kind==='auth')throw Error('HOST_AUTH');return {...proof,...(kind==='pid'?{pid:99999}:kind==='generation'?{generation:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'}:{leaseUntil:Date.now()-1})}});
  const r=await f.start();r.renewAt=0;await f.agent.renewManagedBrowser();assert.notEqual(r.state,'running',kind);assert.equal(r.child,null,kind);
  r.renewAt=0;await f.agent.renewManagedBrowser();assert.equal(f.calls.length,1,kind);await f.agent.stop();
 }
});
test('MCP-06 transient renewal retries are bounded and do not spawn a new host',async t=>{
 const f=leaseFixture(t,async()=>{throw Error('HOST_UNKNOWN')});const r=await f.start();
 for(let i=0;i<8;i++){r.renewAt=0;await f.agent.renewManagedBrowser()}
 assert.equal(f.calls.length,4,'initial renewal plus at most three retries');assert.notEqual(r.state,'running');assert.equal(r.child,null);await f.agent.stop();
});
test('MCP-06 expired last proven lease must not initiate a new renewal',async t=>{
 const f=leaseFixture(t,async(g,p)=>p);const r=await f.start();r.hostLeaseUntil=Date.now()-1;r.renewAt=0;
 await f.agent.renewManagedBrowser();assert.equal(f.calls.length,0);assert.notEqual(r.state,'running');assert.equal(r.child,null);await f.agent.stop();
});
test('upgrade reads fresh fixed-endpoint quiescence rather than trusting cached idle telemetry',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-upgrade-health-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const agent=new Runtime({resourceRoot:root,userData:root,nodeExecutable:process.execPath,credentials:async()=>null});agent.running=true;
 agent.entries.set('terminal',{state:'running',child:{pid:1,exitCode:null}});agent.entries.set('proxy',{state:'running',child:{pid:2,exitCode:null}});
 agent.healthEvidence={checkedAt:Date.now(),th:{active:0,interactive_sessions:0},bh:{browserQueue:{active:false,waiting:0}}};
 const calls=[];const fresh=await agent.upgradeHealthEvidence(async url=>{calls.push(url);return url.endsWith('/health')?{active:1,interactive_sessions:0}:{browserQueue:{active:false,waiting:0}}});
 assert.equal(fresh.th.active,1);assert.deepEqual(calls.sort(),['http://127.0.0.1:12848/health','http://127.0.0.1:8940/healthz']);
 const changed=await agent.upgradeHealthEvidence(async url=>{agent.entries.delete('proxy');return {active:0}});assert.equal(changed,null);
});