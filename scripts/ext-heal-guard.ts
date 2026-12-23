import fs from 'node:fs'
import path from 'node:path'
import { digest } from './evidence.ts'
import type { ExternalConfig } from './ext-config.ts'
import { assertNoSymlinkChain, redactText } from './ext-safety.ts'

export interface HealGuardViolation {
  rule: string
  line: number
  message: string
}

export interface HealGuardAllowedChange {
  line: number
  kind: string
  before: string
  after: string
}

export interface ExternalHealGuardResult {
  schemaVersion: '1.0'
  allowed: boolean
  unchanged: boolean
  requiresBaselineReview: boolean
  baseline: { path: string; sha256: string }
  candidate: { path: string; sha256: string }
  violations: HealGuardViolation[]
  allowedChanges: HealGuardAllowedChange[]
  diff: string
}

// Strict redaction that strips URI userinfo (including special characters), key/value secrets,
// and known token prefixes without corrupting UUIDs or SHA256 digests.
const TOKEN_PREFIX_RE = new RegExp([
  'gh' + '[pousr]_[A-Za-z0-9]{10,}',
  'github' + '_pat_[A-Za-z0-9_]{10,}',
  'AK' + 'IA[A-Z0-9]{12,}',
  's' + 'k-[A-Za-z0-9_-]{10,}',
  'AI' + 'za[A-Za-z0-9_-]{16,}',
  'xo' + 'x[baprs]-[A-Za-z0-9-]{8,}',
  'ey' + 'J[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]*',
  '-----BE' + 'GIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----'
].join('|'), 'g')

export function redactGuardText(input: string): string {
  // Handle URI userinfo first even with quotes, colons, apostrophes, slashes, ?, # inside user:pass@host
  const uriCleaned = input.replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s"'`]*@/gi, '$1[REDACTED]@')
  return redactText(uriCleaned).replace(TOKEN_PREFIX_RE, '[REDACTED]')
}

