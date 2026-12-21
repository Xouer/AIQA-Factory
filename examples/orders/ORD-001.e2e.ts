import {test} from '@e2e-dev/web'
import {expect} from 'e2e'
import {writeFileSync} from 'node:fs'
import pg from 'pg'

test('ORD-001/v1',async({screen,browser,app})=>{
  const save=(name,value)=>writeFileSync(`${process.env.AIQA_OUT}/${name}.json`,JSON.stringify(value,null,2),{flag:'wx'})
  const field=(name)=>screen.getByTestId(name)
  const id='QA-001',url=`**/orders/${id}`
  await app.open('/')
  await expect(field('loading')).toHaveText('已加载')
  await expect(field('id')).toHaveText(id)
  const initial=await field('state').textContent()
  save('initial',{id,state:initial});expect(initial).toBe('DRAFT')
  const [post]=await Promise.all([
    browser.waitForResponse({method:'POST',url}),screen.getByRole('button',{name:'提交'}).tap()
  ])
  const {id:written,message}=await post.json()
  save('post',{method:post.request.method,http:post.status,id:written,message})
  expect(post.status).toBe(200);expect(written).toBe(id);expect(message).toBe('保存成功')
  await expect(field('toast')).toHaveText('保存成功')
  save('toast',{text:await field('toast').textContent()})
  await app.screenshot('saved')

  const start=performance.now()
  const remaining=()=>{
    const ms=Math.floor(5000-(performance.now()-start))
    if(ms<=0)throw Error('reopen timeout')
    return ms
  }
  let page,query
  try {
    const [response]=await Promise.all([
      browser.waitForResponse(async r=>{
        if(r.request.method!=='GET'||!r.url.endsWith('/orders/'+id))return false
        await r.body();return true
      },{timeout:remaining()}),
      screen.getByRole('button',{name:'重新打开'}).tap()
    ])
    const data=await response.json()
    query=data.state
    save('query',{method:response.request.method,http:response.status,id:data.id,state:query})
    expect(response.status).toBe(200);expect(data.id).toBe(id)
    await expect(field('loading')).toHaveText('已加载',{timeout:remaining()})
    await expect(field('id')).toHaveText(id,{timeout:remaining()})
    page=await field('state').textContent()
    remaining()
    save('page',{id,state:page,loaded:true,elapsedMs:Math.round(performance.now()-start)})
  }catch(error){
    if(performance.now()-start>=4999||/timeout|timed out/i.test(error.message))save('timeout',{stage:'reopen',limitMs:5000})
    throw error
  }
  await app.screenshot('reopened')
  const config=JSON.parse(process.env.AIQA_READ)
  expect([config.host,config.database,config.user]).toEqual(['127.0.0.1','aiqa_test','evidence'])
  const db=new pg.Client(config)
  await db.connect()
  try {
    const {rows}=await db.query(`SELECT id,state,current_user AS actor,current_setting('transaction_read_only') AS readonly FROM orders WHERE id=$1`,[id])
    save('db',rows);expect(rows.length).toBe(1)
    const row=rows[0]
    expect([row.id,row.actor,row.readonly]).toEqual([id,'evidence','on'])
    expect({checkpoint:'ORD-001 persistence',page,query,database:row.state}).toEqual({
      checkpoint:'ORD-001 persistence',page:'SUBMITTED',query:'SUBMITTED',database:'SUBMITTED'
    })
  }finally{await db.end()}
})
