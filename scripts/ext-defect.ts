import fs from 'node:fs'
import path from 'node:path'
import { runPattern, slash } from './triage.ts'
import { loadExternalConfig, type ExternalConfig } from './ext-config.ts'
import { assertNoSymlinkChain, redactText, writeExclusive } from './ext-safety.ts'
import { inspectExternalRun, validateExternalRun, type InspectedExternalRun } from './ext-evidence.ts'
import { triageExternalRun, type ExternalTriageResult } from './ext-triage.ts'

export interface ExternalDefectResult {
  schemaVersion: '1.0'
  ok: boolean
  created: boolean
  category: string
  runDir: string
  outputPath: string | null
  refusalReason: string | null
  reverifyCommand: string | null
}

/**
 * Guard output paths from landing inside any immutable <runId>/** directory.
 * Checks both lexical path and the realpath of the nearest existing ancestor.
 */
export function guardImmutableOutputPath(filePath: string): void {
  const absParent = path.dirname(path.resolve(filePath))
  const check = (dir: string) => {
    if (slash(dir).split('/').some(part => runPattern.test(part.toLowerCase()))) {
      throw Error('Immutable run directory')
    }
  }
  check(absParent)
  let ancestor = absParent
  for (;;) {
    if (fs.existsSync(ancestor)) {
      check(fs.realpathSync.native(ancestor))
      break
    }
    const next = path.dirname(ancestor)
    if (next === ancestor) break
    ancestor = next
  }
  assertNoSymlinkChain(filePath)
}

function encodeRelativeLink(fromDir: string, targetFile: string): string {
  const rel = path.relative(path.resolve(fromDir), path.resolve(targetFile))
  if (path.isAbsolute(rel)) throw Error('输出目录与证据必须位于同一卷')
  return slash(rel)
    .split('/')
    .map(part => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29'))
    .join('/')
}

export function renderExternalDefectMarkdown(
  triage: ExternalTriageResult,
  inspected: InspectedExternalRun,
  config: ExternalConfig,
  outPath?: string
): string {
  if (!triage.handoffEligible || triage.category !== 'BUSINESS_PERSISTENCE_DEFECT') {
    throw Error('非业务持久化缺陷，拒绝生成交接单')
  }
  const baseDir = path.dirname(path.resolve(outPath ?? triage.runDir))
  const link = (relFile: string) => encodeRelativeLink(baseDir, path.resolve(triage.runDir, relFile))

  const critical = triage.evidence.checkpoints.filter(c => c.persistenceCritical)
  const nonCritical = triage.evidence.checkpoints.filter(c => !c.persistenceCritical)
  const checkpointLines = [
    ...nonCritical.map(c => `- [通过] ${redactText(c.label)} (${c.source}.${c.jsonPath}): ${redactText(String(c.observed))} == ${redactText(String(c.expected))}`),
    ...critical.map(c => `- [偏离] ${redactText(c.label)} (${c.source}.${c.jsonPath}): 实际 ${redactText(String(c.observed))} ≠ 预期 ${redactText(String(c.expected))}`)
  ]

  const jsonFiles = ['manifest.json', 'lifecycle.json', ...inspected.links.filter(p => p.endsWith('.json'))]
  const uniqueJsonFiles = [...new Set(jsonFiles)]

  const reverifyCmd = `aiqa run --delivery ${triage.deliveryId} --phase B`
  const titleId = `${config.project.acceptanceId}/${config.project.acceptanceVersion}`
  const elapsedLabel = triage.evidence.elapsedMs !== null ? `${triage.evidence.elapsedMs}ms` : '-'

  return [
    `# ${redactText(titleId)} · ${redactText(config.checkpoints.persistenceId)} 保存后未持久化`,
    `交付 ${triage.deliveryId} · 阶段 ${triage.phase ?? inspected.manifest.phase} · ${triage.runId} · verifyMode=${inspected.manifest.verifyMode}`,
    '正式预期待人类确认，此缺陷单不代表自动签收。',
    `## 检查点对照（重开耗时 ${elapsedLabel}）\n\n${checkpointLines.join('\n') || '- 无检查点明细'}`,
    `## 失败判定依据\n\n${triage.reasons.map(r => redactText(r)).join('; ')}`,
    '## 离线证据',
    ...triage.evidence.screenshots.map(p => `![${path.basename(p)}](${link(p)})`),
    uniqueJsonFiles.map(p => `- [${p}](${link(p)})`).join('\n'),
    `复验：\`${reverifyCmd}\``,
    '不得修改测试脚本、验收标准或首次失败证据原件。',
    '修复说明：________\n'
  ].join('\n\n')
}

export function generateExternalDefect(
  projectDir: string,
  runDirInput: string,
  options: { outPath?: string; config?: ExternalConfig; configPath?: string } = {}
): ExternalDefectResult {
  const config = options.config ?? loadExternalConfig(projectDir, options.configPath).config
  const triage = triageExternalRun(projectDir, runDirInput, config)
  const base = {
    schemaVersion: '1.0' as const,
    category: triage.category,
    runDir: triage.runDir
  }
  const refuse = (reason: string): ExternalDefectResult => ({
    ...base,
    ok: false,
    created: false,
    outputPath: null,
    refusalReason: redactText(reason),
    reverifyCommand: null
  })

  if (!triage.handoffEligible || triage.category !== 'BUSINESS_PERSISTENCE_DEFECT') {
    return refuse(`${triage.category}：${triage.reasons.join('; ')}；${triage.nextAction}`)
  }

  const outputPath = options.outPath
    ? path.resolve(options.outPath)
    : path.join(path.dirname(triage.runDir), `defect-${triage.runId}.md`)
  guardImmutableOutputPath(outputPath)

  const round = inspectExternalRun(triage.runDir)
  if (round.manifest.phase === 'A') {
    const check = validateExternalRun(round, config, 'A')
    if (!check.ok) {
      return refuse(`A 阶段证据校验未通过：${check.issues.join('; ')}`)
    }
  }

  const markdown = renderExternalDefectMarkdown(triage, round, config, outputPath)
  try {
    writeExclusive(outputPath, markdown)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      return refuse('文件已存在，拒绝覆盖')
    }
    throw error
  }

  return {
    ...base,
    ok: true,
    created: true,
    outputPath: slash(outputPath),
    refusalReason: null,
    reverifyCommand: `aiqa run --project "${slash(path.resolve(projectDir))}" --delivery ${triage.deliveryId} --phase B`
  }
}
