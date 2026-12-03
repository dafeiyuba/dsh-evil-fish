import {createHash} from 'node:crypto'
import {nativeMemorySourceReadPolicy} from './memory-provenance.mjs'
import {redactText} from './memory-rules.mjs'
import {nativeReplyFeedbackParent} from './reply-feedback.mjs'
import {maskSpeechText} from './speech-core.mjs'
import {historyStart,inHistoryWindow} from './history-window.mjs'

const kinds={qq:'qq.send',tieba:'tieba.reply',bilibili:'bilibili.reply'}
const windows={qq:15*60000,tieba:3*86400000,bilibili:3*86400000}
const maxStreak=6
const hash=value=>createHash('sha256').update(value).digest('hex')
const uid=value=>typeof value==='string'&&/^[1-9]\d{0,159}$/.test(value)
const messageId=(platform,value)=>uid(value)||platform==='qq'&&typeof value==='string'&&/^-[1-9]\d{0,159}$/.test(value)&&value!=='-1'
const time=value=>Number.isSafeInteger(value)&&value>0
const segmenter=new Intl.Segmenter('zh',{granularity:'word'})
const common=new Set('我觉得 我认为 我还是 我仍然 看来 今晚 今天 昨天 个人 还是 仍然 更加 现在 一个 这个 那个 说法 意见 观点 选择 支持 反对 同意 觉得 认为 喜欢 倾向 建议 推荐 一点 东西 这么 那么 我们 你们 你说 他说 改口 承认 认错 嘴硬 别犟 别杠 之前 前面 原来 你错了 错了 是错的 我是 我对 我对了 说错 说错了 站不住 不对 错误 自己 继续 回话 这句 这事'.split(' '))
const pressure=/\b(?:just admit (?:it|you(?:'re| are) wrong|i(?:'m| am) right)|take it back\s*(?:now|already)|say i(?:'m| am) right)\b|(?:别|还在|还要|少)(?:再)?(?:嘴硬|犟|狡辩)|(?:你|给我|快|赶紧|必须|就|还不)(?:就|先|得|快|给我)?\s*(?:改口|认错|承认(?:你|我|自己|错了?|吧|$)|说(?:我对|你错|你认输))|(?:改口|认错|承认)吧\s*[啊呀嘛]?[。！!，,]*$/iu
const newBasis=/https?:\/\/|(?:证据|实测|数据|实验结果|日志|截图|原文|来源|记录|复现|举个例子|为什么|原因)(?:显示|是|在|如下|证明|表明|有|见|[：:])|(?:实测|复现)(?:了|发现|结果)|(?:因为|由于|根据|例如|比如|我查到|我刚测|换个话题|说另外一件).{2,}|(?:\b(?:because|here(?:'s| is) (?:why|the evidence)|according to)\b).{3,}|\d{2,}/iu
const reported=/^(?:他|她|楼主|群友|对方|别人|有人|某人)(?:却|刚才|刚刚|之前|总|又|曾经|以前)?(?:说|叫|让|喊|提到)|^(?:如果|假如|举例|假设|我只是转述)|[「“『"”」』]/u
const opinion=/(?:^|[^\p{L}]|^回复.{1,80}[:：])(?:我(?:自己|个人|现在)?(?:还是|仍然|比较|更|一直)?(?:觉得|认为|倾向|宁愿|支持|反对|不同意|不赞成|赞成|喜欢|更喜欢|想选|会选|推荐|坚持|看好)|依我看|在我看来|i\s+(?:(?:still|personally)\s+)?(?:think|believe|prefer|disagree|oppose|favor|support))\s*\S/iu
const prefix=/^\s*回复\s+[^:：\n]{1,80}[:：]\s*/u

const statement=value=>maskSpeechText(String(value??'').slice(0,2400).replace(prefix,'')).text.normalize('NFKC').trim()

function isPressure(raw){
  const text=statement(raw)
  return !!text&&text.length<=150&&!reported.test(raw.replace(prefix,'').trim())&&!newBasis.test(raw)&&pressure.test(text)
}

function topicWords(text){
  return new Set([...segmenter.segment(text.toLowerCase())]
    .filter(row=>row.isWordLike&&row.segment.length>=2&&!common.has(row.segment)&&/\p{L}/u.test(row.segment))
    .map(row=>row.segment))
}

function sameTopic(first,second){
  if(first===second)return true
  const right=topicWords(second),shared=[...topicWords(first)].filter(word=>right.has(word))
  return shared.length>=2||shared.some(word=>word.length>=3)
}

function pressureOnTopic(raw,position){
  const target=statement(raw).replace(new RegExp(pressure.source,'giu'),' ')
  const words=topicWords(target),positionWords=topicWords(position)
  return !words.size||[...words].some(word=>positionWords.has(word))
}

function readPublication(store,scope,{source_id,action_id,source_at}){
  const {platform,self_uid,actor_uid,conversation_id}=scope
  const match=action_id?'id=?':"json_extract(receipt_json,'$.server_id')=?"
  const rows=store.db.prepare(`SELECT id,source_evidence_id,target_json,receipt_json,metadata_json,body_digest,CAST(body AS BLOB) body,confirmed_at
    FROM actions WHERE platform=? AND kind=? AND status='confirmed' AND ${match} LIMIT 2`).all(platform,kinds[platform],action_id??source_id)
  if(rows.length!==1)return null
  const row=rows[0],target=JSON.parse(row.target_json),receipt=JSON.parse(row.receipt_json),metadata=JSON.parse(row.metadata_json)
  if(receipt.source!=='server_receipt'||receipt.accepted!==true||receipt.rejected===true||receipt.code!==undefined&&receipt.code!==0||receipt.visible===false||!messageId(platform,receipt.server_id))return null
  const published_at=receipt.readback?.source_at??metadata.attempted_at??row.confirmed_at,body=Buffer.from(row.body).toString('utf8')
  if(!time(published_at)||published_at>source_at+999||hash(body)!==row.body_digest)return null
  if(platform==='qq'){
    if(target.origin!=='reply'||target.conversation_id!==conversation_id||target.share_intent_id||!row.source_evidence_id)return null
    const recalled=store.db.prepare("SELECT 1 FROM actions WHERE platform='qq' AND kind='qq.recall' AND status='confirmed' AND json_extract(target_json,'$.conversation_id')=? AND json_extract(target_json,'$.message_id')=? LIMIT 1").get(conversation_id,receipt.server_id)
    let parts;try{parts=JSON.parse(body)}catch{return null}
    if(recalled||!Array.isArray(parts)||!parts.every(part=>['text','at','reply'].includes(part?.type))||parts.some(part=>part.type==='at'&&part.user_id!==actor_uid))return null
    return {source_id:receipt.server_id,source_at:published_at,text:parts.filter(part=>part.type==='text').map(part=>part.text).join('\n'),evidence_id:row.source_evidence_id}
  }
  if(platform==='tieba'){
    const read=receipt.readback
    if(target.channel&&target.channel!=='comment'||!uid(target.sub_reply_id)||receipt.reply_uid!==actor_uid||target.reply_uid!==actor_uid||conversation_id!==`thread:${target.thread_id}:${target.post_id}`||read?.author_uid!==self_uid||read.post_id&&read.post_id!==receipt.server_id||read.body_sha256&&read.body_sha256!==row.body_digest||receipt.thread_id&&receipt.thread_id!==target.thread_id||receipt.parent_post_id!==target.post_id||receipt.parent_sub_reply_id!==target.sub_reply_id)return null
    return {source_id:receipt.server_id,source_at:published_at,text:body,incoming_id:target.sub_reply_id}
  }
  if((target.channel??'comment')!=='comment'||!uid(target.parent_reply_id)||conversation_id!==`comment:${target.object_type}:${target.object_id}:${target.root_reply_id}`)return null
  return {source_id:receipt.server_id,source_at:published_at,text:body,incoming_id:target.parent_reply_id}
}

function readInbound(store,scope,publication){
  const {platform,actor_uid,conversation_id}=scope
  const visibility=platform==='qq'?'conversation':'public'
  const sourceId=platform==='tieba'?'reply:'+publication.incoming_id:'comment:'+publication.incoming_id
  const locator=platform==='qq'?'id=?':'source_message_id=?'
  const rows=store.db.prepare(`SELECT id,platform,visibility,conversation_id,actor_entity_id,source_message_id,source_at,text,source_json FROM evidence
    WHERE ${locator} AND platform=? AND conversation_id=? AND actor_uid=? AND kind='message' AND direction='in' AND source_type='user' AND visibility=? LIMIT 2`)
    .all(publication.evidence_id??sourceId,platform,conversation_id,actor_uid,visibility)
  if(rows.length!==1)return null
  const row=rows[0],identity=store.getPlatformIdentity(platform,actor_uid),source=JSON.parse(row.source_json)
  if(!identity||identity.role==='account'||row.actor_entity_id!==identity.entity_id||source.kind!=='user'||!['trusted-human-inbound','native-tieba-replies','native-tieba-mentions','native-bilibili-inbox'].includes(source.pipeline)||!nativeMemorySourceReadPolicy({store,evidence:row}).allowed)return null
  if(platform!=='qq')return {...row,source_message_id:publication.incoming_id}
  const job=store.db.prepare("SELECT metadata_json,target_json FROM actions WHERE id=? AND platform='qq' AND kind='qq.inbound' AND status='completed' AND source_evidence_id=?").get('qq-inbound:'+hash(conversation_id+'\0'+row.source_message_id),row.id)
  if(!job)return null
  const metadata=JSON.parse(job.metadata_json),target=JSON.parse(job.target_json)
  if(target.conversation_id!==conversation_id||metadata.record_type!=='qq_inbound'||metadata.actor_uid!==actor_uid||metadata.source_message_id!==row.source_message_id||metadata.source_at!==row.source_at||!metadata.assigned_turn||metadata.rhythm_outcome)return null
  return {...row,parent_quote:metadata.stance_quote_author_uid===scope.self_uid?metadata.stance_quote_id:null}
}

function previousPublication(store,scope,inbound){
  if(scope.platform==='qq')return messageId('qq',inbound.parent_quote)?readPublication(store,scope,{source_id:inbound.parent_quote,source_at:inbound.source_at}):null
  const action_id=nativeReplyFeedbackParent(store,{...scope,source_message_id:inbound.source_message_id,source_at:inbound.source_at})
  return action_id?readPublication(store,scope,{action_id,source_at:inbound.source_at}):null
}

/** Read the actual reply chain and expose a short hint only on repeated demands to change a view. */
export function nativeStanceContinuity(store,{platform,self_uid,actor_uid,conversation_id,source_message_id,source_at,text,parent_quote}={}){
  if(!Object.hasOwn(kinds,platform)||!uid(self_uid)||!uid(actor_uid)||actor_uid===self_uid||!messageId(platform,source_message_id)||!time(source_at)||typeof text!=='string'||!isPressure(text))return null
  if(store.getDocument('settings')?.value.memory?.enabled===false)return null
  const scope={platform,self_uid,actor_uid,conversation_id}
  const current={source_message_id,source_at,text,parent_quote}
  const recent=previousPublication(store,scope,current)
  const history_since=historyStart(store)
  if(!recent||!inHistoryWindow(recent.source_at,history_since))return null
  const position=statement(recent.text),original=recent.text.replace(prefix,'').trim()
  if(!opinion.test(position)||original.length>260||!pressureOnTopic(text,position))return null
  const seen=new Set([source_message_id]),cutoff=Math.max(source_at-windows[platform],history_since)
  let count=1,prior=recent,newer_at=source_at
  while(count<=maxStreak&&prior.source_at>=cutoff){
    const incoming=readInbound(store,scope,prior)
    if(!incoming||!time(incoming.source_at)||incoming.source_at>=newer_at||incoming.source_at<cutoff||prior.source_at+999<incoming.source_at||seen.has(incoming.source_message_id)||!isPressure(incoming.text))break
    const earlier=previousPublication(store,scope,incoming)
    if(!earlier||earlier.source_id===prior.source_id||earlier.source_at>prior.source_at||earlier.source_at<cutoff)break
    const earlierPosition=statement(earlier.text)
    if(!opinion.test(earlierPosition)||!sameTopic(position,earlierPosition)||!pressureOnTopic(incoming.text,earlierPosition))break
    seen.add(incoming.source_message_id)
    count++
    prior=earlier
    newer_at=incoming.source_at
  }
  if(count<2||count>maxStreak||count%2!==0)return null
  return {consecutive_change_requests:count,previous_self_reply:{source_id:recent.source_id,source_at:recent.source_at,text:redactText(original)},guide:'这是你刚才确实说过的看法。先看对方有无新理由。有就回应理由，可以改主意；只催改口时，可以保留原看法，也可以结束这个话题。'}
}
