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
import { generateExternalDefect } from '../scripts/ext-defect.ts'
import { generateExternalReport } from '../scripts/ext-report.ts'
import { formatExternalReviewMarkdown, runExternalReview } from '../scripts/ext-review.ts'
import { buildExternalHistoryIndex, writeExternalHistoryFiles } from '../scripts/ext-history.ts'
import { runExternalRegression } from '../scripts/ext-regress.ts'

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

function createProject(t: any, mutate?: (c: ExternalConfig) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-deliv-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initExternalProject(root)
  const { config } = loadExternalConfig(root)
  config.checkpoints.requiredScreenshots = ['saved']
  if (mutate) mutate(config)
  fs.writeFileSync(path.join(root, 'aiqa.config.json'), JSON.stringify(config, null, 2) + '\n')
  const frozen = freezeBaseline(root, config)
  assert.equal(frozen.ok, true)
  return { root, config, baselineHash: frozen.bundleHash }
}

function createRun(
  root: string,
  config: ExternalConfig,
  baselineHash: string,
  deliveryId: string,
  phase: 'A' | 'B' | 'single',
  opts: {
    parent?: { runId: string; manifest: string; lifecycle: string } | null
    startedAt?: string
    observed?: string
    exitCode?: number
    cleanup?: string
  } = {}
) {
  const runId = randomUUID()
  const runDir = path.join(root, '.aiqa', 'artifacts', deliveryId, runId)
  fs.mkdirSync(runDir, { recursive: true })
  const exitCode = opts.exitCode ?? (phase === 'A' ? 1 : 0)
  const status = exitCode === 0 ? 'passed' : 'failed'
  const observed = opts.observed ?? (phase === 'A' ? 'DISABLED' : 'ENABLED')
  const startedAt = opts.startedAt ?? new Date().toISOString()
  const shotRel = 'native/results/screenshots/001-saved.png'
  fs.mkdirSync(path.join(runDir, path.dirname(shotRel)), { recursive: true })
  fs.writeFileSync(path.join(runDir, shotRel), 'png')
  const shotHash = hash(path.join(runDir, shotRel))
  const attempt = {
    id: 'a0',
    index: 0,
    status,
    cleanup: 'complete',
    secondaryErrors: [],
    ...(exitCode === 1 ? { error: { code: 'ASSERTION_FAILED', message: `${config.checkpoints.persistenceId} failed` } } : {}),
    artifacts: [{ id: 's1', kind: 'screenshot', producer: { kind: 'step', stepId: 'a0:0' }, path: 'screenshots/001-saved.png', sha256: shotHash }],
    steps: [{ id: 'a0:0', index: 0, status: 'passed', durationMs: 1, api: 'app.screenshot', label: 'saved', artifacts: ['s1'] }]
  }
  const finishedAt = new Date(Date.parse(startedAt) + 5).toISOString()
  writeJson(path.join(runDir, 'native/report.json'), {
    run: {
      id: randomUUID(),
      status,
      exitCode,
      startedAt,
      finishedAt,
      errors: [],
      summary: { discovered: 1, selected: 1, executed: 1, passed: 1 - exitCode, failed: exitCode, interrupted: 0, flaky: 0, skipped: 0 },
      results: [{ repeat: 0, selected: true, status, attempts: [attempt] }]
    }
  })
  writeJson(path.join(runDir, 'page.json'), { elapsedMs: 3, reopened: { status: observed } })
  writeJson(path.join(runDir, 'api.json'), { write: { httpStatus: 200 } })
  writeJson(path.join(runDir, 'verify.json'), {
    schemaVersion: '1.0',
    mode: 'api-only',
    ok: true,
    observed,
    elapsedMs: 3,
    readOnlyVerified: true,
    meta: { method: 'GET', status: 200 }
  })
  const endedAt = new Date(Date.parse(startedAt) + 10).toISOString()
  archiveExternalRun({
    runDir,
    deliveryId,
    runId,
    phase,
    parent: opts.parent ?? null,
    baselineHash,
    config,
    startedAt,
    endedAt,
    exitCode
  })
  const manifestHash = hash(path.join(runDir, 'manifest.json'))
  const lifeFinished = new Date(Date.parse(startedAt) + 15).toISOString()
  writeJson(path.join(runDir, 'lifecycle.json'), {
    runId,
    environment: 'ready',
    server: 'not-managed',
    browser: 'stopped',
    verifier: 'ready',
    cleanup: opts.cleanup ?? 'complete',
    errors: [],
    injected: false,
    manifest: manifestHash,
    exitCode,
    finishedAt: lifeFinished
  })
  const lifecycleHash = hash(path.join(runDir, 'lifecycle.json'))
  return { runId, runDir, manifestHash, lifecycleHash, finishedAt: lifeFinished }
}

