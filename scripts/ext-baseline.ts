import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { digest, hash } from './evidence.ts'
import { slash } from './triage.ts'
import { configSource, validateExternalConfig, type ExternalConfig } from './ext-config.ts'
import { assertNoPlaintextSecrets, assertSafeSubpath, isValidId, readJsonSafe, writeAtomic, writeExclusive } from './ext-safety.ts'

export interface ExternalBaseline {
  schemaVersion: '1.0'; acceptanceId: string; acceptanceVersion: string; frozenAt: string
  formalAcceptanceConfirmed: boolean; configPath: string; specPath: string; configHash: string; specHash: string
  cases: Record<string, string>; bundleHash: string; note?: string
}
function entries(b: ExternalBaseline) {
  const files = { ...b.cases, [b.configPath]: b.configHash, [b.specPath]: b.specHash }
  return Object.keys(files).sort().map(name => [name, files[name]] as const)
}
function bundle(b: ExternalBaseline) { return digest(JSON.stringify(entries(b))) }
function snapshot(projectDir: string, config: ExternalConfig, allowRemoved: boolean): ExternalBaseline {
  validateExternalConfig(config)
  const safe = (file: string) => assertSafeSubpath(projectDir, file, { allowMissing: allowRemoved })
  const relative = (file: string) => slash(path.relative(projectDir, file))
  const source = safe(configSource(config)), spec = safe(config.project.specPath), dir = safe(config.cases.dir)
  const paths: string[] = []
  // Do not let a recursive glob follow a junction before validating it.
  function collect(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = safe(path.join(folder, entry.name))
      if (entry.isDirectory()) collect(file)
      else if (config.cases.include.some(g => path.matchesGlob(slash(path.relative(dir, file)), slash(g)))) paths.push(relative(file))
    }
  }
  if (fs.existsSync(dir)) collect(dir)
  if (!allowRemoved && !paths.length) throw Error('No matching cases to freeze')
  if (source === spec || paths.includes(relative(source)) || paths.includes(relative(spec))) throw Error('Overlapping baseline inputs')
  if (!allowRemoved && !isDeepStrictEqual(readJsonSafe(source), config)) throw Error('Configuration changed; reload before freezing')
  const { acceptanceId, acceptanceVersion, formalAcceptanceConfirmed } = config.project
  const baseline: ExternalBaseline = {
    schemaVersion: '1.0', acceptanceId, acceptanceVersion, formalAcceptanceConfirmed, frozenAt: new Date().toISOString(),
    configPath: relative(source), specPath: relative(spec), configHash: hash(source), specHash: fs.existsSync(spec) ? hash(spec) : '',
    cases: Object.fromEntries(paths.sort().map(name => [name, hash(safe(name))])), bundleHash: ''
  }
  baseline.bundleHash = bundle(baseline)
  return baseline
}
export function computeBaseline(projectDir: string, config: ExternalConfig): ExternalBaseline {
  return snapshot(projectDir, config, false)
}
function archiveName(b: ExternalBaseline) { return `${b.acceptanceId}-${b.acceptanceVersion}-${b.bundleHash.slice(0, 8)}.json` }
function readBaseline(file: string) {
  const b = readJsonSafe<ExternalBaseline>(file)
  if (b?.schemaVersion !== '1.0' || !isValidId(b.acceptanceId, 'acceptance') || !/^v[1-9]\d*$/.test(b.acceptanceVersion) ||
      typeof b.formalAcceptanceConfirmed !== 'boolean' || !b.configPath || !b.specPath || !b.cases || Array.isArray(b.cases) ||
      !Object.keys(b.cases).length || entries(b).some(([, value]) => !/^[a-f0-9]{64}$/.test(value)) || b.bundleHash !== bundle(b)) {
    throw Error('Invalid baseline')
  }
  return b
}
export function freezeBaseline(projectDir: string, config: ExternalConfig, options: { note?: string } = {}) {
  const baseline = computeBaseline(projectDir, config)
  if (options.note !== undefined) {
    assertNoPlaintextSecrets(options.note)
    baseline.note = options.note
  }
  const { acceptanceId, acceptanceVersion, bundleHash } = baseline
  const safe = (file: string) => assertSafeSubpath(projectDir, file, { allowMissing: true })
  const activePath = safe('.aiqa/baseline.json'), dir = safe('.aiqa/baselines')
  const archivePath = safe(path.join(dir, archiveName(baseline)))
  const prefix = `${acceptanceId}-${acceptanceVersion}-`
  const result = { acceptanceId, acceptanceVersion, bundleHash, archivePath, activePath }
  // Serialize competing freezes even if their hash suffixes differ.
  const lock = safe(path.join(dir, `.${prefix}freeze`))
  writeExclusive(lock, '')
  try {
    if (fs.readdirSync(dir).some(name => name.startsWith(prefix) && /^[0-9a-f]{8}\.json$/.test(name.slice(prefix.length)) && name !== path.basename(archivePath))) {
      return { ...result, ok: false }
    }
    let content = JSON.stringify(baseline, null, 2) + '\n'
    if (fs.existsSync(archivePath)) {
      const old = readBaseline(archivePath)
      if (old.bundleHash !== bundleHash || archiveName(old) !== path.basename(archivePath)) return { ...result, ok: false }
      content = JSON.stringify(old, null, 2) + '\n'
    } else writeExclusive(archivePath, content)
    writeAtomic(activePath, content)
    return { ...result, ok: true }
  } finally { fs.unlinkSync(lock) }
}
export function verifyBaseline(projectDir: string, config: ExternalConfig) {
  const baselinePath = assertSafeSubpath(projectDir, '.aiqa/baseline.json')
  const expected = readBaseline(baselinePath)
  const archive = readBaseline(assertSafeSubpath(projectDir, `.aiqa/baselines/${archiveName(expected)}`))
  if (JSON.stringify(expected) !== JSON.stringify(archive)) throw Error('Active baseline does not match archive')
  const actual = snapshot(projectDir, config, true)
  const old = new Map(entries(expected)), current = new Map(entries(actual).filter(([, value]) => value))
  const added = [...current.keys()].filter(name => !old.has(name))
  const removed = [...old.keys()].filter(name => !current.has(name))
  const modified = [...current.keys()].filter(name => old.has(name) && old.get(name) !== current.get(name))
  if (actual.configHash === expected.configHash && !isDeepStrictEqual(readJsonSafe(assertSafeSubpath(projectDir, actual.configPath)), config)) {
    modified.push(actual.configPath)
  }
  const ok = !modified.length && actual.bundleHash === expected.bundleHash && actual.acceptanceId === expected.acceptanceId &&
    actual.acceptanceVersion === expected.acceptanceVersion && actual.formalAcceptanceConfirmed === expected.formalAcceptanceConfirmed
  return { ok, bundleHash: actual.bundleHash, expectedBundleHash: expected.bundleHash, added, removed, modified, baselinePath }
}
