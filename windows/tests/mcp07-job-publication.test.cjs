'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcpgo-job-publication-'));
process.env.MCPGO_JOB_ROOT=root;
const jobs=require('../../terminal/job_runtime.js');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
test('transient sharing violation preserves durable job status publication', {skip:process.platform!=='win32'},t=>{
 const file=path.join(root,'status-fixture.json');
 jobs.atomicWrite(file,{state:'running'});
 const rename=fs.renameSync;let calls=0;
 t.mock.method(fs,'renameSync',(from,to)=>{
  if(to===file&&++calls<=2)throw Object.assign(Error('fixture sharing violation'),{code:'EPERM'});
  return rename(from,to);
 });
 jobs.atomicWrite(file,{state:'exited'});
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{state:'exited'});
 assert.equal(calls,3);
});
test('uncertain or conflicting job publication is not retried',{skip:process.platform!=='win32'},t=>{
 for(const applied of [false,true]){
  const file=path.join(root,'conflict-'+applied+'.json');
  jobs.atomicWrite(file,{state:'running'});
  const rename=fs.renameSync;let calls=0;
  const mock=t.mock.method(fs,'renameSync',(from,to)=>{
   if(to!==file)return rename(from,to);
   calls++;
   if(applied)rename(from,to);else fs.writeFileSync(to,JSON.stringify({state:'conflict'}));
   throw Object.assign(Error('fixture uncertain rename'),{code:'EPERM'});
  });
  assert.throws(()=>jobs.atomicWrite(file,{state:'exited'}));
  assert.equal(calls,1);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).state,applied?'exited':'conflict');
  mock.mock.restore();
 }
});
