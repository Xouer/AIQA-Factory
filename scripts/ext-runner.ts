import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { loadExternalConfig, type ExternalConfig } from './ext-config.ts'
import { verifyBaseline, type ExternalBaseline } from './ext-baseline.ts'
import { assertSafeSubpath, buildIsolatedEnv, isValidId, readJsonSafe, redactText, validateTargetUrl, writeExclusive } from './ext-safety.ts'
import { archiveExternalRun, inspectExternalRun, type ExternalManifest } from './ext-evidence.ts'
import { assertCommand, extractValue, runVerifier, runAndroidCommandAdapter } from './ext-verifier.ts'
import { launchExternalBrowser } from './ext-browser.ts'
import { createBudget } from './ext-runtime.ts'
import { hash } from './evidence.ts'

const engineRoot = path.dirname(import.meta.dirname)
type Phase = ExternalManifest['phase']
type Env = Record<string,string | undefined>
type CaseContext = {
  projectDir: string; runDir: string; scratchDir: string; configPath: string; config: ExternalConfig
  phase: Phase; env: Record<string,string>; args: string[]; timeoutMs: number
}
export interface RunnerDeps {
  launchBrowser?: typeof launchExternalBrowser; spawn?: typeof spawn; runVerifier?: typeof runVerifier
  runCaseRunner?: (ctx: CaseContext) => Promise<number | { exitCode: number }>
  fetchImpl?: typeof fetch
}
export interface ExternalRunResult {
  schemaVersion: '1.0'; ok: boolean; deliveryId: string; phase: Phase; runId: string; runDir: string
  verifyMode?: ExternalManifest['verifyMode']; exitCode: number; lifecycle?: Record<string,any>; error?: string
}

function manage(child: ReturnType<typeof spawn>) {
  let closed = false
  const done = new Promise<number>(resolve => {
    const finish = (code: number | null) => { closed = true; resolve(code ?? 3) }
    child.once('error', () => finish(3)).once('close', finish)
  })
  async function stop(timeoutMs = 5000) {
    if (!closed) child.kill()
    await Promise.race([done, wait(timeoutMs, null, {ref:false})])
    if (!closed) child.kill('SIGKILL')
    await Promise.race([done, wait(2000, null, {ref:false})])
    if (!closed) throw Error('Child cleanup timeout')
  }
  return { done, stop, closed: () => closed }
}
async function invoke(ctx: CaseContext, start: typeof spawn) {
  const proc = manage(start(process.execPath,ctx.args,{ cwd:ctx.projectDir,env:ctx.env,shell:false,windowsHide:true,stdio:'ignore' }))
  const code = await Promise.race([proc.done, wait(ctx.timeoutMs, null, {ref:false})])
  if (code === null) { await proc.stop(); throw Error('Case runner timeout') }
  return code
}

// e2e treats the config directory as the collection root. Stage only locked cases,
// never a glob that could also execute other files from the external project.
function stageCases(project: string, dir: string, cases: Record<string,string>, config: ExternalConfig, glob?: string) {
  const tests: string[] = []
  for (const [name,digest] of Object.entries(cases)) {
    const source = assertSafeSubpath(project,name)
    const relative = path.relative(path.resolve(project,config.cases.dir),source).replaceAll('\\','/')
    if (glob && !path.matchesGlob(relative,glob) && !path.matchesGlob(name,glob)) continue
    const file = `cases/${relative}`
    const destination = assertSafeSubpath(dir,file,{allowMissing:true})
    writeExclusive(destination,fs.readFileSync(source,'utf8'))
    if (hash(destination) !== digest) throw Error('Case drift while staging')
    tests.push(file)
  }
  if (!tests.length) throw Error('No matching locked cases')
  const cfg = path.join(dir,'e2e.config.mjs')
  const settings = { tests,workers:1,retries:0,actionTimeout:config.budgets.actionTimeoutMs,assertionTimeout:config.budgets.assertionTimeoutMs }
  writeExclusive(cfg, `import { web } from '@e2e-dev/web'\nexport default { ...${JSON.stringify(settings)},
    targets: [{engine:web({connect:{cdpEndpoint:()=>process.env.AIQA_CDP}}),app:{url:process.env.AIQA_URL}}] }\n`)
  return cfg
}

