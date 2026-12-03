import {accountSourceUid} from './source-context.mjs'
import {isPlainObject} from './contracts.mjs'

const documentId='tieba-public-events'
const relatedWindow=14*86400000
const normalize=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const numeric=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value)

export const TIEBA_EVENT_CONTEXT_GUIDE='shared_events 是与本次话题匹配的跨帖事件。按每条的时间、所在吧、账号、对象和来源回答。participant_statement 只表示当事人这么说过。发稿、账号操作记录和你实际执行过的动作分别核对。旧回复与事件记录冲突时，明确纠正旧话。公开说明可沿用 public_statement；withhold_operator 表示具体操作者不对外说明，也不要猜测、引用旧说法或声称是自己执行的。'
export const TIEBA_FORUM_ROLE_GUIDE='本吧身份只看 forum_role 或本轮的贴吧身份核对。bar_owner 是吧主，assistant_moderator 是小吧，ordinary_user 是普通吧友，moderator_title_unverified 表示有吧务标记但具体头衔未核实，unknown 表示当前无法核实。只适用于所列吧和这个账号，头衔也不等同于已执行任何版务。'
export const TIEBA_PRIVATE_OPERATOR_ERROR='这起版务的具体操作者不对外说明。改用已公开的账号记录，或略过操作者。'
const identifiesOperator=/(?:主人|饲主|号主|号的主人|养我的人|养我的那位|我的操作者|\bowner\b)/iu
const moderationAction=/(?:封禁|封号|封吧主|封(?:了|的|一天|过吧主)|禁了?吧主|点击.{0,6}(?:封|禁))/u
const operating=/(?:点的|点了|按的|动手|手动|亲(?:手|自)|操作|干的|做的|代点|代按)/u

export function tiebaPublicEventAccount(store){
  const id=store.getDocument('settings')?.value.platform_document_ids?.tieba??'tieba'
  return accountSourceUid(store,'tieba',store.getDocument(id)?.value.account_entity_id)
}

export function tiebaPublicEventDocument(store){
  return store.getDocument(documentId)??{id:documentId,type:'tieba_public_events',revision:0,value:{events:[]}}
}

function eventsWithPrivateOperator(store){
  const account=tiebaPublicEventAccount(store)
  return account?tiebaPublicEventDocument(store).value.events.filter(event=>event.account_uid===account&&event.facts.some(fact=>fact.withhold_operator===true)):[]
}

export function tiebaPrivateOperatorGuide(store){
  return eventsWithPrivateOperator(store).length?'遇到有保密标记的贴吧版务，只谈公开可核实的账号记录。别人追问谁操作、把猜测说成事实或引用旧话时，可以略过该问题。':''
}

export function tiebaPrivateOperatorDisclosure(store,{text,thread_id}={}){
  const value=String(text??'').normalize('NFKC').replace(/[\p{Cf}\s]/gu,'')
  if(!identifiesOperator.test(value))return false
  const actionMention=moderationAction.test(value)
  const manualAttribution=operating.test(value)
  if(!actionMention&&!manualAttribution)return false
  return eventsWithPrivateOperator(store).some(event=>{
    const related=event.thread_ids.includes(thread_id)||event.facts.some(fact=>fact.withhold_operator===true&&
      normalize(fact.target).length>=3&&normalize(value).includes(normalize(fact.target)))
    return actionMention&&(manualAttribution||related||/(?:主人|号主|饲主).{0,12}封(?:禁|号|了|的|吧主)|封(?:禁|号|的).{0,12}(?:主人|号主|饲主)/u.test(value))||related&&manualAttribution
  })
}

export function saveTiebaPublicEvent(store,input){
  if(!isPlainObject(input)||Object.keys(input).some(key=>!['event','expected_revision'].includes(key)))throw new Error('贴吧事件参数不完整')
  const {event,expected_revision}=input
  if(!isPlainObject(event)||event.account_uid!==tiebaPublicEventAccount(store)||!numeric(event.account_uid)||
    !Array.isArray(event.thread_ids)||!event.thread_ids.length||!event.thread_ids.every(numeric)||
    new Set(event.thread_ids).size!==event.thread_ids.length||!Array.isArray(event.facts)||!event.facts.length||
    !Array.isArray(event.cue_groups)||event.cue_groups.length===1)throw new Error('贴吧事件需要绑定的当前账号、真实原帖和事实条目，跨帖线索至少需要两组')
  const cues=new Set()
  for(const group of event.cue_groups){
    if(!Array.isArray(group)||!group.length)throw new Error('每组跨帖线索至少需要一项')
    for(const cue of group){
      const key=normalize(cue)
      if(key.length<3||cues.has(key))throw new Error('跨帖线索需要不同的具体措辞')
      cues.add(key)
    }
  }
  for(const fact of event.facts){
    if(!isPlainObject(fact)||fact.public_statement&&!/[。！？]$/u.test(fact.public_statement))throw new Error('可公开复述的事实必须是一句完整的陈述')
    if(fact.withhold_operator===true&&(!fact.public_statement||identifiesOperator.test(fact.public_statement)))throw new Error('保密版务需要不包含具体操作者的公开表述')
    if(fact.operator_privacy_expiry&&(fact.withhold_operator!==true||identifiesOperator.test(fact.actor)||identifiesOperator.test(fact.result??'')))throw new Error('定时清理的公开记录须先移除操作者身份')
    if(fact.source_thread_id&&!numeric(fact.source_thread_id)||fact.source_post_id&&(!fact.source_thread_id||!numeric(fact.source_post_id)))throw new Error('贴吧事件来源帖号或回复编号无效')
    if(fact.source==='participant_statement'&&fact.public_statement)throw new Error('当事人口述只记录归属，无法作为已核实的公开表述')
    if(fact.source!=='owner_confirmed'&&!fact.source_thread_id)throw new Error('公开记录或当事人陈述需要标明来源帖子')
  }
  return store.transaction(()=>{
    const doc=tiebaPublicEventDocument(store)
    if(!Number.isSafeInteger(expected_revision)||doc.revision!==expected_revision)throw new Error('贴吧事件版本已变化，请先读取当前记录')
    const events=doc.value.events.filter(row=>!(row.id===event.id&&row.account_uid===event.account_uid))
    events.unshift(event)
    return store.putDocument({id:doc.id,type:doc.type,expected_revision,value:{events}})
  })
}

