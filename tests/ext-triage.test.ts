import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { hash } from '../scripts/evidence.ts'
import { initExternalProject, loadExternalConfig, type ExternalConfig } from '../scripts/ext-config.ts'
import { freezeBaseline } from '../scripts/ext-baseline.ts'
import { archiveExternalRun } from '../scripts/ext-evidence.ts'
import { formatExternalTriageText, triageExternalRun } from '../scripts/ext-triage.ts'
import { TRIAGE_CATEGORIES } from '../scripts/triage.ts'

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

function createProject(t: any, mutateConfig?: (c: ExternalConfig) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-triage-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initExternalProject(root)
  const { config } = loadExternalConfig(root)
  config.checkpoints.requiredScreenshots = ['saved']
  if (mutateConfig) mutateConfig(config)
  fs.writeFileSync(path.join(root, 'aiqa.config.json'), JSON.stringify(config, null, 2) + '\n')
  const frozen = freezeBaseline(root, config)
  assert.equal(frozen.ok, true)
  return { root, config, baselineHash: frozen.bundleHash }
}

interface SealOptions {
  deliveryId?: string
  phase?: 'A' | 'B' | 'single'
  exitCode?: number
  status?: 'passed' | 'failed' | 'skipped' | 'interrupted'
  observedPage?: unknown
  observedVerify?: unknown
  writeHttp?: number
  elapsedMs?: number
  parent?: { runId: string; manifest: string; lifecycle: string } | null
  mutateNative?: (native: any) => void
  mutateLifecycle?: (life: any) => void
  mutateManifest?: (m: any) => void
  addTimeoutFile?: boolean
  error?: { code: string; message: string } | null
  stepStatus?: string
  withWeb?: boolean
  verifyOk?: boolean
  verifyMeta?: Record<string, unknown>
}

