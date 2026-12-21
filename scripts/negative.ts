import assert from 'node:assert/strict'
import fs from 'node:fs'
import {digest,script,inspect,validate,verifyPair} from './evidence.ts'

// Only mutate in-memory copies. No native reports or manifests are rewritten.
const delivery=process.argv[2]??'local'
assert(/^[a-z][a-z0-9_-]{0,30}$/.test(delivery))
const dir='artifacts/'+delivery
const originals=fs.readdirSync(dir).filter(id=>/^[a-f0-9-]{36}$/.test(id)).map(id=>inspect(dir+'/'+id))
  .sort((a,b)=>a.manifest.startedAt.localeCompare(b.manifest.startedAt))
function audit(pair){
  verifyPair(pair)
  validate(pair[0],'A');validate(pair[1],'B')
}
audit(originals)
console.log('BASE',delivery,...originals.map(r=>r.manifest.runId))
const weakened=fs.readFileSync(script,'utf8').replace("database:'SUBMITTED'","database:row.state")
const run=x=>x.data['native/report.json'].run
const steps=x=>run(x).results[0].attempts[0].steps
for(const [title,change] of [
  ['缺证',x=>delete x.data['db.json']],
  ['跳过',x=>run(x).results[0].status='skipped'],
  ['零例',x=>run(x).results=[]],
  ['弱化持久化断言',x=>x.manifest.source.caseHash=digest(weakened)],
  ['缺截图',x=>x.links=x.links.filter(p=>!p.endsWith('.png'))],
  ['种子不符',x=>x.manifest.seed='changed'],
  ['延迟不匹配',x=>x.manifest.delayMs++],
  ['回填',x=>x.manifest.origin='retrospective'],
  ['跨轮配对',x=>x.manifest.parent.runId=x.manifest.runId],
  ['A 尚未清理',x=>x.manifest.startedAt='2000-01-01T00:00:00.000Z'],
  ['非同期报告',x=>run(x).startedAt='2000-01-01T00:00:00.000Z'],
  ['重复原生运行',(x,pair)=>run(x).id=run(pair[0]).id],
  ['多余轮次',(_,pair)=>pair.push(pair[1])],
  ['清理失败',x=>x.lifecycle.cleanup='failed'],
  ['环境异常',x=>x.lifecycle.environment='failed'],
  ['缺提交',x=>steps(x).splice(4,1)],
  ['缺重开',x=>steps(x).splice(8,1)],
  ['缺本次查询等待',x=>steps(x).splice(7,1)],
  ['缺加载结束',x=>steps(x).splice(9,1)],
  ['缺订单匹配',x=>steps(x).splice(10,1)],
  ['加载与同单乱序',x=>steps(x).splice(9,2,...steps(x).slice(9,11).reverse())],
  ['响应未结束即判定',x=>steps(x)[7].durationMs=Date.parse(steps(x)[9].startedAt)-Date.parse(steps(x)[7].startedAt)+10],
  ['响应早于重开',x=>{steps(x)[7].durationMs=0;steps(x)[8].startedAt=new Date(Date.parse(steps(x)[7].startedAt)+5).toISOString()}]
]){
  const copy=structuredClone(originals)
  change(copy[1],copy)
  assert.throws(()=>audit(copy),assert.AssertionError)
  console.log('BLOCK',title)
}
