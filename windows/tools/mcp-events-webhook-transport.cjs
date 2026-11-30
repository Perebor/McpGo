'use strict';
// Candidate outbound transport, deliberately not wired into the live McpGo
// server or the fixture. The exact URL must be independently approved.
const https=require('node:https'),dns=require('node:dns').promises,net=require('node:net');
const blocked=new net.BlockList();
for(const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])blocked.addSubnet(ip,prefix,'ipv4');
const publicAddress=a=>a?.family===4&&net.isIPv4(a.address)&&!blocked.check(a.address,'ipv4');
const headerNames=['Content-Type','webhook-id','webhook-timestamp','webhook-signature','X-MCP-Subscription-Id'];
function parseApproved(value){
 let u;try{u=new URL(value)}catch{throw Error('CALLBACK_URL_REJECTED')}
 if(typeof value!=='string'||value.length>2048||u.href!==value||u.protocol!=='https:'||u.port||u.username||u.password||u.hash||net.isIP(u.hostname)||!/^[a-z0-9][a-z0-9.-]*\.[a-z][a-z0-9-]*$/.test(u.hostname))throw Error('CALLBACK_URL_REJECTED');
 return u;
}
function checkedRequest(r){
 if(!r||typeof r.body!=='string'||Buffer.byteLength(r.body)>262144||!r.headers||typeof r.headers!=='object'||Object.keys(r.headers).length!==headerNames.length)throw Error('CALLBACK_REQUEST_REJECTED');
 for(const k of headerNames)if(!Object.hasOwn(r.headers,k)||typeof r.headers[k]!=='string'||r.headers[k].length>2048||/[\r\n\x00]/.test(r.headers[k]))throw Error('CALLBACK_REQUEST_REJECTED');
 if(r.headers['Content-Type']!=='application/json'||!/^[0-9]{1,16}$/.test(r.headers['webhook-timestamp'])||!/^[A-Za-z0-9_-]{1,200}$/.test(r.headers['webhook-id'])||!/^[A-Za-z0-9_-]{1,200}$/.test(r.headers['X-MCP-Subscription-Id'])||!/^v1,[A-Za-z0-9+/]+={0,2}( v1,[A-Za-z0-9+/]+={0,2})?$/.test(r.headers['webhook-signature']))throw Error('CALLBACK_REQUEST_REJECTED');
}
function pinnedPost({url,address,headers,body,signal}){
 return new Promise((resolve,reject)=>{
  const req=https.request({hostname:url.hostname,servername:url.hostname,port:443,path:url.pathname+url.search,method:'POST',family:4,autoSelectFamily:false,agent:false,rejectUnauthorized:true,lookup:(host,options,cb)=>{
   if(host!==url.hostname){cb(Error('CALLBACK_HOST_MISMATCH'));return}
   if(options.all)cb(null,[{address,family:4}]);else cb(null,address,4);
  },headers:{...headers,'Content-Length':Buffer.byteLength(body)},signal},res=>{
   const chunks=[];let size=0;
   res.on('data',chunk=>{size+=chunk.length;if(size>16384){res.destroy(Error('CALLBACK_RESPONSE_TOO_LARGE'));return}chunks.push(chunk)});
   res.on('error',()=>reject(Error('CALLBACK_RESPONSE_FAILED')));
   res.on('end',()=>{let value;try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{}resolve({status:res.statusCode,body:value})});
  });
  req.on('error',()=>reject(Error('CALLBACK_NETWORK_FAILED')));
  req.end(body);
 });
}
function createPinnedWebhookTransport({approvedUrl,resolve=host=>dns.lookup(host,{family:4,all:true,order:'verbatim'}),post=pinnedPost,timeoutMs=10000}={}){
 const approved=parseApproved(approvedUrl);
 if(typeof resolve!=='function'||typeof post!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw Error('CALLBACK_CONFIG_REJECTED');
 return async r=>{
  if(r?.url!==approved.href)throw Error('CALLBACK_URL_REJECTED');
  checkedRequest(r);
  const c=new AbortController(),external=r.signal;
  if(external?.aborted)throw Error('CALLBACK_TIMEOUT');
  let timer,onAbort;
  const timeout=new Promise((_,reject)=>{
   onAbort=()=>{c.abort();reject(Error('CALLBACK_TIMEOUT'))};
   timer=setTimeout(onAbort,timeoutMs);
   external?.addEventListener('abort',onAbort,{once:true});
  });
  try{
   return await Promise.race([timeout,(async()=>{
    let addresses;try{addresses=await resolve(approved.hostname)}catch{throw Error('CALLBACK_DNS_FAILED')}
    if(c.signal.aborted)throw Error('CALLBACK_TIMEOUT');
    if(!Array.isArray(addresses)||addresses.length<1||addresses.length>32||!addresses.every(publicAddress))throw Error('CALLBACK_ADDRESS_REJECTED');
    let response;try{response=await post({url:new URL(approved.href),address:addresses[0].address,headers:{...r.headers},body:r.body,signal:c.signal})}catch{throw Error('CALLBACK_NETWORK_FAILED')}
    if(c.signal.aborted)throw Error('CALLBACK_TIMEOUT');
    if(!Number.isInteger(response?.status)||response.status<100||response.status>599)throw Error('CALLBACK_RESPONSE_FAILED');
    if(response.status>=300&&response.status<400)throw Error('CALLBACK_REDIRECT_REJECTED');
    return response;
   })()]);
  }finally{clearTimeout(timer);external?.removeEventListener('abort',onAbort)}
 };
}
module.exports={createPinnedWebhookTransport};
