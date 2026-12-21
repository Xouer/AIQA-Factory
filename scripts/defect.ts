import fs from 'node:fs'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import {inspect,validate} from './evidence.ts'
import {cliError,guardOutput,inspectSafe,slash,triageRun,type TriageResult} from './triage.ts'

export function renderDefectMarkdown(t:TriageResult,inspected:ReturnType<typeof inspect>,outPath?:string):string {
  if (!t.handoffEligible || t.category!=='BUSINESS_PERSISTENCE_DEFECT') throw Error('非业务缺陷')
  const {manifest:m,links}=inspected
  const base=path.dirname(path.resolve(outPath??t.runDir))
  const link=(file:string)=>{
    const relative=path.relative(base,path.resolve(t.runDir,file))
    if (path.isAbsolute(relative)) throw Error('输出目录与证据必须位于同一卷')
    return slash(relative).split('/').map(encodeURIComponent).join('/').replaceAll('(','%28').replaceAll(')','%29')
  }
  return [`# ORD-001/v1 · QA-001 保存成功后未持久化`,
    `交付 ${t.deliveryId} · ${m.appVersion} · ${t.runId} · delayMs=${m.delayMs}`,
    '本地演示，正式预期待人类确认。',
    '1. 打开订单 QA-001，确认初始状态 DRAFT。\n2. 点击提交，POST HTTP 200，提示“保存成功”。\n3. 重新打开同一订单，等待加载完成，检查页面、本次 GET 和只读 PostgreSQL。',
    `预期：三方均为 SUBMITTED。实际：三方均为 DRAFT；重开 ${t.evidence.elapsedMs}ms，evidence / readonly=on。`,
    `原生失败：${t.reasons.join('; ')}。请核查提交事务与持久化逻辑。`,
    '## 离线证据',...t.evidence.screenshots.map(p=>`![${path.basename(p)}](${link(p)})`),
    ['manifest.json',...links.filter(p=>p.endsWith('.json'))].map(p=>`- [${p}](${link(p)})`).join('\n'),
    `复验：\`npm run demo:fixed -- ${t.deliveryId} ${m.delayMs}\``,
    '不得修改测试脚本、验收标准或首次失败证据。','修复说明：________\n'].join('\n\n')
}
export type DefectResult=ReturnType<typeof generateDefectReport>
export function generateDefectReport(runDir:string,options?:{outPath?:string}) {
  const t=triageRun(runDir)
  const base={schemaVersion:'1.0',category:t.category,runDir:t.runDir}
  const refuse=(refusalReason:string)=>({...base,ok:false,created:false,outputPath:null,refusalReason,reverifyCommand:null})
  if (!t.handoffEligible) return refuse(`${t.category}：${t.reasons.join('; ')}；${t.nextAction}`)
  const outputPath=options?.outPath??slash(path.join(path.dirname(t.runDir),`defect-${t.runId}.md`))
  guardOutput(outputPath)
  const round=inspectSafe(t.runDir)
  validate(round,'A')
  try { fs.writeFileSync(outputPath,renderDefectMarkdown(t,round,outputPath),{flag:'wx'}) }
  catch(e) {
    if (e.code==='EEXIST') return refuse('文件已存在，拒绝覆盖')
    throw e
  }
  return {...base,ok:true,created:true,outputPath,refusalReason:null,reverifyCommand:`npm run demo:fixed -- ${t.deliveryId} ${round.manifest.delayMs}`}
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const {positionals,values}=parseArgs({allowPositionals:true,options:{json:{type:'boolean'},out:{type:'string'}}})
    if (positionals.length!==1) throw Error('Expected runDir')
    const r=generateDefectReport(positionals[0],{outPath:values.out})
    console.log(values.json?JSON.stringify(r):r.outputPath??r.refusalReason)
    if (!r.ok) process.exitCode=1
  } catch(e) { cliError(e) }
}