function createSealedRun(root: string, config: ExternalConfig, baselineHash: string, opts: SealOptions = {}) {
  const deliveryId = opts.deliveryId ?? 'deliv-1'
  const runId = randomUUID()
  const runDir = path.join(root, '.aiqa', 'artifacts', deliveryId, runId)
  fs.mkdirSync(runDir, { recursive: true })
  const phase = opts.phase ?? 'A'
  const exitCode = opts.exitCode ?? (phase === 'A' ? 1 : 0)
  const status = opts.status ?? (exitCode === 0 ? 'passed' : 'failed')
  const startedAt = new Date().toISOString()
  const withWeb = opts.withWeb ?? true
  const observedPage = opts.observedPage !== undefined ? opts.observedPage : (phase === 'A' ? 'DISABLED' : 'ENABLED')
  const observedVerify = opts.observedVerify !== undefined ? opts.observedVerify : (phase === 'A' ? 'DISABLED' : 'ENABLED')
  const elapsedMs = opts.elapsedMs ?? 5

  if (withWeb) {
    const shotRel = 'native/results/screenshots/001-saved.png'
    fs.mkdirSync(path.join(runDir, path.dirname(shotRel)), { recursive: true })
    fs.writeFileSync(path.join(runDir, shotRel), 'png-bytes')
    const shotHash = hash(path.join(runDir, shotRel))
    const attempt: Record<string, any> = {
      id: 'attempt-0',
      index: 0,
      status,
      cleanup: 'complete',
      secondaryErrors: [],
      ...(opts.error !== undefined
        ? (opts.error ? { error: opts.error } : {})
        : (exitCode === 1 ? { error: { code: 'ASSERTION_FAILED', message: `${config.checkpoints.persistenceId} failed` } } : {})),
      artifacts: [
        {
          id: 'shot-1',
          kind: 'screenshot',
          producer: { kind: 'step', stepId: 'attempt-0:0' },
          path: 'screenshots/001-saved.png',
          sha256: shotHash
        }
      ],
      steps: [
        {
          id: 'attempt-0:0',
          index: 0,
          status: opts.stepStatus ?? 'passed',
          durationMs: 2,
          api: 'app.screenshot',
          label: 'saved',
          artifacts: ['shot-1']
        }
      ]
    }
    const native: any = {
      run: {
        id: randomUUID(),
        status,
        exitCode,
        startedAt,
        finishedAt: new Date().toISOString(),
        errors: [],
        summary: {
          discovered: 1,
          selected: 1,
          executed: 1,
          passed: exitCode === 0 ? 1 : 0,
          failed: exitCode === 1 ? 1 : 0,
          interrupted: 0,
          flaky: 0,
          skipped: 0
        },
        results: [{ repeat: 0, selected: true, status, attempts: [attempt] }]
      }
    }
    if (opts.mutateNative) opts.mutateNative(native)
    writeJson(path.join(runDir, 'native/report.json'), native)
    writeJson(path.join(runDir, 'page.json'), { elapsedMs, reopened: { status: observedPage } })
    writeJson(path.join(runDir, 'screenshots/index.json'), {
      saved: { nativePath: shotRel, sha256: shotHash, stepId: 'attempt-0:0' }
    })
  }

  writeJson(path.join(runDir, 'api.json'), { write: { httpStatus: opts.writeHttp ?? 200 } })
  writeJson(path.join(runDir, 'verify.json'), {
    schemaVersion: '1.0',
    mode: config.verify.mode,
    ok: opts.verifyOk ?? true,
    observed: observedVerify,
    elapsedMs,
    readOnlyVerified: config.verify.mode === 'api-only' || config.verify.mode === 'postgres',
    meta: opts.verifyMeta ?? (config.verify.mode === 'api-only' ? { method: 'GET', status: 200 } : { strategy: 'reopen' })
  })
  if (opts.addTimeoutFile) {
    writeJson(path.join(runDir, 'timeout.json'), { stage: 'reopen', limitMs: 5000 })
  }

  // Archive directly so mutated invalid native fixtures can still be sealed for triage testing.
  const files: Record<string, string> = {}
  for (const rel of fs.readdirSync(runDir, { recursive: true })) {
    const relStr = String(rel).replaceAll('\\', '/')
    const full = path.join(runDir, relStr)
    if (fs.statSync(full).isFile()) files[relStr] = hash(full)
  }
  const manifest: Record<string, any> = {
    schemaVersion: '1.0',
    deliveryId,
    runId,
    phase,
    parent: opts.parent ?? null,
    origin: 'live',
    baselineHash,
    verifyMode: config.verify.mode,
    startedAt,
    endedAt: new Date().toISOString(),
    exitCode,
    native: withWeb ? 'native/report.json' : null,
    files
  }
  if (opts.mutateManifest) opts.mutateManifest(manifest)
  writeJson(path.join(runDir, 'manifest.json'), manifest)
  const manifestHash = hash(path.join(runDir, 'manifest.json'))
  const lifecycle: Record<string, any> = {
    runId,
    environment: 'ready',
    server: 'not-managed',
    browser: withWeb ? 'stopped' : 'not-started',
    verifier: 'ready',
    cleanup: 'complete',
    errors: [],
    injected: false,
    manifest: manifestHash,
    exitCode,
    finishedAt: new Date().toISOString()
  }
  if (opts.mutateLifecycle) opts.mutateLifecycle(lifecycle)
  writeJson(path.join(runDir, 'lifecycle.json'), lifecycle)
  return { runDir, runId, deliveryId, manifest, lifecycle, manifestHash, lifecycleHash: hash(path.join(runDir, 'lifecycle.json')) }
}

