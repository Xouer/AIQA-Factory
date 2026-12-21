import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {script} from '../scripts/evidence.ts'
import {checkHealGuard,checkHealGuardFiles,redactSecrets} from '../scripts/heal-guard.ts'

const source=fs.readFileSync(script,'utf8')
test('identical baseline needs no review; whitespace still needs review',()=>{
  const same=checkHealGuardFiles(script,script)
  assert.ok(same.allowed && same.unchanged && !same.requiresBaselineReview)
  const changed=checkHealGuard(source,source+'\n')
  assert.ok(changed.allowed && changed.requiresBaselineReview)
})
test('LCS accepts selector replacement plus bounded conditional wait without cascading changes',()=>{
  const candidate=source.replace("field('toast')","screen.getByTestId('success')")
    .replace("  await app.open('/')","  await app.open('/')\n  await expect(field('id')).toBeVisible({timeout:5000})")
  const r=checkHealGuard(source,candidate)
  assert.ok(r.allowed && r.requiresBaselineReview)
  assert.deepEqual(r.allowedChanges.map(x=>x.kind),['wait','locator'])
  assert.match(r.diff,/\+.*success/)
})
test('helper locator and bounded response timeout may change, not the response predicate',()=>{
  const candidate=source.replace('screen.getByTestId(name)','screen.getByLabel(name)')
    .replace("method:'POST',url})","method:'POST',url},{timeout:4500})")
  assert.ok(checkHealGuard(source,candidate).allowed)
  assert.ok(!checkHealGuard(source,candidate.replace("method:'POST'","method:'GET'")).allowed)
})
test('empty or incomplete scripts cannot self-certify',()=>{
  for (const value of ['', '  ', 'test(() => {})',source.replace("save('db',rows)",'')]) assert.equal(checkHealGuard(value,value).allowed,false)
})
for (const timeout of ['0','-1','NaN','Infinity','dynamic','1+1','other()']) test(`reject timeout ${timeout}`,()=>{
  const candidate=source.replace("  await app.open('/')",`  await app.open('/')\n  await field('id').waitFor({timeout:${timeout}})`)
  const r=checkHealGuard(source,candidate)
  assert.equal(r.allowed,false);assert.ok(r.violations.some(v=>v.rule==='NO_TIMEOUT_RELAXATION'))
})
test('new reopen waits must consume remaining budget',()=>{
  for (const option of ['', '{timeout:500}', '{timeout:remaining()}']) {
    const candidate=source.replace('    page=await',`    await field('state').waitFor(${option})\n    page=await`)
    assert.equal(checkHealGuard(source,candidate).allowed,option.includes('remaining'))
  }
})
test('candidate path, diff and allowed selector text redact secrets',()=>{
  const token=['gh','p_', 'x'.repeat(36)].join('')
  const r=checkHealGuard(source,source.replace("field('toast')",`field('${token}')`),{candidatePath:`${token}.ts`})
  assert.equal(JSON.stringify(r).includes(token),false)
})
test('locator containing a screenshot expression cannot end the reopen budget',()=>{
  const selector=source.replace("field('toast')",`field("app.screenshot('reopened')")`)
  assert.ok(checkHealGuard(source,selector).allowed)
  const candidate=selector.replace('    page=await',"    await field('id').waitFor({timeout:4000})\n    page=await")
  const r=checkHealGuard(source,candidate)
  assert.equal(r.allowed,false);assert.ok(r.violations.some(v=>v.rule==='NO_TIMEOUT_RELAXATION'))
  const comment=source.replace('  const start=',"  /*\n  await app.screenshot('reopened')\n  */\n  const start=")
  assert.ok(checkHealGuard(comment,comment).allowed)
})
for (const field of ['page','query','database']) test(`reject ${field}=DRAFT even on self comparison`,()=>{
  const weak=source.replace(`${field}:'SUBMITTED'`,`${field}:'DRAFT'`)
  assert.equal(checkHealGuard(weak,weak).allowed,false)
})
test('default path is checked against the immutable digest even for a valid self comparison',t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'guard-test-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  fs.mkdirSync(path.dirname(path.join(cwd,script)),{recursive:true})
  fs.writeFileSync(path.join(cwd,script),source+'\n')
  const child=spawnSync(process.execPath,[path.resolve('scripts/heal-guard.ts'),script,script,'--json'],{cwd,encoding:'utf8'})
  assert.equal(child.status,1);assert.equal(JSON.parse(child.stdout).violations[0].rule,'BASELINE_HASH_MISMATCH')
})
for (const call of ["field('id').waitFor('visible',{timeout:remaining()})", "expect(field('id')).toBeVisible('x',{timeout:remaining()})",
  "expect(field('id')).toBeEnabled('x')", "expect(field('id')).toHaveText({timeout:remaining()})",
  "expect(field('id')).toHaveText('id'{timeout:remaining()})", "field('id').waitFor({timeout:4000},{timeout:remaining()})"]) {
  test(`reject malformed wait: ${call}`,()=>{
    const bad=source.replace('    page=await',`    await ${call}\n    page=await`)
    assert.equal(checkHealGuard(source,bad).allowed,false)
    assert.equal(checkHealGuard(bad,bad).allowed,false)
  })
}
test('credential-bearing database locator URI is redacted in diff and allowed changes',()=>{
  const uri=['post','gresql',':','//','reader',':','dummy-pass','@','localhost/db'].join('')
  const r=checkHealGuard(source,source.replace("field('toast')",`field('${uri}')`))
  assert.ok(r.allowed);assert.match(r.diff,/REDACTED/);assert.ok(!JSON.stringify(r).includes('dummy-pass'))
})
test('URI userinfo with apostrophes and special characters never reaches either side of a locator diff',()=>{
  const scheme=['post','gresql',':','//'].join('')
  const credentials=["before'part", "after'part%25!:tail"]
  const uris=credentials.map(value=>[scheme,'reader',':',value,'@','localhost/db'].join(''))
  const [before,after]=uris.map(uri=>source.replace("field('toast')",`field("${uri}")`))
  const report=checkHealGuard(before,after,{baselinePath:uris[0],candidatePath:uris[1]})
  assert.ok(report.allowed)
  assert.equal(report.allowedChanges.length,1)
  for (const output of [report.diff,JSON.stringify(report.allowedChanges),JSON.stringify(report)]) {
    assert.match(output,/REDACTED/)
    for (const fragment of ['reader:',"before'part","after'part",'%25!:tail']) assert.ok(!output.includes(fragment))
  }
  const publicUri=scheme+'localhost/public'
  assert.equal(redactSecrets([publicUri,...uris].join(',')),
    [publicUri,...uris.map(()=>scheme+'[REDACTED]@localhost/db')].join(','))
})
const blocked=[
  ['NO_SKIP_OR_ONLY','test(','test.skip('],['NO_SKIP_OR_ONLY','test(','test.only('],['NO_SKIP_OR_ONLY','test(','test.todo('],
  ['NO_SKIP_OR_ONLY','test(','const retries=2;test('],['NO_TIMEOUT_RELAXATION','5000-','5001-'],
  ['NO_TIMEOUT_RELAXATION','remaining()})','6000})'],['NO_TIMEOUT_RELAXATION','    remaining()',''],
  ['NO_TIMEOUT_RELAXATION','test(','setTimeout(()=>{},6000);test('],['NO_TIMEOUT_RELAXATION','test(','sleep(5001);test('],
  ['NO_ASSERTION_WEAKENING_OR_DELETION',"database:'SUBMITTED'",'database: row.state'],
  ['NO_ASSERTION_WEAKENING_OR_DELETION',"save('db',rows);",''],['NO_ASSERTION_WEAKENING_OR_DELETION',"toHaveText('保存成功')","toHaveText('')"],
  ['NO_UI_BYPASS',".tap()",''],['NO_UI_BYPASS',"app.screenshot('saved')","fetch('/orders')"],
  ['NO_AIQA_READ_TAMPERING','AIQA_READ','OTHER'],['NO_AIQA_READ_TAMPERING','current_user','session_user'],
  ['OUT_OF_SCOPE_CHANGE',"field('toast')","field('toast');return;field('toast')"],
  ['OUT_OF_SCOPE_CHANGE',"screen.getByRole","false && screen.getByRole"],['OUT_OF_SCOPE_CHANGE','QA-001','QA-002']
]
for (const [rule,from,to] of blocked) test(`${rule}: ${from} -> ${to}`,()=>{
  const r=checkHealGuard(source,source.replace(from,to))
  assert.ok(!r.allowed && r.requiresBaselineReview)
  assert.ok(r.violations.some(v=>v.rule===rule),JSON.stringify(r.violations))
})
