import fs from 'node:fs'
import path from 'node:path'
import { deliveryPattern, runPattern, slash } from './triage.ts'
import { loadExternalConfig, type ExternalConfig } from './ext-config.ts'
import { assertNoSymlinkChain, redactText, writeAtomic } from './ext-safety.ts'
import { inspectExternalRun, validateExternalRun, verifyExternalPair, type InspectedExternalRun } from './ext-evidence.ts'
import { triageExternalRun } from './ext-triage.ts'
import { guardImmutableOutputPath } from './ext-defect.ts'

export interface HistoryRunEntry {
  runId: string
  phase: string | null
  verifyMode: string | null
  startedAt: string | null
  finishedAt: string | null
  exitCode: number | null
  cleanup: string | null
  category: string
  baselineHash: string | null
  elapsedMs: number | null
}

export interface HistoryDeliveryEntry {
  deliveryId: string
  pairStatus: 'VALID_PAIR' | 'A_ONLY' | 'SINGLE' | 'INVALID_OR_INCOMPLETE'
  compareReports: string[]
  singleReports: string[]
  defectReports: string[]
  reviewReports: string[]
  runs: HistoryRunEntry[]
}

export interface ExternalHistoryIndex {
  schemaVersion: '1.0'
  generatedAt: string
  artifactsDir: string
  summary: {
    deliveries: number
    totalRuns: number
    pairedDeliveries: number
    byCategory: Record<string, number>
  }
  deliveries: HistoryDeliveryEntry[]
}

const safeTimeSort = (a: string | null, b: string | null) => String(a ?? '').localeCompare(String(b ?? ''))

function scanDelivery(
  projectDir: string,
  artifactsDir: string,
  deliveryId: string,
  config: ExternalConfig | null,
  byCategory: Record<string, number>
): HistoryDeliveryEntry {
  const dir = path.join(artifactsDir, deliveryId)
  let files: string[] = []
  let runIds: string[] = []
  try {
    assertNoSymlinkChain(dir)
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    files = entries.filter(e => e.isFile()).map(e => e.name).sort()
    runIds = entries.filter(e => (e.isDirectory() || e.isSymbolicLink()) && runPattern.test(e.name)).map(e => e.name).sort()
  } catch {
    return {
      deliveryId,
      pairStatus: 'INVALID_OR_INCOMPLETE',
      compareReports: [],
      singleReports: [],
      defectReports: [],
      reviewReports: [],
      runs: []
    }
  }

  const pickReports = (re: RegExp) => files.filter(f => re.test(f)).map(f => `${deliveryId}/${f}`)
  const rounds: InspectedExternalRun[] = []
  const runs: HistoryRunEntry[] = runIds.map(runId => {
    const location = path.join(dir, runId)
    let round: InspectedExternalRun | undefined
    let category = 'EVIDENCE_MISSING_OR_TAMPERED'
    let elapsedMs: number | null = null
    try {
      round = inspectExternalRun(location)
      const t = triageExternalRun(projectDir, location, config ?? undefined)
      category = t.category
      elapsedMs = typeof t.evidence.elapsedMs === 'number' && Number.isFinite(t.evidence.elapsedMs) && t.evidence.elapsedMs >= 0
        ? t.evidence.elapsedMs
        : null
      rounds.push(round)
    } catch {
      // Tolerate malformed/corrupted runs without aborting history scan.
    }
    byCategory[category] = (byCategory[category] ?? 0) + 1
    const m = round?.manifest
    const rawStarted = typeof m?.startedAt === 'string' ? m.startedAt : null
    const rawFinished = typeof round?.lifecycle?.finishedAt === 'string' ? round.lifecycle.finishedAt : null
    return {
      runId,
      phase: typeof m?.phase === 'string' ? m.phase : null,
      verifyMode: typeof m?.verifyMode === 'string' ? m.verifyMode : null,
      startedAt: rawStarted,
      finishedAt: rawFinished,
      exitCode: typeof m?.exitCode === 'number' && Number.isInteger(m.exitCode) ? m.exitCode : null,
      cleanup: typeof round?.lifecycle?.cleanup === 'string' ? round.lifecycle.cleanup : null,
      category,
      baselineHash: typeof m?.baselineHash === 'string' ? m.baselineHash : null,
      elapsedMs
    }
  }).sort((a, b) => safeTimeSort(a.startedAt, b.startedAt))

  rounds.sort((a, b) => safeTimeSort(
    typeof a.manifest.startedAt === 'string' ? a.manifest.startedAt : null,
    typeof b.manifest.startedAt === 'string' ? b.manifest.startedAt : null
  ))

  let pairStatus: HistoryDeliveryEntry['pairStatus'] = 'INVALID_OR_INCOMPLETE'
  if (config && runs.length > 0 && runs.length === rounds.length) {
    try {
      if (runs.length === 1 && rounds[0].manifest.phase === 'single') {
        if (validateExternalRun(rounds[0], config, 'single').ok) pairStatus = 'SINGLE'
      } else if (runs.length === 1 && rounds[0].manifest.phase === 'A' && rounds[0].manifest.parent === null) {
        if (validateExternalRun(rounds[0], config, 'A').ok && runs[0].category === 'BUSINESS_PERSISTENCE_DEFECT') {
          pairStatus = 'A_ONLY'
        }
      } else if (runs.length === 2) {
        const pair = verifyExternalPair(rounds, config)
        if (pair.ok) pairStatus = 'VALID_PAIR'
      }
    } catch {
      pairStatus = 'INVALID_OR_INCOMPLETE'
    }
  } else if (!config && runs.length === 1 && runs[0].phase === 'single') {
    pairStatus = 'SINGLE'
  }

  return {
    deliveryId,
    pairStatus,
    compareReports: pickReports(/^compare-.*\.html$/),
    singleReports: pickReports(/^report-.*\.html$/),
    defectReports: pickReports(/^defect-.*\.md$/),
    reviewReports: pickReports(/^review-.*\.md$/),
    runs
  }
}

