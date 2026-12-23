import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { initExternalProject, loadExternalConfig } from '../scripts/ext-config.ts'
import { freezeBaseline } from '../scripts/ext-baseline.ts'
import { runExternalDelivery, type RunnerDeps } from '../scripts/ext-runner.ts'
import { inspectExternalRun, runExternalNegativeSuite, verifyExternalPair } from '../scripts/ext-evidence.ts'
import { discoverChromeBinary, buildHostResolverRules } from '../scripts/ext-browser.ts'

function setup(t: any, server = false) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(),'runner spaces '))
  t.after(() => fs.rmSync(project,{recursive:true,force:true}))
  initExternalProject(project,{verifyMode:'reload'})
  if (server) {
    const {config} = loadExternalConfig(project)
    config.server = {enabled:true,baseUrl:'http://localhost',startCommand:['node','server.mjs'],envAllowlist:['GIT_DIR','PORT'],healthCheck:{url:'http://localhost/health'}}
    fs.writeFileSync(path.join(project,'aiqa.config.json'),JSON.stringify(config))
  }
  assert.ok(freezeBaseline(project,loadExternalConfig(project).config).ok)
  const events: string[] = []
  const deps: RunnerDeps = {
    async launchBrowser() {
      events.push('launch')
      return {endpoint:'ws://127.0.0.1:1',async stop(){ events.push('stop') }}
    },
    async runCaseRunner({env,runDir,phase,configPath,args}) {
      assert.ok(fs.existsSync(configPath)); assert.ok(args.includes('--no-cache')); assert.match(env.NODE_OPTIONS,/^--import=file:/)
      assert.ok(env.AIQA_ENGINE_ROOT); assert.ok(fs.existsSync(env.AIQA_EXT_CONTEXT))
      for (const key of ['GIT_DIR','DATABASE_URL','PGPORT']) assert.equal(env[key],undefined)
      events.push('cases')
      fs.writeFileSync(path.join(runDir,'page.json'),JSON.stringify({elapsedMs:1,reopened:{status:phase === 'A' ? 'OFF' : 'ENABLED'}}))
      fs.writeFileSync(path.join(runDir,'api.json'),JSON.stringify({write:{httpStatus:200}}))
      return Number(phase === 'A')
    }
  }
  const options = {deliveryId:'rel',deps,env:{GIT_DIR:'omit',DATABASE_URL:'omit',PGPORT:'omit',PORT:'42'}}
  const clean = () => assert.deepEqual(fs.readdirSync(path.join(project,'.aiqa/local')),[])
  return {project,events,options,deps,clean}
}

test('optional real Chrome, external worker, native artifact and seal smoke', {skip: !process.env.AIQA_TEST_CHROME}, async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(),'external smoke '))
  let state = 'OFF'
  const server = createServer((_req,res) => res.end(`<html><div data-testid="status">${state}</div></html>`))
  t.after(() => { server.close(); fs.rmSync(project,{recursive:true,force:true}) })
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve))
  initExternalProject(project,{verifyMode:'reload'})
  const {config} = loadExternalConfig(project)
  config.targets[0].baseUrl = `http://127.0.0.1:${(server.address() as {port:number}).port}`
  config.checkpoints.requiredScreenshots = ['saved']
  fs.writeFileSync(path.join(project,'aiqa.config.json'),JSON.stringify(config))
  fs.writeFileSync(path.join(project,'.aiqa/cases/sample.e2e.ts'),`import {test} from '@e2e-dev/web'
    import {expect} from 'e2e'
    import {savePageEvidence,saveApiEvidence} from 'aiqa/runtime'
    test('APP-001 persistence',async ({app,screen})=>{
      await app.open('/'); await app.screenshot('saved')
      const status = await screen.getByTestId('status').textContent()
      saveApiEvidence({write:{httpStatus:200}}); savePageEvidence({elapsedMs:1,reopened:{status}})
      expect(JSON.stringify({checkpoint:'APP-001 persistence',status})).toBe(JSON.stringify({checkpoint:'APP-001 persistence',status:'ENABLED'}))
    })`)
  freezeBaseline(project,config)
  const rounds = []
  for (const phase of ['A','B'] as const) {
    const result = await runExternalDelivery(project,{deliveryId:'smoke',phase})
    const round = inspectExternalRun(result.runDir)
    assert.equal(result.exitCode,Number(phase === 'A'),JSON.stringify([result.error,round.native?.run.errors,round.native?.run.results[0]?.attempts[0]?.error]))
    rounds.push(round); state = 'ENABLED'
  }
  assert.deepEqual(verifyExternalPair(rounds,config).issues,[])
  assert.equal(runExternalNegativeSuite(rounds,config).blockedCount,16)
})

