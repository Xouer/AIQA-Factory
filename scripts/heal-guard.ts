import fs from 'node:fs'
import {parseArgs} from 'node:util'
import {pathToFileURL} from 'node:url'
import path from 'node:path'
import {baseline as lockedHash,digest,script} from './evidence.ts'
import {cliError} from './triage.ts'

export function redactSecrets(text:string):string {
  return text
    // Apostrophes and colons are valid userinfo; stop at the first @ or authority boundary.
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s@/?#"`]+@/gi,'$1[REDACTED]@')
    .replace(/\b(?:bearer|basic)\s+[^\s'"`]+/gi,'[REDACTED]')
    .replace(/(?:[\w.-]*(?:token|secret|password|passwd|api[_-]?key|authorization))['"]?\s*[:=]\s*['"`]?[^\s'"`,;}]+/gi,'[REDACTED]')
    .replace(/(?:gh[pousr]_|github_pat_|sk-|AIza|AKIA|xox[baprs]-|eyJ)[\w.-]+/gi,'[REDACTED]')
    .replace(/[\w-]{24,}/g,'[REDACTED]')
}
// Keep line numbers and quoted arguments, but never read statements out of comments or templates.
function executable(source:string) {
  return source.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    token=>token.startsWith('/') || token.startsWith('`') || token.includes('\n') ? token.replace(/[^\n]/g,' ') : token)
}
const persistence=/^\s*expect\(\{checkpoint:['"]ORD-001 persistence['"],page,query,database:row\.state\}\)\.toEqual\(\{\s*checkpoint:['"]ORD-001 persistence['"],page:['"]SUBMITTED['"],query:['"]SUBMITTED['"],database:['"]SUBMITTED['"]\s*\}\);?\s*$/m
function hasStructure(code:string) {
  return /\btest\s*\(/.test(code) && /\bexpect\s*\(/.test(code) && /\bapp\.open\s*\(/.test(code) &&
    code.includes('ORD-001 persistence') && ['initial','post','toast','query','page','timeout','db'].every(name=>
      new RegExp(`\\bsave\\s*\\(\\s*['"]${name}['"]\\s*,`).test(code))
}
type Change = {line:number; before:string; after:string}
// Backtrack the line LCS and pair replacements only within a contiguous edit hunk.
function changes(a: string[], b: string[]): Change[] {
  const table = Array.from({length:a.length+1},()=>new Uint32Array(b.length+1))
  for (let i=a.length-1;i>=0;i--) for (let j=b.length-1;j>=0;j--)
    table[i][j] = a[i] === b[j] ? table[i+1][j+1]+1 : Math.max(table[i+1][j],table[i][j+1])
  const diff: Change[] = []
  let i=0,j=0
  while (i<a.length || j<b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    const line=j+1, removed:string[]=[], added:string[]=[]
    while ((i<a.length || j<b.length) && a[i] !== b[j]) {
      if (j===b.length || (i<a.length && table[i+1][j]>=table[i][j+1])) removed.push(a[i++])
      else added.push(b[j++])
    }
    for (let k=0;k<Math.max(removed.length,added.length);k++) diff.push({line:line+k,before:removed[k]??'',after:added[k]??''})
  }
  return diff
}
// Only substitute literal selector calls. Never mask their enclosing operation or assertion arguments.
const literal = `(?:'[^'\\\\\\r\\n]*'|"[^"\\\\\\r\\n]*")`
const selector = `(?:screen\\.(?:getByTestId|getByRole|getByLabel|getByText|locator)|field)\\(\\s*${literal}(?:\\s*,\\s*\\{\\s*name\\s*:\\s*${literal}\\s*\\})?\\s*\\)`
const locator = new RegExp(`\\b${selector}`,'g')
const normalize = (s:string) => s.trim().replace(locator,'SELECTOR')
  .replace(/\bscreen\.(?:getByTestId|getByLabel|getByText|locator)\(name\)/g,'SELECTOR(name)')
const waitLine = /\b(?:waitForResponse|waitFor|toBeVisible|toBeEnabled|toHaveText)\(/
// Normalize only a terminal wait option, never arbitrary fragments inside a statement.
const timeout = /,?\s*\{\s*timeout\s*:\s*[1-9]\d{0,3}\s*\}(?=\s*\))/g
// Validate each API before comparing options. In particular toHaveText needs its expected value,
// whereas visibility, enabled and locator waits accept at most one options object.
const opts=String.raw`\{\s*timeout\s*:\s*(?:remaining\(\)|[1-9]\d{0,3})\s*\}`
const simpleWait=new RegExp(String.raw`^await (?:expect\(SELECTOR\)\.(?:toBeVisible|toBeEnabled)|SELECTOR\.waitFor)\(\s*(?:${opts})?\s*\);?$`)
const textWait=new RegExp(String.raw`^await expect\(SELECTOR\)\.toHaveText\(\s*(?:${literal}|id)(?:\s*,\s*${opts})?\s*\);?$`)
const postWait=new RegExp(String.raw`^browser\.waitForResponse\(\{method:'POST',url\}(?:\s*,\s*${opts})?\),SELECTOR\.tap\(\)$`)
const standaloneWait=(s:string)=>simpleWait.test(s) || textWait.test(s)
function classify({before,after}:Change) {
  const a=normalize(before), b=normalize(after)
  if (before.trim()===after.trim()) return 'whitespace'
  if (a===b && a.includes('SELECTOR')) return 'locator'
  if (!a && standaloneWait(b)) return 'wait'
  if ((standaloneWait(b) || postWait.test(b)) && b.replace(timeout,'')!==b && a.replace(timeout,'')===b.replace(timeout,'')) return 'wait'
  return null
}
export type HealGuardResult = ReturnType<typeof checkHealGuard>
export function checkHealGuard(baselineSource:string,candidateSource:string,meta?:{baselinePath?:string;candidatePath?:string}) {
  const baseline={path:redactSecrets(meta?.baselinePath??'baseline'),sha256:digest(baselineSource)}
  const candidate={path:redactSecrets(meta?.candidatePath??'candidate'),sha256:digest(candidateSource)}
  const unchanged=baseline.sha256===candidate.sha256
  const before=baselineSource.split(/\r?\n/), after=candidateSource.split(/\r?\n/)
  const edits=changes(before,after)
  const violations:{rule:string;line:number;message:string}[]=[], allowedChanges:(Change & {kind:string})[]=[]
  const block=(rule:string,line:number,message:string)=>violations.push({rule,line,message})
  const original=executable(baselineSource),code=executable(candidateSource)
  if (!hasStructure(original) || !hasStructure(code)) block('INVALID_TEST_STRUCTURE',0,'基准和候选均须包含完整 ORD-001 测试结构')
  if (!persistence.test(original) || !persistence.test(code)) block('NO_ASSERTION_WEAKENING_OR_DELETION',0,'三方断言预期必须均为 SUBMITTED')
  const statements=code.split(/\r?\n/).map(normalize)
  const starts=statements.flatMap((s,i)=>/^const\s+start\s*=\s*performance\.now\(\);?$/.test(s)?[i]:[])
  const ends=statements.flatMap((s,i)=>/^await\s+app\.screenshot\(['"]reopened['"]\);?$/.test(s)?[i]:[])
  if (starts.length!==1 || ends.length!==1 || starts[0]>=ends[0]) block('NO_TIMEOUT_RELAXATION',0,'重开保护区间边界缺失、重复或乱序')
  for (const [i,s] of statements.entries()) {
    if (waitLine.test(s)) {
      const inBudget=i>starts[0] && i<ends[0]
      const response=s==='browser.waitForResponse(async r=>{' && inBudget && statements[i+3]==='},{timeout:remaining()}),'
      if (!response && !standaloneWait(s) && !postWait.test(s)) block('OUT_OF_SCOPE_CHANGE',i+1,'等待 API 参数不符合基准签名')
      if (inBudget && !response && !/\{\s*timeout\s*:\s*remaining\(\)\s*\}\s*\);?$/.test(s))
        block('NO_TIMEOUT_RELAXATION',i+1,'重开区间等待须显式使用 remaining()')
    }
    for (const m of s.matchAll(/\btimeout\s*:\s*([^,}\n]+)/g)) {
      const value=m[1].trim()
      if (value!=='remaining()' && (!/^[1-9]\d{0,3}$/.test(value) || Number(value)>5000))
        block('NO_TIMEOUT_RELAXATION',i+1,'timeout 只能为 1..5000 或 remaining()')
    }
  }
  const src=candidateSource.replace(/(\d)_(?=\d)/g,'$1')
  if (/\.\s*(?:skip|only|fixme|todo)\s*\(|\bretries\b/.test(src)) block('NO_SKIP_OR_ONLY',0,'禁止跳过、独占或重试')
  if ((src.match(/\bdatabase\s*:\s*row\.state\b/g)?.length??0)>1)
    block('NO_ASSERTION_WEAKENING_OR_DELETION',0,'数据库预期不得引用实际值 row.state')
  for (const match of src.matchAll(/(?:\b(?:timeout(?:Ms)?|limitMs|budgetMs|deadline)\s*[:=]|\bsleep\s*\(|\bsetTimeout\s*\([^;\n]*?,|Math\.floor\s*\()\s*([\d.]+(?:e\+?\d+)?)/gi)) {
    if (Number(match[1])>5000) block('NO_TIMEOUT_RELAXATION',0,'超时不得超过 5000ms')
  }
  for (const edit of edits) {
    const {line,before,after}=edit
    const kind=classify(edit)
    if (kind==='whitespace') continue
    const both=before+'\n'+after
    if (/\b(?:fetch|http\.request)\s*\(|\b(?:UPDATE|INSERT|DELETE)\b/i.test(after) || (!kind && /app\.(open|screenshot)|\.tap\(/.test(before)))
      block('NO_UI_BYPASS',line,'保留 UI 操作和截图，不得直接请求或写库')
    if (/AIQA_READ|config\.|\bdb\.|current_user|transaction_read_only|evidence|row\.(?:actor|readonly)/.test(both))
      block('NO_AIQA_READ_TAMPERING',line,'禁止修改只读连接、查询与身份断言')
    if (!kind && /remaining\s*\(|performance\.now|5000|4999|limitMs|timeout\s*:/.test(before))
      block('NO_TIMEOUT_RELAXATION',line,'保留重开预算及 remaining() 检查')
    if (!kind && /\b(?:expect|save)\s*\(|checkpoint|SUBMITTED|database\s*:/.test(both))
      block('NO_ASSERTION_WEAKENING_OR_DELETION',line,'保留检查点与三方 SUBMITTED 断言')
    if (!kind) block('OUT_OF_SCOPE_CHANGE',line,'仅允许定位器及有界条件等待')
    else allowedChanges.push({line,kind,before:redactSecrets(before),after:redactSecrets(after)})
  }
  const diff=['--- baseline','+++ candidate',...edits.flatMap(e=>[`@@ ${e.line} @@`,`-${redactSecrets(e.before)}`,
    `+${classify(e)?redactSecrets(e.after):'[REDACTED: blocked change]'}`])].join('\n')
  return {schemaVersion:'1.0',allowed:!violations.length,unchanged,requiresBaselineReview:!unchanged,baseline,candidate,violations,allowedChanges,diff}
}
export function checkHealGuardFiles(baselinePath:string,candidatePath:string):HealGuardResult {
  try {
    const bytes=fs.readFileSync(baselinePath)
    const report=checkHealGuard(bytes.toString('utf8'),fs.readFileSync(candidatePath,'utf8'),{baselinePath,candidatePath})
    if (path.relative(path.resolve(script),path.resolve(baselinePath))==='' && digest(bytes)!==lockedHash) {
      report.allowed=false
      report.violations.push({rule:'BASELINE_HASH_MISMATCH',line:0,message:'默认脚本不匹配冻结基准摘要'})
    }
    return report
  } catch { throw Error('基准或候选脚本缺失、不可读或无法解析') }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const {positionals,values}=parseArgs({allowPositionals:true,options:{json:{type:'boolean'},diff:{type:'boolean'}}})
    if (positionals.length!==2) throw Error('Expected baselineFile candidateFile')
    const r=checkHealGuardFiles(positionals[0],positionals[1])
    console.log(values.json?JSON.stringify(r):[r.allowed?'ALLOW':'BLOCK',...r.violations.map(v=>`${v.rule}:${v.line} ${v.message}`),
      ...(r.requiresBaselineReview?['需人工独立复审并重跑 A/B']:[]),...(values.diff?[r.diff]:[])].join('\n'))
    if (!r.allowed) process.exitCode=1
  } catch { cliError('守卫参数无效或脚本不可读') }
}
