import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, hash } from './evidence.ts'
import { runPattern } from './triage.ts'
import { assertSafeSubpath, readJsonSafe, writeAtomic, writeExclusive } from './ext-safety.ts'

export function resolveEngineRoot(): string { return fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/, '') }
type Item = { kind: 'skill' | 'role' | 'template'; name: string; relativePath: string; sha256: string }
export function listPackagedSkills(engineRoot = resolveEngineRoot()) {
  const pkg = readJsonSafe<{ version?: string }>(assertSafeSubpath(engineRoot, 'package.json'))
  const items: Item[] = []
  function visit(dir: string, kind: Item['kind']) {
    const folder = assertSafeSubpath(engineRoot, dir)
    for (const name of fs.readdirSync(folder).sort()) {
      const relativePath = `${dir}/${name}`
      const file = assertSafeSubpath(engineRoot, relativePath)
      if (fs.lstatSync(file).isDirectory()) visit(relativePath, kind)
      else if (name.endsWith('.md')) items.push({ kind, relativePath, sha256: hash(file),
        name: name === 'SKILL.md' ? path.basename(dir) : path.basename(name, '.md') })
    }
  }
  visit('skills', 'skill')
  visit('roles', 'role')
  visit('templates', 'template')
  return { engineVersion: pkg.version ?? '0.0.0-dev', items }
}
const destinations = {
  generic: '.aiqa/skills', claude: '.claude/skills/aiqa', codex: '.agents/skills/aiqa', cursor: '.cursor/skills/aiqa'
}
const guide = `# AIQA external CLI

Use the installed aiqa engine. Do not run repository demo commands in this project.
Replace <dir> and <id> with the project and delivery identifiers.

- Plan: aiqa doctor --project <dir>; aiqa baseline verify --project <dir>
- Freeze approved changes only: aiqa baseline freeze --project <dir>
- Run: aiqa run --project <dir> --delivery <id> --phase single
- Triage: aiqa triage <runDir> --project <dir>
- Review: aiqa review --project <dir> --delivery <id>

Keep all original evidence immutable. Leave human sign-off blank.
`
interface Manifest { schemaVersion: '1.0'; engineVersion: string; agent: string; files: Record<string, string> }
const serialize = (manifest: Manifest) => JSON.stringify(manifest, null, 2) + '\n'
export function installProjectSkills(projectDir: string, options: { agent?: keyof typeof destinations; dest?: string; force?: boolean; engineRoot?: string } = {}) {
  const agent = options.agent ?? 'generic'
  if (!Object.hasOwn(destinations, agent)) throw Error('Unsupported agent')
  const engineRoot = options.engineRoot ?? resolveEngineRoot()
  const destination = assertSafeSubpath(projectDir, options.dest ?? destinations[agent], { allowMissing: true })
  const parts = path.relative(projectDir, destination).toLowerCase().split(path.sep)
  if (!parts[0] || parts.some(part => runPattern.test(part) || ['.git', 'node_modules'].includes(part)) ||
      (parts[0] === '.aiqa' && ['artifacts', 'local', 'baselines', 'cases', 'spec'].includes(parts[1]))) throw Error('Unsafe skills destination')
  const target = (name: string) => assertSafeSubpath(destination, name, { allowMissing: true })
  const manifestPath = target('install-manifest.json')
  const { engineVersion, items } = listPackagedSkills(engineRoot)
  const installed: string[] = [], skipped: string[] = [], conflicts: string[] = []
  const result = { destination, agent, installed, skipped, conflicts, manifestPath }
  const contents = new Map(items.map(item => [item.relativePath, fs.readFileSync(assertSafeSubpath(engineRoot, item.relativePath), 'utf8')]))
  contents.set('EXTERNAL-CLI.md', guide)
  const files = Object.fromEntries([...contents].map(([name, data]) => [name, digest(data)]))
  const manifest = serialize({ schemaVersion: '1.0', engineVersion, agent, files })
  let previous: Manifest | undefined
  const existing = fs.existsSync(manifestPath)
  if (existing && !options.force) {
    try {
      const old = readJsonSafe<Manifest>(manifestPath)
      if (old.schemaVersion !== '1.0' || !old.files || !Object.values(old.files).every(h => /^[0-9a-f]{64}$/.test(h)) ||
          serialize(old) !== fs.readFileSync(manifestPath, 'utf8')) throw Error('Invalid install manifest')
      previous = old
    } catch { conflicts.push('install-manifest.json') }
  }
  // Check the complete plan before writing even the first new file.
  const plan: { file: string; name: string; data: string; replace: boolean }[] = []
  for (const [name, data] of contents) {
    const file = target(name)
    const replace = fs.existsSync(file)
    if (replace) {
      const current = hash(file)
      if (current === files[name]) { skipped.push(name); continue }
      if (!options.force && previous?.files[name] !== current) { conflicts.push(name); continue }
    }
    plan.push({ file, name, data, replace })
  }
  if (conflicts.length) return { ...result, ok: false }
  for (const { file, name, data, replace } of plan) {
    if (replace) writeAtomic(file, data)
    else writeExclusive(file, data)
    installed.push(name)
  }
  if (!existing) writeExclusive(manifestPath, manifest)
  else if (fs.readFileSync(manifestPath, 'utf8') !== manifest) writeAtomic(manifestPath, manifest)
  return { ...result, ok: true }
}
