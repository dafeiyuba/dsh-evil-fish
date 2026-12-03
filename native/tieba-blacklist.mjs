import {createHash} from 'node:crypto'
import {redactText} from './memory-rules.mjs'

const validUid=value=>typeof value==='string'&&/^[1-9]\d{0,29}$/.test(value)
const idFor=(account,actor)=>'tieba-blacklist:'+createHash('sha256').update(`${account}:${actor}`).digest('hex')
export function tiebaBlacklistSettings(store){
  return store.getDocument(store.getDocument('settings')?.value.platform_document_ids?.tieba??'tieba')?.value
}
export function tiebaBlacklistMode(store){return tiebaBlacklistSettings(store)?.tieba?.blacklist_mode??'confirm'}
export function tiebaBlacklistAccount(store){
  const entity_id=tiebaBlacklistSettings(store)?.account_entity_id
  const matches=entity_id?store.listPlatformIdentities({namespace:'tieba',role:'account',entity_id,limit:2}):[]
  return matches.length===1?matches[0].platform_uid:''
}
function recentInteractions(store,account,actor,at){
  return store.db.prepare(`SELECT direction,text,conversation_id,source_at,source_message_id FROM (
    SELECT e.direction,e.text,e.conversation_id,e.source_at,e.source_message_id
    FROM evidence e WHERE e.platform='tieba' AND e.actor_uid=? AND e.visibility='public'
    AND e.direction='in' AND e.source_type='user' AND e.source_at BETWEEN 1 AND ?
    AND EXISTS(SELECT 1 FROM actions a WHERE a.source_evidence_id=e.id AND a.kind='activity.incoming'
      AND a.platform='tieba' AND json_extract(CASE WHEN json_valid(json_extract(a.metadata_json,'$.public_context')) THEN json_extract(a.metadata_json,'$.public_context') END,'$.source_context.account_self_uid')=?)
    UNION ALL
    SELECT 'out',e.text,e.conversation_id,e.source_at,e.source_message_id
    FROM actions a JOIN evidence e ON e.platform=a.platform AND e.source_message_id=CAST(json_extract(a.receipt_json,'$.server_id') AS TEXT)
    WHERE a.platform='tieba' AND a.kind='tieba.reply' AND a.status='confirmed' AND a.confirmed_at<=?
    AND json_extract(a.target_json,'$.reply_uid')=? AND json_extract(a.receipt_json,'$.source')='server_receipt'
    AND e.actor_uid=? AND e.visibility='public' AND e.direction='out' AND e.confirmation='server_receipt'
  ) GROUP BY direction,source_message_id ORDER BY source_at DESC,source_message_id DESC LIMIT 5`).all(actor,at,account,at,actor,account).map(row=>{
    const thread_id=/^thread:([1-9]\d*)/.exec(row.conversation_id)?.[1]??''
    const post_id=String(row.source_message_id??'').replace(/^reply:/,'')
    return {direction:row.direction,source_at:row.source_at??0,text:redactText(row.text.slice(0,1200).toWellFormed()),thread_id,post_id:validUid(post_id)?post_id:''}
  })
}
export function proposeTiebaBlacklist(store,{scope,source_message_id,at,reason}){
  const mode=tiebaBlacklistMode(store)
  if(mode==='off')throw Error('贴吧拉黑功能已关闭，可选择跳过本条')
  const account=scope.account_uid, actor=scope.actor_uid,id=idFor(account,actor)
  const identity=store.getPlatformIdentity('tieba',actor)
  const owner=identity&&store.listPlatformIdentities({entity_id:identity.entity_id,role:'owner',limit:1}).length
  if(!validUid(account)||!validUid(actor)||account===actor||account!==tiebaBlacklistAccount(store)||identity?.role==='owner'||owner)throw Error('此贴吧账号不能列入互动黑名单')
  const previous=store.getDocument(id)
  if(previous&&previous.value.status!=='revoked')return {entry:previous,automatic:false}
  const entry=store.putDocument({id,type:'tieba_blacklist_entry',expected_revision:previous?.revision??0,value:{
    account_uid:account,actor_uid:actor,name:identity?.display_name??'',reason:redactText(reason).slice(0,240).toWellFormed(),source_message_id,
    status:'pending',requested_at:at,interactions:recentInteractions(store,account,actor,at)
  }})
  return {entry,automatic:mode==='auto'}
}
export function inspectTiebaBlacklist(store){
  const account=tiebaBlacklistAccount(store)
  const rows=account?store.db.prepare(`SELECT id,revision,value_json FROM documents WHERE type='tieba_blacklist_entry'
    AND json_extract(value_json,'$.account_uid')=? AND json_extract(value_json,'$.status') IN ('blocked','pending')
    ORDER BY updated_at DESC,id`).all(account):[]
  return {mode:tiebaBlacklistMode(store),items:rows.map(({id,revision,value_json})=>{
    const value=JSON.parse(value_json)
    return {id,revision,...value,status:value.status==='blocked'&&!value.official_verified_at?'pending':value.status}
  })}
}
export async function reviewTiebaBlacklist(store,{id,expected_revision,operation,automatic=false},{tieba,assertActive}){
  assertActive()
  const doc=store.getDocument(id),value=doc?.value
  const current=value?.status==='blocked'&&!value.official_verified_at?'pending':value?.status
  if(doc?.type!=='tieba_blacklist_entry'||doc.revision!==expected_revision||value.account_uid!==tiebaBlacklistAccount(store)||value.actor_uid===value.account_uid)throw Error('这条贴吧拉黑记录已变化，请刷新')
  const check=operation==='recheck',unresolved=['unknown','submitting'].includes(value.sync)
  if(check?(!unresolved||!value.operation||value.sync==='submitting'&&store.now()-doc.updated_at<120000):unresolved||!(current==='pending'&&['approve','reject'].includes(operation)||current==='blocked'&&operation==='unblock'))throw Error('当前无法执行此操作，请刷新并核对贴吧状态')
  const update=(entry,patch)=>{
    const {sync,operation,detail,...prior}=entry.value
    return store.putDocument({id,type:doc.type,expected_revision:entry.revision,value:{...prior,...patch}})
  }
  if(operation==='reject')return update(doc,{status:'rejected'})
  const intent=check?value.operation:operation,blocked=intent==='approve'
  const active=()=>{
    assertActive()
    if(tiebaBlacklistAccount(store)!==value.account_uid||automatic&&tiebaBlacklistMode(store)!=='auto')throw Error('贴吧账号或拉黑模式已变化')
  }
  let sent
  try{
    const state=await tieba.personalBlacklist({account_uid:value.account_uid,actor_uid:value.actor_uid,blocked,readOnly:check,assertActive:active,onWrite:()=>{
      sent=update(doc,{status:current,sync:'submitting',operation:intent,detail:'正在提交给贴吧'})
    }})
    if(state===(blocked?'all':'none'))return update(sent??doc,{status:blocked?'blocked':'revoked',official_verified_at:store.now()})
    return update(sent??doc,{status:current,sync:check?'failed':'unknown',operation:intent,detail:check?'贴吧当前状态与请求不一致，可重新操作':'贴吧暂未显示该变更，请核对状态'})
  }catch(error){
    if(!sent&&!automatic)throw error
    return update(sent??doc,{status:current,sync:sent?'unknown':'failed',operation:intent,detail:sent?'已提交请求，暂未确认贴吧是否生效':'尚未向贴吧提交，请核对账号或连接状态'})
  }
}
