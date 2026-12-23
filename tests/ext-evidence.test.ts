import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { digest, hash } from '../scripts/evidence.ts'
import { initExternalProject, loadExternalConfig } from '../scripts/ext-config.ts'
import { archiveExternalRun, inspectExternalRun, validateExternalRun, verifyExternalPair, runExternalNegativeSuite } from '../scripts/ext-evidence.ts'

const baseline = digest('locked')
function setup(t: any, web = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'evidence-'))
  t.after(() => fs.rmSync(root,{recursive:true,force:true}))
  initExternalProject(root)
  const {config} = loadExternalConfig(root)
  config.checkpoints.requiredScreenshots = web ? ['saved'] : []
  if (!web) {
    config.targets = config.targets.filter(target => target.type === 'api')
    config.checkpoints.assertions = config.checkpoints.assertions.filter(c => c.source === 'verify')
  }
  const delivery = path.join(root,'rel')
  const rounds = []
  for (const phase of ['A','B'] as const) {
    const runId = randomUUID(), runDir = path.join(delivery,runId), failed = phase === 'A'
    const exitCode = Number(failed), status = failed ? 'failed' : 'passed', observed = failed ? 'OFF' : 'ENABLED'
    const startedAt = new Date().toISOString()
    const save = (name: string, data: unknown) => {
      const file = path.join(runDir,name)
      fs.mkdirSync(path.dirname(file),{recursive:true})
      fs.writeFileSync(file,JSON.stringify(data))
    }
    const shot = 'native/results/screenshots/001-saved.png'
    if (web) save(shot,'fixture')
    const attempt = {id:'attempt',index:0,status,cleanup:'complete',secondaryErrors:[],
      ...(failed && {error:{code:'ASSERTION_FAILED',message:'APP-001 persistence failed'}}),
      artifacts:[{id:'shot',kind:'screenshot',producer:{kind:'step',stepId:'attempt:0'},path:'screenshots/001-saved.png',sha256:web ? hash(path.join(runDir,shot)) : undefined}],
      steps:[{id:'attempt:0',index:0,status:'passed',durationMs:0,api:'app.screenshot',label:'saved',artifacts:['shot']}]}
    if (web) save('native/report.json',{run:{id:randomUUID(),status,exitCode,startedAt,finishedAt:new Date().toISOString(),errors:[],
      summary:{discovered:1,selected:1,executed:1,passed:1-exitCode,failed:exitCode,interrupted:0,flaky:0,skipped:0},
      results:[{repeat:0,selected:true,status,attempts:[attempt]}]}})
    if (web) {
      save('page.json',{elapsedMs:2,reopened:{status:observed}})
      save('api.json',{write:{httpStatus:200}})
    }
    save('verify.json',{schemaVersion:'1.0',mode:'api-only',observed,ok:true,elapsedMs:2,readOnlyVerified:true,meta:{method:'GET',status:200}})
    const a = rounds[0]
    const parent = a ? {runId:a.manifest.runId,manifest:a.manifestHash,lifecycle:a.lifecycleHash} : null
    const params = {runDir,config,baselineHash:baseline,phase,parent,startedAt,exitCode}
    archiveExternalRun(params); assert.throws(() => archiveExternalRun(params))
    save('lifecycle.json',{runId,exitCode,cleanup:'complete',environment:'ready',verifier:'ready',browser:web ? 'stopped' : 'not-started',server:'not-managed',
      errors:[],injected:false,manifest:hash(path.join(runDir,'manifest.json')),finishedAt:new Date().toISOString()})
    rounds.push(inspectExternalRun(runDir))
  }
  return {root,rounds,config}
}

test('sealed pair and all sixteen negative controls; original bytes unchanged', t => {
  const {rounds,config} = setup(t)
  const original = structuredClone(rounds)
  const pair = verifyExternalPair(rounds,config,baseline)
  assert.ok(pair.ok,pair.issues.join('; '))
  const suite = runExternalNegativeSuite(rounds,config,baseline)
  assert.equal(suite.total,16); assert.equal(suite.blockedCount,16,JSON.stringify(suite.cases.filter(c => !c.blocked)))
  assert.deepEqual(rounds,original)
  assert.deepEqual(rounds.map(r => inspectExternalRun(r.runDir)),original)
  assert.equal(verifyExternalPair([...rounds,rounds[0]],config).ok,false)
  assert.equal(verifyExternalPair(rounds,config,digest('other')).ok,false)
})
test('API-only pair without native or page evidence blocks all sixteen mutations', t => {
  const {rounds,config} = setup(t,false)
  assert.deepEqual(config.targets.map(t => t.type),['api'])
  for (const r of rounds) assert.deepEqual(Object.keys(r.actualFiles),['verify.json'])
  const original = structuredClone(rounds)
  const suite = runExternalNegativeSuite(rounds,config,baseline)
  assert.equal(suite.total,16)
  assert.equal(suite.blockedCount,16,JSON.stringify(suite.cases.filter(c => !c.blocked)))
  assert.ok(suite.ok)
  assert.match(suite.cases.find(c => c.name === 'B checkpoint regression')!.issues.join(' '),/Checkpoint mismatch/)
  assert.deepEqual(rounds,original)
  assert.deepEqual(rounds.map(r => inspectExternalRun(r.runDir)),original)
})
test('strict native arrays, result and attempt flags; no false passes', t => {
  const {rounds,config} = setup(t)
  for (const mutate of [
    (r:any) => r.errors = {}, (r:any) => r.results = {}, (r:any) => r.results[0].repeat = 1,
    (r:any) => r.results[0].selected = false, (r:any) => r.results[0].expectedFailure = {},
    (r:any) => r.results[0].skip = {}, (r:any) => r.results[0].attempts[0].index = 1,
    (r:any) => r.results[0].attempts[0].error = {}, (r:any) => r.results[0].attempts[0].steps = {},
    (r:any) => r.results[0].attempts[0].artifacts[0].producer.stepId = 'other'
  ]) {
    const copy = structuredClone(rounds[1]); mutate(copy.native!.run)
    assert.equal(validateExternalRun(copy,config,'B').ok,false)
  }
})
test('junction/symlink, unsealed evidence and malformed JSON rejected', t => {
  const {root,rounds,config} = setup(t)
  const dir = rounds[0].runDir
  const link = path.join(dir,'linked')
  fs.symlinkSync(path.join(root,'.aiqa'),link,'junction')
  assert.throws(() => inspectExternalRun(dir)); fs.unlinkSync(link)
  fs.writeFileSync(path.join(dir,'extra'),'extra')
  assert.equal(validateExternalRun(inspectExternalRun(dir),config,'A').ok,false)
  fs.writeFileSync(path.join(dir,'verify.json'),'[]')
  assert.throws(() => inspectExternalRun(dir))
})
