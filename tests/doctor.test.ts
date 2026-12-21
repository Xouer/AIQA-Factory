import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { runDoctor, formatDoctorText } from '../scripts/doctor.ts'

test('doctor respects injected cwd and environment without disclosing values or changing process state', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'doctor-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const original = process.cwd()
  const secret = 'private-value-not-for-display'
  const report = runDoctor({ cwd, env: { ...process.env, PGHOST: secret, DB_URL: secret, DATABASE_URL: secret } })
  assert.equal(process.cwd(), original)
  assert.equal(report.schemaVersion, '1.0')
  assert.equal(report.ok, false)
  assert.deepEqual(report.checks.map(c => c.id), ['node_version', 'npm_cli', 'chrome_binary', 'pg_env_isolation',
    'node_modules_deps', 'embedded_pg_binary', 'e2e_cli_compat', 'git_available', 'baseline_integrity'])
  for (const i of [3, 4, 5, 6, 7, 8]) assert.notEqual(report.checks[i].status, 'pass')
  assert.match(formatDoctorText(report), /PGHOST/)
  assert.ok(!JSON.stringify(report).includes(secret))
  assert.equal(Object.values(report.summary).reduce((a, b) => a + b), 9)
})

test('formal and fault flags warn and strict mode blocks', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|DB_URL|DATABASE_URL)/i.test(key)))
  const report = runDoctor({ strict: true, env: { ...env, AIQA_FAULT: 'start', AIQA_FORMAL: '1' } })
  assert.equal(report.checks[3].status, 'warn')
  assert.match(report.checks[3].message, /AIQA_FAULT/)
  assert.equal(report.ok, false)
})

test('invalid JSON-mode arguments return code 2 and a single JSON document', () => {
  const child = spawnSync(process.execPath, ['scripts/doctor.ts', '--json', '--unknown'], { encoding: 'utf8' })
  assert.equal(child.status, 2)
  assert.equal(JSON.parse(child.stdout).schemaVersion, '1.0')
})
