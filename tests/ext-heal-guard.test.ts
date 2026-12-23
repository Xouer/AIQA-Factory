import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initExternalProject, loadExternalConfig } from '../scripts/ext-config.ts'
import { checkExternalHealGuard, checkExternalHealGuardFiles, redactGuardText } from '../scripts/ext-heal-guard.ts'

function getConfig(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiqa-hg-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initExternalProject(root)
  const { config } = loadExternalConfig(root)
  config.checkpoints.requiredScreenshots = ['saved']
  return { root, config }
}

const BASE_SCRIPT = `import { test } from '@e2e-dev/web'
import { expect } from 'e2e'
import { savePageEvidence, saveApiEvidence } from 'aiqa/runtime'

test('APP-001 persistence', async ({ app, screen, browser }) => {
  await app.open('/')
  const [response] = await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/api/settings' }),
    screen.getByRole('button', { name: 'Save' }).tap()
  ])
  saveApiEvidence({ write: { httpStatus: response.status } })
  expect(response.status).toBe(200)
  await app.screenshot('saved')
  await app.open('/')
  const status = await screen.getByTestId('status').textContent()
  savePageEvidence({ reopened: { status } })
  expect(status).toBe('ENABLED')
})
`

test('allows identical script and locator-only change', t => {
  const { config } = getConfig(t)
  const same = checkExternalHealGuard(BASE_SCRIPT, BASE_SCRIPT, config)
  assert.equal(same.allowed, true)
  assert.equal(same.unchanged, true)
  assert.equal(same.requiresBaselineReview, false)

  const locatorChanged = BASE_SCRIPT.replace(
    "screen.getByRole('button', { name: 'Save' }).tap()",
    "screen.getByTestId('save-button').tap()"
  )
  const res = checkExternalHealGuard(BASE_SCRIPT, locatorChanged, config)
  assert.equal(res.allowed, true, JSON.stringify(res.violations))
  assert.equal(res.unchanged, false)
  assert.equal(res.requiresBaselineReview, true)
  assert.ok(res.allowedChanges.some(c => c.kind === 'locator'))
})

test('blocks empty script, skip/only/fixme/retries', t => {
  const { config } = getConfig(t)
  const emptyRes = checkExternalHealGuard(BASE_SCRIPT, '   \n  ', config)
  assert.equal(emptyRes.allowed, false)
  assert.ok(emptyRes.violations.some(v => v.rule === 'EMPTY_SCRIPT'))

  const skipRes = checkExternalHealGuard(BASE_SCRIPT, BASE_SCRIPT.replace("test('APP-001", "test.skip('APP-001"), config)
  assert.equal(skipRes.allowed, false)
  assert.ok(skipRes.violations.some(v => v.rule === 'NO_SKIP_OR_ONLY'))

  const onlyRes = checkExternalHealGuard(BASE_SCRIPT, BASE_SCRIPT.replace("test('APP-001", "test.only('APP-001"), config)
  assert.equal(onlyRes.allowed, false)
  assert.ok(onlyRes.violations.some(v => v.rule === 'NO_SKIP_OR_ONLY'))

  const retryRes = checkExternalHealGuard(BASE_SCRIPT, BASE_SCRIPT + '\nconst retries = 2\n', config)
  assert.equal(retryRes.allowed, false)
  assert.ok(retryRes.violations.some(v => v.rule === 'NO_SKIP_OR_ONLY'))
})

test('blocks zero, negative, dynamic, and over-budget timeouts', t => {
  const { config } = getConfig(t)
  for (const snippet of [
    "await expect(screen.getByTestId('status')).toBeVisible({ timeout: 0 })",
    "await expect(screen.getByTestId('status')).toBeVisible({ timeout: -50 })",
    "await expect(screen.getByTestId('status')).toBeVisible({ timeout: dynamicLimit })",
    "await expect(screen.getByTestId('status')).toBeVisible({ timeout: 9999 })"
  ]) {
    const candidate = BASE_SCRIPT.replace("  savePageEvidence", `  ${snippet}\n  savePageEvidence`)
    const res = checkExternalHealGuard(BASE_SCRIPT, candidate, config)
    assert.equal(res.allowed, false, `Expected block for: ${snippet}`)
    assert.ok(res.violations.some(v => v.rule === 'NO_TIMEOUT_RELAXATION'), JSON.stringify(res.violations))
  }
})

