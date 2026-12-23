import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { digest } from './evidence.ts'
import { TRIAGE_CATEGORIES, slash, UnsafeEvidencePath } from './triage.ts'
import { loadExternalConfig, type ExternalConfig, type CheckpointAssertion } from './ext-config.ts'
import { assertNoSymlinkChain, assertSafeSubpath, isValidId, redactText } from './ext-safety.ts'
import { inspectExternalRun, validateExternalRun, type InspectedExternalRun } from './ext-evidence.ts'
import { extractValue } from './ext-verifier.ts'

export type ExternalTriageCategory = typeof TRIAGE_CATEGORIES[number]

export interface ExternalTriageCheckpoint {
  id: string
  label: string
  source: CheckpointAssertion['source']
  jsonPath: string
  expected: string | number | boolean
  phaseAExpected?: string | number | boolean
  observed: unknown
  persistenceCritical: boolean
  status: 'pass' | 'deviated' | 'unexpected' | 'missing'
}

export interface ExternalTriageResult {
  schemaVersion: '1.0'
  runDir: string
  deliveryId: string
  runId: string
  phase: 'A' | 'B' | 'single' | null
  verifyMode: ExternalConfig['verify']['mode'] | null
  category: ExternalTriageCategory
  selfHealable: boolean
  handoffEligible: boolean
  reasons: string[]
  evidence: {
    manifestValid: boolean
    lifecycleValid: boolean
    exitCode: number | null
    elapsedMs: number | null
    checkpoints: ExternalTriageCheckpoint[]
    screenshots: string[]
  }
  nextAction: string
}

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const isFiniteNonNeg = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isIsoTime = (v: unknown): v is string => {
  if (typeof v !== 'string') return false
  const t = Date.parse(v)
  return Number.isFinite(t) && new Date(t).toISOString() === v
}
const isSha256 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const safeRelativeKey = (key: string): boolean =>
  !!key && !/[\\:\x00-\x1f]/.test(key) && key.split('/').every(p => p && p !== '.' && p !== '..')

function buildActions(config: ExternalConfig | null): Record<ExternalTriageCategory, string> {
  const budget = config?.budgets.reopenTimeoutMs ?? 5000
  return {
    EVIDENCE_MISSING_OR_TAMPERED: '保留原件；新建交付重新采集同期证据。',
    ENV_FAILURE: '检查运行环境、服务启动、浏览器、核验器权限及安全策略。',
    CLEANUP_FAILURE: '检查 lifecycle 与残留资源，确认服务/浏览器/临时目录停止后再清理。',
    TIMEOUT: `检查重开响应与加载时序，不得放宽 ${budget}ms 预算。`,
    NO_TESTS_OR_SKIPPED: '检查用例发现、筛选、跳过或中断状态后重跑。',
    BUSINESS_PERSISTENCE_DEFECT: '生成业务缺陷交接单（aiqa defect）。',
    PASSED: '提交证据或配对证据供独立审核（aiqa review）。',
    SCRIPT_OR_LOCATOR_ERROR: '人工排查脚本、定位器、断言及运行错误，不得弱化预期。',
    UNKNOWN: '人工核查原生报告、verify.json 与生命周期记录。'
  }
}

export function resolveExternalRunDir(projectDir: string, runDirInput: string): string {
  if (!runDirInput || typeof runDirInput !== 'string') throw Error('Invalid run directory')
  const root = path.resolve(projectDir)
  const normalizedInput = runDirInput.replaceAll('\\', '/').replace(/\/+$/, '')
  if (path.isAbsolute(runDirInput)) {
    assertNoSymlinkChain(runDirInput)
    return path.resolve(runDirInput)
  }
  const direct = assertSafeSubpath(root, normalizedInput, { allowMissing: true })
  if (fs.lstatSync(direct, { throwIfNoEntry: false })) return direct
  const parts = normalizedInput.split('/').filter(Boolean)
  if (parts.length === 2 && isValidId(parts[0], 'delivery') && isValidId(parts[1], 'run')) {
    return assertSafeSubpath(root, path.join('.aiqa', 'artifacts', parts[0], parts[1]), { allowMissing: true })
  }
  return direct
}

