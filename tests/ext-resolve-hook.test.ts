import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { resolveEngineSpecifier } from '../scripts/ext-resolve-hook.ts'
import { createBudget, readExternalContext, saveApiEvidence, savePageEvidence, saveTimeoutEvidence } from '../scripts/ext-runtime.ts'

const root = path.dirname(import.meta.dirname)
test('only engine bare specifiers resolve; hook works outside the engine', t => {
  for (const name of ['e2e','@e2e-dev/web','pg']) assert.match(resolveEngineSpecifier(name,root)!,/^file:.*node_modules/)
  for (const name of ['node:fs','third-party','e2e/engine','./pg']) assert.equal(resolveEngineSpecifier(name,root),null)
  assert.match(resolveEngineSpecifier('aiqa/runtime',path.join(root,'with spaces'))!,/with%20spaces\/scripts\/ext-runtime.ts/)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'external project '))
  t.after(() => fs.rmSync(cwd,{recursive:true,force:true}))
  const child = spawnSync(process.execPath,['--import',new URL('../scripts/ext-resolve-hook.ts',import.meta.url).href,'--input-type=module','-e',
    `import 'e2e'; import '@e2e-dev/web'; import {createBudget} from 'aiqa/runtime'; createBudget(10)`],{cwd,env:{...process.env,AIQA_ENGINE_ROOT:root},encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
})
test('shared budget expires without resetting', async () => {
  for (const n of [0,-1,Infinity,NaN]) assert.throws(() => createBudget(n))
  const b = createBudget(20)
  assert.ok(b.assertWithin() <= 20)
  await wait(30)
  assert.equal(b.remaining(),0); assert.throws(() => b.assertWithin('reopen'),/reopen/)
})
test('runtime evidence is exclusive; API headers removed at every level', t => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(),'runtime-'))
  const before = process.env.AIQA_EXT_CONTEXT
  t.after(() => {
    if (before === undefined) delete process.env.AIQA_EXT_CONTEXT
    else process.env.AIQA_EXT_CONTEXT = before
    fs.rmSync(runDir,{recursive:true,force:true})
  })
  process.env.AIQA_EXT_CONTEXT = path.join(runDir,'ctx.json')
  fs.writeFileSync(process.env.AIQA_EXT_CONTEXT,JSON.stringify({runDir}))
  assert.equal(readExternalContext().runDir,runDir)
  const file = saveApiEvidence({write:{headers:{Authorization:'omit',Cookie:'omit','X-Api-Key':'omit',Accept:'ok'}},response:[['set-cookie','omit']]})
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{write:{headers:{Accept:'ok'}},response:[]})
  assert.equal(savePageEvidence({}),path.join(runDir,'page.json')); assert.throws(() => savePageEvidence({}))
  assert.equal(JSON.parse(fs.readFileSync(saveTimeoutEvidence('test',5,8),'utf8')).elapsedMs,8)
})
