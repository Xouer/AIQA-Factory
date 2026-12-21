import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

class Refusal extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Refusal(message)
}
function git(cwd: string, ...args: string[]) {
  check(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE && !process.env.GIT_COMMON_DIR,
    'Git directory overrides are unsafe')
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true })
}
function rootOf(cwd: string) {
  return realpathSync(git(cwd, 'rev-parse', '--show-toplevel').trimEnd())
}
function stat(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  check(!info?.isSymbolicLink(), 'Symbolic links are not allowed')
  return info
}
export function validateWorktreeName(name: string): void {
  check(/^[a-z0-9][a-z0-9._-]{0,47}$/.test(name) && !name.includes('..') && !name.endsWith('.') &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(name), 'Invalid worktree name')
}
export function resolveSafeWorktreePath(repoRoot: string, name: string): string {
  validateWorktreeName(name)
  const root = resolve(repoRoot)
  const local = join(root, '.local')
  const safe = join(local, 'worktrees')
  const target = resolve(safe, name)
  check(relative(safe, target) === name, 'Path escaped worktree root')
  for (let path = target; ; path = dirname(path)) {
    const info = stat(path)
    check(!info || info.isDirectory(), 'Expected a directory')
    if (dirname(path) === path) break
  }
  return target
}
function checkBranch(branch: string) {
  check(!/^(?:refs\/heads\/)?(?:main|master|HEAD)$/i.test(branch) && !branch.startsWith('-') &&
    !branch.startsWith('refs/') && !branch.includes('@{') && branch.length > 0, 'Protected or invalid branch')
}
function registered(root: string) {
  return git(root, 'worktree', 'list', '--porcelain', '-z').split('\0\0').filter(Boolean).map(record => {
    const fields = record.split('\0')
    return { path: resolve(fields[0].slice('worktree '.length)),
      head: fields.find(f => f.startsWith('HEAD '))?.slice(5) ?? '',
      branch: fields.find(f => f.startsWith('branch '))?.slice('branch refs/heads/'.length) ?? 'HEAD' }
  })
}
function inspect(root: string, name: string, entries = registered(root)) {
  const path = resolveSafeWorktreePath(root, name)
  const entry = entries.find(e => !relative(path, e.path))
  check(entry && entry !== entries[0] && stat(join(path, '.git'))?.isFile(), 'Not a managed worktree')
  checkBranch(entry.branch)
  check(!relative(path, rootOf(path)), 'Unexpected worktree root')
  const branch = git(path, 'rev-parse', '--abbrev-ref', 'HEAD').trimEnd()
  check(branch === entry.branch, 'Worktree branch mismatch')
  const changedFiles = git(path, 'status', '--porcelain', '-z', '--untracked-files=all').split('\0').filter(Boolean)
  const activeRuns: string[] = []
  const local = join(path, '.local')
  if (stat(local)) {
    for (const run of readdirSync(local).filter(name => name.startsWith('run-'))) {
      const dir = join(local, run)
      const data = join(dir, 'data')
      if (stat(dir)?.isDirectory() && stat(data)?.isDirectory() && stat(join(data, 'postmaster.pid'))) activeRuns.push(run)
    }
  }
  return { name, path, branch, head: entry.head, dirty: !!changedFiles.length, changedFiles, activeRuns }
}
export interface WorktreeResult {
  schemaVersion: '1.0'
  action: string
  ok: boolean
  safeRoot: string
  worktree?: ReturnType<typeof inspect>
  worktrees?: ReturnType<typeof inspect>[]
  error: string | null
}
function result(root: string, action: string, payload: Partial<WorktreeResult>): WorktreeResult {
  return { schemaVersion: '1.0', action, ok: true, safeRoot: join(root, '.local', 'worktrees'), error: null, ...payload }
}
export function listWorktrees(cwd = process.cwd()): WorktreeResult {
  const root = rootOf(cwd)
  const entries = registered(root)
  const safe = join(root, '.local', 'worktrees')
  const worktrees = entries.slice(1).filter(e => !relative(safe, dirname(e.path))).map(e => inspect(root, basename(e.path), entries))
  return result(root, 'list', { worktrees })
}
export function createWorktree(name: string, options: { cwd?: string; branch?: string; from?: string } = {}): WorktreeResult {
  const root = rootOf(options.cwd ?? process.cwd())
  const path = resolveSafeWorktreePath(root, name)
  const branch = options.branch ?? `worktree/${name}`
  const from = options.from ?? 'HEAD'
  checkBranch(branch)
  check(from && !from.startsWith('-'), 'Invalid starting ref')
  check(!stat(path) && !registered(root).some(e => !relative(path, e.path)), 'Worktree already exists')
  check(/^\w[\w./-]*$/.test(branch) && !branch.includes('..'), 'Invalid branch name')
  check(!git(root, 'branch', '--list', branch).trim(), 'Branch already exists')
  const head = git(root, 'rev-parse', '--verify', '--end-of-options', `${from}^{commit}`).trim()
  git(root, 'worktree', 'add', '-b', branch, '--', path, head)
  return result(root, 'create', { worktree: inspect(root, name) })
}
export function getWorktreeStatus(name: string, cwd = process.cwd()): WorktreeResult {
  const root = rootOf(cwd)
  return result(root, 'status', { worktree: inspect(root, name) })
}
export function removeWorktree(name: string, cwd = process.cwd()): WorktreeResult {
  const root = rootOf(cwd)
  const worktree = inspect(root, name)
  // Git's clean status excludes ignored evidence. Fail closed even on a dangling link or unreadable directory.
  const artifacts = join(worktree.path, 'artifacts')
  let safe = false
  try {
    const info = lstatSync(artifacts, { throwIfNoEntry: false })
    safe = !info || (!info.isSymbolicLink() && info.isDirectory() && readdirSync(artifacts).length === 0)
  } catch { /* unreadable evidence must not be removed */ }
  check(safe, '保留证据，请先归档/移出 artifacts/')
  check(!worktree.dirty, 'Dirty worktree')
  check(!worktree.activeRuns.length, 'PostgreSQL PID file present')
  git(root, 'worktree', 'remove', '--', worktree.path)
  return result(root, 'remove', { worktree })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  let action = args[0]
  let report: WorktreeResult
  let parsed = false
  try {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      json: { type: 'boolean' }, branch: { type: 'string' }, from: { type: 'string' }
    } })
    action = positionals[0]
    if (!['list', 'create', 'status', 'remove'].includes(action) || positionals.length !== (action === 'list' ? 1 : 2) ||
      (action !== 'create' && (values.branch !== undefined || values.from !== undefined))) throw Error('Invalid arguments')
    parsed = true
    const name = positionals[1]
    report = action === 'list' ? listWorktrees() : action === 'create' ? createWorktree(name, values)
      : action === 'status' ? getWorktreeStatus(name) : removeWorktree(name)
  } catch (error) {
    process.exitCode = !parsed ? 2 : error instanceof Refusal ? 1 : 3
    report = result(process.cwd(), action ?? '', { ok: false, error: error instanceof Refusal ? error.message : parsed ? 'Git or filesystem operation failed' : 'Invalid arguments' })
  }
  console.log(JSON.stringify(report, null, args.includes('--json') ? 0 : 2))
}