function evaluateCheckpoints(
  round: InspectedExternalRun | undefined,
  config: ExternalConfig | null,
  phase: 'A' | 'B' | 'single' | null
): ExternalTriageCheckpoint[] {
  if (!config || !round) return []
  const sources: Record<CheckpointAssertion['source'], unknown> = {
    page: round.page ?? round.data['page.json'],
    api: round.api ?? round.data['api.json'],
    verify: round.verify ?? round.data['verify.json']
  }
  return config.checkpoints.assertions.map(a => {
    const observed = extractValue(sources[a.source], a.jsonPath)
    let status: ExternalTriageCheckpoint['status']
    if (observed === undefined) {
      status = 'missing'
    } else if (isDeepStrictEqual(observed, a.expected)) {
      status = 'pass'
    } else if (a.persistenceCritical && (phase === 'A' || phase === 'single') && (a.phaseAExpected === undefined || isDeepStrictEqual(observed, a.phaseAExpected))) {
      status = 'deviated'
    } else {
      status = 'unexpected'
    }
    return {
      id: a.id,
      label: a.label,
      source: a.source,
      jsonPath: a.jsonPath,
      expected: a.expected,
      ...(a.phaseAExpected !== undefined && { phaseAExpected: a.phaseAExpected }),
      observed: observed === undefined ? null : observed,
      persistenceCritical: a.persistenceCritical,
      status
    }
  })
}

function verifyVerifierJson(verify: unknown, config: ExternalConfig | null, verifyMode: ExternalConfig['verify']['mode'] | null): string | null {
  if (!isRecord(verify)) return '缺少或损坏 verify.json'
  if (verify.schemaVersion !== '1.0' || typeof verify.ok !== 'boolean' || !Object.hasOwn(verify, 'observed') ||
      !isRecord(verify.meta) || typeof verify.readOnlyVerified !== 'boolean') {
    return 'verify.json 字段格式非法'
  }
  if (verifyMode && verify.mode !== verifyMode) return 'verify.mode 与 manifest 不一致'
  if (config) {
    if (verify.mode !== config.verify.mode) return 'verify.mode 与配置不一致'
    if (config.verify.mode === 'postgres' && (verify.readOnlyVerified !== true || verify.meta.readonly !== 'on')) {
      return 'postgres 只读会话未核验'
    }
    if (config.verify.mode === 'api-only' && (verify.meta.method !== config.verify.apiOnly?.method ||
        verify.meta.status !== (config.verify.apiOnly?.expectedStatus ?? 200))) {
      return 'api-only 回查方法或状态不符'
    }
  }
  return null
}

function verifyShotBindings(nativeRun: Record<string, any>, files: Record<string, string>, indexJson: unknown, config: ExternalConfig | null): string | null {
  if (!isRecord(indexJson)) return '缺少或损坏 screenshots/index.json'
  const expected: Record<string, { nativePath: string; sha256: string; stepId: string }> = {}
  for (const res of nativeRun.results) {
    for (const attempt of res.attempts) {
      for (const artifact of attempt.artifacts) {
        if (!isRecord(artifact) || typeof artifact.path !== 'string') return '原生附件元数据异常'
        const nativePath = 'native/results/' + artifact.path
        if (!safeRelativeKey(nativePath) || !isSha256(artifact.sha256) || files[nativePath] !== artifact.sha256) {
          return '原生附件哈希或路径异常'
        }
        if (artifact.kind !== 'screenshot' || artifact.producer?.kind === 'attempt') continue
        const stepId = artifact.producer?.stepId
        const step = attempt.steps.find((s: Record<string, any>) => s.id === stepId)
        const name = step?.label
        if (artifact.producer?.kind !== 'step' || !stepId || step?.api !== 'app.screenshot' ||
            step.status !== 'passed' || !name || typeof name !== 'string' || Object.hasOwn(expected, name) ||
            !nativePath.endsWith('.png') || (Array.isArray(step.artifacts) && !step.artifacts.includes(artifact.id))) {
          return '截图绑定或命名异常'
        }
        expected[name] = { nativePath, sha256: artifact.sha256, stepId }
      }
    }
  }
  if (!isDeepStrictEqual(expected, indexJson)) return 'screenshots/index.json 与原生报告不一致'
  if (config && !config.checkpoints.requiredScreenshots.every(name => Object.hasOwn(expected, name))) {
    return '缺少必需截图'
  }
  return null
}