export async function clearDueTiebaOperatorPrivacy(store,schedule,now=store.now()){
  if(store.readOnly||typeof schedule?.catalog!=='function')return 0
  const snapshot=tiebaPublicEventDocument(store)
  const due=fact=>fact.withhold_operator===true&&fact.operator_privacy_expiry?.at<=now
  if(!snapshot.value.events.some(event=>event.facts.some(due)))return 0
  const byId=new Map((await schedule.catalog()).map(row=>[row.id,row]))
  const matches=({schedule_id,at})=>{
    const row=byId.get(schedule_id)
    if(!row||Date.parse(row.scheduledAt)!==at||
      !(row.kind==='at'||row.kind==='rrule'&&/(?:^|;)COUNT=1(?:;|\s*$)/u.test(row.rrule??'')))return false
    if(row.status==='active')return true
    const delivered=Date.parse(row.lastDelivery?.deliveredAt)
    return row.status==='ended'&&Date.parse(row.lastDelivery?.scheduledAt)===at&&delivered>=at&&delivered<=now
  }
  return store.transaction(()=>{
    const current=tiebaPublicEventDocument(store)
    if(current.revision!==snapshot.revision)return 0
    let cleared=0
    const events=current.value.events.map(event=>({...event,facts:event.facts.map(fact=>{
      if(!due(fact)||!matches(fact.operator_privacy_expiry)||identifiesOperator.test(fact.actor)||identifiesOperator.test(fact.result??''))return fact
      const {withhold_operator,operator_privacy_expiry,...publicRecord}=fact
      cleared++
      return publicRecord
    })}))
    if(cleared)store.putDocument({id:current.id,type:current.type,expected_revision:current.revision,value:{events}})
    return cleared
  })
}

export function readTiebaPublicEvents(store,{account_uid,thread_id,text='',title='',at=store.now()}={}){
  if(!numeric(account_uid)||!numeric(thread_id))return []
  const raw=(String(title)+'\n'+String(text)).slice(0,6400),lookup=normalize(raw)
  const links=new Set([...raw.matchAll(/https:\/\/tieba\.baidu\.com\/p\/([1-9]\d*)(?![\d\w])/gu)].map(match=>match[1]))
  const matches=[]
  for(const event of tiebaPublicEventDocument(store).value.events){
    if(event.account_uid!==account_uid)continue
    const facts=event.facts.filter(fact=>fact.at<=at)
    if(!facts.length)continue
    const known=event.thread_ids.includes(thread_id),linked=event.thread_ids.some(id=>links.has(id))
    if(!known&&!linked&&!(Math.max(...facts.map(fact=>fact.at))>=at-relatedWindow&&event.cue_groups.length>=2&&
      event.cue_groups.every(group=>group.some(cue=>lookup.includes(normalize(cue))))))continue
    const publicFacts=facts.map(fact=>{
      const {operator_privacy_expiry,...publicRecord}=fact
      if(publicRecord.withhold_operator!==true)return publicRecord
      const {actor,result,...publicFact}=publicRecord
      return publicFact
    })
    matches.push({id:event.id,title:event.title,thread_ids:event.thread_ids,relation:known?'same_event_thread':'related_cross_thread',facts:publicFacts})
  }
  return matches.sort((a,b)=>Number(b.relation==='same_event_thread')-Number(a.relation==='same_event_thread')).slice(0,2)
}

export function tiebaEventsForIncoming(store,target,text,context,at){
  const source=context?.source_context
  if(target?.channel!=='comment'||source?.platform!=='tieba'||source.visibility!=='public'||source.account_self_uid!==tiebaPublicEventAccount(store))return []
  const title=context.thread_context?.title_source==='server_read'?context.thread_context.title:''
  return readTiebaPublicEvents(store,{account_uid:source.account_self_uid,thread_id:target.thread_id,text,title,at})
}
