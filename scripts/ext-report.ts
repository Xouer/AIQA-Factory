import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { runPattern, slash } from './triage.ts'
import { loadExternalConfig, type ExternalConfig } from './ext-config.ts'
import { assertSafeSubpath, isValidId, redactText, writeExclusive } from './ext-safety.ts'
import { inspectExternalRun, validateExternalRun, verifyExternalPair, type InspectedExternalRun } from './ext-evidence.ts'
import { extractValue } from './ext-verifier.ts'
import { guardImmutableOutputPath } from './ext-defect.ts'

export interface ReportCheckpointRow {
  id: string
  label: string
  source: string
  jsonPath: string
  expected: string | number | boolean
  persistenceCritical: boolean
  values: { phase: string; observed: unknown; ok: boolean }[]
}

export interface ReportRunSection {
  runId: string
  runDir: string
  phase: string
  startedAt: string
  verifyMode: string
  origin: string
  cleanup: string
  elapsedMs: number | null
  baselineHash: string
  timedOut: boolean
  screenshots: { name: string; href: string }[]
  evidenceLinks: { label: string; href: string }[]
}

export interface ExternalReportModel {
  deliveryId: string
  mode: 'pair' | 'single'
  acceptanceTitle: string
  persistenceId: string
  verifyMode: string
  generatedAt: string
  issues: string[]
  checkpoints: ReportCheckpointRow[]
  runs: ReportRunSection[]
}

export interface ExternalReportResult {
  schemaVersion: '1.0'
  ok: boolean
  deliveryId: string
  mode: 'pair' | 'single'
  outputPath: string
  issues: string[]
  checkpoints: ReportCheckpointRow[]
}

const CSP_HEADER = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:"

