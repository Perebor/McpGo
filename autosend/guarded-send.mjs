import {chatGPTConversationKey} from '../playwright/chatgpt-url.mjs';
/**
 * Page-scoped guarded Send. The last safety check and one Send click happen
 * synchronously in ONE browser_evaluate invocation, under the proxy's shared
 * Chrome lock. The proxy claims x-mcpgo-action-id before dispatch.
 *
 * The function source is serialized rather than evaluated by McpGo itself.
 */
export const SAFE_EDITORS=new Set([
 '#prompt-textarea','[contenteditable="true"][role="textbox"]'
]);
export const SAFE_SENDS=new Set([
 '[data-testid="send-button"]',
 'button[aria-label="Send prompt"]',
 'button[aria-label="Send message"]',
 'button[aria-label="Send"]',
 'button[aria-label="Отправить"]',
 'button[aria-label="Отправить сообщение"]'
]);

// Shared, serializable DOM reader. Only explicit native role and ID metadata
// can authorize next-task mode; never infer authorship from text or styling.
// The last virtualized turn must itself contain the completed assistant reply.
export function readReplyIdentity(doc,visible){
 const attr=(e,k)=>e?.getAttribute?.(k)||'';
 const oldId=e=>attr(e,'data-message-id')||attr(e?.closest?.('[data-message-id]'),'data-message-id');
 const uuid=x=>/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(x);
 const text=e=>(e?.innerText||e?.textContent||'').trim();
 const list=(e,s)=>[...e.querySelectorAll(s)];
 const legacy=list(doc,'[data-message-author-role="user"]');
 const bubbles=list(doc,'[class~="bg-user-message"]');
 const testids=list(doc,'[data-testid="user-message"]');
 const users=legacy.length?legacy:bubbles.length?bubbles:testids;
 const assistants=list(doc,'[data-message-author-role="assistant"]');
 const oldAssistant=assistants.filter(visible).at(-1),oldUser=users.at(-1);
 const oldAfter=!!(oldAssistant&&oldUser&&(oldAssistant.compareDocumentPosition?.(oldUser)&2));
 const result={users,assistantCount:assistants.length,modernTurnCount:0,lastUserId:oldId(oldUser)||null,
  latestAssistantAfterUser:oldAfter,latestAssistantId:oldId(oldAssistant),
  replyIdentityReason:oldAfter?'IDENTIFIED':'LEGACY_ORDER_UNVERIFIED',
  latestAssistantTail:oldAfter?text(oldAssistant).slice(-2000):'',responseText:text(oldAssistant)};
 const turns=list(doc,'[data-virtualized-turn]');
 if(!turns.length)return result;
 // Do not fall back to a stale legacy reply if the newest modern turn is
 // incomplete, missing, ambiguous or has no verified identity.
 result.latestAssistantAfterUser=false;result.latestAssistantId='';result.latestAssistantTail='';
 result.modernTurnCount=turns.length;
 // Diagnostic-only reason for the last turn; the acceptance predicates below are unchanged.
 result.replyIdentityReason='MODERN_TURN_AMBIGUOUS';
 const reject=(turn,reason)=>{if(turn===turns.at(-1))result.replyIdentityReason=reason;};
 const units=[],valid=[];
 for(const turn of turns){
  const keys=list(turn,'[data-turn-key]'),roles=list(turn,'[data-conversation-role]');
  const uh=roles.filter(e=>attr(e,'data-conversation-role')==='user');
  const ah=roles.filter(e=>attr(e,'data-conversation-role')==='assistant');
  const user=uh[0]?.nextElementSibling,uid=attr(user,'data-chatgpt-search-message-ids');
  if(keys.length!==1||uh.length!==1||!user||!uuid(uid)||attr(keys[0],'data-turn-key')!==uid||!keys[0].contains(user)||!visible(user)){reject(turn,'MODERN_USER_IDENTITY');continue;}
  const ub=list(user,'[data-user-message-bubble]');
  if(ub.length>1){reject(turn,'MODERN_USER_BUBBLES');continue;}
  units.push({turn,user,uid,textNode:ub[0]||user});
  if(ah.length!==1||roles.length!==2){reject(turn,'MODERN_ASSISTANT_ROLES');continue;}
  const head=ah[0],group=head.parentElement,body=head.nextElementSibling;
  if(!body||!group||!keys[0].contains(body)||!visible(body)||
    list(group,'[data-response-body]').length!==1||list(group,'[data-response-body]')[0]!==body||
    !(head.compareDocumentPosition?.(uh[0])&2)){reject(turn,'MODERN_RESPONSE_BODY');continue;}
  const parts=list(body,'[data-dil-response]'),last=parts.at(-1),aid=attr(last,'data-dil-message-id');
  const ids=attr(group,'data-chatgpt-search-message-ids').split(/[,\s]+/).filter(Boolean);
  if(!parts.length||!visible(last)||!uuid(aid)||!ids.length||ids.some(x=>!uuid(x))||
    !ids.includes(aid)||aid===uid){reject(turn,'MODERN_RESPONSE_ID');continue;}
  const states=list(keys[0],'[data-talvt-turn-state]');
  if(states.length!==1||attr(states[0],'data-talvt-turn-state')!=='complete'||!states[0].contains(body)){reject(turn,'MODERN_TURN_STATE');continue;}
  valid.push({turn,uid,aid,body});
 }
 const latest=units.at(-1);
 // Preserve explicit user bubbles as the legacy fallback for receipt evidence,
 // but do not infer IDs for a newer unrecognized or unloaded turn.
 if(latest?.turn===turns.at(-1)&&new Set(units.map(u=>u.uid)).size===units.length){
  result.users=units.map(u=>u.textNode);result.lastUserId=latest.uid;
 }else result.lastUserId=null;
 const answer=valid.at(-1);
 result.assistantCount=valid.length;
 if(answer?.turn===turns.at(-1)&&latest?.turn===answer.turn&&result.lastUserId===answer.uid&&
    valid.filter(a=>a.aid===answer.aid).length===1){
  result.latestAssistantAfterUser=true;result.latestAssistantId=answer.aid;result.replyIdentityReason='IDENTIFIED';
  result.responseText=text(answer.body);result.latestAssistantTail=result.responseText.slice(-2000);
 }
 return result;
}
export function guardedClickInPage(cfg,readIdentity=readReplyIdentity) {
 const refuse=code=>({status:'refused',code});
 const normalize=s=>String(s||'').replace(/[\u200b-\u200d\ufeff]/g,'')
   .replace(/\s+/g,' ').trim();
 const visible=e=>!!e&&e.getClientRects().length>0&&
   !e.closest?.('[inert]') &&
   (!e.ownerDocument?.defaultView?.getComputedStyle ||
    (e.ownerDocument.defaultView.getComputedStyle(e).visibility!=='hidden' &&
     e.ownerDocument.defaultView.getComputedStyle(e).display!=='none'));
 const current=location.origin+location.pathname.replace(/\/$/,'');
 const project=current.match(/^https:\/\/chatgpt\.com\/g\/g-p-([0-9a-f]{32})(?:-[a-z0-9-]{1,160})?\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i);
 const direct=current.match(/^https:\/\/chatgpt\.com\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i);
 const currentKey=project?'project:'+project[1].toLowerCase()+':'+project[2].toLowerCase():
   direct?'direct:'+direct[1].toLowerCase():null;
 if(!currentKey||currentKey!==cfg.conversationKey)return refuse('WRONG_CONVERSATION');
 if(document.readyState!=='complete')return refuse('PAGE_NOT_READY');
 const edits=[...document.querySelectorAll(cfg.editorSelector)].filter(visible);
 if(edits.length!==1)return refuse('EDITOR_NOT_UNIQUE');
 if(normalize(edits[0].innerText||edits[0].textContent)!==normalize(cfg.message))
   return refuse('EDITOR_TEXT_CHANGED');
 const stop=[...document.querySelectorAll(
   '[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="Stop streaming"],button[aria-label="Stop response"],button[aria-label="Stop"],button[aria-label="Остановить генерацию"],button[aria-label="Остановить"]'
 )].some(visible);
 const streaming=[...document.querySelectorAll('[data-testid="streaming-indicator"],[data-is-streaming="true"]')].some(visible);
 // A fresh server COMPLETE permits a stale Stop button, but only after the
 // guarded, same-tab, last-moment probe below has succeeded.
 if((stop||streaming)&&!cfg.serverConfirmedComplete)return refuse('GENERATION_ACTIVE');
 if(cfg.streamSequence!==null&&cfg.streamSequence!==undefined&&
    window.__mcpgoAutoSendStream?.sequence!==cfg.streamSequence)
   return refuse('STREAM_PROGRESS');
 const observation=window.__mcpgoAutoSendObserver;
 // DOM re-renders are not proof that the assistant is working. For a live
 // dispatch the fresh, same-tab COMPLETE server probe plus stream sequence
 // take precedence; offline/uncertain dispatches keep the strict DOM guard.
 if(!cfg.serverConfirmedComplete && cfg.assistantRevision!==null &&
    observation?.revision!==cfg.assistantRevision)
   return refuse('ASSISTANT_CHANGED');
 const identity=readIdentity(document,visible);
 const count=identity.users.length;
 if(cfg.nextTaskAnchor&&(!identity.latestAssistantAfterUser||
    identity.latestAssistantId!==cfg.nextTaskAnchor.assistantId||
    identity.lastUserId!==cfg.nextTaskAnchor.userId||
    identity.latestAssistantTail!==cfg.nextTaskAnchor.tail))
  return refuse('ASSISTANT_CHANGED');
 if(count!==cfg.baselineUserCount)return refuse('USER_MESSAGES_CHANGED');
 const buttons=[...document.querySelectorAll(
   '[data-testid="send-button"],button[aria-label="Send prompt"],button[aria-label="Send message"],button[aria-label="Send"],button[aria-label="Отправить"],button[aria-label="Отправить сообщение"]'
 )].filter(visible);
 if(buttons.length!==1||!buttons[0].matches?.(cfg.sendSelector))
   return refuse('SEND_NOT_UNIQUE');
 const send=buttons[0];
 if(send.disabled||send.getAttribute?.('aria-disabled')==='true')
   return refuse('SEND_DISABLED');
 const sent=window.__mcpgoAutoSendClickedIds||
   (window.__mcpgoAutoSendClickedIds=new Set());
 if(sent.has(cfg.actionId))return refuse('DUPLICATE_ACTION');
 sent.add(cfg.actionId);
 // The one and only mutating step. A lost response must NOT replay this.
 send.click();
 return {status:'clicked',code:'CLICK_DISPATCHED'};
}

