import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const script=fileURLToPath(import.meta.url)
const repository=path.resolve(path.dirname(script),'..')
const root=process.env.NATIVE_WORKFLOW_SDK_ROOT
const sessionId='workflow-native-sdk-owner', ownerScope='workflow-native-sdk-fixture-owner'
const provider='native-workflow-sdk-fixture'
const sandbox={docker:process.env.NATIVE_WORKFLOW_SDK_DOCKER,image:process.env.NATIVE_WORKFLOW_SDK_IMAGE,socket:process.env.NATIVE_WORKFLOW_SDK_SOCKET}
const realDocker=Object.values(sandbox).some(Boolean)
if(realDocker)assert.ok(Object.values(sandbox).every(Boolean),'Docker fixture requires explicit binary path, immutable image ID and socket path')
const evidence={networkCalls:0,offlineModelCalls:0,developmentTurns:0,recoveredTurns:0,wakeTurns:0,sandbox:realDocker?'docker':'mock'}
const tasks=[]
const developmentPermissions=new Map()
const sdk=root?await import(pathToFileURL(path.join(process.env.NATIVE_WORKFLOW_SDK_MODULES,'@deepseek-ai/dsh-llm/lib/index.js')).href):{}
const source=String.raw`import { createInterface } from 'node:readline'

const name = 'compare_thread_text'
const inputSchema = {
  type: 'object',
  properties: {before: {type: 'string'}, after: {type: 'string'}},
  required: ['before', 'after'],
  additionalProperties: false,
}
const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
const lines = value => value ? value.split(/\r\n?|\n/) : []
function remaining(input, reference) {
  const unmatched = lines(reference)
  return lines(input).filter(line => {
    const index = unmatched.indexOf(line)
    if (index === -1) return true
    unmatched.splice(index, 1)
    return false
  })
}
function reply({method, params}) {
  if (method === 'initialize') {
    const offered = params?.protocolVersion
    return {result: {protocolVersion:supported.includes(offered)?offered:supported.at(-1),
      capabilities:{tools:{}},serverInfo:{name:'synthetic-compare',version:'1.0.0'}}}
  }
  if (method === 'ping') return {result:{}}
  if (method === 'tools/list') return {result:{tools:[{name,inputSchema}]}}
  if (method !== 'tools/call') return {error:{code:-32601,message:'Unknown method'}}
  const {before,after} = params?.arguments ?? {}
  if (params?.name !== name || typeof before !== 'string' || typeof after !== 'string' ||
      Object.keys(params.arguments).length !== 2) return {error:{code:-32602,message:'Expected before and after strings'}}
  const value = {removed:remaining(before,after),added:remaining(after,before)}
  return {result:{content:[{type:'text',text:JSON.stringify(value)}]}}
}

for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  const request = JSON.parse(line)
  if (!Object.hasOwn(request,'id')) continue
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,...reply(request)})+'\n')
}`
const sampleBefore='workflow fixture original\nBefore',sampleAfter='workflow fixture original\nAfter'
const tool=(operation,args={})=>({operation,...args})
const comparisonGoal='复核合成公开帖文的原文差异',fixtureCredential='fixture-cookie-do-not-copy'
const wakeGoal='到点整理两列合成测试物品的合计数量'
const integerShape=keys=>({type:'object',properties:Object.fromEntries(keys.map(key=>[key,{type:'integer'}])),
  required:keys,additionalProperties:false})
const wakeDefinition={name:'wake_inventory_total',description:'计算两列物品合计数量。',
  inputSchema:integerShape(['left','right']),outputSchema:integerShape(['total'])}
const wakeSpec={...wakeDefinition,
  fixtures:[{input:{left:2,right:3},expected:{total:5}},{input:{left:0,right:9},expected:{total:9}}]}
const wakeInput={left:13,right:29},wakeResult={total:42}
const wakeSource=`import {createInterface} from 'node:readline'
const tool=${JSON.stringify(wakeDefinition)}
function reply({method,params}){
  if(method==='initialize')return {result:{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:tool.name,version:'1.0.0'}}}
  if(method==='ping')return {result:{}}
  if(method==='tools/list')return {result:{tools:[tool]}}
  if(method!=='tools/call')return {error:{code:-32601,message:'Unknown method'}}
  const input=params?.arguments
  if(params?.name!==tool.name||!input||Object.keys(input).length!==2||
     !Number.isSafeInteger(input.left)||!Number.isSafeInteger(input.right))return {error:{code:-32602,message:'Expected two integers'}}
  return {result:{structuredContent:{total:input.left+input.right}}}
}
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  const request=JSON.parse(line)
  if(Object.hasOwn(request,'id'))process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,...reply(request)})+'\\n')
}`