export function escapeHtml(value: unknown): string {
  const text = value === undefined || value === null ? '未执行 / 缺证' : redactText(String(value))
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function relativeHref(fromDir: string, targetFile: string): string {
  const rel = path.relative(path.resolve(fromDir), path.resolve(targetFile))
  if (path.isAbsolute(rel)) return ''
  return slash(rel)
    .split('/')
    .map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29'))
    .join('/')
}

export function renderExternalReportHtml(model: ExternalReportModel): string {
  const blocked = model.issues.length > 0
  const statusText = blocked
    ? '阻断 · 请复核'
    : (model.mode === 'pair' ? '已复现并通过同例回归 · 待独立审核' : '单轮采集完成 · 待独立审核')

  const headers = model.mode === 'pair'
    ? ['A / 故障', 'B / 修复']
    : [model.runs[0]?.phase ?? 'single']

  const rowsHtml = model.checkpoints.map(row => {
    const cells = row.values.map(v => {
      const cls = v.ok ? 'ok' : 'diff'
      const suffix = v.ok ? '' : ' ≠'
      return `<td class="${cls}">${escapeHtml(v.observed)}${suffix}</td>`
    }).join('')
    return `<tr><th>${escapeHtml(row.label)} <small>(${escapeHtml(row.source)}.${escapeHtml(row.jsonPath)})</small></th><td>${escapeHtml(row.expected)}</td>${cells}</tr>`
  }).join('')

  const runSectionsHtml = model.runs.map(r => {
    const shotsHtml = r.screenshots.map(s =>
      `<a class="shot" href="${escapeHtml(s.href)}"><img src="${escapeHtml(s.href)}" alt="${escapeHtml(s.name)}"><span>${escapeHtml(s.name)}</span></a>`
    ).join(' ')
    const linksHtml = r.evidenceLinks.map(l =>
      `<a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`
    ).join('')
    return [
      `<section>`,
      `<h3>${escapeHtml(r.phase)} · ${escapeHtml(r.runId)}${r.timedOut ? ' <b>超时，后续未完成</b>' : ''}</h3>`,
      `<p>${escapeHtml(r.startedAt)} · verifyMode=${escapeHtml(r.verifyMode)} · ${escapeHtml(r.origin)} · cleanup=${escapeHtml(r.cleanup)} · elapsed=${escapeHtml(r.elapsedMs !== null ? `${r.elapsedMs}ms` : '-')}</p>`,
      `<p class="hash">baseline: ${escapeHtml(r.baselineHash)}</p>`,
      shotsHtml ? `<div class="shots">${shotsHtml}</div>` : '<p class="muted">无截图附件</p>',
      `<div class="links">${linksHtml}</div>`,
      `</section>`
    ].join('\n')
  }).join('\n')

  return [
    '<!doctype html>',
    '<html lang="zh">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP_HEADER}">`,
    `<title>${escapeHtml(model.acceptanceTitle)} · ${escapeHtml(model.deliveryId)} 报告</title>`,
    '<style>',
    'body{font:15px/1.5 system-ui,-apple-system,sans-serif;max-width:1080px;margin:2.5em auto;padding:0 1.5em;color:#19344d;background:#f2f6fb}',
    'table,section{width:100%;background:#fff;margin:1em 0;border-collapse:collapse;box-sizing:border-box;border:1px solid #dae1e7}',
    'td,th,section{padding:10px 12px;text-align:left;border-bottom:1px solid #dae1e7;vertical-align:top}',
    'small,.muted,.hash{color:#5a6e82;font-size:0.88em;overflow-wrap:anywhere}',
    'b,.diff,pre{color:#a33716}',
    '.ok{color:#1b6b3a}',
    'pre{white-space:pre-wrap;background:#fff8f6;padding:10px;border:1px solid #f0cbc0}',
    '.links a{display:block;overflow-wrap:anywhere;color:#005b87;text-decoration:none;margin:2px 0}',
    '.links a:hover{text-decoration:underline}',
    '.shots{display:flex;flex-wrap:wrap;gap:12px;margin:10px 0}',
    '.shot{display:inline-flex;flex-direction:column;gap:4px;text-decoration:none;color:#19344d;max-width:46%}',
    '.shot img{max-width:100%;border:1px solid #dae1e7}',
    '</style>',
    '</head>',
    '<body>',
    `<h1>${escapeHtml(model.acceptanceTitle)} · ${escapeHtml(model.persistenceId)}</h1>`,
    `<h2>${escapeHtml(statusText)}</h2>`,
    `<p>交付 ${escapeHtml(model.deliveryId)} · 模式 ${escapeHtml(model.mode)} · 核验 ${escapeHtml(model.verifyMode)} · 生成 ${escapeHtml(model.generatedAt)} · 非人工签收</p>`,
    blocked ? `<pre>${escapeHtml(model.issues.join('\n'))}</pre>` : '',
    `<table><thead><tr><th>检查点</th><th>预期</th>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rowsHtml}</tbody></table>`,
    runSectionsHtml,
    '</body>',
    '</html>\n'
  ].filter(Boolean).join('\n')
}

export function generateExternalReport(
  projectDir: string,
  deliveryId: string,
  options: { outPath?: string; config?: ExternalConfig; configPath?: string } = {}
): ExternalReportResult {
  if (!isValidId(deliveryId, 'delivery')) throw Error('Invalid delivery id')
  const config = options.config ?? loadExternalConfig(projectDir, options.configPath).config
  const deliveryDir = assertSafeSubpath(projectDir, path.join('.aiqa', 'artifacts', deliveryId))
  const stat = fs.lstatSync(deliveryDir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Delivery directory is not a regular directory')

  const issues: string[] = []
  const rounds: InspectedExternalRun[] = []
  const runDirs = fs.readdirSync(deliveryDir, { withFileTypes: true })
    .filter(e => (e.isDirectory() || e.isSymbolicLink()) && runPattern.test(e.name))
    .map(e => e.name)
    .sort()

  for (const id of runDirs) {
    const dir = path.join(deliveryDir, id)
    try {
      const round = inspectExternalRun(dir)
      if (round.problems.length) issues.push(...round.problems.map(p => `${id}: ${p}`))
      rounds.push(round)
    } catch (error) {
      issues.push(`清单缺失或损坏 ${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  rounds.sort((a, b) => String(a.manifest.startedAt ?? '').localeCompare(String(b.manifest.startedAt ?? '')))

  const isSingle = rounds.length === 1 && rounds[0].manifest.phase === 'single'
  const mode: 'pair' | 'single' = isSingle ? 'single' : 'pair'

  const outputPath = options.outPath
    ? path.resolve(options.outPath)
    : path.join(deliveryDir, `${mode === 'pair' ? 'compare' : 'report'}-${Date.now()}.html`)
  guardImmutableOutputPath(outputPath)
  const htmlDir = path.dirname(outputPath)

  let selectedRounds: (InspectedExternalRun | undefined)[] = []
  if (mode === 'single') {
    const r = rounds[0]
    const v = validateExternalRun(r, config, 'single')
    if (!v.ok) issues.push(...v.issues.map(i => `single: ${i}`))
    selectedRounds = [r]
  } else {
    const a = rounds.findLast(r => r.manifest.phase === 'A')
    const b = rounds.findLast(r => r.manifest.phase === 'B')
    if (!a) issues.push('A: 未执行')
    else {
      const va = validateExternalRun(a, config, 'A')
      if (!va.ok) issues.push(...va.issues.map(i => `A: ${i}`))
    }
    if (!b) issues.push('B: 未执行')
    else {
      const vb = validateExternalRun(b, config, 'B')
      if (!vb.ok) issues.push(...vb.issues.map(i => `B: ${i}`))
    }
    if (rounds.length !== runDirs.length) issues.push('存在损坏或未封存运行目录')
    const pair = verifyExternalPair(rounds, config)
    if (!pair.ok) issues.push(...pair.issues.map(i => `配对失败：${i}`))
    selectedRounds = [a, b]
  }

  const checkpoints: ReportCheckpointRow[] = config.checkpoints.assertions.map(a => ({
    id: a.id,
    label: a.label,
    source: a.source,
    jsonPath: a.jsonPath,
    expected: a.expected,
    persistenceCritical: a.persistenceCritical,
    values: selectedRounds.map((r, idx) => {
      const phaseLabel = mode === 'single' ? 'single' : (idx === 0 ? 'A' : 'B')
      const sourceObj = r ? (a.source === 'page' ? (r.page ?? r.data['page.json'])
        : a.source === 'api' ? (r.api ?? r.data['api.json'])
          : (r.verify ?? r.data['verify.json'])) : undefined
      const observed = sourceObj !== undefined ? extractValue(sourceObj, a.jsonPath) : undefined
      const ok = observed !== undefined && isDeepStrictEqual(observed, a.expected)
      return { phase: phaseLabel, observed: observed === undefined ? null : observed, ok }
    })
  }))

  const runSections: ReportRunSection[] = rounds.map(r => {
    const rawElapsed = r.page?.elapsedMs ?? r.data['page.json']?.elapsedMs
    const elapsedMs = typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed >= 0 ? rawElapsed : null
    const shotIndex = r.screenshots ?? r.data['screenshots/index.json']
    const screenshots: { name: string; href: string }[] = []
    if (shotIndex && typeof shotIndex === 'object' && !Array.isArray(shotIndex)) {
      for (const [name, entry] of Object.entries(shotIndex)) {
        const nativePath = (entry as Record<string, unknown>)?.nativePath
        if (typeof nativePath === 'string' && nativePath) {
          screenshots.push({ name, href: relativeHref(htmlDir, path.join(r.runDir, nativePath)) })
        }
      }
    }
    const evidenceFiles = ['manifest.json', 'lifecycle.json', ...r.links.filter(p => p !== 'manifest.json' && p !== 'lifecycle.json')]
    const evidenceLinks = [...new Set(evidenceFiles)].map(rel => ({
      label: rel,
      href: relativeHref(htmlDir, path.join(r.runDir, rel))
    }))
    return {
      runId: r.manifest.runId,
      runDir: r.runDir,
      phase: r.manifest.phase,
      startedAt: String(r.manifest.startedAt ?? ''),
      verifyMode: String(r.manifest.verifyMode ?? config.verify.mode),
      origin: String(r.manifest.origin ?? ''),
      cleanup: String(r.lifecycle?.cleanup ?? ''),
      elapsedMs,
      baselineHash: String(r.manifest.baselineHash ?? ''),
      timedOut: Boolean(r.timeout ?? r.data['timeout.json']),
      screenshots,
      evidenceLinks
    }
  })

  const cleanIssues = issues.map(i => redactText(i))
  const model: ExternalReportModel = {
    deliveryId,
    mode,
    acceptanceTitle: `${config.project.acceptanceId}/${config.project.acceptanceVersion}`,
    persistenceId: config.checkpoints.persistenceId,
    verifyMode: config.verify.mode,
    generatedAt: new Date().toISOString(),
    issues: cleanIssues,
    checkpoints,
    runs: runSections
  }

  const html = renderExternalReportHtml(model)
  writeExclusive(outputPath, html)

  return {
    schemaVersion: '1.0',
    ok: cleanIssues.length === 0,
    deliveryId,
    mode,
    outputPath: slash(outputPath),
    issues: cleanIssues,
    checkpoints
  }
}
