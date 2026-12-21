import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {digest,hash,script,sources} from '../scripts/evidence.ts'
import {slash,triageRun} from '../scripts/triage.ts'
import {EXPECTED_BLOCKS} from '../scripts/review-check.ts'

// Shared synthetic archive; no dependency on gitignored live runs.
export function fixture(t:TestContext) {
  const root=slash(fs.mkdtempSync(path.join(os.tmpdir(),'aiqa-test-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const dir=`${root}/sample`,aId='a'.repeat(36)
  function create(version='A',mutate=(x:any)=>{}) {
    const failed=version==='A',runId=failed?aId:'b'.repeat(36),location=`${dir}/${runId}`
    const start=failed?'2026-01-01T00:00:00.000Z':'2026-01-01T00:01:00.000Z'
    const status=failed?'failed':'passed',exitCode=failed?1:0,id='QA-001',state=failed?'DRAFT':'SUBMITTED'
    const steps=[['app','app.open','/'],['assertion','expect.toHaveText','getByTestId("loading")'],
      ['assertion','expect.toHaveText','getByTestId("id")'],['resource','browser.waitForResponse','POST "**/orders/QA-001"'],
      ['locator','locator.tap','getByRole("button", name: "提交")'],['assertion','expect.toHaveText','getByTestId("toast")'],
      ['app','app.screenshot','saved'],['resource','browser.waitForResponse','predicate'],['locator','locator.tap','getByRole("button", name: "重新打开")'],
      ['assertion','expect.toHaveText','getByTestId("loading")'],['assertion','expect.toHaveText','getByTestId("id")'],['app','app.screenshot','reopened']]
      .map(([kind,api,label],index)=>({index,id:`try:${index}`,kind,api,label,status:'passed',startedAt:start,durationMs:0}))
    const artifacts=[6,11].map(i=>({kind:'screenshot',path:`shot-${steps[i].label}.png`,producer:{stepId:steps[i].id},sha256:digest(steps[i].label)}))
    const triple=(value:string)=>JSON.stringify({checkpoint:'ORD-001 persistence',page:value,query:value,database:value})
    const attempt={id:'try',index:0,status,startedAt:start,durationMs:0,cleanup:'complete',secondaryErrors:[],steps,artifacts,
      error:failed?{code:'ASSERTION_FAILED',message:`expected ${triple('DRAFT')} to equal ${triple('SUBMITTED')}`}:null}
    const run={id:runId,runner:{name:'e2e',version:'0.26.1'},targets:[{engine:{version:'0.17.2'}}],startedAt:start,finishedAt:start,
      summary:{discovered:1,selected:1,executed:1,passed:failed?0:1,failed:exitCode,interrupted:0,flaky:0,skipped:0},errors:[],exitCode,status,
      results:[{testId:script+'::ORD-001%2Fv1',selected:true,repeat:0,status,attempts:[attempt]}]}
    const data={'native/report.json':{run},'initial.json':{id,state:'DRAFT'},'toast.json':{text:'保存成功'},
      'post.json':{method:'POST',http:200,id,message:'保存成功'},'query.json':{method:'GET',http:200,id,state},
      'page.json':{id,state,loaded:true,elapsedMs:123},'db.json':[{id,state,actor:'evidence',readonly:'on'}],
      'native/results/shot-saved.png':'saved','native/results/shot-reopened.png':'reopened'}
    const parent=failed?null:{runId:aId,manifest:hash(`${dir}/${aId}/manifest.json`),lifecycle:hash(`${dir}/${aId}/lifecycle.json`)}
    const manifest={runId,deliveryId:'sample',origin:'live',appVersion:version,source:sources(),parent,seed:'orders/v1',acceptance:'ORD-001/v1',
      order:id,delayMs:45,startedAt:start,endedAt:start,exitCode,native:'native/report.json',files:{}}
    const life={runId,exitCode,environment:'ready',cleanup:'complete',database:'stopped',errors:[],injected:false,finishedAt:start}
    mutate({data,run,attempt,manifest,life})
    fs.mkdirSync(`${location}/native/results`,{recursive:true})
    for (const [file,value] of Object.entries(data)) {
      const bytes=typeof value==='string'?value:JSON.stringify(value)
      fs.writeFileSync(`${location}/${file}`,bytes);manifest.files[file]=digest(bytes)
    }
    fs.writeFileSync(`${location}/manifest.json`,JSON.stringify(manifest))
    fs.writeFileSync(`${location}/lifecycle.json`,JSON.stringify({...life,manifest:hash(`${location}/manifest.json`)}))
    return location
  }
  return {root,dir,create}
}
export const negative=()=>({exitCode:0,stdout:[`BASE sample ${'a'.repeat(36)} ${'b'.repeat(36)}`,...EXPECTED_BLOCKS.map(title=>`BLOCK ${title}`)].join('\n')})

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  test('sealed A and B; post-seal mutation overrides business diagnosis',t=>{
    const {create}=fixture(t),a=create()
    assert.equal(triageRun(a).category,'BUSINESS_PERSISTENCE_DEFECT')
    assert.equal(triageRun(create('B')).category,'PASSED')
    fs.appendFileSync(`${a}/db.json`,' ')
    assert.equal(triageRun(a).category,'EVIDENCE_MISSING_OR_TAMPERED')
  })
  const metadata:[string,(x:any)=>void][]=[
    ['array-like results',x=>{x.attempt.skip=true;x.attempt.index=1;x.run.results={0:x.run.results[0],length:1}}],
    ['array-like errors',x=>x.run.errors={length:0}],
    ['array-like attempts',x=>x.run.results[0].attempts={0:x.attempt,length:1}],
    ['array-like steps',x=>x.attempt.steps={...x.attempt.steps,length:x.attempt.steps.length}],
    ['array-like artifacts',x=>x.attempt.artifacts={...x.attempt.artifacts,length:2}],
    ['array-like secondaryErrors',x=>x.attempt.secondaryErrors={length:0}],
    ['test.repeat',x=>x.run.results[0].repeat=1],['missing repeat',x=>delete x.run.results[0].repeat],
    ['string selected',x=>x.run.results[0].selected='false'],['test.error',x=>x.run.results[0].error={message:'hidden'}],
    ['attempt.skip',x=>x.attempt.skip=true],['attempt.skipped',x=>x.attempt.skipped=true],
    ['test.skip',x=>x.run.results[0].skip=true],['attempt.index',x=>x.attempt.index=1],
    ['attempt.expectedFailure',x=>x.attempt.expectedFailure=true],['test.expectedFailure',x=>x.run.results[0].expectedFailure=true],
    ['step.error',x=>x.attempt.steps[0].error={message:'hidden error'}],['step.status',x=>x.attempt.steps[0].status='failed'],
    ['secondaryErrors',x=>x.attempt.secondaryErrors=[{message:'failed'}]],['summary.flaky',x=>x.run.summary.flaky=1],
    ['attempts',x=>x.run.results[0].attempts.push(x.attempt)],['summary.interrupted',x=>x.run.summary.interrupted=1]
  ]
  for (const [key,change] of metadata) test(`native metadata invalidates both A and B: ${key}`,t=>{
    const {create}=fixture(t)
    for (const v of ['A','B']) {
      const r=triageRun(create(v,change))
      assert.ok(['NO_TESTS_OR_SKIPPED','EVIDENCE_MISSING_OR_TAMPERED','SCRIPT_OR_LOCATOR_ERROR'].includes(r.category),r.category)
      assert.equal(r.handoffEligible,false)
    }
  })
  test('same bytes via external file symlink or junction are not sealed evidence',t=>{
    const {root,create}=fixture(t),dir=create(),file=`${dir}/db.json`
    fs.renameSync(file,`${root}/outside.json`)
    try { fs.symlinkSync(`${root}/outside.json`,file,'file') }
    catch(e) {
      if (e.code!=='EPERM') throw e
      fs.renameSync(`${root}/outside.json`,file)
      fs.renameSync(`${dir}/native`,`${root}/elsewhere`)
      fs.symlinkSync(`${root}/elsewhere`,`${dir}/native`,'junction')
    }
    assert.equal(triageRun(dir).category,'EVIDENCE_MISSING_OR_TAMPERED')
  })
  const cases:[string,(x:any)=>void,boolean?][]=[
    ['EVIDENCE_MISSING_OR_TAMPERED',x=>{x.manifest.origin='retro';x.life.injected=true}],
    ['EVIDENCE_MISSING_OR_TAMPERED',x=>delete x.data['native/report.json']],
    ['ENV_FAILURE',x=>{x.life.injected=true;x.life.cleanup='failed'}],
    ['ENV_FAILURE',x=>x.attempt.error.code='42501'],['ENV_FAILURE',x=>x.life.errors=['postgres']],
    ['CLEANUP_FAILURE',x=>{x.life.errors=['archive'];x.data['timeout.json']={}}],
    ['CLEANUP_FAILURE',x=>x.attempt.cleanup='failed'],['TIMEOUT',x=>{x.data['timeout.json']={};x.run.summary.skipped=1}],
    ['TIMEOUT',x=>x.data['page.json'].elapsedMs=5001],['TIMEOUT',x=>x.attempt.error.message='waitFor timed out'],
    ['NO_TESTS_OR_SKIPPED',x=>x.run.results[0].status='skipped'],['NO_TESTS_OR_SKIPPED',x=>x.run.summary.executed=0],
    ['SCRIPT_OR_LOCATOR_ERROR',x=>x.attempt.error={code:'LOCATOR',message:'element not found'},true],
    ['SCRIPT_OR_LOCATOR_ERROR',x=>x.attempt.error.message+=' '],['SCRIPT_OR_LOCATOR_ERROR',x=>x.attempt.error.code='OTHER'],
    ['SCRIPT_OR_LOCATOR_ERROR',x=>x.data['db.json'][0].actor='app'],['SCRIPT_OR_LOCATOR_ERROR',x=>x.attempt.artifacts[0].producer.stepId='try:11'],
    ['UNKNOWN',x=>x.attempt.error=null]
  ]
  for (const [i,[expected,mutate,heal=false]] of cases.entries()) test(`priority ${i}: ${expected}`,t=>{
    const r=triageRun(fixture(t).create('A',mutate))
    assert.equal(r.category,expected);assert.equal(r.selfHealable,heal);assert.equal(r.handoffEligible,false)
  })
}
