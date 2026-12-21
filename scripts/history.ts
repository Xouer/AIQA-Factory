import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import {inspect,validate,verifyPair} from './evidence.ts'
import {assertSafeDirectory,cliError,deliveryPattern,guardOutput,inspectSafe,runIds,slash,triageRun} from './triage.ts'

function scanDelivery(root:string,deliveryId:string,byCategory:Record<string,number>) {
  const dir=slash(path.join(root,deliveryId))
  const files=fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()).map(e=>e.name).sort()
  const reports=(re:RegExp)=>files.filter(f=>re.test(f)).map(f=>`${deliveryId}/${f}`)
  const rounds:ReturnType<typeof inspect>[]=[]
  const runs=runIds(dir).map(runId=>{
    const location=`${dir}/${runId}`
    let round:ReturnType<typeof inspect>|undefined, category='EVIDENCE_MISSING_OR_TAMPERED',elapsedMs=null
    try {
      // inspectSafe validates the scalar metadata types before any sorting or rendering.
      round=inspectSafe(location)
      const t=triageRun(location)
      if (t.evidence.elapsedMs!==null && !Number.isFinite(t.evidence.elapsedMs)) throw Error('Invalid elapsedMs')
      category=t.category; elapsedMs=t.evidence.elapsedMs
      rounds.push(round)
    } catch { /* Include an incomplete run even when inspect cannot read its manifest. */ }
    byCategory[category]=(byCategory[category]??0)+1
    const m=round?.manifest
    return {runId,appVersion:m?.appVersion??null,startedAt:m?.startedAt??null,finishedAt:round?.lifecycle?.finishedAt??null,
      delayMs:m?.delayMs??null,exitCode:m?.exitCode??null,cleanup:round?.lifecycle?.cleanup??null,category,caseHash:m?.source?.caseHash??null,elapsedMs}
  }).sort((a,b)=>(a.startedAt??'').localeCompare(b.startedAt??''))
  rounds.sort((a,b)=>a.manifest.startedAt.localeCompare(b.manifest.startedAt))
  let pairStatus='INVALID_OR_INCOMPLETE'
  if (runs.length && runs.length===rounds.length) {
    try {
      validate(rounds[0],'A')
      if (runs.length===1 && rounds[0].manifest.parent===null && runs[0].category==='BUSINESS_PERSISTENCE_DEFECT') pairStatus='A_ONLY'
      else {
        verifyPair(rounds); validate(rounds[1],'B')
        if (runs[0].category==='BUSINESS_PERSISTENCE_DEFECT' && runs[1].category==='PASSED') pairStatus='VALID_PAIR'
      }
    } catch { /* Not a validated pair. */ }
  }
  return {deliveryId,pairStatus,delayMs:runs[0]?.delayMs??null,compareReports:reports(/^compare-.*\.html$/),
    defectReports:reports(/^defect-.*\.md$/),reviewReports:reports(/^review-.*\.md$/),runs}
}
export type HistoryIndex=ReturnType<typeof buildHistoryIndex>
export function buildHistoryIndex(artifactsDir='artifacts') {
  if (fs.existsSync(artifactsDir)) assertSafeDirectory(artifactsDir)
  const byCategory:Record<string,number>={}
  const names=fs.existsSync(artifactsDir)?fs.readdirSync(artifactsDir,{withFileTypes:true})
    .filter(e=>e.isDirectory() && deliveryPattern.test(e.name)).map(e=>e.name).sort():[]
  const deliveries=names.map(name=>scanDelivery(artifactsDir,name,byCategory))
  const summary={deliveries:deliveries.length,totalRuns:deliveries.reduce((n,d)=>n+d.runs.length,0),
    pairedDeliveries:deliveries.filter(d=>d.pairStatus==='VALID_PAIR').length,byCategory}
  return {schemaVersion:'1.0',generatedAt:new Date().toISOString(),artifactsDir,summary,deliveries}
}
export function renderHistoryMarkdown(index:HistoryIndex):string {
  const s=index.summary
  const lines=['# ORD-001 历史索引',`${index.generatedAt} · ${s.deliveries} 个交付 · ${s.totalRuns} 轮 · ${s.pairedDeliveries} 个有效配对`]
  for (const d of index.deliveries) {
    lines.push(`## ${d.deliveryId} · ${d.pairStatus} · delayMs=${d.delayMs??'-'}`)
    for (const r of d.runs) lines.push(`- ${r.appVersion??'-'} [${r.runId}](${d.deliveryId}/${r.runId}/manifest.json) ${r.category} · ${r.elapsedMs??'-'}ms · cleanup=${r.cleanup??'-'}`)
    for (const p of [...d.compareReports,...d.defectReports,...d.reviewReports]) lines.push(`- [${path.basename(p)}](${p.split('/').map(encodeURIComponent).join('/')})`)
  }
  return lines.join('\n\n')+'\n'
}
export function writeHistoryFiles(artifactsDir='artifacts') {
  const index=buildHistoryIndex(artifactsDir)
  const jsonPath=slash(path.join(artifactsDir,'history.json')),mdPath=slash(path.join(artifactsDir,'history.md'))
  if (fs.existsSync(artifactsDir)) {
    guardOutput(jsonPath)
    // Replace directory entries rather than following links to immutable originals.
    for (const [file,text] of [[jsonPath,JSON.stringify(index,null,2)+'\n'],[mdPath,renderHistoryMarkdown(index)]]) {
      const temp=`${file}.${randomUUID()}.tmp`
      fs.writeFileSync(temp,text,{flag:'wx'})
      try { fs.renameSync(temp,file) } finally { fs.rmSync(temp,{force:true}) }
    }
  }
  return {index,jsonPath,mdPath}
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  let code=2
  try {
    const {values}=parseArgs({options:{json:{type:'boolean'},'artifacts-dir':{type:'string'},'stdout-only':{type:'boolean'}}})
    if (values['artifacts-dir']==='') throw Error('Invalid artifacts directory')
    code=3
    const root=values['artifacts-dir']
    const index=values['stdout-only']?buildHistoryIndex(root):writeHistoryFiles(root).index
    console.log(values.json?JSON.stringify(index):renderHistoryMarkdown(index))
  } catch(e) { cliError(e,code) }
}
