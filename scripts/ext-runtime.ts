import path from 'node:path'
import { assertNoSymlinkChain, assertSafeSubpath, readJsonSafe, writeExclusive } from './ext-safety.ts'
import type { ExternalConfig } from './ext-config.ts'

export interface ExternalRunContext {
  runDir: string
  projectDir?: string
  deliveryId?: string
  runId?: string
  phase?: 'A' | 'B' | 'single'
  baseUrl?: string
  apiBaseUrl?: string
  budgets?: ExternalConfig['budgets']
  config?: ExternalConfig
}

export function readExternalContext(): ExternalRunContext {
  const file = process.env.AIQA_EXT_CONTEXT
  const ctx = file ? readJsonSafe(file) as ExternalRunContext : {
    runDir: process.env.AIQA_RUN_DIR, baseUrl: process.env.AIQA_URL
  }
  if (!ctx?.runDir || !path.isAbsolute(ctx.runDir)) throw Error('Missing absolute AIQA runDir')
  assertNoSymlinkChain(ctx.runDir)
  return ctx as ExternalRunContext
}

export function createBudget(limitMs: number) {
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw RangeError('Positive finite budget required')
  const startedAt = Date.now(), start = performance.now()
  const elapsed = () => Math.floor(performance.now() - start)
  const remaining = () => Math.max(0, limitMs - elapsed())
  return { limitMs, startedAt, elapsed, remaining, assertWithin(stage = 'operation') {
    const left = remaining()
    if (!left) throw Error(`${stage}: timeout (${limitMs}ms)`)
    return left
  } }
}

function save(name: string, data: Record<string, unknown>): string {
  const { runDir } = readExternalContext()
  const file = path.join(runDir, name)
  assertSafeSubpath(runDir, file, { allowMissing: true })
  writeExclusive(file, JSON.stringify(data, null, 2))
  return file
}
export function savePageEvidence(data: Record<string, unknown>) { return save('page.json', data) }
export function saveTimeoutEvidence(stage: string, limitMs: number, elapsedMs = limitMs) {
  return save('timeout.json', { stage, limitMs, elapsedMs })
}
const sensitive = /^(?:proxy-)?authorization$|cookie|api[-_]?key|token|secret|password|^x-auth/i
function strip(value: unknown): unknown {
  if (value instanceof Headers) value = Object.fromEntries(value)
  if (Array.isArray(value)) return value.filter(item => !(Array.isArray(item) && sensitive.test(item[0]))).map(strip)
  if (!value || typeof value !== 'object') return value
  if ('name' in value && typeof value.name === 'string' && sensitive.test(value.name)) return undefined
  return Object.fromEntries(Object.entries(value).filter(([key]) => !sensitive.test(key)).map(([k,v]) => [k, strip(v)]))
}
export function saveApiEvidence(data: Record<string, unknown>) {
  return save('api.json', strip(data) as Record<string, unknown>)
}
