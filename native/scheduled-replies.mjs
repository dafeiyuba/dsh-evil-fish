import {createHash,randomUUID} from 'node:crypto'
import {assertTiebaPublishableBody} from './tieba-media.mjs'
import {canonicalBar} from './tieba-atmosphere.mjs'
import {nativeModuleEnabled,nativePlatformDocument} from './channel-modules.mjs'

const SOURCE='native_scheduled_tieba_replies'
const RECEIPT_FRESH_MS=60000
const SEND_WINDOW_MS=120000
const MIN_REPLY_GAP_MS=300000
const hash=value=>createHash('sha256').update(value).digest('hex')
const validId=value=>typeof value==='string'&&value.length>0&&value.length<=240&&!/[\0\r\n]/.test(value)
const same=(a,b)=>a.thread_id===b.thread_id&&a.body===b.body&&a.interval_seconds===b.interval_seconds&&a.ends_at===b.ends_at
const authorityFor=plan=>({owner_authorized:true,platform:'harness',task_id:plan.id,source_scope:'scheduled-tieba:'+plan.id})
const ruleDate=milliseconds=>new Date(milliseconds).toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z')

export class NativeScheduledReplies{
  constructor({store,tieba,social,activity,schedule,current_agent,owner_entity_id,now=Date.now}){
    Object.assign(this,{store,tieba,social,activity,schedule,current_agent,owner_entity_id,now})
    this.creating=new Set()
  }
  _event(key,metadata){
    return this.store.appendJournalEvent({event_key:key,event_type:'log',platform:'tieba',direction:'internal',status:'recorded',visibility:'owner',text:'',source_at:this.now(),source_type:SOURCE,metadata})
  }
  _lookup(key){
    const row=this.store.db.prepare('SELECT metadata_json FROM journal_events WHERE source_type=? AND event_key=?').get(SOURCE,key)
    return row?JSON.parse(row.metadata_json):null
  }
  _plans(){
    return this.store.db.prepare("SELECT e.metadata_json FROM journal_events e WHERE e.source_type=? AND json_extract(e.metadata_json,'$.type')='plan' AND NOT EXISTS(SELECT 1 FROM journal_events stopped WHERE stopped.event_key=e.event_key||':stopped')").all(SOURCE).map(row=>JSON.parse(row.metadata_json))
  }
  _ownerConsent(input,exec,authority){
    const owner=this.owner_entity_id(),session=exec?.agent?.session,session_id=session?.header?.id??session?.id
    const scope=typeof authority?.source_scope==='string'?authority.source_scope:''
    if(!validId(owner)||!validId(session_id)||this.current_agent(session_id)!==exec.agent||authority.owner_authorized!==true||authority.platform!=='harness'||authority.actor_entity_id!==owner||!scope.startsWith('user:'))throw Error('定时回帖需要主人在当前会话明确授权')
    const events=session.snapshotEvents?.(session.inheritedEventCount??0)
    const message=events?.filter(event=>event.type==='user/message').map(event=>event.data?.message??event.data)
      .find(row=>row?.id===scope.slice(5)&&row.role==='user'&&row.source?.kind==='user')
    const lines=(message?.content??[]).filter(block=>block.type==='text').flatMap(block=>block.text.split(/\r?\n/))
    const consent=lines.filter(line=>line.startsWith('授权贴吧定时回帖：'))
    let approved
    try{approved=consent.length===1?JSON.parse(consent[0].slice('授权贴吧定时回帖：'.length)):null}catch{}
    if(!approved||Object.keys(approved).length!==4||!same(input,approved))throw Error('当前主人输入必须包含与工具参数一致的定时回帖授权行')
    return {owner,session_id}
  }
  async create(input,exec,authority){
    const {thread_id,body,interval_seconds,ends_at}=input,{owner,session_id}=this._ownerConsent(input,exec,authority)
    if(typeof thread_id!=='string'||!/^[1-9]\d{0,29}$/.test(thread_id)||typeof body!=='string'||!body.trim()||body.length>400||!body.isWellFormed()||![300,360,420].includes(interval_seconds)||typeof ends_at!=='string'||!/(?:Z|[+-]\d\d:\d\d)$/.test(ends_at))throw Error('需要真实帖子 ID、回复正文、5 至 7 整分钟间隔及带时区的截止时间')
    const expires_at=Date.parse(ends_at),created_at=this.now(),first_at=created_at+interval_seconds*1000
    if(!Number.isSafeInteger(expires_at)||expires_at<=first_at||expires_at>created_at+86400000)throw Error('截止时间须在首轮触发之后且不超过未来 24 小时')
    assertTiebaPublishableBody(body,[],{reply:true})
    const existing=this._plans().find(plan=>plan.thread_id===thread_id&&plan.owner===owner&&plan.expires_at>created_at)
    if(existing){
      if(!same(existing,input))throw Error('此帖已有正在运行的定时回帖任务')
      return this._view(existing,'already_scheduled')
    }
    if(this.creating.has(thread_id))throw Error('此帖的定时任务正在创建')
    this.creating.add(thread_id)
    try{
      if(this._gate()!=='ready')throw Error('贴吧或主动活动当前未就绪，无法创建定时回帖')
      const thread=await this.tieba.thread({thread_id,limit:1,max_chars:160,session_id})
      if(thread?.thread_id!==thread_id||thread.forum_identity_conflict||!thread.bar)throw Error('未核对到该帖所在的贴吧')
      const bar=canonicalBar(thread.bar),host=this.schedule()
      if(!host?.create||!host?.edit||!host?.catalog||!host?.history)throw Error('DSH 原生日程尚未就绪')
      const created_at=this.now(),interval=interval_seconds*1000,first_at=Math.ceil(created_at/1000)*1000+interval
      if(first_at>=expires_at)throw Error('距截止时间不足一轮，未创建')
      const count=Math.floor((expires_at-1-first_at)/interval)+1,last_at=first_at+(count-1)*interval
      const rule='DTSTART:'+ruleDate(first_at)+'\nRRULE:FREQ=MINUTELY;INTERVAL='+interval_seconds/60+';COUNT='+count
      const plan={...input,id:'scheduled-tieba:'+randomUUID(),type:'plan',owner,session_id,expires_at,bar,created_at,first_at,last_at,rule}
      const schedule=await host.create({title:'贴吧定时回帖 · '+thread_id,timing:{kind:'rrule',rrule:rule},target:{kind:'session',sessionId:session_id},prompt:'原生贴吧定时回帖触发。插件凭实际日程回执按已保存的主人授权处理。请直接结束本轮，无需调用工具。'},session_id)
      try{
        plan.schedule_id=schedule?.id
        if(!validId(plan.schedule_id)||!this._sameSchedule(plan,schedule)||Date.parse(schedule.scheduledAt)!==first_at)throw Error('DSH 未返回匹配间隔和截止时间的原生日程')
        this._event(plan.id,plan)
        return this._view(plan,'scheduled')
      }catch(error){if(validId(schedule?.id))await host.edit({id:schedule.id,action:'update',patch:{active:false}},session_id);throw error}
    }finally{this.creating.delete(thread_id)}
  }
  _view(plan,status){return {status,schedule_id:plan.schedule_id,thread_id:plan.thread_id,bar:plan.bar,interval_seconds:plan.interval_seconds,first_at:new Date(plan.first_at).toISOString(),ends_at:new Date(plan.expires_at).toISOString()}}
  _gate(){
    const state=this.store.getDocument('platform-state-tieba')?.value??{},activity=this.store.getDocument('activity')?.value,cfg=nativePlatformDocument(this.store,'tieba')?.value
    const blocked=this.store.getDocument('activity:state')?.value.blocks?.some(row=>row.platform==='tieba'&&(row.until==null||row.until>this.now()))
    return nativeModuleEnabled(this.store,'tieba')&&activity?.enabled===true&&cfg?.tieba?.permissions?.reply===true&&!state.verification_required&&!(state.paused_until>this.now())&&!blocked?'ready':'paused'
  }
  async _stop(plan,reason){
    const key=plan.id+':stopped'
    // Close publication permission before asking the scheduler to remove the
    // trigger. Even a failed removal cannot start another platform write.
    if(!this._lookup(key))this._event(key,{type:'stopped',plan_id:plan.id,reason,schedule_id:plan.schedule_id,session_id:plan.session_id})
    return this._stopTrigger({plan_id:plan.id,schedule_id:plan.schedule_id,session_id:plan.session_id})
  }
  async _stopTrigger(stop){
    const key=stop.plan_id+':inactive'
    if(this._lookup(key))return
    const host=this.schedule()
    if(!host?.catalog||!host?.edit)return
    const existing=(await host.catalog()).find(row=>row.id===stop.schedule_id)
    const result=existing?.status==='active'?await host.edit({id:stop.schedule_id,action:'update',patch:{active:false}},stop.session_id):existing
    if(!existing||result?.status==='paused'||result?.status==='ended'||result?.code==='schedule_not_found')this._event(key,{type:'inactive',plan_id:stop.plan_id})
  }
  _latestAction(plan){
    return this.store.db.prepare("SELECT status FROM actions WHERE platform='tieba' AND kind='tieba.reply' AND json_extract(metadata_json,'$.scheduled_reply.plan_id')=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(plan.id)
  }
  async pulse(){
    const plans=this._plans()
    const removals=this.store.db.prepare("SELECT e.metadata_json FROM journal_events e WHERE e.source_type=? AND json_extract(e.metadata_json,'$.type')='stopped' AND NOT EXISTS(SELECT 1 FROM journal_events r WHERE r.event_key=json_extract(e.metadata_json,'$.plan_id')||':inactive')").all(SOURCE)
    for(const row of removals)await this._stopTrigger(JSON.parse(row.metadata_json))
    for(const plan of plans){
      if(this.now()>=plan.expires_at||this.owner_entity_id()!==plan.owner){await this._stop(plan,'expired_or_owner_changed');continue}
      const latest=this._latestAction(plan)
      if(['unknown','blocked'].includes(latest?.status)){await this._stop(plan,latest.status);continue}
      if(['draft','queued','leased','submitting'].includes(latest?.status)||this._gate()!=='ready')continue
      const host=this.schedule(),record=(await host.catalog()).find(row=>row.id===plan.schedule_id)
      if(!record){await this._stop(plan,'missing');continue}
      if(!this._sameSchedule(plan,record))continue
      const page=await host.history({id:plan.schedule_id,limit:3})
      if(page.id!==plan.schedule_id||!Array.isArray(page.records))continue
      const now=this.now(),delivery=page.records.filter(row=>row.targetSessionId===plan.session_id).map(row=>({messageId:row.messageId,at:Date.parse(row.scheduledAt),delivered:Date.parse(row.deliveredAt)}))
        .filter(row=>validId(row.messageId)&&row.at>=plan.first_at&&row.at<=plan.last_at&&(row.at-plan.first_at)%(plan.interval_seconds*1000)===0&&row.at<=row.delivered&&row.delivered<=now&&now-row.at<RECEIPT_FRESH_MS&&now<plan.expires_at)
        .sort((a,b)=>b.at-a.at)[0]
      if(delivery)await this._enqueue(plan,delivery)
    }
  }
  async _enqueue(plan,delivery){
    const key=plan.id+':run:'+hash(String(delivery.at)),expires_at=Math.min(plan.expires_at,delivery.at+SEND_WINDOW_MS)
    const previous=this.store.db.prepare("SELECT max(json_extract(metadata_json,'$.attempted_at')) AS at FROM actions WHERE platform='tieba' AND kind='tieba.reply' AND json_extract(metadata_json,'$.scheduled_reply.plan_id')=?").get(plan.id)?.at
    const not_before=Number.isSafeInteger(previous)?Math.max(this.now(),previous+MIN_REPLY_GAP_MS):this.now()
    if(this._lookup(key)||not_before>=expires_at)return
    this._event(key,{type:'dispatch',plan_id:plan.id,scheduled_at:delivery.at,source_message_id:delivery.messageId})
    const input={kind:'tieba.reply',target:{bar:plan.bar,thread_id:plan.thread_id},body:plan.body,idempotency_key:key,not_before}
    const authority=authorityFor(plan),prepared=await this.social.prepare(input,authority),action=prepared.action
    this.store.transaction(()=>{
      if(prepared.duplicate||action.status!=='draft')return
      if(this.now()>=expires_at||this._lookup(plan.id+':stopped')){
        this.social.outbox.cancel(action.id,{expected_digest:action.request_digest,reason:'定时回帖的本轮发送时间已过'})
        return
      }
      // Only this native handler may attach scheduled publication provenance.
      this.store.db.prepare("UPDATE actions SET metadata_json=json_set(metadata_json,'$.scheduled_reply',json(?)) WHERE id=? AND status='draft'").run(JSON.stringify({plan_id:plan.id,scheduled_at:delivery.at,expires_at}),action.id)
      this.social.approve(action.id,{expected_digest:action.request_digest},authority)
      const {task}=this.activity.enqueuePublication({platform:'tieba',action_id:action.id})
      if(task.status==='draft')this.activity.activatePublication(task.id,{expected_digest:task.request_digest})
    })
  }
  _sameSchedule(plan,record){
    return record?.id===plan.schedule_id&&record.target?.kind==='session'&&record.target.sessionId===plan.session_id&&(record.status==='active'||record.status==='ended'&&this.now()>=plan.last_at)&&record.kind==='rrule'&&record.rrule?.trim()===plan.rule
  }
  async verifyQueuedPublication(action){
    this.assertPublication(action)
    const plan=this._lookup(action.metadata.scheduled_reply.plan_id),record=(await this.schedule().catalog()).find(row=>row.id===plan.schedule_id)
    if(!this._sameSchedule(plan,record))throw Error('DSH 定时回帖任务已暂停、结束或变更')
  }
  assertPublication(action){
    const marker=action.metadata?.scheduled_reply
    if(!marker)return
    const plan=this._lookup(marker.plan_id),claim=plan&&this._lookup(plan.id+':run:'+hash(String(marker.scheduled_at)))
    if(!plan||!claim||claim.type!=='dispatch'||claim.scheduled_at!==marker.scheduled_at||plan.owner!==this.owner_entity_id()||
       ![SEND_WINDOW_MS,RECEIPT_FRESH_MS].some(window=>marker.expires_at===Math.min(plan.expires_at,marker.scheduled_at+window))||this.now()>=marker.expires_at||
       this._lookup(plan.id+':stopped')||this._gate()!=='ready'||action.platform!=='tieba'||action.kind!=='tieba.reply'||
       !action.target||Object.keys(action.target).length!==2||action.target.bar!==plan.bar||action.target.thread_id!==plan.thread_id||action.body!==plan.body){
      throw Object.assign(Error('定时回帖时段、目标或主人授权已失效'),{native_action_outcome:'blocked'})
    }
  }
}