test('covers all 9 deterministic triage categories and priority order', t => {
  assert.equal(TRIAGE_CATEGORIES.length, 9)
  const { root, config, baselineHash } = createProject(t, c => {
    c.checkpoints.assertions = [
      { id: 'write_http', label: 'Save HTTP', source: 'api', jsonPath: 'write.httpStatus', expected: 200, persistenceCritical: false },
      { id: 'reopened', label: 'Reopened', source: 'page', jsonPath: 'reopened.status', expected: 'ENABLED', phaseAExpected: 'DISABLED', persistenceCritical: true },
      { id: 'readback', label: 'Readback', source: 'verify', jsonPath: 'observed', expected: 'ENABLED', phaseAExpected: 'DISABLED', persistenceCritical: true }
    ]
  })

  // 1. EVIDENCE_MISSING_OR_TAMPERED
  const tampered = createSealedRun(root, config, baselineHash, { deliveryId: 't-tampered' })
  fs.writeFileSync(path.join(tampered.runDir, 'api.json'), '{"write":{"httpStatus":500}}')
  assert.equal(triageExternalRun(root, tampered.runDir, config).category, 'EVIDENCE_MISSING_OR_TAMPERED')

  // 2. ENV_FAILURE
  const envFail = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-env',
    exitCode: 3,
    mutateLifecycle: l => { l.environment = 'failed'; l.errors = ['browser launch failed'] }
  })
  assert.equal(triageExternalRun(root, envFail.runDir, config).category, 'ENV_FAILURE')

  // 3. CLEANUP_FAILURE
  const cleanupFail = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-cleanup',
    mutateLifecycle: l => { l.cleanup = 'failed' }
  })
  assert.equal(triageExternalRun(root, cleanupFail.runDir, config).category, 'CLEANUP_FAILURE')

  // 4. TIMEOUT
  const timedOut = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-timeout',
    addTimeoutFile: true
  })
  assert.equal(triageExternalRun(root, timedOut.runDir, config).category, 'TIMEOUT')

  // 5. NO_TESTS_OR_SKIPPED
  const skipped = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-skip',
    exitCode: 0,
    mutateNative: n => { n.run.summary.skipped = 1 }
  })
  assert.equal(triageExternalRun(root, skipped.runDir, config).category, 'NO_TESTS_OR_SKIPPED')

  // 6. BUSINESS_PERSISTENCE_DEFECT (strict positive proof)
  const defectA = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-defect',
    phase: 'A',
    exitCode: 1,
    observedPage: 'DISABLED',
    observedVerify: 'DISABLED',
    writeHttp: 200
  })
  const defectRes = triageExternalRun(root, defectA.runDir, config)
  assert.equal(defectRes.category, 'BUSINESS_PERSISTENCE_DEFECT')
  assert.equal(defectRes.handoffEligible, true)
  assert.match(formatExternalTriageText(defectRes), /BUSINESS_PERSISTENCE_DEFECT/)

  // 7. PASSED (single)
  const passed = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-pass',
    phase: 'single',
    exitCode: 0,
    observedPage: 'ENABLED',
    observedVerify: 'ENABLED',
    writeHttp: 200
  })
  assert.equal(triageExternalRun(root, passed.runDir, config).category, 'PASSED')

  // 8. SCRIPT_OR_LOCATOR_ERROR (locator error, selfHealable)
  const locator = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-locator',
    phase: 'A',
    exitCode: 1,
    stepStatus: 'failed',
    error: { code: 'LOCATOR_ERROR', message: 'locator getByTestId("save-btn") element not found' }
  })
  const locRes = triageExternalRun(root, locator.runDir, config)
  assert.equal(locRes.category, 'SCRIPT_OR_LOCATOR_ERROR')
  assert.equal(locRes.selfHealable, true)

  // 9. UNKNOWN (exitCode 0 but critical checkpoint did not match and no native error)
  const unknown = createSealedRun(root, config, baselineHash, {
    deliveryId: 't-unknown',
    phase: 'single',
    exitCode: 0,
    observedPage: 'MAYBE',
    observedVerify: 'MAYBE'
  })
  assert.equal(triageExternalRun(root, unknown.runDir, config).category, 'UNKNOWN')
})

