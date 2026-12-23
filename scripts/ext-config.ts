import fs from 'node:fs'
import path from 'node:path'
import { digest } from './evidence.ts'
import { assertNoPlaintextSecrets, assertReadOnlySelectSql, assertSafeSubpath, isValidId, RESERVED_WIN_NAMES, writeAtomic, writeExclusive } from './ext-safety.ts'

export const CONFIG_SCHEMA_VERSION = '1.0'
type Scalar = string | number | boolean
type Headers = Record<string, string>
export interface CommandConfig { executable: string; args: string[]; cwd?: string; timeoutMs: number }
export interface TargetConfig {
  id: string; type: 'web' | 'api' | 'android'; enabled: boolean; baseUrl?: string
  chromePath?: string; headless?: boolean; headersEnvVars?: Headers
  command?: CommandConfig & { evidenceFile: string }
}
export interface ServerConfig {
  enabled: boolean; baseUrl: string; startCommand?: string[]; cwd?: string; stopTimeoutMs?: number; envAllowlist?: string[]
  healthCheck?: { url: string; expectedStatus?: number; intervalMs?: number; timeoutMs?: number }
}
export interface VerifyConfig {
  mode: 'api-only' | 'reload' | 'postgres' | 'command'
  apiOnly?: { method: 'GET' | 'HEAD'; url: string; headersEnvVars?: Headers; expectedStatus: number; extractPath: string; freshContext?: boolean }
  reload?: { strategy: 'reopen' | 'hard-reload'; readySelector?: string }
  postgres?: { connectionEnvVar: string; query: string; params?: Scalar[]; expectedColumn: string; requireReadOnlySession: true }
  command?: CommandConfig & { outputSchemaVersion: '1.0' }
}
export interface BudgetConfig { actionTimeoutMs: number; assertionTimeoutMs: number; reopenTimeoutMs: number; runTimeoutMs: number }
export interface CasesConfig { dir: string; include: string[]; workers: 1; retries: 0 }
export interface SecurityConfig { allowNonLoopback: boolean; allowedHosts: string[]; blockedHostPatterns?: string[]; requireCleanGit?: boolean }
export interface CheckpointAssertion {
  id: string; label: string; source: 'page' | 'api' | 'verify'; jsonPath: string
  expected: Scalar; phaseAExpected?: Scalar; persistenceCritical: boolean
}
export interface CheckpointSpec { persistenceId: string; requiredScreenshots: string[]; assertions: CheckpointAssertion[] }
export interface ExternalConfig {
  schemaVersion: '1.0'
  project: { name: string; acceptanceId: string; acceptanceVersion: string; specPath: string; formalAcceptanceConfirmed: boolean }
  targets: TargetConfig[]; server?: ServerConfig; verify: VerifyConfig; budgets: BudgetConfig
  cases: CasesConfig; security: SecurityConfig; checkpoints: CheckpointSpec
}
export class ConfigValidationError extends Error { name = 'ConfigValidationError' }
function check(valid: unknown, field: string): asserts valid {
  if (!valid) throw new ConfigValidationError(`Invalid configuration: ${field}`)
}
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0')
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(text)
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)
const bool = (v: unknown) => typeof v === 'boolean'
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
const status = (v: number) => positive(v) && v >= 100 && v <= 599
const envName = (v: unknown) => text(v) && /^[A-Z_][A-Z0-9_]*$/i.test(v)
const record = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
const headers = (v?: Headers) => v === undefined || (record(v) && Object.entries(v).every(([k, name]) => /^[\w-]+$/.test(k) && envName(name)))
const safeRelative = (v: string, glob = false) => text(v) && !path.win32.isAbsolute(v) && !v.includes(':') &&
  v.split(/[\\/]/).every(part => part === '.' || (!/[. ]$|[<>"|\x00-\x1f]/.test(part) && !RESERVED_WIN_NAMES.test(part) && (glob || !/[?*]/.test(part))))
function http(value: string, base?: string) {
  const url = text(value) && URL.parse(value, base)
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
}
function executable(value: string) {
  if (!text(value) || /[\r\n]/.test(value)) return false
  const shell = /^(?:cmd|command|powershell|pwsh|(?:ba|da|z|k|c|fi)?sh|wsl)(?:\.(?:exe|com))?(?:\s|$)/i
  return !shell.test(value.trim()) && !shell.test(path.win32.basename(value).trim())
}
function command(c: CommandConfig | undefined, field: string): asserts c is CommandConfig {
  check(c && executable(c.executable), field + '.executable')
  check(Array.isArray(c.args) && c.args.every(a => typeof a === 'string' && !a.includes('\0')), field + '.args')
  check(positive(c.timeoutMs), field + '.timeoutMs')
  check(c.cwd === undefined || safeRelative(c.cwd), field + '.cwd')
}
function validateVerify(v: VerifyConfig, targets: TargetConfig[]) {
  check(v && ['api-only', 'reload', 'postgres', 'command'].includes(v.mode), 'verify.mode')
  const { apiOnly: api, reload, postgres: pg, command: cmd } = v
  if (v.mode === 'api-only' || api !== undefined) {
    check(api && ['GET', 'HEAD'].includes(api.method), 'verify.apiOnly.method')
    check(http(api.url, targets.find(t => t.enabled && t.type === 'api')?.baseUrl), 'verify.apiOnly.url')
    check(headers(api.headersEnvVars) && status(api.expectedStatus) && text(api.extractPath) &&
      (api.freshContext === undefined || bool(api.freshContext)), 'verify.apiOnly')
  }
  if (v.mode === 'reload' || reload !== undefined) {
    check(reload && ['reopen', 'hard-reload'].includes(reload.strategy) && (reload.readySelector === undefined || text(reload.readySelector)), 'verify.reload')
  }
  if (v.mode === 'postgres' || pg !== undefined) {
    check(pg && text(pg.connectionEnvVar) && /^[A-Z][A-Z0-9_]{1,63}$/.test(pg.connectionEnvVar), 'verify.postgres.connectionEnvVar')
    check(!('url' in pg) && pg.requireReadOnlySession === true && text(pg.expectedColumn), 'verify.postgres (read-only session required)')
    try { assertReadOnlySelectSql(pg.query) }
    catch { throw new ConfigValidationError('Invalid configuration: verify.postgres.query (single read-only SELECT required)') }
    check(pg.params === undefined || (Array.isArray(pg.params) && pg.params.every(scalar)), 'verify.postgres.params')
  }
  if (v.mode === 'command' || cmd !== undefined) {
    command(cmd, 'verify.command')
    check(cmd.outputSchemaVersion === '1.0', 'verify.command.outputSchemaVersion')
  }
}

export function validateExternalConfig(raw: unknown, rawText?: string): ExternalConfig {
  try { assertNoPlaintextSecrets(raw, rawText) } catch { throw new ConfigValidationError('Plaintext credentials or sensitive paths are forbidden; reference environment variables') }
  const c = raw as ExternalConfig
  check(c?.schemaVersion === CONFIG_SCHEMA_VERSION, 'schemaVersion')
  const { project: p, targets, server: s, budgets, cases, security, checkpoints: cp } = c
  check(p && text(p.name), 'project.name')
  check(isValidId(p.acceptanceId, 'acceptance'), 'project.acceptanceId')
  check(text(p.acceptanceVersion) && /^v[1-9]\d*$/.test(p.acceptanceVersion), 'project.acceptanceVersion')
  check(safeRelative(p.specPath), 'project.specPath')
  check(bool(p.formalAcceptanceConfirmed), 'project.formalAcceptanceConfirmed')
  check(Array.isArray(targets) && targets.some(t => t?.enabled === true), 'targets (at least one enabled)')
  const ids = new Set<string>()
  targets.forEach((t, i) => {
    const key = `targets[${i}]`
    check(t && isValidId(t.id, 'target') && !ids.has(t.id), key + '.id')
    ids.add(t.id)
    check(bool(t.enabled) && ['web', 'api', 'android'].includes(t.type), key + '.type/enabled')
    if (t.type !== 'android') check(http(t.baseUrl!), key + '.baseUrl')
    if (t.type === 'android' && (t.enabled || t.command !== undefined)) {
      command(t.command, key + '.command')
      check(safeRelative(t.command.evidenceFile) && /\.json$/i.test(t.command.evidenceFile), key + '.command.evidenceFile')
    }
    check(headers(t.headersEnvVars), key + '.headersEnvVars')
    check((t.chromePath === undefined || text(t.chromePath)) && (t.headless === undefined || bool(t.headless)), key + '.chromePath/headless')
  })
  if (s !== undefined) {
    check(s && bool(s.enabled) && http(s.baseUrl), 'server.baseUrl/enabled')
    check(s.cwd === undefined || safeRelative(s.cwd), 'server.cwd')
    check(s.startCommand === undefined || (strings(s.startCommand) && executable(s.startCommand[0])), 'server.startCommand')
    check(s.envAllowlist === undefined || (strings(s.envAllowlist) && s.envAllowlist.every(envName)), 'server.envAllowlist')
    check(s.stopTimeoutMs === undefined || positive(s.stopTimeoutMs), 'server.stopTimeoutMs')
    const h = s.healthCheck
    if (h !== undefined) check(h && http(h.url) && (h.expectedStatus === undefined || status(h.expectedStatus)) &&
      (h.intervalMs === undefined || positive(h.intervalMs)) && (h.timeoutMs === undefined || positive(h.timeoutMs)), 'server.healthCheck')
  }
  validateVerify(c.verify, targets)
  for (const field of ['actionTimeoutMs', 'assertionTimeoutMs', 'reopenTimeoutMs', 'runTimeoutMs'] as const) check(budgets && positive(budgets[field]), `budgets.${field}`)
  check(cases && safeRelative(cases.dir), 'cases.dir')
  check(strings(cases.include) && cases.include.length && cases.include.every(g => safeRelative(g, true)), 'cases.include')
  check(cases.workers === 1 && cases.retries === 0, 'cases.workers/retries')
  check(security && bool(security.allowNonLoopback) && strings(security.allowedHosts), 'security.allowNonLoopback/allowedHosts')
  check(security.allowedHosts.every(host => host === '::1' || /^(?:[a-z0-9_.-]+|\[[a-f0-9:]+\])$/i.test(host) && URL.canParse(`http://${host}`)), 'security.allowedHosts (host names only)')
  check(security.requireCleanGit === undefined || bool(security.requireCleanGit), 'security.requireCleanGit')
  if (security.blockedHostPatterns !== undefined) {
    check(strings(security.blockedHostPatterns), 'security.blockedHostPatterns')
    try { security.blockedHostPatterns.forEach(pattern => new RegExp(pattern, 'i')) } catch { check(false, 'security.blockedHostPatterns') }
  }
  check(cp && text(cp.persistenceId), 'checkpoints.persistenceId')
  check(strings(cp.requiredScreenshots) && cp.requiredScreenshots.every(name => /^[\w.-]+$/.test(name) && name !== '.' && safeRelative(name)), 'checkpoints.requiredScreenshots')
  check(Array.isArray(cp.assertions) && cp.assertions.length, 'checkpoints.assertions')
  const names = new Set<string>()
  cp.assertions.forEach((a, i) => {
    check(a && text(a.id) && !names.has(a.id) && text(a.label) && ['page', 'api', 'verify'].includes(a.source) && text(a.jsonPath) &&
      scalar(a.expected) && (a.phaseAExpected === undefined || scalar(a.phaseAExpected)) && bool(a.persistenceCritical), `checkpoints.assertions[${i}]`)
    names.add(a.id)
  })
  return c
}

// Track custom --config paths without injecting engine metadata into user JSON.
const sources = new WeakMap<ExternalConfig, string>()
export function configSource(config: ExternalConfig) { return sources.get(config) ?? 'aiqa.config.json' }
export function loadExternalConfig(projectDir: string, configPath = 'aiqa.config.json') {
  configPath = assertSafeSubpath(projectDir, configPath)
  const bytes = fs.readFileSync(configPath)
  const rawText = bytes.toString('utf8')
  let raw: unknown
  try { raw = JSON.parse(rawText) } catch { throw new ConfigValidationError('Invalid configuration JSON') }
  const config = validateExternalConfig(raw, rawText)
  for (const file of [config.project.specPath, config.cases.dir, config.server?.cwd, config.verify.command?.cwd, ...config.targets.map(t => t.command?.cwd)]) {
    if (file) assertSafeSubpath(projectDir, file, { allowMissing: true })
  }
  sources.set(config, configPath)
  return { config, configPath, rawText, sha256: digest(bytes) }
}

const sample = `import { test } from '@e2e-dev/web'
import { expect } from 'e2e'
import { createBudget, readExternalContext, saveApiEvidence, savePageEvidence } from 'aiqa/runtime'

// Adapt the selectors and API route to the application before freezing.
test('APP-001 persistence', async ({ app, screen, browser }) => {
  const { budgets, config } = readExternalContext()
  const persistenceId = config?.checkpoints.persistenceId ?? 'APP-001 persistence'
  await app.open('/')
  const [response] = await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/api/settings' }),
    screen.getByRole('button', { name: 'Save' }).tap()
  ])
  saveApiEvidence({ write: { httpStatus: response.status } })
  expect(response.status).toBe(200)
  const reopen = createBudget(budgets?.reopenTimeoutMs ?? 5000)
  await app.open('/')
  const status = await screen.getByTestId('status').textContent()
  savePageEvidence({ elapsedMs: reopen.elapsed(), reopened: { status } })
  expect(status, persistenceId).toBe('ENABLED')
})
`
export function initExternalProject(projectDir: string, options: { verifyMode?: VerifyConfig['mode']; name?: string; force?: boolean } = {}) {
  projectDir = path.resolve(projectDir)
  const baseUrl = 'http://127.0.0.1:4173'
  const mode = options.verifyMode ?? 'api-only'
  const verify: VerifyConfig = { mode }
  if (mode === 'api-only') verify.apiOnly = { method: 'GET', url: `${baseUrl}/api/settings`, expectedStatus: 200, extractPath: 'status', freshContext: true }
  if (mode === 'reload') verify.reload = { strategy: 'reopen' }
  if (mode === 'postgres') verify.postgres = { connectionEnvVar: 'AIQA_READ_URL', query: 'SELECT status FROM settings', expectedColumn: 'status', requireReadOnlySession: true }
  if (mode === 'command') verify.command = { executable: 'node', args: ['.aiqa/verify.mjs'], timeoutMs: 5000, outputSchemaVersion: '1.0' }
  const config = validateExternalConfig({
    schemaVersion: '1.0', project: { name: options.name ?? path.basename(projectDir), acceptanceId: 'APP-001', acceptanceVersion: 'v1', specPath: '.aiqa/spec/acceptance.md', formalAcceptanceConfirmed: false },
    targets: [{ id: 'web', type: 'web', enabled: true, baseUrl, headless: true }, { id: 'api', type: 'api', enabled: true, baseUrl }], verify,
    budgets: { actionTimeoutMs: 5000, assertionTimeoutMs: 5000, reopenTimeoutMs: 5000, runTimeoutMs: 120000 },
    cases: { dir: '.aiqa/cases', include: ['**/*.e2e.ts'], workers: 1, retries: 0 },
    security: { allowNonLoopback: false, allowedHosts: ['127.0.0.1', 'localhost', '::1'] },
    checkpoints: { persistenceId: 'APP-001 persistence', requiredScreenshots: [], assertions: [
      { id: 'write_http', label: 'Save response', source: 'api', jsonPath: 'write.httpStatus', expected: 200, persistenceCritical: false },
      { id: 'reopened', label: 'Reopened status', source: 'page', jsonPath: 'reopened.status', expected: 'ENABLED', persistenceCritical: true },
      { id: 'readback', label: 'Independent readback', source: 'verify', jsonPath: 'observed', expected: 'ENABLED', persistenceCritical: true }
    ] }
  })
  const files = new Map([
    ['aiqa.config.json', JSON.stringify(config, null, 2) + '\n'],
    [config.project.specPath, '# APP-001 / v1\n\n保存后重新打开页面，状态与独立回查结果均为 ENABLED。\n\n## 人工正式签收\n\n签收人：\n\n日期：\n\n结论：\n\n备注：\n'],
    ['.aiqa/cases/sample.e2e.ts', sample]
  ])
  const createdFiles: string[] = [], skippedFiles: string[] = []
  for (const name of files.keys()) {
    const file = assertSafeSubpath(projectDir, name, { allowMissing: true })
    if (!options.force && fs.existsSync(file)) skippedFiles.push(name)
  }
  if (!skippedFiles.length) for (const [name, content] of files) {
    const file = assertSafeSubpath(projectDir, name, { allowMissing: true })
    if (options.force && fs.existsSync(file)) writeAtomic(file, content)
    else writeExclusive(file, content)
    createdFiles.push(name)
  }
  return { ok: !skippedFiles.length, projectDir, createdFiles, skippedFiles, gitignoreAdvice: ['.aiqa/artifacts/', '.aiqa/local/'] }
}
