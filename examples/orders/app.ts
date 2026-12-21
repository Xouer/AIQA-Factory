import {createServer} from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const page=`<!doctype html><meta charset=utf-8><title>订单详情</title>
<style>body{background:#edf3fa;color:#17345a;font:20px system-ui}main{margin:10vh auto;background:white;padding:44px;width:540px;border-radius:20px}button{background:#154591;color:white;border:0;padding:14px 24px;border-radius:8px;font:inherit}button:disabled{opacity:.5}strong{color:#107469}</style>
<main><small>AIQA / 合成订单</small><h1>订单 <span data-testid="id" id="number"></span></h1>
<p>状态：<b data-testid="state" id="state"></b></p><p data-testid="loading" id="loading"></p>
<button disabled id="submitOrder">提交</button> <button disabled id="reopen">重新打开</button>
<p><strong id="toast" data-testid="toast"></strong></p></main>
<script>
const url='/orders/QA-001';
async function openOrder(){
  reopen.disabled=submitOrder.disabled=true;
  number.textContent=state.textContent=toast.textContent=''; loading.textContent='加载中';
  const response=await fetch(url); if(!response.ok)return;
  const order=await response.json(); number.textContent=order.id; state.textContent=order.state;
  loading.textContent='已加载'; submitOrder.disabled=false;
}
submitOrder.onclick=async()=>{
  submitOrder.disabled=true;
  const response=await fetch(url,{method:'POST'}); if(!response.ok)return;
  toast.textContent=(await response.json()).message; reopen.disabled=false;
};
reopen.onclick=openOrder;openOrder();</script>`

export async function serve(client,commit:boolean,delay:number){
  let submitted=false
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    try {
      if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(page)
      if(req.url!=='/orders/QA-001')return res.writeHead(404).end()
      res.setHeader('Content-Type','application/json')
      if(req.method==='POST'){
        if(req.headers.origin!==`http://127.0.0.1:${server.address().port}`)return res.writeHead(403).end()
        await client.query('BEGIN')
        await client.query("UPDATE orders SET state='SUBMITTED' WHERE id='QA-001'")
        await client.query(commit?'COMMIT':'ROLLBACK')
        submitted=true
        return res.end(JSON.stringify({id:'QA-001',message:'保存成功'}))
      }
      if(req.method!=='GET')return res.writeHead(405).end()
      if(submitted)await sleep(delay,null,{ref:false})
      if(!res.destroyed)res.end(JSON.stringify((await client.query("SELECT id,state FROM orders WHERE id='QA-001'")).rows[0]))
    }catch{res.writeHead(500).end()}
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  return server
}
