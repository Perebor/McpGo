'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path');
const {makeFixtureConfig,FIXTURE}=require('../tools/nsis-fixture-config.cjs');
const base=require('../package.json');
test('fixture derives runtime resources but has independent installer identity, no auto-start and no production include',()=>{
 const f=makeFixtureConfig({root:FIXTURE.root,version:'2.1.0-preview.46-fixture.1'});
 assert.notEqual(f.config.appId,base.build.appId);
 assert.notEqual(f.config.productName,base.build.productName);
 assert.equal(f.config.nsis.guid,FIXTURE.guid);
 assert.equal(f.config.executableName,FIXTURE.executableName);
 assert.equal(f.config.extraMetadata.main,'tools/nsis-fixture-entry.cjs');
 assert.equal(f.config.nsis.runAfterFinish,false);
 assert.equal(f.config.nsis.perMachine,false);
 assert.equal(f.config.nsis.allowElevation,false);
 assert.equal(f.config.nsis.createDesktopShortcut,false);
 assert.equal(f.config.nsis.createStartMenuShortcut,false);
 assert.equal(f.config.nsis.deleteAppDataOnUninstall,false);
 assert.deepEqual(f.config.extraResources,base.build.extraResources);
 assert.ok(f.include.includes('!macro customInit'));
 assert.ok(f.include.includes('!macro customUnInit'));
 assert.ok(f.include.includes(FIXTURE.install));
 assert.ok(!f.include.includes('$APPDATA'));
 assert.ok(!f.include.includes('WriteReg'));
 assert.equal(base.main,'app/main.cjs');
});
test('fixture config cannot target a different root, release version, or arbitrary installer command',()=>{
 for(const args of [{root:'C:\\Users\\User\\AppData\\Local\\Programs\\McpGo',version:'2.1.0-preview.46-fixture.1'},
  {root:FIXTURE.root,version:'2.1.0-preview.46-local.1'},
  {root:FIXTURE.root,version:'2.1.0-preview.46-fixture.1',extraArgs:['--publish','always']}])
  assert.throws(()=>makeFixtureConfig(args),/FIXTURE/);
});
