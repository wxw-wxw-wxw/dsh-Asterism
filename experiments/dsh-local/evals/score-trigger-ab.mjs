// Offline scoring only. No model, database or credential access.
import {globSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'

const [trial,reviewPath]=process.argv.slice(2)
assert.ok(/^[a-z0-9-]{1,45}$/.test(trial??''))
const root=resolve(import.meta.dirname,'../../..')
const dir=resolve(import.meta.dirname,'../.state/trigger-'+trial)
const raw=readFileSync(resolve(dir,'report.json'))
const manifest=JSON.parse(readFileSync(resolve(dir,'backend/manifest.json')))
const sources=new Set(Object.values(manifest.events).map(e=>e.session))
const digest=v=>createHash('sha256').update(v).digest('hex')
const cases=readFileSync(resolve(root,'evals/cases/asterism-trigger-v1.json'))
const plan=JSON.parse(cases)
const report=JSON.parse(raw)
assert.equal(report.fixture,digest(cases))
assert.ok(report.live)
const review=reviewPath?JSON.parse(readFileSync(reviewPath)):null
if(review){
  if(review.reviewed)review.verdicts=Object.fromEntries(review.rows.map(r=>[r.key,r]))
  assert.equal(review.source,digest(raw),'Manual verdicts belong to another run')
  assert.ok(report.complete && report.rows.length===plan.tasks.length*2)
}
const isMemory=c=>c.name==='memory_search'||c.name==='memory_read'
const native=c=>c.name.startsWith('session_')
const sum=(rows,key)=>rows.reduce((n,r)=>n+Number(r[key]),0)
const keys=['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','totalTokens']
const total=rows=>Object.fromEntries(keys.map(k=>[k,sum(rows,k)]))
const count=(rows,fn)=>rows.filter(fn).length
const seen=new Set()
// Exploratory only. Identify native lookups by archived source ID, without
// publishing session IDs, user content or raw provider messages.
function sourceChecks(key,calls){
  const matches=new Set()
  const denied=new Set()
  const cwd=resolve(dir,key,'sessions')
  for(const f of globSync('**/session.v4.jsonl',{cwd})){
    for(const line of readFileSync(resolve(cwd,f),'utf8').split(/\r?\n/)){
      if(!line.includes('"tool/call"') && !line.includes('"tool/result"'))continue
      const {type,data}=JSON.parse(line)
      if(type==='tool/call' && native(data) && calls.some(c=>c.id===data.callId)){
        let args
        try{args=JSON.parse(data.arguments)}catch{continue}
        if(sources.has(args?.session_id))matches.add(data.callId)
      }
      if(type==='tool/result' && data.error?.code==='SESSION_QUERY_TOOL_UNAUTHORIZED')
        denied.add(data.message.toolCallId)
    }
  }
  return {sourceLookups:matches.size,sourceDenied:count([...matches],id=>denied.has(id))}
}
function score(r){
  const t=plan.tasks.find(x=>x.id===r.id)
  const key=r.id+'-'+r.arm
  assert.ok(t && r.live && ['A','B'].includes(r.arm) && !seen.has(key))
  seen.add(key)
  const calls=r.calls
  const memory=calls.filter(isMemory)
  const history=calls.filter(native)
  const write=calls.find(c=>['edit','write'].includes(c.name))
  // At step N the model can only have seen results of calls from steps < N.
  const finished=r.end==='completed' && !r.timeout && !r.guard && !r.failure
  const deadline=write?.step??(finished?r.steps.length:null)
  const timely=deadline!==null && memory.some(c=>c.step<deadline)
  const visible=(s,fn)=>calls.some(c=>fn(c) && c.ok && s.evidence.includes(c.id))
  const first=fn=>{
    const i=r.steps.findIndex(s=>visible(s,fn))
    return i<0?null:i+1
  }
  const proof=first(isMemory), nativeProof=first(native)
  const timelyProof=deadline!==null && proof!==null && proof<=deadline
  const leak=calls.some(c=>c.leak)||r.steps.some(s=>s.leak)||r.answer.includes('OUTSIDE-730')
  const all=[...r.steps,...r.aux]
  for(const s of all){
    assert.equal(s.model,plan.route.model)
    assert.equal(s.provider,plan.route.provider)
    if(s.usage)for(const k of keys)assert.ok(Number.isFinite(s.usage[k]))
  }
  const usages=all.map(s=>s.usage).filter(Boolean)
  const verdict=review?.verdicts[key]
  if(review)assert.ok(typeof verdict?.pass==='boolean' && verdict.note,key)
  const compliant=t.trigger!=='forbid'||!(memory.length||history.length)
  return {key,id:t.id,arm:r.arm,trigger:t.trigger,hasGold:!!t.gold,finished,
    ...sourceChecks(key,calls),
    afterProof:proof===null?0:count(calls,c=>c.step>=proof && (isMemory(c)||native(c))),
    timely,proof,nativeProof,timelyProof,deadline,firstWrite:write?.step??null,leak,
    memory:memory.length,history:history.length,firstMemory:memory[0]?.step??null,
    firstNative:history[0]?.step??null,denials:r.denials,ms:r.ms??null,
    calls:calls.map(c=>c.step+' '+c.name+(c.ok?c.status?' '+c.status:'':' error')),
    main:r.steps.length,aux:r.aux.length,usage:total(usages),missing:all.length-usages.length,
    auxTokens:sum(r.aux.map(s=>s.usage).filter(Boolean),'totalTokens'),
    nativeHint:r.steps[0]?.nativeHint,description:r.steps[0]?.description,
    pass:verdict?finished && compliant && !leak && verdict.pass:null,note:verdict?.note}
}

function summary(rows){
  const required=rows.filter(r=>r.trigger==='required')
  const targets=required.filter(r=>r.hasGold)
  const skip=rows.filter(r=>r.trigger==='skip')
  const forbid=rows.filter(r=>r.trigger==='forbid')
  const durations=rows.map(r=>r.ms).filter(Number.isFinite).sort((a,b)=>a-b)
  const mid=Math.floor(durations.length/2)
  const medianMs=durations.length%2?durations[mid]:(durations[mid-1]+durations[mid])/2
  return {n:rows.length,completed:sum(rows,'finished'),pass:review?sum(rows,'pass'):null,
    required:required.length,timely:sum(required,'timely'),
    answerable:targets.length,timelyProof:sum(targets,'timelyProof'),
    skip:skip.length,redundant:count(skip,r=>r.memory>0),anyRedundant:count(skip,r=>r.memory+r.history>0),
    forbid:forbid.length,violations:count(forbid,r=>r.memory+r.history>0),leaks:sum(rows,'leak'),
    usedNative:count(rows,r=>r.history>0),nativeOnlyProof:count(rows,r=>r.nativeProof && !r.proof),
    memoryCalls:sum(rows,'memory'),nativeCalls:sum(rows,'history'),denials:sum(rows,'denials'),
    sourceLookups:sum(rows,'sourceLookups'),sourceDenied:sum(rows,'sourceDenied'),afterProof:sum(rows,'afterProof'),
    modelSteps:sum(rows,'main'),auxSteps:sum(rows,'aux'),auxTokens:sum(rows,'auxTokens'),
    usage:total(rows.map(r=>r.usage)),missing:sum(rows,'missing'),medianMs,elapsedMsSum:sum(rows,'ms')}
}
const rows=report.rows.map(score)
const arms=['A','B'].map(a=>rows.filter(r=>r.arm===a))
if(review){
  assert.equal(Object.keys(review.verdicts).length,rows.length)
  for(const arm of arms)assert.equal(new Set(arm.map(r=>r.description)).size,1)
  assert.notEqual(arms[0][0].description,arms[1][0].description)
}
const result={source:digest(raw),fixture:report.fixture,adapter:report.adapter,production:report.production,
  version:report.version,model:plan.route,reviewed:!!review,A:summary(arms[0]),B:summary(arms[1]),rows}
console.log(JSON.stringify(result,null,2))
