import fs from 'node:fs'
import path from 'node:path'
import { runPattern, slash } from './triage.ts'
import { loadExternalConfig, type ExternalConfig } from './ext-config.ts'
import { assertSafeSubpath, isValidId, redactText, writeExclusive } from './ext-safety.ts'
import {
  inspectExternalRun,
  runExternalNegativeSuite,
  validateExternalRun,
  type InspectedExternalRun
} from './ext-evidence.ts'
import { runExternalDelivery } from './ext-runner.ts'
import { triageExternalRun } from './ext-triage.ts'
import { generateExternalReport } from './ext-report.ts'
import { formatExternalReviewMarkdown, runExternalReview } from './ext-review.ts'
import { writeExternalHistoryFiles } from './ext-history.ts'
import { guardImmutableOutputPath } from './ext-defect.ts'

export interface ExternalRegressDeps {
  runDelivery?: typeof runExternalDelivery
  generateReport?: typeof generateExternalReport
  runNegativeSuite?: typeof runExternalNegativeSuite
  triageRun?: typeof triageExternalRun
  runReview?: typeof runExternalReview
  writeHistory?: typeof writeExternalHistoryFiles
}

export interface ExternalRegressOptions {
  config?: ExternalConfig
  configPath?: string
  noHistory?: boolean
  allowNonLoopback?: boolean
  deps?: ExternalRegressDeps
}

export interface ExternalRegressResult {
  schemaVersion: '1.0'
  deliveryId: string
  ok: boolean
  exitCode: number
  steps: Record<string, { ok: boolean; [key: string]: unknown }>
  error?: string
}

function listRunIds(deliveryDir: string): string[] {
  return fs.readdirSync(deliveryDir, { withFileTypes: true })
    .filter(e => (e.isDirectory() || e.isSymbolicLink()) && runPattern.test(e.name))
    .map(e => e.name)
    .sort()
}

