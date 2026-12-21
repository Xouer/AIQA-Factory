import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isolated } from './database.ts'

export interface SeedPrivilegeCheck {
  role: 'evidence' | 'app'
  sql: string
  expectedCode: '42501'
  inReadWriteTx?: boolean
}
export interface SeedDefinition {
  id: string
  description: string
  databaseName: string
  ddl: string[]
  fixtures: string[]
  grants: string[]
  privilegeChecks: SeedPrivilegeCheck[]
}
function requireIsolation() {
  isolated()
  const external = Object.keys(process.env).find(name => /^PG/i.test(name))
  if (external) throw Error(`External database settings refused: ${external}`)
}
const seeds = new Map<string, SeedDefinition>()
class InvalidSeed extends Error {}
function requireSeed(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new InvalidSeed(reason)
}
// Accept a narrow SQL subset rather than guessing the permissions of arbitrary SQL.
function statement(sql: string): string {
  const text = sql.trim().replace(/;$/, '').trim()
  requireSeed(text && !/;|--|\/\*|\*\//.test(text), 'Expected one SQL statement')
  return text
}
const column = /^([a-z_][a-z0-9_]{0,62})\s+(?:text|integer|int|bigint|boolean|date)(?:\s+(?:primary\s+key|not\s+null|unique))?$/i
const literal = String.raw`(?:'(?:[^'\\]|'')*'|-?\d+(?:\.\d+)?|true|false|null)`
const values = new RegExp(`^${literal}(?:\\s*,\\s*${literal})*$`, 'i')
function seedTables(def: SeedDefinition) {
  requireSeed(/^[a-z][a-z0-9_-]*\/v[1-9]\d*$/.test(def.id), 'Invalid seed ID')
  requireSeed(/^[a-z_][a-z0-9_]{0,62}$/.test(def.databaseName), 'Invalid database name')
  const tables = new Set<string>()
  for (const sql of def.ddl) {
    const match = /^create\s+table\s+([a-z_][a-z0-9_]{0,62})\s*\(([^()]+)\)$/i.exec(statement(sql))
    requireSeed(match, 'Invalid CREATE TABLE or table name')
    const columns = match[2].split(',').map(c => column.exec(c.trim())?.[1].toLowerCase())
    requireSeed(columns.every(Boolean) && columns.includes('state') && new Set(columns).size === columns.length, 'Invalid column definition')
    const table = match[1].toLowerCase()
    requireSeed(!tables.has(table), 'Duplicate table')
    tables.add(table)
  }
  requireSeed(tables.size, 'Missing table')
  for (const sql of def.fixtures) {
    const match = /^insert\s+into\s+(\w+)\s*(?:\(\s*[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*\s*\)\s*)?values\s*\(([\s\S]+)\)$/i.exec(statement(sql))
    requireSeed(match && tables.has(match[1].toLowerCase()) && values.test(match[2].trim()), 'Invalid fixture: literal values only')
  }
  const permissions = new Set<string>()
  requireSeed(def.grants.length, 'Missing grants')
  for (const sql of def.grants) {
    const match = /^grant\s+(select|update\s*\(\s*state\s*\))\s+on\s+(?:table\s+)?(\w+)\s+to\s+((?:app|evidence)(?:\s*,\s*(?:app|evidence))*)$/.exec(statement(sql).toLowerCase())
    requireSeed(match && tables.has(match[2]) && (match[1] === 'select' || match[3] === 'app'), 'Unsafe grant: evidence must be read-only')
    for (const role of match[3].split(/\s*,\s*/)) permissions.add(`${match[2]}:${role}:${match[1] === 'select' ? 'read' : 'write'}`)
  }
  requireSeed(permissions.size === tables.size * 3, 'Require app SELECT/UPDATE(state) and evidence SELECT on every table')
  const covered = new Set<string>()
  for (const probe of def.privilegeChecks) {
    const match = /^(?:update\s+(\w+)\s+set\s+state\s*=\s*state|delete\s+from\s+(\w+))\s+where\s+false$/i.exec(statement(probe.sql))
    requireSeed(match && tables.has((match[1] ?? match[2]).toLowerCase()) && probe.expectedCode === '42501' &&
      (probe.role === 'evidence' ? match[1] && probe.inReadWriteTx === true : probe.role === 'app' && match[2]), 'Invalid 42501 privilege check')
    covered.add(`${(match[1] ?? match[2]).toLowerCase()}:${probe.role}`)
  }
  requireSeed(covered.size === tables.size * 2, 'Both evidence and app require 42501 checks')
  return tables
}
export function validateSeedDefinition(def: SeedDefinition): void {
  seedTables(def)
}
export function registerSeed(def: SeedDefinition): void {
  validateSeedDefinition(def)
  requireSeed(!seeds.has(def.id), 'Duplicate seed ID')
  seeds.set(def.id, structuredClone(def))
}
export function getSeed(id: string): SeedDefinition | undefined { return structuredClone(seeds.get(id)) }
export function listSeeds(): SeedDefinition[] { return structuredClone([...seeds.values()]) }
registerSeed({
  id: 'orders/v1', description: 'ORD-001 initial DRAFT order', databaseName: 'aiqa_test',
  ddl: ['CREATE TABLE orders(id text PRIMARY KEY,state text NOT NULL)'],
  fixtures: ["INSERT INTO orders VALUES('QA-001','DRAFT')"],
  grants: ['GRANT SELECT ON orders TO evidence,app', 'GRANT UPDATE(state) ON orders TO app'],
  privilegeChecks: [
    { role: 'evidence', sql: 'UPDATE orders SET state=state WHERE false', expectedCode: '42501', inReadWriteTx: true },
    { role: 'app', sql: 'DELETE FROM orders WHERE false', expectedCode: '42501' }
  ]
})
interface Client { query(sql: string): Promise<unknown> }
// Clients are already connected as seed, evidence and app, respectively.
export async function applySeed(seedClient: Client, auditClient: Client, appClient: Client, def: SeedDefinition): Promise<void> {
  requireIsolation()
  const seed = structuredClone(def)
  const tables = seedTables(seed)
  // Verify every connection before sending any DDL or DML.
  for (const [role, client] of [['seed', seedClient], ['evidence', auditClient], ['app', appClient]] as const) {
    const identity = await client.query('SELECT current_user AS actor, current_database() AS db') as { rows?: { actor: string; db: string }[] }
    const row = identity?.rows?.[0]
    requireSeed(row?.actor === role && row.db === seed.databaseName, `Unexpected role or database for ${role}`)
  }
  for (const sql of [...seed.ddl, ...seed.fixtures, ...seed.grants]) await seedClient.query(sql)
  for (const table of tables) {
    // Zero rows, but PostgreSQL still checks privileges on the actual target columns.
    await auditClient.query(`SELECT * FROM ${table} WHERE false`)
    await appClient.query(`SELECT * FROM ${table} WHERE false`)
    await appClient.query(`UPDATE ${table} SET state=state WHERE false`)
  }
  for (const probe of seed.privilegeChecks) {
    const client = probe.role === 'app' ? appClient : auditClient
    if (probe.inReadWriteTx) await client.query('BEGIN READ WRITE')
    try {
      await client.query(probe.sql)
      throw new InvalidSeed(`${probe.role}: expected 42501 denial`)
    } catch (error) {
      if ((error as { code?: string })?.code !== probe.expectedCode) throw error
    } finally {
      if (probe.inReadWriteTx) await client.query('ROLLBACK')
    }
  }
}

function stat(path: string) { return lstatSync(path, { throwIfNoEntry: false }) }
function linked(path: string): boolean {
  const absolute = resolve(path)
  const parent = dirname(absolute)
  return (parent !== absolute && linked(parent)) || !!stat(absolute)?.isSymbolicLink()
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as { code?: string }).code !== 'ESRCH' }
}
function lifecycle(artifacts: string, runId: string) {
  if (linked(artifacts) || !stat(artifacts)) return null
  for (const delivery of readdirSync(artifacts, { withFileTypes: true })) {
    if (!delivery.isDirectory() || !/^[a-z][a-z0-9_-]{0,30}$/.test(delivery.name)) continue
    const file = join(artifacts, delivery.name, runId, 'lifecycle.json')
    if (linked(file) || !stat(file)?.isFile()) continue
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.cleanup !== 'string') {
        return { error: 'Invalid lifecycle.json structure' }
      }
      const { environment, database, cleanup, exitCode } = data
      return { environment, database, cleanup, exitCode }
    } catch {
      return { error: 'Unreadable or malformed lifecycle.json' }
    }
  }
  return null
}
function auditRun(localDir: string, artifacts: string, name: string) {
  const runId = name.slice(4)
  const dir = join(localDir, name)
  const marker = join(dir, 'stopped')
  const pidFile = join(dir, 'data', 'postmaster.pid')
  const optsFile = join(dir, 'data', 'postmaster.opts')
  const symlinkRisk = [marker, pidFile, optsFile].some(linked)
  const hasStoppedMarker = !symlinkRisk && !!stat(marker)?.isFile()
  const hasPidFile = !symlinkRisk && !!stat(pidFile)
  const lines = hasPidFile && stat(pidFile)?.isFile() ? readFileSync(pidFile, 'utf8').split(/\r?\n/) : []
  const opts = !symlinkRisk && stat(optsFile)?.isFile() ? readFileSync(optsFile, 'utf8') : ''
  const pid = /^[1-9]\d*$/.test(lines[0]) && Number(lines[0]) <= 2147483647 ? Number(lines[0]) : null
  const pidAlive = pid !== null && alive(pid)
  const bound = Number(lines[3] || /(?:-p["'\s]+|port\s*=\s*)(\d+)/.exec(opts)?.[1])
  const port = Number.isInteger(bound) && bound > 0 && bound < 65536 ? bound : null
  const clusterName = /cluster_name\s*=\s*["']?([\w.-]+)/.exec(opts)?.[1] ?? null
  const cleanable = !hasPidFile && hasStoppedMarker && readFileSync(marker, 'utf8') === `.local/${name}`
  const status = symlinkRisk ? 'suspicious_symlink' : pidAlive ? 'active_or_orphan_live' : cleanable ? 'cleanable' : 'orphan_stopped'
  const data = join(dir, 'data').replaceAll("'", "''")
  const lifecycleStatus = lifecycle(artifacts, runId)
  const recommendedAction = symlinkRisk ? `Inspect ${dir} without following links` : pidAlive
    ? `PID 可能已复用，先核验 postmaster.pid、目录归属及 cluster_name 后再停库：pg_ctl.exe -D '${data}' -m fast -w stop`
    : cleanable && resolve(localDir) === resolve('.local') && !lifecycleStatus?.error ? 'npm run demo:clean'
      : `Inspect ${join(dir, 'pg.log')} and verify ownership before manual cleanup`
  return { name, runId, status, hasStoppedMarker, hasPidFile, pid, pidAlive, port, clusterName, symlinkRisk,
    lifecycleStatus, recommendedAction }
}
export interface DbAuditReport {
  schemaVersion: '1.0'
  command: 'audit'
  isolatedEnv: boolean
  localDir: string
  summary: { total: number; cleanable: number; orphanStopped: number; activeLive: number; suspicious: number }
  runs: ReturnType<typeof auditRun>[]
}
export function auditLocalRuns({ localDir = '.local', artifactsDir = 'artifacts' }: { localDir?: string; artifactsDir?: string } = {}): DbAuditReport {
  requireIsolation()
  if (linked(localDir)) throw Error('Refusing linked local directory')
  const runs = (stat(localDir) ? readdirSync(localDir, { withFileTypes: true }) : [])
    .filter(d => /^run-[a-f0-9-]{36}$/.test(d.name) && (d.isDirectory() || d.isSymbolicLink()))
    .map(d => auditRun(localDir, artifactsDir, d.name))
  const count = (status: string) => runs.filter(run => run.status === status).length
  return { schemaVersion: '1.0', command: 'audit', isolatedEnv: true, localDir, runs,
    summary: { total: runs.length, cleanable: count('cleanable'), orphanStopped: count('orphan_stopped'),
      activeLive: count('active_or_orphan_live'), suspicious: count('suspicious_symlink') } }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2)
  let report: object
  let code = 2
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      json: { type: 'boolean' }, 'local-dir': { type: 'string' }, 'artifacts-dir': { type: 'string' }
    } })
    const [command, id] = positionals
    const localDir = values['local-dir'], artifactsDir = values['artifacts-dir']
    if (positionals.length !== (command === 'verify-seed' ? 2 : 1) || localDir === '' || artifactsDir === '' ||
      (command !== 'audit' && (localDir !== undefined || artifactsDir !== undefined))) throw Error('Invalid arguments')
    if (command === 'audit') {
      code = 3
      const audit = auditLocalRuns({ localDir, artifactsDir })
      report = audit
      code = audit.summary.total === audit.summary.cleanable && !audit.runs.some(run => run.lifecycleStatus?.error) ? 0 : 1
    } else if (command === 'list-seeds') {
      report = { schemaVersion: '1.0', command, seeds: listSeeds() }
      code = 0
    } else if (command === 'verify-seed') {
      const def = getSeed(id)
      if (!def) throw Error('Unknown seed ID')
      code = 1
      validateSeedDefinition(def)
      report = { schemaVersion: '1.0', command, id, ok: true }
      code = 0
    } else throw Error('Invalid command')
  } catch (error) {
    report = { schemaVersion: '1.0', ok: false, error: (error as Error).message }
  }
  console.log(JSON.stringify(report, null, args.includes('--json') ? 0 : 2))
  process.exitCode = code
}
