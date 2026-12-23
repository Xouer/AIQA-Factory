import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { assertReadOnlySelectSql, runAndroidCommandAdapter, runVerifier } from '../scripts/ext-verifier.ts'
import { initExternalProject, loadExternalConfig, validateExternalConfig, type ExternalConfig } from '../scripts/ext-config.ts'
import { assertReadOnlySelectSql as sharedSqlGuard } from '../scripts/ext-safety.ts'

const projectDir = process.cwd()
const config = (verify: object) => ({ verify, targets:[{type:'api',enabled:true,baseUrl:'http://localhost'}],
  security:{allowNonLoopback:true,allowedHosts:['qa.test']},budgets:{reopenTimeoutMs:5000} } as ExternalConfig)
const offline = async (): Promise<never> => { throw Error('unexpected access') }

test('API readback is fresh, read-only and requires both locks; no driver', async () => {
  const apiOnly = { method:'GET',url:'/state',expectedStatus:200,extractPath:'data.state' }
  const c = config({mode:'api-only',apiOnly})
  let calls = 0
  const fetchImpl = async (_url: unknown, options?: RequestInit) => {
    calls++
    assert.equal(new Headers(options?.headers).get('Cache-Control'),'no-store')
    assert.equal(options?.redirect,'error'); assert.equal(options?.method,'GET')
    return Response.json({data:{state:42}})
  }
  const options = { projectDir,fetchImpl,pgClientFactory:offline }
  assert.equal((await runVerifier(c,options)).observed,42)
  apiOnly.url = 'https://qa.test/'
  assert.equal((await runVerifier(c,options)).ok,false)
  assert.equal((await runVerifier(c,{...options,allowNonLoopbackFlag:true})).ok,true)
  apiOnly.method = 'POST'
  assert.equal((await runVerifier(c,{...options,allowNonLoopbackFlag:true})).ok,false)
  assert.equal(calls,2)
})
test('reload consumes only the observation', async () => {
  const result = await runVerifier(config({mode:'reload',reload:{strategy:'reopen'}}),{projectDir,observedFromReload:false,fetchImpl:offline,pgClientFactory:offline})
  assert.equal(result.ok,true); assert.equal(result.observed,false)
})
test('SQL single SELECT guard', () => {
  assertReadOnlySelectSql(' SELECT status FROM flags WHERE id = $1')
  for (const sql of ['delete from t','SELECT 1;','SELECT 1 --','SELECT /* test */ 1','SELECT * INTO a FROM b','SELECT 1 FOR UPDATE','SELECT set_config($1,$2,true)']) assert.throws(() => assertReadOnlySelectSql(sql))
})
test('config and verifier share SQL policy for row locks and restricted functions', t => {
  assert.equal(assertReadOnlySelectSql,sharedSqlGuard)
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'sql-guard-'))
  t.after(() => fs.rmSync(root,{recursive:true,force:true}))
  initExternalProject(root,{verifyMode:'postgres'})
  const {config} = loadExternalConfig(root)
  const functions = ['pg_read_file','pg_read_binary_file','pg_ls_dir','pg_terminate_backend','pg_cancel_backend','lo_import','lo_unlink','dblink','dblink_exec']
  for (const query of ['SELECT * FROM flags FOR SHARE','SELECT * FROM flags FOR  KEY\nSHARE',
    ...functions.map(name => `SELECT pg_catalog.${name.toUpperCase()}($1)`)]) {
    config.verify.postgres!.query = query
    assert.throws(() => assertReadOnlySelectSql(query),/read-only SELECT/)
    assert.throws(() => validateExternalConfig(config),/verify\.postgres\.query/)
  }
})
test('postgres verifies server read-only setting before query; rollback and close even on rejection', async () => {
  const postgres = {connectionEnvVar:'READ_URL',requireReadOnlySession:true,query:'SELECT state FROM flags',expectedColumn:'state'}
  const c = config({mode:'postgres',postgres})
  let readonly = 'on'
  const calls: string[] = []
  const pgClientFactory = async () => ({connect:async () => calls.push('connect'),end:async () => calls.push('end'),query:async (sql: string) => {
    calls.push(sql)
    return {rows:[sql.includes('current_setting') ? {readonly,actor:'reader'} : {state:99}]}
  }})
  const env = {READ_URL:['postgresql:','','localhost','test'].join('/')}
  const result = await runVerifier(c,{projectDir,env,pgClientFactory})
  assert.equal(result.observed,99); assert.equal(result.readOnlyVerified,true)
  assert.equal(calls[1],'BEGIN TRANSACTION READ ONLY'); assert.match(calls[2],/current_setting/)
  assert.deepEqual(calls.slice(-3),[postgres.query,'ROLLBACK','end'])
  readonly = 'off'; calls.length = 0
  assert.equal((await runVerifier(c,{projectDir,env,pgClientFactory})).ok,false)
  assert.ok(!calls.includes(postgres.query)); assert.deepEqual(calls.slice(-2),['ROLLBACK','end'])
  env.READ_URL = env.READ_URL.replace('localhost','qa.test'); calls.length = 0
  assert.equal((await runVerifier(c,{projectDir,env,pgClientFactory})).ok,false); assert.deepEqual(calls,[])
})
test('command argv, isolated environment, schema and shell rejection', async () => {
  const command = {executable:process.execPath,args:['-e',`console.log(JSON.stringify({schemaVersion:'1.0',ok:true,observed:process.env.GIT_DIR ?? process.argv[1]}))`,'a b'],timeoutMs:3000,outputSchemaVersion:'1.0'}
  const c = config({mode:'command',command})
  assert.equal((await runVerifier(c,{projectDir,env:{...process.env,GIT_DIR:'unexpected'}})).observed,'a b')
  command.args = ['-e',`console.log('{}')`]
  assert.equal((await runVerifier(c,{projectDir})).ok,false)
  for (const executable of ['cmd.exe','/bin/sh']) {
    command.executable = executable
    assert.match(String((await runVerifier(c,{projectDir})).meta.error),/shell/)
  }
})
test('Android is an external adapter, binds evidence below run directory', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'adapter-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const command = {executable:process.execPath,args:['-e',`require('node:fs').writeFileSync(process.env.AIQA_EVIDENCE_FILE,'{}')`],timeoutMs:3000,evidenceFile:'android.json'}
  const target = {type:'android' as const,id:'mobile',enabled:true,command}
  const result = await runAndroidCommandAdapter(target,dir,{projectDir})
  assert.ok(result.ok); assert.match(result.notice,/no built-in ADB\/Appium\/Maestro runtime/)
  command.evidenceFile = '../outside.json'
  assert.equal((await runAndroidCommandAdapter(target,dir,{projectDir})).ok,false)
})
