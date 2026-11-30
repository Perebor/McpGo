import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {patchSource} from '../patch-playwright.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
const upstream=path.resolve(root,'../node_modules/playwright-core/lib/coreBundle.js');
test('metadata patch is applied and repeatable',()=>{
 const source=fs.readFileSync(upstream,'utf8');
 const result=patchSource(source);
 assert.equal(result.modified,false);
 assert.ok(source.includes('readMetadata("_mcpGoTitleRequest", () => this.page.title(), 250,'));
 assert.ok(source.includes('readMetadata("_mcpGoConsoleRequest", () => this.consoleMessageCount(), 100)'));
});
test('fail closed on unexpected upstream signature',()=>{
 assert.throws(()=>patchSource('unrelated source'),/Unsupported Playwright/);
});

test('a hung page title does not block browser-tabs metadata forever',async()=>{
 const bundle=fs.readFileSync(upstream,'utf8');
 const begin=bundle.indexOf('      async headerSnapshot() {');
 const end=bundle.indexOf('\n      isCurrentTab() {',begin);
 assert.ok(begin>=0&&end>begin,'headerSnapshot implementation found');
 const method=bundle.slice(begin,end);
 const fakeFactory=new Function('tabHeaderEquals',`return ({${method}});`);
 const behavior=fakeFactory(()=>false);
 let titleCalls=0;
 const fake={
   ...behavior,
   crashed:false,
   page:{title:()=>{titleCalls++;return new Promise(()=>{});},url:()=>'chrome://unresponsive'},
   _raceAgainstModalStates:fn=>fn(),
   consoleMessageCount:async()=>({total:0,errors:0,warnings:0}),
   isCurrentTab:()=>true,
   _lastHeader:null,
   _mainDocumentStatus:null,
 };
 const start=Date.now();
 const header=await fake.headerSnapshot();
 const elapsed=Date.now()-start;
 assert.ok(elapsed>=210 && elapsed<1700,`bounded timeout, got ${elapsed} ms`);
 assert.equal(header.title,'');
 assert.equal(header.url,'chrome://unresponsive');
 await fake.headerSnapshot();
 assert.equal(titleCalls,1,'reused pending title request; no repeated modal listeners');
});
test('migration from both previous single-title patch versions preserves the exact bundle',()=>{
 const source=fs.readFileSync(upstream,'utf8');
 const start=source.indexOf('      async headerSnapshot() {');
 const end=source.indexOf('        const newHeader = {',start);
 assert.ok(start>=0&&end>start);
 const legacy=`      async headerSnapshot() {
        let title;
        let consoleCounts = { total: 0, errors: 0, warnings: 0 };
        if (!this.crashed) {
          // McpGo: reuse a pending title request for an unresponsive Chrome tab.
          // Otherwise each bounded browser_tabs call leaves another modal listener.
          const currentUrl = this.page.url();
          let request = this._mcpGoTitleRequest;
          if (!request || request.url !== currentUrl || request.finished) {
            request = { url: currentUrl, title: void 0, finished: false, promise: null };
            const active = request;
            request.promise = this._raceAgainstModalStates(async () => {
              active.title = await this.page.title();
            }).catch(() => {}).finally(() => { active.finished = true; });
            this._mcpGoTitleRequest = request;
          }
          let metadataTimer;
          try {
            await Promise.race([
              request.promise,
              new Promise(resolve => { metadataTimer = setTimeout(resolve, 250); })
            ]);
          } finally { clearTimeout(metadataTimer); }
          title = request.title;
          let consoleTimer;
          try {
            consoleCounts = await Promise.race([
              this.consoleMessageCount(),
              new Promise(resolve => { consoleTimer = setTimeout(() => resolve(consoleCounts), 100); })
            ]);
          } finally { clearTimeout(consoleTimer); }
        }
`;
 for(const header of [legacy,legacy.replace('metadataTimer = setTimeout(resolve, 250)','metadataTimer = setTimeout(resolve, 2500)').replace('consoleTimer = setTimeout(() => resolve(consoleCounts), 100)','consoleTimer = setTimeout(() => resolve(consoleCounts), 1200)')]){
  const previous=source.slice(0,start)+header+source.slice(end);
  assert.ok(previous!==source);
  const migrated=patchSource(previous);
  assert.equal(migrated.modified,true);
  assert.ok(migrated.source===source,'migration must produce the exact current bundle');
 }
 const repeat=patchSource(source);
 assert.equal(repeat.modified,false);assert.ok(repeat.source===source);
});
test('eight unresponsive Chrome tab titles fit inside the proxy 12-second inspection budget',async()=>{
 const bundle=fs.readFileSync(upstream,'utf8');
 const begin=bundle.indexOf('      async headerSnapshot() {');
 const end=bundle.indexOf('\n      isCurrentTab() {',begin);
 assert.ok(begin>=0&&end>begin);
 const build=new Function('tabHeaderEquals',`return ({${bundle.slice(begin,end)}});`);
 const start=Date.now();
 for(let i=0;i<8;i++){
  const fake={...build(()=>false),crashed:false,
   page:{url:()=>`chrome://slow-${i}`,title:()=>new Promise(()=>{})},
   _raceAgainstModalStates:fn=>fn(),consoleMessageCount:async()=>({total:0,errors:0,warnings:0}),
   isCurrentTab:()=>i===0,_lastHeader:null,_mainDocumentStatus:null};
  await fake.headerSnapshot();
 }
 const elapsed=Date.now()-start;
 assert.ok(elapsed<5500,`Eight stuck titles must not cause a 12s tab-list timeout; got ${elapsed}ms`);
});

