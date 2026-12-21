import pg from 'pg'
import net from 'node:net'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {resolve} from 'node:path'
import {writeFileSync,unlinkSync,readFileSync,realpathSync,existsSync,lstatSync} from 'node:fs'
import assert from 'node:assert/strict'

export function isolated(){
  for(const key of Object.keys(process.env)) if(/^(PG[A-Z_]+|DATABASE_URL|DB_URL)$/i.test(key)) throw Error('External database settings refused: '+key)
}
// Only stop the cluster initialized here. Never follow a substituted directory,
// a copied PID file, or a different postgres instance on a recycled port.
export function ownedCluster(dir:string,token:string,port:number){
  const data=resolve(dir,'data')
  assert(/^\.local\/run-[a-f0-9-]{36}$/.test(dir))
  for(const p of ['.local',dir,data,`${data}/postmaster.pid`,`${data}/postmaster.opts`])assert(!lstatSync(p).isSymbolicLink())
  const [pid,location,,bound]=readFileSync(`${data}/postmaster.pid`,'utf8').split(/\r?\n/)
  assert(/^[1-9]\d*$/.test(pid)&&Number(bound)===port)
  assert.equal(realpathSync(location),realpathSync(data))
  const opts=readFileSync(`${data}/postmaster.opts`,'utf8')
  assert(opts.includes(`cluster_name=${token}`))
  return pid
}
export async function database(dir:string,clients:pg.Client[],cleanup:Function[],state,inject=false){
  isolated()
  const host='127.0.0.1', database='aiqa_test'
  const socket=net.createServer().listen(0,host)
  await once(socket,'listening');const port=socket.address().port;socket.close()
  const pw=()=>randomBytes(24).toString('hex')
  const owner=pw(),writer=pw(),reader=pw()
  const bin=resolve('node_modules/@embedded-postgres/windows-x64/native/bin')
  const call=(cmd,...args)=>execFileSync(`${bin}/${cmd}.exe`,['-D','data',...args],{cwd:dir,stdio:'ignore',timeout:45000})
  writeFileSync(`${dir}/pw`,owner,{flag:'wx'})
  try {call('initdb','-U','seed','--auth=scram-sha-256','--pwfile=pw','--no-locale','-E','UTF8')}
  finally{unlinkSync(`${dir}/pw`)}
  const token=randomBytes(16).toString('hex')
  let pid:string|undefined
  state.database='unverified'
  // Register BEFORE start: pg_ctl may throw after postgres has already started.
  cleanup.push(()=>{
    const current=ownedCluster(dir,token,port)
    if(pid)assert.equal(current,pid)
    call('pg_ctl','status')
    call('pg_ctl','-m','fast','-w','stop')
    assert(!existsSync(`${dir}/data/postmaster.pid`))
    state.database='stopped'
  })
  call('pg_ctl','-l','pg.log','-o',`-h ${host} -p ${port} -c cluster_name=${token}`,'-w','start')
  if(inject)throw Error('simulated partial startup')
  pid=ownedCluster(dir,token,port)
  async function connect(user,password,db=database){
    const c=new pg.Client({host,port,database:db,user,password,ssl:false,connectionTimeoutMillis:3000})
    await c.connect();clients.push(c);return c
  }
  const bootstrap=await connect('seed',owner,'postgres')
  await bootstrap.query('CREATE DATABASE aiqa_test')
  const seed=await connect('seed',owner)
  await seed.query(`REVOKE ALL ON DATABASE aiqa_test FROM PUBLIC;
    CREATE ROLE app LOGIN PASSWORD '${writer}'; CREATE ROLE evidence LOGIN PASSWORD '${reader}';
    ALTER ROLE evidence SET default_transaction_read_only=on;
    GRANT CONNECT ON DATABASE aiqa_test TO app,evidence;
    CREATE TABLE orders(id text PRIMARY KEY,state text NOT NULL);
    INSERT INTO orders VALUES('QA-001','DRAFT');
    GRANT SELECT ON orders TO evidence,app; GRANT UPDATE(state) ON orders TO app;`)
  const audit=await connect('evidence',reader)
  await audit.query('BEGIN READ WRITE')
  await assert.rejects(audit.query('UPDATE orders SET state=state WHERE false'),{code:'42501'})
  await audit.query('ROLLBACK')
  const app=await connect('app',writer)
  await assert.rejects(app.query('DELETE FROM orders WHERE false'),{code:'42501'})
  console.log('PostgreSQL',port,'evidence UPDATE and app DELETE denied 42501')
  return {app,read:{host,port,database,user:'evidence',password:reader,ssl:false,connectionTimeoutMillis:3000}}
}
