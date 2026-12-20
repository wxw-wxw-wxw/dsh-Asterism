import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync,mkdirSync,mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import assert from 'node:assert/strict'
const runtime=resolve(import.meta.dirname,'..'), root=resolve(runtime,'../..')
const [mode,id]=process.argv.slice(2)
assert.ok(['--probe','--live'].includes(mode) && /^[a-z0-9-]{1,45}$/.test(id))
const live=mode==='--live'
const fixture=join(root,'evals/cases/asterism-trigger-v1.json')
const read=p=>JSON.parse(readFileSync(p))
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex')
const plan=read(fixture)
const state=join(runtime,'.state'), cache=join(state,'em014-b')
const dir=join(state,'trigger-'+id), server=join(dir,'backend')
mkdirSync(dir)
const revision='46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'
const model=join(cache,'model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots',revision)
assert.ok(existsSync(model))
const env={...process.env,PYTHONPATH:[join(root,'backend'),join(root,'backend/.venv/Lib/site-packages'),
  join(cache,'venv/Lib/site-packages')].join(';'),HF_HUB_OFFLINE:'1',ANONYMIZED_TELEMETRY:'FALSE',
  MEMORYHUB_CHROMA_PATH:'',MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH:'0',MEMORYHUB_EMBEDDING_MODEL:'BAAI/bge-small-zh-v1.5',
  MEMORYHUB_EMBEDDING_REVISION:revision,MEMORYHUB_EMBEDDING_MODEL_DIR:model}
function launch(exe,args,cwd,extra={}){
  const child=spawn(exe,args,{windowsHide:true,stdio:['pipe','pipe','pipe'],cwd,env:{...env,...extra}})
  let log=''
  for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{log=(log+b).slice(-12000)})
  const closed=new Promise(done=>child.once('close',done))
  return {child,closed,async ready(pattern,ms){
    for(let start=Date.now(); Date.now()-start<ms && child.exitCode===null;){
      if(pattern.test(log))return
      await wait(120)
    }
    throw new Error('startup failed '+String(child.exitCode)+' '+log.split('\n').filter(s=>/Error|Exception|failure/i.test(s))
      .map(s=>s.replace(/(token|key|authorization|secret).*/ig,'[redacted]').slice(0,135)).slice(-5).join(' '))
  },async stop(){if(child.exitCode===null){child.stdin.end();if(!await Promise.race([closed.then(()=>true),wait(2000,false)]))child.kill()}await closed}}
}
const report={fixture:hash(fixture),adapter:hash(join(runtime,'evals/trigger-agent.ts')),production:hash(join(runtime,'plugins/memory-tools/src/index.ts')),
  live,version:'0.2.2-rc.1',rows:[]}
const output=join(dir,'report.json')
const save=()=>writeFileSync(output,JSON.stringify(report,null,2))
const back=launch(join(root,'backend/.venv/Scripts/python.exe'),['-X','utf8',join(root,'evals/serve_asterism_event_recall_arm.py'),server,live?'hybrid':'literal','--fixture',fixture],root)
let halt=false
try{
  await back.ready(/ASTERISM_ARM_READY/,160000)
  const manifest=read(join(server,'manifest.json'))
  const {origin,libraries}=manifest
  const foreign=['OUTSIDE-730',manifest.events['distractor-other'].id,manifest.events['distractor-other'].session]
  console.log('ready',report.fixture)
  async function one(item,arm,workspace){
    const folder=join(dir,item.id+'-'+arm)
    mkdirSync(folder)
    writeFileSync(join(workspace,item.file),item.content+'\n')
    const patch=join(folder,'eval.patch.yml')
    writeFileSync(patch,JSON.stringify([
      {insert:[{id:'asterism-trigger-agent',name:join(runtime,'evals/trigger-agent.ts'),config:{
        dir:folder,item,workspace,arm,live,origin,library:libraries['holdout-project'],foreign,
        opening:plan.opening,variant:plan.variant}}]},
      {id:'llm-retry',disabled:true},
      {id:'tool-fs',disabled:false},
      {id:'tool-fs-search',disabled:false},
      {insert:[{id:'trigger-session-tools',name:'@deepseek-ai/dsh-tool-session-query'}]},
      {id:'session-telemetry-otel',disabled:true},
      {id:'session-persistence-jsonl',config:{root:join(folder,'sessions'),compression:'none'}},
      {id:'session-query-sqlite',config:{openAt:'first-search',path:':memory:'}},
      {id:'storage-json',config:{root:join(folder,'storages')}}
    ]))
    const host=launch(process.execPath,[join(runtime,'node_modules/@deepseek-ai/dsh/lib/bin.js'),'web','--patch',patch,'--host','127.0.0.1','--port','0','--no-open'],workspace,
      {DSH_HOME:state,DSH_AGENTS_HOME:join(folder,'agents'),MEMORYHUB_DATABASE_URL:'sqlite:///'+join(folder,'host.db').replaceAll('\\','/')})
    try{
      await host.ready(/dsh web: http:\/\/127\.0\.0\.1:\d+/,50000)
      writeFileSync(join(folder,'start'),'')
      for(let start=Date.now();!existsSync(join(folder,'finished'));){
        if(host.child.exitCode!==null||Date.now()-start>110000)throw new Error('host-interrupted '+item.id+' '+arm)
        await wait(120)
      }
      const r=read(join(folder,'row.json'))
      report.rows.push(r);save()
      console.log(report.rows.length,item.id,arm,r.end,r.steps.length,r.calls.map(c=>c.name+(c.ok?'':'!')).join(','),r.ms)
      if(!live)console.log(JSON.stringify(r).slice(0,1350),r.file)
      if(r.guard || r.failure || !r.steps.length || r.end==='error' && !r.timeout){
        halt=true
        console.log('interrupted',r.guard,r.failure,r.errorStatus,r.errorCode,r.error,r.steps.at(-1)?.error)
      }
    }finally{await host.stop()}
  }
  async function pair(i){
    const workspace=mkdtempSync(join(tmpdir(),'asterism-sample-'))
    for(const arm of i%2?['B','A']:['A','B']){
      if(halt)return
      await one(plan.tasks[i],arm,workspace)
    }
  }
  if(!live){await pair(1);await pair(15)}
  else {
    await pair(0)
    let i=1
    const worker=async()=>{while(!halt && i<plan.tasks.length){try{await pair(i++)}catch(e){halt=true;throw e}}}
    const jobs=await Promise.allSettled([worker(),worker()])
    for(const job of jobs)if(job.status==='rejected')throw job.reason
  }
  if(halt)process.exitCode=1
  report.complete=!halt && report.rows.length===(live?32:4)
  save()
}finally{await back.stop()}