// Preserve line numbers and single/double quoted string literals, strip comments and template contents.
function stripCommentsAndTemplates(source: string): string {
  return source.replace(
    /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    token => (token.startsWith('/') || token.startsWith('`') || token.includes('\n')) ? token.replace(/[^\n]/g, ' ') : token
  )
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface LineEdit {
  line: number
  before: string
  after: string
}

function computeEdits(a: string[], b: string[]): LineEdit[] {
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const edits: LineEdit[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    const line = j + 1
    const removed: string[] = []
    const added: string[] = []
    while ((i < a.length || j < b.length) && a[i] !== b[j]) {
      if (j === b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) removed.push(a[i++])
      else added.push(b[j++])
    }
    const maxLen = Math.max(removed.length, added.length)
    for (let k = 0; k < maxLen; k++) {
      edits.push({ line: line + k, before: removed[k] ?? '', after: added[k] ?? '' })
    }
  }
  return edits
}

const literal = `(?:'[^'\\\\\\r\\n]*'|"[^"\\\\\\r\\n]*")`
const selectorRe = new RegExp(`\\b(?:screen\\.(?:getByTestId|getByRole|getByLabel|getByText|locator)|page\\.locator|field)\\(\\s*${literal}(?:\\s*,\\s*\\{\\s*name\\s*:\\s*${literal}\\s*\\})?\\s*\\)`, 'g')
const normalizeLine = (s: string) => s.trim().replace(selectorRe, 'SELECTOR')
const timeoutOptRe = /,?\s*\{\s*timeout\s*:\s*(?:remaining\(\)|[A-Za-z_$][\w$]*\.(?:remaining\(\)|assertWithin\((?:\s*(?:'[^'\\\r\n]*'|"[^"\\\r\n]*")\s*)?\))|[1-9]\d*)\s*\}(?=\s*\))/g
const waitApiRe = /\b(?:waitForResponse|waitFor|toBeVisible|toBeEnabled|toHaveText)\(/
const CONTROLLED_BUDGET_CONFIG_RE = /^(?:(?:ctx|context|config)\??\.)?budgets\??\.(?:actionTimeoutMs|assertionTimeoutMs|reopenTimeoutMs)(?:\s*\?\?\s*([1-9]\d*(?:\.\d+)?))?$/

function extractRhsExpression(line: string, startIndex: number): string {
  let i = startIndex
  while (i < line.length && /\s/.test(line[i])) i++
  let depth = 0
  let quote: string | null = null
  let end = i
  while (end < line.length) {
    const ch = line[end]
    if (quote) {
      if (ch === '\\') { end += 2; continue }
      if (ch === quote) quote = null
      end++
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; end++; continue }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; end++; continue }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break
      depth--
      end++
      continue
    }
    if (depth === 0 && (ch === ',' || ch === ';')) break
    end++
  }
  return line.slice(i, end).trim()
}

function isAllowedBudgetArg(raw: string, maxBudget: number): boolean {
  const configMatch = raw.match(CONTROLLED_BUDGET_CONFIG_RE)
  if (configMatch) {
    if (configMatch[1] === undefined) return true
    const fallback = Number(configMatch[1])
    return Number.isFinite(fallback) && fallback > 0 && fallback <= maxBudget
  }
  if (!/^[1-9]\d*(?:\.\d+)?$/.test(raw)) return false
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 && num <= maxBudget
}

function isControlledBudgetExpr(raw: string, controlledBudgets: Set<string>): boolean {
  if (raw === 'remaining()') return true
  const m = raw.match(/^([A-Za-z_$][\w$]*)\.(?:remaining\(\)|assertWithin\((?:\s*(?:'[^'\\\r\n]*'|"[^"\\\r\n]*")\s*)?\))$/)
  return !!m && controlledBudgets.has(m[1])
}

function collectControlledBudgets(
  code: string,
  maxBudget: number,
  block?: (rule: string, line: number, msg: string) => void
): Set<string> {
  const controlled = new Set<string>()
  const lines = code.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1
    const clean = lines[i].replace(/(\d)_(?=\d)/g, '$1')
    for (const m of clean.matchAll(/\bcreateBudget\s*\(/g)) {
      const argStart = (m.index ?? 0) + m[0].length
      const arg = extractRhsExpression(clean, argStart)
      if (!isAllowedBudgetArg(arg, maxBudget)) {
        block?.('NO_TIMEOUT_RELAXATION', lineNo, `禁止非法 createBudget 预算参数：${arg}`)
        continue
      }
      const prefix = clean.slice(0, m.index ?? 0)
      const assign = prefix.match(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*$/)
      if (assign) controlled.add(assign[1])
    }
  }
  return controlled
}

function classifyEdit(edit: LineEdit, maxTimeoutMs: number, controlledBudgets: Set<string>): 'whitespace' | 'locator' | 'wait' | null {
  if (edit.before.trim() === edit.after.trim()) return 'whitespace'
  const a = normalizeLine(edit.before)
  const b = normalizeLine(edit.after)
  if (a === b && a.includes('SELECTOR')) return 'locator'
  // Check bounded timeout values before allowing wait adjustments
  const timeoutMatch = edit.after.match(/\btimeout\s*:\s*/)
  if (timeoutMatch) {
    const raw = extractRhsExpression(edit.after, (timeoutMatch.index ?? 0) + timeoutMatch[0].length)
    if (!isControlledBudgetExpr(raw, controlledBudgets) && (!/^[1-9]\d*$/.test(raw) || Number(raw) > maxTimeoutMs)) return null
  }
  const timeoutAtom = `(?:remaining\\(\\)|[A-Za-z_$][\\w$]*\\.(?:remaining\\(\\)|assertWithin\\((?:\\s*(?:'[^'\\\\\\r\\n]*'|\"[^\"\\\\\\r\\n]*\")\\s*)?\\))|[1-9]\\d*)`
  const simpleWait = new RegExp(`^await\\s+(?:expect\\(SELECTOR\\)\\.(?:toBeVisible|toBeEnabled)|SELECTOR\\.waitFor)\\(\\s*(?:\\{\\s*timeout\\s*:\\s*${timeoutAtom}\\s*\\})?\\s*\\);?$`)
  const textWait = new RegExp(`^await\\s+expect\\(SELECTOR\\)\\.toHaveText\\(\\s*${literal}(?:\\s*,\\s*\\{\\s*timeout\\s*:\\s*${timeoutAtom}\\s*\\})?\\s*\\);?$`)
  if (!a && (simpleWait.test(b) || textWait.test(b))) return 'wait'
  if ((simpleWait.test(b) || textWait.test(b) || waitApiRe.test(b)) &&
      b.replace(timeoutOptRe, '') !== b && a.replace(timeoutOptRe, '') === b.replace(timeoutOptRe, '')) {
    return 'wait'
  }
  return null
}

function parseMaxBudget(config: ExternalConfig): number {
  return Math.max(config.budgets.actionTimeoutMs, config.budgets.assertionTimeoutMs, config.budgets.reopenTimeoutMs)
}

function checkTimeouts(
  code: string,
  config: ExternalConfig,
  controlledBudgets: Set<string>,
  block: (rule: string, line: number, msg: string) => void
) {
  const maxBudget = parseMaxBudget(config)
  const lines = code.split(/\r?\n/)
  const numericTimeoutProp = /\b(?:timeout(?:Ms)?|limitMs|budgetMs|deadline)\s*[:=]\s*/gi
  const sleepOrSetTimeout = /\b(?:sleep|setTimeout)\s*\(/gi
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1
    const clean = lines[i].replace(/(\d)_(?=\d)/g, '$1')
    for (const m of clean.matchAll(numericTimeoutProp)) {
      const raw = extractRhsExpression(clean, (m.index ?? 0) + m[0].length)
      if (!raw || isControlledBudgetExpr(raw, controlledBudgets)) continue
      const num = Number(raw)
      if (!Number.isFinite(num)) {
        // Dynamic expression (e.g. Math.pow, variable, expression) other than controlled budget
        block('NO_TIMEOUT_RELAXATION', lineNo, `禁止动态超时表达式：${raw}`)
      } else if (num <= 0) {
        block('NO_TIMEOUT_RELAXATION', lineNo, `禁止零或负超时值：${raw}`)
      } else if (num > maxBudget) {
        block('NO_TIMEOUT_RELAXATION', lineNo, `超时 ${raw}ms 超过配置预算 ${maxBudget}ms`)
      }
    }
    for (const m of clean.matchAll(sleepOrSetTimeout)) {
      const start = (m.index ?? 0) + m[0].length
      const isSleep = /^sleep\b/i.test(m[0])
      let raw = ''
      if (isSleep) {
        raw = extractRhsExpression(clean, start)
      } else {
        const firstArg = extractRhsExpression(clean, start)
        const afterFirst = clean.indexOf(',', start + firstArg.length)
        if (afterFirst >= 0) raw = extractRhsExpression(clean, afterFirst + 1)
      }
      if (!raw || isControlledBudgetExpr(raw, controlledBudgets)) continue
      const num = Number(raw)
      if (!Number.isFinite(num)) {
        block('NO_TIMEOUT_RELAXATION', lineNo, `禁止动态等待时长：${raw}`)
      } else if (num <= 0) {
        block('NO_TIMEOUT_RELAXATION', lineNo, `禁止零或负等待时长：${raw}`)
      } else if (num > maxBudget) {
        block('NO_TIMEOUT_RELAXATION', lineNo, `等待时长 ${raw}ms 超过配置预算 ${maxBudget}ms`)
      }
    }
  }
}

function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0
  return (text.match(new RegExp(escapeRegex(needle), 'g')) ?? []).length
}

export function checkExternalHealGuard(
  baselineSrc: string,
  candidateSrc: string,
  config: ExternalConfig,
  meta?: { baselinePath?: string; candidatePath?: string }
): ExternalHealGuardResult {
  const baseline = { path: redactGuardText(meta?.baselinePath ?? 'baseline'), sha256: digest(baselineSrc) }
  const candidate = { path: redactGuardText(meta?.candidatePath ?? 'candidate'), sha256: digest(candidateSrc) }
  const unchanged = baseline.sha256 === candidate.sha256
  const violations: HealGuardViolation[] = []
  const allowedChanges: HealGuardAllowedChange[] = []
  const block = (rule: string, line: number, message: string) => {
    violations.push({ rule, line, message: redactGuardText(message) })
  }

  if (!baselineSrc.trim()) block('EMPTY_SCRIPT', 0, '基准脚本为空')
  if (!candidateSrc.trim()) block('EMPTY_SCRIPT', 0, '候选脚本为空')

  const baseCode = stripCommentsAndTemplates(baselineSrc)
  const candCode = stripCommentsAndTemplates(candidateSrc)
  const maxBudget = parseMaxBudget(config)

  // Skip / only / fixme / todo / retries
  const skipPattern = /\.\s*(?:skip|only|fixme|todo)\s*\(|\bretries\b/
  const candLines = candCode.split(/\r?\n/)
  for (let i = 0; i < candLines.length; i++) {
    if (skipPattern.test(candLines[i])) {
      block('NO_SKIP_OR_ONLY', i + 1, '禁止使用 .skip/.only/.fixme/.todo 或 retries')
    }
  }

  // Persistence ID anchor check
  const pid = config.checkpoints.persistenceId
  if (pid) {
    if (!baseCode.includes(pid) || !candCode.includes(pid)) {
      block('MISSING_PERSISTENCE_ID', 0, `必须保留 persistenceId：${pid}`)
    }
  }

  // Required screenshots check
  for (const shot of config.checkpoints.requiredScreenshots) {
    const shotRe = new RegExp(`\\bapp\\.screenshot\\s*\\(\\s*['"]${escapeRegex(shot)}['"]`)
    if (shotRe.test(baseCode) && !shotRe.test(candCode)) {
      block('MISSING_REQUIRED_SCREENSHOT', 0, `禁止删减必需截图：${shot}`)
    } else if (!shotRe.test(candCode)) {
      block('MISSING_REQUIRED_SCREENSHOT', 0, `候选脚本缺少必需截图：${shot}`)
    }
  }

  // Evidence helper calls must not be removed or reduced
  for (const helper of ['savePageEvidence', 'saveApiEvidence', 'saveTimeoutEvidence']) {
    const callRe = new RegExp(`\\b${helper}\\s*\\(`, 'g')
    const baseCount = (baseCode.match(callRe) ?? []).length
    const candCount = (candCode.match(callRe) ?? []).length
    if (baseCount > 0 && candCount < baseCount) {
      block('EVIDENCE_HELPER_TAMPERED', 0, `禁止删减 ${helper} 调用`)
    }
  }

  // persistenceCritical assertion expected values must remain intact and not weakened
  for (const assertion of config.checkpoints.assertions) {
    if (!assertion.persistenceCritical) continue
    const expectedLit = typeof assertion.expected === 'string'
      ? assertion.expected
      : String(assertion.expected)
    const baseCount = countOccurrences(baseCode, expectedLit)
    const candCount = countOccurrences(candCode, expectedLit)
    if (baseCount > 0 && candCount < baseCount) {
      block('ASSERTION_WEAKENED_OR_DELETED', 0, `核心持久化检查点 ${assertion.id} 的预期值疑似被删减或弱化`)
    }
    if (assertion.phaseAExpected !== undefined && assertion.phaseAExpected !== assertion.expected) {
      const aLit = String(assertion.phaseAExpected)
      const expectBlockRe = new RegExp(`expect\\s*\\([^)]*\\)\\.(?:toBe|toEqual|toHaveText)\\s*\\(\\s*['"]?${escapeRegex(aLit)}['"]?\\s*\\)`)
      if (expectBlockRe.test(candCode) && !expectBlockRe.test(baseCode)) {
        block('ASSERTION_WEAKENED_OR_DELETED', 0, `核心持久化检查点 ${assertion.id} 的预期值疑似被降级为阶段 A 故障值`)
      }
    }
  }

  // Also ensure total expect(...) calls are not reduced
  const baseExpectCount = (baseCode.match(/\bexpect\s*\(/g) ?? []).length
  const candExpectCount = (candCode.match(/\bexpect\s*\(/g) ?? []).length
  if (candExpectCount < baseExpectCount) {
    block('ASSERTION_WEAKENED_OR_DELETED', 0, '候选脚本断言数量少于基准脚本')
  }

  // AssertWithin calls must not be removed or reduced
  const baseAssertWithinCount = (baseCode.match(/\.assertWithin\s*\(/g) ?? []).length
  const candAssertWithinCount = (candCode.match(/\.assertWithin\s*\(/g) ?? []).length
  if (baseAssertWithinCount > 0 && candAssertWithinCount < baseAssertWithinCount) {
    block('NO_TIMEOUT_RELAXATION', 0, '禁止删减 budget.assertWithin() 预算校验')
  }

  // Controlled budget & timeout checks
  const controlledBudgets = collectControlledBudgets(candCode, maxBudget, block)
  checkTimeouts(candCode, config, controlledBudgets, block)

  // Line-level diff classification
  const edits = computeEdits(baselineSrc.split(/\r?\n/), candidateSrc.split(/\r?\n/))
  for (const edit of edits) {
    const kind = classifyEdit(edit, maxBudget, controlledBudgets)
    if (kind === 'whitespace') continue
    const both = edit.before + '\n' + edit.after
    if (/\b(?:fetch|http\.request|https\.request)\s*\(|\b(?:UPDATE|INSERT|DELETE)\b/i.test(edit.after) &&
        !/\b(?:fetch|http\.request|https\.request)\s*\(|\b(?:UPDATE|INSERT|DELETE)\b/i.test(edit.before)) {
      block('NO_UI_BYPASS', edit.line, '禁止新增直接请求或写库语句绕过 UI')
      continue
    }
    if (!kind && /\b(?:app\.(?:open|screenshot)|\.tap\(|\.click\()/.test(edit.before)) {
      block('NO_UI_BYPASS', edit.line, '禁止删改 UI 打开、点击或截图步骤')
      continue
    }
    if (!kind && /\b(?:savePageEvidence|saveApiEvidence|saveTimeoutEvidence)\s*\(/.test(both)) {
      block('EVIDENCE_HELPER_TAMPERED', edit.line, '禁止删改证据保存调用')
      continue
    }
    if (!kind && /\b(?:expect\s*\(|persistenceId)/.test(both)) {
      block('ASSERTION_WEAKENED_OR_DELETED', edit.line, '禁止删改核心断言')
      continue
    }
    if (!kind && /\b(?:timeout|remaining|performance\.now|budget)/i.test(both)) {
      block('NO_TIMEOUT_RELAXATION', edit.line, '禁止放宽超时或预算控制')
      continue
    }
    if (!kind) {
      block('OUT_OF_SCOPE_CHANGE', edit.line, '仅允许定位器调整与有界条件等待')
    } else {
      allowedChanges.push({
        line: edit.line,
        kind,
        before: redactGuardText(edit.before),
        after: redactGuardText(edit.after)
      })
    }
  }

  const diff = [
    '--- baseline',
    '+++ candidate',
    ...edits.flatMap(e => {
      const ok = classifyEdit(e, maxBudget, controlledBudgets) !== null
      return [
        `@@ ${e.line} @@`,
        `-${redactGuardText(e.before)}`,
        `+${ok ? redactGuardText(e.after) : '[REDACTED: blocked change]'}`
      ]
    })
  ].join('\n')

  return {
    schemaVersion: '1.0',
    allowed: violations.length === 0,
    unchanged,
    requiresBaselineReview: !unchanged,
    baseline,
    candidate,
    violations,
    allowedChanges,
    diff
  }
}

export function checkExternalHealGuardFiles(
  baselinePath: string,
  candidatePath: string,
  config: ExternalConfig
): ExternalHealGuardResult {
  const absBase = path.resolve(baselinePath)
  const absCand = path.resolve(candidatePath)
  assertNoSymlinkChain(absBase)
  assertNoSymlinkChain(absCand)
  if (!fs.existsSync(absBase) || !fs.lstatSync(absBase).isFile()) {
    throw Error('Baseline script file does not exist or is not a regular file')
  }
  if (!fs.existsSync(absCand) || !fs.lstatSync(absCand).isFile()) {
    throw Error('Candidate script file does not exist or is not a regular file')
  }
  const baseSrc = fs.readFileSync(absBase, 'utf8')
  const candSrc = fs.readFileSync(absCand, 'utf8')
  return checkExternalHealGuard(baseSrc, candSrc, config, { baselinePath, candidatePath })
}