export function buildGuardedClick({url,message,editorSelector,sendSelector,
                                   baselineUserCount,assistantRevision,actionId,
                                   requireStreamStatus=false,streamSequence=null,nextTaskAnchor=null}) {
 const conversationKey=chatGPTConversationKey(url);
 if(!conversationKey)throw Error('INVALID_GUARDED_CHAT_URL');
 if(typeof message!=='string'||!message.trim()||message.length>8000)
  throw Error('INVALID_GUARDED_MESSAGE');
 if(!SAFE_EDITORS.has(editorSelector)||!SAFE_SENDS.has(sendSelector))
  throw Error('UNTRUSTED_CHAT_SELECTOR');
 if(!Number.isInteger(baselineUserCount)||baselineUserCount<0)
  throw Error('INVALID_GUARDED_BASELINE');
 if(typeof actionId!=='string'||!/^autosend:[a-f0-9-]{36}$/.test(actionId))
  throw Error('INVALID_GUARDED_ACTION_ID');
 const config={url,conversationKey,message:message.trim(),editorSelector,sendSelector,
   baselineUserCount,assistantRevision:Number.isInteger(assistantRevision)?assistantRevision:null,
   actionId,streamSequence:Number.isInteger(streamSequence)?streamSequence:null,
   serverConfirmedComplete:false};
 if(nextTaskAnchor){
  const validId=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(x);
  if(!validId(nextTaskAnchor.assistantId)||!validId(nextTaskAnchor.userId)||
     typeof nextTaskAnchor.tail!=='string'||nextTaskAnchor.tail.length>2000)
   throw Error('INVALID_NEXT_TASK_ANCHOR');
  config.nextTaskAnchor={assistantId:nextTaskAnchor.assistantId,userId:nextTaskAnchor.userId,tail:nextTaskAnchor.tail};
 }
 // Offline simulations do not have the private ChatGPT endpoint. The real
 // delivery path uses this verification and refuses uncertain status.
 if(!requireStreamStatus)
  return '() => ('+guardedClickInPage.toString()+')('+JSON.stringify(config)+',('+readReplyIdentity.toString()+'))';
 return 'async () => {const cfg='+JSON.stringify(config)+';'+
  'const id=cfg.url.slice(-36);let response;'+
  'try{const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),3500);'+
  'try{const res=await fetch("/backend-api/conversation/"+encodeURIComponent(id)+"/stream_status",'+
  '{credentials:"same-origin",cache:"no-store",signal:ctl.signal});'+
  'if(!res.ok)return {status:"refused",code:"STREAM_STATUS_UNAVAILABLE"};'+
  'response=await res.json();}finally{clearTimeout(timer);}}'+
  'catch{return {status:"refused",code:"STREAM_STATUS_UNAVAILABLE"};}'+
  'if(response?.status!=="COMPLETE")return {status:"refused",code:"GENERATION_ACTIVE"};'+
  'const stream=window.__mcpgoAutoSendStream;'+
  'if(stream?.active&&Date.now()-Number(stream.lastEventAt||0)<5000)'+
  'return {status:"refused",code:"STREAM_PROGRESS"};'+
  'cfg.serverConfirmedComplete=true;return ('+guardedClickInPage.toString()+')(cfg,('+readReplyIdentity.toString()+')); }';

}
export function parseGuardedResult(text,parsePageResult) {
 const result=parsePageResult(text);
 if(result?.status==='clicked'&&result.code==='CLICK_DISPATCHED')
   return {clicked:true,code:result.code};
 if(result?.status==='refused'&&typeof result.code==='string'&&/^[A-Z_]+$/.test(result.code))
   return {clicked:false,refused:true,code:result.code};
 throw Error('GUARDED_CLICK_OUTCOME_UNCERTAIN');
}
