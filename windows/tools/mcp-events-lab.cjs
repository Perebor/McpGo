'use strict';
// Deliberately isolated protocol lab: no production endpoint, remote callback,
// real account credentials, AutoSend, or model invocation. Outbound transport
// is an injected fixture. Do not mount this module in a live MCP server.
const {DatabaseSync}=require('node:sqlite');
const crypto=require('node:crypto'),http=require('node:http');
const EVENT='mcpgo.lab.task.ready',QUEUE='MCP-03-FIXTURE',CALLBACK='https://fixture.invalid/mcp-events/callback';
const VERSION='2026-07-28',DEFAULT_TTL=600000,MAX_TTL=3600000;
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const eq=(a,b)=>{if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y)};
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>keys.includes(k));
const validId=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(x);
function parseSecret(s){
 if(typeof s!=='string'||!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(s)||s.length>100)return null;
 const b=Buffer.from(s.slice(6),'base64');return b.length>=24&&b.length<=64&&b.toString('base64')===s.slice(6)?b:null;
}
function makeRequest(id,secret,body,webhookId,now){
 const text=JSON.stringify(body),timestamp=String(Math.floor(now/1000));
 const signature=crypto.createHmac('sha256',parseSecret(secret)).update(webhookId+'.'+timestamp+'.'+text).digest('base64');
 return {url:CALLBACK,headers:{'Content-Type':'application/json','webhook-id':webhookId,'webhook-timestamp':timestamp,'webhook-signature':'v1,'+signature,'X-MCP-Subscription-Id':id},body:text};
}
function createLab({db,token,transport,clock=Date.now,transportTimeoutMs=10000}={}){
 if(typeof db!=='string'||typeof token!=='string'||!/^test-only-[a-zA-Z0-9_-]{8,100}$/.test(token)||typeof transport!=='function')throw Error('FIXTURE_CONFIG_REQUIRED');
 if(!Number.isSafeInteger(transportTimeoutMs)||transportTimeoutMs<1||transportTimeoutMs>10000)throw Error('INVALID_TRANSPORT_TIMEOUT');
 const sendBounded=async request=>{
  const controller=new AbortController();let timer;
  try{return await Promise.race([Promise.resolve().then(()=>transport({...request,signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('FIXTURE_TRANSPORT_TIMEOUT'))},transportTimeoutMs)})])}
  finally{clearTimeout(timer)}
 };
 const store=new DatabaseSync(db);store.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
 store.exec('CREATE TABLE IF NOT EXISTS subscription (id TEXT PRIMARY KEY, secret TEXT NOT NULL, expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS event (id TEXT PRIMARY KEY, subscription TEXT NOT NULL, state TEXT NOT NULL, execution TEXT NOT NULL DEFAULT \'NOT_VERIFIED\');');
 // One fixed synthetic principal. The database is a fixture, not a credential vault.
 const sid='sub_'+hash(JSON.stringify(['fixture-owner',CALLBACK,EVENT,{queue_id:QUEUE}]));
 let tail=Promise.resolve(),closed=false;
 const serialize=fn=>{const task=tail.then(fn,fn);tail=task.catch(()=>{});return task};
 const active=()=>store.prepare('SELECT * FROM subscription WHERE id=? AND expires>?').get(sid,clock());
 const lookup=id=>store.prepare('SELECT * FROM event WHERE id=?').get(id);
 const publicStatus=row=>row?{status:row.state,execution:row.execution,subscriptionId:row.subscription}:{status:'NOT_FOUND',execution:'NOT_VERIFIED'};
 const bad=(code,message,data)=>{throw Object.assign(Error(message),{rpcCode:code,data})};
 function validate(p,subscribe){
  if(!exact(p,subscribe?['name','arguments','delivery','cursor','ttlMs']:['name','arguments','delivery','cursor'])||
    p.name!==EVENT||!exact(p.arguments,['queue_id'])||p.arguments.queue_id!==QUEUE||
    !exact(p.delivery,subscribe?['mode','url','secret']:['mode','url'])||p.delivery.mode!=='webhook'||p.delivery.url!==CALLBACK||
    (p.cursor!==undefined&&p.cursor!==null))bad(-32602,'Invalid fixture subscription');
  if(subscribe&&!parseSecret(p.delivery.secret))bad(-32602,'Invalid fixture signing secret');
  if(subscribe&&p.ttlMs!==undefined&&p.ttlMs!==null&&(!Number.isSafeInteger(p.ttlMs)||p.ttlMs<=0))bad(-32602,'Invalid ttlMs');
 }
 const definition=()=>({name:EVENT,description:'A synthetic MCP-03 test task is ready. No user or project data.',delivery:['webhook'],inputSchema:{type:'object',properties:{queue_id:{type:'string',const:QUEUE}},required:['queue_id'],additionalProperties:false},payloadSchema:{type:'object',properties:{queue_id:{type:'string',const:QUEUE},task_id:{type:'string'}},required:['queue_id','task_id'],additionalProperties:false}});
 async function rpc(auth,req){
  const id=req?.id??null;const result=value=>({jsonrpc:'2.0',id,result:value});
  const error=(code,message,data)=>({jsonrpc:'2.0',id,error:{code,message,...(data?{data}:{})}});
  if(!eq(auth,token))return error(-32001,'Unauthorized');
  if(!exact(req,['jsonrpc','id','method','params'])||req.jsonrpc!=='2.0'||!['string','number'].includes(typeof req.id)||typeof req.method!=='string')return error(-32600,'Invalid request');
  try{
   const p=req.params??{};
   if(req.method==='server/discover')return result({resultType:'complete',supportedVersions:[VERSION],capabilities:{events:{}}});
   if(req.method==='events/list')return result({events:[definition()]});
   if(req.method==='events/subscribe')return await serialize(async()=>{
    validate(p,true);
    const secret=p.delivery.secret,prior=active();
    if(!prior||prior.secret!==secret){
     const challenge=crypto.randomBytes(24).toString('base64url'),wid='verify_'+crypto.randomUUID();
     const request=makeRequest(sid,secret,{type:'verification',challenge},wid,clock());
     let response;try{response=await sendBounded(request)}catch{bad(-32015,'Callback verification failed',{reason:'timeout'})}
     if(!Number.isInteger(response?.status)||response.status<200||response.status>=300||!eq(response.body?.challenge,challenge))bad(-32015,'Callback verification failed',{reason:'challenge_failed'});
    }
    const ttl=Math.min(p.ttlMs??DEFAULT_TTL,MAX_TTL),expires=clock()+ttl;
    store.prepare('INSERT INTO subscription(id,secret,expires) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret,expires=excluded.expires').run(sid,secret,expires);
    return result({id:sid,refreshBefore:new Date(expires).toISOString(),cursor:null,truncated:false});
   });
   if(req.method==='events/unsubscribe')return await serialize(()=>{
    validate(p,false);store.prepare('DELETE FROM subscription WHERE id=?').run(sid);return result({});
   });
   return error(-32601,'Method not found');
  }catch(e){return error(e.rpcCode||-32603,e.rpcCode?e.message:'Fixture storage error',e.data)}
 }

 async function emit(input){
  if(!exact(input,['queue_id','eventId'])||input.queue_id!==QUEUE)return {status:'FILTERED'};
  const id=input.eventId;if(!validId(id))return {status:'REJECTED'};
  const previous=lookup(id);if(previous)return publicStatus(previous);
  const sub=active();if(!sub)return {status:'NO_SUBSCRIPTION'};
  // Durable unique reservation BEFORE transport. Uncertain outcome is never replayed.
  const claim=store.prepare('INSERT OR IGNORE INTO event(id,subscription,state) VALUES (?,?,?)').run(id,sub.id,'UNKNOWN');
  if(claim.changes!==1)return publicStatus(lookup(id));
  const body={eventId:id,name:EVENT,timestamp:new Date(clock()).toISOString(),data:{queue_id:QUEUE,task_id:id},cursor:null};
  let r;try{r=await sendBounded(makeRequest(sub.id,sub.secret,body,id,clock()))}catch{return publicStatus(lookup(id))}
  const status=Number.isInteger(r?.status)&&r.status>=200&&r.status<300?'ACCEPTED':([410,413].includes(r?.status)?'REJECTED':'UNKNOWN');
  if(status!=='UNKNOWN')store.prepare('UPDATE event SET state=? WHERE id=? AND state=?').run(status,id,'UNKNOWN');
  if(r?.status===410)store.prepare('DELETE FROM subscription WHERE id=? AND secret=? AND expires=?').run(sub.id,sub.secret,sub.expires);
  return publicStatus(lookup(id));
 }
 function recordFixtureResult(p){
  if(!exact(p,['eventId','subscriptionId','result'])||!validId(p.eventId)||p.subscriptionId!==sid||p.result!=='PASS')return {status:'REJECTED'};
  const row=lookup(p.eventId);if(!row||row.subscription!==p.subscriptionId||row.state!=='ACCEPTED')return {status:'REJECTED'};
  store.prepare("UPDATE event SET execution='FIXTURE_ONLY' WHERE id=? AND state='ACCEPTED'").run(p.eventId);
  return {status:'FIXTURE_RESULT_RECORDED'};
 }
 // Real HTTP JSON-RPC endpoint: ephemeral loopback only, synthetic bearer.
 // No emit or receipt HTTP tool is exposed.
 async function listen(){
  if(closed)throw Error('FIXTURE_CLOSED');
  const server=http.createServer(async(req,res)=>{
   const send=(code,obj)=>{if(!res.destroyed){res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj))}};
   if(req.url!=='/mcp'||req.method!=='POST'){send(404,{error:'Not found'});return}
   if(!eq(req.headers.authorization,'Bearer '+token)){send(401,{error:'Unauthorized'});return}
   if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')){send(415,{error:'Unsupported media'});return}
   let bytes=0,chunks=[];
   try{
    for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){send(413,{error:'Request too large'});req.destroy();return}chunks.push(chunk)}
    let input;try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{send(400,{error:'Invalid JSON'});return}
    send(200,await rpc(token,input));
   }catch{send(400,{error:'Invalid request'})}
  });
  server.requestTimeout=5000;server.headersTimeout=5000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
  return {url:'http://127.0.0.1:'+server.address().port+'/mcp',close:()=>new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()))};
 }
 return {rpc,emit,status:id=>publicStatus(lookup(id)),recordFixtureResult,listen,close(){if(!closed){closed=true;store.close()}}};
}
module.exports={createLab,EVENT,QUEUE,CALLBACK};
