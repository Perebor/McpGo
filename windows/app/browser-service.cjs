'use strict';
// A versioned, bounded-lifetime AutoSend browser host. This module is not a
// browser permission authority: attach proves process ownership only. The
// scheduler still must obtain fresh exact-tab evidence before any Send.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const net=require('node:net');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HEX=/^[a-f0-9]{64}$/;
const NODE=process.platform==='win32'?'node.exe':'node';
const CLI='playwright/node_modules/@playwright/mcp/cli.js';
const MAX_BYTES=512*1024*1024;
function directory(p){
 const s=fs.lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink())throw Error('BUNDLE_UNSAFE_PATH');
}
function file(p){
 const s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.size>MAX_BYTES)throw Error('BUNDLE_UNSAFE_FILE');
 return s;
}
function ensureDirectory(p){
 fs.mkdirSync(p,{recursive:true,mode:0o700});directory(p);
}
function scan(root,relative,rows){
 const p=path.join(root,...relative.split('/').filter(Boolean));const s=fs.lstatSync(p);
 if(s.isSymbolicLink())throw Error('BUNDLE_UNSAFE_PATH');
 if(s.isDirectory()){
  for(const entry of fs.readdirSync(p).sort()){
   if(!entry||entry==='.'||entry==='..'||/[\\/]/.test(entry))throw Error('BUNDLE_UNSAFE_PATH');
   scan(root,relative?relative+'/'+entry:entry,rows);
  }
 }else{
  file(p);rows.push({name:relative,size:s.size,sha:sha(fs.readFileSync(p))});
  if(rows.length>20000)throw Error('BUNDLE_TOO_LARGE');
 }
}
function manifest(resourceRoot){
 directory(resourceRoot);
 directory(path.join(resourceRoot,'playwright'));
 const rows=[];scan(resourceRoot,'node',rows);scan(resourceRoot,'playwright/node_modules',rows);
 const source=fs.readFileSync(__filename);
 rows.push({name:'host.cjs',size:source.length,sha:sha(source)});
 rows.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
 if(rows.reduce((n,r)=>n+r.size,0)>MAX_BYTES||
    !rows.some(r=>r.name==='node/'+NODE)||!rows.some(r=>r.name===CLI))throw Error('BUNDLE_INVALID');
 return {rows,source,id:sha(JSON.stringify(rows))};
}
function verifyBundle(directoryName,rows){
 try{
  directory(directoryName);const actual=[];scan(directoryName,'',actual);
  actual.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  if(JSON.stringify(actual)!==JSON.stringify(rows))throw Error('drift');
 }catch{throw Error('BUNDLE_INTEGRITY');}
}
function stageBrowserBundle({resourceRoot,userData}){
 if(!path.isAbsolute(resourceRoot)||!path.isAbsolute(userData))throw Error('BUNDLE_UNSAFE_PATH');
 directory(userData);
 const m=manifest(resourceRoot);
 const root=path.join(userData,'BrowserService');ensureDirectory(root);
 const versions=path.join(root,'versions');ensureDirectory(versions);
 const dest=path.join(versions,m.id);
 if(!fs.existsSync(dest)){
  const temporary=path.join(versions,'.stage-'+crypto.randomUUID());
  fs.mkdirSync(temporary,{mode:0o700});
  try{
   for(const r of m.rows){
    const target=path.join(temporary,...r.name.split('/'));ensureDirectory(path.dirname(target));
    if(r.name==='host.cjs')fs.writeFileSync(target,m.source,{flag:'wx',mode:0o600});
    else{
     const source=path.join(resourceRoot,...r.name.split('/'));
     file(source);fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);
     if(process.platform!=='win32'&&r.name==='node/'+NODE)fs.chmodSync(target,0o700);
    }
   }
   verifyBundle(temporary,m.rows);
   try{fs.renameSync(temporary,dest);}catch(e){if(!fs.existsSync(dest))throw e;verifyBundle(dest,m.rows);}
  }finally{if(fs.existsSync(temporary))fs.rmSync(temporary,{recursive:true,force:true});}
 }
 verifyBundle(dest,m.rows);
 return {id:m.id,directory:dest,executable:path.join(dest,'node',NODE),cli:path.join(dest,...CLI.split('/')),host:path.join(dest,'host.cjs')};
}
function validatedConfig(config){
 const {userData,token,args,environment={}}=config;
 if(typeof userData!=='string'||!path.isAbsolute(userData)||typeof token!=='string'||!/^[^\s\x00-\x1f]{16,2048}$/.test(token)||
    !Array.isArray(args)||args.length>48||args.some(a=>typeof a!=='string'||a.length>2048||/[\x00-\x1f]/.test(a)))throw Error('HOST_CONFIG_INVALID');
 const switches=new Set(['--extension','--background','--shared-browser-context','--block-service-workers','--no-webmcp']);
 const values=new Set(['--host','--port','--browser','--profile-dir-name','--caps','--output-dir','--timeout-navigation','--timeout-settle','--snapshot-mode']);
 const seen=new Map();
 for(let i=0;i<args.length;i++){
  const a=args[i];if(seen.has(a))throw Error('HOST_CONFIG_INVALID');
  if(switches.has(a))seen.set(a,true);
  else if(values.has(a)&&typeof args[i+1]==='string'&&!args[i+1].startsWith('--'))seen.set(a,args[++i]);
  else throw Error('HOST_CONFIG_INVALID');
 }
 const port=Number(seen.get('--port'));
 if(seen.get('--host')!=='127.0.0.1'||!Number.isInteger(port)||port<1024||port>65535||
    !['--extension','--background','--shared-browser-context'].every(k=>seen.get(k)===true))throw Error('HOST_CONFIG_INVALID');
 if(seen.has('--browser')&&!['chrome','msedge'].includes(seen.get('--browser')))throw Error('HOST_CONFIG_INVALID');
 if(seen.has('--profile-dir-name')&&!/^(Default|Profile \d+)$/.test(seen.get('--profile-dir-name')))throw Error('HOST_CONFIG_INVALID');
 if(seen.has('--caps')&&seen.get('--caps')!=='devtools')throw Error('HOST_CONFIG_INVALID');
 if(seen.has('--snapshot-mode')&&!['full','none'].includes(seen.get('--snapshot-mode')))throw Error('HOST_CONFIG_INVALID');
 if(seen.has('--output-dir')){
  const rel=path.relative(userData,seen.get('--output-dir'));
  if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('HOST_CONFIG_INVALID');
 }
 for(const k of ['--timeout-navigation','--timeout-settle'])if(seen.has(k)&&!/^\d{1,6}$/.test(seen.get(k)))throw Error('HOST_CONFIG_INVALID');
 const allowed=new Set(['PLAYWRIGHT_MCP_SESSION_NAME','PLAYWRIGHT_MCP_SESSION_COLOR','PLAYWRIGHT_MCP_REJECT_UNSAFE','PLAYWRIGHT_MCP_PING_TIMEOUT_MS']);
 if(!environment||typeof environment!=='object'||Array.isArray(environment)||environment.PLAYWRIGHT_MCP_SESSION_NAME!=='MCPGO AutoSend'||
    Object.entries(environment).some(([k,v])=>!allowed.has(k)||typeof v!=='string'||v.length>80||/[\x00-\x1f]/.test(v)))throw Error('HOST_CONFIG_INVALID');
 const leaseMs=config.leaseMs??120000,holdMs=config.holdMs??900000;
 if(!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>900000||!Number.isInteger(holdMs)||holdMs<leaseMs||holdMs>900000)throw Error('HOST_CONFIG_INVALID');
 return {userData:path.resolve(userData),token,args:[...args],environment:Object.fromEntries(Object.entries(environment).sort(([a],[b])=>a<b?-1:a>b?1:0)),port,leaseMs,holdMs};
}
function scope(profile){return sha(path.resolve(profile)[process.platform==='win32'?'toLowerCase':'toString']());}
function endpoint(profile){
 return process.platform==='win32'?'\\\\.\\pipe\\mcpgo-autosend-browser-'+scope(profile).slice(0,40):
  path.join(osTmp(),'mcpgo-browser-'+scope(profile).slice(0,32)+'.sock');
}
function osTmp(){return require('node:os').tmpdir();}
function authKey(config){return crypto.createHmac('sha256',config.token).update('mcpgo-browser-host-v1\0'+scope(config.userData)).digest();}
function identity(config,bundleId){
 if(!HEX.test(bundleId))throw Error('HOST_CONFIG_INVALID');
 return sha(JSON.stringify([bundleId,config.args,config.environment,config.leaseMs,config.holdMs]));
}
function mac(key,kind,parts){return crypto.createHmac('sha256',key).update(JSON.stringify([kind,...parts])).digest('hex');}
function validMac(value,expected){
 return typeof value==='string'&&HEX.test(value)&&crypto.timingSafeEqual(Buffer.from(value,'hex'),Buffer.from(expected,'hex'));
}
function probePort(port){
 return new Promise(resolve=>{
  const s=net.createConnection({host:'127.0.0.1',port});let done=false;
  const finish=v=>{if(done)return;done=true;s.destroy();resolve(v);};
  s.setTimeout(800,()=>finish('UNKNOWN'));
  s.once('connect',()=>finish('OPEN'));s.once('error',e=>finish(e.code==='ECONNREFUSED'?'FREE':'UNKNOWN'));
 });
}
function ownedListener(port,pid){
 if(process.platform!=='win32')return true; // portable fixture only; production is Windows.
 try{
  const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','netstat.exe');
  const output=execFileSync(exe,['-ano','-p','tcp'],{windowsHide:true,encoding:'utf8',timeout:5000,maxBuffer:2*1024*1024});
  return output.split(/\r?\n/).some(line=>{
   const a=line.trim().split(/\s+/);
   return a[0]==='TCP'&&a[1]==='127.0.0.1:'+port&&a[2]==='0.0.0.0:0'&&Number(a.at(-1))===pid;
  });
 }catch{return false;}
}
function generationFile(config){return path.join(config.userData,'AutoSend','browser-generation.json');}
function publishGeneration(config,generation,pid,leaseUntil=0){
 const target=generationFile(config);ensureDirectory(path.dirname(target));
 if(fs.existsSync(target))file(target);
 const temp=target+'.host-'+crypto.randomUUID();
 try{fs.writeFileSync(temp,JSON.stringify({version:1,generation,pid,managed:true,leaseUntil}),{flag:'wx',mode:0o600});fs.renameSync(temp,target);}
 finally{if(fs.existsSync(temp))fs.rmSync(temp,{force:true});}
}
function revokeGeneration(config,generation){
 try{const p=generationFile(config);file(p);const value=JSON.parse(fs.readFileSync(p,'utf8'));
  if(value.generation===generation)publishGeneration(config,crypto.randomUUID(),0);
 }catch{}
}
function generationMatches(config,generation,pid){
 try{const p=generationFile(config);file(p);const v=JSON.parse(fs.readFileSync(p,'utf8'));return v.version===1&&v.managed===true&&v.generation===generation&&v.pid===pid&&Number.isSafeInteger(v.leaseUntil)&&v.leaseUntil>Date.now();}catch{return false;}
}
// Bounded newline-delimited frames, one challenge and one action per connection.
function frames(socket,onFrame,onError){
 let buffer='';
 socket.setEncoding('utf8');socket.setTimeout(4000,()=>socket.destroy());
 socket.on('data',chunk=>{
  buffer+=chunk;
  if(buffer.length>8192){onError();socket.destroy();return;}
  let i;while((i=buffer.indexOf('\n'))>=0){
   const line=buffer.slice(0,i);buffer=buffer.slice(i+1);
   let v;try{v=JSON.parse(line)}catch{onError();socket.destroy();return;}
   if(!v||typeof v!=='object'||Array.isArray(v)){onError();socket.destroy();return;}
   onFrame(v);
  }
 });
}
function write(socket,value){socket.write(JSON.stringify(value)+'\n');}
function checkedReply(v){
 if(v?.error&&/^HOST_[A-Z_]{1,60}$/.test(v.error))throw Error(v.error);
 if(!v||!['STARTING','READY','STOPPING'].includes(v.state)||!Number.isSafeInteger(v.hostPid)||v.hostPid<=0||
    (v.state==='READY'&&(!Number.isSafeInteger(v.pid)||v.pid<=0||!UUID.test(v.generation)||!Number.isSafeInteger(v.leaseUntil)||v.leaseUntil<=Date.now())))throw Error('HOST_PROTOCOL');
 return v;
}
function request(config,id,action,generation=null){
 const key=authKey(config);
 return new Promise((resolve,reject)=>{
  const socket=net.createConnection(endpoint(config.userData));
  let phase=0,connected=false,finished=false;
  const timer=setTimeout(()=>finish(Error('HOST_UNKNOWN')),6000);
  const finish=(err,value)=>{if(finished)return;finished=true;clearTimeout(timer);socket.destroy();err?reject(err):resolve(value);};
  let challenge,nonce;
  socket.once('connect',()=>{connected=true;});
  socket.on('error',e=>finish(Error(!connected&&['ENOENT','ECONNREFUSED'].includes(e.code)?'HOST_ABSENT':'HOST_UNKNOWN')));
  socket.on('close',()=>finish(Error(phase===0&&connected?'HOST_AUTH':'HOST_UNKNOWN')));
  frames(socket,v=>{
   if(phase===0){
    if(v.version!==1||typeof v.challenge!=='string'||!HEX.test(v.challenge)||
       !validMac(v.proof,mac(key,'challenge',[v.challenge])))return finish(Error('HOST_AUTH'));
    challenge=v.challenge;nonce=crypto.randomBytes(32).toString('hex');phase=1;
    const payload=[challenge,nonce,id,action,generation];
    write(socket,{version:1,nonce,identity:id,action,generation,proof:mac(key,'request',payload)});
   }else if(phase===1){
    if(!validMac(v.proof,mac(key,'reply',[challenge,nonce,v.result])))return finish(Error('HOST_AUTH'));
    try{finish(null,checkedReply(v.result));}catch(e){finish(e);}
   }else finish(Error('HOST_PROTOCOL'));
  },()=>finish(Error('HOST_PROTOCOL')));
 });
}
class BrowserServiceClient{
 constructor(config){this.config=validatedConfig(config);this.resourceRoot=config.resourceRoot;this.bundle=null;this.id=null;this.pending=null;}
 prepare(){
  if(!this.bundle){this.bundle=stageBrowserBundle({resourceRoot:this.resourceRoot,userData:this.config.userData});this.id=identity(this.config,this.bundle.id);}
  return this.bundle;
 }
 inspect(){this.prepare();return request(this.config,this.id,'inspect');}
 attach(generation){if(!UUID.test(generation))throw Error('HOST_STALE');this.prepare();return request(this.config,this.id,'attach',generation);}
 hold(generation){if(!UUID.test(generation))throw Error('HOST_STALE');this.prepare();return request(this.config,this.id,'hold',generation);}
 stop(generation){if(!UUID.test(generation))throw Error('HOST_STALE');this.prepare();return request(this.config,this.id,'stop',generation);}
 async stopAndWait(generation){
  // One stop request only. A timeout is not permission to repeat it.
  try{const r=await this.stop(generation);if(r.state!=='STOPPING')throw Error('HOST_STOP_UNKNOWN');}
  catch(e){if(e.message!=='HOST_ABSENT')throw e;}
  for(let i=0;i<80;i++){
   try{await this.inspect();}catch(e){if(e.message==='HOST_ABSENT'&&await probePort(this.config.port)==='FREE')return true;if(e.message!=='HOST_ABSENT')throw e;}
   await delay(100);
  }
  throw Error('HOST_STOP_UNKNOWN');
 }
 ensure(){
  if(!this.pending)this.pending=this.ensureOnce().finally(()=>{this.pending=null;});
  return this.pending;
 }
 async ensureOnce(){
  const bundle=this.prepare();let current;
  try{current=await this.inspect();}catch(e){
   if(e.message!=='HOST_ABSENT')throw e;
   if(await probePort(this.config.port)!=='FREE')throw Error('HOST_PORT_OCCUPIED');
   // No credentials in arguments/files. The host is launched once; an
   // uncertain startup is never retried inside this operation.
   const {token,...wire}=this.config;
   const env={...baseEnvironment(),MCPGO_BROWSER_HOST_CONFIG:JSON.stringify({...wire,bundleId:bundle.id}),
    PLAYWRIGHT_MCP_EXTENSION_TOKEN:token};
   const child=spawn(bundle.executable,[bundle.host],{cwd:bundle.directory,env,detached:true,windowsHide:true,stdio:'ignore'});
   await once(child,'spawn');child.unref();
  }
  for(let i=0;i<80;i++){
   if(!current){try{current=await this.inspect();}catch(e){if(e.message!=='HOST_ABSENT')throw e;}}
   if(current?.state==='READY')return this.attach(current.generation);
   if(current?.state==='STOPPING')throw Error('HOST_STOPPING');
   current=null;await delay(100);
  }
  throw Error('HOST_START_UNKNOWN');
 }
}
function baseEnvironment(){
 const env={};
 for(const k of ['SystemRoot','SYSTEMROOT','WINDIR','PATH','Path','PATHEXT','COMSPEC','ComSpec','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','USERNAME','USER','LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS'])
  if(typeof process.env[k]==='string')env[k]=process.env[k];
 return env;
}
async function runHost(){
 const wire=JSON.parse(process.env.MCPGO_BROWSER_HOST_CONFIG||'null');
 if(!wire||!HEX.test(wire.bundleId)||path.basename(__dirname)!==wire.bundleId)throw Error('HOST_CONFIG_INVALID');
 const config=validatedConfig({...wire,token:process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN});
 delete process.env.MCPGO_BROWSER_HOST_CONFIG;
 const id=identity(config,wire.bundleId),key=authKey(config);
 const generation=crypto.randomUUID();
 let child=null,state='STARTING',deadline=Date.now()+config.leaseMs,stopping=false,readyPublished=false,connections=0;
 const sockets=new Set();
 const status=()=>({state,hostPid:process.pid,...(state==='READY'?{pid:child.pid,generation,leaseUntil:deadline}: {})});
 const server=net.createServer(socket=>{
  if(connections>=16){socket.destroy();return;}
  connections++;sockets.add(socket);
  socket.on('error',()=>{});socket.once('close',()=>{connections--;sockets.delete(socket);});
  const challenge=crypto.randomBytes(32).toString('hex');
  let used=false;
  write(socket,{version:1,challenge,proof:mac(key,'challenge',[challenge])});
  frames(socket,v=>{
   if(used||v.version!==1||!HEX.test(v.nonce||'')||!HEX.test(v.identity||'')||
      !['inspect','attach','hold','stop'].includes(v.action)||!(v.generation===null||UUID.test(v.generation||''))||
      !validMac(v.proof,mac(key,'request',[challenge,v.nonce,v.identity,v.action,v.generation]))){socket.destroy();return;}
   used=true;let result,stop=false;
   if(v.identity!==id)result={error:'HOST_INCOMPATIBLE'};
   else if(state==='READY'&&(!child||child.exitCode!==null||!generationMatches(config,generation,child.pid)))result={error:'HOST_GENERATION_UNKNOWN'};
      else if(state==='READY'&&v.action!=='stop'&&!ownedListener(config.port,child.pid))result={error:'HOST_LISTENER_UNKNOWN'};
   else if(v.action==='inspect')result=status();
   else if(state!=='READY'||v.generation!==generation)result={error:'HOST_STALE'};
   else if(v.action==='stop'){state='STOPPING';result=status();stop=true;}
      else{
    const next=Date.now()+(v.action==='hold'?config.holdMs:config.leaseMs);
    try{publishGeneration(config,generation,child.pid,next);deadline=next;result=status();}
    catch{result={error:'HOST_GENERATION_UNKNOWN'};}
   }
   socket.end(JSON.stringify({result,proof:mac(key,'reply',[challenge,v.nonce,result])})+'\n',()=>{if(stop)shutdown();});
  },()=>socket.destroy());
 });
 let watchdog;
 function finish(){
  if(watchdog)clearInterval(watchdog);
  if(readyPublished)revokeGeneration(config,generation);
  for(const s of sockets)s.destroy();
  server.close(()=>process.exit(0));
 }
 function shutdown(){
  if(stopping)return;stopping=true;state='STOPPING';
  if(child&&child.exitCode===null&&!child.killed){
   child.kill();const timer=setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL');},3000);timer.unref();
  }else if(!child||child.exitCode!==null)finish();
 }
 server.on('error',()=>shutdown());
 server.listen(endpoint(config.userData));await once(server,'listening');
 if(process.platform!=='win32')fs.chmodSync(endpoint(config.userData),0o600);
 watchdog=setInterval(()=>{if(Date.now()>=deadline)shutdown();},250);
 process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
 if(await probePort(config.port)!=='FREE'){shutdown();return;}
 if(stopping)return;
 publishGeneration(config,generation,0,0);
 const cli=path.join(__dirname,...CLI.split('/'));
 const env={...baseEnvironment(),...config.environment,PLAYWRIGHT_MCP_EXTENSION_TOKEN:config.token,PLAYWRIGHT_MCP_REJECT_UNSAFE:'1',MCPGO_REQUEST_DISPATCHER_GC:'1'};
 // Win32 CreateProcess rejects a long current directory even when Node fs
 // can access the absolute CLI path. The bundle directory is shorter.
 const cliDir=path.dirname(cli);
 const cwd=process.platform==='win32'&&cliDir.length>=260?__dirname:cliDir;
 child=spawn(path.join(__dirname,'node',NODE),[cli,...config.args],{cwd,env,windowsHide:true,stdio:'ignore'});
 child.once('error',()=>{child=null;shutdown();});child.once('exit',()=>{state='STOPPING';stopping=true;finish();});
 await once(child,'spawn');
 for(let i=0;i<80&&!stopping;i++){
  if(child.exitCode!==null)return;
  if(await probePort(config.port)==='OPEN'&&ownedListener(config.port,child.pid)){
   await delay(150);if(stopping||child.exitCode!==null)return;
   try{publishGeneration(config,generation,child.pid,deadline);readyPublished=true;state='READY';}
   catch{shutdown();}
   return;
  }
  await delay(100);
 }
 shutdown();
}
if(require.main===module)runHost().catch(()=>process.exit(1));
module.exports={stageBrowserBundle,BrowserServiceClient};