function fakeHeader(bundle, fields, fast=false){
 const begin=bundle.indexOf('      async headerSnapshot() {');
 const end=bundle.indexOf('\n      isCurrentTab() {',begin);
 assert.ok(begin>=0&&end>begin);
 const factory=new Function('tabHeaderEquals','setTimeout','clearTimeout', 'return ({'+bundle.slice(begin,end)+'});');
 return {...factory(()=>false,fast?setImmediate:setTimeout,fast?clearImmediate:clearTimeout),
   crashed:false,isCurrentTab:()=>true,_lastHeader:null,_mainDocumentStatus:null,
   _raceAgainstModalStates:fn=>fn(),...fields};
}
test('hung console and title metadata stay single-flight across repeated polls and URL changes',async()=>{
 const bundle=fs.readFileSync(upstream,'utf8');
 let titleCalls=0,consoleCalls=0,url='https://example.invalid/a';
 const never=new Promise(()=>{});
 const fake=fakeHeader(bundle,{
   page:{url:()=>url,title:()=>{titleCalls++;return never}},
   consoleMessageCount:()=>{consoleCalls++;return never},
 },true);
 await fake.headerSnapshot();
 let reactions=0;
 const prior=fake._mcpGoTitleRequest?.promise;
 if(prior){
  const then=prior.then.bind(prior);
  prior.then=(...args)=>{reactions++;return then(...args)};
 }
 for(let i=0;i<32;i++)await fake.headerSnapshot();
 url='https://example.invalid/b';
 const header=await fake.headerSnapshot();
 assert.equal(titleCalls,1,'navigation must not fan out unresolved title requests');
 assert.equal(consoleCalls,1,'one unresolved console request per tab');
 assert.equal(reactions,0,'no repeated Promise.race reactions on the pending request');
 assert.equal(header.url,url);assert.equal(header.title,'');
});
test('late metadata is never shown under another URL; successful metadata recovers',async()=>{
 const bundle=fs.readFileSync(upstream,'utf8');
 let url='https://example.invalid/a',titleCalls=0,consoleCalls=0,finishTitle,finishConsole;
 const counts={total:7,errors:3,warnings:2};
 const fake=fakeHeader(bundle,{
   page:{url:()=>url,title:()=>++titleCalls===1?new Promise(r=>finishTitle=r):Promise.resolve('B')},
   consoleMessageCount:()=>++consoleCalls===1?new Promise(r=>finishConsole=r):Promise.resolve(counts)
 },true);
 await fake.headerSnapshot();
 url='https://example.invalid/b';
 const during=await fake.headerSnapshot();
 assert.equal(during.title,'');assert.equal(during.console.total,0);
 assert.equal(titleCalls,1);assert.equal(consoleCalls,1);
 finishTitle('A');finishConsole({total:99,errors:99,warnings:0});
 await new Promise(setImmediate);
 const recovered=await fake.headerSnapshot();
 assert.equal(recovered.url,url);assert.equal(recovered.title,'B');assert.deepEqual(recovered.console,counts);
 assert.equal(titleCalls,2);assert.equal(consoleCalls,2);
});
test('modal notification must not mark a still-pending page.title call completed',async()=>{
 const bundle=fs.readFileSync(upstream,'utf8');
 let titles=0;
 const fake=fakeHeader(bundle,{
  page:{url:()=> 'https://example.invalid/modal',title:()=>{titles++;return new Promise(()=>{})}},
  _raceAgainstModalStates:fn=>{void fn();return Promise.resolve([])},
  consoleMessageCount:async()=>({total:0,errors:0,warnings:0})
 },true);
 await fake.headerSnapshot();await fake.headerSnapshot();await fake.headerSnapshot();
 assert.equal(titles,1);
});
