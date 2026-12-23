import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initExternalProject, loadExternalConfig } from '../scripts/ext-config.ts'
import { computeBaseline, freezeBaseline, verifyBaseline } from '../scripts/ext-baseline.ts'

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initExternalProject(root)
  return { root, ...loadExternalConfig(root) }
}
test('immutable version snapshot; conflict does not change active baseline', t => {
  const { root, config, configPath } = setup(t)
  const frozen = freezeBaseline(root, config, { note: 'first' })
  assert.ok(frozen.ok)
  const original = fs.readFileSync(frozen.archivePath, 'utf8')
  assert.ok(freezeBaseline(root, config).ok)
  fs.writeFileSync(path.join(root, 'server.mjs'), 'changed')
  assert.ok(verifyBaseline(root, config).ok)
  fs.appendFileSync(path.join(root, config.project.specPath), 'update')
  assert.equal(freezeBaseline(root, config).ok, false)
  assert.equal(fs.readFileSync(frozen.activePath, 'utf8'), original)
  assert.equal(fs.readFileSync(frozen.archivePath, 'utf8'), original)
  config.project.acceptanceVersion = 'v2'
  fs.writeFileSync(configPath, JSON.stringify(config))
  assert.ok(freezeBaseline(root, config).ok)
  assert.ok(verifyBaseline(root, config).ok)
  assert.equal(fs.readdirSync(path.dirname(frozen.archivePath)).length, 2)
})
test('sorted recursive matches, custom config, added/removed/modified and no matches', t => {
  const { root, configPath } = setup(t)
  const renamed = path.join(root, 'custom.json')
  fs.renameSync(configPath, renamed)
  const { config } = loadExternalConfig(root, renamed)
  const dir = path.join(root, config.cases.dir)
  fs.mkdirSync(path.join(dir, 'nested'))
  fs.writeFileSync(path.join(dir, 'nested/a.e2e.ts'), 'A')
  fs.writeFileSync(path.join(dir, 'ignore.js'), 'ignore')
  const before = computeBaseline(root, config)
  assert.deepEqual(Object.keys(before.cases), ['.aiqa/cases/nested/a.e2e.ts', '.aiqa/cases/sample.e2e.ts'])
  assert.equal(freezeBaseline(root, config).bundleHash, before.bundleHash)
  fs.renameSync(path.join(dir, 'sample.e2e.ts'), path.join(dir, 'new.e2e.ts'))
  fs.appendFileSync(path.join(dir, 'nested/a.e2e.ts'), 'more')
  fs.appendFileSync(renamed, '\n')
  const report = verifyBaseline(root, config)
  assert.equal(report.ok, false)
  assert.deepEqual(report.added, ['.aiqa/cases/new.e2e.ts'])
  assert.deepEqual(report.removed, ['.aiqa/cases/sample.e2e.ts'])
  assert.deepEqual(report.modified, ['.aiqa/cases/nested/a.e2e.ts', 'custom.json'])
  fs.rmSync(dir, { recursive: true })
  assert.equal(verifyBaseline(root, config).removed.length, 2)
  assert.throws(() => freezeBaseline(root, config))
})
test('case directory junction cannot escape into unchecked tree', t => {
  const { root, config } = setup(t)
  fs.symlinkSync(root, path.join(root, config.cases.dir, 'linked'), 'junction')
  assert.throws(() => computeBaseline(root, config), /junction/)
})
