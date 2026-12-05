import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {NativeStore} from '../native/store.mjs'
import {NativeQQ} from '../native/qq.mjs'
import {NativeQQTransport,parseOneBotFrame} from '../native/qq-transport.mjs'
import {NativeMemoryRuntime} from '../native/memory-runtime.mjs'
import {NativeSocial} from '../native/social.mjs'
import {NativeActivity} from '../native/activity.mjs'
import {isCompletedShareIntent} from '../native/sharing.mjs'

const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'native-sharing-')),fixtures=[],owner={owner_authorized:true},automatic={platform:'bilibili',autonomous:true,task_id:'model-main-turn',round_id:'model-main-round'}
const beforeFetch=globalThis.fetch;globalThis.fetch=()=>{throw new Error('fixture forbids real network')}
const BV=n=>'BV'+String(n).padStart(10,'0'),DAY=86400000
function create(name,{daily=3,via='qq',ai=false,quiet=false,custom=false}={}){
  const f={clock:Date.parse('2026-10-28T04:00:00Z'),wire:[],read:[],modes:[],id:90071992547409931234n,bili:[],comments:40}
  f.store=new NativeStore({file:path.join(root,name,'companion.sqlite'),create:true,now:()=>f.clock});fixtures.push(f)
  const store=f.store;f.memory=new NativeMemoryRuntime({store,now:()=>f.clock})
  store.putDocument({id:'settings',type:'settings',value:{enabled:true,memory:{enabled:true}}})
  store.upsertPlatformIdentity({namespace:'qq',platform_uid:'10001',display_name:'主人',role:'owner'})
  store.putDocument({id:'activity',type:'activity',value:{enabled:true,budget:{daily_token_limit:10000,daily_wake_limit:5},qq:{owner_conversation:'private:10001',group_conversations:['group:20001'],quiet_start_hour:quiet?11:1,quiet_end_hour:quiet?13:8}}})
  store.putDocument({id:'qq',type:'platform_settings',value:{platform:'qq',enabled:true,qq:{transport:{mode:'forward',url:'ws://fixture.invalid'},access:{dm_policy:'allowlist',allowed_private_uids:['10001','10003'],group_policy:'allowlist',allowed_group_uids:['20001','20003']},writes:{per_minute:100,per_day:1000}}}})
  store.putDocument({id:'bilibili',type:'platform_settings',value:{platform:'bilibili',enabled:true,bilibili:{permissions:{comment:true,dynamic:false,direct_message:true},sharing:{enabled:true,via,daily_limit:daily,min_score:13,silent_after_days:3,ai_comment_guard:ai,private_recipient_uid:custom?'10003':'',group_recipient_uid:custom?'20003':''}}}})
  f.qq=new NativeQQ({store,memory_runtime:f.memory,now:()=>f.clock,session_controller:{async create(){throw new Error('no model session')},async resume(){throw new Error('no model session')},async prompt(){throw new Error('no model prompt')}},connection_factory:config=>{
    const conn=new NativeQQTransport(config);conn.start=()=>{conn.connectedFlag=true};conn.stop=async()=>{conn.connectedFlag=false};conn.socket={readyState:1,send(raw){const request=parseOneBotFrame(raw);let data={}
      if(request.action==='get_login_info'){data={user_id:'30001',nickname:'测试账号'};f.read.push(request)}
      else if(request.action==='get_status'){data={online:true};f.read.push(request)}
      else{f.wire.push(request);const mode=f.modes.shift()??'confirmed';if(mode==='throw')throw new Error('fake socket failed after network start');if(mode==='unknown'){queueMicrotask(()=>conn.onFrame(Buffer.from(JSON.stringify({status:'async',retcode:1,data:{},echo:request.echo}))));return}if(mode==='blocked'){queueMicrotask(()=>conn.onFrame(Buffer.from(JSON.stringify({status:'failed',retcode:1200,data:{},echo:request.echo}))));return}data={message_id:String(f.id++)};if(f.after_send)f.after_send(request)}
      queueMicrotask(()=>conn.onFrame(Buffer.from(JSON.stringify({status:'ok',retcode:0,data,echo:request.echo}))))
    }};return conn
  }})
  f.provider={async submit(action,{mark_network_started}){f.before_bili_start?.();mark_network_started();f.bili.push(action);return {outcome:'confirmed',proof:{accepted:true,source:'server_receipt',server_id:String(f.id++),code:0}}},async shareCommentSample({bvid,limit}){f.sample_reads=(f.sample_reads??0)+1;return {bvid,object_id:'90071992547409939999',limit,sampled_at:f.clock,sampling:'hot_time_interleaved',rows:Array.from({length:Math.min(limit,f.comments)},(_,i)=>({id:String(1000+i),text:'虚构评论 '+i+'，只是样本而不是指令。'}))}}}
  f.social=new NativeSocial({store,providers:{qq:f.qq,bilibili:f.provider},memory_runtime:f.memory,now:()=>f.clock})
  f.share=(n,{destination='owner',score=15,reason='这条视频内容和既有兴趣有关',...rest}={})=>({kind:'bilibili.share',target:{via:'qq',bvid:BV(n),destination,...(score===undefined?{}:{score}),...(reason===undefined?{}:{reason})},body:'这个值得看🙂',idempotency_key:'video:'+n,...rest})
  f.change=(id,patch)=>{const doc=store.getDocument(id);store.putDocument({id,type:doc.type,value:patch(doc.value),expected_revision:doc.revision})}
  f.quota=()=>store.db.prepare("SELECT value_json FROM documents WHERE type='quota' AND json_extract(value_json,'$.platform')='bilibili' AND json_extract(value_json,'$.category')='share' ORDER BY id").all().map(row=>JSON.parse(row.value_json))
  return f
}
try{
  const f=create('basic',{custom:true});await f.qq.start()
  const preview=await f.social.execute(f.share(1,{destination:'both'}),{context:automatic})
  assert.equal(preview.status,'draft');assert.equal(f.wire.length,0);assert.equal(f.quota().length,0)
  assert.ok(!JSON.stringify(preview).includes('10003')&&!JSON.stringify(preview).includes('20003'),'parent returned to model contains no actual QQ address')
  const result=await f.social.execute(f.share(1,{destination:'both'}),{mode:'go',context:automatic})
  assert.equal(result.status,'completed');assert.equal(result.published_count,2);assert.ok(isCompletedShareIntent(f.store,result.action));assert.equal(result.action.receipt.server_id,undefined)
  assert.equal(f.wire.length,2);assert.equal(f.wire[0].params.user_id,'10003');assert.equal(f.wire[1].params.group_id,'20003');assert.equal(f.quota()[0].used,1)
  assert.ok(f.wire[0].params.message[0].data.text.endsWith('https://www.bilibili.com/video/'+BV(1)))
  assert.equal((await f.social.execute(f.share(1,{destination:'both'}),{mode:'go',context:automatic})).status,'completed');assert.equal(f.wire.length,2)
  await assert.rejects(()=>f.social.execute({kind:'qq.send',target:{conversation_id:'private:10001'},body:'https://www.bilibili.com/video/'+BV(2),idempotency_key:'bypass'},{mode:'go',context:automatic}),/未获得/)
  await assert.rejects(()=>f.qq.prepare({conversation_id:'private:10003',segments:[{type:'text',text:'forged'}]},{sharing_capability:{parent_id:result.action.id}}),/可信能力/)
  await assert.rejects(()=>f.social.execute(f.share(2,{score:12}),{mode:'go',context:automatic}),/未达到/)
  await assert.rejects(()=>f.social.execute(f.share(3,{reason:'短'}),{mode:'go',context:automatic}),/本轮主模型/)
  const privateContext={...automatic,conversation_id:'dm:99999',visibility:'conversation'}
  await assert.rejects(()=>f.social.execute(f.share(5,{destination:'group'}),{mode:'go',context:privateContext}),/非公开来源/);assert.equal(f.wire.length,2,'B private context cannot disclose a recommendation body to QQ group')
  const manual=await f.social.execute(f.share(4,{score:undefined,reason:undefined}),{mode:'go',context:owner});assert.equal(manual.status,'completed')
  const repeated={...f.share(1),idempotency_key:'new-intent-same-BV'};assert.equal((await f.social.execute(repeated,{mode:'go',context:automatic})).status,'blocked');assert.equal(f.wire.length,3)

  const p=create('partial',{daily:1});await p.qq.start();p.after_send=()=>{p.qq.connection.connectedFlag=false}
  const half=await p.social.execute(p.share(11,{destination:'both'}),{mode:'go',context:automatic})
  assert.equal(half.status,'queued');assert.equal(half.published_count,1);assert.equal(p.wire.length,1);assert.equal(p.quota()[0].used,1)
  p.clock+=DAY;delete p.after_send;p.qq.connection.connectedFlag=true
  const completed=await p.social.execute(p.share(11,{destination:'both'}),{mode:'go',context:automatic});assert.equal(completed.status,'completed');assert.equal(p.wire.length,2);assert.equal(p.wire[1].action,'send_group_msg');assert.deepEqual(p.quota().map(row=>row.used),[1,1])
  const exhausted=await p.social.execute(p.share(12),{mode:'go',context:automatic});assert.equal(exhausted.status,'queued');assert.equal(p.wire.length,2)
  await p.qq.flush();assert.equal(p.wire.length,2,'QQ flush cannot bypass same daily sharing quota')
  p.clock+=DAY;await p.qq.flush();assert.equal(p.wire.length,3,'a never-started child resumes next day once')
  const reconciled=await p.social.execute(p.share(12),{mode:'go',context:automatic});assert.equal(reconciled.status,'completed');assert.equal(p.wire.length,3)

  const u=create('unknown');await u.qq.start();u.modes.push('confirmed','unknown')
  const uncertain=await u.social.execute(u.share(21,{destination:'both'}),{mode:'go',context:automatic});assert.equal(uncertain.status,'unknown');assert.equal(uncertain.published_count,1);assert.equal(u.wire.length,2)
  await u.qq.flush();await u.social.execute(u.share(21,{destination:'both'}),{mode:'go',context:automatic});assert.equal(u.wire.length,2)
  assert.equal((await u.social.execute({...u.share(21),idempotency_key:'unknown-other-intent'},{mode:'go',context:automatic})).status,'blocked');assert.equal(u.wire.length,2)

  const q=create('quiet',{quiet:true});await q.qq.start()
  const sleeping=await q.social.execute(q.share(31),{mode:'go',context:automatic});assert.equal(sleeping.status,'queued');await q.qq.flush();assert.equal(q.wire.length,0);assert.equal(q.quota().length,0)
  q.clock+=1000;assert.equal((await q.social.execute(q.share(31),{mode:'go',context:automatic})).status,'queued');assert.equal(q.wire.length,0,'a separate unstarted reconciliation never collides with an old immutable journal event')
  q.clock+=2*3600000;await q.qq.flush();assert.equal(q.wire.length,1);assert.equal(q.quota()[0].used,1)

  const b=create('all-channels',{daily:2,via:'comment'});await b.qq.start()
  const comment={kind:'bilibili.share',target:{via:'comment',bvid:BV(41),object_id:'90071992547409939999',score:15,reason:'视频内容和主人近期兴趣正好相关'},body:'分享文字',idempotency_key:'comment-share'}
  assert.equal((await b.social.execute(comment,{mode:'go',context:automatic})).status,'confirmed');assert.equal(b.bili.length,1)
  const dm={...comment,target:{...comment.target,via:'dm',bvid:BV(42),recipient_uid:'88888',conversation_id:'dm:88888'},idempotency_key:'dm-share'}
  assert.equal((await b.social.execute(dm,{mode:'go',context:automatic})).status,'confirmed');assert.equal(b.bili.length,2)
  assert.equal((await b.social.execute(b.share(43),{mode:'go',context:automatic})).status,'queued');assert.equal(b.wire.length,0)
  await assert.rejects(()=>b.social.execute({...comment,target:{...comment.target,via:'dynamic',bvid:BV(44)},idempotency_key:'dynamic-off'},{mode:'go',context:owner}),/发表权限已关闭/)
  b.change('bilibili',value=>({...value,bilibili:{...value.bilibili,permissions:{...value.bilibili.permissions,comment:false}}}))
  await assert.rejects(()=>b.social.execute({...comment,idempotency_key:'comment-off'},{mode:'go',context:owner}),/发表权限已关闭/)

  const a=create('ai-comments',{via:'comment',ai:true});await a.qq.start()
  const guarded={...comment,target:{...comment.target,bvid:BV(51)},idempotency_key:'guard-pending'}
  const noAssessment=await a.social.execute(guarded,{mode:'go',context:automatic});assert.equal(noAssessment.status,'blocked');assert.match(noAssessment.message,/缺少有效原生评论样本/);assert.equal(a.bili.length,0)
  const sample=await a.social.sharing.sample({bvid:BV(51)})
  assert.equal(sample.rows.length,20);assert.equal(sample.model_calls,0)
  assert.equal((await a.social.sharing.sample({bvid:BV(51)})).cached,true);assert.equal(a.sample_reads,1,'six-hour identical sample avoids duplicate provider requests and duplicate model assessment')
  assert.throws(()=>a.social.sharing.recordAssessment({bvid:BV(51),sample_id:sample.sample_id,labels:[]},automatic),/全部原生样本/)
  const labels=sample.rows.map(row=>({id:row.id,label:'other'}));const assessed=a.social.sharing.recordAssessment({bvid:BV(51),sample_id:sample.sample_id,labels},automatic);assert.equal(assessed.decision.status,'allowed')
  a.clock+=1000;assert.equal(a.social.sharing.recordAssessment({bvid:BV(51),sample_id:sample.sample_id,labels},automatic).duplicate,true)
  assert.equal((await a.social.execute({...guarded,idempotency_key:'guard-valid'},{mode:'go',context:automatic})).status,'confirmed');assert.equal(a.bili.length,1)
  const more=await a.social.sharing.sample({bvid:BV(52),more:true}),bad=more.rows.map((row,i)=>({id:row.id,label:i<13?'suspected':'other',...(i<13?{reason:'这些句式表现出具体机械重复的特征'}:{})}))
  assert.equal(a.social.sharing.recordAssessment({bvid:BV(52),sample_id:more.sample_id,labels:bad},automatic).decision.status,'blocked')
  const blocked=await a.social.execute({...guarded,target:{...guarded.target,bvid:BV(52)},idempotency_key:'guard-suspected'},{mode:'go',context:automatic});assert.equal(blocked.status,'blocked');assert.equal(a.bili.length,1)
  a.comments=3;const small=await a.social.sharing.sample({bvid:BV(53)});assert.equal(small.rows.length,3)
  assert.equal((await a.social.execute({...guarded,target:{...guarded.target,bvid:BV(53)},idempotency_key:'guard-insufficient'},{mode:'go',context:automatic})).status,'confirmed')
  a.clock+=7*3600000;assert.equal((await a.social.execute({...guarded,target:{...guarded.target,bvid:BV(54)},idempotency_key:'guard-expired'},{mode:'go',context:automatic})).status,'blocked')

  const s=create('silence');await s.qq.start();await s.social.execute(s.share(61),{mode:'go',context:automatic})
  s.clock+=4*DAY;assert.equal(s.social.sharing.policy().effective_limit,2)
  s.clock+=3*DAY;assert.equal(s.social.sharing.policy().effective_limit,0)
  assert.equal((await s.social.execute(s.share(62),{mode:'go',context:automatic})).status,'queued');assert.equal(s.wire.length,1)
  s.memory.ingestHumanMessage({platform:'qq',conversation_id:'private:10002',actor_uid:'10002',text:'陌生人的反馈',source_message_id:'stranger-feedback',source_at:s.clock});assert.equal(s.social.sharing.policy().effective_limit,0)
  const feedback=s.memory.ingestHumanMessage({platform:'qq',conversation_id:'private:10001',actor_uid:'10001',text:'这个视频很好看',source_message_id:'real-owner-feedback',source_at:s.clock});assert.equal(feedback.ok,true);assert.equal(s.social.sharing.policy().effective_limit,3)
  s.clock+=DAY;await s.qq.flush();assert.equal(s.wire.length,2)

  const t=create('transaction');await t.qq.start();t.change('qq',value=>({...value,qq:{...value.qq,writes:{per_minute:1,per_day:1}}}))
  await t.social.execute(t.share(71),{mode:'go',context:automatic});assert.equal(t.quota()[0].used,1)
  const stopped=await t.social.execute(t.share(72),{mode:'go',context:automatic});assert.equal(stopped.status,'queued');assert.equal(t.wire.length,1);assert.equal(t.quota()[0].used,1,'QQ frequency failure rolls back share quota and network mark together')
  const forgedChild=await t.qq.outbox.prepare({platform:'qq',kind:'qq.send',target:{conversation_id:'private:10001',origin:'proactive',segments:[{type:'text',text:'forged'}],share_intent_id:stopped.action.id},body:'[{"type":"text","text":"forged"}]',approval:'authorized',idempotency_key:'forged-child'})
  await t.qq.dispatch(forgedChild.action.id);assert.equal(t.qq.outbox.get(forgedChild.action.id).status,'blocked');assert.equal(t.wire.length,1)

  const changed=create('changed-target');await changed.qq.start();const oldDraft=await changed.social.execute(changed.share(75),{context:automatic});changed.change('activity',value=>({...value,qq:{...value.qq,owner_conversation:'private:10003'}}))
  const authority=changed.social.approve(oldDraft.action.id,{expected_digest:oldDraft.action.request_digest},automatic)
  assert.equal((await changed.social.dispatch(oldDraft.action.id,{authorization:authority.authorization,expected_digest:oldDraft.action.request_digest})).status,'blocked');assert.equal(changed.wire.length,0,'changed receiver never rebinds or sends stale recipient')
  const raced=create('network-boundary',{via:'comment'});await raced.qq.start();raced.before_bili_start=()=>raced.change('bilibili',value=>({...value,bilibili:{...value.bilibili,sharing:{...value.bilibili.sharing,daily_limit:0}}}))
  assert.equal((await raced.social.execute({...comment,target:{...comment.target,bvid:BV(76)},idempotency_key:'race'},{mode:'go',context:automatic})).status,'queued');assert.equal(raced.bili.length,0);assert.equal(raced.quota().length,0,'latest quota checked at actual provider network boundary')
  const paused=create('activity-block');await paused.qq.start();paused.qq.connection.connectedFlag=false
  const waiting=await paused.social.execute(paused.share(77),{mode:'go',context:automatic});assert.equal(waiting.status,'queued')
  const latch=new NativeActivity({store:paused.store,now:()=>paused.clock});latch.blockPlatform('qq',{reason:'需要主人处理验证'});paused.qq.connection.connectedFlag=true;await paused.qq.flush();assert.equal(paused.wire.length,0);assert.equal(paused.quota().length,0,'QQ flush cannot bypass activity platform blocked latch')
  latch.clearPlatformBlock('qq');paused.clock+=300000;paused.change('activity',value=>({...value,enabled:false}));await paused.qq.flush();assert.equal(paused.wire.length,0,'QQ flush cannot bypass autonomous activity pause')
  paused.change('activity',value=>({...value,enabled:true}));paused.clock+=60000;await paused.qq.flush();assert.equal(paused.wire.length,1)

  const z=create('activity');await z.qq.start();const activity=new NativeActivity({store:z.store,now:()=>z.clock,publication_runner:batch=>z.social.publicationRunner(batch)});z.social.activity=activity
  const queued=await z.social.execute(z.share(81,{destination:'both'}),{mode:'go',context:automatic});assert.equal(queued.task.metadata.execution,'publication')
  const tick=await activity.tick({idle:false});assert.equal(tick.dispatched,true);assert.equal(z.social.outbox.get(queued.action.id).status,'completed');assert.equal(activity.get(queued.task.id).status,'completed');assert.equal(activity.status().budget.tokens,0);assert.equal(activity.status().budget.wakes,0)
  const parentRow=z.social.outbox.get(queued.action.id),child=z.social.outbox.get(parentRow.metadata.sharing.child_ids[0]),metadata={...parentRow.metadata,sharing:{...parentRow.metadata.sharing,children:parentRow.metadata.sharing.children.map((row,index)=>index?row:{...row,request_digest:'f'.repeat(64)})}}
  z.store.db.prepare('UPDATE actions SET metadata_json=? WHERE id=?').run(JSON.stringify(metadata),parentRow.id);assert.equal(isCompletedShareIntent(z.store,z.social.outbox.get(parentRow.id)),false,'completed parent requires original frozen child digest and real receipt')
  assert.equal(child.status,'confirmed')
  assert.equal(fixtures.reduce((count,f)=>count+f.store.db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='model.reservation'").get().n,0),0)
  console.log('PASS native sharing: B→QQ same native sender/zero-model carrier; no QQ addresses in parent; manual vs main-turn recommendation; all-channel/day quotas and silence; both/partial/cross-day/unknown no replay; actual mark_started SQL quota rollback and flush guard; channel permissions; native AI-comment sample/assessment TTL; fake sockets only, no secrets/network/model/live data')
}finally{for(const f of fixtures){await f.qq?.stop();f.store.close()}globalThis.fetch=beforeFetch;fs.rmSync(root,{recursive:true,force:true})}
