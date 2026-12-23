import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { digest, hash } from './evidence.ts'
import { assertNoSymlinkChain, assertSafeSubpath, isValidId, readJsonSafe, writeExclusive } from './ext-safety.ts'
import type { ExternalConfig } from './ext-config.ts'
import { extractValue } from './ext-verifier.ts'

type Phase = 'A' | 'B' | 'single'
type Parent = { runId: string; manifest: string; lifecycle: string }
type Json = Record<string, any>
export interface ExternalManifest {
  schemaVersion: '1.0'; deliveryId: string; runId: string; phase: Phase; parent: Parent | null
  origin: 'live'; baselineHash: string; verifyMode: ExternalConfig['verify']['mode']; configHash?: string
  startedAt: string; endedAt: string; exitCode: number; native: string | null; files: Record<string,string>
}
export interface InspectedExternalRun {
  runDir: string; manifest: ExternalManifest; lifecycle: Json; manifestHash: string; lifecycleHash: string
  data: Json; links: string[]; problems: string[]; actualFiles: Record<string,string>
  page?: Json; api?: Json; verify?: Json; native?: Json; screenshots?: Json; timeout?: Json
}
const report = 'native/report.json', index = 'screenshots/index.json'
const sha = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const object = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v)
const safe = (key: string) => !!key && !/[\\:\x00-\x1f]/.test(key) && key.split('/').every(p => p && p !== '.' && p !== '..')
function scan(root: string) {
  assertNoSymlinkChain(root)
  const files: Record<string,string> = Object.create(null)
  function walk(dir: string, prefix: string) {
    for (const name of fs.readdirSync(dir)) {
      const file = assertSafeSubpath(root, path.join(dir, name)), key = prefix + name
      const stat = fs.lstatSync(file)
      if (!safe(key) || stat.isSymbolicLink()) throw Error('Unsafe evidence path')
      if (stat.isDirectory()) walk(file, key + '/')
      else if (stat.isFile() && stat.nlink === 1) files[key] = hash(file)
      else throw Error('Unsupported evidence file')
    }
  }
  walk(root, '')
  return { ...files }
}
function shots(native: Json, files: Record<string,string>) {
  const entries: Json = {}
  for (const result of native.run.results) for (const attempt of result.attempts) {
    for (const artifact of attempt.artifacts) {
      const nativePath = 'native/results/' + artifact.path
      if (!safe(nativePath) || !sha(artifact.sha256) || files[nativePath] !== artifact.sha256) throw Error('Invalid native artifact')
      // Automatic failure captures belong to the attempt, not to app.screenshot steps.
      if (artifact.kind !== 'screenshot' || artifact.producer?.kind === 'attempt') continue
      const stepId = artifact.producer?.stepId
      const step = attempt.steps.find((s: Json) => s.id === stepId)
      const name = step?.label
      if (artifact.producer?.kind !== 'step' || !stepId || step?.api !== 'app.screenshot' || step.status !== 'passed' || !name ||
          typeof name !== 'string' || name in entries || !nativePath.endsWith('.png') ||
          (step.artifacts && !step.artifacts.includes(artifact.id))) throw Error('Unbound or duplicate screenshot')
      entries[name] = { nativePath, sha256: artifact.sha256, stepId }
    }
  }
  return entries
}

