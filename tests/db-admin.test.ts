import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applySeed, auditLocalRuns, getSeed, listSeeds, registerSeed, validateSeedDefinition } from '../scripts/db-admin.ts'

const orders = () => getSeed('orders/v1')!
test('registration clones definitions and rejects duplicates and unsafe SQL', () => {
  const seed = orders()
  validateSeedDefinition(seed)
  seed.id = 'orders/v2'
  registerSeed(seed)
  seed.grants.length = 0
  assert.equal(getSeed(seed.id)!.grants.length, 2)
  assert.ok(listSeeds().some(def => def.id === seed.id))
  assert.throws(() => registerSeed(orders()), /Duplicate/)
  for (const changes of [{ databaseName: 'bad;db' }, { ddl: ['CREATE TABLE bad-name(id int)'] },
    { grants: ['GRANT UPDATE(state) ON orders TO app,evidence'] }, { grants: ['GRANT ALL ON orders TO PUBLIC'] },
    { fixtures: ['INSERT INTO orders VALUES(1); GRANT ALL ON orders TO evidence'] },
    { privilegeChecks: orders().privilegeChecks.slice(1) }]) {
    assert.throws(() => validateSeedDefinition({ ...orders(), ...changes }))
  }
})
test('seed validation requires all positive grants and literal-only DDL/DML', () => {
  for (const grants of [[], ['GRANT SELECT ON orders TO app,evidence'], ['GRANT UPDATE(id) ON orders TO app']]) {
    assert.throws(() => validateSeedDefinition({ ...orders(), grants }))
  }
  for (const ddl of ['CREATE TABLE orders(state text DEFAULT now())', 'CREATE TABLE orders(state text CHECK(current_user IS NOT NULL))']) {
    assert.throws(() => validateSeedDefinition({ ...orders(), ddl: [ddl] }))
  }
  for (const expression of ['now()', '(SELECT 1)', 'current_user', "'a' || 'b'", '1::text', "lower('DRAFT')"]) {
    assert.throws(() => validateSeedDefinition({ ...orders(), fixtures: [`INSERT INTO orders VALUES('QA-001',${expression})`] }))
  }
  validateSeedDefinition({ ...orders(), fixtures: ["INSERT INTO orders(id,state) VALUES('O''Brien','DRAFT')"] })
})
function clients(options: { wrongRole?: string; wrongDb?: string; fail?: string; allow?: string } = {}) {
  const history: string[] = []
  const client = (role: string) => ({ async query(sql: string) {
    const entry = `${role}:${sql}`
    history.push(entry)
    if (sql.includes('current_user') && sql.includes('current_database()')) {
      return { rows: [{ actor: options.wrongRole === role ? 'other' : role, db: options.wrongDb === role ? 'other' : 'aiqa_test' }] }
    }
    if (entry.startsWith(options.fail ?? '!')) throw Error('unexpected')
    if (options.allow !== role && /^(evidence:UPDATE|app:DELETE)/.test(entry)) throw Object.assign(Error(), { code: '42501' })
  } })
  return { history, apply: () => applySeed(client('seed'), client('evidence'), client('app'), orders()) }
}
test('identity mismatch on any client blocks all writes', async () => {
  for (const role of ['seed', 'evidence', 'app']) {
    for (const options of [{ wrongRole: role }, { wrongDb: role }]) {
      const mock = clients(options)
      await assert.rejects(mock.apply(), /role or database/)
      assert.ok(mock.history.every(sql => sql.includes('current_user')))
    }
  }
})
test('app SELECT/UPDATE and evidence SELECT must succeed before negative probes', async () => {
  for (const fail of ['app:SELECT *', 'app:UPDATE', 'evidence:SELECT *']) {
    const mock = clients({ fail })
    await assert.rejects(mock.apply(), /unexpected/)
    assert.ok(!mock.history.includes('evidence:BEGIN READ WRITE'))
  }
})
test('applySeed requires two actual 42501 denials and rolls back on probe failure', async () => {
  const mock = clients()
  await mock.apply()
  assert.deepEqual(mock.history.slice(-4), ['evidence:BEGIN READ WRITE', `evidence:${orders().privilegeChecks[0].sql}`,
    'evidence:ROLLBACK', `app:${orders().privilegeChecks[1].sql}`])
  for (const allow of ['app', 'evidence']) await assert.rejects(clients({ allow }).apply(), /42501/)
  const bad = clients({ fail: 'evidence:UPDATE' })
  await assert.rejects(bad.apply(), /unexpected/)
  assert.equal(bad.history.at(-1), 'evidence:ROLLBACK')
})
test('audit checks marker, pid, options, lifecycle and symlinks without changing files', t => {
  const root = mkdtempSync(join(tmpdir(), 'db-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const localDir = join(root, 'scratch'), artifactsDir = join(root, 'evidence')
  const make = () => {
    const name = `run-${randomUUID()}`
    mkdirSync(join(localDir, name, 'data'), { recursive: true })
    return name
  }
  const clean = make(), bad = make(), live = make(), stale = make()
  writeFileSync(join(localDir, clean, 'stopped'), `.local/${clean}`)
  writeFileSync(join(localDir, bad, 'stopped'), `.local/${bad}\n`)
  const data = join(localDir, live, 'data')
  const pidFile = join(data, 'postmaster.pid')
  const content = `${process.pid}\n${data}\n0\n54321\n`
  writeFileSync(pidFile, content)
  writeFileSync(join(data, 'postmaster.opts'), 'postgres "-c" "cluster_name=test_cluster"')
  writeFileSync(join(localDir, stale, 'data', 'postmaster.pid'), '0')
  const evidence = join(artifactsDir, 'delivery', live.slice(4))
  mkdirSync(evidence, { recursive: true })
  writeFileSync(join(evidence, 'lifecycle.json'), JSON.stringify({ cleanup: 'failed' }))
  symlinkSync(data, join(localDir, `run-${randomUUID()}`), 'junction')
  const report = auditLocalRuns({ localDir, artifactsDir })
  assert.deepEqual(report.summary, { total: 5, cleanable: 1, orphanStopped: 2, activeLive: 1, suspicious: 1 })
  const active = report.runs.find(r => r.name === live)!
  assert.equal(active.port, 54321)
  assert.equal(active.clusterName, 'test_cluster')
  assert.equal(active.lifecycleStatus?.cleanup, 'failed')
  assert.match(active.recommendedAction, /postmaster\.pid.*目录归属.*cluster_name.*pg_ctl\.exe -D .* -m fast -w stop/)
  assert.ok(active.recommendedAction.includes(data))
  assert.ok(report.runs.find(r => r.name === clean)!.recommendedAction.includes(localDir))
  assert.equal(readFileSync(pidFile, 'utf8'), content)
})
test('custom audit marks malformed lifecycle without interrupting other runs or claiming cleanup is safe', t => {
  const root = mkdtempSync(join(tmpdir(), 'audit custom-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const localDir = join(root, 'custom scratch'), artifactsDir = join(root, 'records')
  const ids = [randomUUID(), randomUUID()]
  for (const id of ids) {
    const dir = join(localDir, `run-${id}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'stopped'), `.local/run-${id}`)
    const archive = join(artifactsDir, 'sample', id)
    mkdirSync(archive, { recursive: true })
    writeFileSync(join(archive, 'lifecycle.json'), id === ids[0] ? '{bad' : '{"cleanup":"complete"}')
  }
  const child = spawnSync(process.execPath, ['scripts/db-admin.ts', 'audit', '--local-dir', localDir,
    '--artifacts-dir', artifactsDir, '--json'], { encoding: 'utf8' })
  assert.equal(child.status, 1)
  const report = JSON.parse(child.stdout)
  assert.equal(report.summary.total, 2)
  assert.match(report.runs.find(r => r.runId === ids[0]).lifecycleStatus.error, /malformed lifecycle/)
  assert.equal(report.runs.find(r => r.runId === ids[1]).lifecycleStatus.cleanup, 'complete')
  assert.ok(report.runs.every(r => r.recommendedAction.includes(localDir)))
})
test('CLI rejects unknown seed and external database settings without leaking values', () => {
  for (const [args, status] of [[['verify-seed', 'orders/v1'], 0], [['verify-seed', 'missing'], 2], [['audit'], 3]] as const) {
    const child = spawnSync(process.execPath, ['scripts/db-admin.ts', ...args, '--json'], {
      encoding: 'utf8', env: { ...process.env, PGHOST: 'do-not-print-this' }
    })
    assert.equal(child.status, status)
    assert.equal(JSON.parse(child.stdout).schemaVersion, '1.0')
    assert.ok(!child.stdout.includes('do-not-print-this'))
  }
})
