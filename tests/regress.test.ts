import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {hash} from '../scripts/evidence.ts'
import {runRegression} from '../scripts/regress.ts'
import {fixture,negative} from './triage.test.ts'

test('requires explicit delivery and exactly one valid A before running any command',async t=>{
  const {root,create}=fixture(t)
  const opts={artifactsDir:root,execute:()=>assert.fail('must not execute')}
  for (const id of ['', '../sample','sample']) assert.equal((await runRegression(id,opts)).exitCode,2)
  create('A',x=>x.manifest.delayMs=30001)
  assert.equal((await runRegression('sample',opts)).exitCode,2)
  create('B');assert.equal((await runRegression('sample',opts)).exitCode,2)
})
test('exit 3 stops immediately without writing reports',async t=>{
  const {root,dir,create}=fixture(t);create()
  const r=await runRegression('sample',{artifactsDir:root,execute:()=>({exitCode:3,stdout:''})})
  assert.equal(r.exitCode,3);assert.deepEqual(Object.keys(r.steps),['precheckA','runB'])
  assert.equal(fs.readdirSync(dir).length,1)
})
for (const stage of ['compare','negative']) test(`${stage} exit 3 terminates pipeline without review or history`,async t=>{
  const {root,create}=fixture(t);create()
  const calls:string[]=[]
  const r=await runRegression('sample',{artifactsDir:root,execute:script=>{
    calls.push(script)
    if (script==='scripts/env.ts') create('B')
    return {exitCode:script===`scripts/${stage}.ts`?3:0,stdout:'compare-1.html'}
  }})
  assert.equal(r.exitCode,3);assert.equal(calls.at(-1),`scripts/${stage}.ts`)
  assert.ok(!r.steps.reviewCheck && !r.steps.history && !r.steps.triageB)
})
for (const stage of ['runB','compare','negative','triageB']) test(`failure of ${stage} forces BLOCKED in saved review`,async t=>{
  const {root,create}=fixture(t);create();let count=0
  const r=await runRegression('sample',{artifactsDir:root,noHistory:true,execute:script=>{
    if (script==='scripts/env.ts') {
      create('B',x=>{if (stage==='triageB') x.attempt.skip=true})
      return {exitCode:stage==='runB'?1:0,stdout:''}
    }
    if (script==='scripts/compare.ts') return {exitCode:stage==='compare'?1:0,stdout:'compare-1.html'}
    count++
    return stage==='negative' && count===1?{...negative(),exitCode:1}:negative()
  }})
  assert.equal(count,['runB','compare'].includes(stage)?0:1)
  assert.equal(r.exitCode,1);assert.equal(r.steps.reviewCheck.verdict,'BLOCKED')
  assert.match(fs.readFileSync(String(r.steps.reviewCheck.reportPath),'utf8'),/\*\*BLOCKED\*\*/)
})
for (const pass of [true,false]) test(`injected B pass=${pass}: preserve A, propagate delay, triage and review`,async t=>{
  const {root,dir,create}=fixture(t),a=create(),before=hash(`${a}/manifest.json`)
  const calls:string[]=[]
  const r=await runRegression('sample',{artifactsDir:root,noHistory:!pass,execute:(script,args)=>{
    calls.push(script)
    if (script==='scripts/env.ts') {
      assert.deepEqual(args,['B','sample','45'])
      create('B',x=>{if (!pass) x.data['timeout.json']={}})
      return {exitCode:pass?0:1,stdout:''}
    }
    if (script==='scripts/compare.ts') {
      const stdout=`${dir}/compare-1.html`;fs.writeFileSync(stdout,'')
      return {exitCode:pass?0:2,stdout}
    }
    assert.equal(script,'scripts/negative.ts');return negative()
  }})
  assert.equal(r.exitCode,pass?0:1,r.error);assert.equal(r.ok,pass)
  assert.equal(calls.filter(script=>script==='scripts/negative.ts').length,pass?1:0)
  assert.equal(r.steps.triageB.category,pass?'PASSED':'TIMEOUT')
  assert.equal(r.steps.reviewCheck.ok,pass)
  assert.match(fs.readFileSync(String(r.steps.reviewCheck.reportPath),'utf8'),/签收\/退回 ________/)
  assert.equal(fs.existsSync(`${root}/history.json`),pass)
  assert.equal(hash(`${a}/manifest.json`),before)
  assert.equal((await runRegression('sample',{artifactsDir:root,execute:()=>assert.fail()})).exitCode,2)
})
