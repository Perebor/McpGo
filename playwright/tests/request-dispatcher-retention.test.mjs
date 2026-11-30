import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {patchSource} from '../patch-playwright.mjs';
const upstream=fs.readFileSync(new URL('../node_modules/playwright-core/lib/coreBundle.js',import.meta.url),'utf8');
const candidate=patchSource(upstream).source;
function harness(enabled=true){
 const start=candidate.indexOf('      mcpgoPruneCompletedPageRequests(pageDispatcher) {');
 const end=candidate.indexOf('\n      maybeDisposeStaleDispatchers(gcBucket)',start);
 assert.ok(start>=0&&end>start,'missing per-page pruning');
 const method=new Function('process','return ({'+candidate.slice(start,end)+'}).mcpgoPruneCompletedPageRequests')({env:{MCPGO_REQUEST_DISPATCHER_GC:enabled?'1':'0'}});
 const a={_disposed:false,_dispatchers:new Map()},b={_disposed:false,_dispatchers:new Map()},disposed=[];
 const c={_activeProgressControllers:new Map()};
 function add(page,id,overrides={},children=[]){
  const r={_responseEndTiming:1,_redirectedTo:null,_existingResponse:()=>({status:()=>200}),failure:()=>null,redirectedFrom:()=>null,isNavigationRequest:()=>false,...overrides};
  const d={_guid:id,_type:'Request',_object:r,_disposed:false,_dispatchers:new Map(children.map(x=>[x._guid,x])),_dispose(reason){assert.equal(reason,'gc');this._disposed=true;disposed.push(id);page._dispatchers.delete(id)}};
  page._dispatchers.set(id,d);return d;
 }
 function fill(page,n){for(let i=0;i<n;i++)add(page,'req'+i)}
 return {a,b,c,disposed,add,fill,prune:page=>method.call(c,page)};
}
test('per-page pruning is opt-in and does not change upstream global bucket limits',()=>{
 const h=harness(false);h.fill(h.a,1200);h.prune(h.a);assert.equal(h.disposed.length,0);
 assert.match(candidate,/"JSHandle": 1e5,\s*"ElementHandle": 1e5\s*\}\[gcBucket\] \?\? 1e4/);
 assert.ok(candidate.includes('super(pageDispatcher || frameDispatcher || scope, request2, "Request", {'));
 assert.ok(candidate.includes('this.connection.mcpgoPruneCompletedPageRequests(pageDispatcher);'));
 assert.deepEqual(patchSource(candidate),{source:candidate,modified:false});
});
test('completed request pruning is confined to the busy page, preserves newest 1024',()=>{
 const h=harness();h.add(h.b,'quiet');h.fill(h.a,1200);h.prune(h.a);
 assert.equal(h.a._dispatchers.size,1024);assert.equal(h.disposed.length,176);assert.ok(h.b._dispatchers.has('quiet'));assert.ok(h.a._dispatchers.has('req176'));assert.ok(h.a._dispatchers.has('req1199'));
});
test('pending, redirect chains, 3xx, navigation, active operations and unfinished routes survive',()=>{
 const h=harness();h.add(h.a,'pending',{_responseEndTiming:-1});h.add(h.a,'redirectFrom',{redirectedFrom:()=>({})});h.add(h.a,'redirectTo',{_redirectedTo:{}});h.add(h.a,'redirectResponse',{_existingResponse:()=>({status:()=>302})});h.add(h.a,'navigation',{isNavigationRequest:()=>true});h.add(h.a,'route',{},[{_guid:'route-child',_type:'Route',_handled:false,_dispatchers:new Map()}]);h.add(h.a,'active');h.add(h.a,'active-response',{},[{_guid:'response-child',_type:'Response',_dispatchers:new Map()}]);h.add(h.a,'failed',{_responseEndTiming:-1,failure:()=>({errorText:'fixture'})});
 h.c._activeProgressControllers.set(1,{controller:{metadata:{objectId:'active'}}});h.c._activeProgressControllers.set(2,{controller:{metadata:{objectId:'response-child'}}});h.fill(h.a,1200);h.prune(h.a);
 for(const id of ['pending','redirectFrom','redirectTo','redirectResponse','navigation','route','active','active-response'])assert.ok(h.a._dispatchers.has(id),id);
 assert.ok(!h.a._dispatchers.has('failed'));assert.equal(h.a._dispatchers.size,1032);
});
test('hysteresis, non-request children, and disposed pages are preserved',()=>{
 const h=harness();h.fill(h.a,1152);h.a._dispatchers.set('non-request',{_type:'Frame'});h.prune(h.a);assert.equal(h.disposed.length,0);
 h.add(h.a,'new');h.a._disposed=true;h.prune(h.a);assert.equal(h.disposed.length,0);h.a._disposed=false;h.prune(h.a);assert.equal(h.a._dispatchers.size,1025);assert.ok(h.a._dispatchers.has('non-request'));
});
test('unknown request constructor signature fails closed',()=>{
 const changed=candidate.replace('this.connection.mcpgoPruneCompletedPageRequests(pageDispatcher);','this.connection.mcpgoPruneCompletedPageRequests(null);');
 assert.notEqual(changed,candidate);assert.throws(()=>patchSource(changed),/request dispatcher signature changed/);
});

test('unknown existing reclamation helper fails closed rather than adding a second method',()=>{
 const changed=candidate.replace('if (requests.length <= 1152)','if (requests.length <= 1153)');
 assert.notEqual(changed,candidate);assert.throws(()=>patchSource(changed),/request dispatcher signature changed/);
});
