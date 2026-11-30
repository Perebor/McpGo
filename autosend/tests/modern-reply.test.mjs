import test from 'node:test';
import assert from 'node:assert/strict';
import {pageInspection, nextTaskCandidate,deliverViaPlaywright} from '../delivery.mjs';
import {buildGuardedClick} from '../guarded-send.mjs';
import {SimulatedChat,SimulatedMcp} from '../simulated-browser.mjs';
import {newTask} from '../core.mjs';
const url='https://chatgpt.com/g/g-p-11111111111111111111111111111111-mcpgo/c/00000000-0000-4000-8000-000000000001';
const userId='11111111-1111-4111-8111-111111111111',assistantId='22222222-2222-4222-8222-222222222222',olderId='33333333-3333-4333-8333-333333333333';
const task=()=>newTask({url,message:'isolated continuation',schedule_mode:'interval',interval_seconds:60,interval_offset_seconds:0,next_task_mode:true,project_label:'McpGo'});
const text='Completed.\nСледующая задача: Verify MCP-03.';
function modernFixture({bodyText=text,state='complete',omitAssistant=false,omitBubble=false,badId=false,extraRole=false}={}){
 const chat=new SimulatedChat(url),doc=chat.document;
 const node=(attrs={},innerText='')=>({attrs,innerText,textContent:innerText,children:[],getClientRects(){return this.hidden?[]:[{}]},getAttribute(k){return this.attrs[k]??null},closest(){return null},querySelectorAll(sel){const m=sel.match(/^\[([^\]=]+)(?:="([^"]+)")?\]$/);const out=[];const walk=e=>{for(const c of e.children){if(m&&Object.hasOwn(c.attrs,m[1])&&(m[2]===undefined||c.attrs[m[1]]===m[2]))out.push(c);walk(c)}};walk(this);return out},contains(n){return n===this||this.children.some(c=>c.contains(n))},compareDocumentPosition(other){return this.order>other.order?2:4}});
 let order=0;
 const add=(parent,...children)=>{parent.children=children;for(let i=0;i<children.length;i++){const c=children[i];c.parentElement=parent;c.previousElementSibling=children[i-1]||null;c.nextElementSibling=children[i+1]||null;c.order=++order;}return parent};
 const bubble=node({'data-user-message-bubble':'true'},'Earlier user message');
 const user=node({'data-chatgpt-search-message-ids':userId},omitBubble?'':'Earlier user message');
 add(user,...(omitBubble?[]:[bubble]));
 const userHeader=node({'data-conversation-role':'user'},'You said');
 const userGroup=add(node(),userHeader,user);
 const dil=node({'data-dil-response':'','data-dil-message-id':badId?'bad':assistantId},bodyText);
 const body=add(node({'data-response-body':''},bodyText),dil);
 const heading=node({'data-conversation-role':'assistant'},'ChatGPT said');
 const assistant=add(node({'data-chatgpt-search-message-ids':olderId+','+assistantId},bodyText),heading,body);
 const completed=add(node({'data-talvt-turn-state':state}),userGroup,...(omitAssistant?[]:[assistant]),...(extraRole?[node({'data-conversation-role':'assistant'})]:[]));
 const turn=add(node({'data-turn-key':userId}),completed);
 const virtual=add(node({'data-virtualized-turn':''}),turn);
 const original=doc.querySelectorAll.bind(doc);
 doc.querySelectorAll=sel=>{
  if(sel==='[data-message-author-role="user"]'||sel==='[data-message-author-role="assistant"]')return [];
  if(sel==='[data-virtualized-turn]')return [virtual];
  if(sel==='[class~="bg-user-message"]')return omitBubble?[]:[bubble];
  if(sel==='[data-conversation-role]')return virtual.querySelectorAll(sel);
  return original(sel);
 };
 return {chat,dil,body,assistant,turn,completed,user};
}
test('modern rendered turn identifies explicit roles and stable UUIDs even without a user bubble',async()=>{
 const {chat}=modernFixture({omitBubble:true});const p=await chat.evaluate(pageInspection);
 assert.equal(p.lastUserId,userId);assert.equal(p.latestAssistantId,assistantId);
 assert.equal(p.latestAssistantAfterUser,true);assert.equal(p.latestAssistantTail,text);
 assert.ok(nextTaskCandidate(p,task())?.message.includes('Verify MCP-03.'));
});
test('modern response is not eligible when unfinished, absent, ambiguous, or ID cannot be verified',async()=>{
 for(const option of [{state:'streaming'},{omitAssistant:true},{badId:true},{extraRole:true}]){
  const {chat}=modernFixture(option);const p=await chat.evaluate(pageInspection);
  assert.equal(nextTaskCandidate(p,task()),null);
 }
});
test('guarded Send uses the same modern identity and refuses a changed final answer',async()=>{
 const {chat,body,dil}=modernFixture();chat.editorText='fixture outbound';chat.send.disabled=false;
 const args={url,message:'fixture outbound',editorSelector:'#prompt-textarea',sendSelector:'[data-testid="send-button"]',baselineUserCount:1,actionId:'autosend:00000000-0000-4000-8000-000000000001',nextTaskAnchor:{userId,assistantId,tail:text}};
 body.innerText='Changed answer';dil.innerText='Changed answer';
 const refused=await chat.evaluate(buildGuardedClick(args));assert.equal(refused.code,'ASSISTANT_CHANGED');assert.equal(chat.clicks,0);
 body.innerText=text;dil.innerText=text;
 const accepted=await chat.evaluate(buildGuardedClick(args));assert.equal(accepted.status,'clicked');assert.equal(chat.clicks,1);
});

test('live search metadata can repeat the identical assistant UUID inside one explicit response group',async()=>{
 const {chat,assistant}=modernFixture();assistant.attrs['data-chatgpt-search-message-ids']=assistantId+' '+assistantId;
 const p=await chat.evaluate(pageInspection);assert.equal(p.latestAssistantId,assistantId);assert.equal(p.latestAssistantAfterUser,true);assert.ok(nextTaskCandidate(p,task()));
});

test('unidentified modern reply persists only a bounded structural rejection reason, with no Send',async()=>{
 for(const [option,reason] of [
  [{state:'streaming'},'MODERN_TURN_STATE'],
  [{omitAssistant:true},'MODERN_ASSISTANT_ROLES'],
  [{extraRole:true},'MODERN_ASSISTANT_ROLES'],
  [{badId:true},'MODERN_RESPONSE_ID']
 ]){
  const {chat}=modernFixture(option);
  const p=await chat.evaluate(pageInspection);
  assert.equal(p.replyIdentityReason,reason);
  assert.equal(nextTaskCandidate(p,task()),null);
  let claims=0;
  const r=await deliverViaPlaywright(task(),async()=>{claims++;throw Error('must not claim')},{client:new SimulatedMcp([chat]),wait:async()=>{}});
  assert.equal(r.status,'deferred');
  assert.equal(r.evidence.code,'NEXT_TASK_REPLY_NOT_IDENTIFIED');
  assert.equal(r.evidence.replyIdentityReason,reason);
  assert.equal(chat.clicks,0);assert.equal(claims,0);assert.equal(chat.editorText,'');
  const serialized=JSON.stringify(r.evidence);
  for(const secret of [userId,assistantId,olderId,text,url])assert.equal(serialized.includes(secret),false);
 }
});
test('reply identity diagnostic is an enumerated reason, never arbitrary browser data',async()=>{
 const {safeEvidence}=await import('../chat-state.mjs');
 assert.equal(safeEvidence({code:'NEXT_TASK_REPLY_NOT_IDENTIFIED',replyIdentityReason:'MODERN_RESPONSE_ID'}).replyIdentityReason,'MODERN_RESPONSE_ID');
 for(const value of [userId,'PRIVATE_TEXT',text,{},null])assert.equal(safeEvidence({code:'NEXT_TASK_REPLY_NOT_IDENTIFIED',replyIdentityReason:value}).replyIdentityReason,undefined);
 assert.equal(safeEvidence({code:'USER_BUBBLE_VERIFIED',replyIdentityReason:'MODERN_RESPONSE_ID'}).replyIdentityReason,undefined);
});