test('browser discovery and host allowlist reject resolver rule injection', () => {
  assert.equal(discoverChromeBinary(undefined,{AIQA_CHROME_PATH:process.execPath}),process.execPath)
  assert.equal(buildHostResolverRules(['localhost','127.0.0.1']),'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1')
  assert.throws(() => buildHostResolverRules(['localhost, EXCLUDE *']))
})
test('A/B startup gates, cleanup, native exit code and immutable parent binding', async t => {
  const {project,options,events,clean} = setup(t)
  const run = (phase: 'A'|'B') => runExternalDelivery(project,{...options,phase})
  assert.equal((await run('B')).exitCode,2)
  const a = await run('A'); assert.equal(a.exitCode,1,a.error); clean()
  const original = inspectExternalRun(a.runDir)
  assert.equal((await run('A')).exitCode,2)
  const b = await run('B'); assert.equal(b.exitCode,0,b.error); clean()
  assert.equal((await run('B')).exitCode,2)
  assert.deepEqual(inspectExternalRun(a.runDir),original)
  assert.deepEqual(inspectExternalRun(b.runDir).manifest.parent,{runId:a.runId,manifest:original.manifestHash,lifecycle:original.lifecycleHash})
  assert.deepEqual(events,['launch','cases','stop','launch','cases','stop'])
})
test('invalid arguments and drift never start browser', async t => {
  const {project,options,events} = setup(t)
  assert.equal((await runExternalDelivery(project,{...options,deliveryId:'..'})).exitCode,2)
  assert.equal((await runExternalDelivery(project,{...options,targetId:'absent'})).exitCode,2)
  fs.appendFileSync(path.join(project,'.aiqa/cases/sample.e2e.ts'),'\n')
  assert.equal((await runExternalDelivery(project,options)).exitCode,1); assert.deepEqual(events,[])
})
test('server stopped after browser launch failure and scratch directory removed', async t => {
  const {project,options,deps,events,clean} = setup(t,true)
  deps.spawn = ((exe:string,args:string[],opts:any) => {
    assert.equal(opts.shell,false); assert.equal(opts.env.PORT,'42'); assert.equal(opts.env.GIT_DIR,undefined)
    const proc = new EventEmitter()
    return Object.assign(proc,{kill(){events.push('kill'); proc.emit('close',0)}})
  }) as any
  deps.fetchImpl = async () => new Response('ok')
  deps.launchBrowser = async () => { throw Error('browser unavailable') }
  const result = await runExternalDelivery(project,options)
  assert.equal(result.exitCode,3); assert.equal(result.lifecycle?.server,'stopped'); assert.deepEqual(events,['kill']); clean()
})
test('verifier or browser cleanup exceptions are infrastructure failures', async t => {
  const {project,options,deps,clean,events} = setup(t)
  deps.runVerifier = async () => { throw Error('verification unavailable') }
  const result = await runExternalDelivery(project,options)
  assert.equal(result.exitCode,3); assert.equal(result.lifecycle?.verifier,'failed'); assert.equal(events.at(-1),'stop'); clean()
  delete deps.runVerifier
  deps.launchBrowser = async () => ({endpoint:'unused',async stop(){throw Error('stop failed')}})
  const failure = await runExternalDelivery(project,options)
  assert.equal(failure.exitCode,3); assert.equal(failure.lifecycle?.cleanup,'failed'); clean()
})