function verifiedGoalInWake(messages){
  const wakeIndex=messages.findLastIndex(message=>message.role==='user'&&message.source?.kind==='schedule')
  if(wakeIndex<0)return false
  return messages.slice(wakeIndex+1).some(message=>message.role==='tool'&&!message.isError&&(message.content??[]).some(block=>{
    if(block.type!=='text')return false
    try{
      const result=JSON.parse(block.text)
      return result.status==='due'&&result.reason===wakeGoal&&!!result.event_id
    }catch{return false}
  }))
}

class OfflineModel extends (sdk.LlmAdapter??class{}) {
  async listModels(provider){return [{provider,id:'offline',name:'offline'}]}
  async resolveModel(provider,model){return {provider,id:model,name:model}}
  async *stream(request){
    evidence.offlineModelCalls++
    if(request.sessionId.startsWith('companion-development-')){
      assert.equal(request.tools?.length??0,0)
      const input=JSON.stringify(request.messages)
      const isWakeDevelopment=input.includes(wakeSpec.name)
      if (isWakeDevelopment) {
        assert.ok(evidence.wakeIndependentlyProposed)
        assert.deepEqual(developmentPermissions.get(request.sessionId),{sandbox:'read-only',approval:'never'})
        const visibleText=request.messages.flatMap(message=>message.content??[])
          .filter(block=>block.type==='text').map(block=>block.text).join('\n')
        assert.ok(!visibleText.includes(JSON.stringify(wakeInput)),'saved invocation input must stay out of the authoring request')
      } else {
        assert.match(input,/compare_thread_text/)
        assert.ok(!input.includes(sampleBefore.split('\n')[0]))
      }
      evidence.developmentTurns++
      yield {type:'text-delta',index:0,text:`\`\`\`js\n${isWakeDevelopment?wakeSource:source}\n\`\`\``}
    }else{
      assert.equal(request.sessionId,sessionId)
      let next=tasks.shift()
      if(!next&&!evidence.wakeIndependentlyProposed&&verifiedGoalInWake(request.messages)){
        evidence.wakeIndependentlyProposed=true
        next=tool('build',{tool_spec:wakeSpec,input:wakeInput,reason:'为了完成提醒中的合计目标'})
      }
      if(next){
        assert.ok(request.tools?.some(item=>item.name==='companion_workflow'))
        if(next.operation==='invoke'){
          const restored=request.messages.findLast(message=>message.source?.kind==='plugin:companion-workflow')
          const notice=(restored?.content??[]).filter(part=>part.type==='text').map(part=>part.text).join('\n')
          const original=JSON.parse(notice.split('\n').at(-1))
          assert.equal(original.event_id,restored.source.event_id)
          assert.equal(original.decision_revision,1)
          assert.ok(original.original_task_id)
          assert.ok(!notice.includes(fixtureCredential))
          if(evidence.recoveredTurns===1){
            assert.ok(original.goal.startsWith(comparisonGoal))
            assert.notEqual(original.snapshot_refs.before,original.snapshot_refs.after)
          }else{
            assert.equal(original.goal,'为了完成提醒中的合计目标')
          }
          evidence.recoveredGoalNotices=(evidence.recoveredGoalNotices??0)+1
        }
        yield {type:'tool-call-delta',index:0,id:`workflow-sdk-${next.operation}-${evidence.offlineModelCalls}`,
          name:'companion_workflow',argumentsDelta:JSON.stringify(next)}
      }else yield {type:'text-delta',index:0,text:'已处理合成任务。'}
    }
    yield {type:'finish',reason:{kind:'stop'}}
  }
}

