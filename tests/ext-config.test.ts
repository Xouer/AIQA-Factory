import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initExternalProject, loadExternalConfig, ConfigValidationError, validateExternalConfig, type VerifyConfig } from '../scripts/ext-config.ts'

function project(t: TestContext, verifyMode?: VerifyConfig['mode']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  assert.equal(initExternalProject(root, { verifyMode }).createdFiles.length, 3)
  return { root, ...loadExternalConfig(root) }
}
test('init defaults to no DB, leaves formal sign-off blank and refuses replacement', t => {
  const { root, config, rawText, sha256 } = project(t)
  assert.equal(config.verify.mode, 'api-only')
  assert.doesNotMatch(rawText, /postgres|connectionEnvVar/)
  assert.equal(config.project.formalAcceptanceConfirmed, false)
  assert.match(fs.readFileSync(path.join(root, config.project.specPath), 'utf8'), /签收人：\n/)
  assert.match(sha256, /^[a-f0-9]{64}$/)
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false)
  assert.equal(initExternalProject(root).ok, false)
  assert.equal(initExternalProject(root, { force: true, name: 'changed' }).ok, true)
  assert.equal(loadExternalConfig(root).config.project.name, 'changed')
})
test('generated sample case records reopen elapsedMs and persistenceId assertion message', t => {
  const { root, config } = project(t)
  const sample = fs.readFileSync(path.join(root, config.cases.dir, 'sample.e2e.ts'), 'utf8')
  assert.match(sample, /createBudget\(budgets\?\.reopenTimeoutMs/)
  assert.match(sample, /savePageEvidence\(\{[^}]*elapsedMs:\s*reopen\.elapsed\(\)/)
  assert.match(sample, /config\?\.checkpoints\.persistenceId/)
  assert.match(sample, /expect\(status,\s*persistenceId\)\.toBe\('ENABLED'\)/)
  assert.ok(sample.includes(config.checkpoints.persistenceId))
})
test('all four modes and their guardrails', t => {
  for (const mode of ['api-only', 'reload', 'postgres', 'command'] as const) {
    const { config } = project(t, mode)
    assert.equal(config.verify.mode, mode)
    assert.throws(() => validateExternalConfig({ ...config, verify: { mode } }), ConfigValidationError)
    const v = config.verify
    if (v.postgres) v.postgres.query = 'SELECT 1; DELETE FROM settings'
    if (v.command) v.command.executable = 'cmd.exe'
    if (v.reload) Object.assign(v.reload, { strategy: 'skip' })
    if (v.apiOnly) Object.assign(v.apiOnly, { method: 'POST' })
    assert.throws(() => validateExternalConfig(config), ConfigValidationError)
  }
})
test('invalid budgets, workers, targets, paths and plaintext rejected without echoes', t => {
  const { config, root, configPath } = project(t)
  for (const key of Object.keys(config.budgets)) for (const n of [0, -1, 1.5, NaN, Infinity, '5']) {
    assert.throws(() => validateExternalConfig({ ...config, budgets: { ...config.budgets, [key]: n } }), ConfigValidationError)
  }
  config.targets[1].headersEnvVars = { 'X-API-Key': 'QA_HEADER', Authorization: 'QA_AUTH' }
  assert.doesNotThrow(() => validateExternalConfig(config, JSON.stringify(config)))
  const target = config.targets[0]
  for (const override of [null, { targets: [] }, { targets: [target, target] }, { targets: [{ ...target, enabled: false }] },
    { verify: { mode: 'unknown' } }, { cases: { ...config.cases, workers: 2 } }, { cases: { ...config.cases, retries: 1 } },
    { cases: { ...config.cases, include: ['../*'] } }, { project: { ...config.project, specPath: 'NUL.txt' } },
    { server: { enabled: true, baseUrl: target.baseUrl, startCommand: 'node server.js' } }, { nested: { secret: 'unsafe' } }]) {
    assert.throws(() => validateExternalConfig(override && { ...config, ...override }), ConfigValidationError)
  }
  const value = 'mock' + 'sensitive'
  fs.writeFileSync(configPath, JSON.stringify({ ...config, password: value }))
  assert.throws(() => loadExternalConfig(root), e => e instanceof ConfigValidationError && !e.message.includes(value))
})
