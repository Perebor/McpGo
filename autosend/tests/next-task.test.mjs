import test from 'node:test';
import assert from 'node:assert/strict';
import {newTask,validateInput} from '../core.mjs';
import {deliverViaPlaywright} from '../delivery.mjs';
import {SimulatedChat,SimulatedMcp} from '../simulated-browser.mjs';
import * as continuation from '../delivery.mjs';

const url='https://chatgpt.com/g/g-p-11111111111111111111111111111111-mcpgo/c/00000000-0000-4000-8000-000000000001';
const config={url,message:'McpGo next task only',schedule_mode:'interval',interval_seconds:600,interval_offset_seconds:0,next_task_mode:true,project_label:'McpGo'};
const page={latestAssistantId:'answer-1',lastUserId:'user-1',latestAssistantAfterUser:true,latestAssistantTail:'Done.\nСледующая задача: Verify MCP-03.'};
test('explicit next-task mode survives task creation; interval and offset preserved',()=>{
 const t=newTask(config);
 assert.equal(t.next_task_mode,true);
 assert.equal(t.interval_seconds,600);assert.equal(t.interval_offset_seconds,0);
 assert.throws(()=>validateInput({...config,url:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001'}));
 assert.throws(()=>validateInput({...config,schedule_mode:'after_response'}));
});
test('extract only a final explicit assistant task, never stale user or busy content',()=>{
 assert.equal(typeof continuation.nextTaskCandidate,'function');
 const c=continuation.nextTaskCandidate(page,config);
 assert.ok(c?.message.includes('Verify MCP-03.'));
 assert.match(c.marker,/^[a-f0-9]{64}$/);
 assert.equal(continuation.nextTaskCandidate({...page,latestAssistantAfterUser:false},config),null);
 assert.equal(continuation.nextTaskCandidate({...page,latestAssistantId:''},config),null);
 assert.equal(continuation.nextTaskCandidate({...page,latestAssistantTail:'Следующая задача: NEED_OWNER'},config),null);
 assert.equal(continuation.nextTaskCandidate({...page,latestAssistantTail:'Следующая задача: Old.\nMore prose.'},config),null);
 assert.equal(continuation.nextTaskCandidate(page,{...config,next_task_seen:[c.marker]}),null);
 assert.equal(continuation.nextTaskCandidate({...page,stop:true},config),null);
});
const noWait=async()=>{};
function fixture(text,options={}){
 const chat=new SimulatedChat(url,options);
 chat.assistant.innerText=text;chat.assistant.textContent=text;
 chat.assistant.messageId='answer-1';
 chat.assistant.compareDocumentPosition=()=>2;
 return chat;
}
test('scheduler delivery with no final next-task marker does not type or claim',async()=>{
 const chat=fixture('No actionable continuation.');
 let claims=0;
 const r=await deliverViaPlaywright(newTask(config),async()=>{claims++;return 'autosend:00000000-0000-4000-8000-000000000001'},{client:new SimulatedMcp([chat]),wait:noWait});
 assert.equal(r.status,'deferred');assert.equal(chat.clicks,0);assert.equal(claims,0);
});
test('next task is sent once with exact durable outbound text and marker',async()=>{
 const chat=fixture('Done.\nСледующая задача: Verify MCP-03.');
 let receipt;
 const r=await deliverViaPlaywright(newTask(config),async baseline=>{
  receipt=baseline;return 'autosend:00000000-0000-4000-8000-000000000002';
 },{client:new SimulatedMcp([chat]),wait:noWait});
 assert.equal(r.status,'verified');assert.equal(chat.clicks,1);
 assert.match(receipt.nextTaskMarker,/^[a-f0-9]{64}$/);
 assert.equal(receipt.outboundMessage,chat.userMessages.at(-1));
 assert.ok(receipt.outboundMessage.includes('Verify MCP-03.'));
 assert.notEqual(receipt.outboundMessage,config.message);
});

test('next-task dispatch needs explicit tab approval and starts on the zero-phase grid',async()=>{
 const {mayAutoDispatch}=await import('../tab-approval.mjs');
 const {arm}=await import('../core.mjs');
 const t=newTask(config);
 assert.equal(mayAutoDispatch(t,false),false);assert.equal(mayAutoDispatch(t,true),true);
 arm(t,Date.parse('2026-11-28T15:02:30Z'));
 assert.equal(t.next_at,'2026-11-28T15:10:00.000Z');
});
test('next-task mode never overwrites a foreign draft',async()=>{
 const chat=fixture('Done.\nСледующая задача: Verify MCP-03.');
 chat.editorText='Owner draft';
 const r=await deliverViaPlaywright(newTask(config),()=>{throw Error('must not claim')},{client:new SimulatedMcp([chat]),wait:noWait});
 assert.equal(r.status,'deferred');assert.equal(chat.clicks,0);assert.equal(chat.editorText,'Owner draft');
});
test('a changed next-task answer at the guarded click is rejected',async()=>{
 const chat=fixture('Done.\nСледующая задача: Verify MCP-03.');
 const mcp=new SimulatedMcp([chat]);
 mcp.onBeforeTool=async(name,args)=>{
  if(name==='browser_evaluate'&&args.function.includes('function guardedClickInPage')){
   chat.assistant.innerText='Done.\nСледующая задача: Different.';
   chat.assistant.textContent=chat.assistant.innerText;
  }
 };
 const r=await deliverViaPlaywright(newTask(config),async()=> 'autosend:00000000-0000-4000-8000-000000000003',{client:mcp,wait:noWait});
 assert.equal(r.status,'refused');assert.equal(r.code,'ASSISTANT_CHANGED');assert.equal(chat.clicks,0);
});