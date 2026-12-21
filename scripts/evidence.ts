import fs from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

export const script='examples/orders/ORD-001.e2e.ts'
export const baseline='c2eb7d54945cd6da1718f22462ab2bd0774cf43d760f9db0adbcd7a2861ad5ff'
export const acceptance='8c9bc2d0329e21ae75e6ef9fc0cefd95d6bf949dbdd32f18f8e2fbf5ea2bf914'
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
export const hash=path=>digest(fs.readFileSync(path))
export const json=path=>JSON.parse(fs.readFileSync(path,'utf8'))
export const sources=()=>({caseHash:hash(script),configHash:hash('e2e.config.ts'),lockHash:hash('package-lock.json'),
  appHash:hash('examples/orders/app.ts'),seedHash:hash('scripts/database.ts'),specHash:hash('spec/acceptance.md'),
  envHash:hash('scripts/env.ts'),browserHash:hash('scripts/chrome.ts'),evidenceHash:hash('scripts/evidence.ts')})
export function archive(out,appVersion,delayMs,startedAt,exitCode,source,parent){
  const [,deliveryId,runId]=out.split('/')
  const files=Object.fromEntries(fs.readdirSync(out,{recursive:true}).map(p=>String(p).replaceAll('\\','/'))
    .filter(p=>fs.statSync(`${out}/${p}`).isFile()).map(p=>[p,hash(`${out}/${p}`)]))
  const manifest={deliveryId,runId,parent,acceptance:'ORD-001/v1',origin:'live',source,appVersion,delayMs,seed:'orders/v1',order:'QA-001',
    startedAt,endedAt:new Date().toISOString(),exitCode,native:files['native/report.json']?'native/report.json':null,files}
  fs.writeFileSync(`${out}/manifest.json`,JSON.stringify(manifest,null,2),{flag:'wx'})
}
export function inspect(dir){
  const manifest=json(`${dir}/manifest.json`)
  const data={},links=[]
  const problems=[]
  for(const [file,expected] of Object.entries(manifest.files)){
    try{
      assert(/^[\w.-]+(\/[\w.-]+)*$/.test(file)&&!file.includes('..'))
      const path=`${dir}/${file}`
      assert.equal(hash(path),expected);links.push(file)
      if(file.endsWith('.json'))data[file]=json(path)
    }catch{problems.push('缺失或摘要不符 '+file)}
  }
  if(!dir.endsWith(`/${manifest.deliveryId}/${manifest.runId}`))problems.push('运行标识不符')
  const manifestHash=hash(`${dir}/manifest.json`)
  let lifecycle,lifecycleHash
  try{
    lifecycle=json(`${dir}/lifecycle.json`);lifecycleHash=hash(`${dir}/lifecycle.json`)
    links.push('lifecycle.json')
    assert.equal(lifecycle.manifest,manifestHash)
  }catch{problems.push('生命周期记录缺失或清单哈希不符')}
  return {manifest,data,links,problems,lifecycle,manifestHash,lifecycleHash}
}

