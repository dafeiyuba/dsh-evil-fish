import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {NativeBilibili} from '../native/bilibili.mjs'
import {NativeOutbox,configureNativeWorkflowApprovals} from '../native/outbox.mjs'
import {NativeProfileService} from '../native/profile-service.mjs'
import {NativeRoundPolicy} from '../native/round-policy.mjs'
import {NativeScheduledRounds} from '../native/scheduled-rounds.mjs'
import {NativeSocial} from '../native/social.mjs'
import {NativeStore} from '../native/store.mjs'
import {SEVEN_WORD_POLICY,tiebaConversationSevenState} from '../native/tieba-conversation-style.mjs'
import {NativeTiebaReplies} from '../native/tieba-replies.mjs'
import {NativeTiebaSignScheduler} from '../native/tieba-sign-scheduler.mjs'
import {NativeWorkflowStore} from '../native/workflow-store.mjs'
import {initNativeDefaults} from '../native/defaults.mjs'

const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'native-workflow-round-policy-'))
const at=Date.parse('2026-11-30T04:00:00Z'),now=()=>at
const store=new NativeStore({file:path.join(root,'companion.sqlite'),create:true,now})
const workflow=new NativeWorkflowStore({file:path.join(root,'workflow.sqlite'),now})
const outbox=new NativeOutbox({store,now}),bar='合成'
const network=async()=>{throw new Error('此测试不允许访问网络')}
const tieba={store,now,followed:network},social=new NativeSocial({store,providers:{tieba},now})
const roundScope='synthetic-controlled-explore'
const biliRoundScope='synthetic-controlled-bilibili'
const update=(id,transform)=>{
  const old=store.getDocument(id)
  store.putDocument({id,type:old.type,expected_revision:old.revision,value:transform(old.value)})
}

function prepare(kind,key,target,{scope,body='合成正文',protect=false,approve=false}={}){
  const {action}=outbox.prepare({platform:kind.split('.')[0],kind,target,body,idempotency_key:key})
  if(scope)store.db.prepare("UPDATE actions SET metadata_json=json_set(metadata_json,'$.prepared_in.round_id',?) WHERE id=?").run(scope,action.id)
  if(protect)outbox.protectWorkflowDraft(action.id,{expected_digest:action.request_digest})
  if(approve)outbox.approve(action.id,{expected_digest:action.request_digest})
  return outbox.get(action.id)
}