export const name=provider
export const inject=['llm','systemPrompt','tools','agents','sessions','attachments','agentPresets','workspaceRegistry','agentDefaultModel','sessionPersistence','schedule']
export function apply(ctx){
  assert.ok(root&&process.env.HOME.startsWith(root+path.sep)&&process.env.DSH_HOME.startsWith(root+path.sep),'requires isolated profile')
  const save=()=>fs.writeFileSync(path.join(root,'evidence.json'),JSON.stringify(evidence)+'\n')
  globalThis.fetch=async()=>{evidence.networkCalls++;throw Error('workflow SDK fixture forbids network')}
  ctx.llm.registerAdapter([provider],new OfflineModel())
  const errors=[]
  ctx.on('session/event',(session,event)=>{
    if(session.id!==sessionId&&!session.id.startsWith('companion-development-'))return
    if(session.id.startsWith('companion-development-')&&['sandbox/mode','approval/policy'].includes(event.type)){
      const permissions=developmentPermissions.get(session.id)??{}
      if(event.type==='sandbox/mode')permissions.sandbox=event.data.mode
      else permissions.approval=event.data.policy
      developmentPermissions.set(session.id,permissions)
    }
    if(event.type==='turn/end'&&event.data.reason?.kind==='error')errors.push(event.data.reason.error)
    if(event.type==='tool/result'&&event.data.message?.isError)errors.push(event.data.message.content)
    if(session.id!==sessionId||event.type!=='user/message')return
    const source=(event.data.message??event.data).source
    if(source?.kind==='plugin:companion-workflow')evidence.recoveredTurns++
    if(source?.kind==='schedule')evidence.wakeTurns++
  })
  setTimeout(async()=>{
    let core,store
    try{
      await ctx.get('loader')?.await?.()
      await import(pathToFileURL(path.join(repository,'host-peers.mjs')).href)
      const [{NativeStore},{initNativeDefaults},{createNativeCore}]=await Promise.all(['store','defaults','core']
        .map(file=>import(pathToFileURL(path.join(repository,'native',file+'.mjs')).href)))
      const {workflowToolSpecDigest}=await import(pathToFileURL(path.join(repository,'native/workflow-tool-spec.mjs')).href)
      store=new NativeStore({file:path.join(root,'companion/native.sqlite'),create:true})
      initNativeDefaults(store,{owner:{id:ownerScope,display_name:'合成主人',identities:[]}})
      for(const id of ['activity','qq','tieba','bilibili']){
        const doc=store.getDocument(id)
        store.putDocument({id,type:doc.type,expected_revision:doc.revision,value:{...doc.value,enabled:false}})
      }
      core=createNativeCore(ctx,{store,runtime_root:path.join(root,'runtime'),audit_only:false,schedule:false,
        workflow:{enabled:true,allowCompare:true,...(realDocker?sandbox:{})},fetcher:globalThis.fetch})
      await core.start()
      await Promise.allSettled([...core.running])
      const {workflow:flow,session_controller:sessions,activity}=core.services
      assert.equal(core._ownerEntity(),ownerScope)
      const tieba=store.getDocument('tieba')
      store.putDocument({id:tieba.id,type:tieba.type,expected_revision:tieba.revision,value:{...tieba.value,enabled:true}})
      const backlog=Array.from({length:5},(_,index)=>activity.enqueueIncoming({
        platform:'tieba',kind:'incoming',trigger:'incoming',idempotency_key:'synthetic-comparison-backlog-'+index,
        target:{thread_id:String(123+index)},body:'隔离测试来信',human:true,
      }).task)
      assert.equal(core._workflowIdle(),false)
      let compared=0,wakeInvocations=0
      const comparison={removed:['Before'],added:['After']}
      const runtime=flow.mcp
      flow.mcp={
        async stage(input){
          assert.ok(input.source===source||input.source===wakeSource)
          return realDocker?runtime.stage(input):{digest:(input.source===source?'a':'b').repeat(64)}
        },
        async verify(input){
          if(input.spec){
            assert.equal(input.spec.name,wakeSpec.name)
            const proof=realDocker?await runtime.verify(input):{digest:input.digest,tool:wakeSpec.name,fixtures:3,spec_digest:workflowToolSpecDigest(wakeSpec)}
            evidence.wakeToolFixtures=proof.fixtures
            return proof
          }
          const proof=realDocker?await runtime.verify(input):{fixtures:6}
          evidence.verifiedFixtures=proof.fixtures
          return proof
        },
        async call(input){
          if(input.spec){
            assert.equal(input.spec.name,wakeSpec.name)
            assert.deepEqual(input.input,wakeInput)
            const result=realDocker?await runtime.call(input):wakeResult
            assert.deepEqual(result,wakeResult)
            wakeInvocations++
            return result
          }
          assert.deepEqual([input.before,input.after],[sampleBefore,sampleAfter])
          const result=realDocker?await runtime.call(input):comparison
          assert.deepEqual(result,comparison)
          compared++
          return result
        },
      }
      flow.assets={read(id){return {kind:'source',media_type:'text/plain',manifest:{platform:'tieba'},
        source_ref:'https://tieba.baidu.com/p/123',bytes:Buffer.from(JSON.stringify({records:[{floor:1,text:id==='before'?sampleBefore:sampleAfter}]}))}}}
      const snapshot=asset_id=>flow.captureSnapshot({thread_id:'123',topic:{text:'sample'},coordinates_available:true,asset_id},
        {session_id:sessionId,actor_entity_id:ownerScope,owner_authorized:true,in_home_workspace:true,source_scope:'user:fixture'}).workflow_snapshot_id
      await sessions.create({session_id:sessionId,workspace_id:core.workspace_ids.main,platform:'main',purpose:'workflow-native-sdk-fixture'})
      let agent=sessions.get(sessionId)
      const send=async(text,...tools)=>{
        tasks.push(...tools)
        agent.followup(sdk.createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}))
        await agent.whenIdle()
        assert.deepEqual(errors,[])
        assert.deepEqual(tasks,[])
      }
      await send('比较两次已读快照。',tool('build',{before:snapshot('before'),after:snapshot('after'),
        reason:comparisonGoal+'\nCookie: '+fixtureCredential}))
      core.activeTurns.add(sessionId)
      try{
        await flow.pulse()
        assert.equal(evidence.developmentTurns,0,'comparison waits for its initiating session')
      }finally{core.activeTurns.delete(sessionId)}
      await flow.pulse()
      assert.equal(evidence.developmentTurns,1)
      const [artifact]=flow.state.listArtifacts({owner_scope:ownerScope})
      assert.equal(artifact.status,'approved')
      assert.equal((await sessions.dispose({session_id:sessionId})).disposed,true)
      assert.equal(ctx.agents.get(sessionId),undefined)
      tasks.push(tool('invoke',{artifact_id:artifact.id}),tool('decide',{decision:'silence',reason:'完成后保持沉默'}))
      await flow.pulse()
      agent=ctx.agents.get(sessionId)
      assert.ok(agent,'host restored the original persisted session')
      await agent.whenIdle()
      assert.deepEqual(errors,[])
      assert.deepEqual(tasks,[])
      assert.equal(compared,1)
      assert.equal(evidence.recoveredTurns,1)
      const continuation=flow.state.getContinuation(artifact.event_id)
      assert.equal(continuation.status,'completed')
      assert.equal(continuation.dispatch_revision,1)
      assert.equal(flow.state.recordContinuationDecision(artifact.event_id,continuation.request_id,'silence','完成后保持沉默').duplicate,true)
      assert.equal(await ctx.sessions.flush(agent.session),true)
      const original=flow.state.getEvent(artifact.event_id)
      assert.equal(await flow.host.checkContinuation(original,continuation),true)
      assert.equal(await flow.host.checkContinuation(original,{...continuation,request_id:'wrong-request'}),false)
      evidence.persistedContinuationReceipt=true
      await flow.pulse()
      assert.equal(evidence.recoveredTurns,1)

      const dueAt=Date.now()+3_000
      await send('建立一个隔离测试提醒。',tool('wake',{due_at:new Date(dueAt).toISOString(),reason:'验证原生回执'}))
      tasks.push(tool('check_wake'),tool('decide',{decision:'stop',reason:'结束隔离测试'}))
      while(evidence.wakeTurns===0&&Date.now()<dueAt+8_000)await delay(50)
      assert.equal(evidence.wakeTurns,1)
      await agent.whenIdle()
      assert.deepEqual(errors,[])
      assert.deepEqual(tasks,[])
      assert.deepEqual(flow.state.listUndecidedWakes({limit:10}),[])
      const [schedule]=await ctx.schedule.catalog()
      const wake=flow.state.getWake(schedule.prompt.split(' ')[1])
      assert.equal(wake.status,'fired')
      assert.equal(flow.state.getDecision(wake.fired_event_id).kind,'stop')
      const receipt=await ctx.schedule.history({id:schedule.id,sessionId,limit:4})
      assert.equal(receipt.records[0].targetSessionId,sessionId)
      assert.equal(Date.parse(receipt.records[0].scheduledAt),dueAt)
      evidence.confirmedWakeReceipt=true

      const goalDueAt=Date.now()+3_500
      await send('到点帮我整理一下两列合成测试物品的合计数量。',
        tool('wake',{due_at:new Date(goalDueAt).toISOString(),reason:wakeGoal}))
      assert.equal(evidence.wakeIndependentlyProposed,undefined)
      tasks.push(tool('check_wake'))
      while(evidence.wakeTurns<2&&Date.now()<goalDueAt+8_000)await delay(50)
      assert.equal(evidence.wakeTurns,2)
      await agent.whenIdle()
      assert.deepEqual(errors,[])
      assert.deepEqual(tasks,[])
      assert.equal(evidence.wakeIndependentlyProposed,true)
      const goalSchedule=(await ctx.schedule.catalog()).find(row=>row.id!==schedule.id)
      assert.ok(goalSchedule)
      const goalWake=flow.state.getWake(goalSchedule.prompt.split(' ')[1])
      assert.equal(goalWake.status,'fired')
      const goalReceipt=await ctx.schedule.history({id:goalSchedule.id,sessionId,limit:4})
      const [goalJob]=flow.state.listReadyTools({keys:['generated_mcp']})
      assert.ok(goalJob)
      const goalEvent=flow.state.getEvent(goalJob.event_id).envelope
      assert.equal(goalEvent.parent_event_id,goalWake.event_id)
      assert.equal(goalEvent.wake_scope.fired_event_id,goalWake.fired_event_id)
      assert.equal(goalEvent.wake_scope.message_id,goalReceipt.records[0].messageId)
      assert.equal(goalEvent.session_id,sessionId)

      core.activeTurns.add(sessionId)
      try{
        await flow.pulse()
        assert.equal(flow.state.getTool(goalJob.id).status,'pending','wake development waits for its original turn to finish')
      }finally{core.activeTurns.delete(sessionId)}
      assert.equal(core._workflowIdle(),false)
      await flow.pulse()
      assert.equal(flow.state.getTool(goalJob.id).status,'completed')
      assert.equal(evidence.developmentTurns,2)
      const pending=flow.state.listArtifacts({owner_scope:ownerScope}).find(item=>item.event_id===goalJob.event_id)
      assert.equal(pending?.status,'pending','a verified wake tool may not approve itself')
      assert.equal(pending.body.verified,true)
      assert.equal(pending.body.fixtures,3)
      assert.equal(flow.state.getContinuation(goalJob.event_id).dispatch_revision,0)
      await flow.pulse()
      assert.equal(evidence.recoveredTurns,1)
      assert.equal(wakeInvocations,0)

      await send('允许启用工具 '+pending.id,tool('approve',{artifact_id:pending.id}))
      assert.equal(flow.state.getArtifact(pending.id,{owner_scope:ownerScope}).status,'approved')
      assert.equal(evidence.recoveredTurns,1,'approval alone does not deliver the continuation')
      tasks.push(tool('invoke',{artifact_id:pending.id}),tool('decide',{decision:'stop',reason:'提醒目标已完成'}))
      await flow.pulse()
      await agent.whenIdle()
      assert.deepEqual(errors,[])
      assert.deepEqual(tasks,[])
      assert.equal(evidence.recoveredTurns,2)
      assert.equal(wakeInvocations,1)
      const wakeContinuation=flow.state.getContinuation(goalJob.event_id)
      assert.equal(wakeContinuation.status,'completed')
      assert.equal(wakeContinuation.dispatch_revision,1)
      assert.equal(flow.state.getContinuationDecision(wakeContinuation.request_id).kind,'stop')
      await ctx.sessions.flush(agent.session)
      assert.equal(await flow.host.checkContinuation(flow.state.getEvent(goalJob.event_id),wakeContinuation),true)
      await flow.pulse()
      assert.equal(evidence.recoveredTurns,2)
      assert.equal(wakeInvocations,1)
      const proofDb=new DatabaseSync(flow.file,{readOnly:true})
      try{
        const outcomes=proofDb.prepare(`SELECT json_extract(envelope,'$.status') status FROM events
          WHERE source='continuation_turn_result' AND source_key IN (?,?) ORDER BY source_key`).all(continuation.request_id,wakeContinuation.request_id)
        assert.deepEqual(outcomes.map(row=>row.status),['completed','completed'])
        evidence.persistedContinuationTurnOutcomes=outcomes.length
        const receipts=proofDb.prepare(`SELECT json_extract(envelope,'$.result_digest') digest
          FROM events WHERE source='tool_result' AND json_extract(envelope,'$.parent_event_id')=?
          AND json_extract(envelope,'$.artifact_id')=?`).all(goalJob.event_id,pending.id)
        assert.deepEqual(receipts.map(row=>row.digest),[createHash('sha256').update(JSON.stringify(wakeResult)).digest('hex')])
        evidence.wakeToolInvocationReceipts=receipts.length
      }finally{proofDb.close()}
      evidence.wakeToolInvocations=wakeInvocations
      evidence.wakeAuthoringContinuedOnce=true
      assert.deepEqual(backlog.map(task=>activity.get(task.id)),backlog)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM actions').get().count,backlog.length)
      evidence.retainedQueuedTiebaTasks=backlog.length
    }catch(error){evidence.error=String(error.stack??error)}
    finally{
      try{await core?.close()}finally{store?.close();evidence.done=true;save()}
    }
  },250)
}

