import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { deliveryPattern, runPattern, UnsafeEvidencePath } from './triage.ts'
import { scanContent } from './sanitize-check.ts'

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
export const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

export function isValidId(value: string, kind: 'delivery' | 'run' | 'target' | 'acceptance'): boolean {
  const pattern = kind === 'acceptance' ? /^[A-Z][A-Z0-9_-]{1,31}$/ : kind === 'run' ? runPattern : deliveryPattern
  return typeof value === 'string' && pattern.test(value) && !RESERVED_WIN_NAMES.test(value)
}

function unsafe(): never { throw new UnsafeEvidencePath('Unsafe path: traversal, reserved name or symlink/junction') }
function checkParts(input: string) {
  if (!input || /^[\\/]{2}/.test(input) || (/^[a-z]:/i.test(input) && !path.isAbsolute(input))) unsafe()
  for (const part of input.slice(path.parse(input).root.length).split(/[\\/]/)) {
    if (!part || part === '.') continue
    if (/[. ]$|[\x00-\x1f<>:"|?*]/.test(part) || RESERVED_WIN_NAMES.test(part.replace(/ +\./g, '.'))) unsafe()
  }
}
function contained(root: string, target: string) {
  const rel = path.relative(root, target)
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) unsafe()
}

export function assertNoSymlinkChain(targetPath: string, stopAt?: string): void {
  checkParts(targetPath)
  const target = path.resolve(targetPath)
  if (stopAt) contained(path.resolve(stopAt), target)
  // Validate the anchor's ancestors too: the project itself may be a junction.
  let current = path.parse(target).root
  for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink() || !(stat.isDirectory() || (current === target && stat.isFile()))) unsafe()
    if (path.relative(current, fs.realpathSync.native(current))) unsafe()
  }
}

export function assertSafeSubpath(rootDir: string, relativeOrAbsTarget: string, opts: { allowMissing?: boolean } = {}): string {
  checkParts(relativeOrAbsTarget)
  const root = path.resolve(rootDir)
  const target = path.resolve(root, relativeOrAbsTarget.replaceAll('\\', '/'))
  assertNoSymlinkChain(target, root)
  if (!opts.allowMissing) fs.lstatSync(target)
  return target
}

type UrlCode = 'INVALID_URL' | 'BLOCKED_HOST' | 'NON_LOOPBACK_DENIED' | 'HOST_NOT_ALLOWED'
export function validateTargetUrl(rawUrl: string, security: { allowNonLoopback: boolean; allowedHosts: string[]; blockedHostPatterns?: string[] }, allowNonLoopbackFlag = false): {
  ok: boolean; url: URL; hostname: string; isLoopback: boolean; reason?: string; code?: UrlCode
} {
  const parsed = URL.parse(rawUrl)
  const url = parsed ?? new URL('about:blank')
  const hostname = url.hostname.toLowerCase()
  const isLoopback = LOOPBACK_HOSTS.has(hostname)
  const result = { url, hostname, isLoopback }
  const reject = (code: UrlCode, reason: string) => ({ ...result, ok: false, code, reason })
  if (!parsed || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    url.username = url.password = ''
    return reject('INVALID_URL', 'Expected HTTP(S) URL without credentials')
  }
  if (/(^|[.-])(prod|production|live)([.-]|$)/i.test(hostname) ||
      security.blockedHostPatterns?.some(pattern => new RegExp(pattern, 'i').test(hostname))) {
    return reject('BLOCKED_HOST', 'Blocked production or restricted host')
  }
  if (!isLoopback) {
    if (security.allowNonLoopback !== true || allowNonLoopbackFlag !== true) return reject('NON_LOOPBACK_DENIED', 'Requires config consent and --allow-non-loopback')
    if (!security.allowedHosts.some(host => host.toLowerCase() === hostname)) return reject('HOST_NOT_ALLOWED', 'Host is not allowlisted')
  }
  return { ...result, ok: true }
}

