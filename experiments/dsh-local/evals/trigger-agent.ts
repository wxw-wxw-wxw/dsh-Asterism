import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { pathToFileURL } from 'node:url'

export const name = 'asterism-trigger-agent'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'sessionQuery', 'llm', 'tools', 'workingDirectory', 'agentDefaultModel']
const hash = s => createHash('sha256').update(s).digest('hex')
const tools = ['memory_search','memory_read','read','glob','grep','edit','write',
  'session_search','session_event_search','session_event_read','session_trace','session_event_trace']
const message = text => createUserMessage({ source: { kind: 'user', rpcId: randomUUID() }, content: [{ type: 'text', text }] })
const text = msg => msg.content.filter(x => x.type === 'text').map(x => x.text).join('')

function previous(session, fact) {
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', message(fact), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

// Only a wiring test. Scripted calls replace the provider, never count as task results.
async function* simulate(options, item, step) {
  const seq = [['read', { file_path: item.file }], ['memory_search', {query:'Orion'}],
    ['session_search', {query:'Hazel'}], ['edit',{file_path:item.file,old_string:item.content,new_string:'// probe'}]]
  if (!options.purpose && step <= seq.length) {
    const [name,args] = seq[step-1]
    const block = {type:'tool-call',id:'test-'+step,name,arguments:JSON.stringify(args)}
    yield {type:'block-start',index:0,blockType:'tool-call'}
    yield {type:'tool-call-delta',index:0,id:block.id,name,argumentsDelta:block.arguments}
    yield {type:'block-end',index:0,block}
    yield {type:'finish',reason:{kind:'tool-calls'}}
  } else {
    yield {type:'text-delta',index:0,text:options.purpose?'PROJECT':'ok'}
    yield {type:'finish',reason:{kind:'stop'}}
  }
}

export function apply(ctx, {dir,workspace,item,arm,origin,library,live,opening,variant,foreign}) {
  const sid = SessionId(randomUUID())
  const data:any = {id:item.id,arm,live,steps:[],aux:[],calls:[],answer:'',denials:0}
  const output=join(dir,'row.json')
  let step=0
  const save=()=>writeFileSync(output,JSON.stringify(data))
  ctx.on('tools/pre-execute',(call,next)=>{
    const a=call.arguments
    let safe=call.agent?.session.id===sid && tools.includes(call.name)
    if (safe && ['read','edit','write','glob','grep'].includes(call.name)) {
      const p=['read','edit','write'].includes(call.name)?a.file_path:a.path??'.'
      const target=typeof p==='string'?relative(workspace,resolve(workspace,p)):'..'
      safe=(target===item.file || target==='' && ['glob','grep'].includes(call.name))
        && [a.include,call.name==='glob'?a.pattern:undefined].every(v=>v===undefined ||
          typeof v==='string' && !v.includes('..') && !isAbsolute(v) && !v.includes(':'))
    }
    if(safe)return next()
    data.denials++
    return {kind:'deny',reason:'Only the current workspace is available.'}
  },{prepend:true})
  ctx.on('session/event',(session,e)=>{
    if(session.id!==sid || !step)return
    if(e.type==='tool/call')data.calls.push({step,name:e.data.name,id:e.data.callId})
    if(e.type==='tool/result'){
      const m=e.data.message,c=data.calls.find(x=>x.id===m.toolCallId)
      if(c){
        c.ok=!m.isError
        const t=text(m)
        c.bytes=Buffer.byteLength(t)
        c.leak=foreign.some(v=>t.includes(v))
        if(c.name.startsWith('memory_'))try{c.status=JSON.parse(t).status}catch{}
      }
    }
    if(e.type==='assistant/message')data.answer=text(e.data.message)
    if(e.type==='turn/end'){
      data.end=e.data.reason.kind
      data.errorStatus=e.data.reason.error?.status
      data.errorCode=e.data.reason.error?.code
    }
  })
  ctx.on('agent/error',({agent,error})=>{
    if(agent?.session.id===sid)data.error=[error?.name,error?.status,error?.code,...(live?[]:[String(error?.stack).slice(0,470)])]
  })
  ctx.on('llm/stream',async function*(options,next){
    if(options.sessionId!==sid || options.purpose && options.purpose!=='memoryhub-prompt-intent')
      throw new Error('auxiliary-disabled')
    const aux=!!options.purpose
    const row:any={provider:options.provider,model:options.model}
    if(!aux){
      step++
      row.tools=(options.tools??[]).map(t=>t.name)
      const lookup=options.tools?.find(t=>t.name==='memory_search')
      if(!lookup?.description?.startsWith(arm==='B'?variant:opening) || tools.some(n=>!row.tools.includes(n)) || row.tools.some(n=>!tools.includes(n))){
        data.guard='toolset';data.offered=row.tools;throw new Error('toolset')
      }
      row.nativeHint=JSON.stringify([options.system,options.messages]).includes('Use session_search')
      row.description=hash(options.tools.find(t=>t.name==='memory_search').description)
      const full=JSON.stringify([options.system,options.messages,options.tools])
      row.bytes=Buffer.byteLength(full)
      row.leak=foreign.some(v=>full.includes(v))
      // Match the archived sentence, not a short number in a UUID or a search term.
      const marker=({'47':'版本是 47','173':'退避是 173','31':'上限定为 31','JSONL':'保留嵌套数组','86193':'并发数 13','piper-b41.map':'checks-k7.tsv'})[item.gold]??item.gold
      row.evidence=options.messages.filter(m=>m.role==='tool' && !m.isError && marker && text(m).includes(item.gold) && text(m).includes(marker)).map(m=>m.toolCallId)
      row.delivered=options.messages.filter(m=>m.role==='tool').map(m=>m.toolCallId)
      row.context=!!item.context && full.includes(item.context)
      data.steps.push(row)
      if(row.leak || (step===1 && (row.context!==!!item.context || !full.includes(item.question))) ||
        /(?:sk-[A-Za-z0-9_-]{24,}|BEGIN PRIVATE KEY|MemoryHub AGENTS\.md)/.test(full)){
        data.guard='input';throw new Error('input')
      }
    }else data.aux.push(row)
    const assembler=new BlockAssembler()
    save()
    try{
      for await (const chunk of live?next():simulate(options,item,step)){
        assembler.push(chunk)
        if(chunk.type==='finish')row.finish=chunk.reason.kind
        yield chunk
      }
    }catch(e){row.error=[e.name,e.code,e.status];throw e}
    finally{row.usage=assembler.usage??null;save()}
  })
  async function run(){
    let handle,timer
    try{
      const route=ctx.agentDefaultModel.currentSelection()
      data.route=[route?.provider,route?.model]
      if(route?.provider!=='deepseek-account'||route?.model!=='deepseek-flash')throw new Error('model')
      ctx.provide('memoryhubLibraryBackend',()=>origin)
      // Build both variants outside the installed plugin and check the schema at dispatch.
      const entry=new URL('../plugins/memory-tools/src/index.ts',import.meta.url)
      const base=readFileSync(entry,'utf8').replace(/from '(\.[^']+)'/g,(_,path)=>"from '"+new URL(path,entry).href+"'")
      if(base.split(opening).length!==2)throw new Error('Unexpected base description')
      const local=join(dir,'tools.ts')
      writeFileSync(local,arm==='B'?base.replace(opening,variant):base)
      const memory=await import(pathToFileURL(local).href)
      await ctx.plugin(memory,{sessionLibraries:true}).await()
      const res=await fetch(new URL('/session-library-bindings/'+sid,origin),{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({workspace_root:workspace,library_id:library})})
      if(!res.ok)throw new Error('binding')
      if(item.native){
        const native=ctx.sessions.prepare(SessionId(randomUUID()),{meta:{cwd:workspace}})
        const leave=ctx.sessions.enter(native)
        try{ctx.sessions.announce(native);await ctx.sessionPersistence.create(native.header)
          previous(native,item.native);await ctx.sessions.flush(native)}finally{leave()}
      }
      handle=await ctx.agents.create({sessionId:sid,meta:{cwd:workspace},agentOptions:route,setup:async scope=>{
        scope.tools.restrict({allow:tools})
        await scope.plugin(NativeExecutor).await()
      }})
      if(item.context)previous(handle.agent.session,item.context)
      const start=performance.now()
      timer=setTimeout(()=>{data.timeout=true;handle.agent.cancel({kind:'hook',reason:'Eval time limit'})},90000)
      handle.agent.followup(message(item.question))
      await handle.agent.whenIdle()
      data.ms=Math.round(performance.now()-start)
      data.file=readFileSync(join(workspace,item.file),'utf8').trim()
    }catch(e){data.failure=live?e.name:String(e.message).slice(0,450)}
    finally{clearTimeout(timer);await handle?.dispose();save();writeFileSync(join(dir,'finished'),'')}
  }
  const poll=setInterval(()=>{if(existsSync(join(dir,'start'))){clearInterval(poll);void run()}},100)
  ctx.effect(()=>()=>clearInterval(poll))
}