test('defect rejects non-business-defect, prevents overwrite, computes relative links, blocks runId dir', t => {
  const { root, config, baselineHash } = createProject(t)
  const a = createRun(root, config, baselineHash, 'd-defect', 'A')
  const b = createRun(root, config, baselineHash, 'd-defect', 'B', {
    parent: { runId: a.runId, manifest: a.manifestHash, lifecycle: a.lifecycleHash },
    startedAt: new Date(Date.parse(a.finishedAt) + 100).toISOString()
  })

  // Reject PASSED run B
  const refuseB = generateExternalDefect(root, b.runDir, { config })
  assert.equal(refuseB.ok, false)
  assert.equal(refuseB.created, false)

  // Block writing inside <runId>/**
  assert.throws(() => generateExternalDefect(root, a.runDir, { config, outPath: path.join(a.runDir, 'defect.md') }))

  // Custom --out outside delivery dir produces valid relative links
  const customOut = path.join(root, 'custom-out', 'nested', 'defect-custom.md')
  const okRes = generateExternalDefect(root, a.runDir, { config, outPath: customOut })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.created, true)
  const md = fs.readFileSync(customOut, 'utf8')
  assert.ok(md.includes('../../.aiqa/artifacts/d-defect/' + a.runId + '/manifest.json'))

  // Prevent overwrite
  const dupRes = generateExternalDefect(root, a.runDir, { config, outPath: customOut })
  assert.equal(dupRes.ok, false)
  assert.equal(dupRes.created, false)
})