try{
  initNativeDefaults(store,{now:at})
  configureNativeWorkflowApprovals(store,()=>workflow)
  update('tieba',value=>({...value,tieba:{...value.tieba,bars:[bar],reply_each_read_bars:[bar],
    permissions:{...value.tieba.permissions,reply:true},limits:{...value.tieba.limits,reply_per_round:1,sub_reply_per_round:1}}}))
  update('bilibili',value=>({...value,bilibili:{...value.bilibili,
    permissions:{...value.bilibili.permissions,comment:true},interaction:{...value.bilibili.interaction,reply_to_comments:true}}}))
  const profiles=new NativeProfileService({store})
  profiles.save('tieba',{expected_revision:profiles.ownProfile('tieba').revision,follow_main:false,body_md:SEVEN_WORD_POLICY,
    reason:'合成话术占用测试'},{owner_authorized:true})
  const rounds=new NativeRoundPolicy({store,platform:'tieba',now})
  rounds.begin(roundScope,{explore:true})
  for(const threadId of ['101','102']){
    rounds.reserve(threadId,roundScope)
    rounds.markRead(roundScope,threadId,bar,{verifiedTopic:true})
  }
  const candidate=prepare('tieba.reply','topic-original',{bar,thread_id:'101'},{scope:roundScope,protect:true})
  assert.deepEqual(rounds.pendingTopicReplies(roundScope).map(row=>row.resource_id).sort(),['101','102'],'protected draft does not reserve a reply')
  rounds.checkApproval(candidate)
  outbox.approve(candidate.id,{expected_digest:candidate.request_digest})
  assert.deepEqual({...store.db.prepare('SELECT status,approval_token FROM actions WHERE id=?').get(candidate.id)},{status:'blocked',approval_token:''})
  assert.equal(outbox.get(candidate.id).status,'queued')
  assert.deepEqual(rounds.pendingTopicReplies(roundScope).map(row=>row.resource_id),['102'],'the approved original satisfies the topic reply obligation')
  const sameTopic=prepare('tieba.reply','topic-repeat',{bar,thread_id:'101'},{scope:roundScope})
  assert.throws(()=>rounds.checkApproval(sameTopic),/已有一条普通回帖/)
  const anotherTopic=prepare('tieba.reply','topic-over-limit',{bar,thread_id:'102'},{scope:roundScope})
  assert.throws(()=>rounds.checkApproval(anotherTopic),/评论总上限/)

  const pending=prepare('tieba.reply','child-reply',{bar,thread_id:'103',post_id:'301',sub_reply_id:'302',reply_uid:'400',
    emotes:['滑稽'],intent:'joke'},{body:'急了。',protect:true,approve:true})
  const collector=new NativeTiebaReplies(tieba)
  assert.equal(collector.existing({thread_id:'103',reply_id:'302'}).status,'queued')
  assert.throws(()=>social._checkAutonomousFunnyFace({kind:'tieba.reply',target:{emotes:['滑稽'],intent:'joke'}},{autonomous:true}),/已有滑稽回复待发送/)
  assert.deepEqual(tiebaConversationSevenState({store,actor_uid:'400',now:at}).reserved,['急'])
  const sign=new NativeTiebaSignScheduler({store,social,tieba,now})
  assert.equal(sign._replyWaiting(),true)
  const monitor=new NativeScheduledRounds({store,activity:{runOneRound:network},schedule:network,
    current_agent:()=>null,owner_entity_id:()=>null,now})
  assert.deepEqual(monitor._monitorStatus({target_uid:'400'}),[{id:pending.id,kind:'tieba.reply',status:'queued',published:false}])

  const bRounds=new NativeRoundPolicy({store,platform:'bilibili',now})
  bRounds.begin(biliRoundScope,{explore:true,limits:{read_per_round:5,reply_per_round:1}})
  prepare('bilibili.reply','bilibili-queued',{object_id:'500',object_type:'1',root_reply_id:'501',parent_reply_id:'501'},
    {scope:biliRoundScope,protect:true,approve:true})
  const bDraft=prepare('bilibili.reply','bilibili-draft',{object_id:'500',object_type:'1',root_reply_id:'502',parent_reply_id:'502'},
    {scope:biliRoundScope,protect:true})
  assert.throws(()=>bRounds.checkApproval(bDraft),/评论总上限/)
  const bili=new NativeBilibili({store,credentials:network,fetcher:network,now})
  bili._credential=async()=>({})
  bili._nav=async()=>({isLogin:true,mid:'800'})
  bili.comments=async()=>({items:['501','502','503'].map(rpid=>({rpid,uid:'700',name:'合成用户',root:'0',text:'合成热评'}))})
  try{
    const sample=await bili._browseCommentContext({aid:'500'})
    assert.equal(sample.available,true)
    assert.deepEqual(sample.candidates.map(({comment_id})=>comment_id),['503'],'protected queued and draft replies are excluded')
  }finally{bili.close()}

  outbox.cancel(pending.id,{expected_digest:pending.request_digest})
  outbox.cancel(candidate.id,{expected_digest:candidate.request_digest})
  assert.equal(collector.existing({thread_id:'103',reply_id:'302'}),undefined)
  assert.equal(sign._replyWaiting(),false)
  assert.deepEqual(tiebaConversationSevenState({store,actor_uid:'400',now:at}).reserved,[])
  assert.deepEqual(rounds.pendingTopicReplies(roundScope).map(row=>row.resource_id).sort(),['101','102'])
  console.log('PASS protected workflow outbox status in Tieba and Bilibili duplicate checks, per-round limits and pending status; offline')
}finally{
  workflow.close()
  store.close()
  fs.rmSync(root,{recursive:true,force:true})
}
