import fs from 'node:fs'
import {resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {archive,sources,acceptance,hash} from './evidence.ts'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {chrome} from './chrome.ts'
import {database,isolated} from './database.ts'
import {serve} from '../examples/orders/app.ts'

const [, ,mode,delivery='local',delayArg='0',extra]=process.argv
const delay=Number(delayArg)
const startedAt=new Date().toISOString()
const mkdir=path=>{if(!fs.existsSync(path))fs.mkdirSync(path);if(fs.lstatSync(path).isSymbolicLink())throw Error('Link refused')}
const remove=dir=>{
  if(fs.lstatSync(dir).isSymbolicLink()||fs.existsSync(`${dir}/data/postmaster.pid`)||!fs.existsSync(`${dir}/stopped`))return
  if(fs.readFileSync(`${dir}/stopped`,'utf8')!==dir)return
  fs.rmSync(dir,{recursive:true,maxRetries:5})
}
isolated()
mkdir('.local')
if(mode==='clean'){
  if(process.argv.length!==3)throw Error('No cleanup targets allowed')
  for(const name of fs.readdirSync('.local'))if(/^run-[a-f0-9-]{36}$/.test(name))remove('.local/'+name)
  console.log('Stopped scratch only; preserved artifacts');process.exit(0)
}
const source=sources()
if(!['A','B'].includes(mode)||extra||!/^([a-z][a-z0-9_-]{0,30})$/.test(delivery)||!Number.isInteger(delay)||delay<0||delay>30000||process.env.AIQA_FORMAL||source.specHash!==acceptance)throw Error('Only ORD-001/v1 local demo allowed; formal acceptance not confirmed')
const id=randomUUID(),dir=`.local/run-${id}`,out=`artifacts/${delivery}/${id}`
mkdir('artifacts');mkdir(`artifacts/${delivery}`);fs.mkdirSync(out);fs.mkdirSync(dir)
console.log('DEMO',mode,out)
const clients=[],cleanup=[]
const fault=process.env.AIQA_FAULT
const state={runId:id,environment:'starting',database:'not-started',cleanup:'pending',errors:[],injected:Boolean(fault)}
let nativeExit=null,stage='pair',parent=null
try {
  // Bind B at launch to exactly one completed A; never guess the latest run.
  const previous=fs.readdirSync(`artifacts/${delivery}`).filter(x=>x!==id&&/^[a-f0-9-]{36}$/.test(x))
  if(mode==='B'&&previous.length===1){
    const prefix=`artifacts/${delivery}/${previous[0]}`
    parent={runId:previous[0],manifest:hash(`${prefix}/manifest.json`),lifecycle:hash(`${prefix}/lifecycle.json`)}
  }
  stage='postgres'
  const {app,read}=await database(dir,clients,cleanup,state,fault==='start')
  stage='server'
  const server=await serve(app,mode==='B',delay)
  cleanup.push(()=>{server.close();server.closeAllConnections()})
  const url=`http://127.0.0.1:${server.address().port}`
  if(!(await fetch(url)).ok)throw Error('Not ready')
  console.log('UI',url)
  stage='chrome'
  const browser=await chrome(dir);cleanup.push(browser.stop)
  stage='runner'
  const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|temp|tmp|userprofile|localappdata|appdata|comspec|windir)$/i.test(k))),
    NO_COLOR:'1',E2E_TELEMETRY_DISABLED:'1',AIQA_CDP:browser.endpoint,AIQA_URL:url,AIQA_READ:JSON.stringify(read),AIQA_OUT:resolve(out)}
  const child=spawn(process.execPath,['node_modules/e2e/dist/cli/bin.js','run','--output',`${out}/native`,'--no-cache'],{env,stdio:'inherit'})
  const [code]=await once(child,'exit');nativeExit=code
  if(code!==0&&code!==1)throw Error('native infrastructure failure')
  state.environment='ready'
}catch{
  state.environment='failed';state.errors.push(stage)
}finally{
  // Seal already-obtained evidence before cleanup; the separate completion
  // receipt is mandatory. A crash or missing receipt must never look green.
  let manifest=null
  try{
    archive(out,mode,delay,startedAt,nativeExit,source,parent)
    manifest=hash(`${out}/manifest.json`)
  }catch{state.errors.push('archive')}
  let failed=false
  for(const fn of [...clients.map(c=>()=>c.end()),...cleanup.reverse()]){
    try{await fn()}catch{failed=true;state.errors.push('resource-stop')}
  }
  if(!failed&&manifest){
    try{
      fs.writeFileSync(`${dir}/stopped`,dir,{flag:'wx'})
      if(fault==='cleanup')throw Error('simulated removal failure')
      remove(dir)
      if(fs.existsSync(dir))throw Error('scratch not removed')
    }catch{failed=true;state.errors.push('scratch-removal')}
  }else failed=true
  state.cleanup=failed?'failed':'complete'
  const exitCode=state.errors.length||fault?3:nativeExit
  const receipt={...state,manifest,exitCode,finishedAt:new Date().toISOString()}
  console.log('Lifecycle',JSON.stringify(receipt))
  fs.writeFileSync(`${out}/lifecycle.json`,JSON.stringify(receipt,null,2),{flag:'wx'})
  process.exitCode=exitCode
}
