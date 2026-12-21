import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {acceptance, baseline, inspect, validate} from './evidence.ts'

export const TRIAGE_CATEGORIES = [
  'EVIDENCE_MISSING_OR_TAMPERED', 'ENV_FAILURE', 'CLEANUP_FAILURE', 'TIMEOUT',
  'NO_TESTS_OR_SKIPPED', 'BUSINESS_PERSISTENCE_DEFECT', 'PASSED',
  'SCRIPT_OR_LOCATOR_ERROR', 'UNKNOWN'
] as const
type Category = typeof TRIAGE_CATEGORIES[number]
export const deliveryPattern = /^[a-z][a-z0-9_-]{0,30}$/
export const runPattern = /^[a-f0-9-]{36}$/
export const slash = (s: string) => s.replaceAll('\\', '/')
export class UnsafeEvidencePath extends Error {}
export function assertSafeDirectory(dir:string) {
  const absolute=path.resolve(dir), root=path.parse(absolute).root
  let current=root
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,part)
    const stat=fs.lstatSync(current)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UnsafeEvidencePath('Unsafe evidence directory or junction')
  }
}

// Validate before calling the frozen inspector: it would otherwise follow links while hashing.
export function assertSafeEvidenceTree(dir:string) {
  assertSafeDirectory(dir)
  const root=fs.realpathSync.native(dir)
  function check(relative:string, directory=false) {
    if (!/^[\w.-]+(\/[\w.-]+)*$/.test(relative) || relative.includes('..')) throw Error('Invalid manifest path')
    const parts=relative.split('/')
    let current=dir
    for (const [index,part] of parts.entries()) {
      current=path.join(current,part)
      const stat=fs.lstatSync(current)
      const folder=directory || index<parts.length-1
      if (stat.isSymbolicLink() || !(folder?stat.isDirectory():stat.isFile())) throw Error('Unsafe evidence file or junction')
      const rel=path.relative(root,fs.realpathSync.native(current))
      if (!rel || path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep)) throw Error('Evidence outside run')
    }
  }
  check('manifest.json');check('lifecycle.json')
  if (fs.lstatSync(path.join(dir,'native'),{throwIfNoEntry:false})) check('native',true)
  if (fs.lstatSync(path.join(dir,'timeout.json'),{throwIfNoEntry:false})) check('timeout.json')
  const m=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'))
  if (!m.files || typeof m.files!=='object' || Array.isArray(m.files)) throw Error('Invalid manifest.files')
  for (const file of Object.keys(m.files)) check(file)
}
export function inspectSafe(dir:string) {
  assertSafeEvidenceTree(dir)
  const round=inspect(dir)
  const {manifest:m,lifecycle:l}=round
  if (typeof m.startedAt!=='string' || typeof m.endedAt!=='string' || typeof l?.finishedAt!=='string' ||
      !['A','B'].includes(m.appVersion) || !Number.isInteger(m.delayMs) || typeof l.cleanup!=='string' ||
      !(m.exitCode===null || Number.isInteger(m.exitCode)) || typeof m.source?.caseHash!=='string' ||
      m.runId!==path.basename(dir) || m.deliveryId!==path.basename(path.dirname(dir))) throw Error('Invalid evidence metadata')
  return round
}
export function deliveryDir(delivery: string, root = 'artifacts') {
  if (!delivery || !deliveryPattern.test(delivery)) throw Error('Invalid delivery')
  const dir = slash(path.join(root, delivery))
  assertSafeDirectory(dir)
  return dir
}
export function runIds(dir: string) {
  assertSafeDirectory(dir)
  return fs.readdirSync(dir, {withFileTypes:true}).filter(e => (e.isDirectory() || e.isSymbolicLink()) && runPattern.test(e.name)).map(e => e.name).sort()
}

