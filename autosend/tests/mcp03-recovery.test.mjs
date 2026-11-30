import test from 'node:test';
import assert from 'node:assert/strict';
import {PersistentTabRecovery} from '../persistent-tabs.mjs';
import {TabApproval} from '../tab-approval.mjs';

const target='https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-moi-muzei-istoriia/c/11111111-1111-4111-8111-111111111111';
const consent={version:1,enabled:true,chats:[{task_id:'museum',project:'Museum',url:target}]};
const task=()=>({id:'museum',smart_v2_project:'Museum',url:target,enabled:true,status:'scheduled',
  smart_v2:true,smart_result_gate:true,schedule_mode:'after_response',verification:null,
  active_slot_id:null,manual_once:false,smart_v2_pending_action:null});
const tabList=url=>'### Result\n- 0: [McpGo test]('+url+')';

test('MCP-03: reconnect failure revokes previously approved tab and never dispatches anything',async()=>{
  const approval=new TabApproval();
  approval.update('museum',true);
  let browserCalls=0;
  const client={session:'session-before-drop',async connect(){throw Error('Disconnected')},
    async tool(){browserCalls++;throw Error('Should not be called')}};
  const recovery=new PersistentTabRecovery({client,config:consent,approval,verify:async()=>{throw Error('No preview')}});
  const result=await recovery.run([task()]);
  assert.equal(result.errors,1);
  assert.equal(browserCalls,0);
  assert.equal(approval.has('museum'),false,'stale browser approval must be revoked');
});

test('MCP-03: browser tab listing failure revokes previous approval and fails closed',async()=>{
  const approval=new TabApproval();
  approval.update('museum',true);
  const calls=[];
  const client={session:'reconnected',async connect(){},
    async tool(name,{action}){calls.push(action);throw Error('Lost browser session')}};
  const recovery=new PersistentTabRecovery({client,config:consent,approval,verify:async()=>({ready:true,chatFound:true})});
  const result=await recovery.run([task()]);
  assert.equal(result.errors,1);
  assert.deepEqual(calls,['list']);
  assert.equal(approval.has('museum'),false,'a failed tab list cannot preserve proof of a tab');
});

test('MCP-03: malformed browser tab result does not create an unverified tab',async()=>{
  const calls=[];
  const client={session:'reconnected',async connect(){},
    async tool(name,{action}){calls.push(action);return '### Error\nUnable to inspect browser tabs';}};
  const approval=new TabApproval();
  approval.update('museum',true);
  const recovery=new PersistentTabRecovery({client,config:consent,approval,verify:async()=>({ready:true,chatFound:true})});
  const result=await recovery.run([task()]);
  assert.equal(result.created,0);
  assert.equal(result.errors,1);
  assert.deepEqual(calls,['list']);
  assert.equal(approval.has('museum'),false);
});

test('MCP-03: after reload an exact existing consented tab revalidates without a new tab or Send',async()=>{
  const calls=[];
  let verified=0;
  const client={session:'new-session',async connect(){},
    async tool(name,{action}){calls.push(action);assert.equal(name,'browser_tabs');assert.equal(action,'list');
      return tabList(target);}};
  const approval=new TabApproval();
  const recovery=new PersistentTabRecovery({client,config:consent,approval,
    verify:async(t)=>{verified++;assert.equal(t.url,target);return {ready:true,chatFound:true};}});
  const result=await recovery.run([task()]);
  assert.equal(result.approved,1);
  assert.equal(result.created,0);
  assert.equal(verified,1);
  assert.equal(approval.has('museum'),true);
  assert.deepEqual(calls,['list']);
});

