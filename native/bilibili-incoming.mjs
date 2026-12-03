import {createHash} from 'node:crypto'
import {isPlainObject} from './contracts.mjs'

const HISTORY_LIMIT=30
const numeric=value=>typeof value==='string'&&/^[1-9]\d*$/u.test(value)
function commentLocation(conversation_id){
  const ids=/^comment:([1-9]\d*):([1-9]\d*):([1-9]\d*)$/u.exec(conversation_id??'')
  return ids?{object_type:ids[1],object_id:ids[2],root_reply_id:ids[3]}:null
}
const excerpt=value=>value.slice(0,120).toWellFormed()

/** Public comments only. Bind prior assistant replies to the exact incoming
 * comment ID and coordinates that they answered. */
export function currentBilibiliIncomingView(store,batch,self_uid){
  if(batch.platform!=='bilibili'||batch.kind!=='activity.incoming'||!numeric(self_uid))return batch
  const tasks=batch.tasks.map(task=>{
    const target=task.target,conversation_id=target?.conversation_id,location=commentLocation(conversation_id)
    if(!location||!task.source_evidence_id||!numeric(target.actor_uid)||target.actor_uid===self_uid||Object.keys(location).some(key=>target[key]!==location[key]))return task
    const current=store.db.prepare("SELECT actor_uid,conversation_id,source_message_id,source_at,text FROM evidence WHERE id=? AND platform='bilibili' AND direction='in' AND source_type='user' AND visibility='public'").get(task.source_evidence_id)
    if(!current||current.actor_uid!==target.actor_uid||current.conversation_id!==conversation_id||current.source_message_id!=='comment:'+target.parent_reply_id||current.text!==task.body||!Number.isSafeInteger(current.source_at))return task
    let context
    try{context=JSON.parse(task.metadata?.public_context??'{}')}catch{return task}
    if(!isPlainObject(context)||context.source_context?.account_self_uid!==self_uid||context.source_context?.current_speaker_uid!==target.actor_uid)return task
    const incoming=store.db.prepare(`SELECT conversation_id,source_message_id,source_at,text FROM evidence
      WHERE platform='bilibili' AND actor_uid=? AND direction='in' AND source_type='user' AND visibility='public' AND status IN ('confirmed','pending','uncertain')
      AND source_message_id LIKE 'comment:%' AND source_at<? ORDER BY (conversation_id=?) DESC,source_at DESC LIMIT ?`).all(target.actor_uid,current.source_at,conversation_id,HISTORY_LIMIT*2)
    const publications=store.db.prepare(`SELECT body,body_digest,receipt_json,confirmed_at FROM actions
      WHERE platform='bilibili' AND kind='bilibili.reply' AND status='confirmed' AND confirmed_at<?
      AND json_extract(target_json,'$.object_type')=? AND json_extract(target_json,'$.object_id')=? AND json_extract(target_json,'$.root_reply_id')=?
      AND json_extract(target_json,'$.parent_reply_id')=? AND COALESCE(json_extract(target_json,'$.channel'),'comment')='comment'
      ORDER BY confirmed_at DESC LIMIT 1`)
    const records=[]
    for(const row of incoming){
      const source_id=row.source_message_id.slice('comment:'.length),previous=commentLocation(row.conversation_id)
      if(!previous||!numeric(source_id)||!row.text.trim())continue
      const origin={...previous,discussion_scope:row.conversation_id===conversation_id?'same_comment_thread':previous.object_id===location.object_id&&previous.object_type===location.object_type?'other_comment_thread':'other_post'}
      records.push({...origin,source_id,author_uid:target.actor_uid,author_role:'counterpart',source_at:row.source_at,text:excerpt(row.text),verification:'public_user_statement'})
      const sent=publications.get(current.source_at,previous.object_type,previous.object_id,previous.root_reply_id,source_id)
      if(!sent||sent.confirmed_at<row.source_at||createHash('sha256').update(sent.body).digest('hex')!==sent.body_digest)continue
      const receipt=JSON.parse(sent.receipt_json)
      if(receipt.source!=='server_receipt'||receipt.accepted!==true||receipt.rejected===true||!numeric(receipt.server_id))continue
      records.push({...origin,source_id:receipt.server_id,in_reply_to:source_id,author_role:'account_self',source_at:sent.confirmed_at,text:excerpt(sent.body),verification:'server_receipt'})
    }
    const history=[...new Map(records.map(row=>[row.source_id,row])).values()].sort((a,b)=>Number(b.discussion_scope==='same_comment_thread')-Number(a.discussion_scope==='same_comment_thread')||b.source_at-a.source_at).slice(0,HISTORY_LIMIT).sort((a,b)=>a.source_at-b.source_at)
    if(!history.length)return task
    return {...task,metadata:{...task.metadata,public_context:JSON.stringify({...context,peer_context:{uid:target.actor_uid,recent_public_dialogue:history}})}}
  })
  return {...batch,tasks}
}
