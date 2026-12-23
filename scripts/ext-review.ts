import fs from 'node:fs'
import path from 'node:path'
import { runPattern, slash, UnsafeEvidencePath } from './triage.ts'
import { loadExternalConfig, type ExternalConfig } from './ext-config.ts'
import { verifyBaseline } from './ext-baseline.ts'
import { assertSafeSubpath, isValidId, readJsonSafe, redactText } from './ext-safety.ts'
import {
  inspectExternalRun,
  runExternalNegativeSuite,
  validateExternalRun,
  verifyExternalPair,
  type InspectedExternalRun
} from './ext-evidence.ts'
import { triageExternalRun } from './ext-triage.ts'
import { checkExternalHealGuardFiles, redactGuardText, type ExternalHealGuardResult } from './ext-heal-guard.ts'

export interface ReviewRunSummary {
  runId: string
  triage: string
  validateOk: boolean
  elapsedMs: number | null
}

export interface ReviewGuardSummary {
  allowed: boolean
  unchanged: boolean
  requiresBaselineReview: boolean
  baseline: { sha256: string }
  candidate: { sha256: string }
  violations: { rule: string; line: number; severity: 'error'; message: string }[]
  allowedChanges: { line: number; kind: string }[]
}

export interface ReviewNegativeSummary {
  executed: boolean
  ok: boolean
  total: number
  blockedCount: number
}

export interface ExternalReviewReport {
  schemaVersion: '1.0'
  deliveryId: string
  generatedAt: string
  verdict: 'BLOCKED' | 'READY_FOR_INDEPENDENT_REVIEW'
  blockingIssues: string[]
  runs: { A: ReviewRunSummary | null; B: ReviewRunSummary | null }
  pairCheck: { ok: boolean; error: string | null }
  healGuard: ReviewGuardSummary | null
  negativeSuite: ReviewNegativeSummary
  baselineCheck: {
    ok: boolean
    bundleHash: string | null
    expectedBundleHash: string | null
    added: string[]
    removed: string[]
    modified: string[]
  }
  formalAcceptanceConfirmed: false
  humanSignOff: {
    reviewer: null
    decision: null
    formalExpectedConfirmer: null
    signedAt: null
  }
}

export interface ExternalReviewOptions {
  config?: ExternalConfig
  configPath?: string
  candidate?: string
  baselineCase?: string
  skipNegative?: boolean
  negativeSuiteResult?: { ok: boolean; total: number; blockedCount: number }
  failedSteps?: string[]
}

function summarizeGuard(r: ExternalHealGuardResult): ReviewGuardSummary {
  // Never pass raw diff into review JSON/Markdown.
  return {
    allowed: r.allowed,
    unchanged: r.unchanged,
    requiresBaselineReview: r.requiresBaselineReview,
    baseline: { sha256: r.baseline.sha256 },
    candidate: { sha256: r.candidate.sha256 },
    violations: r.violations.map(v => ({
      rule: v.rule,
      line: v.line,
      severity: 'error' as const,
      message: redactGuardText(v.message)
    })),
    allowedChanges: r.allowedChanges.map(c => ({ line: c.line, kind: c.kind }))
  }
}

function findDefaultBaselineCase(projectDir: string, config: ExternalConfig): string | null {
  // Prefer frozen cases listed in .aiqa/baseline.json (supports nested subdirectories).
  try {
    const baselinePath = assertSafeSubpath(projectDir, '.aiqa/baseline.json')
    const baseline = readJsonSafe<{ cases?: Record<string, string> }>(baselinePath)
    if (baseline?.cases && typeof baseline.cases === 'object' && !Array.isArray(baseline.cases)) {
      for (const relCase of Object.keys(baseline.cases).sort()) {
        try {
          const full = assertSafeSubpath(projectDir, relCase)
          if (fs.lstatSync(full).isFile()) return full
        } catch { /* skip missing or unsafe entry */ }
      }
    }
  } catch { /* fallback to recursive scan */ }

  try {
    const casesDir = assertSafeSubpath(projectDir, config.cases.dir)
    const found: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = assertSafeSubpath(projectDir, path.join(dir, entry.name))
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile()) {
          const rel = slash(path.relative(casesDir, full))
          if (config.cases.include.some(glob => path.matchesGlob(rel, slash(glob)))) {
            found.push(full)
          }
        }
      }
    }
    walk(casesDir)
    found.sort()
    return found[0] ?? null
  } catch {
    return null
  }
}