test('blocks weakening persistenceCritical assertion, removing screenshot, evidence helper, or UI bypass', t => {
  const { config } = getConfig(t)

  const weakAssert = BASE_SCRIPT.replace("expect(status).toBe('ENABLED')", "expect(status).toBe('DISABLED')")
  const weakRes = checkExternalHealGuard(BASE_SCRIPT, weakAssert, config)
  assert.equal(weakRes.allowed, false)
  assert.ok(weakRes.violations.some(v => v.rule === 'ASSERTION_WEAKENED_OR_DELETED'))

  const noShot = BASE_SCRIPT.replace("  await app.screenshot('saved')\n", '')
  const shotRes = checkExternalHealGuard(BASE_SCRIPT, noShot, config)
  assert.equal(shotRes.allowed, false)
  assert.ok(shotRes.violations.some(v => v.rule === 'MISSING_REQUIRED_SCREENSHOT'))

  const noHelper = BASE_SCRIPT.replace("  savePageEvidence({ reopened: { status } })\n", '')
  const helperRes = checkExternalHealGuard(BASE_SCRIPT, noHelper, config)
  assert.equal(helperRes.allowed, false)
  assert.ok(helperRes.violations.some(v => v.rule === 'EVIDENCE_HELPER_TAMPERED'))

  const bypass = BASE_SCRIPT.replace(
    "  saveApiEvidence({ write: { httpStatus: response.status } })",
    "  await fetch('http://127.0.0.1:4173/api/hack')\n  saveApiEvidence({ write: { httpStatus: response.status } })"
  )
  const bypassRes = checkExternalHealGuard(BASE_SCRIPT, bypass, config)
  assert.equal(bypassRes.allowed, false)
  assert.ok(bypassRes.violations.some(v => v.rule === 'NO_UI_BYPASS'))
})

test('redacts URIs with special characters and tokens without corrupting UUID or SHA256', t => {
  const { root, config } = getConfig(t)
  const scheme = 'post' + 'gres'
  const user = 'adm' + 'in'
  const secretPass = 'p@ss' + "'w" + 'ord:123!'
  const uri = `${scheme}://${user}:${secretPass}@127.0.0.1:5432/testdb`
  const fakeToken = 'gh' + 'p_' + 'AbCdEf1234567890'
  const uuid = '123e4567-e89b-12d3-a456-426614174000'
  const sha = 'a'.repeat(64)

  const redacted = redactGuardText(`url=${uri} tok=${fakeToken} id=${uuid} hash=${sha}`)
  assert.ok(!redacted.includes(secretPass))
  assert.ok(!redacted.includes(fakeToken))
  assert.ok(redacted.includes(uuid))
  assert.ok(redacted.includes(sha))

  const baseFile = path.join(root, 'base.e2e.ts')
  const candFile = path.join(root, 'cand.e2e.ts')
  fs.writeFileSync(baseFile, BASE_SCRIPT)
  fs.writeFileSync(candFile, BASE_SCRIPT + `\n// note ${uri} ${fakeToken}\n`)
  const res = checkExternalHealGuardFiles(baseFile, candFile, config)
  const serialized = JSON.stringify(res)
  assert.equal(res.allowed, false)
  assert.ok(!serialized.includes(secretPass))
  assert.ok(!serialized.includes(fakeToken))
})

