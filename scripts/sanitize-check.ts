import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const messages = {
  SECRET_TOKEN: 'Potential credential. Remove and rotate before release.',
  LOCAL_ABSOLUTE_PATH: 'Replace local user path with a placeholder.',
  PERSONAL_EMAIL: 'Review personal email before release.',
  INTERNAL_TASK_OR_HOST_ID: 'Review internal task or network address before release.',
  SENSITIVE_TRACKED_FILE: 'Sensitive file should not be tracked.'
}
type Rule = keyof typeof messages
export interface SanitizeFinding {
  file: string
  line: number
  rule: Rule
  severity: 'warn' | 'error'
  excerpt: string
  message: string
}
export interface SanitizeReport {
  schemaVersion: '1.0'
  ok: boolean
  scannedFiles: number
  summary: { errors: number; warnings: number }
  findings: SanitizeFinding[]
}
const tokens = new RegExp([
  'gh' + '[po]_[a-zA-Z0-9]{12,}', 'github' + '_pat_[a-zA-Z0-9_]{12,}',
  'AK' + 'IA[A-Z0-9]{16}', 's' + 'k-[a-zA-Z0-9_-]{12,}', 'AI' + 'za[a-zA-Z0-9_-]{20,}',
  'xo' + 'x[baprs]-[a-zA-Z0-9-]{10,}', '-----BE' + 'GIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----'
].join('|'), 'g')
const postgres = new RegExp('postgres' + String.raw`(?:ql)?:\/\/[^\s:/@]+:[^\s@]+@(\[[^\]]+\]|[^\s:/?#'"<>]+)`, 'gi')
const userPath = new RegExp(String.raw`(?:[a-z]:[\\/]+Users[\\/]+|/(?:Users|home)/)` + String.raw`(?!<user>[\\/]|<name>[\\/])[^\\/\r\n<>"'\x60]+[\\/]+`, 'gi')
const email = new RegExp(String.raw`[\w.%+-]+` + String.raw`@([a-z0-9.-]+\.[a-z]{2,}|localhost)\b`, 'gi')
const internal = new RegExp('task' + String.raw`_[a-f0-9]{8,}|\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b`, 'gi')
const sensitive = /(?:^|\/)(?:\.env(?:\.(?!example$)[^/]*)?|[^/]*\.(?:pem|key))$|(?:^|\/)(?:artifacts|\.local)\//i
function masked(value: string) {
  return value.length < 10 ? '****' : `${value.slice(0, 4)}****${value.slice(-3)}`
}
function* decodeCandidates(bytes: Buffer): Iterable<string> {
  const bom = bytes.length >= 2 ? bytes.readUInt16BE() : 0
  // Prefer real UTF-16 line breaks over a low byte that looks like LF in UTF-8.
  if (bom === 0xfffe || bom === 0xfeff) {
    yield new TextDecoder(bom === 0xfffe ? 'utf-16le' : 'utf-16be').decode(bytes)
  } else if (bytes.includes(0)) {
    yield new TextDecoder('utf-16le').decode(bytes)
    yield new TextDecoder('utf-16be').decode(bytes)
  }
  // Even a BOM only identifies the prefix: a later append may be plain UTF-8.
  yield new TextDecoder('utf-8').decode(bytes)
}
export function scanContent(filePath: string, content: string | Buffer): SanitizeFinding[] {
  const findings: SanitizeFinding[] = []
  const rawPath = filePath.replaceAll('\\', '/')
  const file = rawPath.replace(tokens, masked).replace(postgres, masked)
  // Match the nth occurrence across decodings, not line numbers inferred from raw bytes.
  // Keep repeated physical occurrences, even when they have identical masked excerpts.
  const seen = new Map<string, number>()
  const occurrences = new Map<string, number>()
  function add(line: number, rule: Rule, value: string) {
    const key = `${rule}:${value}`
    const ordinal = (occurrences.get(key) ?? 0) + 1
    occurrences.set(key, ordinal)
    if (ordinal <= (seen.get(key) ?? 0)) return
    seen.set(key, ordinal)
    const excerpt = masked(value)
    const severity = rule === 'PERSONAL_EMAIL' || rule === 'INTERNAL_TASK_OR_HOST_ID' ? 'warn' : 'error'
    findings.push({ file, line, rule, severity, excerpt, message: messages[rule] })
  }
  if (rawPath !== file) add(1, 'SECRET_TOKEN', file)
  if (sensitive.test(rawPath)) add(1, 'SENSITIVE_TRACKED_FILE', file)
  function scanLine(line: string, index: number) {
    for (const [value] of line.matchAll(tokens)) add(index + 1, 'SECRET_TOKEN', value)
    // Remove connection strings before email matching: a password is not a mailbox name.
    const remaining = line.replace(postgres, (value, host) => {
      if (!/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(host)) add(index + 1, 'SECRET_TOKEN', value)
      return ' '
    })
    for (const [value] of line.matchAll(userPath)) add(index + 1, 'LOCAL_ABSOLUTE_PATH', value)
    for (const [value, domain] of remaining.matchAll(email)) {
      if (!/^(?:example\.(com|org)|users\.noreply\.github\.com|localhost)$/i.test(domain)) add(index + 1, 'PERSONAL_EMAIL', value)
    }
    for (const [value] of line.matchAll(internal)) {
      if (value.includes('.') && value.split('.').some(n => Number(n) > 255)) continue
      add(index + 1, 'INTERNAL_TASK_OR_HOST_ID', value)
    }
  }
  seen.clear() // Filename findings are independent of the content.
  for (const text of typeof content === 'string' ? [content] : decodeCandidates(content)) {
    occurrences.clear()
    text.replaceAll('\0', '').split(/\r?\n/).forEach(scanLine)
  }
  return findings
}
function walk(cwd: string, dir = ''): string[] {
  const files: string[] = []
  for (const entry of readdirSync(join(cwd, dir), { withFileTypes: true })) {
    if (['node_modules', '.git', 'artifacts', '.local'].includes(entry.name)) continue
    const name = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...walk(cwd, name))
    else if (entry.isFile()) files.push(name)
  }
  return files
}
function readSafe(cwd: string, file: string) {
  let path = cwd
  for (const part of file.split('/')) {
    if (part === '..' || !part) throw Error('Invalid tracked path')
    path = join(path, part)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info || info.isSymbolicLink()) return Buffer.alloc(0)
  }
  return lstatSync(path).isFile() ? readFileSync(path) : Buffer.alloc(0)
}
function readGit(cwd: string, args: string[]): Buffer {
  const result = spawnSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  if (result.status !== 0) throw Error('Cannot inspect Git index')
  return result.stdout
}
export function runSanitizeCheck({ cwd = process.cwd(), strict = false }: { cwd?: string; strict?: boolean } = {}): SanitizeReport {
  cwd = resolve(cwd)
  const git = spawnSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' }, windowsHide: true })
  const missingGit = (git.error as { code?: string } | undefined)?.code === 'ENOENT'
  if (git.status !== 0 && !missingGit && !git.stderr?.includes('not a git repository')) throw Error('git ls-files failed')
  const files = git.status === 0 ? git.stdout.split('\0').filter(Boolean) : walk(cwd)
  const staged = new Set(git.status === 0 ? readGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMR',
    '--relative', '-z', '--', '.']).toString('utf8').split('\0').filter(Boolean) : [])
  const findings = files.flatMap(file => {
    const working = readSafe(cwd, file)
    const hits = scanContent(file, working)
    if (staged.has(file)) {
      const index = readGit(cwd, ['show', `:./${file}`])
      if (!index.equals(working)) {
        for (const hit of scanContent(file, index)) {
          if (!hits.some(h => h.line === hit.line && h.rule === hit.rule && h.excerpt === hit.excerpt)) {
            hits.push({ ...hit, message: `[index] ${hit.message}` })
          }
        }
      }
    }
    return hits
  })
  const errors = findings.filter(f => f.severity === 'error').length
  const warnings = findings.length - errors
  return { schemaVersion: '1.0', ok: errors === 0 && (!strict || !warnings), scannedFiles: files.length,
    summary: { errors, warnings }, findings }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  if (args.some(a => !['--strict', '--json'].includes(a)) || new Set(args).size !== args.length) {
    const error = 'Usage: sanitize-check.ts [--strict] [--json]'
    console.log(json ? JSON.stringify({ schemaVersion: '1.0', error }) : error)
    process.exitCode = 2
  } else {
    try {
      const report = runSanitizeCheck({ strict: args.includes('--strict') })
      if (json) console.log(JSON.stringify(report))
      else {
        for (const f of report.findings) console.log(`${f.file}:${f.line} ${f.severity} ${f.rule} ${f.excerpt} ${f.message}`)
        console.log(`${report.scannedFiles} files, ${report.summary.errors} errors, ${report.summary.warnings} warnings`)
      }
      process.exitCode = report.ok ? 0 : 1
    } catch {
      const error = 'Unable to scan repository'
      console.log(json ? JSON.stringify({ schemaVersion: '1.0', error }) : error)
      process.exitCode = 3
    }
  }
}