export function archiveExternalRun(params: {
  runDir: string; deliveryId?: string; runId?: string; phase: Phase; parent?: Parent | null; baselineHash: string
  config?: ExternalConfig; verifyMode?: ExternalManifest['verifyMode']; startedAt: string; endedAt?: string; exitCode: number
}): ExternalManifest {
  const { runDir, phase, baselineHash, config, startedAt, exitCode } = params
  const verifyMode = params.verifyMode ?? config?.verify.mode
  const files = scan(path.resolve(runDir))
  if (files['manifest.json'] || files['lifecycle.json'] || !verifyMode) throw Error('Already sealed or missing verify mode')
  if (files[report]) {
    const expected = shots(readJsonSafe<Json>(path.join(runDir, report)), files)
    const file = path.join(runDir, index)
    if (files[index]) {
      if (!equal(readJsonSafe(file), expected)) throw Error('Invalid screenshot index')
    } else {
      writeExclusive(file, JSON.stringify(expected, null, 2))
      files[index] = hash(file)
    }
  }
  const manifest: ExternalManifest = {
    schemaVersion: '1.0', deliveryId: params.deliveryId ?? path.basename(path.dirname(runDir)), runId: params.runId ?? path.basename(runDir),
    phase, parent: params.parent ?? null, baselineHash, verifyMode, origin: 'live',
    ...(config && { configHash: digest(JSON.stringify(config)) }), startedAt, endedAt: params.endedAt ?? new Date().toISOString(),
    exitCode, native: files[report] ? report : null, files
  }
  writeExclusive(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

export function inspectExternalRun(runDir: string): InspectedExternalRun {
  runDir = path.resolve(runDir)
  const actualFiles = scan(runDir)
  const manifestHash = actualFiles['manifest.json'], lifecycleHash = actualFiles['lifecycle.json']
  delete actualFiles['manifest.json']; delete actualFiles['lifecycle.json']
  const manifest = readJsonSafe<ExternalManifest>(path.join(runDir, 'manifest.json'))
  const lifecycle = readJsonSafe<Json>(path.join(runDir, 'lifecycle.json'))
  if (!object(manifest) || !object(manifest.files) || !object(lifecycle)) throw Error('Invalid seal JSON')
  const data: Json = {}, problems: string[] = [], links: string[] = []
  if (manifest.runId !== path.basename(runDir) || manifest.deliveryId !== path.basename(path.dirname(runDir))) problems.push('Run path mismatch')
  if (lifecycle.manifest !== manifestHash) problems.push('Manifest seal mismatch')
  for (const [key, value] of Object.entries(manifest.files)) {
    if (!safe(key) || !sha(value)) throw Error('Invalid manifest file entry')
    if (actualFiles[key] !== value) problems.push(`Missing or modified evidence: ${key}`)
    else links.push(key)
  }
  for (const key of Object.keys(actualFiles)) {
    if (!Object.hasOwn(manifest.files, key)) problems.push(`Unsealed file: ${key}`)
    if (!key.endsWith('.json')) continue
    const value = readJsonSafe(path.join(runDir, key))
    if ([report,index,'verify.json','page.json','api.json','timeout.json'].includes(key) && !object(value)) throw Error(`Invalid ${key}`)
    data[key] = value
  }
  if (data[report]) {
    const run = data[report].run
    if (!object(run) || !object(run.summary) || !Array.isArray(run.errors) || !Array.isArray(run.results) ||
        !run.results.every((r: Json) => object(r) && Array.isArray(r.attempts) && r.attempts.every((a: Json) =>
          object(a) && [a.artifacts,a.steps,a.secondaryErrors].every(Array.isArray)))) throw Error('Invalid native report')
  }
  return { runDir, manifest, lifecycle, manifestHash, lifecycleHash, data, problems, links, actualFiles,
    page: data['page.json'], api: data['api.json'], verify: data['verify.json'], native: data[report], screenshots: data[index], timeout: data['timeout.json'] }
}

function check(condition: unknown, issue: string): asserts condition { if (!condition) throw Error(issue) }
const empty = (v: unknown) => Array.isArray(v) && !v.length
const within = (v: number, limit: number) => Number.isFinite(v) && v >= 0 && v <= limit
function time(value: string) {
  const t = Date.parse(value)
  check(Number.isFinite(t) && new Date(t).toISOString() === value, 'Invalid timestamp')
  return t
}
function nativeChecks(round: InspectedExternalRun, config: ExternalConfig, failed: boolean) {
  const { manifest: m, data } = round
  const r = data[report]?.run
  check(m.native === report && r && typeof r.id === 'string' && r.id && Array.isArray(r.results) && r.results.length && empty(r.errors), 'Invalid native results or errors')
  const n = r.results.length, failures = Number(failed)
  check(r.status === (failed ? 'failed' : 'passed') && r.exitCode === m.exitCode && equal(r.summary, {
    discovered: n, selected: n, executed: n, passed: n - failures, failed: failures, interrupted: 0, flaky: 0, skipped: 0
  }), 'Invalid native summary')
  check(time(m.startedAt) <= time(r.startedAt) && time(r.startedAt) <= time(r.finishedAt) && time(r.finishedAt) <= time(m.endedAt), 'Invalid native times')
  let actualFailures = 0
  const ids = new Set<string>()
  for (const test of r.results) {
    check(test.repeat === 0 && test.selected === true && !('skip' in test) && !('expectedFailure' in test) && !test.error &&
      Array.isArray(test.attempts) && test.attempts.length === 1, 'Skipped, repeated, retried or invalid test')
    const a = test.attempts[0]
    check(a.index === 0 && a.status === test.status && a.cleanup === 'complete' && empty(a.secondaryErrors) && Array.isArray(a.steps) && Array.isArray(a.artifacts), 'Invalid native attempt')
    if (a.status === 'failed') {
      actualFailures++
      check(a.error?.code === 'ASSERTION_FAILED' && typeof a.error.message === 'string' && a.error.message.includes(config.checkpoints.persistenceId), 'Not a persistence assertion')
    } else check(a.status === 'passed' && !a.error, 'Unexpected native error')
    for (const [i, s] of a.steps.entries()) {
      check(s.index === i && typeof s.id === 'string' && s.id && !ids.has(s.id) && s.status === 'passed' && !s.error, 'Invalid native step')
      ids.add(s.id)
      const limit = s.kind === 'assertion' ? config.budgets.assertionTimeoutMs : config.budgets.actionTimeoutMs
      check(within(s.durationMs, limit), 'Native step timeout')
    }
  }
  check(actualFailures === failures, 'Native failure count')
  const expected = shots(data[report], m.files)
  check(equal(expected, data[index]) && config.checkpoints.requiredScreenshots.every(name => Object.hasOwn(expected, name)), 'Screenshot index or binding')
}

export function validateExternalRun(round: InspectedExternalRun, config: ExternalConfig, phase: Phase, expectedBaselineHash?: string) {
  const issues: string[] = []
  try {
    const { manifest: m, lifecycle: l, data, actualFiles } = round
    check(empty(round.problems), round.problems.join('; '))
    check(equal(round.page,data['page.json']) && equal(round.api,data['api.json']) && equal(round.native,data[report]) &&
      equal(round.verify,data['verify.json']) && equal(round.screenshots,data[index]), 'Inconsistent evidence views')
    check(m.schemaVersion === '1.0' && m.phase === phase && m.origin === 'live' && isValidId(m.runId,'run') && isValidId(m.deliveryId,'delivery'), 'Invalid manifest identity or origin')
    check(phase === 'B' ? m.parent && isValidId(m.parent.runId,'run') && sha(m.parent.manifest) && sha(m.parent.lifecycle) : m.parent === null, 'Invalid parent')
    check(sha(m.baselineHash) && (expectedBaselineHash === undefined || m.baselineHash === expectedBaselineHash), 'Baseline mismatch')
    check(m.configHash === undefined || m.configHash === digest(JSON.stringify(config)), 'Config mismatch')
    check(equal(actualFiles, m.files) && Object.keys(m.files).every(k => safe(k) && sha(m.files[k])), 'Manifest hashes or paths')
    check(sha(round.manifestHash) && sha(round.lifecycleHash) && l.manifest === round.manifestHash && l.runId === m.runId &&
      l.cleanup === 'complete' && l.environment === 'ready' && l.injected === false && empty(l.errors) && l.verifier === 'ready' &&
      ['not-managed','stopped'].includes(l.server) && ['not-started','stopped'].includes(l.browser) &&
      l.exitCode === m.exitCode && m.exitCode === Number(phase === 'A'), 'Invalid lifecycle or exit code')
    check(time(l.finishedAt) >= time(m.endedAt) && within(time(m.endedAt)-time(m.startedAt), config.budgets.runTimeoutMs), 'Run timing or cleanup')
    check(!data['timeout.json'] && !round.timeout && !m.files['timeout.json'], 'Timeout evidence')
    const v = data['verify.json'], page = data['page.json']
    check(m.files['verify.json'] && v?.schemaVersion === '1.0' && v.ok === true && v.mode === config.verify.mode && v.mode === m.verifyMode &&
      Object.hasOwn(v,'observed') && object(v.meta) && typeof v.readOnlyVerified === 'boolean' && within(v.elapsedMs,config.budgets.reopenTimeoutMs), 'Invalid verify.json')
    if (v.mode === 'postgres') check(v.readOnlyVerified === true && v.meta.readonly === 'on', 'Read-only verification')
    if (v.mode === 'api-only') check(v.meta.method === config.verify.apiOnly!.method && v.meta.status === (config.verify.apiOnly!.expectedStatus ?? 200), 'API readback status')
    if (config.targets.some(t => t.enabled && t.type === 'web')) {
      check(l.browser === 'stopped' && m.files['page.json'] && m.files[report] && m.files[index] && within(page?.elapsedMs,config.budgets.reopenTimeoutMs), 'Missing web evidence or reopen timeout')
      nativeChecks(round, config, phase === 'A')
    }
    let deviation = false
    for (const a of config.checkpoints.assertions) {
      const observed = extractValue(data[`${a.source}.json`], a.jsonPath)
      if (phase === 'A' && a.persistenceCritical && observed !== a.expected) {
        check(observed !== undefined && (a.phaseAExpected === undefined || observed === a.phaseAExpected), `Unexpected deviation: ${a.id}`)
        deviation = true
      } else check(observed === a.expected && !(phase === 'A' && a.phaseAExpected !== undefined && observed !== a.phaseAExpected), `Checkpoint mismatch: ${a.id}`)
    }
    check(phase !== 'A' || deviation, 'A did not reproduce persistence failure')
  } catch (error) { issues.push(String(error)) }
  return { ok: !issues.length, issues }
}

export function verifyExternalPair(rounds: InspectedExternalRun[], config: ExternalConfig, expectedBaselineHash?: string) {
  const a = rounds.find(r => r.manifest.phase === 'A'), b = rounds.find(r => r.manifest.phase === 'B')
  const issues: string[] = []
  try {
    check(rounds.length === 2 && a && b, 'Expected one A/B pair')
    issues.push(...validateExternalRun(a, config, 'A', expectedBaselineHash).issues, ...validateExternalRun(b, config, 'B', expectedBaselineHash).issues)
    const x = a.manifest, y = b.manifest
    check(x.deliveryId === y.deliveryId && x.runId !== y.runId && x.baselineHash === y.baselineHash &&
      equal(y.parent, {runId:x.runId,manifest:a.manifestHash,lifecycle:a.lifecycleHash}), 'Unbound pair')
    check(time(a.lifecycle.finishedAt) <= time(y.startedAt), 'A cleanup overlaps B')
    if (a.native || b.native) check(a.data[report].run.id !== b.data[report].run.id, 'Repeated native run')
  } catch (error) { issues.push(String(error)) }
  return { ok: !issues.length, issues, a, b }
}

export function runExternalNegativeSuite(rounds: InspectedExternalRun[], config: ExternalConfig, expectedBaselineHash?: string) {
  const initial = verifyExternalPair(rounds, config, expectedBaselineHash)
  const web = config.targets.some(t => t.enabled && t.type === 'web')
  const mutations: [string, (a: InspectedExternalRun, b: InspectedExternalRun, all: InspectedExternalRun[]) => void][] = [
    ['missing verify', a => { delete a.verify; delete a.data['verify.json'] }],
    web ? ['missing page', a => { delete a.page; delete a.data['page.json'] }]
        : ['verify over budget', a => { a.data['verify.json'].elapsedMs = config.budgets.reopenTimeoutMs + 1 }],
    ['invalid hash', a => { a.manifest.files['verify.json'] = digest('tampered') }],
    ['path traversal', a => { a.manifest.files['../escape'] = digest('escape') }],
    ['non-live', a => { Object.assign(a.manifest, {origin:'backfill'}) }],
    ['baseline drift', a => { a.manifest.baselineHash = digest('drift') }],
    web ? ['skipped', a => { a.data[report].run.summary.skipped++ }]
        : ['failed verification', a => { a.data['verify.json'].ok = false }],
    web ? ['zero execution', a => { a.data[report].run.results = [] }]
        : ['B checkpoint regression', (a,b) => {
            // Replay A's known deviation in B, including nested API/verification fields.
            const {source} = config.checkpoints.assertions.find(c => c.persistenceCritical &&
              extractValue(a.data[`${c.source}.json`], c.jsonPath) !== c.expected)!
            b[source] = b.data[`${source}.json`] = a.data[`${source}.json`]
          }],
    web ? ['missing screenshot index', a => { delete a.screenshots; delete a.data[index] }]
        : ['unsealed file', a => { a.actualFiles['unsealed.json'] = digest('unsealed') }],
    ['timeout', a => { a.data['timeout.json'] = {} }],
    ['cleanup', a => { a.lifecycle.cleanup = 'failed' }],
    ['injection', a => { a.lifecycle.injected = true }],
    ['verifier downgrade', a => { const v = a.data['verify.json']; if (v.mode === 'postgres') v.readOnlyVerified = false; else v.mode = 'postgres' }],
    ['cross pair', (_,b) => { b.manifest.parent!.runId = b.manifest.runId }],
    ['overlap', (a,b) => { a.lifecycle.finishedAt = new Date(time(b.manifest.startedAt)+1).toISOString() }],
    ['repeated run', (a,b,all) => { if (a.native) b.data[report].run.id = a.data[report].run.id; else all.push(a) }]
  ]
  const cases = mutations.map(([name, mutate]) => {
    if (!initial.ok) return { name, blocked:false, issues:initial.issues }
    const all = structuredClone([initial.a!, initial.b!])
    try { mutate(all[0], all[1], all) } catch { return {name, blocked:false, issues:['Mutation unavailable']} }
    const result = verifyExternalPair(all, config, expectedBaselineHash)
    return { name, blocked: !result.ok, issues:result.issues }
  })
  const blockedCount = cases.filter(c => c.blocked).length
  return { ok: blockedCount === cases.length, total:cases.length, blockedCount, cases }
}
