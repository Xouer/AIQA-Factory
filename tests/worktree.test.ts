import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { validateWorktreeName, resolveSafeWorktreePath, createWorktree, listWorktrees, getWorktreeStatus, removeWorktree } from '../scripts/worktree.ts'

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'worktree-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  return cwd
}
test('names reject traversal, reserved names and path separators', () => {
  for (const value of ['', '.hidden', '..', 'a..b', 'a/b', 'a\\b', '-name', 'X', 'a'.repeat(49), 'con', 'aux.txt']) {
    assert.throws(() => validateWorktreeName(value))
  }
  validateWorktreeName('abc.01_2-x')
})
test('reject links in the target and its parents', t => {
  for (const parts of [['.local'], ['.local', 'worktrees'], ['.local', 'worktrees', 'task']]) {
    const cwd = fixture(t)
    const external = fixture(t)
    mkdirSync(join(cwd, ...parts.slice(0, -1)), { recursive: true })
    symlinkSync(external, join(cwd, ...parts), 'junction')
    assert.throws(() => resolveSafeWorktreePath(cwd, 'task'), /links/)
  }
})
test('isolated local clone: create, list, block unsafe removals, remove clean checkout', t => {
  const cwd = fixture(t)
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', '--local', process.cwd(), cwd])
  for (const branch of ['HEAD', 'main', 'master', 'refs/heads/main']) {
    assert.throws(() => createWorktree('sample', { cwd, branch }), /Protected/)
  }
  assert.throws(() => removeWorktree('absent', cwd), /managed/)
  const created = createWorktree('sample', { cwd }).worktree!
  assert.equal(created.branch, 'worktree/sample')
  assert.equal(created.dirty, false)
  assert.equal(listWorktrees(cwd).worktrees![0].head, created.head)
  assert.throws(() => createWorktree('sample', { cwd }), /exists/)
  const file = join(created.path, 'new-file')
  writeFileSync(file, 'keep')
  assert.equal(getWorktreeStatus('sample', cwd).worktree!.dirty, true)
  assert.throws(() => removeWorktree('sample', cwd), /Dirty/)
  assert.equal(existsSync(file), true)
  rmSync(file)
  const data = join(created.path, '.local', 'run-sample', 'data')
  mkdirSync(data, { recursive: true })
  const pid = join(data, 'postmaster.pid')
  writeFileSync(pid, String(process.pid))
  assert.deepEqual(getWorktreeStatus('sample', cwd).worktree!.activeRuns, ['run-sample'])
  assert.throws(() => removeWorktree('sample', cwd), /PID/)
  rmSync(pid)
  assert.equal(removeWorktree('sample', cwd).ok, true)
  assert.equal(existsSync(created.path), false)
  assert.deepEqual(listWorktrees(cwd).worktrees, [])
})
test('ignored evidence, empty nested directories and linked artifacts block clean worktree removal', t => {
  const cwd = fixture(t)
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', '--local', process.cwd(), cwd])
  const { path } = createWorktree('proof', { cwd }).worktree!
  const artifacts = join(path, 'artifacts')
  const run = join(artifacts, 'sample', 'run-id')
  mkdirSync(run, { recursive: true })
  const manifest = join(run, 'manifest.json')
  const bytes = Buffer.from('{"original":true}\n')
  writeFileSync(manifest, bytes)
  assert.equal(getWorktreeStatus('proof', cwd).worktree!.dirty, false)
  const child = spawnSync(process.execPath, [resolve('scripts/worktree.ts'), 'remove', 'proof', '--json'], { cwd, encoding: 'utf8' })
  assert.equal(child.status, 1)
  assert.match(JSON.parse(child.stdout).error, /保留证据.*artifacts\//)
  assert.deepEqual(readFileSync(manifest), bytes)
  unlinkSync(manifest)
  assert.throws(() => removeWorktree('proof', cwd), /保留证据/)
  rmSync(artifacts, { recursive: true })
  symlinkSync(fixture(t), artifacts, 'junction')
  assert.throws(() => removeWorktree('proof', cwd), /保留证据/)
})
test('CLI distinguishes policy, arguments and Git failure', t => {
  for (const [cwd, args, code] of [[process.cwd(), ['remove', '../bad'], 1], [process.cwd(), ['remove', 'sample', '--force'], 2],
    [fixture(t), ['list'], 3]] as const) {
    const child = spawnSync(process.execPath, [resolve('scripts/worktree.ts'), ...args, '--json'], { cwd, encoding: 'utf8' })
    assert.equal(child.status, code)
    assert.equal(JSON.parse(child.stdout).ok, false)
  }
})
