import fs from 'node:fs'
import {inspect,validate,verifyPair} from './evidence.ts'

const delivery=process.argv[2]??'local'
if(!/^[a-z][a-z0-9_-]{0,30}$/.test(delivery))throw Error('Invalid delivery')
const dir='artifacts/'+delivery
const esc=(s)=>String(s??'未执行 / 缺证').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const rounds=[],issues=[]
for(const id of fs.readdirSync(dir).filter(x=>/^[a-f\d-]{36}$/.test(x))){
  try{const round=inspect(`${dir}/${id}`);round.id=id;rounds.push(round)}
  catch{issues.push(`清单缺失或损坏 ${id}`)}
}
rounds.sort((a,b)=>String(a.manifest.startedAt).localeCompare(String(b.manifest.startedAt)))
const pair=['A','B'].map(v=>{
  const round=rounds.findLast(x=>x.manifest.appVersion===v)
  try{if(!round)throw Error('未执行');validate(round,v)}catch(e){issues.push(`${v}: ${e.message}`)}
  return round
})
try{verifyPair(rounds)}catch(e){issues.push(`配对失败：${e.message}`)}
const rows=[['初始','DRAFT',d=>d['initial.json']?.state],['UI 提交','保存成功',d=>d['toast.json']?.text],['写入 HTTP',200,d=>d['post.json']?.http],
  ['同单加载结束','QA-001',d=>d['page.json']?.loaded?d['page.json'].id:null],['重开耗时 ≤5000ms','≤5000',d=>d['page.json']?.elapsedMs],
  ['页面','SUBMITTED',d=>d['page.json']?.state],['本次 GET','SUBMITTED',d=>d['query.json']?.state],['只读 PostgreSQL','SUBMITTED',d=>d['db.json']?.[0]?.state],
  ['原生退出码','A:1 / B:0',(_,m)=>m.exitCode]]
const title=issues.length?'阻断 · 请复核':'已复现并通过同例回归 · 待独立审核'
const html=`<!doctype html><html lang=zh><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:"><title>ORD-001/v1 对照</title>
<style>body{font:16px system-ui;max-width:1050px;margin:4em auto;padding:0 2em;color:#19344d;background:#f2f6fb}table,section{width:100%;background:white;margin:1em 0;border-collapse:collapse}td,th,section{padding:12px;text-align:left;border-bottom:1px solid #dae1e7;box-sizing:border-box}b,.diff,pre{color:#a33716}pre{white-space:pre-wrap}a{display:block;overflow-wrap:anywhere;color:#005b87}img{max-width:46%;border:1px solid #dae1e7}</style>
<h1>ORD-001/v1 · 订单提交持久化</h1><h2>${title}</h2>仅本地演示 · 一组同期 A → B · 非人工签收<pre>${esc(issues.join('\n'))}</pre>
<table><tr><th>检查点</th><th>预期</th><th>A / 故障</th><th>B / 修复</th></tr>${rows.map(([name,expected,read])=>`<tr><th>${name}</th><td>${expected}</td>${pair.map((r,i)=>{
  const actual=r&&read(r.data,r.manifest)
  const ok=expected==='≤5000'?typeof actual==='number'&&actual<=5000:actual===(name==='原生退出码'?1-i:expected)
  return `<td class="${ok?'':'diff'}">${esc(actual)}${ok?'':' ≠'}</td>`
}).join('')}</tr>`).join('')}</table>
${rounds.map(({manifest:m,links,id,data:d,lifecycle})=>`<section><h3>${esc(m.appVersion)} · ${id} ${d['timeout.json']?'<b>超时，后续未完成</b>':''}</h3>${esc(m.startedAt)} · 延迟 ${esc(m.delayMs)}ms · ${esc(m.origin)} · 清理 ${esc(lifecycle?.cleanup)}<br>${esc(m.source?.caseHash)}
<p>${links.filter(p=>p.endsWith('.png')).map(p=>`<a style="display:inline" href="${id}/${p}"><img src="${id}/${p}" alt="${p}"></a>`).join(' ')}</p>
${['manifest.json',...links].map(p=>`<a href="${id}/${p}">${p}</a>`).join('')}</section>`).join('')}</html>`
const file=`${dir}/compare-${Date.now()}.html`
fs.writeFileSync(file,html,{flag:'wx'});console.log(file,title,...issues)
if(issues.length)process.exitCode=2