export function triageExternalRun(projectDir: string, runDirInput: string, config?: ExternalConfig): ExternalTriageResult {
  let loadedConfig: ExternalConfig | null = config ?? null
  if (!loadedConfig) {
    try {
      loadedConfig = loadExternalConfig(projectDir).config
    } catch {
      loadedConfig = null
    }
  }

  let runDir = ''
  try {
    runDir = resolveExternalRunDir(projectDir, runDirInput)
  } catch (error) {
    if (error instanceof UnsafeEvidencePath) {
      const safeName = redactText(path.basename(runDirInput || 'unknown'))
      return {
        schemaVersion: '1.0',
        runDir: slash(redactText(runDirInput)),
        deliveryId: 'unknown',
        runId: safeName,
        phase: null,
        verifyMode: loadedConfig?.verify.mode ?? null,
        category: 'EVIDENCE_MISSING_OR_TAMPERED',
        selfHealable: false,
        handoffEligible: false,
        reasons: ['运行路径含符号链接/目录联接或越界'],
        evidence: { manifestValid: false, lifecycleValid: false, exitCode: null, elapsedMs: null, checkpoints: [], screenshots: [] },
        nextAction: buildActions(loadedConfig).EVIDENCE_MISSING_OR_TAMPERED
      }
    }
    throw error
  }

  const normalizedRunDir = slash(runDir).replace(/\/+$/, '')
  const runId = path.basename(normalizedRunDir)
  const deliveryId = path.basename(path.dirname(normalizedRunDir))
  if (!isValidId(runId, 'run') || !isValidId(deliveryId, 'delivery')) {
    throw Error('Invalid run directory')
  }

  let round: InspectedExternalRun | undefined
  let manifestValid = false
  let lifecycleValid = false
  let phase: 'A' | 'B' | 'single' | null = null
  let verifyMode: ExternalConfig['verify']['mode'] | null = loadedConfig?.verify.mode ?? null
  let exitCode: number | null = null
  let elapsedMs: number | null = null
  let screenshots: string[] = []

  const actions = buildActions(loadedConfig)
  const build = (category: ExternalTriageCategory, reason: string, selfHealable = false): ExternalTriageResult => {
    const cleanReason = redactText(reason)
    const handoffEligible = category === 'BUSINESS_PERSISTENCE_DEFECT'
    const nextAction = selfHealable
      ? '仅修复定位器或有界条件等待，执行 aiqa heal-check，经人工复核后重跑。'
      : actions[category]
    return {
      schemaVersion: '1.0',
      runDir: slash(redactText(normalizedRunDir)),
      deliveryId,
      runId,
      phase,
      verifyMode,
      category,
      selfHealable,
      handoffEligible,
      reasons: [cleanReason],
      evidence: {
        manifestValid,
        lifecycleValid,
        exitCode,
        elapsedMs,
        checkpoints: evaluateCheckpoints(round, loadedConfig, phase),
        screenshots
      },
      nextAction: redactText(nextAction)
    }
  }
  const missing = (why: string) => build('EVIDENCE_MISSING_OR_TAMPERED', why)

  try {
    assertNoSymlinkChain(runDir)
  } catch (error) {
    if (error instanceof UnsafeEvidencePath) return missing('运行路径含符号链接/联接或非目录')
    throw error
  }
  if (!fs.existsSync(runDir)) throw Error('Run directory does not exist')
  const stat = fs.lstatSync(runDir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) return missing('运行路径不是普通目录')

  try {
    round = inspectExternalRun(runDir)
  } catch (error) {
    return missing(`清单或生命周期损坏、证据缺失或路径含链接：${error instanceof Error ? error.message : String(error)}`)
  }

  const m = round.manifest
  const life = round.lifecycle
  const data = round.data
  const page = round.page ?? data['page.json']
  const verify = round.verify ?? data['verify.json']
  const nativeRun = (round.native ?? data['native/report.json'])?.run
  screenshots = round.links.filter(p => p.endsWith('.png'))

  if (m.phase === 'A' || m.phase === 'B' || m.phase === 'single') phase = m.phase
  if (typeof m.verifyMode === 'string' && ['api-only', 'reload', 'postgres', 'command'].includes(m.verifyMode)) {
    verifyMode = m.verifyMode
  }
  exitCode = typeof nativeRun?.exitCode === 'number' ? nativeRun.exitCode : (typeof m.exitCode === 'number' ? m.exitCode : null)
  if (isFiniteNonNeg(page?.elapsedMs)) elapsedMs = page.elapsedMs

  // Priority 1: EVIDENCE_MISSING_OR_TAMPERED
  if (round.problems.length > 0) return missing(round.problems.join('; '))
  if (m.schemaVersion !== '1.0' || m.origin !== 'live' || !phase ||
      !isSha256(m.baselineHash) || !isRecord(m.files) || !Object.keys(m.files).every(k => safeRelativeKey(k) && isSha256(m.files[k]))) {
    return missing('manifest 来源、版本、阶段或文件哈希异常')
  }
  if (phase === 'B') {
    if (!isRecord(m.parent) || !isValidId(m.parent.runId, 'run') || !isSha256(m.parent.manifest) || !isSha256(m.parent.lifecycle)) {
      return missing('B 阶段缺少有效的 parent 绑定')
    }
  } else if (m.parent !== null) {
    return missing(`${phase} 阶段 parent 必须为 null`)
  }
  if (loadedConfig && m.configHash !== undefined && m.configHash !== digest(JSON.stringify(loadedConfig))) {
    return missing('manifest.configHash 与当前配置不一致')
  }
  if (!isRecord(life) || life.runId !== runId || !Array.isArray(life.errors)) {
    return missing('lifecycle.json 损坏或 runId 不匹配')
  }
  if (!life.errors.every((e: unknown) => typeof e === 'string')) {
    return missing('lifecycle.errors 格式异常')
  }
  if (life.manifest !== round.manifestHash) {
    return missing('lifecycle.manifest 与 manifest 哈希不匹配')
  }
  if (!isIsoTime(m.startedAt) || !isIsoTime(m.endedAt) || !isIsoTime(life.finishedAt)) {
    return missing('manifest 或 lifecycle 时间戳格式非法')
  }
  const hasWebTarget = loadedConfig ? loadedConfig.targets.some(t => t.enabled && t.type === 'web') : (m.native !== null || page !== undefined)
  if (life.environment === 'ready' && hasWebTarget && (!nativeRun || m.native !== 'native/report.json')) {
    return missing('缺少 native/report.json')
  }
  if (page != null && (!isRecord(page) || (page.elapsedMs !== undefined && !isFiniteNonNeg(page.elapsedMs)))) {
    return missing('page.json 或 page.elapsedMs 格式非法')
  }
  if (verify != null && (!isRecord(verify) || (verify.elapsedMs !== undefined && !isFiniteNonNeg(verify.elapsedMs)))) {
    return missing('verify.json 或 verify.elapsedMs 格式非法')
  }
  // Strict native metadata validation BEFORE env/timeout/skip checks downgrade non-arrays
  if (nativeRun != null) {
    if (!isRecord(nativeRun) || !isRecord(nativeRun.summary)) return missing('native report 结构异常')
    if (!Array.isArray(nativeRun.errors)) return missing('run.errors 必须是数组')
    if (!Array.isArray(nativeRun.results)) return missing('run.results 必须是数组')
    for (const test of nativeRun.results) {
      if (!isRecord(test) || !Array.isArray(test.attempts)) return missing('test.attempts 必须是数组')
      for (const attempt of test.attempts) {
        if (!isRecord(attempt) || !Array.isArray(attempt.steps) || !Array.isArray(attempt.artifacts) || !Array.isArray(attempt.secondaryErrors)) {
          return missing('attempt.steps、artifacts 和 secondaryErrors 必须是数组')
        }
      }
    }
  }
  if (nativeRun != null && Array.isArray(nativeRun.results)) {
    for (const test of nativeRun.results) {
      if (test.selected !== true || test.repeat !== 0) {
        return missing('test.selected 必须为 true 且 repeat 必须为 0')
      }
      if (test.attempts.some((a: Record<string, any>) => a.index !== 0)) {
        return missing('attempt.index 必须为 0')
      }
    }
  }
  manifestValid = true

  // Priority 2: ENV_FAILURE
  const stages = life.errors.join(' ')
  if (life.environment !== 'ready' || life.injected === true ||
      /postgres|server|chrome|browser|runner|pair|42501|verifier/i.test(stages) ||
      ![0, 1, 2].includes(m.exitCode) || (nativeRun && ![0, 1, 2].includes(nativeRun.exitCode))) {
    return build('ENV_FAILURE', `环境或退出码异常：${stages || life.environment}`)
  }
  if (nativeRun && nativeRun.errors.length !== 0) {
    return build('ENV_FAILURE', 'native run.errors 非空')
  }
  const results: Record<string, any>[] = nativeRun ? nativeRun.results : []
  const attempts: Record<string, any>[] = results.flatMap(t => t.attempts)
  const items = nativeRun ? [nativeRun, ...results, ...attempts] : []
  const errors = [
    ...items.map(x => x.error),
    ...attempts.flatMap(a => a.secondaryErrors)
  ].filter(Boolean)
  const messages = errors.flatMap(e => isRecord(e) ? [e.code, e.message] : [e]).filter(x => typeof x === 'string').join(' ')
  if (/\b42501\b/.test(messages)) {
    return build('ENV_FAILURE', '原生权限异常 42501')
  }
  if (verify && verify.ok === false) {
    const vErr = typeof verify.meta?.error === 'string' ? verify.meta.error : '核验器执行失败'
    if (/(?:connection|postgres|missing|permission|42501|refused|blocked|loopback|command failed)/i.test(vErr)) {
      return build('ENV_FAILURE', `核验器环境失败：${vErr}`)
    }
  }

  // Priority 3: CLEANUP_FAILURE
  if (life.cleanup !== 'complete' ||
      !['not-managed', 'stopped'].includes(life.server) ||
      !['not-started', 'stopped'].includes(life.browser) ||
      /resource-stop|scratch-removal|cleanup|archive/.test(stages) ||
      attempts.some(a => a.cleanup !== 'complete')) {
    return build('CLEANUP_FAILURE', `清理未完成：${stages || life.cleanup}`)
  }
  if (![0, 1, 2].includes(life.exitCode)) {
    return build('ENV_FAILURE', 'lifecycle.exitCode 异常')
  }
  lifecycleValid = life.errors.length === 0 && life.injected === false && life.exitCode === m.exitCode

  // Priority 4: TIMEOUT
  const reopenLimit = loadedConfig?.budgets.reopenTimeoutMs ?? 5000
  const runLimit = loadedConfig?.budgets.runTimeoutMs ?? 120000
  const actionLimit = loadedConfig?.budgets.actionTimeoutMs ?? 5000
  const assertLimit = loadedConfig?.budgets.assertionTimeoutMs ?? 5000
  const runElapsed = Date.parse(m.endedAt) - Date.parse(m.startedAt)
  const stepTimedOut = attempts.some(a => a.steps.some((s: Record<string, any>) => {
    const limit = s.kind === 'assertion' ? assertLimit : actionLimit
    return !isFiniteNonNeg(s.durationMs) || s.durationMs > limit
  }))
  if (data['timeout.json'] || round.timeout || m.files['timeout.json'] ||
      (isFiniteNonNeg(page?.elapsedMs) && page.elapsedMs > reopenLimit) ||
      (isFiniteNonNeg(verify?.elapsedMs) && verify.elapsedMs > reopenLimit) ||
      runElapsed > runLimit || stepTimedOut ||
      /timeout|timed out/i.test(messages) ||
      (typeof verify?.meta?.error === 'string' && /timeout|timed out/i.test(verify.meta.error))) {
    return build('TIMEOUT', '重开、核验、步骤或原生等待超时')
  }

  // Priority 5: NO_TESTS_OR_SKIPPED
  if (nativeRun) {
    if (nativeRun.summary.executed === 0 || results.length === 0 || nativeRun.exitCode === 2 ||
        items.some(x => ['skipped', 'interrupted'].includes(x.status))) {
      return build('NO_TESTS_OR_SKIPPED', '零例、跳过或中断')
    }
    for (const key of ['flaky', 'skipped', 'interrupted'] as const) {
      if (nativeRun.summary[key] !== 0) {
        return build('NO_TESTS_OR_SKIPPED', `run.summary.${key} 不为 0`)
      }
    }
    for (const test of results) {
      const attempt = test.attempts[0]
      for (const [name, item] of [['test', test], ['attempt', attempt]] as const) {
        for (const key of ['skip', 'skipped', 'expectedFailure'] as const) {
          if (item && item[key] !== undefined && item[key] !== false) {
            return build('NO_TESTS_OR_SKIPPED', `${name}.${key} 异常`)
          }
        }
      }
    }
  } else if (m.exitCode === 2) {
    return build('NO_TESTS_OR_SKIPPED', '无可执行用例（exitCode=2）')
  }

  // Native test/attempt/step integrity checks (before classifying business vs script failure)
  const locatorFailure = exitCode === 1 && errors.length === 1 &&
    !/ASSERTION_FAILED/i.test(messages) &&
    !(loadedConfig && messages.includes(loadedConfig.checkpoints.persistenceId)) &&
    /locator|element.*not[ _-]found|no such element|wait[ _-]?for|condition.*wait|getBy(?:Role|Text|TestId|Label)/i.test(messages)

  if (nativeRun) {
    for (const test of results) {
      if (test.attempts.length !== 1) return missing('test.attempts.length 必须为 1')
      if (test.error != null) return build('SCRIPT_OR_LOCATOR_ERROR', 'test.error 非空', locatorFailure)
      const attempt = test.attempts[0]
      if (attempt.secondaryErrors.length !== 0) {
        return build('SCRIPT_OR_LOCATOR_ERROR', 'attempt.secondaryErrors 非空', locatorFailure)
      }
      const badStepIdx = attempt.steps.findIndex((s: Record<string, any>) => !isRecord(s) || s.status !== 'passed' || s.error != null)
      if (badStepIdx >= 0) {
        return build('SCRIPT_OR_LOCATOR_ERROR', `step[${badStepIdx}].status 非 passed 或存在 step.error`, locatorFailure)
      }
    }
  }

  // Verify evidence consistency & checkpoints for BUSINESS_PERSISTENCE_DEFECT vs PASSED
  if (loadedConfig && verify) {
    const verifyErr = verifyVerifierJson(verify, loadedConfig, verifyMode)
    if (!verifyErr && verify.ok === true) {
      const checkpoints = evaluateCheckpoints(round, loadedConfig, phase)
      const nonCritical = checkpoints.filter(c => !c.persistenceCritical)
      const critical = checkpoints.filter(c => c.persistenceCritical)
      const allNonCriticalPass = nonCritical.every(c => c.status === 'pass')
      const allCriticalPass = critical.length > 0 && critical.every(c => c.status === 'pass')
      const allCriticalDeviated = critical.length > 0 && critical.every(c => c.status === 'deviated')

      let webChainOk = true
      let nativePersistenceFailed = false
      let nativeAllPassed = false
      let nativeErrorReason = ''
      if (hasWebTarget) {
        const shotErr = nativeRun ? verifyShotBindings(nativeRun, m.files, round.screenshots ?? data['screenshots/index.json'], loadedConfig) : '缺少原生报告'
        if (!nativeRun || !page || shotErr || life.browser !== 'stopped') {
          webChainOk = false
          nativeErrorReason = shotErr || '缺少 Web 证据或浏览器未停止'
        } else {
          const n = results.length
          const expectedFailed = m.exitCode === 1
          const summaryMatches = isDeepStrictEqual(nativeRun.summary, {
            discovered: n, selected: n, executed: n,
            passed: n - Number(expectedFailed), failed: Number(expectedFailed),
            interrupted: 0, flaky: 0, skipped: 0
          })
          const timeChainOk = Date.parse(m.startedAt) <= Date.parse(nativeRun.startedAt) &&
            Date.parse(nativeRun.startedAt) <= Date.parse(nativeRun.finishedAt) &&
            Date.parse(nativeRun.finishedAt) <= Date.parse(m.endedAt) &&
            Date.parse(life.finishedAt) >= Date.parse(m.endedAt)
          if (!summaryMatches || !timeChainOk || nativeRun.exitCode !== m.exitCode) {
            webChainOk = false
            nativeErrorReason = '原生 summary、时间戳或退出码不一致'
          } else if (expectedFailed) {
            const failedAttempts = attempts.filter(a => a.status === 'failed')
            nativePersistenceFailed = failedAttempts.length === 1 &&
              failedAttempts[0].error?.code === 'ASSERTION_FAILED' &&
              typeof failedAttempts[0].error?.message === 'string' &&
              failedAttempts[0].error.message.includes(loadedConfig.checkpoints.persistenceId)
            nativeErrorReason = nativePersistenceFailed ? failedAttempts[0].error.message : '原生失败并非持久化断言'
          } else {
            nativeAllPassed = nativeRun.status === 'passed' && attempts.every(a => a.status === 'passed' && !a.error)
          }
        }
      }

      // Priority 6: BUSINESS_PERSISTENCE_DEFECT (strict positive proof!)
      if ((phase === 'A' || phase === 'single') && m.exitCode === 1 && life.exitCode === 1 && life.verifier === 'ready' &&
          webChainOk && allNonCriticalPass && allCriticalDeviated && (!hasWebTarget || nativePersistenceFailed)) {
        const detail = hasWebTarget
          ? `ASSERTION_FAILED: ${loadedConfig.checkpoints.persistenceId}`
          : `${loadedConfig.checkpoints.persistenceId} (${verify.mode})`
        const deviatedSummary = critical.map(c => `${c.id}: ${String(c.observed)} ≠ ${String(c.expected)}`).join(', ')
        return build('BUSINESS_PERSISTENCE_DEFECT', `${detail} (${deviatedSummary})`)
      }

      // Priority 7: PASSED
      if ((phase === 'B' || phase === 'single') && m.exitCode === 0 && life.exitCode === 0 && life.verifier === 'ready' &&
          webChainOk && allNonCriticalPass && allCriticalPass && (!hasWebTarget || nativeAllPassed)) {
        if (phase === 'B' || phase === 'single') {
          const v = validateExternalRun(round, loadedConfig, phase)
          if (v.ok) {
            return build('PASSED', `证据链完整，全部检查点及 ${verify.mode} 独立核验均通过`)
          }
        }
      }
      if (nativeErrorReason && m.exitCode === 1 && errors.length > 0 && !nativePersistenceFailed) {
        return build('SCRIPT_OR_LOCATOR_ERROR', messages || nativeErrorReason, locatorFailure)
      }
    }
  }

  // Priority 8: SCRIPT_OR_LOCATOR_ERROR
  if (exitCode === 1 && errors.length > 0) {
    return build('SCRIPT_OR_LOCATOR_ERROR', messages || '原生执行错误', locatorFailure)
  }

  // Priority 9: UNKNOWN
  return build('UNKNOWN', '未满足完整成功或业务持久化失败证据链')
}

export function formatExternalTriageText(r: ExternalTriageResult): string {
  return [
    `${r.deliveryId}/${r.runId} ${r.phase ?? '-'} ${r.category}`,
    r.reasons.join('; '),
    r.nextAction
  ].join('\n')
}
