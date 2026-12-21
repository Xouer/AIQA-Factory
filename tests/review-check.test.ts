import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {spawnSync} from 'node:child_process'
import path from 'node:path'
import {script} from '../scripts/evidence.ts'
import {formatReviewMarkdown,runReviewCheck} from '../scripts/review-check.ts'
import {fixture,negative} from './triage.test.ts'

test('valid pair only grants review readiness; no automatic signature',t=>{
  const {root,create}=fixture(t);create();create('B')
  const r=runReviewCheck('sample',{artifactsDir:root,execute:negative})
  assert.equal(r.verdict,'READY_FOR_INDEPENDENT_REVIEW')
  assert.equal(r.formalAcceptanceConfirmed,false)
  assert.deepEqual(Object.values(r.humanSignOff),[null,null,null,null])
  const md=formatReviewMarkdown(r)
  for (const label of ['独立会话 / 审核员：________','意见与阻塞项：________','人类正式预期确认：________','仅人填写：签收/退回 ________ 姓名及日期 ________']) assert.ok(md.includes(label))
})
test('skip, missing BLOCK, invalid pair or candidate block independent review',t=>{
  const {root,create}=fixture(t);create()
  const opts={artifactsDir:root,execute:negative}
  assert.equal(runReviewCheck('sample',opts).verdict,'BLOCKED')
  create('B')
  const skipped=runReviewCheck('sample',{...opts,skipNegative:true,execute:()=>assert.fail()})
  assert.equal(skipped.verdict,'BLOCKED');assert.equal(skipped.negativeSuite.executed,false)
  assert.equal(runReviewCheck('sample',{...opts,execute:()=>({exitCode:0,stdout:'BLOCK x'})}).verdict,'BLOCKED')
  const candidate=`${root}/candidate.ts`
  fs.writeFileSync(candidate,fs.readFileSync(script,'utf8').replace('test(','test.skip('))
  assert.equal(runReviewCheck('sample',{...opts,candidate}).verdict,'BLOCKED')
})
test('reject repeated BLOCK, wrong BASE or unknown title despite 23 lines',t=>{
  const {root,create}=fixture(t);create();create('B')
  const good=negative().stdout
  for (const stdout of [good.replace(/^BLOCK .+$/gm,'BLOCK 缺证'),good.replace('sample','wrong'),good.replace('缺证','other'),good.split('\n').slice(1).join('\n')]) {
    const r=runReviewCheck('sample',{artifactsDir:root,execute:()=>({exitCode:0,stdout})})
    assert.equal(r.verdict,'BLOCKED');assert.equal(r.negativeSuite.ok,false)
  }
})
test('delivery junction blocks review even when the linked archive contains a valid pair',t=>{
  const {root,dir,create}=fixture(t);create();create('B')
  fs.renameSync(dir,`${root}/external`);fs.symlinkSync(`${root}/external`,dir,'junction')
  const r=runReviewCheck('sample',{artifactsDir:root,execute:()=>assert.fail('must not follow delivery junction')})
  assert.equal(r.verdict,'BLOCKED');assert.equal(r.negativeSuite.executed,false)
})
test('nested junction to same native files blocks review before negative command',t=>{
  const {root,create}=fixture(t);create();const b=create('B')
  fs.renameSync(`${b}/native/results`,`${root}/external`)
  fs.symlinkSync(`${root}/external`,`${b}/native/results`,'junction')
  const r=runReviewCheck('sample',{artifactsDir:root,execute:()=>assert.fail('must not follow junction')})
  assert.equal(r.verdict,'BLOCKED');assert.equal(r.negativeSuite.executed,false)
})
test('review never transmits candidate diff, raw source or token',t=>{
  const {root,create}=fixture(t);create();create('B')
  const token=['sk','-', 'x'.repeat(36)].join(''),candidate=`${root}/${token}.ts`
  fs.writeFileSync(candidate,fs.readFileSync(script,'utf8').replace("field('toast')",`field('${token}')`)+`\nconst token='${token}'`)
  const r=runReviewCheck('sample',{candidate,artifactsDir:root,execute:negative})
  assert.equal(r.verdict,'BLOCKED');assert.ok(r.healGuard && !('diff' in r.healGuard))
  assert.deepEqual(Object.keys(r.healGuard.allowedChanges[0]),['line','kind'])
  for (const text of [JSON.stringify(r),formatReviewMarkdown(r)]) assert.ok(!text.includes(token))
})
const token=['sk','-', 'hidden'.repeat(6)].join('')
const uri=['post','gresql',':','//','reader',':','dummy-pass','@','localhost/db'].join('')
const injections:[string,(x:any)=>void][]=[
  ['parent.runId',x=>x.manifest.parent.runId=token],
  ['db field',x=>x.data['db.json'][0].unexpected=token],
  ['credential URI',x=>x.data['db.json'][0].unexpected=uri],
  ['elapsedMs token',x=>x.data['page.json'].elapsedMs=token],
  ['elapsedMs URI',x=>x.data['page.json'].elapsedMs=uri],
  ['elapsedMs object',x=>x.data['page.json'].elapsedMs={toString:token,details:uri}],
  ['elapsedMs negative',x=>x.data['page.json'].elapsedMs=-1]
]
for (const [label,inject] of injections) test(`review never echoes untrusted ${label}`,t=>{
  const {root,create}=fixture(t)
  create('A',label.startsWith('elapsedMs')?inject:undefined);create('B',inject)
  const r=runReviewCheck('sample',{artifactsDir:root,execute:negative})
  assert.equal(r.verdict,'BLOCKED');assert.ok(r.blockingIssues.length)
  if (label.startsWith('elapsedMs')) {
    assert.equal(r.runs.A.elapsedMs,null);assert.equal(r.runs.B.elapsedMs,null)
    assert.ok(r.blockingIssues.some(s=>s.includes('elapsedMs')))
  }
  for (const output of [JSON.stringify(r),formatReviewMarkdown(r)]) {
    for (const secret of [token,uri,'dummy-pass','AssertionError','unexpected']) assert.ok(!output.includes(secret))
  }
})
test('executor exceptions are not copied into the report',t=>{
  const {root,create}=fixture(t);create();create('B')
  const r=runReviewCheck('sample',{artifactsDir:root,execute:()=>{throw Error(token+uri)}})
  assert.equal(r.verdict,'BLOCKED');assert.ok(!JSON.stringify(r).includes(token));assert.ok(!formatReviewMarkdown(r).includes(uri))
})
test('missing candidate is a full BLOCKED report, CLI status 1',t=>{
  const {root,create}=fixture(t);create();create('B')
  const r=runReviewCheck('sample',{candidate:`${root}/missing.ts`,artifactsDir:root,execute:negative})
  assert.equal(r.verdict,'BLOCKED');assert.match(r.blockingIssues.join(' '),/候选脚本缺失/)
  // An isolated CLI cwd under os.tmpdir(), never the repository archive.
  fs.mkdirSync(`${root}/artifacts`)
  fs.renameSync(`${root}/sample`,`${root}/artifacts/sample`)
  for (const file of [script,'spec/acceptance.md','e2e.config.ts','package-lock.json','examples/orders/app.ts',
    ...['database','env','chrome','evidence','negative'].map(name=>`scripts/${name}.ts`)]) {
    const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(file,dest)
  }
  const cli=spawnSync(process.execPath,[path.resolve('scripts/review-check.ts'),'sample','--candidate','missing.ts','--json'],{cwd:root,encoding:'utf8'})
  assert.equal(cli.status,1,cli.stdout);const report=JSON.parse(cli.stdout)
  assert.equal(report.verdict,'BLOCKED');assert.match(report.blockingIssues.join(' '),/候选脚本缺失/)
  assert.equal(report.negativeSuite.ok,true);assert.equal(report.blockingIssues.length,1)
})
test('CLI refuses --out under immutable run before writing',t=>{
  const {create}=fixture(t),out=`${create()}/native/new.md`
  const r=spawnSync(process.execPath,['scripts/review-check.ts','sample','--skip-negative','--out',out,'--json'],{encoding:'utf8'})
  assert.equal(r.status,2);assert.match(JSON.parse(r.stdout).error,/Immutable/);assert.ok(!fs.existsSync(out))
})
