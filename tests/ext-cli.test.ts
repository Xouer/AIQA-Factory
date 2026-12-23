import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { hash } from '../scripts/evidence.ts'
import { loadExternalConfig } from '../scripts/ext-config.ts'
import { archiveExternalRun } from '../scripts/ext-evidence.ts'
import { runCli } from '../bin/aiqa.ts'

function invokeCli(argv: string[], cwd: string, nodeVersion?: string) {
  const out: string[] = []
  const err: string[] = []
  return runCli(argv, {
    cwd,
    nodeVersion,
    stdout: s => out.push(s),
    stderr: s => err.push(s)
  }).then(code => ({ code, stdout: out.join('\n'), stderr: err.join('\n') }))
}

function parseJson(raw: string) {
  const parsed = JSON.parse(raw)
  assert.equal(parsed.schemaVersion, '1.0')
  return parsed
}

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

function makeProject(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-cli-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function createMinimalRun(root: string, deliveryId: string, phase: 'A' | 'B' | 'single', baselineHash: string, parent: any = null, startedAt?: string) {
  const { config } = loadExternalConfig(root)
  const runId = randomUUID()
  const runDir = path.join(root, '.aiqa', 'artifacts', deliveryId, runId)
  fs.mkdirSync(runDir, { recursive: true })
  const exitCode = phase === 'A' ? 1 : 0
  const status = exitCode === 0 ? 'passed' : 'failed'
  const observed = phase === 'A' ? 'DISABLED' : 'ENABLED'
  const start = startedAt ?? new Date().toISOString()
  const finishedAt = new Date(Date.parse(start) + 5).toISOString()
  const attempt = {
    id: 'a0',
    index: 0,
    status,
    cleanup: 'complete',
    secondaryErrors: [],
    ...(exitCode === 1 ? { error: { code: 'ASSERTION_FAILED', message: `${config.checkpoints.persistenceId} failed` } } : {}),
    artifacts: [],
    steps: []
  }
  writeJson(path.join(runDir, 'native/report.json'), {
    run: {
      id: randomUUID(),
      status,
      exitCode,
      startedAt: start,
      finishedAt,
      errors: [],
      summary: { discovered: 1, selected: 1, executed: 1, passed: 1 - exitCode, failed: exitCode, interrupted: 0, flaky: 0, skipped: 0 },
      results: [{ repeat: 0, selected: true, status, attempts: [attempt] }]
    }
  })
  writeJson(path.join(runDir, 'page.json'), { elapsedMs: 2, reopened: { status: observed } })
  writeJson(path.join(runDir, 'api.json'), { write: { httpStatus: 200 } })
  writeJson(path.join(runDir, 'verify.json'), {
    schemaVersion: '1.0', mode: 'api-only', ok: true, observed, elapsedMs: 2, readOnlyVerified: true, meta: { method: 'GET', status: 200 }
  })
  archiveExternalRun({
    runDir, deliveryId, runId, phase, parent, baselineHash, config, startedAt: start,
    endedAt: new Date(Date.parse(start) + 10).toISOString(), exitCode
  })
  const mHash = hash(path.join(runDir, 'manifest.json'))
  const lifeFinished = new Date(Date.parse(start) + 15).toISOString()
  writeJson(path.join(runDir, 'lifecycle.json'), {
    runId, environment: 'ready', server: 'not-managed', browser: 'stopped', verifier: 'ready',
    cleanup: 'complete', errors: [], injected: false, manifest: mHash, exitCode, finishedAt: lifeFinished
  })
  return { runId, runDir, manifestHash: mHash, lifecycleHash: hash(path.join(runDir, 'lifecycle.json')), finishedAt: lifeFinished }
}

test('supports --help, --version, node version gate, and unknown command exit 2', async t => {
  const root = makeProject(t)

  const help = await invokeCli(['--help'], root)
  assert.equal(help.code, 0)
  assert.ok(help.stdout.includes('baseline freeze'))

  const ver = await invokeCli(['--version', '--json'], root)
  assert.equal(ver.code, 0)
  assert.equal(parseJson(ver.stdout).version, '0.2.0')

  const oldNode = await invokeCli(['--version', '--json'], root, '22.10.0')
  assert.equal(oldNode.code, 2)
  assert.equal(parseJson(oldNode.stdout).ok, false)

  const unknown = await invokeCli(['bogus-cmd', '--json'], root)
  assert.equal(unknown.code, 2)
  assert.equal(parseJson(unknown.stdout).ok, false)

  const empty = await invokeCli(['--json'], root)
  assert.equal(empty.code, 2)
  assert.equal(parseJson(empty.stdout).ok, false)
})

test('dispatches all 14 subcommands with schemaVersion 1.0 JSON and accurate exit codes', async t => {
  const root = makeProject(t)

  // 1. init
  const initRes = await invokeCli(['init', '--project', root, '--name', 'demo-app', '--json'], root)
  assert.equal(initRes.code, 0)
  assert.equal(parseJson(initRes.stdout).ok, true)
  const initDup = await invokeCli(['init', '--project', root, '--json'], root)
  assert.equal(initDup.code, 1)

  // 2. doctor
  const docRes = await invokeCli(['doctor', '--project', root, '--json'], root)
  assert.ok([0, 1].includes(docRes.code))
  assert.equal(parseJson(docRes.stdout).verifyMode, 'api-only')

  // 3. baseline freeze
  const freezeRes = await invokeCli(['baseline', 'freeze', '--project', root, '--json'], root)
  assert.equal(freezeRes.code, 0)
  const baselineHash = parseJson(freezeRes.stdout).bundleHash as string

  // 4. baseline verify
  const verifyRes = await invokeCli(['baseline', 'verify', '--project', root, '--json'], root)
  assert.equal(verifyRes.code, 0)
  assert.equal(parseJson(verifyRes.stdout).ok, true)

  // 5. run (validation path exit 2 with invalid phase)
  const runBad = await invokeCli(['run', '--project', root, '--delivery', 'd1', '--phase', 'Z', '--json'], root)
  assert.equal(runBad.code, 2)
  assert.equal(parseJson(runBad.stdout).ok, false)

  // Prepare A/B fixtures for triage, defect, report, review, regress, history
  const a = createMinimalRun(root, 'd1', 'A', baselineHash)
  const b = createMinimalRun(root, 'd1', 'B', baselineHash, { runId: a.runId, manifest: a.manifestHash, lifecycle: a.lifecycleHash }, new Date(Date.parse(a.finishedAt) + 50).toISOString())

  // 6. triage
  const triA = await invokeCli(['triage', a.runDir, '--project', root, '--expect', 'BUSINESS_PERSISTENCE_DEFECT', '--json'], root)
  assert.equal(triA.code, 0)
  assert.equal(parseJson(triA.stdout).category, 'BUSINESS_PERSISTENCE_DEFECT')
  const triMismatch = await invokeCli(['triage', a.runDir, '--project', root, '--expect', 'PASSED', '--json'], root)
  assert.equal(triMismatch.code, 1)

  // 7. heal-check
  const baseCase = path.join(root, '.aiqa/cases/sample.e2e.ts')
  const healOk = await invokeCli(['heal-check', baseCase, baseCase, '--project', root, '--json'], root)
  assert.equal(healOk.code, 0)
  assert.equal(parseJson(healOk.stdout).allowed, true)
  const badCase = path.join(root, '.aiqa/cases/bad.e2e.ts')
  fs.writeFileSync(badCase, 'test.skip("x", () => {})')
  const healBlk = await invokeCli(['heal-check', baseCase, badCase, '--project', root, '--json'], root)
  assert.equal(healBlk.code, 1)
  assert.equal(parseJson(healBlk.stdout).allowed, false)
  fs.unlinkSync(badCase)

  // Reject outside-project path in heal-check
  const outsideFile = path.join(os.tmpdir(), `aiqa-outside-${randomUUID()}.e2e.ts`)
  fs.writeFileSync(outsideFile, 'export const x = 1\n')
  try {
    const healOutside = await invokeCli(['heal-check', baseCase, outsideFile, '--project', root, '--json'], root)
    assert.equal(healOutside.code, 2)
    assert.equal(parseJson(healOutside.stdout).ok, false)
  } finally {
    fs.rmSync(outsideFile, { force: true })
  }

  // 8. defect
  const defOk = await invokeCli(['defect', a.runDir, '--project', root, '--json'], root)
  assert.equal(defOk.code, 0)
  assert.equal(parseJson(defOk.stdout).created, true)
  const defRefuse = await invokeCli(['defect', b.runDir, '--project', root, '--json'], root)
  assert.equal(defRefuse.code, 1)
  assert.equal(parseJson(defRefuse.stdout).created, false)

  // 9. regress (precondition fails exit 2 because d1 already has 2 runs)
  const regPre = await invokeCli(['regress', '--project', root, '--delivery', 'd1', '--json'], root)
  assert.equal(regPre.code, 2)
  assert.equal(parseJson(regPre.stdout).exitCode, 2)

  // 10. review
  const revSkip = await invokeCli(['review', '--project', root, '--delivery', 'd1', '--skip-negative', '--json'], root)
  assert.equal(revSkip.code, 1)
  assert.equal(parseJson(revSkip.stdout).verdict, 'BLOCKED')
  const revOk = await invokeCli(['review', '--project', root, '--delivery', 'd1', '--json'], root)
  assert.equal(revOk.code, 0)
  assert.equal(parseJson(revOk.stdout).verdict, 'READY_FOR_INDEPENDENT_REVIEW')
  const revExplicit = await invokeCli(['review', '--project', root, '--delivery', 'd1', '--baseline-case', '.aiqa/cases/sample.e2e.ts', '--candidate', '.aiqa/cases/sample.e2e.ts', '--json'], root)
  assert.equal(revExplicit.code, 0)
  assert.equal(parseJson(revExplicit.stdout).healGuard.allowed, true)
  const revOutsideBase = await invokeCli(['review', '--project', root, '--delivery', 'd1', '--baseline-case', '../escape.e2e.ts', '--json'], root)
  assert.equal(revOutsideBase.code, 2)
  assert.equal(parseJson(revOutsideBase.stdout).ok, false)

  // 11. report
  const repOk = await invokeCli(['report', '--project', root, '--delivery', 'd1', '--json'], root)
  assert.equal(repOk.code, 0)
  assert.equal(parseJson(repOk.stdout).mode, 'pair')

  // 12. history
  const histStd = await invokeCli(['history', '--project', root, '--stdout-only', '--json'], root)
  assert.equal(histStd.code, 0)
  assert.equal(parseJson(histStd.stdout).summary.deliveries, 1)

  // 13. skills list
  const skillsList = await invokeCli(['skills', 'list', '--json'], root)
  assert.equal(skillsList.code, 0)
  assert.ok(parseJson(skillsList.stdout).items.length > 0)

  // 14. skills install
  const skillsInst = await invokeCli(['skills', 'install', '--project', root, '--agent', 'generic', '--json'], root)
  assert.equal(skillsInst.code, 0)
  assert.equal(parseJson(skillsInst.stdout).ok, true)
})

test('setup runs init, skills install, and doctor in sequence (text and --json)', async t => {
  const jsonRoot = makeProject(t)
  const jsonRes = await invokeCli(['setup', '--project', jsonRoot, '--json'], jsonRoot)
  assert.equal(jsonRes.code, 0)
  const payload = parseJson(jsonRes.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.failedStep, null)
  assert.equal(payload.steps.init.ok, true)
  assert.equal(payload.steps.skills.ok, true)
  assert.equal(payload.steps.doctor.ok, true)
  assert.equal(payload.steps.doctor.verifyMode, 'api-only')
  for (const rel of [
    'aiqa.config.json',
    '.aiqa/spec/acceptance.md',
    '.aiqa/cases/sample.e2e.ts',
    '.aiqa/skills/install-manifest.json'
  ]) {
    assert.ok(fs.existsSync(path.join(jsonRoot, rel)), `Expected ${rel} to exist`)
  }

  const textRoot = makeProject(t)
  const textRes = await invokeCli(['setup', '--project', textRoot], textRoot)
  assert.equal(textRes.code, 0)
  assert.ok(textRes.stdout.includes('[1/3] init'))
  assert.ok(textRes.stdout.includes('[2/3] skills install'))
  assert.ok(textRes.stdout.includes('[3/3] doctor'))
  assert.ok(textRes.stdout.includes('.gitignore'))
  for (const rel of [
    'aiqa.config.json',
    '.aiqa/spec/acceptance.md',
    '.aiqa/cases/sample.e2e.ts',
    '.aiqa/skills/install-manifest.json'
  ]) {
    assert.ok(fs.existsSync(path.join(textRoot, rel)), `Expected ${rel} to exist`)
  }

  const help = await invokeCli(['--help'], textRoot)
  assert.equal(help.code, 0)
  assert.ok(help.stdout.includes('setup [--verify-mode api-only|reload|postgres|command]'))
})

test('setup fails fast on existing project without --force and preserves files', async t => {
  const root = makeProject(t)
  const configPath = path.join(root, 'aiqa.config.json')
  const specPath = path.join(root, '.aiqa/spec/acceptance.md')
  const sentinel = '# custom spec\n'
  fs.mkdirSync(path.dirname(specPath), { recursive: true })
  fs.writeFileSync(configPath, '{"keep":true}\n')
  fs.writeFileSync(specPath, sentinel)

  const res = await invokeCli(['setup', '--project', root, '--json'], root)
  assert.equal(res.code, 1)
  const payload = parseJson(res.stdout)
  assert.equal(payload.ok, false)
  assert.equal(payload.failedStep, 'init')
  assert.equal(payload.steps.init.ok, false)
  assert.equal(payload.steps.skills, null)
  assert.equal(payload.steps.doctor, null)
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{"keep":true}\n')
  assert.equal(fs.readFileSync(specPath, 'utf8'), sentinel)

  const textRes = await invokeCli(['setup', '--project', root], root)
  assert.equal(textRes.code, 1)
  assert.ok(textRes.stdout.includes('--force'))
})

test('setup fails fast on skills conflict without --force and recovers with --force', async t => {
  const root = makeProject(t)
  const preSkills = await invokeCli(['skills', 'install', '--project', root, '--json'], root)
  assert.equal(preSkills.code, 0)
  const guidePath = path.join(root, '.aiqa/skills/EXTERNAL-CLI.md')
  const originalGuide = fs.readFileSync(guidePath, 'utf8')
  fs.writeFileSync(guidePath, '# user modified\n')

  const conflictRes = await invokeCli(['setup', '--project', root, '--json'], root)
  assert.equal(conflictRes.code, 1)
  const conflictPayload = parseJson(conflictRes.stdout)
  assert.equal(conflictPayload.ok, false)
  assert.equal(conflictPayload.failedStep, 'skills')
  assert.equal(conflictPayload.steps.init.ok, true)
  assert.equal(conflictPayload.steps.skills.ok, false)
  assert.ok(conflictPayload.steps.skills.conflicts.includes('EXTERNAL-CLI.md'))
  assert.equal(conflictPayload.steps.doctor, null)
  assert.equal(fs.readFileSync(guidePath, 'utf8'), '# user modified\n')

  const forcedRes = await invokeCli(['setup', '--project', root, '--force', '--json'], root)
  assert.equal(forcedRes.code, 0)
  const forcedPayload = parseJson(forcedRes.stdout)
  assert.equal(forcedPayload.ok, true)
  assert.equal(forcedPayload.failedStep, null)
  assert.equal(forcedPayload.steps.init.ok, true)
  assert.equal(forcedPayload.steps.skills.ok, true)
  assert.equal(forcedPayload.steps.doctor.ok, true)
  assert.equal(fs.readFileSync(guidePath, 'utf8'), originalGuide)
})

test('setup rejects invalid --verify-mode, invalid --agent, and extra positionals with exit 2', async t => {
  const root = makeProject(t)

  const badMode = await invokeCli(['setup', '--project', root, '--verify-mode', 'invalid', '--json'], root)
  assert.equal(badMode.code, 2)
  assert.equal(parseJson(badMode.stdout).ok, false)

  const badAgent = await invokeCli(['setup', '--project', root, '--agent', 'unknown', '--json'], root)
  assert.equal(badAgent.code, 2)
  assert.equal(parseJson(badAgent.stdout).ok, false)

  const extraPos = await invokeCli(['setup', 'extra', '--project', root, '--json'], root)
  assert.equal(extraPos.code, 2)
  assert.equal(parseJson(extraPos.stdout).ok, false)
})

test('setup forwards --strict to doctor and fails on warnings', async t => {
  const root = makeProject(t)
  const res = await invokeCli(['setup', '--project', root, '--strict', '--json'], root)
  assert.equal(res.code, 1)
  const payload = parseJson(res.stdout)
  assert.equal(payload.ok, false)
  assert.equal(payload.failedStep, 'doctor')
  assert.equal(payload.steps.init.ok, true)
  assert.equal(payload.steps.skills.ok, true)
  assert.equal(payload.steps.doctor.ok, false)
  assert.ok(payload.steps.doctor.summary.warn > 0)
})
