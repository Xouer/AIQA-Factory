import fs from 'node:fs'
import {spawnSync} from 'node:child_process'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import {acceptance,baseline,script,sources,validate,verifyPair} from './evidence.ts'
import {checkHealGuardFiles,redactSecrets,type HealGuardResult} from './heal-guard.ts'
import {cliError,deliveryDir,guardOutput,inspectSafe,runIds,triageRun,UnsafeEvidencePath} from './triage.ts'

export type CommandResult = {exitCode:number;stdout:string}
export type Executor = (script:string,args:string[])=>CommandResult
export const execute:Executor = (script,args)=>{
  const child=spawnSync(process.execPath,[script,...args],{encoding:'utf8',maxBuffer:16*1024*1024})
  return {exitCode:child.status??3,stdout:child.stdout??''}
}
export const EXPECTED_BLOCKS=[
  '缺证','跳过','零例','弱化持久化断言','缺截图','种子不符','延迟不匹配','回填','跨轮配对','A 尚未清理','非同期报告',
  '重复原生运行','多余轮次','清理失败','环境异常','缺提交','缺重开','缺本次查询等待','缺加载结束','缺订单匹配',
  '加载与同单乱序','响应未结束即判定','响应早于重开'
] as const
export function negativeResult(cmd:CommandResult|undefined,delivery:string,a?:string,b?:string) {
  const lines=cmd?.stdout.split(/\r?\n/).filter(Boolean)??[]
  const names=lines.slice(1).filter(s=>s.startsWith('BLOCK ')).map(s=>s.slice(6))
  const unique=new Set(names)
  const blockedCount=EXPECTED_BLOCKS.filter(name=>unique.has(name)).length
  const ok=cmd?.exitCode===0 && !!a && !!b && lines[0]===`BASE ${delivery} ${a} ${b}` &&
    lines.length===24 && names.length===23 && blockedCount===23
  return {executed:!!cmd,ok,blockedCount,exitCode:cmd?.exitCode??null}
}
function summarizeGuard(r:HealGuardResult) {
  return {allowed:r.allowed,unchanged:r.unchanged,requiresBaselineReview:r.requiresBaselineReview,
    baseline:{sha256:r.baseline.sha256},candidate:{sha256:r.candidate.sha256},
    violations:r.violations.map(({rule,line,message})=>({rule,line,severity:'error',message:redactSecrets(message)})),
    allowedChanges:r.allowedChanges.map(({line,kind})=>({line,kind}))}
}
export interface ReviewCheckOptions {
  candidate?:string; skipNegative?:boolean; artifactsDir?:string; execute?:Executor
  negativeCommand?:CommandResult; failedSteps?:string[]
}
export type ReviewCheckReport = ReturnType<typeof runReviewCheck>
export function runReviewCheck(delivery='local',options:ReviewCheckOptions={}) {
  const blockingIssues:string[]=[], rounds:ReturnType<typeof inspectSafe>[]=[]
  let dir='',ids:string[]=[]
  try {
    dir=deliveryDir(delivery,options.artifactsDir)
    ids=runIds(dir)
  } catch(e) {
    if (!(e instanceof UnsafeEvidencePath)) throw e
    blockingIssues.push('交付路径含链接或非目录')
  }
  if (options.failedSteps?.length) blockingIssues.push('前序回归步骤未通过')
  for (const id of ids) {
    try { rounds.push(inspectSafe(`${dir}/${id}`)) } catch { blockingIssues.push(`路径不安全或清单损坏：${id}`) }
  }
  rounds.sort((a,b)=>a.manifest.startedAt.localeCompare(b.manifest.startedAt))
  let error:string|null=null
  try {
    if (ids.length!==rounds.length) throw Error('存在未封存轮次')
    verifyPair(rounds)
  } catch { error='A/B 轮次、顺序或父证据绑定不符'; blockingIssues.push(`配对失败：${error}`) }
  const pairCheck={ok:!error,delayMs:rounds[0]?.manifest.delayMs??null,error}
  function check(version:'A'|'B') {
    const r=rounds.find(x=>x.manifest.appVersion===version)
    if (!r || r.problems.length) { blockingIssues.push(`${version} 缺失或摘要异常`); return null }
    let validateOk=false
    // AssertionError may include arbitrarily nested evidence and credentials. Never serialize it.
    try { validate(r,version); validateOk=true } catch { blockingIssues.push(`${version} 原生报告或检查点验证失败`) }
    const runId=r.manifest.runId
    const raw=r.data['page.json']?.elapsedMs
    const elapsedMs=typeof raw==='number' && Number.isFinite(raw) && raw>=0 ? raw : null
    if (elapsedMs===null) blockingIssues.push(`${version} elapsedMs 缺失或不是有限非负数字`)
    let triage:ReturnType<typeof triageRun>['category']='EVIDENCE_MISSING_OR_TAMPERED'
    try { triage=triageRun(`${dir}/${runId}`).category } catch { blockingIssues.push(`${version} 分诊失败`) }
    if (triage!==(version==='A'?'BUSINESS_PERSISTENCE_DEFECT':'PASSED')) blockingIssues.push(`${version}: ${triage}`)
    return {runId,triage,validateOk,elapsedMs}
  }
  const runs={A:check('A'),B:check('B')}
  const {caseHash,specHash}=sources()
  const sourceHashes={caseHash,specHash,matchesBaseline:caseHash===baseline && specHash===acceptance}
  if (!sourceHashes.matchesBaseline) blockingIssues.push('基准摘要不匹配')
  let healGuard:ReturnType<typeof summarizeGuard>|null=null
  if (options.candidate!==undefined) {
    try {
      healGuard=summarizeGuard(checkHealGuardFiles(script,options.candidate))
      if (!healGuard.allowed) blockingIssues.push('自愈守卫拒绝候选脚本')
    } catch { blockingIssues.push('候选脚本缺失、不可读或无法解析') }
  }
  // Never let the unmodified negative CLI follow a link rejected by the preflight.
  let command:CommandResult|undefined
  if (!options.skipNegative && dir && rounds.length===ids.length) {
    try { command=options.negativeCommand??(options.execute??execute)('scripts/negative.ts',[delivery]) }
    catch { blockingIssues.push('负例执行失败') }
  }
  const negativeSuite=negativeResult(command,delivery,runs.A?.runId,runs.B?.runId)
  if (!negativeSuite.ok) blockingIssues.push(options.skipNegative?'跳过负例验证':'23 项负例未全部拒绝')
  const verdict:'BLOCKED'|'READY_FOR_INDEPENDENT_REVIEW'=blockingIssues.length?'BLOCKED':'READY_FOR_INDEPENDENT_REVIEW'
  return {schemaVersion:'1.0',deliveryId:delivery,generatedAt:new Date().toISOString(),verdict,blockingIssues,runs,pairCheck,
    healGuard,negativeSuite,sourceHashes,formalAcceptanceConfirmed:false,
    humanSignOff:{reviewer:null,decision:null,formalExpectedConfirmer:null,signedAt:null}}
}
export function formatReviewMarkdown(r:ReviewCheckReport):string {
  const n=r.negativeSuite
  return [`# ORD-001/v1 独立审核预检 · ${r.deliveryId}`,`\n${r.generatedAt} · **${r.verdict}**\n`,
    ...Object.entries(r.runs).map(([v,x])=>`- ${v}：${x?`${x.runId} · ${x.triage} · validate=${x.validateOk} · ${x.elapsedMs??'-'}ms`:'缺证'}`),
    `- 配对：${r.pairCheck.ok} · delayMs=${r.pairCheck.delayMs??'-'}`,
    `- 负例：${n.executed?`${n.blockedCount}/23 BLOCK · exit=${n.exitCode}`:'未执行'}`,
    `- 自愈守卫：${r.healGuard?(r.healGuard.allowed?'允许':'拒绝'):'未提供候选'}${r.healGuard?.requiresBaselineReview?'；需独立复审基准并重跑 A/B':''}`,
    `- caseHash：${r.sourceHashes.caseHash}`,`- specHash：${r.sourceHashes.specHash}`,
    ...r.blockingIssues.map(s=>`- 阻塞：${s.replaceAll('\n',' ')}`),
    '\n仅本地演示，正式预期未确认。此报告不代表签收。\n',
    '独立会话 / 审核员：________\n','意见与阻塞项：________\n','人类正式预期确认：________\n',
    '仅人填写：签收/退回 ________ 姓名及日期 ________\n'].join('\n')
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const {positionals,values}=parseArgs({allowPositionals:true,options:{json:{type:'boolean'},candidate:{type:'string'},'skip-negative':{type:'boolean'},out:{type:'string'}}})
    if (positionals.length>1) throw Error('Expected [delivery]')
    if (values.out!==undefined) guardOutput(values.out)
    const r=runReviewCheck(positionals[0],{candidate:values.candidate,skipNegative:values['skip-negative']})
    const text=values.json?JSON.stringify(r):formatReviewMarkdown(r)
    if (values.out!==undefined) fs.writeFileSync(values.out,text,{flag:'wx'})
    console.log(text)
    if (r.verdict==='BLOCKED') process.exitCode=1
  } catch(e) { cliError(e instanceof Error && e.message==='Immutable run directory'?'Immutable run directory':'审核参数或输入输出路径无效') }
}
