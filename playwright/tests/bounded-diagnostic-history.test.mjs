import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {patchSource} from '../patch-playwright.mjs';

const upstream=fs.readFileSync(new URL('../node_modules/playwright-core/lib/coreBundle.js',import.meta.url),'utf8');
const candidate=patchSource(upstream).source;
function method(name,next,source=candidate){
 const begin=source.indexOf('      '+name+'(');
 const end=source.indexOf('\n      '+next+'(',begin);
 assert.ok(begin>=0&&end>begin,name+' must exist');
 return new Function('return ({'+source.slice(begin,end)+'})')()[name];
}
test('request history remains bounded on a long-lived tab without navigation',()=>{
 const add=method('_addRequest','_markRequestsNavigation');
 const tab={_requests:[],_lastRequestIndex:0,_navigationRequestIndex:0};
 for(let i=1;i<=20000;i++)add.call(tab,{marker:i});
 assert.equal(tab._requests.length,512);
 assert.equal(tab._lastRequestIndex,20000);
 assert.equal(tab._requests[0].index,19489);
 assert.equal(tab._requests[511].index,20000);
 assert.equal(tab._requests[0].request.marker,19489);
 assert.equal(tab._requests.find(e=>e.index===1),undefined);
});
test('diagnostic event history is bounded even when no snapshot is requested; preserve non-diagnostic events',()=>{
 const add=method('_addLogEntry','_onClose');
 const first={type:'download-start',marker:'first'},last={type:'download-finish',marker:'last'};
 const tab={_recentEventEntries:[]};
 add.call(tab,first);
 for(let i=0;i<20000;i++)add.call(tab,{type:i%2?'request':'console',marker:i});
 add.call(tab,last);
 assert.ok(tab._recentEventEntries.length<=1025);
 assert.equal(tab._recentEventEntries[0],first);
 assert.equal(tab._recentEventEntries.at(-1),last);
 assert.equal(tab._recentEventEntries.at(-2).marker,19999);
});
test('bounded diagnostic history preserves all non-diagnostic event identities and order',()=>{
 const add=method('_addLogEntry','_onClose'),tab={_recentEventEntries:[]};
 const critical=Array.from({length:1100},(_,i)=>({type:'download-start',i}));
 for(const event of critical)add.call(tab,event);
 add.call(tab,{type:'console'});
 assert.deepEqual(tab._recentEventEntries,critical);
});
test('network list explicitly describes bounded retention and request indices are never reassigned',()=>{
 assert.ok(candidate.includes('most recent 512 retained requests'),'retention advertised');
 assert.match(candidate,/this\._requests\.find\(\(entry\) => entry\.index === index\)/);
 assert.deepEqual(patchSource(candidate),{source:candidate,modified:false});
});

test('navigation still keeps the previous 200 requests; new requests keep their original sequence numbers',()=>{
 const add=method('_addRequest','_markRequestsNavigation');
 const begin=candidate.indexOf('      _markRequestsNavigation() {');
 const end=candidate.indexOf('\n      _handleRequest(',begin);
 assert.ok(begin>=0&&end>begin);
 const mark=new Function('kMaxEarlierNavigationRequests','return ({'+candidate.slice(begin,end)+'})._markRequestsNavigation')(200);
 const tab={_requests:[],_lastRequestIndex:0,_navigationRequestIndex:0};
 for(let i=0;i<2000;i++)add.call(tab,{marker:i});
 mark.call(tab);
 assert.equal(tab._requests.length,200);
 assert.equal(tab._navigationRequestIndex,2000);
 add.call(tab,{marker:'next'});
 assert.equal(tab._requests.at(-1).index,2001);
 assert.equal(tab._requests.filter(e=>e.index>tab._navigationRequestIndex).length,1);
});
test('unknown upstream history signature refuses to patch rather than accepting an incompatible bundle',()=>{
 const changed=candidate.replace('if (this._requests.length > 512)','if (this._requests.length > 513)');
 assert.ok(changed!==candidate);
 assert.throws(()=>patchSource(changed),/diagnostic history signature changed/);
});
