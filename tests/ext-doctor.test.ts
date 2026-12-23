import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initExternalProject, loadExternalConfig, type VerifyConfig } from '../scripts/ext-config.ts'
import { runExternalDoctor, formatExternalDoctorText } from '../scripts/ext-doctor.ts'

function setup(t: TestContext, verifyMode: VerifyConfig['mode']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initExternalProject(root, { verifyMode })
  const { config, configPath } = loadExternalConfig(root)
  config.targets[0].enabled = false
  const save = () => fs.writeFileSync(configPath, JSON.stringify(config))
  save()
  return { root, config, save }
}
test('API and reload skip database checks; missing baseline warns only unless strict', t => {
  for (const mode of ['api-only', 'reload'] as const) {
    const { root } = setup(t, mode)
    const report = runExternalDoctor(root, { env: {} })
    assert.equal(report.schemaVersion, '1.0')
    assert.equal(report.ok, true)
    assert.ok(formatExternalDoctorText(report).includes(`db_check: skipped (verify.mode=${mode})`))
    assert.equal(report.checks.some(c => ['pg', 'chrome'].includes(c.id)), false)
    assert.equal(runExternalDoctor(root, { strict: true }).ok, false)
  }
})
test('postgres checks engine module and env presence, never value', t => {
  const { root, config } = setup(t, 'postgres')
  const name = config.verify.postgres!.connectionEnvVar
  const sentinel = 'should-not-' + 'appear'
  assert.equal(runExternalDoctor(root, { env: {} }).ok, false)
  const report = runExternalDoctor(root, { env: { [name]: sentinel } })
  assert.ok(report.ok && report.checks.some(c => c.id === 'pg'))
  assert.ok(formatExternalDoctorText(report).includes(name))
  assert.ok(!JSON.stringify(report).includes(sentinel))
})
test('only enabled android command gets probed', t => {
  const { root, config, save } = setup(t, 'api-only')
  const command = { executable: 'absent-command', args: [], evidenceFile: 'verify.json', timeoutMs: 10 }
  config.targets.push({ id: 'mobile', type: 'android', enabled: false, command })
  save()
  assert.ok(runExternalDoctor(root).ok)
  config.targets[2].enabled = true
  save()
  assert.equal(runExternalDoctor(root).ok, false)
  command.executable = process.execPath
  save()
  assert.ok(runExternalDoctor(root).ok)
})