if(!root){
  const resources='/Applications/DeepSeek Harness.app/Contents/Resources'
  const cli=path.join(resources,'runtime/cli/bin/dsh')
  const modules=path.join(resources,'app.asar/dsh/node_modules')
  assert.ok(fs.existsSync(cli),'installed DSH CLI required')
  const fixture=fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()),'native-workflow-sdk-'))
  const home=path.join(fixture,'dsh-home'),osHome=path.join(fixture,'os-home'),work=path.join(fixture,'work')
  const profile=path.join(home,'profiles/web')
  for(const dir of [profile,osHome,work])fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(profile,'package.json'),JSON.stringify({name:provider,private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']}}}))
  fs.writeFileSync(path.join(profile,'cordis.yml'),'[]\n')
  fs.writeFileSync(path.join(profile,'cordis.patch.yml'),`- id: authorization\n  disabled: true\n- id: deepseek-account\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: offline\n- insert:\n    - id: ${provider}\n      name: ${script}\n`)
  fs.writeFileSync(path.join(home,'AGENTS.md'),'DSH workflow smoke fixture. Use synthetic data only.\n')
  const logs=['stdout.log','stderr.log'].map(name=>fs.openSync(path.join(fixture,name),'w'))
  const child=spawn(cli,['--profile','web','--host','127.0.0.1','--port','0','--no-open'],{cwd:work,
    env:{PATH:process.env.PATH,LANG:'zh_CN.UTF-8',TMPDIR:process.env.TMPDIR??'/tmp',HOME:osHome,DSH_HOME:home,
      NATIVE_WORKFLOW_SDK_ROOT:fixture,NATIVE_WORKFLOW_SDK_MODULES:modules,
      ...(realDocker?{NATIVE_WORKFLOW_SDK_DOCKER:sandbox.docker,NATIVE_WORKFLOW_SDK_IMAGE:sandbox.image,NATIVE_WORKFLOW_SDK_SOCKET:sandbox.socket}:{})},
    stdio:['ignore',...logs]})
  const timeout=setTimeout(()=>child.kill('SIGTERM'),realDocker?55_000:30_000)
  const file=path.join(fixture,'evidence.json')
  const poll=setInterval(()=>{
    try{if(JSON.parse(fs.readFileSync(file,'utf8')).done)child.kill('SIGINT')}catch{}
  },50)
  try{
    await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject)})
    const result=JSON.parse(fs.readFileSync(file,'utf8'))
    assert.equal(result.error,undefined,result.error)
    assert.equal(result.confirmedWakeReceipt,true)
    assert.equal(result.wakeAuthoringContinuedOnce,true)
    assert.equal(result.wakeToolFixtures,3)
    assert.equal(result.wakeToolInvocationReceipts,1)
    assert.equal(result.wakeToolInvocations,1)
    assert.equal(result.recoveredGoalNotices,2)
    assert.equal(result.persistedContinuationTurnOutcomes,2)
    assert.equal(result.retainedQueuedTiebaTasks,5)
    assert.equal(result.networkCalls,0)
    console.log(JSON.stringify({ok:true,...result}))
    if(!process.argv.includes('--keep'))fs.rmSync(fixture,{recursive:true,force:true})
  }catch(error){
    console.error(JSON.stringify({ok:false,fixture,error:error.message,
      stderr:fs.readFileSync(path.join(fixture,'stderr.log'),'utf8').slice(-4000)},null,2))
    process.exitCode=1
  }finally{clearTimeout(timeout);clearInterval(poll);logs.forEach(fd=>fs.closeSync(fd))}
}
