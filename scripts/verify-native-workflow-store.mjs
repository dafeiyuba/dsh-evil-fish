import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,statSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {NativeWorkflowStore} from '../native/workflow-store.mjs'
import {NativeChannelWorkflow} from '../native/workflow-channels.mjs'

const root=mkdtempSync(join(realpathSync(tmpdir()),'companion-workflow-'))
const file=join(root,'workflow.sqlite')
const owner='workspace:fixture-owner'
const stranger='workspace:fixture-stranger'
let clock=1_800_000_000_000
const options={file,now:()=>clock}
let store,peer

function open(){store=new NativeWorkflowStore(options)}

function reopen(){
  store.close()
  open()
}

function event(key){return store.recordEvent({source:'fixture',source_key:key}).event.id}

function build(key){
  const event_id=store.recordEvent({source:'fixture',source_key:key,owner_scope:owner}).event.id
  const request={key:'fixture-step',operation:'fixture-read',input:{ids:['1','2']}}
  const {tool}=store.putDecisionWithTool({event_id,expected_revision:0,kind:'build_tool'},request)
  return {event_id,request:{...request,event_id,decision_revision:tool.decision_revision},tool}
}

function finishRead(id){
  const {token,status}=store.claimTool(id,{holder:'fixture-worker'})
  assert.equal(status,'claimed')
  return store.finishTool(id,{token,status:'completed',result:{matches:2}})
}

