import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {NativeStore} from '../native/store.mjs'
import {NativeOutbox,configureNativeWorkflowApprovals} from '../native/outbox.mjs'
import {NativeActivity} from '../native/activity.mjs'
import {initNativeDefaults} from '../native/defaults.mjs'
import {createNativeCore} from '../native/core.mjs'
import {NativeWorkflowStore} from '../native/workflow-store.mjs'
import {createNativeCoreSdkFixture} from './fixtures/native-core-sdk.mjs'

const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'native-dead-publications-')),originalFetch=globalThis.fetch,originalKill=process.kill
const DEAD=2147483001,ALIVE=2147483002,DENIED=2147483003,stores=[],cores=[],workflows=[]
let clock=1794190000000,network=0,probes=0
globalThis.fetch=async()=>{network++;throw Error('dead lease fixture forbids real network')}
process.kill=(pid,signal)=>{probes++;assert.equal(signal,0,'recovery only probes process existence');if(pid===DEAD)throw Object.assign(new Error('synthetic process gone'),{code:'ESRCH'});if(pid===DENIED)throw Object.assign(new Error('synthetic permission denial'),{code:'EPERM'});if(pid===ALIVE||pid===process.pid)return true;throw Error('unexpected synthetic PID '+pid)}
const patch=(store,id,extra)=>{const doc=store.getDocument(id);store.putDocument({id,type:doc.type,expected_revision:doc.revision,value:{...doc.value,...extra}})}
function channel(store,pid,holder){const old=store.getDocument('runtime-lease:channels');store.putDocument({id:'runtime-lease:channels',type:'runtime_lease',expected_revision:old?.revision??0,value:{scope:'channels',holder_id:holder,pid,lease_until:clock+600000,renewed_at:clock}})}
function fixture(name,{lease_action=true,controlled=false,binding=true,pastNetworkAttempt=false}={}){
  const store=new NativeStore({file:path.join(root,name,'state.sqlite'),create:true,now:()=>clock});stores.push(store);initNativeDefaults(store,{owner:{id:'explicit-owner',display_name:'合成主人',identities:[]}})
  const cfg=store.getDocument('activity').value;patch(store,'activity',{...cfg,enabled:true,idle:{...cfg.idle,enabled:false}})
  const holder='synthetic-holder:'+name;channel(store,process.pid,holder)
  const outbox=new NativeOutbox({store,now:()=>clock}),activity=new NativeActivity({store,now:()=>clock,publication_runner:async()=>{throw Error('no publication runner is invoked by recovery')}})
  const prepared=outbox.prepare({platform:'tieba',kind:'tieba.reply',target:{bar:'合成吧',thread_id:'100',post_id:'200'},body:'合成原稿，目标正文与授权不得变化。',idempotency_key:name,approval:controlled?'required':'authorized'})
  let workflow,decision,authorization=prepared.authorization
  if(controlled){
    workflow=new NativeWorkflowStore({file:path.join(root,name,'workflow.sqlite'),now:()=>clock})
    workflows.push(workflow)
    configureNativeWorkflowApprovals(store,()=>workflow)
    const {id,platform,request_digest}=prepared.action
    const {event}=workflow.recordEvent({source:'tieba',source_key:name,platform:'tieba',account_uid:'123',
      session_id:'synthetic-session',conversation_id:'thread:100:200'})
    decision=workflow.putDecision({event_id:event.id,expected_revision:0,kind:'reply'})
    if(binding)workflow.bindChannelAction({action_id:id,platform,request_digest,
      decisions:[{event_id:event.id,decision_revision:decision.revision}],exclusive:true})
    outbox.protectWorkflowDraft(id,{expected_digest:request_digest})
    authorization=outbox.approve(id,{expected_digest:request_digest}).authorization
  }
  const carrier=activity.enqueuePublication({platform:'tieba',action_id:prepared.action.id}).task;activity.activatePublication(carrier.id,{expected_digest:carrier.request_digest})
  const claim=activity._claim({idle:false,platform:'tieba',execution:'publication'});assert.ok(claim.batch)
  if(pastNetworkAttempt)outbox._event(outbox.get(prepared.action.id),'network_started:synthetic-previous-lease')
  const leased=lease_action?outbox.lease(prepared.action.id,{authorization,expected_digest:prepared.action.request_digest,lease_ms:600000}):null
  const f={store,outbox,activity,prepared,carrier,claim,leased,holder,workflow,decision}
  if(leased){assert.equal(outbox.get(prepared.action.id,{internal:true}).metadata.lease_owner_pid,process.pid);assert.equal(outbox.get(prepared.action.id,{internal:true}).metadata.lease_owner_holder_id,holder);assert.equal(outbox.get(prepared.action.id).metadata.lease_owner_pid,undefined)}
  assert.equal(activity._get(carrier.id,true).metadata.lease_owner_pid,process.pid);assert.equal(activity.get(carrier.id).metadata.lease_owner_holder_id,undefined)
  return f
}
function previousOwner(f,{pid=DEAD,legacy=false,wrong_action_holder=false}={}){
  // Only the isolated persisted fixture is changed to emulate a prior process.
  // Production callers cannot provide lease-owner fields to lease()/claim().
  channel(f.store,pid,f.holder)
  for(const id of [f.carrier.id,...(f.leased?[f.prepared.action.id]:[])]){const raw=f.store.db.prepare('SELECT metadata_json FROM actions WHERE id=?').get(id),meta=JSON.parse(raw.metadata_json);if(legacy){delete meta.lease_owner_pid;delete meta.lease_owner_holder_id}else{meta.lease_owner_pid=pid;meta.lease_owner_holder_id=wrong_action_holder&&id===f.prepared.action.id?'foreign-holder':f.holder}f.store.db.prepare('UPDATE actions SET metadata_json=? WHERE id=?').run(JSON.stringify(meta),id)}
}
const actions=store=>store.db.prepare('SELECT * FROM actions ORDER BY id').all(),documents=store=>store.db.prepare('SELECT * FROM documents ORDER BY id').all()
const holderAfterCutover='synthetic-current-holder'
function orphanFixture(name,{expired=true,settleCarrier=false,binding=true,pastNetworkAttempt=false,...prior}={}){
  const f=fixture(name,{controlled:true,binding,pastNetworkAttempt})
  previousOwner(f,prior)
  if(expired)clock=f.claim.batch.lease_until+1
  channel(f.store,process.pid,holderAfterCutover)
  if(settleCarrier){
    f.activity.scheduleIdle()
    assert.equal(f.activity.get(f.carrier.id).status,'unknown')
    assert.equal(f.outbox.get(f.prepared.action.id).status,'leased','only the native activity lease expired')
  }
  return f
}
const verifyBinding=f=>({id,platform,request_digest})=>f.workflow.assertChannelAction({action_id:id,platform,request_digest})
const recoverOrphan=(f,verify=verifyBinding(f),holder_id=holderAfterCutover)=>f.activity.recoverOrphanedWorkflowPublications({holder_id,verify})
function updateActionMetadata(f,id,values){
  const row=f.store.db.prepare('SELECT metadata_json FROM actions WHERE id=?').get(id)
  f.store.db.prepare('UPDATE actions SET metadata_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(row.metadata_json),...values}),id)
}
try{
  const good=fixture('known-dead'),beforeAction=good.outbox.get(good.prepared.action.id,{internal:true});previousOwner(good)
  const beforeDocs=documents(good.store),future=clock+5000;good.store.db.prepare('UPDATE actions SET not_before=? WHERE id=?').run(future,good.prepared.action.id)
  const recovered=good.activity.recoverDeadChannelLeases();assert.equal(recovered.recovered.length,1)
  const restored=good.outbox.get(good.prepared.action.id,{internal:true}),restoredCarrier=good.activity._get(good.carrier.id,true)
  assert.equal(restored.status,'queued');assert.equal(restored.metadata.network_started,false);assert.equal(restored.metadata.lease_token,'');assert.equal(restoredCarrier.status,'queued');assert.equal(restoredCarrier.metadata.lease_until,0);assert.equal(restoredCarrier.not_before,future)
  for(const key of ['id','body','target','request_digest','body_digest','approval_token'])assert.deepEqual(restored[key],beforeAction[key],key+' stays frozen')
  assert.deepEqual(documents(good.store),beforeDocs,'recovery changes no quotas, token budget, configuration or persona')
  assert.equal(good.activity.recoverDeadChannelLeases().recovered.length,0,'recovery is idempotent')
  assert.throws(()=>good.outbox.markNetworkStarted(restored.id,good.leased.lease_token),/租约/)
  assert.throws(()=>good.activity._markStarted(good.claim.batch,good.claim.lease_token),/租约/,'a stale prior worker cannot revive its old capability')
  channel(good.store,process.pid,'new-worker');clock=future
  const next=good.activity._claim({idle:false,platform:'tieba',execution:'publication'});assert.ok(next.batch);assert.equal(good.activity._get(good.carrier.id,true).metadata.lease_owner_pid,process.pid)
  const nextLease=good.outbox.lease(restored.id,{authorization:restored.approval_token,expected_digest:restored.request_digest});assert.equal(nextLease.allowed,true);assert.equal(good.outbox.get(restored.id,{internal:true}).metadata.lease_owner_holder_id,'new-worker')

  for(const config of [{name:'alive',pid:ALIVE},{name:'denied',pid:DENIED},{name:'legacy',legacy:true},{name:'wrong-holder',wrong_action_holder:true}]){
    const f=fixture(config.name);previousOwner(f,config);const before=actions(f.store);assert.equal(f.activity.recoverDeadChannelLeases().recovered.length,0,config.name);assert.deepEqual(actions(f.store),before,config.name+' never releases a lease without exact death/ownership proof')
  }
  const started=fixture('network-started');started.outbox.markNetworkStarted(started.prepared.action.id,started.leased.lease_token);previousOwner(started);const startedBefore=actions(started.store);assert.equal(started.activity.recoverDeadChannelLeases().recovered.length,0);assert.deepEqual(actions(started.store),startedBefore,'a started write is never replayed')
  const unknown=fixture('unknown');unknown.outbox.finish(unknown.prepared.action.id,{lease_token:unknown.leased.lease_token,outcome:'unknown'});previousOwner(unknown);assert.equal(unknown.activity.recoverDeadChannelLeases().recovered.length,0);assert.equal(unknown.outbox.get(unknown.prepared.action.id).status,'unknown')
  const beforeLease=fixture('carrier-only',{lease_action:false});previousOwner(beforeLease);assert.equal(beforeLease.activity.recoverDeadChannelLeases().recovered.length,1,'death before acquiring the outbox lease also frees the carrier')
  const changed=fixture('changed-body');previousOwner(changed);changed.store.db.prepare('UPDATE actions SET body=? WHERE id=?').run('合成损坏正文',changed.prepared.action.id);assert.equal(changed.activity.recoverDeadChannelLeases().recovered.length,0,'digest mismatch prevents restoration')
  const foreign=fixture('different-channel');previousOwner(foreign);channel(foreign.store,DEAD,'unrelated-channel-holder');assert.equal(foreign.activity.recoverDeadChannelLeases().recovered.length,0)
  const running=fixture('carrier-marked-started');running.activity._markStarted(running.claim.batch,running.claim.lease_token);previousOwner(running);assert.equal(running.activity.recoverDeadChannelLeases().recovered.length,0)

  for(const {name,pid,started,expected} of [
    {name:'dead-unstarted',pid:DEAD,expected:1},{name:'dead-started',pid:DEAD,started:true,expected:0},
    {name:'alive-unstarted',pid:ALIVE,expected:0},{name:'denied-unstarted',pid:DENIED,expected:0}
  ]){
    const model=fixture(name,{lease_action:false})
    const activity=new NativeActivity({store:model.store,now:()=>clock,runner:async()=>{throw Error('recovery never calls the model')}})
    const task=activity.enqueue({platform:'tieba',kind:'explore',trigger:'manual',target:{bar:'合成吧'},human:true}).task
    const claim=activity._claim({idle:false,platform:'tieba',execution:'model'})
    assert.equal(claim.batch.tasks[0].id,task.id)
    if(started)activity._markStarted(claim.batch,claim.lease_token)
    previousOwner({...model,carrier:task},{pid})
    const result=activity.recoverDeadChannelLeases()
    assert.equal(result.recovered_models??0,expected,name)
    assert.equal(activity.get(task.id).status,expected?'queued':started?'running':'leased',name)
    const reservation=model.store.db.prepare('SELECT status,metadata_json FROM actions WHERE id=?').get(claim.batch.reservation_id)
    assert.equal(reservation.status,expected?'cancelled':started?'running':'reserved',name)
    if(expected){
      assert.equal(JSON.parse(reservation.metadata_json).wake_charge,0)
      assert.throws(()=>activity._markStarted(claim.batch,claim.lease_token),/租约/)
      assert.equal(activity.recoverDeadChannelLeases().recovered_models,0)
    }
  }

  const startup=fixture('core-startup');previousOwner(startup);patch(startup.store,'activity',{enabled:false})
  const fake=createNativeCoreSdkFixture({now:()=>clock}),core=createNativeCore(fake.ctx,{store:startup.store,sdk:fake.sdk,runtime_root:path.join(root,'startup-runtime'),now:()=>clock,schedule:false,audit_only:false,fetcher:globalThis.fetch});cores.push(core)
  await core.start();assert.equal(startup.outbox.get(startup.prepared.action.id).status,'queued');assert.equal(startup.activity.get(startup.carrier.id).status,'queued');assert.equal(startup.store.getDocument('runtime-lease:channels').value.pid,process.pid,'startup restores only before replacing the old channel lease')

  for(const settleCarrier of [false,true]){
    const f=orphanFixture(settleCarrier?'workflow-orphan-expired-carrier':'workflow-orphan-still-leased',{settleCarrier})
    const {id:actionId}=f.prepared.action,{id:carrierId}=f.carrier
    const due=clock+6000
    f.store.db.prepare('UPDATE actions SET not_before=? WHERE id=?').run(due,actionId)
    const originalAction=f.outbox.get(actionId,{internal:true}),originalCarrier=f.activity._get(carrierId,true)
    const frozenGrant=f.workflow.channelApproval({action_id:actionId,platform:'tieba',request_digest:originalAction.request_digest})
    const beforeDocuments=documents(f.store)
    assert.deepEqual(f.outbox.expire({platform:'qq'}),[],'QQ startup only expires its own actions')
    assert.equal(f.outbox.get(actionId).status,'leased','platform expiry must leave the old Tieba lease for exact recovery')
    const result=recoverOrphan(f)
    assert.deepEqual(result.recovered,[{carrier_id:carrierId,action_id:actionId}])
    const nextAction=f.outbox.get(actionId,{internal:true}),nextCarrier=f.activity._get(carrierId,true)
    assert.equal(nextAction.status,'queued')
    assert.equal(nextAction.metadata.network_started,false)
    assert.equal(nextAction.metadata.lease_token,'')
    assert.equal(nextCarrier.status,'queued')
    assert.equal(nextCarrier.not_before,due)
    assert.equal(nextCarrier.metadata.not_started,true)
    assert.equal(nextCarrier.metadata.lease_token,'')
    assert.equal(nextAction.not_before,originalAction.not_before)
    assert.equal(nextAction.approval_token,frozenGrant)
    for(const key of ['id','body','target','request_digest','body_digest']){
      assert.deepEqual(nextAction[key],originalAction[key],key+' of the original outbox stays frozen')
      assert.deepEqual(nextCarrier[key],originalCarrier[key],key+' of the original carrier stays frozen')
    }
    assert.deepEqual(documents(f.store),beforeDocuments,'reclaim does not modify budgets, globals, or the active holder')
    assert.deepEqual(f.store.db.prepare('SELECT status,approval_token FROM actions WHERE id=?').get(actionId),
      Object.assign(Object.create(null),{status:'blocked',approval_token:''}),'downlevel workers cannot claim the protected result')
    assert.deepEqual(recoverOrphan(f).recovered,[],'the same preserved operation is requeued only once')
    assert.throws(()=>f.outbox.markNetworkStarted(actionId,f.leased.lease_token),/租约/)
    assert.throws(()=>f.activity._markStarted(f.claim.batch,f.claim.lease_token),/租约/)
    const events=f.store.db.prepare("SELECT event_key FROM journal_events WHERE event_key GLOB ? OR event_key GLOB ?")
      .all(actionId+':network_started:*',actionId+':confirmed:*')
    assert.deepEqual(events,[],'locally recovering the lease records no network start or confirmation')
  }

  for(const {name,options,mutate,verify,holder_id} of [
    {name:'still-within-prior-lease',options:{expired:false}},
    {name:'prior-owner-alive',options:{pid:ALIVE}},
    {name:'prior-owner-unverifiable',options:{pid:DENIED}},
    {name:'legacy-untagged',options:{legacy:true}},
    {name:'prior-owner-mismatch',options:{wrong_action_holder:true}},
    {name:'missing-decision-binding',options:{binding:false}},
    {name:'explicitly-revoked-decision',mutate:f=>f.workflow.putDecision({
      event_id:f.decision.event_id,expected_revision:f.decision.revision,kind:'silence'})},
    {name:'missing-approval-storage',mutate:f=>configureNativeWorkflowApprovals(f.store,()=>null)},
    {name:'wrong-current-holder',holder_id:'untrusted-holder'},
    {name:'current-holder-not-this-process',mutate:f=>channel(f.store,ALIVE,holderAfterCutover)},
    {name:'expired-current-holder',mutate:f=>patch(f.store,'runtime-lease:channels',{lease_until:clock})},
    {name:'proof-callback-unavailable',verify:()=>{throw Error('synthetic workflow scope unavailable')}},
    {name:'network-started-on-source',mutate:f=>updateActionMetadata(f,f.prepared.action.id,{network_started:true})},
    {name:'dispatch-started-on-carrier',mutate:f=>updateActionMetadata(f,f.carrier.id,{dispatch_started:true})},
    {name:'model-started-on-carrier',mutate:f=>updateActionMetadata(f,f.carrier.id,{model_started:true})},
    {name:'nonempty-source-receipt',mutate:f=>f.store.db.prepare('UPDATE actions SET receipt_json=? WHERE id=?')
      .run('{"review_pending":true}',f.prepared.action.id)},
    {name:'historical-network-start',options:{pastNetworkAttempt:true}},
    {name:'unknown-without-native-expiry',mutate:f=>{
      f.store.db.prepare("UPDATE actions SET status='unknown' WHERE id=?").run(f.carrier.id)
      updateActionMetadata(f,f.carrier.id,{lease_token:'',lease_until:0})
    }},
    {name:'expiry-for-different-carrier-batch',options:{settleCarrier:true},
      mutate:f=>updateActionMetadata(f,f.carrier.id,{batch_id:'unrelated-activity-batch'})},
    {name:'newer-outbox-transition',mutate:f=>f.outbox._event(f.outbox.get(f.prepared.action.id),'synthetic-later-transition')},
    {name:'frozen-request-changed',mutate:f=>f.store.db.prepare('UPDATE actions SET body=? WHERE id=?')
      .run('不同的原稿',f.prepared.action.id)},
  ]){
    const f=orphanFixture('workflow-orphan-'+name,options)
    mutate?.(f)
    const before=actions(f.store)
    assert.deepEqual(recoverOrphan(f,verify,holder_id).recovered,[],name)
    assert.deepEqual(actions(f.store),before,name+' must leave actions byte-for-byte unchanged')
  }
  assert.equal(network,0)
  console.log(JSON.stringify({ok:true,synthetic_only:true,trusted_pid_and_channel_holder:true,esrch_only:true,unknown_started_live_and_legacy_untouched:true,exact_frozen_draft_and_authorization:true,budgets_unchanged:true,stale_tokens_revoked:true,startup_before_channel_replacement:true,expired_controlled_pairs_recovered_under_current_holder:true,native_carrier_expiry_preserved_proof:true,real_network:network,model_calls:0,publications:0,liveness_probes:probes}))
}finally{for(const core of cores.reverse())await core.close();for(const workflow of workflows)workflow.close();for(const store of stores)store.close();process.kill=originalKill;globalThis.fetch=originalFetch;fs.rmSync(root,{recursive:true,force:true})}