export async function runExternalDelivery(projectDir: string, options: {
  deliveryId: string; phase?: Phase; configPath?: string; targetId?: string; caseGlob?: string
  allowNonLoopback?: boolean; env?: Env; deps?: RunnerDeps
}): Promise<ExternalRunResult> {
  projectDir = path.resolve(projectDir)
  const { deliveryId, phase = 'single', deps = {}, env = process.env } = options
  const runId = randomUUID(), start = deps.spawn ?? spawn
  const result: ExternalRunResult = { schemaVersion:'1.0',ok:false,deliveryId,phase,runId,runDir:'',exitCode:2 }
  const fail = (exitCode: number, error: unknown) => Object.assign(result,{exitCode,error:redactText(String(error))})
  const safe = (file: string) => assertSafeSubpath(projectDir,file,{allowMissing:true})
  let lock = ''
  try {
    if (!isValidId(deliveryId,'delivery') || !['A','B','single'].includes(phase)) return fail(2,'Invalid delivery or phase')
    const { config } = loadExternalConfig(projectDir,options.configPath)
    result.verifyMode = config.verify.mode
    const baseline = verifyBaseline(projectDir,config)
    if (!baseline.ok) return fail(1,'Baseline drift')
    const { cases } = readJsonSafe<ExternalBaseline>(baseline.baselinePath)
    const deny = config.verify.postgres ? [config.verify.postgres.connectionEnvVar] : []
    const isolated = buildIsolatedEnv(env,[],deny)
    if (config.security.requireCleanGit) {
      const git = spawnSync('git',['--no-optional-locks','status','--porcelain'],{cwd:projectDir,env:isolated,encoding:'utf8',timeout:5000})
      if (git.status !== 0 || git.stdout.trim()) return fail(1,'A clean Git worktree is required')
    }
    const targets = config.targets.filter(t => t.enabled && (!options.targetId || options.targetId === t.id))
    if (!targets.length) return fail(2,'Target unavailable')
    const web = targets.find(t => t.type === 'web'), api = config.targets.find(t => t.enabled && t.type === 'api')
    const server = config.server?.enabled ? config.server : undefined
    const urls = [...targets.map(t => t.baseUrl),server?.baseUrl,server?.healthCheck?.url]
    if (config.verify.mode === 'api-only') urls.push(new URL(config.verify.apiOnly!.url,api?.baseUrl).href)
    for (const url of urls) if (url) {
      const policy = validateTargetUrl(url,config.security,options.allowNonLoopback)
      if (!policy.ok) return fail(1,policy.reason)
    }
    if (server?.startCommand) assertCommand(server.startCommand[0],server.startCommand.slice(1))
    const glob = options.caseGlob?.replaceAll('\\','/')
    if (glob && (glob.includes('..') || path.isAbsolute(glob) || !Object.keys(cases).some(name =>
      path.matchesGlob(name,glob) || path.matchesGlob(path.relative(config.cases.dir,name).replaceAll('\\','/'),glob)))) return fail(2,'Invalid or unmatched case glob')
    const deliveryDir = safe(`.aiqa/artifacts/${deliveryId}`)
    const marker = safe(`.aiqa/local/${deliveryId}.lock`)
    writeExclusive(marker, runId)
    lock = marker
    const entries = fs.existsSync(deliveryDir) ? fs.readdirSync(deliveryDir,{withFileTypes:true}) : []
    const runs = entries.filter(e => e.isDirectory() || e.isSymbolicLink())
    let parent: ExternalManifest['parent'] = null
    if (phase === 'A' && entries.length) return fail(2,'A requires empty delivery')
    if (phase === 'B') {
      if (runs.length !== 1 || !isValidId(runs[0].name,'run')) return fail(2,'B requires one sealed A')
      const a = inspectExternalRun(path.join(deliveryDir,runs[0].name))
      if (a.problems.length || a.manifest.phase !== 'A' || a.manifest.baselineHash !== baseline.bundleHash ||
          a.lifecycle.cleanup !== 'complete' || a.lifecycle.runId !== a.manifest.runId || !(Date.parse(a.lifecycle.finishedAt) <= Date.now())) return fail(2,'A incomplete or inconsistent')
      parent = {runId:a.manifest.runId,manifest:a.manifestHash,lifecycle:a.lifecycleHash}
    }
    result.exitCode = 3
    const runDir = safe(path.join(deliveryDir,runId)), scratchDir = safe(`.aiqa/local/run-${runId}`)
    fs.mkdirSync(deliveryDir,{recursive:true}); fs.mkdirSync(runDir)
    result.runDir = runDir
    const startedAt = new Date().toISOString(), budget = createBudget(config.budgets.runTimeoutMs)
    const errors: string[] = [], notices: string[] = []
    const lifecycle = {runId,environment:'failed',server:'not-managed',browser:'not-started',verifier:'skipped',cleanup:'complete',errors,notices,injected:false,manifest:'',exitCode:3,finishedAt:''}
    let service: ReturnType<typeof manage> | undefined, browser: Awaited<ReturnType<typeof launchExternalBrowser>> | undefined
    let scratchCreated = false, code = 3
    const record = (e: unknown) => { errors.push(redactText(String(e))); code = 3 }
    try {
      fs.mkdirSync(scratchDir); scratchCreated = true
      if (server?.startCommand) {
        lifecycle.server = 'failed'
        service = manage(start(server.startCommand[0],server.startCommand.slice(1),{
          cwd:assertSafeSubpath(projectDir,server.cwd ?? '.'),env:buildIsolatedEnv(env,server.envAllowlist,deny),shell:false,stdio:'ignore',windowsHide:true
        }))
      }
      if (server && (service || server.healthCheck)) {
        const health = server.healthCheck, ready = createBudget(Math.min(health?.timeoutMs ?? 10000,budget.assertWithin()))
        for (;;) {
          if (service?.closed()) throw Error('Server exited')
          const signal = AbortSignal.timeout(ready.assertWithin('health check'))
          const response = await (deps.fetchImpl ?? fetch)(health?.url ?? server.baseUrl,{redirect:'error',signal}).catch(() => null)
          await response?.body?.cancel()
          if (response?.status === (health?.expectedStatus ?? 200)) break
          await wait(Math.min(health?.intervalMs ?? 200,ready.assertWithin('health check')))
        }
      }
      if (web) {
        lifecycle.browser = 'failed'
        const allowedHosts = config.security.allowedHosts.filter(h => validateTargetUrl(`http://${h === '::1' ? '[::1]' : h}`,config.security,options.allowNonLoopback).ok)
        browser = await (deps.launchBrowser ?? launchExternalBrowser)(scratchDir,{
          chromePath:web.chromePath ?? env.AIQA_CHROME_PATH,headless:web.headless,allowedHosts,env:buildIsolatedEnv(env,['LOCALAPPDATA','ProgramFiles','ProgramFiles(x86)'],deny)
        })
      }
      lifecycle.environment = 'ready'
      code = 0
      for (const target of targets.filter(t => t.type === 'android')) {
        const android = await runAndroidCommandAdapter(target,runDir,{projectDir,env:isolated,spawnImpl:start})
        notices.push(android.notice)
        if (!android.ok) throw Error(android.error)
      }
      if (web || deps.runCaseRunner) {
        const configPath = stageCases(projectDir,scratchDir,cases,config,glob)
        const context = path.join(scratchDir,'context.json')
        const baseUrl = web?.baseUrl ?? api?.baseUrl
        writeExclusive(context,JSON.stringify({ projectDir,runDir,deliveryId,runId,phase,baseUrl,apiBaseUrl:api?.baseUrl,budgets:config.budgets,config }))
        const childEnv = { ...isolated,AIQA_RUN_DIR:runDir,AIQA_URL:baseUrl ?? '',AIQA_CDP:browser?.endpoint ?? '',AIQA_EXT_CONTEXT:context,
          AIQA_ENGINE_ROOT:engineRoot,NODE_OPTIONS:`--import=${pathToFileURL(path.join(engineRoot,'scripts/ext-resolve-hook.ts')).href}` }
        const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('e2e')),'cli/bin.js')
        const native = path.join(scratchDir,'native')
        const args = [cli,'run','--config',configPath,'--no-cache','--output',native]
        const ctx = {projectDir,runDir,scratchDir,configPath,config,phase,env:childEnv,args,timeoutMs:budget.assertWithin('cases')}
        const outcome = deps.runCaseRunner ? await deps.runCaseRunner(ctx) : await invoke(ctx,start)
        // e2e also confines --output to the config root; move the completed tree before sealing.
        if (fs.existsSync(safe(native))) {
          const destination = safe(path.join(runDir,'native'))
          if (fs.existsSync(destination)) throw Error('Duplicate native directory')
          fs.renameSync(native,destination)
        }
        code = typeof outcome === 'number' ? outcome : outcome.exitCode
        if (![0,1].includes(code)) throw Error('Case runner infrastructure failure')
        if (!deps.runCaseRunner && !fs.existsSync(safe(path.join(runDir,'native/report.json')))) throw Error('Missing native report')
      }
      if (service?.closed()) throw Error('Server stopped during run')
      const read = (name: string) => {
        const file = safe(path.join(runDir,`${name}.json`))
        return fs.existsSync(file) ? readJsonSafe<Record<string,any>>(file) : undefined
      }
      const page = read('page'), pageCheck = config.checkpoints.assertions.find(a => a.source === 'page' && a.persistenceCritical)
      const observedFromReload = pageCheck ? extractValue(page,pageCheck.jsonPath) : page?.reopened
      lifecycle.verifier = 'failed'
      budget.assertWithin('verification')
      const verified = await (deps.runVerifier ?? runVerifier)(config,{env,projectDir,allowNonLoopbackFlag:options.allowNonLoopback,
        spawnImpl:start,fetchImpl:deps.fetchImpl,observedFromReload})
      if (config.verify.mode === 'reload' && page?.elapsedMs !== undefined) verified.elapsedMs = page.elapsedMs
      writeExclusive(path.join(runDir,'verify.json'),JSON.stringify(verified,null,2))
      if (!verified.ok && !(code === 1 && verified.mode === 'reload' && observedFromReload === undefined)) throw Error('Verification failed')
      lifecycle.verifier = verified.ok ? 'ready' : 'skipped'
      const sources = {page,api:read('api'),verify:verified}
      if (read('timeout') || (web && !page) || page?.elapsedMs > config.budgets.reopenTimeoutMs || verified.elapsedMs > config.budgets.reopenTimeoutMs ||
          config.checkpoints.assertions.some(a => extractValue(sources[a.source],a.jsonPath) !== a.expected)) code = 1
      budget.assertWithin('archive')
    } catch (error) { record(error) }
    try {
      archiveExternalRun({runDir,phase,parent,baselineHash:baseline.bundleHash,config,startedAt,exitCode:code})
      lifecycle.manifest = hash(safe(path.join(runDir,'manifest.json')))
    } catch (error) { record(error) }
    async function cleanup(fn: () => Promise<void>) {
      try { await fn() } catch (error) { lifecycle.cleanup = 'failed'; record(error) }
    }
    if (browser) await cleanup(async () => { await browser!.stop(); lifecycle.browser = 'stopped' })
    if (service) await cleanup(async () => { await service!.stop(server?.stopTimeoutMs); lifecycle.server = 'stopped' })
    if (scratchCreated) await cleanup(async () => { fs.rmSync(safe(scratchDir),{recursive:true,force:true,maxRetries:3}) })
    lifecycle.exitCode = code; lifecycle.finishedAt = new Date().toISOString()
    writeExclusive(path.join(runDir,'lifecycle.json'),JSON.stringify(lifecycle,null,2))
    return Object.assign(result,{exitCode:code,ok:code === 0,lifecycle,...(errors.length && {error:errors.join('; ')})})
  } catch (error) {
    const io = error && typeof error === 'object' && 'code' in error && ['EACCES','EIO','ENOSPC','EROFS','EPERM'].includes(String(error.code))
    return fail(io ? 3 : result.exitCode,error)
  }
  finally {
    if (lock) try { fs.unlinkSync(safe(lock)) } catch (error) { result.ok = false; fail(3,error) }
  }
}