try{
  const primary=join(root,'companion.sqlite')
  assert.throws(()=>new NativeWorkflowStore({file:primary}),/独立流程数据库/)
  const arbitrary=join(root,'other.sqlite')
  const originalDb=new DatabaseSync(arbitrary)
  originalDb.exec('CREATE TABLE original(value); INSERT INTO original VALUES (42);')
  originalDb.close()
  assert.throws(()=>new NativeWorkflowStore({file:arbitrary}),/格式不受支持/)
  const unchanged=new DatabaseSync(arbitrary,{readOnly:true})
  assert.equal(unchanged.prepare('SELECT value FROM original').get().value,42)
  unchanged.close()
  const alias=join(root,'alias.sqlite')
  symlinkSync(arbitrary,alias)
  assert.throws(()=>new NativeWorkflowStore({file:alias}),/普通文件/)

  open()
  assert.equal(statSync(file).mode&0o777,0o600)
  const recorded=store.recordEvent({source:'tieba',source_key:'synthetic-1',target:{thread:'123',floor:'456'}})
  assert.equal(recorded.duplicate,false)
  const quiet=store.putDecision({event_id:recorded.event.id,expected_revision:0,kind:'silence',data:{reason:'not addressed'}})
  reopen()
  const again=store.recordEvent({source:'tieba',source_key:'synthetic-1',observed_at:clock+1})
  assert.equal(again.duplicate,true)
  assert.deepEqual(again.event,recorded.event)
  assert.deepEqual(store.getDecision(recorded.event.id),quiet)
  assert.throws(()=>store.putDecision({event_id:recorded.event.id,expected_revision:0,kind:'reply'}),/版本已更新/)
  assert.throws(()=>store.putDecision({event_id:recorded.event.id,expected_revision:1,kind:'reply'}),/已结束/)
  assert.throws(()=>store.requestTool({event_id:recorded.event.id,decision_revision:1,key:'invalid',operation:'fixture'}),/已失效/)
  assert.notEqual(store.recordEvent({source:'qq',source_key:'synthetic-1'}).event.id,recorded.event.id)

  const channelDecision=(sourceKey,{kind='reply',account='100',session='fixture-chat',conversation='group:200'}={})=>{
    const {event:original}=store.recordEvent({source:'qq',source_key:sourceKey,platform:'qq',account_uid:account,
      session_id:session,conversation_id:conversation})
    const result=store.putDecision({event_id:original.id,expected_revision:0,kind})
    return {event_id:original.id,decision_revision:result.revision}
  }
  const reply=channelDecision('first-bound-reply'),otherReply=channelDecision('companion-bound-reply')
  const differentAccount=channelDecision('different-account',{account:'101'})
  const differentConversation=channelDecision('different-conversation',{conversation:'private:300'})
  const readOnly=channelDecision('read-does-not-send',{kind:'read'})
  const actionInfo={action_id:'action:'+'a'.repeat(64),platform:'qq',request_digest:'b'.repeat(64)}
  assert.deepEqual(store.assertChannelAction(actionInfo),[],'legacy actions have no workflow binding')
  for(const invalid of [differentAccount,differentConversation,readOnly]){
    assert.throws(()=>store.bindChannelAction({...actionInfo,decisions:[reply,invalid]}),/跨账号或对话|没有授权/)
    assert.deepEqual(store.channelActions(reply.event_id),[],'a failed binding leaves no partial authorizations')
  }
  assert.throws(()=>store.bindChannelAction({...actionInfo,platform:'tieba',decisions:[reply]}),/平台不符/)
  assert.throws(()=>store.bindChannelAction({...actionInfo,decisions:[reply,reply]}),/重复关联/)
  const bindings=store.bindChannelAction({...actionInfo,decisions:[reply,otherReply]})
  reopen()
  assert.deepEqual(store.assertChannelAction(actionInfo),bindings)
  assert.deepEqual(store.bindChannelAction({...actionInfo,decisions:[otherReply,reply]}),bindings,'recovery reuses the same associations')
  assert.equal(store.channelActions(reply.event_id)[0].action_id,actionInfo.action_id)
  assert.throws(()=>store.bindChannelAction({...actionInfo,decisions:[reply]}),/已冻结/)
  assert.throws(()=>store.assertChannelAction({...actionInfo,request_digest:'c'.repeat(64)}),/已变化/)
  store.putDecision({event_id:reply.event_id,expected_revision:1,kind:'silence'})
  assert.throws(()=>store.assertChannelAction(actionInfo),/已失效/)
  assert.equal(store.channelActions(reply.event_id).length,1,'superseded decisions retain execution evidence')

  const nativeActions=new Map()
  const channels=new NativeChannelWorkflow({workflow:{enabled:()=>true,get state(){return store}},readAction:id=>nativeActions.get(id)})
  const envelope={source:'bilibili',source_key:'fixture-row',platform:'bilibili',account_uid:'100',original_task_id:'row-1',
    source_message_id:'41',session_id:'fixture-first-attempt',conversation_id:'dm:200'}
  const scope={session_id:envelope.session_id,turn_id:'batch-1',envelopes:[envelope]}
  const channelAction={action_id:'action:'+'d'.repeat(64),platform:envelope.platform,request_digest:'e'.repeat(64)}
  assert.throws(()=>channels.assertAction(channelAction),/缺少原事件/)
  assert.throws(()=>channels.authorize(scope),/保存回复/)
  assert.throws(()=>channels.decide(scope,{source_message_id:'other',decision:'reply'}),/选择一条/)
  const firstDecision=channels.decide(scope,{source_message_id:'41',decision:'reply'})
  assert.deepEqual(channels.decide(scope,{source_message_id:'41',decision:'reply'}),firstDecision)
  const retryScope={...scope,session_id:'fixture-retry',turn_id:'batch-2',envelopes:[{...envelope,session_id:'fixture-retry'}]}
  assert.throws(()=>channels.authorize(retryScope),/保存回复/)
  assert.equal(channels.decide(retryScope,{decision:'refuse'}).event_id,firstDecision.event_id)
  const bound=channels.authorize(retryScope)
  channels.bindAction({...channelAction,...bound,exclusive:true})
  assert.throws(()=>channels.bindAction({...channelAction,...bound,exclusive:true,action_id:'action:'+'c'.repeat(64)}),/已关联一笔/)
  assert.equal(channels.outcomes(firstDecision.event_id)[0].status,'unknown','a reference alone is not a platform receipt')
  nativeActions.set(channelAction.action_id,{...channelAction,status:'confirmed',receipt:{source:'unverified',accepted:true,server_id:'55'}})
  assert.equal(channels.outcomes(firstDecision.event_id)[0].status,'unknown')
  nativeActions.get(channelAction.action_id).receipt.source='server_receipt'
  assert.equal(channels.outcomes(firstDecision.event_id)[0].status,'confirmed')
  channels.decide(retryScope,{decision:'silence'})
  assert.equal(channels.completeTurn(retryScope,'reply')[0].kind,'silence')
  assert.throws(()=>channels.assertAction(channelAction),/已失效/)
  assert.equal(channels.outcomes(firstDecision.event_id)[0].status,'confirmed','a later decision cannot erase an actual receipt')

  const interruptedId=event('interrupted-tool-insert')
  const interruptedDecision={event_id:interruptedId,expected_revision:0,kind:'build_tool'}
  const faultDb=new DatabaseSync(file)
  try{
    faultDb.exec(`CREATE TRIGGER test_tool_write_failure BEFORE INSERT ON tools WHEN NEW.key='interrupted'
      BEGIN SELECT RAISE(ABORT, 'fixture tool write interrupted'); END;`)
    assert.throws(()=>store.putDecisionWithTool(interruptedDecision,{key:'interrupted',operation:'fixture-read'}),/fixture tool write interrupted/)
    faultDb.exec('DROP TRIGGER test_tool_write_failure')
  }finally{faultDb.close()}
  reopen()
  assert.equal(store.getDecision(interruptedId),null)
  assert.deepEqual(store.listReadyTools(),[])
  const resumedBuild=store.putDecisionWithTool(interruptedDecision,{key:'interrupted',operation:'fixture-read'})
  reopen()
  assert.equal(store.getDecision(interruptedId).kind,'build_tool')
  assert.deepEqual(store.listReadyTools(),[resumedBuild.tool])
  finishRead(resumedBuild.tool.id)

  const retry=build('retry')
  assert.equal(store.requestTool(retry.request).duplicate,true)
  assert.throws(()=>store.requestTool({...retry.request,input:{ids:['3']}}),/不同参数/)
  const first=store.claimTool(retry.tool.id,{holder:'first',lease_ms:5})
  assert.equal(first.status,'claimed')
  assert.equal(first.tool.attempts,1)
  assert.equal(first.tool.token,undefined)
  peer=new NativeWorkflowStore(options)
  assert.equal(peer.claimTool(retry.tool.id,{holder:'other'}).status,'busy')
  assert.equal(store.finishTool(retry.tool.id,{token:first.token,status:'retryable'}).status,'pending')
  reopen()
  assert.ok(store.listReadyTools().some(tool=>tool.id===retry.tool.id))
  const second=store.claimTool(retry.tool.id,{holder:'second'})
  assert.equal(second.tool.attempts,2)
  assert.throws(()=>store.finishTool(retry.tool.id,{token:first.token,status:'completed'}),/已失效/)
  assert.equal(store.finishTool(retry.tool.id,{token:second.token,status:'retryable'}).status,'failed')
  assert.equal(store.claimTool(retry.tool.id,{holder:'third'}).status,'failed')
  assert.equal(store.getContinuation(retry.event_id).tool_id,retry.tool.id)

  const uncertain=build('tool-uncertain')
  store.claimTool(uncertain.tool.id,{holder:'crashed-worker',lease_ms:5})
  reopen()
  clock+=5
  assert.ok(store.listReadyTools().some(tool=>tool.id===uncertain.tool.id))
  assert.equal(store.claimTool(uncertain.tool.id,{holder:'replacement-worker'}).status,'reconcile')
  assert.throws(()=>store.reconcileTool(uncertain.tool.id,{attempt:2,status:'unknown'}),/核对版本不匹配/)
  assert.equal(store.reconcileTool(uncertain.tool.id,{attempt:1,status:'unknown',result:{reason:'no proof'}}).status,'unknown')
  assert.equal(store.claimTool(uncertain.tool.id,{holder:'replacement-worker'}).status,'unknown')

  const delayed=build('delayed-continuation')
  assert.equal(store.claimContinuation(delayed.event_id,{holder:'first'}).status,'waiting')
  finishRead(delayed.tool.id)
  assert.ok(peer.listReadyContinuations().some(row=>row.event_id===delayed.event_id))
  const beforeCrash=store.claimContinuation(delayed.event_id,{holder:'first',lease_ms:10})
  assert.equal(peer.claimContinuation(delayed.event_id,{holder:'second'}).status,'busy')
  reopen()
  clock+=10
  const recovered=store.claimContinuation(delayed.event_id,{holder:'second',lease_ms:10})
  const requestId=recovered.continuation.request_id
  assert.equal(requestId,beforeCrash.continuation.request_id)
  assert.notEqual(recovered.token,beforeCrash.token)
  assert.throws(()=>store.markContinuationDispatched(delayed.event_id,{token:beforeCrash.token}),/已失效/)
  assert.throws(()=>store.finishContinuation(delayed.event_id,{token:recovered.token,status:'completed'}),/已失效/)
  assert.equal(store.markContinuationDispatched(delayed.event_id,{token:recovered.token}).status,'dispatched')
  assert.throws(()=>store.markContinuationDispatched(delayed.event_id,{token:recovered.token}),/已失效/)
  const resume=store.recordContinuationDecision(delayed.event_id,requestId,'reply','fixture reply')
  assert.equal(resume.decision.kind,'reply')
  assert.equal(resume.event.envelope.parent_event_id,delayed.event_id)
  assert.equal(store.getDecision(delayed.event_id).revision,1)
  assert.throws(()=>store.recordContinuationDecision(delayed.event_id,requestId,'silence','other reason'),/已有不同决定/)
  reopen()
  clock+=10
  assert.equal(store.claimContinuation(delayed.event_id,{holder:'third'}).status,'reconcile')
  assert.throws(()=>store.reconcileContinuation(delayed.event_id,{request_id:'wrong-request',dispatch_revision:1,status:'completed'}),/请求不匹配/)
  assert.equal(store.reconcileContinuation(delayed.event_id,{request_id:requestId,dispatch_revision:1,status:'completed',
    result:{receipt:'fixture-4'}}).status,'completed')
  assert.equal(store.recordContinuationDecision(delayed.event_id,requestId,'reply','fixture reply').duplicate,true)
  assert.equal(store.claimContinuation(delayed.event_id,{holder:'third'}).status,'completed')
  assert.ok(!store.listReadyContinuations().some(row=>row.event_id===delayed.event_id))

  const neverStarted=build('confirmed-not-started')
  finishRead(neverStarted.tool.id)
  const former=store.claimContinuation(neverStarted.event_id,{holder:'first',lease_ms:5})
  store.markContinuationDispatched(neverStarted.event_id,{token:former.token})
  clock+=5
  assert.equal(store.reconcileContinuation(neverStarted.event_id,{request_id:former.continuation.request_id,dispatch_revision:1,
    status:'not_started'}).status,'pending')
  const current=store.claimContinuation(neverStarted.event_id,{holder:'second',lease_ms:5})
  assert.equal(current.continuation.request_id,former.continuation.request_id)
  assert.equal(store.markContinuationDispatched(neverStarted.event_id,{token:current.token}).dispatch_revision,2)
  clock+=5
  assert.throws(()=>store.reconcileContinuation(neverStarted.event_id,{request_id:former.continuation.request_id,
    dispatch_revision:1,status:'unknown'}),/请求不匹配/)
  assert.equal(store.finishContinuation(neverStarted.event_id,{token:current.token,status:'completed'}).status,'completed')

  const stale=build('superseded')
  finishRead(stale.tool.id)
  const old=store.claimContinuation(stale.event_id,{holder:'first'})
  assert.equal(store.putDecision({event_id:stale.event_id,expected_revision:1,kind:'read'}).revision,2)
  assert.throws(()=>store.markContinuationDispatched(stale.event_id,{token:old.token}),/已失效/)
  const latest=store.requestTool({...stale.request,decision_revision:2}).tool
  finishRead(latest.id)
  const latestClaim=store.claimContinuation(stale.event_id,{holder:'second'})
  assert.equal(latestClaim.continuation.request_id,old.continuation.request_id)
  assert.equal(latestClaim.continuation.tool_id,latest.id)
  assert.throws(()=>store.releaseContinuation(stale.event_id,{token:old.token}),/已失效/)
  assert.equal(store.releaseContinuation(stale.event_id,{token:latestClaim.token}).status,'pending')
  const released=peer.claimContinuation(stale.event_id,{holder:'available'})
  assert.equal(released.continuation.request_id,latestClaim.continuation.request_id)
  peer.markContinuationDispatched(stale.event_id,{token:released.token})
  assert.throws(()=>store.releaseContinuation(stale.event_id,{token:released.token}),/已失效/)
  peer.finishContinuation(stale.event_id,{token:released.token,status:'completed'})

  const dropped=build('expired-parent')
  finishRead(dropped.tool.id)
  const droppedClaim=store.claimContinuation(dropped.event_id,{holder:'first'})
  assert.throws(()=>store.recordContinuationDecision(dropped.event_id,droppedClaim.continuation.request_id,'silence','waiting'),/尚未发送/)
  assert.throws(()=>store.dropContinuation(dropped.event_id,{token:'wrong',reason:'wrong token'}),/已失效/)
  assert.equal(store.dropContinuation(dropped.event_id,{token:droppedClaim.token,reason:'expired parent'}).status,'failed')
  assert.equal(store.claimContinuation(dropped.event_id,{holder:'second'}).status,'failed')

  const artifactEvent=build('artifact')
  const artifactRevision={event_id:artifactEvent.event_id,decision_revision:1,owner_scope:owner}
  const draft={...artifactRevision,key:'fixture-draft',body:{platform:'fixture',title:'example',text:'test body'}}
  const artifact=store.putArtifact(draft)
  assert.equal(artifact.status,'pending')
  assert.equal(store.putArtifact({...draft,body:{text:'test body',title:'example',platform:'fixture'}}).digest,artifact.digest)
  assert.throws(()=>store.putArtifact({...draft,body:{text:' changed body '}}),/不同内容/)
  assert.equal(store.getArtifact(artifact.id,{owner_scope:stranger}),null)
  assert.equal(store.revokeArtifact(artifact.id,{owner_scope:stranger}),null)
  assert.deepEqual(store.listArtifacts({owner_scope:stranger}),[])
  assert.throws(()=>store.approveArtifact(artifact.id,{owner_scope:stranger,digest:artifact.digest}),/产物不存在/)
  assert.throws(()=>store.approveArtifact(artifact.id,{owner_scope:owner,digest:'incorrect'}),/摘要不匹配/)
  const approval=store.approveArtifact(artifact.id,{owner_scope:owner,digest:artifact.digest})
  assert.equal(approval.status,'approved')
  assert.equal(approval.approved_at,clock)
  const resultDigest='f'.repeat(64),invocation=store.recordInvocation(artifactEvent.event_id,artifact.id,resultDigest)
  assert.equal(invocation.event.envelope.parent_event_id,artifactEvent.event_id)
  assert.equal(invocation.event.envelope.artifact_digest,artifact.digest)
  assert.equal(store.recordInvocation(artifactEvent.event_id,artifact.id,resultDigest).duplicate,true)
  assert.throws(()=>store.recordInvocation(dropped.event_id,artifact.id,resultDigest),/不属于当前任务/)
  reopen()
  assert.deepEqual(store.getArtifact(artifact.id,{owner_scope:owner}),approval)
  clock+=1
  assert.equal(store.revokeArtifact(artifact.id,{owner_scope:owner}).revoked_at,clock)
  assert.throws(()=>store.approveArtifact(artifact.id,{owner_scope:owner,digest:artifact.digest}),/已失效/)
  assert.throws(()=>store.recordInvocation(artifactEvent.event_id,artifact.id,resultDigest),/审批已失效/)
  const expiring=store.putArtifact({...draft,key:'expiring',expires_at:clock+1})
  store.approveArtifact(expiring.id,{owner_scope:owner,digest:expiring.digest})
  clock+=1
  assert.equal(store.getArtifact(expiring.id,{owner_scope:owner}).status,'expired')
  assert.throws(()=>store.approveArtifact(expiring.id,{owner_scope:owner,digest:expiring.digest}),/已失效/)
  const superseded=store.putArtifact({...draft,key:'superseded'})
  store.putDecision({event_id:artifactEvent.event_id,expected_revision:1,kind:'stop'})
  assert.equal(store.getArtifact(superseded.id,{owner_scope:owner}).status,'stale')

  const wakeEvent=event('wake-origin')
  const wake={id:'fixture-reminder',expected_revision:0,event_id:wakeEvent,due_at:clock+5,data:{text:'fixture wake'}}
  assert.equal(store.putWake(wake).revision,1)
  assert.equal(store.putWake({...wake,expected_revision:1,due_at:clock+10}).revision,2)
  assert.throws(()=>store.cancelWake(wake.id,{expected_revision:1}),/版本已更新/)
  clock+=5
  assert.deepEqual(store.claimDueWakes(),[])
  reopen()
  clock+=5
  const [fired]=store.claimDueWakes()
  assert.equal(fired.wake.revision,2)
  assert.equal(fired.event.envelope.parent_event_id,wakeEvent)
  assert.deepEqual(peer.claimDueWakes(),[])
  reopen()
  assert.equal(store.listUndecidedWakes()[0].event.id,fired.event.id)
  assert.equal(store.cancelWake(wake.id,{expected_revision:2}).status,'canceled')
  assert.deepEqual(store.listUndecidedWakes(),[])
  assert.throws(()=>store.putDecision({event_id:fired.event.id,expected_revision:0,kind:'wake'}),/已取消或改期/)
  const beforeFiring=store.putWake({...wake,expected_revision:3,due_at:clock+5})
  store.cancelWake(wake.id,{expected_revision:beforeFiring.revision})
  clock+=5
  assert.deepEqual(store.claimDueWakes(),[])
  store.putWake({...wake,expected_revision:5,due_at:clock})
  const [rescheduled]=store.claimDueWakes()
  assert.notEqual(rescheduled.event.id,fired.event.id)
  store.putDecision({event_id:rescheduled.event.id,expected_revision:0,kind:'wake'})
  assert.deepEqual(store.listUndecidedWakes(),[])
  const fromWake={event_id:rescheduled.event.id,decision_revision:1,key:'wake-step',operation:'fixture-read'}
  const queuedByWake=store.requestTool(fromWake).tool
  assert.ok(store.listReadyTools().some(row=>row.id===queuedByWake.id))
  store.cancelWake(wake.id,{expected_revision:rescheduled.wake.revision})
  assert.equal(peer.claimTool(queuedByWake.id,{holder:'stale-wake'}).status,'stale')
  assert.ok(!store.listReadyTools().some(row=>row.id===queuedByWake.id))

  const external={...wake,id:'host-reminder',due_at:clock+10}
  const receipt={expected_revision:1,schedule_id:'host-123',message_id:'message-123'}
  assert.throws(()=>store.putWake({...external,data:{host_schedule_id:receipt.schedule_id}}),/单独绑定/)
  store.putWake(external)
  const linked=store.bindWakeSchedule(external.id,receipt)
  const linkedId=linked.data.host_schedule_id
  assert.equal(linkedId,receipt.schedule_id)
  assert.equal(linked.revision,1)
  assert.throws(()=>store.bindWakeSchedule(external.id,receipt),/已绑定/)
  const competing={...external,id:'competing-reminder'}
  store.putWake(competing)
  assert.throws(()=>store.bindWakeSchedule(competing.id,receipt),/已绑定/)
  store.cancelWake(competing.id,{expected_revision:1})
  assert.equal(store.fireWake(external.id,receipt),null)
  clock+=10
  reopen()
  assert.deepEqual(store.claimDueWakes(),[])
  assert.equal(store.fireWake(external.id,{...receipt,expected_revision:2}),null)
  assert.equal(store.fireWake(external.id,{...receipt,schedule_id:'wrong-schedule'}),null)
  const delivered=store.fireWake(external.id,receipt)
  assert.equal(delivered.event.envelope.message_id,receipt.message_id)
  assert.deepEqual(peer.fireWake(external.id,receipt),delivered)
  assert.equal(peer.fireWake(external.id,{...receipt,message_id:'different-message'}),null)
  const reissued=store.putWake({...external,expected_revision:1,due_at:clock})
  assert.equal(reissued.data.host_schedule_id,undefined)
  assert.equal(peer.fireWake(external.id,receipt),null)
  assert.throws(()=>store.putDecision({event_id:delivered.event.id,expected_revision:0,kind:'wake'}),/已取消或改期/)
  const reissuedReceipt={expected_revision:2,schedule_id:'host-124',message_id:'message-124'}
  store.bindWakeSchedule(external.id,reissuedReceipt)
  store.cancelWake(external.id,{expected_revision:2})
  assert.equal(peer.fireWake(external.id,reissuedReceipt),null)

  console.log('流程数据库隔离、去重、决定版本、开发任务原子保存、工具重试、续接核对、产物授权与提醒恢复验证通过')
}finally{
  peer?.close()
  store?.close()
  rmSync(root,{recursive:true,force:true})
}
