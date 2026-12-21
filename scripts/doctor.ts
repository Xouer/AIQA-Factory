import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acceptance, baseline, sources } from './evidence.ts'

type Env = Record<string, string | undefined>
type Status = 'pass' | 'warn' | 'fail'
interface Check {
  id: string
  status: Status
  message: string
  details: Record<string, unknown>
  remediation: string | null
}
export interface DoctorReport {
  schemaVersion: '1.0'
  timestamp: string
  platform: string
  arch: string
  ok: boolean
  summary: Record<Status, number>
  checks: Check[]
}

export function runDoctor(options: { strict?: boolean; cwd?: string; env?: Env } = {}): DoctorReport {
  const cwd = resolve(options.cwd ?? '.')
  const env = options.env ?? process.env
  const win = process.platform === 'win32'
  const checks: Check[] = []
  const summary = { pass: 0, warn: 0, fail: 0 }
  function add(id: string, status: Status, message: string, remediation: string | null = null, details = {}) {
    checks.push({ id, status, message, remediation, details })
    summary[status]++
  }
  function command(file: string, args: string[], extra: Env = {}) {
    return execFileSync(file, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8',
      timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  function probe(id: string, remediation: string, run: () => string) {
    try { add(id, 'pass', run()) }
    catch { add(id, 'fail', `${id} check failed`, remediation) }
  }
  const [major, minor] = process.versions.node.split('.').map(Number)
  const supported = major > 24 || major === 24 && minor >= 12
  add('node_version', supported ? 'pass' : 'fail', `Node ${process.version} ${supported ? 'satisfies' : 'requires'} >=24.12.0`,
    supported ? null : 'Upgrade Node to >=24.12.0', { version: process.versions.node, required: '>=24.12.0' })
  probe('npm_cli', 'Install npm and check PATH', () => `npm ${win
    ? command('cmd.exe', ['/d', '/c', 'npm.cmd', '--version']) : command('npm', ['--version'])}`)
  function binaries(id: string, paths: string[]) {
    if (!win) return add(id, 'warn', 'Baseline requires Windows x64', 'Run the demo on Windows x64')
    probe(id, `Check ${paths.join(', ')}`, () => {
      if (!paths.every(path => statSync(resolve(cwd, path)).isFile())) throw Error()
      return 'Required binaries present'
    })
  }
  binaries('chrome_binary', ['C:/Program Files/Google/Chrome/Application/chrome.exe'])
  const keys = Object.keys(env).filter(key => env[key] !== undefined)
  const external = keys.filter(key => /^(PG.*|DATABASE_URL|DB_URL)$/i.test(key))
  const flags = keys.filter(key => /^AIQA_(FORMAL|FAULT)$/i.test(key))
  // Run the original process.env-based check in isolation, even with an injected environment.
  let isolated = true
  try {
    const db = new URL('./database.ts', import.meta.url).href
    command(process.execPath, ['--input-type=module', '-e', `import { isolated } from ${JSON.stringify(db)}; isolated()`])
  } catch { isolated = false }
  const names = [...external, ...flags]
  add('pg_env_isolation', external.length || !isolated ? 'fail' : flags.length ? 'warn' : 'pass',
    names.length ? `Environment variables set: ${names.join(', ')}` : isolated ? 'Isolated' : 'Isolation check unavailable',
    names.length ? 'Unset the listed variables' : isolated ? null : 'Check installed dependencies', { external, flags })
  const expected = { e2e: '0.26.1', '@e2e-dev/web': '0.17.2', pg: '8.23.1' }
  const invalid = Object.entries(expected).filter(([name, version]) => {
    try { return JSON.parse(readFileSync(resolve(cwd, 'node_modules', name, 'package.json'), 'utf8')).version !== version }
    catch { return true }
  }).map(([name]) => name)
  add('node_modules_deps', invalid.length ? 'fail' : 'pass', invalid.length ? `Missing or mismatched: ${invalid.join(', ')}` : 'Pinned versions installed',
    invalid.length ? 'Run npm ci' : null, { expected, invalid })
  binaries('embedded_pg_binary', ['initdb', 'pg_ctl', 'postgres'].map(name => `node_modules/@embedded-postgres/windows-x64/native/bin/${name}.exe`))
  probe('e2e_cli_compat', 'Restore e2e with npm ci', () => {
    const cli = resolve(cwd, 'node_modules/e2e/dist/cli/bin.js')
    for (const flag of ['--version', '--help']) {
      try {
        if (command(process.execPath, [cli, flag], { E2E_TELEMETRY_DISABLED: '1' })) return `e2e ${flag} available`
      } catch { /* older CLI may only support --help */ }
    }
    throw Error()
  })
  probe('git_available', 'Install Git and run inside the repository', () => {
    const version = command('git', ['--version'])
    if (command('git', ['rev-parse', '--is-inside-work-tree']) !== 'true') throw Error()
    return version
  })
  probe('baseline_integrity', 'Check the frozen case and acceptance specification', () => {
    const url = new URL('./evidence.ts', import.meta.url).href
    const hashes = cwd === process.cwd() ? sources() : JSON.parse(command(process.execPath,
      ['--input-type=module', '-e', `import { sources } from ${JSON.stringify(url)}; console.log(JSON.stringify(sources()))`]))
    if (hashes.caseHash !== baseline || hashes.specHash !== acceptance) throw Error()
    return 'Case and specification match baseline'
  })
  return { schemaVersion: '1.0', timestamp: new Date().toISOString(), platform: process.platform, arch: process.arch,
    ok: !summary.fail && !(options.strict && summary.warn), summary, checks }
}

export function formatDoctorText(report: DoctorReport): string {
  const { pass, warn, fail } = report.summary
  return [...report.checks.map(c => `[${c.status}] ${c.id}: ${c.message}${c.remediation ? ` — ${c.remediation}` : ''}`),
    `${report.ok ? 'OK' : 'BLOCKED'}: ${pass} pass, ${warn} warn, ${fail} fail`].join('\n')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  if (args.some(a => !['--json', '--strict'].includes(a)) || new Set(args).size !== args.length) {
    const error = 'Usage: doctor.ts [--json] [--strict]'
    console.log(json ? JSON.stringify({ schemaVersion: '1.0', error }) : error)
    process.exitCode = 2
  } else {
    const report = runDoctor({ strict: args.includes('--strict') })
    console.log(json ? JSON.stringify(report) : formatDoctorText(report))
    process.exitCode = report.ok ? 0 : 1
  }
}
