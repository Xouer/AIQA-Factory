import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import type { ExternalConfig, TargetConfig } from './ext-config.ts'
import { assertReadOnlySelectSql, assertSafeSubpath, buildIsolatedEnv, readJsonSafe, redactText, validateTargetUrl } from './ext-safety.ts'

export interface VerifyResult {
  schemaVersion: '1.0'
  mode: ExternalConfig['verify']['mode']
  ok: boolean
  observed: unknown
  elapsedMs: number
  readOnlyVerified: boolean
  meta: Record<string, unknown>
}
type Command = { executable: string; args: string[]; cwd?: string; timeoutMs: number }
type Options = { env?: Record<string, string | undefined>; projectDir: string; spawnImpl?: unknown }

export { assertReadOnlySelectSql }

export function assertCommand(executable: string, args: string[]) {
  const name = path.win32.basename(executable).trim().replace(/\.(exe|com)$/i, '')
  if (!name || /^(?:cmd|command|powershell|pwsh|(?:ba|da|z|k|c|fi)?sh|wsl)$/i.test(name) ||
      !Array.isArray(args) || !args.every(a => typeof a === 'string')) throw Error('Expected executable and argv without a shell')
}

async function execute(command: Command, options: Options, extra = {}) {
  const { executable, args, timeoutMs } = command
  assertCommand(executable, args)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error('Invalid command timeout')
  const cwd = assertSafeSubpath(options.projectDir, command.cwd ?? '.')
  const start = (options.spawnImpl ?? spawn) as typeof spawn
  const child = start(executable, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...buildIsolatedEnv(options.env ?? process.env), ...extra } })
  return await new Promise<{exitCode: number; stdout: string}>((resolve, reject) => {
    let failure = '', stdout = ''
    const timeout = setTimeout(() => { failure = 'Command timeout'; child.kill('SIGKILL') }, timeoutMs)
    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', chunk => {
      if (failure) return
      stdout += chunk
      if (stdout.length > 1024 * 1024) { failure = 'Command output too large'; child.kill('SIGKILL') }
    })
    child.once('error', () => { clearTimeout(timeout); reject(Error('Command failed to start')) })
    child.once('close', code => {
      clearTimeout(timeout)
      if (failure) reject(Error(failure))
      else resolve({ exitCode: code ?? -1, stdout })
    })
  })
}

export function extractValue(data: unknown, key: string): unknown {
  let current: any = data
  for (const part of key.split('.')) {
    if (current == null || !Object.hasOwn(current, part)) return undefined
    current = current[part]
  }
  return current
}