// Guard both lexical and resolved ancestors (including junctions). Writers also use exclusive creation.
export function guardOutput(file: string) {
  const parent = path.dirname(path.resolve(file))
  for (const dir of [parent, fs.realpathSync.native(parent)]) {
    if (slash(dir).split('/').some(part => runPattern.test(part.toLowerCase()))) throw Error('Immutable run directory')
  }
}
export function cliError(e: unknown, code = 2) {
  const error = e instanceof Error ? e.message : String(e)
  if (process.argv.includes('--json')) console.log(JSON.stringify({schemaVersion:'1.0',ok:false,error}))
  else console.error(error)
  process.exitCode = code
}
const actions: Record<Category,string> = {
  EVIDENCE_MISSING_OR_TAMPERED:'保留原件；新建交付重新采集同期证据。',
  ENV_FAILURE:'检查运行环境、隔离权限及 42501 越权探针。',
  CLEANUP_FAILURE:'检查 lifecycle 与残留资源，确认停止后再清理。',
  TIMEOUT:'检查重开响应与加载时序，不得放宽 5000ms 预算。',
  NO_TESTS_OR_SKIPPED:'检查用例发现、筛选和跳过状态后重跑。',
  BUSINESS_PERSISTENCE_DEFECT:'生成业务缺陷交接单。', PASSED:'提交配对证据供独立审核。',
  SCRIPT_OR_LOCATOR_ERROR:'人工排查脚本、断言及运行错误，不得弱化预期。', UNKNOWN:'人工核查原生报告与生命周期。'
}
export type TriageResult = ReturnType<typeof triageRun>
export function triageRun(input: string) {
  let runDir = slash(path.normalize(input)).replace(/\/$/, '')
  if (runDir.split('/').length === 2 && !path.isAbsolute(runDir)) runDir = 'artifacts/' + runDir
  const runId = path.basename(runDir), deliveryId = path.basename(path.dirname(runDir))
  if (!runPattern.test(runId) || !deliveryPattern.test(deliveryId)) throw Error('Invalid run directory')
  let round: ReturnType<typeof inspect>
  let manifestValid = false, lifecycleValid = false
  let m, life, run, page, data = {}, screenshots: string[] = []
  function result(category: Category, reason: string, selfHealable = false) {
    const handoffEligible = category === 'BUSINESS_PERSISTENCE_DEFECT'
    const nextAction = handoffEligible ? `node scripts/defect.ts "${runDir}"` : selfHealable ?
      '仅修复定位器或条件等待，执行 scripts/heal-guard.ts，经人工复核后重跑 A/B。' : actions[category]
    return {schemaVersion:'1.0',runDir,deliveryId,runId,appVersion:m?.appVersion ?? null,category,selfHealable,handoffEligible,
      reasons:[reason],evidence:{manifestValid,lifecycleValid,exitCode:run?.exitCode ?? m?.exitCode ?? null,
        elapsedMs:Number.isFinite(page?.elapsedMs) && page.elapsedMs>=0 ? page.elapsedMs : null,checkpoints:{initial:data['initial.json']?.state ?? null,
          postHttp:data['post.json']?.http ?? null,toast:data['toast.json']?.text ?? null,page:page?.state ?? null,
          query:data['query.json']?.state ?? null,database:data['db.json']?.[0]?.state ?? null},screenshots},nextAction}
  }
  const missing = (why: string) => result('EVIDENCE_MISSING_OR_TAMPERED',why)
  try { assertSafeDirectory(runDir) } catch(e) {
    if (e instanceof UnsafeEvidencePath) return missing('运行路径含链接或非目录')
    throw e // A nonexistent CLI target is not a damaged run.
  }
  try { round = inspectSafe(runDir) } catch { return missing('清单或生命周期损坏、证据缺失或路径含链接/非普通文件') }
  m = round.manifest; life = round.lifecycle; data = round.data
  page = data['page.json']; run = data['native/report.json']?.run
  screenshots = round.links.filter(p => p.endsWith('.png'))
  if (round.problems.length) return missing(round.problems.join('; '))
  if (m.origin !== 'live' || m.source?.caseHash !== baseline || m.source?.specHash !== acceptance ||
      !['A','B'].includes(m.appVersion) || !m.files || typeof m.files!=='object' || Array.isArray(m.files)) return missing('来源、版本或基准摘要异常')
  if (life?.runId !== runId || !Array.isArray(life.errors)) return missing('lifecycle.json 损坏')
  if (life.environment === 'ready' && (!run || m.native !== 'native/report.json')) return missing('缺少 native/report.json')
  manifestValid = true
  if (!life.errors.every(x=>typeof x==='string')) return missing('lifecycle.errors 格式异常')
  const stages = life.errors.join(' ')
  if (life.environment !== 'ready' || life.injected === true || /postgres|server|chrome|runner|pair|42501/i.test(stages) ||
      ![0,1,2].includes(run?.exitCode) || ![0,1,2].includes(m.exitCode)) return result('ENV_FAILURE','环境或原生退出码异常')
  if (!Array.isArray(run.errors)) return missing('run.errors 必须是数组')
  if (run.errors.length!==0) return result('ENV_FAILURE','run.errors 非空')
  const results=run.results
  if (!Array.isArray(results) || results.length>1) return missing('run.results 必须是单例数组')
  if (results.some(t=>!Array.isArray(t?.attempts))) return missing('test.attempts 必须是数组')
  const attempts=results.flatMap(t=>t.attempts)
  for (const attempt of attempts) {
    if (!Array.isArray(attempt?.steps) || !Array.isArray(attempt.artifacts) || !Array.isArray(attempt.secondaryErrors))
      return missing('attempt.steps、artifacts 和 secondaryErrors 必须是数组')
  }
  const items = [run,...results,...attempts]
  const errors = [...items.map(x=>x.error),...attempts.flatMap(a=>a.secondaryErrors)].filter(Boolean)
  const messages = errors.flatMap(e=>[e.code,e.message,e]).filter(x=>typeof x==='string').join(' ')
  if (/\b42501\b/.test(messages)) return result('ENV_FAILURE','原生权限异常 42501')
  if (life.cleanup !== 'complete' || life.database !== 'stopped' || /resource-stop|scratch-removal|archive/.test(stages) || attempts.some(a => a?.cleanup !== 'complete'))
    return result('CLEANUP_FAILURE',`清理未完成：${stages || life.cleanup}`)
  if (![0,1,2].includes(life.exitCode)) return result('ENV_FAILURE','lifecycle.exitCode 异常')
  lifecycleValid = !life.errors.length && life.injected === false && life.exitCode === m.exitCode
  if (fs.existsSync(`${runDir}/timeout.json`) || (Number.isFinite(page?.elapsedMs) && page.elapsedMs>5000) || /timeout|timed out/i.test(messages)) return result('TIMEOUT','重开或原生等待超时')
  if (page!=null && (!Number.isFinite(page.elapsedMs) || page.elapsedMs<0)) return missing('page.elapsedMs 必须是有限非负数字')
  if (run.summary?.executed === 0 || results.length===0 || run.exitCode === 2 ||
      items.some(x => ['skipped','interrupted'].includes(x?.status))) return result('NO_TESTS_OR_SKIPPED','零例、跳过或中断')
  for (const key of ['flaky','skipped','interrupted']) {
    if (run.summary?.[key]!==0) return result('NO_TESTS_OR_SKIPPED',`run.summary.${key} 不为 0`)
  }
  const locatorFailure = run.exitCode===1 && errors.length===1 && !/ASSERTION_FAILED|persistence/i.test(messages) &&
    /locator|element.*not[ _-]found|no such element|wait[ _-]?for|condition.*wait|getBy(?:Role|Text|TestId|Label)/i.test(messages)
  for (const test of results) {
    if (test.selected!==true || test.repeat!==0) return missing('test.selected 必须为 true 且 repeat 必须为 0')
    if (test.error!=null) return result('SCRIPT_OR_LOCATOR_ERROR','test.error 非空')
    if (test.attempts.length!==1) return missing('test.attempts.length 不为 1')
    const attempt=test.attempts[0]
    for (const [name,item] of [['test',test],['attempt',attempt]]) {
      for (const key of ['skip','skipped','expectedFailure']) {
        if (item?.[key]!==undefined && item[key]!==false) return result('NO_TESTS_OR_SKIPPED',`${name}.${key} 异常`)
      }
    }
    if (attempt.index!==0) return missing('attempt.index 不为 0')
    if (attempt.secondaryErrors.length!==0) return result('SCRIPT_OR_LOCATOR_ERROR','attempt.secondaryErrors 非空')
    const bad=attempt.steps.findIndex(s=>s?.status!=='passed' || s.error!=null)
    if (bad>=0) return result('SCRIPT_OR_LOCATOR_ERROR',`step[${bad}].status 非 passed 或存在 step.error`,locatorFailure)
  }
  // Delegate exact assertion text, step binding, timing, actor and all checkpoints to the locked verifier.
  if (Number.isFinite(page?.elapsedMs)) {
    try {
      validate(round,m.appVersion)
      return run.exitCode === 1 ? result('BUSINESS_PERSISTENCE_DEFECT','ASSERTION_FAILED: ORD-001 persistence (page/query/database DRAFT ≠ SUBMITTED)') :
        result('PASSED','原生步骤及截图完整，页面、GET 与只读数据库均为 SUBMITTED')
    } catch { /* A partial match is never sufficient for handoff. */ }
  }
  if (run.exitCode === 1 && errors.length) {
    return result('SCRIPT_OR_LOCATOR_ERROR',messages,locatorFailure)
  }
  return result('UNKNOWN','未满足完整成功或业务失败证据链')
}
export function formatTriageText(r: TriageResult): string {
  return `${r.deliveryId}/${r.runId} ${r.appVersion ?? '-'} ${r.category}\n${r.reasons.join('; ')}\n${r.nextAction}`
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const {positionals,values} = parseArgs({allowPositionals:true,options:{json:{type:'boolean'},expect:{type:'string'}}})
    if (positionals.length !== 1 || (values.expect !== undefined && !TRIAGE_CATEGORIES.includes(values.expect as Category))) throw Error('Expected runDir [--expect CATEGORY]')
    const r = triageRun(positionals[0])
    console.log(values.json ? JSON.stringify(r) : formatTriageText(r))
    if (values.expect && values.expect !== r.category) process.exitCode = 1
  } catch (e) { cliError(e) }
}