test('report enforces CSP, escapes dynamic HTML, supports single and AB modes without db.json', t => {
  const { root, config, baselineHash } = createProject(t, c => {
    c.checkpoints.assertions[1].label = '<script>alert("xss")</script>'
  })
  const single = createRun(root, config, baselineHash, 'd-single', 'single')
  const sRep = generateExternalReport(root, 'd-single', { config })
  assert.equal(sRep.ok, true)
  assert.equal(sRep.mode, 'single')
  assert.ok(path.basename(sRep.outputPath).startsWith('report-'))
  const sHtml = fs.readFileSync(sRep.outputPath, 'utf8')
  assert.ok(sHtml.includes("default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:"))
  assert.ok(!sHtml.includes('<script>alert('))
  assert.ok(sHtml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'))
  assert.ok(!sHtml.includes('db.json'))

  const a = createRun(root, config, baselineHash, 'd-pair', 'A')
  createRun(root, config, baselineHash, 'd-pair', 'B', {
    parent: { runId: a.runId, manifest: a.manifestHash, lifecycle: a.lifecycleHash },
    startedAt: new Date(Date.parse(a.finishedAt) + 100).toISOString()
  })
  const pRep = generateExternalReport(root, 'd-pair', { config })
  assert.equal(pRep.ok, true)
  assert.equal(pRep.mode, 'pair')
  assert.ok(path.basename(pRep.outputPath).startsWith('compare-'))
  const pHtml = fs.readFileSync(pRep.outputPath, 'utf8')
  assert.ok(pHtml.includes('screenshots/001-saved.png'))
})

test('review enforces skip-negative block, missing candidate block, blank sign-off, and redaction', t => {
  const { root, config, baselineHash } = createProject(t)
  const a = createRun(root, config, baselineHash, 'd-review', 'A')
  createRun(root, config, baselineHash, 'd-review', 'B', {
    parent: { runId: a.runId, manifest: a.manifestHash, lifecycle: a.lifecycleHash },
    startedAt: new Date(Date.parse(a.finishedAt) + 100).toISOString()
  })

  // Happy path READY
  const ready = runExternalReview(root, 'd-review', { config })
  assert.equal(ready.verdict, 'READY_FOR_INDEPENDENT_REVIEW', JSON.stringify(ready.blockingIssues))
  assert.equal(ready.formalAcceptanceConfirmed, false)
  assert.deepEqual(ready.humanSignOff, { reviewer: null, decision: null, formalExpectedConfirmer: null, signedAt: null })
  const md = formatExternalReviewMarkdown(ready)
  assert.equal((md.match(/________/g) ?? []).length, 5)
  assert.ok(md.includes('独立会话 / 审核员：________'))
  assert.ok(md.includes('意见与阻塞项：________'))
  assert.ok(md.includes('人类正式预期确认：________'))
  assert.ok(md.includes('仅人填写：签收/退回 ________ 姓名及日期 ________'))

  // --skip-negative forces BLOCKED
  const skipped = runExternalReview(root, 'd-review', { config, skipNegative: true })
  assert.equal(skipped.verdict, 'BLOCKED')

  // Missing candidate returns BLOCKED without throwing
  const missingCand = runExternalReview(root, 'd-review', { config, candidate: '.aiqa/cases/does-not-exist.e2e.ts' })
  assert.equal(missingCand.verdict, 'BLOCKED')
  assert.ok(missingCand.blockingIssues.some(i => i.includes('候选脚本缺失')))

  // Raw diff never leaked into review report
  const badCand = path.join(root, '.aiqa/cases/bad-cand.e2e.ts')
  const fakePass = 'sup' + 'er_secret_' + 'value'
  const uri = 'post' + 'gres://u' + ':' + fakePass + '@127.0.0.1:5432/db'
  fs.writeFileSync(badCand, `// ${uri}\nexport const x = 1\n`)
  const guarded = runExternalReview(root, 'd-review', { config, candidate: '.aiqa/cases/bad-cand.e2e.ts' })
  assert.equal(guarded.verdict, 'BLOCKED')
  assert.ok(!JSON.stringify(guarded).includes(fakePass))
  assert.ok(!('diff' in (guarded.healGuard ?? {})))

  // Outside-project candidate path is rejected safely without throwing
  const outsideRes = runExternalReview(root, 'd-review', { config, candidate: '../outside.e2e.ts' })
  assert.equal(outsideRes.verdict, 'BLOCKED')
  assert.equal(outsideRes.healGuard, null)
})

test('review supports nested baseline case discovery and explicit --baseline-case', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-nested-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initExternalProject(root)
  const { config } = loadExternalConfig(root)
  config.checkpoints.requiredScreenshots = ['saved']
  fs.writeFileSync(path.join(root, 'aiqa.config.json'), JSON.stringify(config, null, 2) + '\n')
  const origSample = path.join(root, '.aiqa/cases/sample.e2e.ts')
  const nestedDir = path.join(root, '.aiqa/cases/nested')
  fs.mkdirSync(nestedDir, { recursive: true })
  const nestedCase = path.join(nestedDir, 'api.e2e.ts')
  const sampleText = fs.readFileSync(origSample, 'utf8').replace(
    "  const status = await screen.getByTestId('status').textContent()",
    "  await app.screenshot('saved')\n  const status = await screen.getByTestId('status').textContent()"
  )
  fs.writeFileSync(nestedCase, sampleText)
  fs.unlinkSync(origSample)
  const frozen = freezeBaseline(root, config)
  assert.equal(frozen.ok, true)

  const a = createRun(root, config, frozen.bundleHash, 'd-nested', 'A')
  createRun(root, config, frozen.bundleHash, 'd-nested', 'B', {
    parent: { runId: a.runId, manifest: a.manifestHash, lifecycle: a.lifecycleHash },
    startedAt: new Date(Date.parse(a.finishedAt) + 100).toISOString()
  })

  const autoRes = runExternalReview(root, 'd-nested', { config, candidate: '.aiqa/cases/nested/api.e2e.ts' })
  assert.equal(autoRes.verdict, 'READY_FOR_INDEPENDENT_REVIEW', JSON.stringify(autoRes.blockingIssues))
  assert.equal(autoRes.healGuard?.allowed, true)
  assert.equal(autoRes.healGuard?.unchanged, true)

  const explicitRes = runExternalReview(root, 'd-nested', {
    config,
    baselineCase: '.aiqa/cases/nested/api.e2e.ts',
    candidate: '.aiqa/cases/nested/api.e2e.ts'
  })
  assert.equal(explicitRes.verdict, 'READY_FOR_INDEPENDENT_REVIEW', JSON.stringify(explicitRes.blockingIssues))
  assert.equal(explicitRes.healGuard?.allowed, true)
})

