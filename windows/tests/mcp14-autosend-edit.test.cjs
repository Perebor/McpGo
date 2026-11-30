'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.resolve(__dirname,'../..');
const source=fs.readFileSync(path.join(root,'windows/app/renderer.js'),'utf8');
const URL='https://chatgpt.com/g/g-p-6b07bc2968b08191a642cfc67a8f9757-mcpgo/c/6b0bd15c-4438-83eb-9c38-e5c567491da0';
async function render(task,overrides={}){
 const rows=[],nodes=new Map();
 const list={replaceChildren(){rows.length=0;},append(value){rows.push(value);},querySelectorAll(){return [];}};
 const $=id=>{
  if(id==='tasks-list')return list;
  if(!nodes.has(id))nodes.set(id,{textContent:''});
  return nodes.get(id);
 };
 const begin=source.indexOf('async function refreshTasks(){');
 const end=source.indexOf("$('refresh-tasks').onclick=refreshTasks;",begin);
 assert.ok(begin>=0&&end>begin,'refreshTasks must be present');
 const context={
  $,window:{mcpgo:{serviceRead:async()=>({tasks:[task],browserBackendReachable:true,
   extensionTransportConnected:true,extensionConnected:true,...overrides})}},
  previewResults:new Map(),taskRefreshRevision:0,editingTaskId:overrides.editingTaskId||null,
  item:(title,lines,buttons,offset,view)=>({title,lines,buttons,offset,view}),
  doTask:async()=>({task}),confirm:()=>false,autosendTabHealth:()=> 'AutoSend ready'
 };
 vm.runInNewContext(source.slice(begin,end)+';globalThis.auditRefresh=refreshTasks;',context);
 await context.auditRefresh();
 return {row:rows[0],context};
}
function fixture(overrides={}){
 return {id:'edit-fixture',url:URL,message:'Continue project',project_label:'McpGo',
  status:'paused',enabled:false,manual_once:false,next_at:null,smart_v2:false,
  schedule_mode:'interval',interval_seconds:60,delivery_count:13,...overrides};
}
test('paused existing task exposes in-place edit without creating a second task',async()=>{
 const {row}=await render(fixture());
 assert.ok(row.buttons.some(button=>button.label==='Изменить'));
 assert.equal(row.view.editing,false);
});
test('editing is hidden for active, unresolved, Smart V2, handoff and busy tasks',async()=>{
 const cases=[
  [fixture({status:'scheduled',enabled:true,next_at:new Date().toISOString()}),{}],
  [fixture({status:'unknown'}),{}],
  [fixture({verification:{state:'checking'}}),{}],
  [fixture({active_slot_id:'pending'}),{}],
  [fixture({smart_v2:true}),{}],
  [fixture({handoff_requires_owner_reconfigure:true}),{}],
  [fixture({}),{busyTask:true}]
 ];
 for(const [task,status] of cases){
  const {row}=await render(task,status);
  assert.equal(row.buttons.some(button=>button.label==='Изменить'),false,
   'editing must not be offered for an unsafe task state');
 }
});
test('selected editor state is passed to the project card only for the matching task',async()=>{
 const {row}=await render(fixture(),{editingTaskId:'edit-fixture'});
 assert.equal(row.view.editing,true);
});
test('existing task editor sends only the edited URL and prompt through the update action',()=>{
 assert.match(source,/project-edit-form/);
 assert.match(source,/edit-task-url-/);
 assert.match(source,/edit-task-message-/);
 assert.match(source,/doTask\('update'/);
 assert.match(source,/Сохранение не отправляет сообщение/);
 assert.match(source,/подтвердите точную вкладку/i);
});

test('editor submits the current URL and prompt to update, then exits edit mode',async()=>{
 const begin=source.indexOf('function projectEditForm(task){');
 const end=source.indexOf('\nfunction projectCard(',begin);
 assert.ok(begin>=0&&end>begin,'editor factory must be present');
 const editorSource=source.slice(begin,end);
 const makeNode=(tag,text='')=>({
  tag,textContent:String(text),children:[],events:{},attributes:{},
  append(...nodes){this.children.push(...nodes)},
  setAttribute(name,value){this.attributes[name]=value},
  addEventListener(name,handler){this.events[name]=handler},
  reportValidity(){return true}
 });
 const calls=[];let refreshes=0;
 const context={
  element:makeNode,editingTaskId:'edit-fixture',
  refreshTasks:async()=>{refreshes++},
  doTask:async(...args)=>{calls.push(args);return {task:{id:'edit-fixture'}}}
 };
 vm.runInNewContext(editorSource+';globalThis.makeEditor=projectEditForm;',context);
 const form=context.makeEditor(fixture());
 const nodes=[];
 const walk=node=>{nodes.push(node);for(const child of node.children)walk(child)};
 walk(form);
 const url=nodes.find(node=>node.id==='edit-task-url-edit-fixture');
 const prompt=nodes.find(node=>node.id==='edit-task-message-edit-fixture');
 assert.equal(url.value,URL);
 assert.equal(prompt.value,'Continue project');
 url.value='https://chatgpt.com/g/g-p-6b07bc2968b08191a642cfc67a8f9757-mcpgo/c/00000000-0000-4000-8000-000000000002';
 prompt.value='Продолжай с новой формулировкой';
 await form.events.submit({preventDefault(){}});
 assert.equal(calls.length,1);
 assert.equal(calls[0][0],'update');
 assert.equal(calls[0][1],'edit-fixture');
 assert.equal(calls[0][2].url,url.value);
 assert.equal(calls[0][2].message,prompt.value);
 assert.equal(context.editingTaskId,null);
 assert.equal(refreshes,1);
});


test('save retains the preview only for the unchanged confirmed target',async()=>{
 const begin=source.indexOf('async function doTask(action,id,extra={}){');
 const end=source.indexOf('function autosendTabHealth(',begin);
 assert.ok(begin>=0&&end>begin);
 for(const urlChanged of [false,true]){
  const prior={targetUrl:URL,ready:true};
  const previewResults=new Map([['edit-fixture',prior],['other',prior]]);
  const feedback={textContent:''};
  const calls=[];
  const context={previewResults,pendingFirstStarts:new Set(),$:()=>feedback,
   window:{mcpgo:{serviceAction:async(...args)=>{calls.push(args);return {task:fixture(),urlChanged,requiresPreview:urlChanged}}}},
   refreshTasks:async()=>{},message:()=>{throw Error('unexpected error')}};
  vm.runInNewContext(source.slice(begin,end)+';globalThis.saveTask=doTask;',context);
  await context.saveTask('update','edit-fixture',{message:'edited'});
  assert.equal(previewResults.get('edit-fixture'),urlChanged?undefined:prior);
  assert.equal(previewResults.get('other'),prior);
  assert.equal(calls.length,1);
  assert.equal(calls[0][2].action,'update');
  assert.match(feedback.textContent,urlChanged?/проверьте вкладку/:/Подтверждение вкладки сохранено/);
 }
});

test('periodic refresh cannot replace an open task editor draft',()=>{
 const line=source.split(/\r?\n/).find(s=>s.includes('setInterval(')&&s.includes('void refreshTasks()')&&s.includes('void refreshAgents()'));
 assert.ok(line,'periodic task refresh must be present');
 let tick,taskRefreshes=0,agentRefreshes=0;
 const context={editingTaskId:'edit-fixture',
  document:{hidden:false,activeElement:{closest:()=>null}},
  setInterval:cb=>{tick=cb},refreshTasks:()=>{taskRefreshes++},refreshAgents:()=>{agentRefreshes++}};
 vm.runInNewContext(line,context);
 tick();
 assert.equal(taskRefreshes,0,'open editor must not be rerendered, including after focus leaves it');
 assert.equal(agentRefreshes,1);
 context.editingTaskId=null;
 tick();
 assert.equal(taskRefreshes,1,'ordinary task refresh resumes after closing the editor');
});
