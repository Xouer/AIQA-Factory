import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {hash} from '../scripts/evidence.ts'
import {buildHistoryIndex,writeHistoryFiles} from '../scripts/history.ts'
import {fixture} from './triage.test.ts'

for (const key of ['startedAt','finishedAt','appVersion','delayMs','exitCode','cleanup','elapsedMs']) test(`bad ${key} is isolated before sorting or rendering`,t=>{
  const {root,create}=fixture(t);create();create('B',x=>{
    const obj=key==='elapsedMs'?x.data['page.json']:['finishedAt','cleanup'].includes(key)?x.life:x.manifest
    obj[key]={toString:'not callable'}
  })
  const {index}=writeHistoryFiles(root)
  assert.equal(index.summary.byCategory.EVIDENCE_MISSING_OR_TAMPERED,1)
  assert.equal(index.summary.byCategory.BUSINESS_PERSISTENCE_DEFECT,1)
  assert.equal(index.deliveries[0].pairStatus,'INVALID_OR_INCOMPLETE')
  assert.ok(!JSON.stringify(index).includes('not callable'))
})
test('empty, A-only, valid pair and partial archives; index never edits runs',t=>{
  const {root,dir,create}=fixture(t)
  assert.equal(buildHistoryIndex(`${root}/absent`).summary.totalRuns,0)
  const a=create(),manifest=`${a}/manifest.json`,before=hash(manifest)
  assert.equal(buildHistoryIndex(root).deliveries[0].pairStatus,'A_ONLY')
  create('B')
  for (const f of ['compare-12.html','defect-3.md','review-4.md','other.md']) fs.writeFileSync(`${dir}/${f}`,'')
  fs.mkdirSync(`${root}/BAD`)
  const r=writeHistoryFiles(root),d=r.index.deliveries[0]
  assert.equal(r.index.summary.pairedDeliveries,1);assert.equal(r.index.summary.deliveries,1)
  assert.deepEqual([...d.compareReports,...d.defectReports,...d.reviewReports],['sample/compare-12.html','sample/defect-3.md','sample/review-4.md'])
  assert.match(fs.readFileSync(r.mdPath,'utf8'),/VALID_PAIR/)
  assert.deepEqual(JSON.parse(fs.readFileSync(r.jsonPath,'utf8')),r.index)
  fs.mkdirSync(`${dir}/${'c'.repeat(36)}`)
  const broken=buildHistoryIndex(root)
  assert.equal(broken.summary.byCategory.EVIDENCE_MISSING_OR_TAMPERED,1)
  assert.equal(broken.deliveries[0].pairStatus,'INVALID_OR_INCOMPLETE')
  assert.throws(()=>writeHistoryFiles(`${a}/native`),/Immutable/)
  assert.equal(hash(manifest),before)
})
