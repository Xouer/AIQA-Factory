import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadExternalConfig, type VerifyConfig } from './ext-config.ts'
import { assertSafeSubpath, validateTargetUrl } from './ext-safety.ts'

type Status = 'pass' | 'skip' | 'warn' | 'fail'
type Env = Record<string, string | undefined>
export interface ExternalDoctorReport {
  schemaVersion: '1.0'; ok: boolean; platform: string; verifyMode: VerifyConfig['mode']
  summary: Record<Status, number>; checks: { id: string; status: Status; message: string }[]
}
function runnable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch { return false }
}
function locate(executable: string, cwd: string, env: Env) {
  const dirs = [cwd, ...(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)]
  const extensions = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')] : ['']
  return dirs.some(dir => extensions.some(ext => runnable(path.resolve(dir, executable + ext))))
}
export function runExternalDoctor(projectDir: string, options: { configPath?: string; strict?: boolean; env?: Env } = {}): ExternalDoctorReport {
  const { config } = loadExternalConfig(projectDir, options.configPath)
  const env = options.env ?? process.env
  const { verify, security, server } = config
  const checks: ExternalDoctorReport['checks'] = []
  const summary = { pass: 0, skip: 0, warn: 0, fail: 0 }
  function add(id: string, status: Status, message: string) {
    checks.push({ id, status, message })
    summary[status]++
  }
  function dependency(name: string) {
    try {
      const file = fileURLToPath(import.meta.resolve(name))
      add(name, fs.statSync(file).isFile() ? 'pass' : 'fail', 'Engine module resolved')
    } catch { add(name, 'fail', 'Missing engine dependency') }
  }
  const [major, minor] = process.versions.node.split('.').map(Number)
  add('node', major > 24 || (major === 24 && minor >= 12) ? 'pass' : 'fail', `${process.version} (requires >=24.12)`)
  dependency('e2e')
  dependency('@e2e-dev/web')
  add('config', 'pass', 'Configuration valid')
  const active = assertSafeSubpath(projectDir, '.aiqa/baseline.json', { allowMissing: true })
  const frozen = fs.lstatSync(active, { throwIfNoEntry: false })?.isFile()
  add('baseline', frozen ? 'pass' : 'warn', frozen ? 'Baseline present' : 'Run aiqa baseline freeze before delivery')
  const targets = config.targets.filter(t => t.enabled)
  const urls = targets.flatMap(t => t.type === 'android' ? [] : [t.baseUrl!])
  if (server?.enabled) {
    urls.push(server.baseUrl)
    if (server.healthCheck) urls.push(server.healthCheck.url)
  }
  if (verify.mode === 'api-only') urls.push(new URL(verify.apiOnly!.url, targets.find(t => t.type === 'api')?.baseUrl).href)
  // Check static policy only; only the runner can authorize an actual network request.
  const policy = urls.map(url => validateTargetUrl(url, security, true))
  const blocked = policy.find(result => !result.ok)
  if (blocked) add('security', 'fail', blocked.reason!)
  else if (policy.some(result => !result.isLoopback)) add('security', 'warn', 'Non-loopback run requires --allow-non-loopback')
  else add('security', 'pass', 'Loopback only')
  const web = targets.filter(t => t.type === 'web')
  if (web.length) {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA, 'C:/Program Files', 'C:/Program Files (x86)']
    const defaults = process.platform === 'win32' ? roots.flatMap(root => root ? [path.join(root, 'Google/Chrome/Application/chrome.exe'), path.join(root, 'Microsoft/Edge/Application/msedge.exe')] : []) : []
    const found = web.every(t => [t.chromePath, env.AIQA_CHROME_PATH, ...defaults].some(file => file && runnable(file)))
    add('chrome', found ? 'pass' : 'fail', found ? 'Browser executable located' : 'Set AIQA_CHROME_PATH to Chrome or Edge')
    const cdp = found && typeof WebSocket === 'function' && typeof fetch === 'function'
    add('cdp', cdp ? 'pass' : 'fail', 'CDP client prerequisites only; live handshake deferred to isolated run')
  }
  function probeCommand(id: string, command: { executable: string; cwd?: string }) {
    const cwd = assertSafeSubpath(projectDir, command.cwd ?? '.', { allowMissing: true })
    const found = fs.existsSync(cwd) && locate(command.executable, cwd, env)
    add(id, found ? 'pass' : 'fail', found ? 'Executable located' : 'Check command.executable and cwd')
  }
  for (const t of targets) if (t.type === 'android') {
    probeCommand(`android:${t.id}`, t.command!)
    add(`adapter:${t.id}`, 'pass', 'android target runs via external command adapter only; no built-in ADB/Appium/Maestro runtime')
  }
  if (verify.mode === 'command') probeCommand('command', verify.command!)
  if (verify.mode === 'postgres') {
    dependency('pg')
    const key = verify.postgres!.connectionEnvVar
    const present = !!env[key]?.trim()
    add('db_check', present ? 'pass' : 'fail', `${key}: ${present ? 'set' : 'missing'}`)
  } else add('db_check', 'skip', `skipped (verify.mode=${verify.mode})`)
  return { schemaVersion: '1.0', platform: process.platform, verifyMode: verify.mode, checks, summary,
    ok: !summary.fail && !(options.strict && summary.warn) }
}
export function formatExternalDoctorText(report: ExternalDoctorReport): string {
  return [`AIQA doctor (${report.platform}, ${report.verifyMode}): ${report.ok ? 'OK' : 'FAILED'}`,
    ...report.checks.map(c => `[${c.status}] ${c.id}: ${c.message}`)].join('\n')
}
