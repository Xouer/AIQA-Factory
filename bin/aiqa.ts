#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { TRIAGE_CATEGORIES } from '../scripts/triage.ts'
import { assertSafeSubpath, redactText, writeExclusive } from '../scripts/ext-safety.ts'
import {
  ConfigValidationError,
  initExternalProject,
  loadExternalConfig,
  type VerifyConfig
} from '../scripts/ext-config.ts'
import { freezeBaseline, verifyBaseline } from '../scripts/ext-baseline.ts'
import { formatExternalDoctorText, runExternalDoctor } from '../scripts/ext-doctor.ts'
import { installProjectSkills, listPackagedSkills, resolveEngineRoot } from '../scripts/ext-skills.ts'
import { runExternalDelivery } from '../scripts/ext-runner.ts'
import { formatExternalTriageText, triageExternalRun } from '../scripts/ext-triage.ts'
import { checkExternalHealGuardFiles } from '../scripts/ext-heal-guard.ts'
import { generateExternalDefect, guardImmutableOutputPath } from '../scripts/ext-defect.ts'
import { generateExternalReport } from '../scripts/ext-report.ts'
import { formatExternalReviewMarkdown, runExternalReview } from '../scripts/ext-review.ts'
import {
  buildExternalHistoryIndex,
  renderExternalHistoryMarkdown,
  writeExternalHistoryFiles
} from '../scripts/ext-history.ts'
import { runExternalRegression } from '../scripts/ext-regress.ts'

export interface CliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
  cwd: string
  nodeVersion?: string
}

const DEFAULT_IO: CliIo = {
  stdout: text => { process.stdout.write(text + '\n') },
  stderr: text => { process.stderr.write(text + '\n') },
  cwd: process.cwd()
}

function checkNodeVersion(versionStr: string): boolean {
  const clean = versionStr.replace(/^v/i, '')
  const [major = 0, minor = 0] = clean.split('.').map(Number)
  return major > 24 || (major === 24 && minor >= 12)
}

function readEngineVersion(): string {
  try {
    const pkgPath = path.join(resolveEngineRoot(), 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.2.0'
  } catch {
    return '0.2.0'
  }
}

function isIoError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error &&
    ['EACCES', 'EIO', 'ENOSPC', 'EROFS', 'EPERM'].includes(String((error as { code?: unknown }).code))
}

function withSchema(payload: Record<string, unknown>): string {
  return JSON.stringify({ schemaVersion: '1.0', ...payload })
}

const HELP_TEXT = `AIQA-Factory External CLI

Usage:
  aiqa <command> [options]

Global options:
  --project <dir>           External project root (default: current directory)
  --config <path>           Config path relative to project (default: aiqa.config.json)
  --json                    Emit JSON only to stdout (schemaVersion: "1.0")
  --help                    Show this help text
  --version                 Show engine version

Commands:
  setup [--verify-mode api-only|reload|postgres|command] [--name <name>] [--force] [--agent claude|codex|cursor|generic] [--dest <path>] [--strict]
  init [--verify-mode api-only|reload|postgres|command] [--name <name>] [--force]
  doctor [--strict]
  baseline freeze [--note <text>]
  baseline verify
  run --delivery <id> [--phase A|B|single] [--target <id>] [--case <glob>] [--allow-non-loopback]
  triage <runDir> [--expect <CATEGORY>]
  heal-check <baselineCase> <candidateCase> [--diff]
  defect <runDir> [--out <path>]
  regress --delivery <id> [--no-history] [--allow-non-loopback]
  review --delivery <id> [--candidate <file>] [--baseline-case <file>] [--skip-negative] [--out <path>]
  report --delivery <id> [--out <path>]
  history [--stdout-only]
  skills list
  skills install [--agent claude|codex|cursor|generic] [--dest <path>] [--force]
`

const ALL_OPTIONS = {
  project: { type: 'string' },
  config: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean' },
  version: { type: 'boolean' },
  'verify-mode': { type: 'string' },
  name: { type: 'string' },
  force: { type: 'boolean' },
  strict: { type: 'boolean' },
  note: { type: 'string' },
  delivery: { type: 'string' },
  phase: { type: 'string' },
  target: { type: 'string' },
  case: { type: 'string' },
  'allow-non-loopback': { type: 'boolean' },
  expect: { type: 'string' },
  diff: { type: 'boolean' },
  out: { type: 'string' },
  'no-history': { type: 'boolean' },
  candidate: { type: 'string' },
  'baseline-case': { type: 'string' },
  'skip-negative': { type: 'boolean' },
  'stdout-only': { type: 'boolean' },
  agent: { type: 'string' },
  dest: { type: 'string' }
} as const

