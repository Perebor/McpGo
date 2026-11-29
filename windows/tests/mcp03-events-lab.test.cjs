'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {createLab,EVENT,QUEUE,CALLBACK}=require('../tools/mcp-events-lab.cjs');
const secret='whsec_'+Buffer.alloc(32,7).toString('base64');
const token='test-only-'+crypto.randomUUID();
const sub=()=>({name:EVENT,arguments:{queue_id:QUEUE},delivery:{mode:'webhook',url:CALLBACK,secret},cursor:null});
function harness(t,{respond,clock,verify,transportTimeoutMs}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-events-fixture-')),db=path.join(root,'lab.sqlite');let requests=[],closed=false;
 const transport=async req=>{
  requests.push(req);
  assert.equal(req.url,CALLBACK);
  const ts=req.headers['webhook-timestamp'],id=req.headers['webhook-id'];
  assert.equal(req.headers['webhook-signature'],'v1,'+crypto.createHmac('sha256',Buffer.alloc(32,7)).update(id+'.'+ts+'.'+req.body).digest('base64'));
  const b=JSON.parse(req.body);
  if(b.type==='verification')return verify?verify(b):{status:200,body:{challenge:b.challenge}};
  return respond?respond(b,req):{status:202};
 };
 const make=()=>createLab({db,token,transport,clock,transportTimeoutMs});let lab=make();
 t.after(()=>{if(!closed)lab.close();fs.rmSync(root,{recursive:true,force:true})});
 return {get lab(){return lab},requests,async rpc(method,params={},auth=token){return lab.rpc(auth,{jsonrpc:'2.0',id:1,method,params})},restart(){lab.close();lab=make()},close(){lab.close();closed=true}};
}
test('authenticated discover/list advertise only a synthetic event; reject wrong token and methods',async t=>{
 const h=harness(t);
 assert.equal((await h.rpc('server/discover')).result.supportedVersions[0],'2026-07-28');
 assert.deepEqual((await h.rpc('server/discover')).result.capabilities.events,{});
 assert.equal((await h.rpc('events/list')).result.events[0].name,EVENT);
 assert.equal((await h.rpc('events/list',{},'wrong')).error.code,-32001);
 assert.equal((await h.rpc('tools/call',{name:'shell'})).error.code,-32601);
});
test('subscription identity is stable across restart and refresh; filters and destinations are fixed',async t=>{
 const h=harness(t);
 const a=await h.rpc('events/subscribe',sub());assert.ok(a.result.id);
 const b=await h.rpc('events/subscribe',sub());assert.equal(a.result.id,b.result.id);
 h.restart();const c=await h.rpc('events/subscribe',sub());assert.equal(a.result.id,c.result.id);
 assert.equal((await h.rpc('events/subscribe',{...sub(),arguments:{queue_id:'TD'}})).error.code,-32602);
 assert.equal((await h.rpc('events/subscribe',{...sub(),delivery:{...sub().delivery,url:'https://127.0.0.1/'}})).error.code,-32602);
 assert.equal((await h.rpc('events/subscribe',{...sub(),delivery:{...sub().delivery,secret:'whsec_invalid'}})).error.code,-32602);
 assert.ok(h.requests.every(r=>JSON.parse(r.body).type==='verification'));
});
test('signed acceptance is not execution; duplicate delivery and restart never resubmit; receipt checks exact identity',async t=>{
 const h=harness(t);const id=(await h.rpc('events/subscribe',sub())).result.id;
 const event='fixture-event-1';const first=await h.lab.emit({queue_id:QUEUE,eventId:event});
 assert.equal(first.status,'ACCEPTED');assert.equal(h.lab.status(event).status,'ACCEPTED');
 assert.equal(h.lab.status(event).execution,'NOT_VERIFIED');
 assert.equal(h.lab.recordFixtureResult({eventId:event,subscriptionId:'wrong',result:'PASS'}).status,'REJECTED');
 h.restart();assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:event})).status,'ACCEPTED');
 assert.equal(h.requests.filter(r=>JSON.parse(r.body).eventId===event).length,1);
 assert.equal(h.lab.recordFixtureResult({eventId:event,subscriptionId:id,result:'PASS'}).status,'FIXTURE_RESULT_RECORDED');
 assert.equal(h.lab.status(event).execution,'FIXTURE_ONLY');
 assert.equal(h.lab.recordFixtureResult({eventId:event,subscriptionId:id,result:'PASS'}).status,'FIXTURE_RESULT_RECORDED');
});
test('filter mismatch and unsubscribe stop all delivery; expiry is enforced',async t=>{
 let now=Date.now();const h=harness(t,{clock:()=>now});await h.rpc('events/subscribe',{...sub(),ttlMs:1000});
 assert.equal((await h.lab.emit({queue_id:'OTHER',eventId:'x'})).status,'FILTERED');
 now+=1001;assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'expired'})).status,'NO_SUBSCRIPTION');
 await h.rpc('events/subscribe',sub());const p=sub();delete p.delivery.secret;
 assert.deepEqual((await h.rpc('events/unsubscribe',p)).result,{});
 assert.deepEqual((await h.rpc('events/unsubscribe',p)).result,{});
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'after'})).status,'NO_SUBSCRIPTION');
});
test('unknown outcome survives restart and cannot replay; terminal rejection is not accepted',async t=>{
 const h=harness(t,{respond:b=>{if(b.eventId==='unknown')throw Error('fixture disconnect');return {status:410}}});
 await h.rpc('events/subscribe',sub());
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'unknown'})).status,'UNKNOWN');h.restart();
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'unknown'})).status,'UNKNOWN');
 assert.equal(h.requests.filter(r=>JSON.parse(r.body).eventId==='unknown').length,1);
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'gone'})).status,'REJECTED');
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'gone'})).status,'REJECTED');
});
test('parallel emit reserves event exactly once before transport',async t=>{
 let release,entered;const started=new Promise(r=>entered=r);
 const h=harness(t,{respond:async()=>{entered();await new Promise(r=>release=r);return {status:202}}});await h.rpc('events/subscribe',sub());
 const input={queue_id:QUEUE,eventId:'parallel'},pending=h.lab.emit(input);await started;
 assert.equal((await h.lab.emit(input)).status,'UNKNOWN');
 release();assert.equal((await pending).status,'ACCEPTED');
 assert.equal(h.requests.filter(r=>JSON.parse(r.body).eventId==='parallel').length,1);
});
test('real loopback HTTP lifecycle authenticates, refuses unregistered routes and never exposes emission',async t=>{
 const h=harness(t),server=await h.lab.listen();
 t.after(()=>server.close());
 const rpc=async(method,params={},auth=token)=>fetch(server.url,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:42,method,params})});
 assert.ok(server.url.startsWith('http://127.0.0.1:'));
 assert.equal((await rpc('events/list',{},'wrong')).status,401);
 const d=await (await rpc('server/discover')).json();assert.deepEqual(d.result.capabilities.events,{});
 const a=await (await rpc('events/subscribe',sub())).json();assert.ok(a.result.id);
 assert.equal((await (await rpc('events/emit',{queue_id:QUEUE,eventId:'unauthorized'})).json()).error.code,-32601);
 assert.equal(h.lab.status('unauthorized').status,'NOT_FOUND');
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'http-fixture'})).status,'ACCEPTED');
 const u=sub();delete u.delivery.secret;
 assert.deepEqual((await (await rpc('events/unsubscribe',u)).json()).result,{});
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'not-after-unsubscribe'})).status,'NO_SUBSCRIPTION');
});
test('wrong callback challenge refuses subscription and never sends data',async t=>{
 const h=harness(t,{verify:()=>({status:200,body:{challenge:'wrong'}})});
 const r=await h.rpc('events/subscribe',sub());assert.equal(r.error.code,-32015);
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'no-challenge'})).status,'NO_SUBSCRIPTION');
 assert.equal(h.requests.length,1);
});
test('bounded fixture callback timeout stays UNKNOWN and cannot retry',async t=>{
 const h=harness(t,{transportTimeoutMs:30,respond:()=>new Promise(()=>{})});
 await h.rpc('events/subscribe',sub());
 const before=Date.now();assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'timeout'})).status,'UNKNOWN');
 assert.ok(Date.now()-before<1000);
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'timeout'})).status,'UNKNOWN');
 assert.equal(h.requests.filter(r=>JSON.parse(r.body).eventId==='timeout').length,1);
});
test('unsubscribe queued during verification cannot resurrect the subscription',async t=>{
 let release,entered;const started=new Promise(r=>entered=r);
 const h=harness(t,{verify:async b=>{entered();await new Promise(r=>release=r);return {status:200,body:{challenge:b.challenge}}}});
 const pending=h.rpc('events/subscribe',sub());await started;
 const u=sub();delete u.delivery.secret;const cancel=h.rpc('events/unsubscribe',u);
 release();assert.ok((await pending).result.id);assert.deepEqual((await cancel).result,{});
 assert.equal((await h.lab.emit({queue_id:QUEUE,eventId:'cancelled'})).status,'NO_SUBSCRIPTION');
});
