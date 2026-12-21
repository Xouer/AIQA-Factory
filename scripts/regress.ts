import fs from 'node:fs'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import {validate} from './evidence.ts'
import {cliError,deliveryDir,guardOutput,inspectSafe,runIds,triageRun} from './triage.ts'
import {execute,formatReviewMarkdown,negativeResult,runReviewCheck,type Executor} from './review-check.ts'
import {writeHistoryFiles} from './history.ts'

export interface RegressOptions { execute?:Executor; artifactsDir?:string; noHistory?:boolean }
export interface RegressResult {
  schemaVersion:'1.0'; deliveryId:string; delayMs:number|null; ok:boolean; exitCode:number
  steps:Record<string,{ok:boolean;[key:string]:unknown}>; error?:string
}
export async function runRegression(delivery:string,options:RegressOptions={}):Promise<RegressResult> {
  const steps:RegressResult['steps']={}
  const report:RegressResult={schemaVersion:'1.0',deliveryId:delivery,delayMs:null,ok:false,exitCode:2,steps}
  const exec=options.execute??execute
  let dir:string,first:string
  try {
    if (options.artifactsDir && !options.execute) throw Error('Custom artifactsDir requires an injected executor')
    dir=deliveryDir(delivery,options.artifactsDir)
    guardOutput(`${dir}/review.md`)
    const ids=runIds(dir)
    if (ids.length!==1) throw Error('需要恰好一次失败 A，禁止覆盖或重复回归')
    first=ids[0]
    const location=`${dir}/${first}`,a=inspectSafe(location)
    validate(a,'A')
    const t=triageRun(location)
    if (a.manifest.parent!==null || t.category!=='BUSINESS_PERSISTENCE_DEFECT') throw Error('无有效首次失败 A')
    report.delayMs=a.manifest.delayMs
    steps.precheckA={ok:true,runId:first,category:t.category}
  } catch(e) {
    steps.precheckA={ok:false}; report.error=String(e); return report
  }
  report.exitCode=3
  try {
    if (!options.execute && process.platform!=='win32') throw Error('实跑仅支持 Windows x64；未启动 B')
    const b=exec('scripts/env.ts',['B',delivery,String(report.delayMs)])
    const added=runIds(dir).filter(id=>id!==first)
    const runId=added.length===1?added[0]:null
    steps.runB={ok:b.exitCode===0 && !!runId,runId,exitCode:b.exitCode}
    if (b.exitCode===3) return report
    let safe=true
    try { for (const id of [first,...added]) inspectSafe(`${dir}/${id}`) } catch { safe=false }
    const comparison=safe?exec('scripts/compare.ts',[delivery]):{exitCode:1,stdout:''}
    const reportPath=comparison.stdout.match(/(?:^|\s)([^\s]*compare-[^\s/]+\.html)(?:\s|$)/)?.[1]??null
    steps.compare={ok:comparison.exitCode===0 && !!reportPath,exitCode:comparison.exitCode,reportPath}
    if (comparison.exitCode===3) return report
    const proceed=steps.runB.ok && steps.compare.ok
    const negativeCommand=proceed?exec('scripts/negative.ts',[delivery]):undefined
    steps.negative=negativeResult(negativeCommand,delivery,first,runId??undefined)
    if (negativeCommand?.exitCode===3) return report
    const category=runId?triageRun(`${dir}/${runId}`).category:null
    steps.triageB={ok:category==='PASSED',category}
    const failedSteps=Object.keys(steps).filter(key=>!steps[key].ok)
    const review=runReviewCheck(delivery,{artifactsDir:options.artifactsDir,negativeCommand,skipNegative:!proceed,failedSteps})
    const file=`${dir}/review-${Date.now()}.md`
    fs.writeFileSync(file,formatReviewMarkdown(review),{flag:'wx'})
    steps.reviewCheck={ok:review.verdict==='READY_FOR_INDEPENDENT_REVIEW',verdict:review.verdict,reportPath:file}
    if (!options.noHistory) {
      const {jsonPath,mdPath}=writeHistoryFiles(options.artifactsDir)
      steps.history={ok:true,jsonPath,mdPath}
    }
    report.ok=Object.values(steps).every(s=>s.ok)
    report.exitCode=report.ok?0:1
  } catch(e) { report.error=String(e) }
  return report
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const {positionals,values}=parseArgs({allowPositionals:true,options:{json:{type:'boolean'},'no-history':{type:'boolean'}}})
    if (positionals.length!==1) throw Error('Expected explicit delivery')
    const r=await runRegression(positionals[0],{noHistory:values['no-history']})
    console.log(JSON.stringify(r,null,values.json?0:2))
    process.exitCode=r.exitCode
  } catch(e) { cliError(e) }
}