test('blocks false-green native metadata mutations', t => {
  const { root, config, baselineHash } = createProject(t)

  const nonArrayResults = createSealedRun(root, config, baselineHash, {
    deliveryId: 'fg-results',
    phase: 'single',
    exitCode: 0,
    mutateNative: n => { n.run.results = 'not-an-array' }
  })
  assert.equal(triageExternalRun(root, nonArrayResults.runDir, config).category, 'EVIDENCE_MISSING_OR_TAMPERED')

  const repeatOne = createSealedRun(root, config, baselineHash, {
    deliveryId: 'fg-repeat',
    phase: 'single',
    exitCode: 0,
    mutateNative: n => { n.run.results[0].repeat = 1 }
  })
  assert.equal(triageExternalRun(root, repeatOne.runDir, config).category, 'EVIDENCE_MISSING_OR_TAMPERED')

  const selectedStringFalse = createSealedRun(root, config, baselineHash, {
    deliveryId: 'fg-selected',
    phase: 'single',
    exitCode: 0,
    mutateNative: n => { n.run.results[0].selected = 'false' }
  })
  assert.equal(triageExternalRun(root, selectedStringFalse.runDir, config).category, 'EVIDENCE_MISSING_OR_TAMPERED')

  const attemptIndexOne = createSealedRun(root, config, baselineHash, {
    deliveryId: 'fg-attempt',
    phase: 'single',
    exitCode: 0,
    mutateNative: n => { n.run.results[0].attempts[0].index = 1 }
  })
  assert.equal(triageExternalRun(root, attemptIndexOne.runDir, config).category, 'EVIDENCE_MISSING_OR_TAMPERED')

  const nonArraySteps = createSealedRun(root, config, baselineHash, {
    deliveryId: 'fg-steps',
    phase: 'single',
    exitCode: 0,
    mutateNative: n => { n.run.results[0].attempts[0].steps = {} }
  })
  assert.equal(triageExternalRun(root, nonArraySteps.runDir, config).category, 'EVIDENCE_MISSING_OR_TAMPERED')

  const testErrorPresent = createSealedRun(root, config, baselineHash, {
    deliveryId: 'fg-testerr',
    phase: 'single',
    exitCode: 0,
    mutateNative: n => { n.run.results[0].error = { message: 'boom' } }
  })
  assert.equal(triageExternalRun(root, testErrorPresent.runDir, config).category, 'SCRIPT_OR_LOCATOR_ERROR')
})

test('strict api-only business persistence defect proof rejects partial deviation', t => {
  const { root, config, baselineHash } = createProject(t, c => {
    c.targets = [{ id: 'api', type: 'api', enabled: true, baseUrl: 'http://127.0.0.1:4173' }]
    c.checkpoints.requiredScreenshots = []
    c.checkpoints.assertions = [
      { id: 'write_http', label: 'Save HTTP', source: 'api', jsonPath: 'write.httpStatus', expected: 200, persistenceCritical: false },
      { id: 'readback', label: 'API Readback', source: 'verify', jsonPath: 'observed', expected: 'ENABLED', phaseAExpected: 'DISABLED', persistenceCritical: true }
    ]
  })

  // Valid api-only defect (non-critical passed, critical deviated matching phaseAExpected)
  const validDefect = createSealedRun(root, config, baselineHash, {
    deliveryId: 'api-def',
    phase: 'A',
    exitCode: 1,
    withWeb: false,
    writeHttp: 200,
    observedVerify: 'DISABLED'
  })
  const res = triageExternalRun(root, validDefect.runDir, config)
  assert.equal(res.category, 'BUSINESS_PERSISTENCE_DEFECT')
  assert.equal(res.handoffEligible, true)
  assert.equal(res.verifyMode, 'api-only')

  // Reject when non-critical checkpoint failed (writeHttp 500 instead of 200)
  const badPrecondition = createSealedRun(root, config, baselineHash, {
    deliveryId: 'api-pre',
    phase: 'A',
    exitCode: 1,
    withWeb: false,
    writeHttp: 500,
    observedVerify: 'DISABLED'
  })
  assert.notEqual(triageExternalRun(root, badPrecondition.runDir, config).category, 'BUSINESS_PERSISTENCE_DEFECT')

  // Reject when critical deviation doesn't match configured phaseAExpected
  const wrongDeviation = createSealedRun(root, config, baselineHash, {
    deliveryId: 'api-wrong',
    phase: 'A',
    exitCode: 1,
    withWeb: false,
    writeHttp: 200,
    observedVerify: 'OTHER'
  })
  assert.notEqual(triageExternalRun(root, wrongDeviation.runDir, config).category, 'BUSINESS_PERSISTENCE_DEFECT')

  // Valid api-only PASSED
  const validPass = createSealedRun(root, config, baselineHash, {
    deliveryId: 'api-pass',
    phase: 'single',
    exitCode: 0,
    withWeb: false,
    writeHttp: 200,
    observedVerify: 'ENABLED'
  })
  assert.equal(triageExternalRun(root, validPass.runDir, config).category, 'PASSED')
})