const time=value=>{
  const t=Date.parse(value)
  assert(Number.isFinite(t)&&new Date(t).toISOString()===value,'时间格式错误')
  return t
}
function verifySteps(a){
  const text=id=>['assertion','expect.toHaveText',`getByTestId("${id}")`]
  const tap=name=>['locator','locator.tap',`getByRole("button", name: "${name}")`]
  const wait=label=>['resource','browser.waitForResponse',label]
  const shot=label=>['app','app.screenshot',label]
  const expected=[['app','app.open','/'],text('loading'),text('id'),wait('POST "**/orders/QA-001"'),tap('提交'),
    text('toast'),shot('saved'),wait('predicate'),tap('重新打开'),text('loading'),text('id'),shot('reopened')]
  const steps=a.steps
  assert.deepEqual(steps.map(s=>[s.kind,s.api,s.label]),expected,'原生步骤缺失或乱序')
  const start=i=>time(steps[i].startedAt)
  const end=i=>start(i)+steps[i].durationMs
  for(const [i,s] of steps.entries()){
    assert.equal(s.index,i);assert.equal(s.id,`${a.id}:${i}`);assert.equal(s.status,'passed')
    assert(Number.isInteger(s.durationMs)&&s.durationMs>=0)
    assert(start(i)>=time(a.startedAt)&&end(i)<=time(a.startedAt)+a.durationMs+1,'步骤不在本次尝试内')
    if(i)assert(start(i)>=start(i-1),'步骤起始乱序')
    // Response listener and tap overlap; all later assertions must follow BOTH.
    // Native wall times are integer ms while duration is rounded separately.
    if(i===4||i===8)assert(end(i-1)+1>=start(i),'响应先于点击')
    else if(i)assert(end(i-1)<=start(i)+1,'步骤未完成')
    if(i===5||i===9)assert(end(i-2)<=start(i)+1,'响应未完成即断言')
  }
  assert(end(10)-start(7)<=5000,'原生重开等待超时')
}
export function verifyPair(rounds){
  assert.equal(rounds.length,2,'每个交付只允许一对 A/B')
  const [a,b]=rounds
  const x=a.manifest,y=b.manifest
  assert.equal(x.appVersion,'A');assert.equal(y.appVersion,'B')
  assert.equal(x.parent,null);assert.equal(x.deliveryId,y.deliveryId)
  assert.notEqual(x.runId,y.runId)
  assert.equal(x.delayMs,y.delayMs,'delayMs 不同')
  assert.deepEqual(y.parent,{runId:x.runId,manifest:a.manifestHash,lifecycle:a.lifecycleHash},'B 未绑定本次 A')
  assert(time(a.lifecycle.finishedAt)<=time(y.startedAt),'A 未清理完成即执行 B')
  assert.notEqual(a.data[x.native]?.run.id,b.data[y.native]?.run.id,'原生运行重复')
}
export function validate({manifest:m,data:d,links,problems,lifecycle},version){
  assert(!problems.length,problems.join('; '))
  assert(!d['timeout.json'],'重开超时')
  assert.equal(m.origin,'live','非同期归档')
  assert(Number.isInteger(m.delayMs)&&m.delayMs>=0&&m.delayMs<=30000)
  assert.equal(lifecycle.runId,m.runId);assert.equal(lifecycle.environment,'ready','环境失败')
  assert.equal(lifecycle.cleanup,'complete','未完成清理');assert.equal(lifecycle.database,'stopped')
  assert.deepEqual(lifecycle.errors,[]);assert.equal(lifecycle.injected,false);assert.equal(lifecycle.exitCode,m.exitCode)
  assert.equal(m.acceptance,'ORD-001/v1');assert.equal(m.seed,'orders/v1');assert.equal(m.order,'QA-001')
  assert.equal(m.appVersion,version);assert.equal(m.native,'native/report.json')
  assert.equal(m.source.caseHash,baseline,'脚本非基准');assert.equal(m.source.specHash,acceptance)
  assert.deepEqual(m.source,sources(),'版本不一致')
  const failed=version==='A',state=failed?'DRAFT':'SUBMITTED',status=failed?'failed':'passed',id=m.order
  const r=d[m.native].run
  assert.equal(r.runner.name,'e2e');assert.equal(r.runner.version,'0.26.1');assert.equal(r.targets[0].engine.version,'0.17.2')
  assert(time(m.startedAt)<=time(r.startedAt)&&time(r.finishedAt)<=time(m.endedAt)&&time(m.endedAt)<=time(lifecycle.finishedAt),'非同期运行')
  assert.deepEqual(r.summary,{discovered:1,selected:1,executed:1,passed:failed?0:1,failed:failed?1:0,interrupted:0,flaky:0,skipped:0},'用例统计异常')
  assert.equal(r.errors.length,0);assert.equal(r.exitCode,failed?1:0);assert.equal(m.exitCode,r.exitCode)
  assert.equal(r.results.length,1,'零例或多例');const t=r.results[0]
  assert.equal(t.testId,script+'::ORD-001%2Fv1');assert(t.selected);assert.equal(t.attempts.length,1)
  const a=t.attempts[0]
  for(const item of [r,t,a])assert.equal(item.status,status,'原生状态不符或跳过')
  assert.equal(a.cleanup,'complete');assert.equal(a.secondaryErrors.length,0)
  assert(time(a.startedAt)>=time(r.startedAt)&&time(a.startedAt)+a.durationMs<=time(r.finishedAt)+1,'原生尝试时间异常')
  verifySteps(a)
  for(const item of a.artifacts){
    const p='native/results/'+item.path
    assert(links.includes(p)&&m.files[p]===item.sha256,'缺原生附件')
  }
  for(const name of ['saved','reopened']){
    const shot=a.artifacts.find(x=>x.kind==='screenshot'&&x.path.endsWith(`-${name}.png`))
    assert.equal(shot?.producer?.stepId,a.steps[name==='saved'?6:11].id,'截图未绑定原生步骤')
    assert(shot&&links.includes('native/results/'+shot.path)&&m.files['native/results/'+shot.path]===shot.sha256,'缺截图')
  }
  if(failed){
    assert.equal(a.error.code,'ASSERTION_FAILED')
    const triple=value=>JSON.stringify({checkpoint:'ORD-001 persistence',page:value,query:value,database:value})
    assert.equal(a.error.message,`expected ${triple('DRAFT')} to equal ${triple('SUBMITTED')}`)
  }else assert(!a.error)
  assert.deepEqual(d['initial.json'],{id,state:'DRAFT'})
  assert.deepEqual(d['post.json'],{method:'POST',http:200,id,message:'保存成功'})
  assert.deepEqual(d['toast.json'],{text:'保存成功'})
  assert.deepEqual(d['query.json'],{method:'GET',http:200,id,state})
  const page=d['page.json'];assert(page.elapsedMs>=0&&page.elapsedMs<=5000)
  assert.deepEqual(page,{id,state,loaded:true,elapsedMs:page.elapsedMs})
  assert.deepEqual(d['db.json'],[{id,state,actor:'evidence',readonly:'on'}])
}
