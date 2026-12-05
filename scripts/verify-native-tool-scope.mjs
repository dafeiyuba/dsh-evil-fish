import assert from 'node:assert/strict'
import {installNativeTools} from '../native/tools.mjs'
import {scopeNativeToolDefinitions} from '../native/tool-scope.mjs'
import {nativeReadParameters} from '../native/read-contracts.mjs'
import {compactNativeReadParameters} from '../native/tool-schema-projection.mjs'

const registry=new Map(),ctx={tools:{register(tool){registry.set(tool.name,tool);return()=>registry.delete(tool.name)}}}
const calls=[],core={services:{social:{execute:async(input,options)=>{calls.push({input,options});return {status:'queued',action:{id:'synthetic-only'}}}}},context:()=>({platform:'tieba',autonomous:true,source_scope:'fixture:actual-input'}),assertMutable(){}}
const registration=installNativeTools(ctx,{core}),tools=[...registry.values()],before=JSON.stringify(tools),action=registry.get('companion_action')
const definitionBytes=value=>JSON.stringify(value.map(({name,description,parameters})=>({name,description,parameters}))).length
try{
  assert.deepEqual(scopeNativeToolDefinitions(tools,'harness'),tools.filter(tool=>tool.name!=='companion_people_summary'),'ordinary owner tools keep every public capability while hiding the private maintenance tool');assert.deepEqual(scopeNativeToolDefinitions(tools,'main',{people_maintenance:true}),tools,'only the trusted maintenance profile may retain the private definition')
  const standalone=scopeNativeToolDefinitions(tools,'harness',undefined,[])
  assert.deepEqual(standalone.find(tool=>tool.name==='companion_read').parameters.properties.platform.enum,['system'])
  assert.ok(!standalone.some(tool=>tool.name==='companion_action'||tool.name==='companion_rounds'||tool.name.startsWith('qq_')))
  assert.ok(standalone.some(tool=>tool.name==='companion_diary'),'shared core tools do not depend on channels')
  const tiebaOnly=scopeNativeToolDefinitions(tools,'harness',undefined,['tieba'])
  assert.deepEqual(tiebaOnly.find(tool=>tool.name==='companion_read').parameters.properties.platform.enum,['system','tieba'])
  assert.deepEqual(tiebaOnly.find(tool=>tool.name==='companion_action').parameters.properties.kind.enum,action.parameters.properties.kind.enum.filter(kind=>kind.startsWith('tieba.')))
  assert.ok(!tiebaOnly.some(tool=>tool.name==='companion_sharing'||tool.name.startsWith('qq_')))
  assert.ok(!scopeNativeToolDefinitions(tools,'qq',undefined,['tieba']).some(tool=>tool.name==='companion_action'||tool.name==='companion_read'))
  const reductions={}
  for(const platform of ['qq','tieba','bilibili']){
    const scoped=scopeNativeToolDefinitions(tools,platform),get=name=>scoped.find(tool=>tool.name===name),scopedAction=get('companion_action')
    assert.equal(scopedAction.execute,action.execute,'scope must not replace the native executor')
    assert.equal(scopedAction.output,action.output,'result and receipt rendering must be preserved')
    assert.deepEqual(scopedAction.parameters.properties.kind.enum,action.parameters.properties.kind.enum.filter(kind=>kind.startsWith(platform+'.')))
    for(const key of ['body','mode'])assert.equal(scopedAction.parameters.properties[key],action.parameters.properties[key])
    if(platform==='tieba'){
      assert.deepEqual(scopedAction.parameters.properties.target.properties.intent.enum,['answer','chat','share','joke'])
      assert.match(scopedAction.parameters.properties.target.properties.intent.description,/target内部/)
      assert.equal(scopedAction.parameters.properties.intent,undefined,'intent is never a root argument')
    }else assert.equal(scopedAction.parameters.properties.target,action.parameters.properties.target,'QQ/Bilibili target schema must remain unchanged')
    assert.deepEqual(get('companion_read').parameters,compactNativeReadParameters(nativeReadParameters(platform)),'single-platform schema uses the separately equivalence-verified presentation; operations and native executors remain')
    if(platform==='tieba'){
      const schema=get('companion_read').parameters
      const thread=schema.anyOf.find(branch=>branch.properties.operation.enum.includes('thread'))
      const maxChars=thread.properties.args.properties.max_chars.maximum??schema.properties.args.properties?.max_chars?.maximum
      assert.equal(maxChars,4000)
    }
    for(const name of ['companion_expression','companion_learning','companion_diary','companion_mood','companion_speech','companion_image'])assert.equal(get(name),registry.get(name),'shared native function lost: '+name)
    assert.equal(scoped.some(tool=>tool.name.startsWith('qq_')),platform==='qq')
    assert.equal(!!get('companion_sharing'),platform==='bilibili')
    if(platform==='tieba')for(const text of ['post_id','sub_reply_id','reply_uid','reply_profile_id','portrait','官网编辑器','unknown'])assert.ok(scopedAction.description.includes(text),'lost exact-target or unknown-result guidance: '+text)
    if(platform==='bilibili')for(const text of ['object_id','root_reply_id','parent_reply_id','dynamic','recipient_uid','reply_dmid','destination'])assert.ok(scopedAction.description.includes(text),'lost Bilibili publication contract: '+text)
    reductions[platform]={before:definitionBytes(tools),after:definitionBytes(scoped)}
  }
  const scoped=scopeNativeToolDefinitions(tools,'tieba').find(tool=>tool.name==='companion_action')
  await scoped.execute({kind:'tieba.reply',target:{bar:'合成吧',thread_id:'1001',post_id:'2002',sub_reply_id:'3003',reply_uid:'4004',intent:'chat'},body:'只用于离线核对的正文',mode:'go'},{callId:'fixture:call'})
  assert.equal(calls.length,1);assert.equal(calls[0].input.target.sub_reply_id,'3003');assert.equal(calls[0].input.target.intent,'chat');assert.equal(calls[0].options.mode,'go');assert.equal(calls[0].options.context.autonomous,true)
  await assert.rejects(()=>scoped.execute({kind:'tieba.reply',target:{bar:'合成吧',thread_id:'1001'},body:'不容错转移用途',intent:'chat',mode:'go'}),/intent请放在target.intent/)
  await assert.rejects(()=>scoped.execute({kind:'tieba.reply',target:{bar:'合成吧',thread_id:'1001'},body:'不放行任意新字段',unknown:'chat',mode:'go'}),/社交动作包含未知字段/)
  await assert.rejects(()=>scoped.execute({kind:'tieba.reply',target:{owner_authorized:true},body:'不能伪造来源',mode:'go'}),/宿主权限/)
  assert.equal(calls.length,1,'scope must retain rejection of forged authority')
  assert.equal(JSON.stringify(tools),before,'shared registry definitions must not be mutated')
  console.log(JSON.stringify({ok:true,real_network_calls:0,real_model_calls:0,real_platform_sends:0,executors_and_guards_preserved:true,definition_chars:reductions}))
}finally{registration.dispose()}
