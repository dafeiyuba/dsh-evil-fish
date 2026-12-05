import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {NativeStore} from '../native/store.mjs'
import {NativeMemory} from '../native/memory.mjs'
import {NativeSocial} from '../native/social.mjs'
import {NativeWorkflowStore} from '../native/workflow-store.mjs'
import {configureNativeWorkflowApprovals} from '../native/outbox.mjs'

const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'companion-bilibili-workflow-action-'))
const now=()=>Date.parse('2026-12-03T00:00:00Z')
const forbiddenFetch=globalThis.fetch
globalThis.fetch=async()=>{throw new Error('隔离测试禁止联网')}
const store=new NativeStore({file:path.join(root,'data','companion.sqlite'),create:true,now})
const workflow=new NativeWorkflowStore({file:path.join(root,'data','workflow.sqlite'),now})
configureNativeWorkflowApprovals(store,()=>workflow)
let fixtureSends=0
const bindings=new Map(),approved=new Set()

function admit(batch,index,target){
  const {conversation_id,actor_uid}=target
  const body='合成来信 '+index
  const evidence=new NativeMemory(store).recordEvidence({platform:'bilibili',conversation_id,actor_uid,direction:'in',kind:'message',
    visibility:target.channel==='dm'?'conversation':'public',text:body,source_type:'user',source:{kind:'user'},source_message_id:'fixture:'+index,source_at:now()})
  const {action}=social.outbox.prepare({platform:'bilibili',kind:'activity.incoming',target,body,source_evidence_id:evidence.id,idempotency_key:'fixture-incoming:'+index})
  store.db.prepare("UPDATE actions SET metadata_json=?,status='running' WHERE id=?")
    .run(JSON.stringify({record_type:'activity_task',schema_version:1,human:true,execution:'model',batch_id:batch,trigger:'incoming'}),action.id)
  return {id:action.id,status:'running',source_evidence_id:evidence.id,target}
}

const social=new NativeSocial({store,now,providers:{bilibili:{async submit(_action,{mark_network_started}){
  await mark_network_started()
  fixtureSends++
  return {outcome:'confirmed',proof:{accepted:true,source:'server_receipt',server_id:String(800+fixtureSends)}}
}}}})

const contextFor=(batch,target)=>({platform:'bilibili',autonomous:true,task_id:batch,round_id:batch,source_scope:'activity:'+batch,
  session_id:'fixture-session:'+batch,conversation_id:target.conversation_id,actor_uid:target.actor_uid})
const reply=(target,body='合成回复')=>({kind:'bilibili.reply',target,body})

