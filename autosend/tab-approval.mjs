import {chatGPTConversationKey} from '../playwright/chatgpt-url.mjs';
/**
 * Process-local, task-scoped permission evidence for the dedicated AutoSend
 * Playwright Extension group. Nothing is restored automatically after restart.
 * An approved tab is learned only from an explicit read-only preview or an
 * exact verified outgoing delivery; it is never inferred from backend TCP.
 */
export class TabApproval {
 constructor(){this.ids=new Set()}
 has(id){return typeof id==='string'&&this.ids.has(id)}
 update(id,found){
  if(typeof id!=='string'||!id)return;
  if(found===true)this.ids.add(id);
  else this.ids.delete(id);
 }
 reset(){this.ids.clear()}
 get size(){return this.ids.size}
}
export function mayAutoObserve(task,approved){
 if(task?.smart_v2===true&&task?.smart_result_gate===true)
  return !!task.smart_v2_last_action&&approved===true;
 return true;
}
export function mayAutoDispatch(task,approved){
 if(task?.next_task_mode===true)return approved===true;
 if(task?.schedule_mode==='after_response'&&task?.smart_v2===true&&task?.smart_result_gate===true)
  return task.manual_once===true||approved===true;
 return true;
}

// A durable hint from a real owner preview, NOT a transferable permission.
// A different backend generation must never acquire tabs using old proof.
const GENERATION=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function nextTaskBindingScope(task){
 return task?.next_task_mode===true&&task.schedule_mode==='interval'&&!task.smart_v2&&
  typeof task.id==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(task.id)&&
  typeof task.url==='string'&&/-mcpgo\/c\//.test(task.url)&&chatGPTConversationKey(task.url)?.startsWith('project:')&&
  ['paused','scheduled'].includes(task.status)&&!task.verification&&!task.active_slot_id&&
  !task.manual_once&&!task.smart_v2_pending_action&&!task.force_remove_requested_at&&!task.handoff_archived_at;
}
function verifiedPreview(preview){return preview?.ready===true&&preview.chatFound===true&&preview.sendBlocked===true;}
export function createNextTaskBinding(task,generation,preview){
 if(!nextTaskBindingScope(task)||typeof generation!=='string'||!GENERATION.test(generation)||!verifiedPreview(preview))return null;
 return {version:1,task_id:task.id,url:task.url,generation};
}
export function canRevalidateNextTaskBinding(task,generation){
 if(!nextTaskBindingScope(task)||task.enabled!==true||task.status!=='scheduled'||typeof generation!=='string'||!GENERATION.test(generation))return false;
 const b=task.next_task_binding;
 return b?.version===1&&b.task_id===task.id&&b.url===task.url&&b.generation===generation;
}
export async function revalidateNextTaskBinding(task,{readGeneration,verify}){
 const gen=readGeneration();
 if(!canRevalidateNextTaskBinding(task,gen))return false;
 const binding=task.next_task_binding,revision=task.schedule_revision;
 try{
  const preview=await verify(task);
  return verifiedPreview(preview)&&task.next_task_binding===binding&&task.schedule_revision===revision&&
   readGeneration()===gen&&canRevalidateNextTaskBinding(task,gen);
 }catch{return false;}
}