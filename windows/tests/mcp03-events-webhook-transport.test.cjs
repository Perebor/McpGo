'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPinnedWebhookTransport}=require('../tools/mcp-events-webhook-transport.cjs');
const url='https://events.example.com/mcp-events/callback_fixture';
const request=()=>({url,headers:{'Content-Type':'application/json','webhook-id':'event-fixture','webhook-timestamp':'1780000000','webhook-signature':'v1,'+Buffer.alloc(32,7).toString('base64'),'X-MCP-Subscription-Id':'sub_fixture'},body:'{"eventId":"event-fixture"}'});
const good=[{address:'93.184.216.34',family:4}];
test('fixed callback allows exact HTTPS URL and pins a public IPv4 address without changing host or bytes',async()=>{
 let captured;
 const send=createPinnedWebhookTransport({approvedUrl:url,resolve:async host=>{assert.equal(host,'events.example.com');return good},post:async options=>{captured=options;return {status:200,body:{challenge:'fixture'}}}});
 const input=request();assert.deepEqual(await send(input),{status:200,body:{challenge:'fixture'}});
 assert.equal(captured.address,good[0].address);assert.equal(captured.url.href,url);
 assert.equal(captured.url.hostname,'events.example.com');assert.equal(captured.body,input.body);assert.deepEqual(captured.headers,input.headers);
});
test('refuses private, special, mixed, and non-IPv4 DNS before any network call',async()=>{
 for(const addresses of [[{address:'127.0.0.1',family:4}],[{address:'10.0.0.1',family:4}],[{address:'169.254.169.254',family:4}],[{address:'100.64.0.1',family:4}],[{address:'192.0.2.1',family:4}],[{address:'198.18.0.1',family:4}],[{address:'224.0.0.1',family:4}],[{address:'::ffff:127.0.0.1',family:6}],[good[0],{address:'172.16.0.1',family:4}],[]]){
  const send=createPinnedWebhookTransport({approvedUrl:url,resolve:async()=>addresses,post:async()=>assert.fail('network must not be called')});
  await assert.rejects(send(request()),/CALLBACK_ADDRESS_REJECTED/);
 }
});
test('rejects unapproved destinations, credentials, cleartext, port overrides and injected headers',async()=>{
 for(const bad of ['http://events.example.com/x','https://user:pass@events.example.com/x','https://events.example.com:8443/x','https://127.0.0.1/x','https://events.example.com/x#fragment','https://localhost/x'])
  assert.throws(()=>createPinnedWebhookTransport({approvedUrl:bad}),/CALLBACK_URL_REJECTED/);
 const send=createPinnedWebhookTransport({approvedUrl:url,resolve:async()=>assert.fail('must not resolve'),post:async()=>assert.fail('must not send')});
 await assert.rejects(send({...request(),url:url+'/other'}),/CALLBACK_URL_REJECTED/);
 await assert.rejects(send({...request(),headers:{...request().headers,Authorization:'Bearer fixture'}}),/CALLBACK_REQUEST_REJECTED/);
 await assert.rejects(send({...request(),body:'a'.repeat(262145)}),/CALLBACK_REQUEST_REJECTED/);
});
test('redirect is terminal and does not resolve or dispatch a second request',async()=>{
 let calls=0;
 const send=createPinnedWebhookTransport({approvedUrl:url,resolve:async()=>good,post:async()=>{calls++;return {status:302,body:{location:'http://127.0.0.1/'}}}});
 await assert.rejects(send(request()),/CALLBACK_REDIRECT_REJECTED/);
 assert.equal(calls,1);
});
test('timeout during DNS or transport is bounded and aborted, with no second dispatch',async()=>{
 let calls=0;
 const send=createPinnedWebhookTransport({approvedUrl:url,timeoutMs:30,resolve:async()=>new Promise(()=>{}),post:async()=>{calls++;return {status:200}}});
 await assert.rejects(send(request()),/CALLBACK_TIMEOUT/);assert.equal(calls,0);
 let signal;
 const stuck=createPinnedWebhookTransport({approvedUrl:url,timeoutMs:30,resolve:async()=>good,post:async o=>{signal=o.signal;calls++;return new Promise(()=>{})}});
 await assert.rejects(stuck(request()),/CALLBACK_TIMEOUT/);assert.equal(calls,1);assert.equal(signal.aborted,true);
 const controller=new AbortController();controller.abort();
 await assert.rejects(stuck({...request(),signal:controller.signal}),/CALLBACK_TIMEOUT/);assert.equal(calls,1);
});
test('DNS is checked for each request and a rebinding to private address is refused',async()=>{
 let resolves=0,posts=0;
 const send=createPinnedWebhookTransport({approvedUrl:url,resolve:async()=>++resolves===1?good:[{address:'192.168.1.1',family:4}],post:async()=>{posts++;return {status:202}}});
 assert.equal((await send(request())).status,202);
 await assert.rejects(send(request()),/CALLBACK_ADDRESS_REJECTED/);assert.equal(posts,1);
});