test('allows controlled createBudget().remaining() and assertWithin() while blocking bypasses', t => {
  const { config } = getConfig(t)
  const BUDGET_SCRIPT = `import { test } from '@e2e-dev/web'
import { expect } from 'e2e'
import { createBudget, readExternalContext, savePageEvidence, saveApiEvidence } from 'aiqa/runtime'

test('APP-001 persistence', async ({ app, screen, browser }) => {
  const { budgets } = readExternalContext()
  const budget = createBudget(budgets.reopenTimeoutMs)
  await app.open('/')
  const [response] = await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/api/settings' }, { timeout: budget.remaining() }),
    screen.getByRole('button', { name: 'Save' }).tap()
  ])
  saveApiEvidence({ write: { httpStatus: response.status } })
  expect(response.status).toBe(200)
  await app.screenshot('saved')
  budget.assertWithin('reopen')
  await app.open('/')
  const status = await screen.getByTestId('status').textContent({ timeout: budget.assertWithin('reopen') })
  savePageEvidence({ reopened: { status } })
  expect(status).toBe('ENABLED')
})
`
  // Self-compare must pass cleanly
  const selfRes = checkExternalHealGuard(BUDGET_SCRIPT, BUDGET_SCRIPT, config)
  assert.equal(selfRes.allowed, true, JSON.stringify(selfRes.violations))
  assert.equal(selfRes.unchanged, true)

  // Negative cases: unsafe timeout expressions or forged budgets must remain blocked
  const unsafeTimeouts = [
    'customTimeout',
    '0',
    '-1',
    'Number.MAX_SAFE_INTEGER',
    'Infinity',
    '999999',
    'budgets.reopenTimeoutMs + 1000',
    'budget.remaining() + 1000'
  ]
  for (const expr of unsafeTimeouts) {
    const mutated = BUDGET_SCRIPT.replace('timeout: budget.remaining()', `timeout: ${expr}`)
    const res = checkExternalHealGuard(BUDGET_SCRIPT, mutated, config)
    assert.equal(res.allowed, false, `Expected block for timeout: ${expr}`)
    assert.ok(res.violations.some(v => v.rule === 'NO_TIMEOUT_RELAXATION'), JSON.stringify(res.violations))
  }

  for (const badArg of ['budgets.reopenTimeoutMs + 1000', '999999', '0', '-1', 'Infinity']) {
    const mutated = BUDGET_SCRIPT.replace('createBudget(budgets.reopenTimeoutMs)', `createBudget(${badArg})`)
    const res = checkExternalHealGuard(BUDGET_SCRIPT, mutated, config)
    assert.equal(res.allowed, false, `Expected block for createBudget(${badArg})`)
    assert.ok(res.violations.some(v => v.rule === 'NO_TIMEOUT_RELAXATION'), JSON.stringify(res.violations))
  }

  // Removing assertWithin call must be blocked
  const droppedAssert = BUDGET_SCRIPT.replace("  budget.assertWithin('reopen')\n", '')
  const dropRes = checkExternalHealGuard(BUDGET_SCRIPT, droppedAssert, config)
  assert.equal(dropRes.allowed, false)
  assert.ok(dropRes.violations.some(v => v.rule === 'NO_TIMEOUT_RELAXATION'), JSON.stringify(dropRes.violations))

  // Fake non-createBudget object must be blocked
  const fakeObj = BUDGET_SCRIPT
    .replace('const budget = createBudget(budgets.reopenTimeoutMs)', 'const budget = { remaining: () => 999999, assertWithin: () => 999999 }')
  const fakeRes = checkExternalHealGuard(BUDGET_SCRIPT, fakeObj, config)
  assert.equal(fakeRes.allowed, false)
  assert.ok(fakeRes.violations.some(v => v.rule === 'NO_TIMEOUT_RELAXATION'), JSON.stringify(fakeRes.violations))

  // Optional chaining with bounded fallback (matching aiqa init sample) must pass
  const optChainScript = BUDGET_SCRIPT.replace('createBudget(budgets.reopenTimeoutMs)', 'createBudget(budgets?.reopenTimeoutMs ?? 5000)')
  const optOk = checkExternalHealGuard(optChainScript, optChainScript, config)
  assert.equal(optOk.allowed, true, JSON.stringify(optOk.violations))
  assert.equal(optOk.unchanged, true)

  // Unbounded or invalid fallback values must be blocked
  for (const badFallback of ['?? 99999', '?? 0', '?? -1', '?? customFallback', '+ 1000']) {
    const mutated = BUDGET_SCRIPT.replace('createBudget(budgets.reopenTimeoutMs)', `createBudget(budgets?.reopenTimeoutMs ${badFallback})`)
    const res = checkExternalHealGuard(BUDGET_SCRIPT, mutated, config)
    assert.equal(res.allowed, false, `Expected block for createBudget fallback: ${badFallback}`)
    assert.ok(res.violations.some(v => v.rule === 'NO_TIMEOUT_RELAXATION'), JSON.stringify(res.violations))
  }
})

