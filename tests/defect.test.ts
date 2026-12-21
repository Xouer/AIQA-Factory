import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {generateDefectReport} from '../scripts/defect.ts'
import {fixture} from './triage.test.ts'

test('only a sealed failure produces an exclusive offline handoff',t=>{
  const {dir,create}=fixture(t),a=create(),r=generateDefectReport(a)
  assert.ok(r.created);assert.equal(r.reverifyCommand,'npm run demo:fixed -- sample 45')
  const text=fs.readFileSync(r.outputPath,'utf8')
  const links=Array.from(text.matchAll(/\]\(([^)]+)\)/g),m=>m[1])
  assert.equal(links.filter(s=>s.endsWith('.png')).length,2)
  assert.ok(links.includes('a'.repeat(36)+'/db.json'))
  for (const p of links) assert.ok(fs.existsSync(`${dir}/${p}`))
  assert.match(text,/修复说明：________\s*$/)
  assert.throws(()=>generateDefectReport(a,{outPath:`${a}/new.md`}),/Immutable/)
  assert.equal(generateDefectReport(a).created,false)
  assert.equal(fs.readFileSync(r.outputPath,'utf8'),text)
})
test('custom output uses offline paths relative to report, never inside evidence',t=>{
  const {root,create}=fixture(t),a=create(),folder=`${root}/other/reports`
  fs.mkdirSync(folder,{recursive:true})
  const outPath=`${folder}/defect.md`
  assert.ok(generateDefectReport(a,{outPath}).created)
  const links=Array.from(fs.readFileSync(outPath,'utf8').matchAll(/\]\(([^)]+)\)/g),m=>m[1])
  assert.ok(links.length>3)
  for (const link of links) {
    assert.match(link,/^\.\.\/\.\.\/sample\//);assert.ok(!link.includes('\\'))
    assert.ok(fs.existsSync(path.resolve(folder,decodeURIComponent(link))))
  }
  const forbidden=`${a}/native/results/new.md`
  assert.throws(()=>generateDefectReport(a,{outPath:forbidden}),/Immutable/)
  assert.equal(fs.existsSync(forbidden),false)
})
test('junction to external native evidence cannot authorize a defect',t=>{
  const {root,create}=fixture(t),a=create()
  fs.renameSync(`${a}/native`,`${root}/outside`)
  fs.symlinkSync(`${root}/outside`,`${a}/native`,'junction')
  assert.equal(generateDefectReport(a).created,false)
})
test('nonbusiness results exit 1 without creating output',t=>{
  const {root,create}=fixture(t),a=create('A',x=>x.data['timeout.json']={}),b=create('B'),out=`${root}/bad.md`
  for (const location of [a,b]) {
    const r=spawnSync(process.execPath,['scripts/defect.ts',location,'--out',out,'--json'],{encoding:'utf8'})
    assert.equal(r.status,1);assert.equal(JSON.parse(r.stdout).created,false);assert.ok(!fs.existsSync(out))
  }
})