type OptKey = keyof typeof ALL_OPTIONS

function assertAllowedFlags(values: Record<string, unknown>, allowed: OptKey[]): void {
  const allowSet = new Set<string>(['project', 'config', 'json', 'help', 'version', ...allowed])
  for (const key of Object.keys(values)) {
    if (values[key] !== undefined && !allowSet.has(key)) {
      throw Error(`Unsupported option --${key} for this command`)
    }
  }
}

export async function runCli(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const stdout = io.stdout ?? DEFAULT_IO.stdout
  const stderr = io.stderr ?? DEFAULT_IO.stderr
  const cwd = io.cwd ?? DEFAULT_IO.cwd
  const nodeVersion = io.nodeVersion ?? process.versions.node
  const wantsJson = argv.includes('--json')

  const emitError = (message: string, code: number): number => {
    const clean = redactText(message)
    if (wantsJson) stdout(withSchema({ ok: false, error: clean }))
    else stderr(clean)
    return code
  }

  if (!checkNodeVersion(nodeVersion)) {
    return emitError(`Node >= 24.12 is required (current: ${nodeVersion})`, 2)
  }

  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: ALL_OPTIONS })
  } catch (error) {
    return emitError(error instanceof Error ? error.message : String(error), 2)
  }

  const values = parsed.values as Record<string, string | boolean | undefined>
  const positionals = parsed.positionals

  if (values.version) {
    const version = readEngineVersion()
    if (wantsJson) stdout(withSchema({ ok: true, version }))
    else stdout(version)
    return 0
  }

  if (values.help || positionals.length === 0) {
    if (wantsJson) stdout(withSchema({ ok: positionals.length > 0 || !!values.help, usage: HELP_TEXT }))
    else stdout(HELP_TEXT.trimEnd())
    return positionals.length === 0 && !values.help ? 2 : 0
  }

  const projectDir = path.resolve(cwd, typeof values.project === 'string' ? values.project : '.')
  const configPath = typeof values.config === 'string' ? values.config : undefined
  const cmd = positionals[0]
  const sub = positionals[1]

  try {
    if (cmd === 'setup') {
      assertAllowedFlags(values, ['verify-mode', 'name', 'force', 'agent', 'dest', 'strict'])
      if (positionals.length !== 1) {
        throw Error('Usage: aiqa setup [--verify-mode api-only|reload|postgres|command] [--name <name>] [--force] [--agent claude|codex|cursor|generic] [--dest <path>] [--strict]')
      }
      const mode = (values['verify-mode'] ?? 'api-only') as VerifyConfig['mode']
      if (!['api-only', 'reload', 'postgres', 'command'].includes(mode)) {
        throw Error('Invalid --verify-mode; expected api-only, reload, postgres, or command')
      }
      const agent = (values.agent ?? 'generic') as 'claude' | 'codex' | 'cursor' | 'generic'
      if (!['claude', 'codex', 'cursor', 'generic'].includes(agent)) {
        throw Error('Invalid --agent; expected claude, codex, cursor, or generic')
      }
      const force = Boolean(values.force)
      const strict = Boolean(values.strict)
      const name = typeof values.name === 'string' ? values.name : undefined
      const dest = typeof values.dest === 'string' ? values.dest : undefined

      const initRes = initExternalProject(projectDir, { verifyMode: mode, name, force })
      const initSummary = initRes.ok
        ? `[1/3] init: OK - Initialized ${initRes.projectDir} (created: ${initRes.createdFiles.join(', ')})`
        : `[1/3] init: FAILED - Skipped existing files (use --force to overwrite): ${initRes.skippedFiles.join(', ')}`
      const gitignoreLine = `Suggested .gitignore entries: ${initRes.gitignoreAdvice.join(', ')}`

      if (!initRes.ok) {
        if (wantsJson) {
          stdout(withSchema({ ok: false, failedStep: 'init', steps: { init: initRes, skills: null, doctor: null } }))
        } else {
          stdout([initSummary, gitignoreLine].join('\n'))
        }
        return 1
      }

      const skillsRes = installProjectSkills(projectDir, { agent, dest, force })
      const skillsSummary = skillsRes.ok
        ? `[2/3] skills install: OK - Installed skills to ${skillsRes.destination} (installed: ${skillsRes.installed.length}, skipped: ${skillsRes.skipped.length})`
        : `[2/3] skills install: FAILED - Conflicts detected (use --force to overwrite): ${skillsRes.conflicts.join(', ')}`

      if (!skillsRes.ok) {
        if (wantsJson) {
          stdout(withSchema({ ok: false, failedStep: 'skills', steps: { init: initRes, skills: skillsRes, doctor: null } }))
        } else {
          stdout([initSummary, skillsSummary, gitignoreLine].join('\n'))
        }
        return 1
      }

      const doctorRes = runExternalDoctor(projectDir, { configPath, strict })
      if (wantsJson) {
        stdout(withSchema({
          ok: doctorRes.ok,
          failedStep: doctorRes.ok ? null : 'doctor',
          steps: { init: initRes, skills: skillsRes, doctor: doctorRes }
        }))
      } else {
        stdout([
          initSummary,
          skillsSummary,
          `[3/3] doctor: ${doctorRes.ok ? 'OK' : 'FAILED'}`,
          formatExternalDoctorText(doctorRes),
          gitignoreLine
        ].join('\n'))
      }
      return doctorRes.ok ? 0 : 1
    }

    if (cmd === 'init') {
      assertAllowedFlags(values, ['verify-mode', 'name', 'force'])
      if (positionals.length !== 1) throw Error('Usage: aiqa init [--verify-mode ...] [--name <name>] [--force]')
      const mode = values['verify-mode'] as VerifyConfig['mode'] | undefined
      if (mode !== undefined && !['api-only', 'reload', 'postgres', 'command'].includes(mode)) {
        throw Error('Invalid --verify-mode; expected api-only, reload, postgres, or command')
      }
      const res = initExternalProject(projectDir, {
        verifyMode: mode,
        name: typeof values.name === 'string' ? values.name : undefined,
        force: Boolean(values.force)
      })
      if (wantsJson) stdout(withSchema(res))
      else {
        stdout(res.ok
          ? `Initialized ${res.projectDir}\nCreated: ${res.createdFiles.join(', ')}\nSuggested .gitignore entries: ${res.gitignoreAdvice.join(', ')}`
          : `Skipped existing files (use --force to overwrite): ${res.skippedFiles.join(', ')}`)
      }
      return res.ok ? 0 : 1
    }

    if (cmd === 'doctor') {
      assertAllowedFlags(values, ['strict'])
      if (positionals.length !== 1) throw Error('Usage: aiqa doctor [--strict]')
      const report = runExternalDoctor(projectDir, { configPath, strict: Boolean(values.strict) })
      if (wantsJson) stdout(withSchema(report as unknown as Record<string, unknown>))
      else stdout(formatExternalDoctorText(report))
      return report.ok ? 0 : 1
    }

    if (cmd === 'baseline') {
      if (sub === 'freeze') {
        assertAllowedFlags(values, ['note'])
        if (positionals.length !== 2) throw Error('Usage: aiqa baseline freeze [--note <text>]')
        const { config } = loadExternalConfig(projectDir, configPath)
        const res = freezeBaseline(projectDir, config, {
          note: typeof values.note === 'string' ? values.note : undefined
        })
        if (wantsJson) stdout(withSchema(res))
        else stdout(res.ok ? `Frozen ${res.acceptanceId}/${res.acceptanceVersion} (${res.bundleHash})` : 'Baseline freeze rejected due to version conflict')
        return res.ok ? 0 : 1
      }
      if (sub === 'verify') {
        assertAllowedFlags(values, [])
        if (positionals.length !== 2) throw Error('Usage: aiqa baseline verify')
        const { config } = loadExternalConfig(projectDir, configPath)
        const res = verifyBaseline(projectDir, config)
        if (wantsJson) stdout(withSchema(res))
        else {
          stdout(res.ok
            ? `Baseline OK (${res.bundleHash})`
            : `Baseline DRIFT: added=[${res.added.join(',')}] removed=[${res.removed.join(',')}] modified=[${res.modified.join(',')}]`)
        }
        return res.ok ? 0 : 1
      }
      throw Error('Usage: aiqa baseline <freeze|verify>')
    }

    if (cmd === 'run') {
      assertAllowedFlags(values, ['delivery', 'phase', 'target', 'case', 'allow-non-loopback'])
      if (positionals.length !== 1 || typeof values.delivery !== 'string') {
        throw Error('Usage: aiqa run --delivery <id> [--phase A|B|single] [--target <id>] [--case <glob>] [--allow-non-loopback]')
      }
      const phase = values.phase as 'A' | 'B' | 'single' | undefined
      if (phase !== undefined && !['A', 'B', 'single'].includes(phase)) {
        throw Error('Invalid --phase; expected A, B, or single')
      }
      const res = await runExternalDelivery(projectDir, {
        deliveryId: values.delivery,
        phase,
        configPath,
        targetId: typeof values.target === 'string' ? values.target : undefined,
        caseGlob: typeof values.case === 'string' ? values.case : undefined,
        allowNonLoopback: Boolean(values['allow-non-loopback'])
      })
      if (wantsJson) stdout(withSchema(res as unknown as Record<string, unknown>))
      else stdout(`${res.deliveryId}/${res.runId} (${res.phase}) exit=${res.exitCode}${res.error ? `: ${res.error}` : ''}`)
      return res.exitCode
    }

    if (cmd === 'triage') {
      assertAllowedFlags(values, ['expect'])
      if (positionals.length !== 2) throw Error('Usage: aiqa triage <runDir> [--expect <CATEGORY>]')
      const expectCat = typeof values.expect === 'string' ? values.expect : undefined
      if (expectCat !== undefined && !(TRIAGE_CATEGORIES as readonly string[]).includes(expectCat)) {
        throw Error(`Invalid --expect category: ${expectCat}`)
      }
      let config
      try { config = loadExternalConfig(projectDir, configPath).config } catch { config = undefined }
      const res = triageExternalRun(projectDir, positionals[1], config)
      if (wantsJson) stdout(withSchema(res as unknown as Record<string, unknown>))
      else stdout(formatExternalTriageText(res))
      if (expectCat && expectCat !== res.category) return 1
      return 0
    }

    if (cmd === 'heal-check') {
      assertAllowedFlags(values, ['diff'])
      if (positionals.length !== 3) throw Error('Usage: aiqa heal-check <baselineCase> <candidateCase> [--diff]')
      const { config } = loadExternalConfig(projectDir, configPath)
      const basePath = assertSafeSubpath(projectDir, positionals[1])
      const candPath = assertSafeSubpath(projectDir, positionals[2])
      const res = checkExternalHealGuardFiles(basePath, candPath, config)
      if (wantsJson) stdout(withSchema(res as unknown as Record<string, unknown>))
      else {
        const lines = [
          res.allowed ? 'ALLOW' : 'BLOCK',
          ...res.violations.map(v => `${v.rule}:${v.line} ${v.message}`),
          ...(res.requiresBaselineReview ? ['需人工独立复审并重跑 A/B'] : []),
          ...(values.diff ? [res.diff] : [])
        ]
        stdout(lines.join('\n'))
      }
      return res.allowed ? 0 : 1
    }

    if (cmd === 'defect') {
      assertAllowedFlags(values, ['out'])
      if (positionals.length !== 2) throw Error('Usage: aiqa defect <runDir> [--out <path>]')
      const outPath = typeof values.out === 'string' ? path.resolve(projectDir, values.out) : undefined
      const res = generateExternalDefect(projectDir, positionals[1], { outPath, configPath })
      if (wantsJson) stdout(withSchema(res as unknown as Record<string, unknown>))
      else stdout(res.outputPath ?? res.refusalReason ?? 'Defect refused')
      return res.ok ? 0 : 1
    }

    if (cmd === 'regress') {
      assertAllowedFlags(values, ['delivery', 'no-history', 'allow-non-loopback'])
      if (positionals.length !== 1 || typeof values.delivery !== 'string') {
        throw Error('Usage: aiqa regress --delivery <id> [--no-history] [--allow-non-loopback]')
      }
      const res = await runExternalRegression(projectDir, values.delivery, {
        configPath,
        noHistory: Boolean(values['no-history']),
        allowNonLoopback: Boolean(values['allow-non-loopback'])
      })
      if (wantsJson) stdout(withSchema(res as unknown as Record<string, unknown>))
      else stdout(JSON.stringify(res, null, 2))
      return res.exitCode
    }

    if (cmd === 'review') {
      assertAllowedFlags(values, ['delivery', 'candidate', 'baseline-case', 'skip-negative', 'out'])
      if (positionals.length !== 1 || typeof values.delivery !== 'string') {
        throw Error('Usage: aiqa review --delivery <id> [--candidate <file>] [--baseline-case <file>] [--skip-negative] [--out <path>]')
      }
      const outPath = typeof values.out === 'string' ? path.resolve(projectDir, values.out) : undefined
      if (outPath) guardImmutableOutputPath(outPath)
      const baselineCase = typeof values['baseline-case'] === 'string'
        ? assertSafeSubpath(projectDir, values['baseline-case'])
        : undefined
      const report = runExternalReview(projectDir, values.delivery, {
        configPath,
        candidate: typeof values.candidate === 'string' ? values.candidate : undefined,
        baselineCase,
        skipNegative: Boolean(values['skip-negative'])
      })
      const rendered = wantsJson
        ? withSchema(report as unknown as Record<string, unknown>)
        : formatExternalReviewMarkdown(report)
      if (outPath) writeExclusive(outPath, rendered + (wantsJson ? '\n' : ''))
      stdout(rendered)
      return report.verdict === 'READY_FOR_INDEPENDENT_REVIEW' ? 0 : 1
    }

    if (cmd === 'report') {
      assertAllowedFlags(values, ['delivery', 'out'])
      if (positionals.length !== 1 || typeof values.delivery !== 'string') {
        throw Error('Usage: aiqa report --delivery <id> [--out <path>]')
      }
      const outPath = typeof values.out === 'string' ? path.resolve(projectDir, values.out) : undefined
      const res = generateExternalReport(projectDir, values.delivery, { outPath, configPath })
      if (wantsJson) stdout(withSchema(res as unknown as Record<string, unknown>))
      else stdout(`${res.outputPath} (${res.mode})${res.ok ? '' : ` BLOCKED: ${res.issues.join('; ')}`}`)
      return res.ok ? 0 : 1
    }

    if (cmd === 'history') {
      assertAllowedFlags(values, ['stdout-only'])
      if (positionals.length !== 1) throw Error('Usage: aiqa history [--stdout-only]')
      const index = values['stdout-only']
        ? buildExternalHistoryIndex(projectDir, { configPath })
        : writeExternalHistoryFiles(projectDir, { configPath }).index
      if (wantsJson) stdout(withSchema(index as unknown as Record<string, unknown>))
      else stdout(renderExternalHistoryMarkdown(index))
      return 0
    }

    if (cmd === 'skills') {
      if (sub === 'list') {
        assertAllowedFlags(values, [])
        if (positionals.length !== 2) throw Error('Usage: aiqa skills list')
        const res = listPackagedSkills()
        if (wantsJson) stdout(withSchema(res))
        else {
          stdout(`AIQA skills (engine ${res.engineVersion})`)
          for (const item of res.items) stdout(`- [${item.kind}] ${item.name} (${item.relativePath})`)
        }
        return 0
      }
      if (sub === 'install') {
        assertAllowedFlags(values, ['agent', 'dest', 'force'])
        if (positionals.length !== 2) throw Error('Usage: aiqa skills install [--agent ...] [--dest <path>] [--force]')
        const agent = values.agent as 'claude' | 'codex' | 'cursor' | 'generic' | undefined
        if (agent !== undefined && !['claude', 'codex', 'cursor', 'generic'].includes(agent)) {
          throw Error('Invalid --agent; expected claude, codex, cursor, or generic')
        }
        const res = installProjectSkills(projectDir, {
          agent,
          dest: typeof values.dest === 'string' ? values.dest : undefined,
          force: Boolean(values.force)
        })
        if (wantsJson) stdout(withSchema(res))
        else stdout(res.ok ? `Installed skills to ${res.destination}` : `Conflicts detected: ${res.conflicts.join(', ')}`)
        return res.ok ? 0 : 1
      }
      throw Error('Usage: aiqa skills <list|install>')
    }

    throw Error(`Unknown command: ${cmd}`)
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      return emitError(error.message, 2)
    }
    if (isIoError(error)) {
      return emitError(error instanceof Error ? error.message : String(error), 3)
    }
    const msg = error instanceof Error ? error.message : String(error)
    return emitError(msg, 2)
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const code = await runCli(process.argv.slice(2))
  process.exit(code)
}