export function runExternalReview(
  projectDir: string,
  deliveryId: string,
  options: ExternalReviewOptions = {}
): ExternalReviewReport {
  if (!isValidId(deliveryId, 'delivery')) throw Error('Invalid delivery id')
  const config = options.config ?? loadExternalConfig(projectDir, options.configPath).config
  const blockingIssues: string[] = []
  const addBlock = (msg: string) => blockingIssues.push(redactText(msg.replaceAll('\n', ' ')))

  if (options.failedSteps?.length) {
    addBlock(`前序回归步骤未通过：${options.failedSteps.join(', ')}`)
  }

  let deliveryDir = ''
  let ids: string[] = []
  const rounds: InspectedExternalRun[] = []
  try {
    deliveryDir = assertSafeSubpath(projectDir, path.join('.aiqa', 'artifacts', deliveryId))
    const stat = fs.lstatSync(deliveryDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new UnsafeEvidencePath('Delivery path is not a directory')
    ids = fs.readdirSync(deliveryDir, { withFileTypes: true })
      .filter(e => (e.isDirectory() || e.isSymbolicLink()) && runPattern.test(e.name))
      .map(e => e.name)
      .sort()
  } catch (error) {
    if (error instanceof UnsafeEvidencePath) {
      addBlock('交付路径含符号链接/联接或非目录')
    } else {
      addBlock('交付目录缺失或不可读')
    }
  }

  for (const id of ids) {
    try {
      rounds.push(inspectExternalRun(path.join(deliveryDir, id)))
    } catch {
      addBlock(`路径不安全或清单损坏：${id}`)
    }
  }
  rounds.sort((a, b) => String(a.manifest.startedAt ?? '').localeCompare(String(b.manifest.startedAt ?? '')))

  // Baseline verification
  let baselineCheck: ExternalReviewReport['baselineCheck'] = {
    ok: false,
    bundleHash: null,
    expectedBundleHash: null,
    added: [],
    removed: [],
    modified: []
  }
  try {
    const b = verifyBaseline(projectDir, config)
    baselineCheck = {
      ok: b.ok,
      bundleHash: b.bundleHash,
      expectedBundleHash: b.expectedBundleHash,
      added: b.added,
      removed: b.removed,
      modified: b.modified
    }
    if (!b.ok) addBlock('动态基线漂移或与归档不匹配')
  } catch {
    addBlock('动态基线缺失或非法')
  }

  // Pair check
  let pairError: string | null = null
  const expectedBaselineHash = baselineCheck.ok ? (baselineCheck.expectedBundleHash ?? undefined) : undefined
  if (ids.length !== rounds.length || rounds.length !== 2) {
    pairError = 'A/B 轮次数量异常或存在损坏轮次'
    addBlock(`配对失败：${pairError}`)
  } else {
    const pair = verifyExternalPair(rounds, config, expectedBaselineHash)
    if (!pair.ok) {
      pairError = 'A/B 轮次、顺序或父证据绑定不符'
      addBlock(`配对失败：${pairError}`)
    }
  }

  const checkPhase = (phase: 'A' | 'B'): ReviewRunSummary | null => {
    const round = rounds.find(r => r.manifest.phase === phase)
    if (!round || round.problems.length) {
      addBlock(`${phase} 缺失或摘要异常`)
      return null
    }
    const validation = validateExternalRun(round, config, phase, expectedBaselineHash)
    if (!validation.ok) {
      addBlock(`${phase} 原生报告或检查点验证失败`)
    }
    const rawElapsed = round.page?.elapsedMs ?? round.data['page.json']?.elapsedMs
    const elapsedMs = typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed >= 0
      ? rawElapsed
      : null
    if (config.targets.some(t => t.enabled && t.type === 'web') && elapsedMs === null) {
      addBlock(`${phase} elapsedMs 缺失或不是有限非负数字`)
    }
    let triageCategory = 'EVIDENCE_MISSING_OR_TAMPERED'
    try {
      triageCategory = triageExternalRun(projectDir, round.runDir, config).category
    } catch {
      addBlock(`${phase} 分诊失败`)
    }
    const expectedCategory = phase === 'A' ? 'BUSINESS_PERSISTENCE_DEFECT' : 'PASSED'
    if (triageCategory !== expectedCategory) {
      addBlock(`${phase}: ${triageCategory}`)
    }
    return {
      runId: round.manifest.runId,
      triage: triageCategory,
      validateOk: validation.ok,
      elapsedMs
    }
  }

  const runs = {
    A: checkPhase('A'),
    B: checkPhase('B')
  }

  // Optional heal guard check
  let healGuard: ReviewGuardSummary | null = null
  if (options.candidate !== undefined) {
    try {
      const candidatePath = assertSafeSubpath(projectDir, options.candidate, { allowMissing: true })
      if (!fs.existsSync(candidatePath) || !fs.lstatSync(candidatePath).isFile()) {
        addBlock('候选脚本缺失、不可读或非普通文件')
      } else {
        const baselinePath = options.baselineCase !== undefined
          ? assertSafeSubpath(projectDir, options.baselineCase, { allowMissing: true })
          : findDefaultBaselineCase(projectDir, config)
        if (!baselinePath || !fs.existsSync(baselinePath)) {
          addBlock('未找到基准测试脚本用于自愈守卫比对')
        } else {
          const result = checkExternalHealGuardFiles(baselinePath, candidatePath, config)
          healGuard = summarizeGuard(result)
          if (!healGuard.allowed) addBlock('自愈守卫拒绝候选脚本')
        }
      }
    } catch {
      addBlock('候选脚本或基准脚本路径不安全、缺失或无法解析')
    }
  }

  // Negative suite
  let negativeSuite: ReviewNegativeSummary = { executed: false, ok: false, total: 16, blockedCount: 0 }
  if (options.skipNegative) {
    addBlock('跳过负向自检套件（--skip-negative）')
  } else if (options.negativeSuiteResult) {
    negativeSuite = {
      executed: true,
      ok: options.negativeSuiteResult.ok && options.negativeSuiteResult.blockedCount === options.negativeSuiteResult.total,
      total: options.negativeSuiteResult.total,
      blockedCount: options.negativeSuiteResult.blockedCount
    }
    if (!negativeSuite.ok) addBlock('负向自检套件未全部阻断')
  } else if (rounds.length === 2) {
    try {
      const neg = runExternalNegativeSuite(rounds, config, expectedBaselineHash)
      negativeSuite = { executed: true, ok: neg.ok, total: neg.total, blockedCount: neg.blockedCount }
      if (!neg.ok) addBlock(`负向自检套件未全部阻断（${neg.blockedCount}/${neg.total}）`)
    } catch {
      addBlock('负向自检套件执行失败')
    }
  } else {
    addBlock('缺少完整 A/B 配对，无法执行负向自检套件')
  }

  const verdict: ExternalReviewReport['verdict'] = blockingIssues.length === 0
    ? 'READY_FOR_INDEPENDENT_REVIEW'
    : 'BLOCKED'

  return {
    schemaVersion: '1.0',
    deliveryId,
    generatedAt: new Date().toISOString(),
    verdict,
    blockingIssues,
    runs,
    pairCheck: { ok: pairError === null, error: pairError },
    healGuard,
    negativeSuite,
    baselineCheck,
    formalAcceptanceConfirmed: false,
    humanSignOff: {
      reviewer: null,
      decision: null,
      formalExpectedConfirmer: null,
      signedAt: null
    }
  }
}

export function formatExternalReviewMarkdown(r: ExternalReviewReport): string {
  const n = r.negativeSuite
  const guardLine = r.healGuard
    ? `- 自愈守卫：${r.healGuard.allowed ? '允许' : '拒绝'}${r.healGuard.requiresBaselineReview ? '；需独立复审基准并重跑 A/B' : ''}（${r.healGuard.violations.length} 条违规，${r.healGuard.allowedChanges.length} 处允许改动）`
    : '- 自愈守卫：未提供候选'
  const guardDetails = r.healGuard?.violations.map(
    v => `  - [${v.rule}] L${v.line}: ${redactGuardText(v.message)}`
  ) ?? []

  return [
    `# 独立审核预检 · ${r.deliveryId}`,
    `\n${r.generatedAt} · **${r.verdict}**\n`,
    `- A：${r.runs.A ? `${r.runs.A.runId} · ${r.runs.A.triage} · validate=${r.runs.A.validateOk} · ${r.runs.A.elapsedMs ?? '-'}ms` : '缺证'}`,
    `- B：${r.runs.B ? `${r.runs.B.runId} · ${r.runs.B.triage} · validate=${r.runs.B.validateOk} · ${r.runs.B.elapsedMs ?? '-'}ms` : '缺证'}`,
    `- 配对：${r.pairCheck.ok}${r.pairCheck.error ? `（${redactText(r.pairCheck.error)}）` : ''}`,
    `- 负例：${n.executed ? `${n.blockedCount}/${n.total} BLOCK · ok=${n.ok}` : '未执行'}`,
    `- 基线：${r.baselineCheck.ok ? '一致' : '漂移或缺失'}（bundle=${r.baselineCheck.bundleHash ?? '-'}）`,
    guardLine,
    ...guardDetails,
    ...r.blockingIssues.map(s => `- 阻塞：${redactText(s.replaceAll('\n', ' '))}`),
    '\n正式预期未确认。此报告不代表自动签收。\n',
    '独立会话 / 审核员：________\n',
    '意见与阻塞项：________\n',
    '人类正式预期确认：________\n',
    '仅人填写：签收/退回 ________ 姓名及日期 ________\n'
  ].join('\n')
}
