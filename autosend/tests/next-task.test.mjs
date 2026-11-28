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

test('next-task dispatch needs explicit tab approval and first check is due ten seconds after Start',async()=>{
 const {mayAutoDispatch}=await import('../tab-approval.mjs');
 const {arm}=await import('../core.mjs');
 const t=newTask(config);
 assert.equal(mayAutoDispatch(t,false),false);assert.equal(mayAutoDispatch(t,true),true);
 arm(t,Date.parse('2026-11-28T15:02:30Z'));
 assert.equal(t.next_at,'2026-11-28T15:02:40.000Z');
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
test('five-minute next-task first check is delayed ten seconds even near a grid boundary',async()=>{
 const {arm,dueTasks}=await import('../core.mjs');
 const t=newTask({...config,interval_seconds:300});
 const now=Date.parse('2026-11-28T15:04:55Z');
 arm(t,now);
 assert.equal(t.next_at,'2026-11-28T15:05:05.000Z');
 assert.equal(dueTasks({tasks:[t]},now+9999).length,0);
 assert.equal(dueTasks({tasks:[t]},now+10000).length,1);
});
test('normal interval task still arms immediately, next-task recurring grid remains unchanged',async()=>{
 const {arm}=await import('../core.mjs');
 const {nextAfterRun}=await import('../schedule.mjs');
 const now=Date.parse('2026-11-28T15:02:30Z');
 const regular=newTask({...config,next_task_mode:false,interval_seconds:300});
 arm(regular,now);assert.equal(regular.next_at,new Date(now).toISOString());
 const t=newTask({...config,interval_seconds:300});
 t.active_scheduled_at='2026-11-28T15:05:00.000Z';
 assert.equal(nextAfterRun(t,Date.parse('2026-11-28T15:05:15Z')),'2026-11-28T15:10:00.000Z');
});
test('next-task diagnostic distinguishes owner action from malformed task marker and missing identity without Send',async()=>{
 for(const [text,code,missingId] of [
  ['Done.\nСледующая задача: NEED_OWNER — confirm Chrome.','NEXT_TASK_OWNER_REQUIRED',false],
  ['Done.\nСледующая задача: BLOCKED — external dependency.','NEXT_TASK_BLOCKED',false],
  ['No actionable continuation.','NEXT_TASK_MARKER_MISSING',false],
  ['Done.\nСледующая задача: Verify MCP-03.','NEXT_TASK_ID_MISSING',true]
 ]){
  const chat=fixture(text);if(missingId)chat.assistant.messageId='';
  let claims=0;
  const r=await deliverViaPlaywright(newTask(config),async()=>{claims++;throw Error('must not claim')},{client:new SimulatedMcp([chat]),wait:noWait});
  assert.equal(r.status,'deferred');assert.equal(chat.clicks,0);assert.equal(claims,0);
  assert.equal(r.evidence?.code,code);
 }
});
import {deliveryEvidence,completedReplyUserAnchor} from '../delivery.mjs';
import {fingerprint} from '../reconciliation.mjs';
const uid='11111111-1111-4111-8111-111111111111',aid='22222222-2222-4222-8222-222222222222';
test('measurement anchor requires two stable completed reply identities, never a busy or changed reply',()=>{
 const p={...page,lastUserId:uid,latestAssistantId:aid,url,streamStatus:'COMPLETE'};
 assert.equal(completedReplyUserAnchor(p,{...p},url),fingerprint(uid));
 assert.equal(completedReplyUserAnchor(p,{...p,latestAssistantId:uid},url),null);
 assert.equal(completedReplyUserAnchor({...p,streamStatus:'IS_STREAMING'},p,url),null);
 assert.equal(completedReplyUserAnchor(p,{...p,latestAssistantTail:'Different'},url),null);
 assert.equal(completedReplyUserAnchor({...p,lastUserId:'bad'},p,url),null);
});
test('verified receipt carries only a hash of the exact newly identified user ID',()=>{
 const before={userCount:1,lastUserId:uid,lastUserText:'old'};
 const after={url,lastUserText:'outbound',lastUserId:aid,userCount:2,editorText:''};
 const proof=deliveryEvidence(before,after,'outbound',url);
 assert.equal(proof.messageFound,true);assert.equal(proof.verifiedUserIdHash,fingerprint(aid));
 assert.equal(JSON.stringify(proof).includes(aid),false);
 assert.equal(deliveryEvidence(before,{...after,lastUserId:uid},'outbound',url).verifiedUserIdHash,undefined);
 assert.equal(deliveryEvidence(before,{...after,lastUserText:'wrong'},'outbound',url,proof).verifiedUserIdHash,undefined);
});
test('measurement deferral occurs before typing and before durable Send claim, even with no next-task marker',async()=>{
 for(const body of ['Done.\nСледующая задача: Verify MCP-03.','Done.\nСледующая задача: NEED_OWNER']){
  const chat=fixture(body);chat.assistant.messageId=aid;
  const q=chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll=sel=>{const out=q(sel);if(sel==='[data-message-author-role="user"]')for(const el of out)el.messageId=uid;return out};
  let hooks=0,claims=0;
  const result=await deliverViaPlaywright(newTask({...config,message:'Earlier user message'}),async()=>{claims++;throw Error('must not claim')},{client:new SimulatedMcp([chat]),wait:noWait,beforeNextTask:(anchor,matches)=>{hooks++;assert.equal(anchor,fingerprint(uid));assert.equal(matches,true);return false}});
  assert.equal(result.evidence.code,'LOCAL_CYCLE_MEASUREMENT_PENDING');assert.equal(hooks,1);assert.equal(claims,0);assert.equal(chat.clicks,0);assert.equal(chat.editorText,'');
 }
});