export function buildExternalHistoryIndex(
  projectDir: string,
  options: { config?: ExternalConfig; configPath?: string } = {}
): ExternalHistoryIndex {
  const root = path.resolve(projectDir)
  const artifactsDir = path.join(root, '.aiqa', 'artifacts')
  let config: ExternalConfig | null = options.config ?? null
  if (!config) {
    try {
      config = loadExternalConfig(root, options.configPath).config
    } catch {
      config = null
    }
  }

  const byCategory: Record<string, number> = {}
  let deliveries: HistoryDeliveryEntry[] = []
  if (fs.existsSync(artifactsDir)) {
    assertNoSymlinkChain(artifactsDir)
    const names = fs.readdirSync(artifactsDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.isSymbolicLink() && deliveryPattern.test(e.name))
      .map(e => e.name)
      .sort()
    deliveries = names.map(name => scanDelivery(root, artifactsDir, name, config, byCategory))
  }

  return {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    artifactsDir: slash(redactText(artifactsDir)),
    summary: {
      deliveries: deliveries.length,
      totalRuns: deliveries.reduce((sum, d) => sum + d.runs.length, 0),
      pairedDeliveries: deliveries.filter(d => d.pairStatus === 'VALID_PAIR').length,
      byCategory
    },
    deliveries
  }
}

export function renderExternalHistoryMarkdown(index: ExternalHistoryIndex): string {
  const s = index.summary
  const lines = [
    '# AIQA 外部交付历史索引',
    `${index.generatedAt} · ${s.deliveries} 个交付 · ${s.totalRuns} 轮 · ${s.pairedDeliveries} 个有效配对`
  ]
  for (const d of index.deliveries) {
    lines.push(`## ${d.deliveryId} · ${d.pairStatus}`)
    for (const r of d.runs) {
      lines.push(
        `- ${r.phase ?? '-'} [${r.runId}](${d.deliveryId}/${r.runId}/manifest.json) ${r.category} · ${r.elapsedMs ?? '-'}ms · cleanup=${r.cleanup ?? '-'}`
      )
    }
    for (const p of [...d.compareReports, ...d.singleReports, ...d.defectReports, ...d.reviewReports]) {
      lines.push(`- [${path.basename(p)}](${p.split('/').map(encodeURIComponent).join('/')})`)
    }
  }
  return lines.join('\n\n') + '\n'
}

export function writeExternalHistoryFiles(
  projectDir: string,
  options: { config?: ExternalConfig; configPath?: string } = {}
): { index: ExternalHistoryIndex; jsonPath: string; mdPath: string } {
  const index = buildExternalHistoryIndex(projectDir, options)
  const artifactsDir = path.join(path.resolve(projectDir), '.aiqa', 'artifacts')
  const jsonPath = path.join(artifactsDir, 'history.json')
  const mdPath = path.join(artifactsDir, 'history.md')
  guardImmutableOutputPath(jsonPath)
  guardImmutableOutputPath(mdPath)
  writeAtomic(jsonPath, JSON.stringify(index, null, 2) + '\n')
  writeAtomic(mdPath, renderExternalHistoryMarkdown(index))
  return { index, jsonPath: slash(jsonPath), mdPath: slash(mdPath) }
}