export async function runVerifier(config: ExternalConfig, options: Options & {
  allowNonLoopbackFlag?: boolean; fetchImpl?: typeof fetch; pgClientFactory?: (conn: string) => Promise<unknown>; observedFromReload?: unknown
}): Promise<VerifyResult> {
  const started = performance.now(), env = options.env ?? process.env
  const { verify, security } = config, { mode } = verify
  const meta: Record<string, unknown> = {}
  let readOnlyVerified = false
  function result(ok: boolean, observed: unknown = null): VerifyResult {
    return { schemaVersion: '1.0', mode, ok, observed, elapsedMs: Math.ceil(performance.now() - started), readOnlyVerified, meta }
  }
  function allow(url: string) {
    const check = validateTargetUrl(url, security, options.allowNonLoopbackFlag)
    if (!check.ok) throw Error(check.reason)
  }
  try {
    if (mode === 'reload') {
      meta.strategy = verify.reload!.strategy
      if (options.observedFromReload === undefined) throw Error('Missing reload observation')
      return result(true, options.observedFromReload)
    }
    if (mode === 'api-only') {
      const api = verify.apiOnly!, target = config.targets.find(t => t.enabled && t.type === 'api')
      if (!['GET','HEAD'].includes(api.method)) throw Error('Read-only GET or HEAD required')
      const url = new URL(api.url, target?.baseUrl)
      allow(url.href)
      const headers = new Headers()
      for (const [key, variable] of Object.entries({ ...target?.headersEnvVars, ...api.headersEnvVars })) {
        if (!env[variable]) throw Error('Missing API header environment variable')
        headers.set(key, env[variable]!)
      }
      headers.set('Cache-Control', 'no-store')
      const response = await (options.fetchImpl ?? fetch)(url.href, { method: api.method, headers,
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(config.budgets.reopenTimeoutMs) })
      Object.assign(meta, { method: api.method, status: response.status })
      if (response.status !== (api.expectedStatus ?? 200)) throw Error(`Unexpected readback status ${response.status}`)
      const body = api.method === 'HEAD' ? { status: response.status, headers: Object.fromEntries(response.headers) } : await response.json()
      if (api.method === 'HEAD' && (api.extractPath === 'headers' || /authorization|cookie|api-key|token/i.test(api.extractPath))) throw Error('Sensitive response header')
      const observed = extractValue(body, api.extractPath)
      if (observed === undefined) throw Error('Missing API readback field')
      readOnlyVerified = true
      return result(true, observed)
    }
    if (mode === 'postgres') {
      const pg = verify.postgres!
      assertReadOnlySelectSql(pg.query)
      if (pg.requireReadOnlySession !== true) throw Error('Read-only session required')
      const conn = env[pg.connectionEnvVar]
      if (!conn) throw Error('Missing postgres environment variable')
      const url = URL.parse(conn)
      if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || /[%\\]/.test(url.hostname) ||
          [...url.searchParams.keys()].some(k => k !== 'sslmode')) throw Error('Invalid postgres connection')
      allow(`http://${url.host}`)
      const timeout = config.budgets.reopenTimeoutMs
      const client: any = options.pgClientFactory ? await options.pgClientFactory(conn) :
        new (await import('pg')).Client({ connectionString: conn, connectionTimeoutMillis: timeout, query_timeout: timeout, statement_timeout: timeout })
      try {
        await client.connect()
        await client.query('BEGIN TRANSACTION READ ONLY')
        try {
          const session = (await client.query("SELECT current_setting('transaction_read_only') AS readonly, current_user AS actor")).rows[0]
          if ((session?.readonly ?? session?.current_setting) !== 'on') throw Error('Read-only session not verified')
          readOnlyVerified = true
          Object.assign(meta, { readonly: 'on', actor: session.actor })
          const { rows } = await client.query(pg.query, pg.params ?? [])
          if (rows.length !== 1 || !Object.hasOwn(rows[0], pg.expectedColumn)) throw Error('Expected one readback row and column')
          const observed = rows[0][pg.expectedColumn]
          if (JSON.stringify(observed).includes(conn)) throw Error('Sensitive query result')
          return result(true, observed)
        } finally { await client.query('ROLLBACK') }
      } finally { await client.end() }
    }
    if (mode !== 'command') throw Error('Invalid verify mode')
    const { stdout, exitCode } = await execute(verify.command!, options)
    meta.exitCode = exitCode
    if (exitCode !== 0) throw Error('Verifier command failed')
    let value
    try { value = JSON.parse(stdout) } catch { throw Error('Invalid verifier JSON') }
    if (value?.schemaVersion !== '1.0' || typeof value.ok !== 'boolean' || !Object.hasOwn(value, 'observed')) throw Error('Invalid verifier schema')
    return result(value.ok, value.observed)
  } catch (error) {
    // Driver exceptions may include arbitrary pieces of the connection string.
    meta.error = redactText(mode === 'postgres' ? 'Postgres read-only verification failed' : String(error))
    return result(false)
  }
}

export async function runAndroidCommandAdapter(target: TargetConfig, runDir: string, options: Options = { projectDir: process.cwd() }) {
  const notice = 'android target runs via external command adapter only; no built-in ADB/Appium/Maestro runtime'
  let exitCode = -1
  try {
    if (target.type !== 'android' || !target.command) throw Error('Android command required')
    const evidencePath = assertSafeSubpath(runDir, target.command.evidenceFile, { allowMissing: true })
    if (!evidencePath.endsWith('.json') || fs.existsSync(evidencePath)) throw Error('Expected new JSON evidence')
    const output = await execute(target.command, options, { AIQA_RUN_DIR: runDir, AIQA_EVIDENCE_FILE: evidencePath })
    exitCode = output.exitCode
    if (exitCode !== 0) throw Error('Android command failed')
    const evidence = readJsonSafe(evidencePath)
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw Error('Invalid Android evidence')
    return { ok: true, exitCode, notice, evidencePath }
  } catch (error) { return { ok: false, exitCode, notice, error: redactText(String(error)) } }
}