export function buildIsolatedEnv(sourceEnv: Record<string, string | undefined>, allowlist: string[] = [], denyVars: string[] = []): Record<string, string> {
  const allow = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', ...allowlist.map(k => k.toUpperCase())])
  const deny = new Set(['DATABASE_URL', 'DB_URL', 'GIT_DIR', 'GIT_WORK_TREE', ...denyVars.map(k => k.toUpperCase())])
  return Object.fromEntries(Object.entries(sourceEnv).filter(([key, value]) => {
    const name = key.toUpperCase()
    return value !== undefined && allow.has(name) && !deny.has(name) && !name.startsWith('PG')
  })) as Record<string, string>
}

export function assertReadOnlySelectSql(sql: string): void {
  const prohibited = /;|--|\/\*|\b(?:insert|update|delete|merge|truncate|alter|create|drop|grant|revoke|copy|call|do|execute|into|lock|set|set_config|nextval|setval|pg_sleep|for\s+(?:key\s+)?share|pg_notify|pg_advisory_lock|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_terminate_backend|pg_cancel_backend|lo_export|lo_import|lo_unlink|dblink|dblink_exec)\b/i
  if (typeof sql !== 'string' || !/^\s*select\s+\S/i.test(sql) || sql.includes('\0') || prohibited.test(sql)) {
    throw Error('Only a single read-only SELECT is allowed')
  }
}

// Apostrophes and unescaped path/query delimiters may occur in logged credentials.
const uriUserInfo = /(\b[a-z][a-z\d+.-]*:\/\/)[^\s"`]*@/gi
const standaloneToken = /\b(?:(?:sk-|gh[po]_|github_pat_)[a-zA-Z0-9_-]{12,}|AKIA[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g

export function redactText(text: string): string {
  return text.replace(uriUserInfo, '$1[REDACTED]@')
    .replace(standaloneToken, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(/((?:password|passwd|token|secret|api[-_]?key|connectionString)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}]+)/gi, '$1[REDACTED]')
}

export function assertNoPlaintextSecrets(obj: unknown, rawText?: string): void {
  function reject(): never { throw Error('Plaintext secret or sensitive path rejected; use environment variable names') }
  function visit(value: unknown, headerMap = false) {
    if (typeof value === 'string' && (redactText(value) !== value || scanContent('config.json', value).some(hit => hit.severity === 'error'))) reject()
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      // In a header map the key is an HTTP header, the value must be an env name.
      const reference = headerMap && typeof child === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(child)
      if (!reference && /(password|passwd|secret|token|api[-_]?key|connectionString|database_url|db_url|authorization|cookie)$/i.test(key)) reject()
      visit(child, key === 'headersEnvVars')
    }
  }
  visit(obj)
  if (rawText && /[a-z][\w+.-]*:\/\/[^\s/"?#]*@|\b(?:Bearer|Basic)\s+[^\s"',;]+/i.test(rawText)) reject()
  for (const input of new Set([JSON.stringify(obj), rawText])) {
    if (input && scanContent('config.json', input).some(hit => hit.severity === 'error')) reject()
  }
}

export function writeExclusive(filePath: string, content: string): void {
  assertNoSymlinkChain(filePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  assertNoSymlinkChain(filePath)
  fs.writeFileSync(filePath, content, { flag: 'wx', mode: 0o600 })
}
export function writeAtomic(filePath: string, content: string): void {
  assertNoSymlinkChain(filePath)
  const tmp = path.join(path.dirname(filePath), `.${randomUUID()}.tmp`)
  writeExclusive(tmp, content)
  try {
    assertNoSymlinkChain(filePath)
    fs.renameSync(tmp, filePath)
  } finally { fs.rmSync(tmp, { force: true }) }
}
export function readJsonSafe<T = unknown>(filePath: string): T {
  assertNoSymlinkChain(filePath)
  const input = fs.readFileSync(filePath, 'utf8')
  try { return JSON.parse(input) } catch { throw Error('Invalid JSON') }
}
