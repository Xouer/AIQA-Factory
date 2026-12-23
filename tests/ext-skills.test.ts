import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installProjectSkills, listPackagedSkills, resolveEngineRoot } from '../scripts/ext-skills.ts'

test('locates the packaged files independently of project cwd', () => {
  assert.equal(resolveEngineRoot(), path.resolve(import.meta.dirname, '..'))
  const { items, engineVersion } = listPackagedSkills()
  assert.ok(engineVersion)
  assert.equal(items.filter(item => item.relativePath.endsWith('/SKILL.md')).length, 4)
  assert.deepEqual(new Set(items.map(i => i.kind)), new Set(['skill', 'role', 'template']))
  for (const item of items) assert.match(item.sha256, /^[a-f0-9]{64}$/)
})
test('manifest, repeat install, conflicts, explicit force and destination safety', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const first = installProjectSkills(root)
  assert.ok(first.ok && fs.existsSync(first.manifestPath))
  assert.equal(first.destination, path.join(root, '.aiqa/skills'))
  assert.deepEqual(installProjectSkills(root).skipped, first.installed)
  const file = path.join(first.destination, 'skills/plan/SKILL.md')
  const original = fs.readFileSync(file, 'utf8')
  const guide = path.join(first.destination, 'EXTERNAL-CLI.md')
  const instructions = fs.readFileSync(guide, 'utf8')
  assert.match(instructions, /aiqa triage <runDir> --project <dir>/)
  assert.doesNotMatch(instructions, /aiqa triage .*--delivery/)
  fs.unlinkSync(guide)
  fs.writeFileSync(file, 'edited')
  const result = installProjectSkills(root)
  assert.equal(result.ok, false)
  assert.deepEqual(result.conflicts, ['skills/plan/SKILL.md'])
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited')
  assert.ok(!fs.existsSync(guide))
  assert.ok(installProjectSkills(root, { force: true }).ok)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.ok(fs.existsSync(guide))
  assert.equal(installProjectSkills(root, { agent: 'codex' }).destination, path.join(root, '.agents/skills/aiqa'))
  for (const dest of ['../other', '.git/hooks', '.aiqa/artifacts/rel1', 'CON']) assert.throws(() => installProjectSkills(root, { dest }))
})
