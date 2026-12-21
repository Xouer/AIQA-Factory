import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

export async function chrome(dir:string){
  const child=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',[
    '--headless','--no-first-run','--no-default-browser-check','--disable-background-networking',
    '--disable-sync','--disable-extensions','--remote-debugging-port=0',`--user-data-dir=${resolve(dir,'profile')}`,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank'
  ],{stdio:['ignore','ignore','pipe']})
  const ended=once(child,'close')
  try {
    let endpoint=''
    child.stderr.on('data',data=>{endpoint ||= data.toString().match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\da-f-]+/)?.[0]})
    for(let i=0;!endpoint && i<100;i++) await Promise.race([delay(100),ended.then(()=>{throw Error('Chrome exited')})])
    if(!endpoint) throw Error('Chrome unavailable')
    return {endpoint,async stop(){
      const ws=new WebSocket(endpoint)
      ws.onopen=()=>ws.send(JSON.stringify({id:1,method:'Browser.close'}))
      await Promise.race([ended,delay(3000,null,{ref:false})]); if(child.exitCode===null)child.kill(); await ended
    }}
  } catch(e){child.kill();throw e}
}
