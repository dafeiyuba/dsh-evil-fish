/** Publication provenance comes from persisted task and receipt links. */
import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {NativeOutbox} from './outbox.mjs'

const hash=value=>createHash('sha256').update(value).digest('hex')

export function qqReplyTurn(store,action_id){
  return store.db.prepare("SELECT id,platform,kind,status,target_json,metadata_json,body_digest,CAST(body AS BLOB) AS body_bytes FROM actions WHERE platform='qq' AND kind='qq.turn' AND EXISTS(SELECT 1 FROM json_each(actions.metadata_json,'$.delivery_action_ids') WHERE value=?) ORDER BY created_at DESC LIMIT 1").get(action_id)
}

/** The final turn and every numbered bubble must agree before the sender's
 * original text can be used as a single learning source. */
export function qqShortReplyPublication(store,turn){
  if(turn?.platform!=='qq'||turn.kind!=='qq.turn'||turn.status!=='completed')return null
  const metadata=JSON.parse(turn.metadata_json),ids=metadata.delivery_action_ids
  if(metadata.short_reply_split!==true||metadata.source_consumed!==true||metadata.model_outcome!=='completed'||metadata.response_kind!=='answer'||metadata.delivery_status!=='delivered'||!Array.isArray(ids)||ids.length<2||ids.length>3)return null
  const {session_id,conversation_id,turn_id}=JSON.parse(turn.target_json)
  if(typeof session_id!=='string'||!session_id||typeof turn_id!=='string'||!turn_id||turn.id!=='qq-turn:'+hash(session_id+'\0'+turn_id)||typeof conversation_id!=='string'||!/^(?:private|group):[1-9]\d*$/.test(conversation_id))return null
  const candidate=metadata.final_candidate,body=Buffer.from(turn.body_bytes)
  if(typeof candidate!=='string'||!candidate.trim()||!body.equals(Buffer.from(candidate))||hash(body)!==turn.body_digest)return null
  const outbox=new NativeOutbox({store}),operation=conversation_id.startsWith('private:')?'send_private_msg':'send_group_msg'
  const messages=[],serverIds=new Set()
  let confirmed_at=0
  for(const [index,id]of ids.entries()){
    const action=outbox.getByIdempotencyKey('qq',session_id+':'+turn_id+':final:'+index)
    if(!action||action.id!==id||action.status!=='confirmed'||action.platform!=='qq'||action.kind!=='qq.send'||action.target.origin!=='reply'||action.target.session_id!==session_id||action.target.conversation_id!==conversation_id||action.source_evidence_id!==(metadata.actor?.evidence_id??null))return null
    if(!Number.isSafeInteger(action.confirmed_at)||action.confirmed_at<confirmed_at||hash(action.body)!==action.body_digest)return null
    const {source,accepted,rejected,code,server_id}=action.receipt
    if(source!=='server_receipt'||accepted!==true||rejected===true||code!==undefined&&code!==0||action.receipt.operation!==operation||typeof server_id!=='string'||!/^[-]?\d{1,160}$/.test(server_id))return null
    const messageId=BigInt(server_id)
    if(messageId===0n||messageId===-1n||serverIds.has(messageId))return null
    const segments=JSON.parse(action.body),piece=segments?.[0]?.text
    if(!Array.isArray(segments)||segments.length!==1||segments[0].type!=='text'||typeof piece!=='string'||!piece.trim()||!isDeepStrictEqual(segments,action.target.segments))return null
    messages.push(piece)
    serverIds.add(messageId)
    confirmed_at=action.confirmed_at
  }
  if(messages.join('')!==candidate)return null
  return {source_ref:ids[0],text:candidate,confirmed_at,session_id,conversation_id,turn_id:turn.id}
}

/** Publication carrier tasks are always trigger=manual, regardless of origin. */
export function incomingReplyOrigin(store,action){
  if(action?.platform!=='bilibili'||action.kind!=='bilibili.reply'||typeof action.id!=='string')return null
  const row=store.db.prepare('SELECT platform,kind,target_json,request_digest,metadata_json FROM actions WHERE id=?').get(action.id)
  if(!row||row.platform!=='bilibili'||row.kind!=='bilibili.reply'||action.request_digest&&row.request_digest!==action.request_digest)return null
  const target=JSON.parse(row.target_json);if(action.target&&!isDeepStrictEqual(target,action.target))return null
  const round=JSON.parse(row.metadata_json).prepared_in?.round_id;if(typeof round!=='string')return null
  const tasks=store.db.prepare("SELECT id,target_json,source_evidence_id FROM actions WHERE platform='bilibili' AND kind='activity.incoming' AND json_extract(metadata_json,'$.execution')='model' AND json_extract(metadata_json,'$.trigger') IN ('incoming','manual') AND json_extract(metadata_json,'$.human')=1 AND json_extract(metadata_json,'$.batch_id')=?").all(round)
  for(const task of tasks){
    const source=task.source_evidence_id&&store.db.prepare('SELECT platform,source_type,direction,actor_uid,conversation_id FROM evidence WHERE id=?').get(task.source_evidence_id)
    if(source?.platform!=='bilibili'||source.source_type!=='user'||source.direction!=='in')continue
    const original=JSON.parse(task.target_json);if(original.actor_uid!==source.actor_uid||original.conversation_id!==source.conversation_id)continue
    if(target.channel==='dm'){
      if(target.recipient_uid!==source.actor_uid||target.conversation_id!=='dm:'+source.actor_uid||original.conversation_id!==target.conversation_id||original.channel!=='dm')continue
    }else if(target.channel==='live'){
      if(original.channel!=='live'||target.room_id!==original.room_id||target.reply_uid!==source.actor_uid||source.conversation_id!=='live:'+target.room_id||original.reply_dmid&&target.reply_dmid!==original.reply_dmid)continue
    }else{
      if(target.channel&&target.channel!=='comment')continue
      if(!['object_id','object_type','root_reply_id','parent_reply_id'].every(key=>typeof target[key]==='string'&&target[key]===original[key]))continue
      if(source.conversation_id!=='comment:'+target.object_type+':'+target.object_id+':'+target.root_reply_id)continue
    }
    return {task_id:task.id,evidence_id:task.source_evidence_id,round_id:round}
  }
  return null
}
