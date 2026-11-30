'use strict';
// Deliberately separate identity for the owner-local NSIS integration fixture.
// No production metadata, installed runtime, profile or registry key is changed.
const path=require('node:path');
const base=require('../package.json');
const root='E:\\McpGo-builds\\namespaced-nsis-20261129';
const FIXTURE=Object.freeze({
 root,install:root+'\\installed',guid:'b331eac8-0f47-4fa7-90b0-e3d04fca67cf',
 appId:'ru.mcpgo.fixture.nsis20261129',productName:'McpGo NSIS Fixture 20261129',
 executableName:'McpGo-NsisFixture-20261129'
});
function makeFixtureConfig(input){
 if(!input||Object.keys(input).sort().join(',')!=='root,version'||input.root!==FIXTURE.root||
 !/^2\.1\.0-preview\.46-fixture\.[12]$/.test(input.version))throw Error('FIXTURE_SCOPE_INVALID');
 const tag=input.version.endsWith('.1')?'v1':'v2';
 const output=root+'\\'+tag,includePath=output+'\\fixture.nsh';
 const config={
  appId:FIXTURE.appId,productName:FIXTURE.productName,executableName:FIXTURE.executableName,
  directories:{output},artifactName:'McpGo-NsisFixture-'+tag+'.exe',
  extraMetadata:{name:'mcpgo-nsis-fixture-20261129',main:'tools/nsis-fixture-entry.cjs',version:input.version,productName:FIXTURE.productName},
  files:[...base.build.files,'tools/nsis-fixture-entry.cjs'],
  extraResources:structuredClone(base.build.extraResources),
  win:{...base.build.win,executableName:FIXTURE.executableName},
  nsis:{guid:FIXTURE.guid,include:includePath,oneClick:false,perMachine:false,
    allowElevation:false,allowToChangeInstallationDirectory:false,runAfterFinish:false,
    createDesktopShortcut:false,createStartMenuShortcut:false,deleteAppDataOnUninstall:false,
    shortcutName:FIXTURE.productName,packElevateHelper:false}
 };
 // initMultiUser already ran; verify the final resolved target, including
 // the location read from the isolated GUID registry key on update/uninstall.
 // Do not call the ordinary production installer log macros.
 const guard=['  StrCmp "$INSTDIR" "'+FIXTURE.install+'" +3','  SetErrorLevel 87','  Quit'];
 const include=[
  '!macro customInit',...guard,'!macroend',
  '!macro customUnInit',...guard,'!macroend',
  '!macro customInstall','  FileOpen $0 "$INSTDIR\\fixture-install.log" a',
  '  FileWrite $0 "fixture.install.files-copied$\r$\n"'.replace(/\r/g,'\\r').replace(/\n/g,'\\n'),
  '  FileClose $0','!macroend',''
 ].join('\r\n');
 return {config,include,includePath,output};
}
module.exports={FIXTURE,makeFixtureConfig};