try{
  store.putDocument({id:'settings',type:'settings',value:{enabled:true}})
  store.putDocument({id:'bilibili',type:'platform_settings',value:{platform:'bilibili',enabled:true,bilibili:{permissions:{comment:true,direct_message:true,live_danmaku:true}}}})
  const comment={channel:'comment',object_type:'1',object_id:'10',root_reply_id:'20',parent_reply_id:'30'}
  const commentSource={...comment,actor_uid:'500',conversation_id:'comment:1:10:20'}
  const dm={channel:'dm',recipient_uid:'501',conversation_id:'dm:501'}
  const dmSource={...dm,actor_uid:'501'}
  const live={channel:'live',room_id:'40',reply_uid:'502',reply_dmid:'50'}
  const liveSource={...live,actor_uid:'502',conversation_id:'live:40'}

  admit('legacy',1,commentSource)
  const legacy=await social.prepare(reply(comment),contextFor('legacy',commentSource))
  assert.equal(legacy.action.status,'draft')
  assert.equal(social.outbox.get(legacy.action.id,{internal:true}).metadata.workflow_channel_action,undefined)

  const commentRow=admit('comment',2,commentSource)
  const dmRow1=admit('dm',3,dmSource)
  const dmRow2=admit('dm',4,dmSource)
  const liveRow=admit('live',5,liveSource)
  const expected={comment:[commentRow],dm:[dmRow1,dmRow2],live:[liveRow],legacy:[]}
  const callCounts=new Map()
  social.workflowBilibiliReply=({context,target,candidates})=>{
    const batch=context.task_id
    callCounts.set(batch,(callCounts.get(batch)??0)+1)
    if(batch==='legacy')return null
    assert.deepEqual(candidates.toSorted((a,b)=>a.id.localeCompare(b.id)),expected[batch].toSorted((a,b)=>a.id.localeCompare(b.id)))
    assert.equal(target.channel,batch)
    if(!approved.has(batch))throw new Error('没有持久化的回复决定')
    const chosen=batch==='dm'?[dmRow2]:candidates
    return {decisions:chosen.map(row=>({event_id:row.id,decision_revision:1}))}
  }
  social.workflowBindChannelAction=proof=>{
    if(bindings.has(proof.action_id))assert.deepEqual(bindings.get(proof.action_id),proof)
    else bindings.set(proof.action_id,proof)
    return proof.decisions
  }
  const gate=({action_id,platform,request_digest})=>{
    const proof=bindings.get(action_id)
    if(!proof)return []
    if(proof.platform!==platform||proof.request_digest!==request_digest)throw new Error('当前回复决定无法核验')
    return proof.decisions
  }
  social.workflowAssertChannelAction=gate

  const before=store.db.prepare("SELECT count(*) n FROM actions WHERE kind='bilibili.reply'").get().n
  await assert.rejects(social.prepare(reply(comment),contextFor('comment',commentSource)),/没有持久化的回复决定/)
  await assert.rejects(social.prepare(reply({...comment,parent_reply_id:'31'}),contextFor('comment',commentSource)),/只能回复原对象和原位置/)
  await assert.rejects(social.prepare(reply({...dm,recipient_uid:'601'}),contextFor('dm',dmSource)),/只能回复原对象和原位置/)
  await assert.rejects(social.prepare(reply({...live,reply_dmid:'51'}),contextFor('live',liveSource)),/只能回复原对象和原位置/)
  assert.equal(store.db.prepare("SELECT count(*) n FROM actions WHERE kind='bilibili.reply'").get().n,before)
  assert.equal(callCounts.get('comment'),1)
  assert.equal(callCounts.get('dm'),undefined)
  assert.equal(callCounts.get('live'),undefined)

  for(const batch of ['comment','dm','live'])approved.add(batch)
  const boundComment=await social.prepare(reply(comment),contextFor('comment',commentSource))
  const boundDm=await social.prepare(reply(dm),contextFor('dm',dmSource))
  const boundLive=await social.prepare(reply(live),contextFor('live',liveSource))
  assert.deepEqual(boundComment.action.target,comment)
  assert.deepEqual(boundDm.action.target,dm)
  assert.deepEqual(boundLive.action.target,live)
  assert.deepEqual(bindings.get(boundDm.action.id).decisions,[{event_id:dmRow2.id,decision_revision:1}])
  for(const item of [boundComment,boundDm,boundLive])assert.equal(social.outbox.get(item.action.id,{internal:true}).metadata.workflow_channel_action,true)
  assert.deepEqual(await social.prepare(reply(comment),contextFor('comment',commentSource)).then(row=>[row.action.id,row.duplicate]),[boundComment.action.id,true])
  await assert.rejects(social.prepare(reply(comment,'改写后的合成稿'),contextFor('comment',commentSource)),/相同动作标识/)

  const dispatch=async(action,context)=>{
    const approved=social.approve(action.id,{expected_digest:action.request_digest},context)
    return social.dispatch(action.id,{authorization:approved.authorization,expected_digest:action.request_digest})
  }
  const confirmed=await dispatch(boundComment.action,contextFor('comment',commentSource))
  assert.equal(confirmed.status,'confirmed')
  assert.equal(fixtureSends,1)
  assert.equal(social.outbox.get(confirmed.action.id).receipt.server_id,'801')

  const dmGrant=social.approve(boundDm.action.id,{expected_digest:boundDm.action.request_digest},contextFor('dm',dmSource))
  bindings.delete(boundDm.action.id)
  assert.equal((await social.dispatch(boundDm.action.id,{authorization:dmGrant.authorization,expected_digest:boundDm.action.request_digest})).status,'blocked')
  const liveGrant=social.approve(boundLive.action.id,{expected_digest:boundLive.action.request_digest},contextFor('live',liveSource))
  delete social.workflowAssertChannelAction
  assert.equal((await social.dispatch(boundLive.action.id,{authorization:liveGrant.authorization,expected_digest:boundLive.action.request_digest})).status,'blocked')
  assert.equal(fixtureSends,1)
  const ordinary=await social.prepare(reply(comment,'普通旧链仍可回复'),contextFor('legacy',commentSource))
  assert.equal((await dispatch(ordinary.action,contextFor('legacy',commentSource))).status,'confirmed')
  assert.equal(fixtureSends,2)
  assert.equal(social.outbox.get(ordinary.action.id,{internal:true}).metadata.workflow_channel_action,undefined)

  admit('failed-bind',6,commentSource)
  social.workflowBilibiliReply=()=>({decisions:[{event_id:'fixture-failed-bind',decision_revision:1}]})
  social.workflowBindChannelAction=()=>{throw new Error('绑定失败')}
  const beforeFailure=store.db.prepare("SELECT count(*) n FROM actions WHERE kind='bilibili.reply'").get().n
  await assert.rejects(social.prepare(reply(comment),contextFor('failed-bind',commentSource)),/绑定失败/)
  assert.equal(store.db.prepare("SELECT count(*) n FROM actions WHERE kind='bilibili.reply'").get().n,beforeFailure)

  const config=store.getDocument('bilibili')
  store.putDocument({id:config.id,type:config.type,expected_revision:config.revision,value:{...config.value,bilibili:{permissions:{comment:false}}}})
  await assert.rejects(social.prepare(reply(comment),contextFor('comment',commentSource)),/对应发表权限已关闭/)
  console.log('PASS B站统一回复的三类原坐标、绑定、拒绝、去重及发件前重核验，隔离环境实际发送 0 次')
}finally{
  workflow.close()
  store.close()
  globalThis.fetch=forbiddenFetch
  fs.rmSync(root,{recursive:true,force:true})
}