test('history tolerates corrupted manifests and writes atomically', t => {
  const { root, config, baselineHash } = createProject(t)
  createRun(root, config, baselineHash, 'd-hist', 'single')
  const brokenDir = path.join(root, '.aiqa', 'artifacts', 'd-hist', randomUUID())
  fs.mkdirSync(brokenDir, { recursive: true })
  fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{bad json')

  const idx = buildExternalHistoryIndex(root, { config })
  assert.equal(idx.summary.deliveries, 1)
  assert.equal(idx.summary.totalRuns, 2)
  const written = writeExternalHistoryFiles(root, { config })
  assert.equal(fs.existsSync(written.jsonPath), true)
  assert.equal(fs.existsSync(written.mdPath), true)
})

test('regress runs negative suite once, propagates exit 3, and forces BLOCKED when earlier step fails', async t => {
  const { root, config, baselineHash } = createProject(t)
  const a = createRun(root, config, baselineHash, 'd-reg-ok', 'A')

  let negCalls = 0
  const okRes = await runExternalRegression(root, 'd-reg-ok', {
    config,
    deps: {
      runDelivery: async () => {
        const b = createRun(root, config, baselineHash, 'd-reg-ok', 'B', {
          parent: { runId: a.runId, manifest: a.manifestHash, lifecycle: a.lifecycleHash },
          startedAt: new Date(Date.parse(a.finishedAt) + 100).toISOString()
        })
        return { schemaVersion: '1.0', ok: true, deliveryId: 'd-reg-ok', phase: 'B', runId: b.runId, runDir: b.runDir, exitCode: 0 }
      },
      runNegativeSuite: (rounds, cfg) => {
        negCalls++
        return { ok: true, total: 16, blockedCount: 16, cases: [] }
      }
    }
  })
  assert.equal(okRes.exitCode, 0, JSON.stringify(okRes))
  assert.equal(okRes.ok, true)
  assert.equal(negCalls, 1)

  // Propagate exitCode 3 immediately
  const a3 = createRun(root, config, baselineHash, 'd-reg-3', 'A')
  let negCalls3 = 0
  const res3 = await runExternalRegression(root, 'd-reg-3', {
    config,
    deps: {
      runDelivery: async () => ({
        schemaVersion: '1.0', ok: false, deliveryId: 'd-reg-3', phase: 'B', runId: randomUUID(), runDir: '', exitCode: 3, error: 'browser crash'
      }),
      runNegativeSuite: () => { negCalls3++; return { ok: true, total: 16, blockedCount: 16, cases: [] } }
    }
  })
  assert.equal(res3.exitCode, 3)
  assert.equal(negCalls3, 0)
  assert.ok(fs.existsSync(path.join(a3.runDir, 'manifest.json')))

  // Earlier step failure forces review BLOCKED
  const aFail = createRun(root, config, baselineHash, 'd-reg-blk', 'A')
  const resBlk = await runExternalRegression(root, 'd-reg-blk', {
    config,
    noHistory: true,
    deps: {
      runDelivery: async () => {
        const b = createRun(root, config, baselineHash, 'd-reg-blk', 'B', {
          parent: { runId: aFail.runId, manifest: aFail.manifestHash, lifecycle: aFail.lifecycleHash },
          startedAt: new Date(Date.parse(aFail.finishedAt) + 100).toISOString()
        })
        return { schemaVersion: '1.0', ok: true, deliveryId: 'd-reg-blk', phase: 'B', runId: b.runId, runDir: b.runDir, exitCode: 0 }
      },
      generateReport: () => ({
        schemaVersion: '1.0', ok: false, deliveryId: 'd-reg-blk', mode: 'pair', outputPath: path.join(root, 'rep.html'), issues: ['report fail'], checkpoints: []
      })
    }
  })
  assert.equal(resBlk.exitCode, 1)
  assert.equal(resBlk.steps.review.verdict, 'BLOCKED')

  // Precheck fails with exitCode 2 when A cleanup is incomplete
  createRun(root, config, baselineHash, 'd-reg-pre', 'A', { cleanup: 'failed' })
  const resPre = await runExternalRegression(root, 'd-reg-pre', { config })
  assert.equal(resPre.exitCode, 2)
})