test('MCP-03: paused owner tasks cannot be reopened by recovery even with prior consent',async()=>{
  const a=task();a.status='paused';a.enabled=false;
  let called=0;
  const client={session:'new-session',async connect(){called++},
    async tool(){called++;throw Error('No browser use for paused tasks')}};
  const approval=new TabApproval();
  const recovery=new PersistentTabRecovery({client,config:consent,approval,verify:async()=>({ready:true,chatFound:true})});
  const result=await recovery.run([a]);
  assert.equal(result.created,0);
  assert.equal(result.approved,0);
  assert.equal(called,0);
  assert.equal(a.enabled,false);
});
test('MCP-03: malformed owner consent cannot approve a non-canonical ChatGPT conversation',async()=>{
  const {allowedTarget}=await import('../persistent-tabs.mjs');
  const invalid='https://chatgpt.com/g/g-p-abc123-moi-muzei-istoriia/c/11111111-1111-4111-8111-111111111111';
  const cfg={version:1,enabled:true,chats:[{task_id:'museum',project:'Museum',url:invalid}]};
  const t={...task(),url:invalid};
  assert.equal(allowedTarget(t,cfg),false,'consent may only identify canonically parsed chats');
});
const nextUrl='https://chatgpt.com/g/g-p-11111111111111111111111111111111-mcpgo/c/00000000-0000-4000-8000-000000000001';
const generationA='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const generationB='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const nextTask=()=>({id:'mcpgo-next',url:nextUrl,next_task_mode:true,schedule_mode:'interval',enabled:true,status:'scheduled',schedule_revision:1});
const confirmedPreview={ready:true,chatFound:true,sendBlocked:true};
test('MCP-03 next-task binding survives scheduler state roundtrip but needs fresh exact read-only proof',async()=>{
 const {createNextTaskBinding,canRevalidateNextTaskBinding,revalidateNextTaskBinding}=await import('../tab-approval.mjs');
 const t=nextTask();
 t.next_task_binding=createNextTaskBinding(t,generationA,confirmedPreview);
 assert.deepEqual(t.next_task_binding,{version:1,task_id:t.id,url:nextUrl,generation:generationA});
 const restored=JSON.parse(JSON.stringify(t));
 assert.equal(canRevalidateNextTaskBinding(restored,generationA),true);
 let calls=0;
 const verify=async candidate=>{calls++;assert.equal(candidate.url,nextUrl);return confirmedPreview};
 assert.equal(await revalidateNextTaskBinding(restored,{readGeneration:()=>generationA,verify}),true);
 assert.equal(calls,1);
 assert.equal(await revalidateNextTaskBinding(restored,{readGeneration:()=>generationB,verify}),false);
 assert.equal(calls,1,'never attach a new browser generation from old proof');
 assert.equal(await revalidateNextTaskBinding(restored,{readGeneration:()=>generationA,verify:async()=>({chatFound:false,ready:false,sendBlocked:true})}),false);
});
test('MCP-03 next-task binding never invents consent or restores paused, changed or uncertain tasks',async()=>{
 const {createNextTaskBinding,revalidateNextTaskBinding}=await import('../tab-approval.mjs');
 const t=nextTask();
 assert.equal(createNextTaskBinding(t,generationA,{chatFound:true,ready:false,sendBlocked:true}),null);
 assert.equal(createNextTaskBinding(t,null,confirmedPreview),null);
 t.next_task_binding=createNextTaskBinding(t,generationA,confirmedPreview);
 for(const a of [{...t,enabled:false,status:'paused'},{...t,verification:{}},{...t,active_slot_id:'slot'},{...t,force_remove_requested_at:'now'},{...t,url:nextUrl.replace('000000000001','000000000002')},{...t,id:'other'},{...t,next_task_mode:false}]){
  assert.equal(await revalidateNextTaskBinding(a,{readGeneration:()=>generationA,verify:async()=>{throw Error('must not inspect')}}),false);
 }
 let gen=generationA;
 assert.equal(await revalidateNextTaskBinding(t,{readGeneration:()=>gen,verify:async()=>{gen=generationB;return confirmedPreview}}),false);
 gen=generationA;
 assert.equal(await revalidateNextTaskBinding(t,{readGeneration:()=>gen,verify:async()=>{t.schedule_revision++;return confirmedPreview}}),false);
});
test('MCP-03 actual AutoSend HTTP restart revalidates saved binding only on same backend generation',{timeout:20000},async t=>{
 const http=await import('node:http'),fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
 const {spawn}=await import('node:child_process');const {once}=await import('node:events');
 const {fileURLToPath}=await import('node:url');const {setTimeout:delay}=await import('node:timers/promises');
 const {newTask}=await import('../core.mjs');
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'mcpgo-binding-http-'));
 const state=path.join(folder,'state.json'),generation=path.join(folder,'generation.json');
 const setGeneration=value=>fs.writeFile(generation,JSON.stringify({version:1,generation:value}));
 await setGeneration(generationA);
 const task=newTask({url:nextUrl,message:'isolated test only',schedule_mode:'interval',interval_seconds:60,interval_offset_seconds:0,next_task_mode:true,project_label:'McpGo'});
 Object.assign(task,{enabled:true,status:'scheduled',next_at:new Date(Date.now()+3600000).toISOString()});
 await fs.writeFile(state,JSON.stringify({version:1,tasks:[task],attempts:[]}));
 const calls=[];
 const backend=http.createServer(async(req,res)=>{
  try{
   let body='';for await(const chunk of req)body+=chunk;
   const rpc=JSON.parse(body);let result;
   if(rpc.method==='notifications/initialized'){res.writeHead(202);res.end();return;}
   if(rpc.method==='initialize')result={protocolVersion:'2025-03-26',serverInfo:{name:'isolated-fixture',version:'1'},capabilities:{tools:{}}};
   else if(rpc.method==='tools/list')result={tools:[{name:'browser_tabs'},{name:'browser_snapshot'}]};
   else if(rpc.method==='tools/call'){
    const {name,arguments:args}=rpc.params;calls.push(name+':'+(args.action||''));
    let text;
    if(name==='browser_tabs'&&args.action==='list')text=tabList(nextUrl);
    else if(name==='browser_tabs'&&args.action==='select'&&args.index===0)text='selected';
    else if(name==='browser_evaluate'&&!args.function.includes('guardedClickInPage'))text='### Result\n'+JSON.stringify({url:nextUrl,ready:'complete',editorCount:1,editorText:'',userCount:1,lastUserId:'user-1',lastUserText:'fixture',streamStatus:'COMPLETE',streamSequence:1,stop:false,busyText:false});
    else throw Error('unexpected mutating tool');
    result={content:[{type:'text',text}]};
   }else throw Error('unexpected method');
   res.writeHead(200,{'Content-Type':'application/json','mcp-session-id':'fixture-session-1234'});
   res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}));
  }catch{res.writeHead(400);res.end()}
 });
 async function listen(s){s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port;}
 const backendPort=await listen(backend);
 let child=null;
 async function stop(){if(child?.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await Promise.race([exited,delay(2000)]);if(child.exitCode===null){child.kill('SIGKILL');await exited;}}child=null;}
 t.after(async()=>{await stop();backend.closeAllConnections();await new Promise(resolve=>backend.close(resolve));await fs.rm(folder,{recursive:true,force:true});});
 const waitFor=async(fn)=>{for(let i=0;i<100;i++){try{const result=await fn();if(result)return result}catch{}await delay(30);}throw Error('fixture condition not reached');};
 async function start(){
  const spare=http.createServer(),port=await listen(spare);await new Promise(resolve=>spare.close(resolve));
  const env={};for(const k of ['SystemRoot','SYSTEMROOT','WINDIR','PATH','Path','TEMP','TMP'])if(process.env[k])env[k]=process.env[k];
  Object.assign(env,{APPDATA:folder,LOCALAPPDATA:folder,USERPROFILE:folder,HOME:folder,NODE_ENV:'test',MCPHUB_AUTOSEND_PORT:String(port),MCPHUB_AUTOSEND_STATE:state,MCPHUB_AUTOSEND_BROWSER_GENERATION_FILE:generation,MCPHUB_AUTOSEND_BROWSER_PORT:String(backendPort),MCPHUB_AUTOSEND_BROWSER_MCP_URL:'http://127.0.0.1:'+backendPort+'/mcp',MCPHUB_AUTOSEND_CHECK_MS:'50'});
  child=spawn(process.execPath,[fileURLToPath(new URL('../server.mjs',import.meta.url))],{env,stdio:'ignore'});
  const base='http://127.0.0.1:'+port;let headers;
  const status=async()=>{const r=await fetch(base+'/api/status',{headers,signal:AbortSignal.timeout(1000)});assert.equal(r.status,200);return r.json();};
  await waitFor(async()=>{headers={'X-MCPHub-Client':'native','X-MCPHub-Token':(await fs.readFile(path.join(folder,'control-token'),'utf8')).trim(),'Content-Type':'application/json'};return (await status()).browserBackendReachable;});
  return {status,preview:async()=>{const r=await fetch(base+'/api/tasks',{method:'POST',headers,body:JSON.stringify({action:'preview',id:task.id}),signal:AbortSignal.timeout(3000)});assert.equal(r.status,200);return r.json();}};
 }
 let server=await start();
 const preview=await server.preview();assert.equal(preview.ready,true,JSON.stringify(preview));
 assert.equal((await server.status()).tasks[0].browserConfirmed,true);
 const stored=JSON.parse(await fs.readFile(state,'utf8')).tasks[0];
 assert.deepEqual(stored.next_task_binding,{version:1,task_id:task.id,url:nextUrl,generation:generationA});
 await stop();const before=calls.length;
 server=await start();await waitFor(async()=>(await server.status()).tasks[0].browserConfirmed);
 assert.ok(calls.length>before,'fresh read-only browser proof required after scheduler restart');
 assert.equal((await server.status()).tasks[0].delivery_count,0);
 await setGeneration(generationB);assert.equal((await server.status()).tasks[0].browserConfirmed,false);
 await stop();const beforeChanged=calls.length;
 server=await start();await delay(250);
 assert.equal((await server.status()).tasks[0].browserConfirmed,false);assert.equal(calls.length,beforeChanged);
 assert.ok(calls.every(c=>['browser_tabs:list','browser_tabs:select','browser_evaluate:'].includes(c)),calls.join(','));
 assert.equal((await server.status()).tasks[0].delivery_count,0);
});