export async function runExternalRegression(
  projectDir: string,
  deliveryId: string,
  options: ExternalRegressOptions = {}
): Promise<ExternalRegressResult> {
  const steps: ExternalRegressResult['steps'] = {}
  const result: ExternalRegressResult = {
    schemaVersion: '1.0',
    deliveryId,
    ok: false,
    exitCode: 2,
    steps
  }
  const deps = options.deps ?? {}
  const execRun = deps.runDelivery ?? runExternalDelivery
  const execReport = deps.generateReport ?? generateExternalReport
  const execNegative = deps.runNegativeSuite ?? runExternalNegativeSuite
  const execTriage = deps.triageRun ?? triageExternalRun
  const execReview = deps.runReview ?? runExternalReview
  const execHistory = deps.writeHistory ?? writeExternalHistoryFiles

  let config: ExternalConfig
  let deliveryDir: string
  let firstRunId: string
  let firstRound: InspectedExternalRun

  try {
    if (!isValidId(deliveryId, 'delivery')) throw Error('Invalid delivery id')
    config = options.config ?? loadExternalConfig(projectDir, options.configPath).config
    deliveryDir = assertSafeSubpath(projectDir, path.join('.aiqa', 'artifacts', deliveryId))
    guardImmutableOutputPath(path.join(deliveryDir, 'review.md'))
    const ids = listRunIds(deliveryDir)
    if (ids.length !== 1) throw Error('需要恰好 1 个已封存的首败 A，禁止覆盖或重复回归')
    firstRunId = ids[0]
    firstRound = inspectExternalRun(path.join(deliveryDir, firstRunId))
    if (firstRound.problems.length > 0) throw Error('首败 A 证据不完整或被篡改')
    if (firstRound.manifest.phase !== 'A' || firstRound.manifest.parent !== null) {
      throw Error('首败必须为无父绑定的阶段 A')
    }
    if (firstRound.lifecycle.cleanup !== 'complete') {
      throw Error('首败 A 清理未完成')
    }
    const valA = validateExternalRun(firstRound, config, 'A')
    if (!valA.ok) throw Error(`首败 A 校验未通过：${valA.issues.join('; ')}`)
    const triageA = execTriage(projectDir, firstRound.runDir, config)
    if (triageA.category !== 'BUSINESS_PERSISTENCE_DEFECT') {
      throw Error(`首败 A 分诊结果为 ${triageA.category}，并非 BUSINESS_PERSISTENCE_DEFECT`)
    }
    steps.precheckA = { ok: true, runId: firstRunId, category: triageA.category }
  } catch (error) {
    steps.precheckA = { ok: false }
    result.error = redactText(error instanceof Error ? error.message : String(error))
    return result
  }

  result.exitCode = 3
  try {
    const runB = await execRun(projectDir, {
      deliveryId,
      phase: 'B',
      configPath: options.configPath,
      allowNonLoopback: options.allowNonLoopback
    })
    const added = listRunIds(deliveryDir).filter(id => id !== firstRunId)
    const runBId = added.length === 1 ? added[0] : (runB.runId && added.includes(runB.runId) ? runB.runId : null)
    steps.runB = { ok: runB.exitCode === 0 && !!runBId, runId: runBId, exitCode: runB.exitCode }
    if (runB.exitCode === 3) {
      result.error = redactText(runB.error ?? 'Phase B infrastructure failure')
      return result
    }

    let pairRounds: InspectedExternalRun[] | null = null
    let safeInspect = true
    try {
      const aAgain = inspectExternalRun(path.join(deliveryDir, firstRunId))
      if (runBId) {
        const bRound = inspectExternalRun(path.join(deliveryDir, runBId))
        pairRounds = [aAgain, bRound]
      }
    } catch {
      safeInspect = false
    }

    let reportOk = false
    let reportPath: string | null = null
    if (safeInspect) {
      try {
        const rep = execReport(projectDir, deliveryId, { config, configPath: options.configPath })
        reportOk = rep.ok
        reportPath = rep.outputPath
        steps.report = { ok: rep.ok, outputPath: rep.outputPath, issues: rep.issues }
      } catch (error) {
        steps.report = { ok: false, error: redactText(error instanceof Error ? error.message : String(error)) }
      }
    } else {
      steps.report = { ok: false, error: 'A/B 证据目录不安全或损坏' }
    }

    const proceed = Boolean(steps.runB.ok && reportOk && pairRounds && pairRounds.length === 2)
    let negResult: { ok: boolean; total: number; blockedCount: number } | undefined
    if (proceed && pairRounds) {
      const neg = execNegative(pairRounds, config)
      negResult = { ok: neg.ok, total: neg.total, blockedCount: neg.blockedCount }
      steps.negative = { ok: neg.ok, executed: true, total: neg.total, blockedCount: neg.blockedCount }
    } else {
      steps.negative = { ok: false, executed: false, total: 16, blockedCount: 0 }
    }

    const triageB = runBId
      ? execTriage(projectDir, path.join(deliveryDir, runBId), config)
      : null
    steps.triageB = { ok: triageB?.category === 'PASSED', category: triageB?.category ?? null }

    const failedSteps = Object.keys(steps).filter(k => !steps[k].ok)
    const review = execReview(projectDir, deliveryId, {
      config,
      configPath: options.configPath,
      skipNegative: !proceed,
      negativeSuiteResult: negResult,
      failedSteps
    })
    const reviewPath = path.join(deliveryDir, `review-${Date.now()}.md`)
    guardImmutableOutputPath(reviewPath)
    writeExclusive(reviewPath, formatExternalReviewMarkdown(review))
    steps.review = {
      ok: review.verdict === 'READY_FOR_INDEPENDENT_REVIEW' && failedSteps.length === 0,
      verdict: review.verdict,
      reportPath: slash(reviewPath)
    }

    if (!options.noHistory) {
      const hist = execHistory(projectDir, { config, configPath: options.configPath })
      steps.history = { ok: true, jsonPath: hist.jsonPath, mdPath: hist.mdPath }
    }

    result.ok = Object.values(steps).every(s => s.ok) && review.verdict === 'READY_FOR_INDEPENDENT_REVIEW'
    result.exitCode = result.ok ? 0 : 1
    return result
  } catch (error) {
    result.error = redactText(error instanceof Error ? error.message : String(error))
    return result
  }
}
