import {isPlainObject} from './contracts.mjs'
import {shanghaiTime} from '../policy.mjs'
import {createHash} from 'node:crypto'
import {historyStart} from './history-window.mjs'
import {canonicalBar} from './tieba-atmosphere.mjs'
import {accountSourceUid} from './source-context.mjs'
import {redactText} from './memory-rules.mjs'

const at=value=>Number.isSafeInteger(value)&&value>=0
const uid=value=>typeof value==='string'&&/^[1-9]\d{0,159}$/.test(value)

/** Sign-in changes an account state. Its proof is a fresh official signed
 * observation bound to this action, not a publication ID or an acceptance code. */
export function validateTiebaSignStateProof(action,proof,{now=Date.now()}={}){
  const keys=['source','schema_id','schema_version','operation','request_digest','bar','forum_id','account_uid','signed','day','observed_at','write_attempted']
  if(!isPlainObject(proof)||Object.keys(proof).some(key=>!keys.includes(key))||action.platform!=='tieba'||action.kind!=='tieba.sign'||proof.source!=='server_state_read'||proof.schema_id!=='companion.tieba_sign_state'||proof.schema_version!==1||proof.operation!=='tieba.sign'||proof.request_digest!==action.request_digest||typeof action.target?.bar!=='string'||proof.bar!==action.target.bar.trim()||!uid(proof.forum_id)||!uid(proof.account_uid)||proof.signed!==true||proof.write_attempted!==(action.metadata?.network_started===true))throw new Error('签到状态回执与原生动作或账号状态不一致')
  const earliest=action.metadata?.network_started===true?action.metadata.attempted_at:action.created_at
  if(!at(earliest)||!at(proof.observed_at)||!at(now)||proof.observed_at<earliest||proof.observed_at>now||now-proof.observed_at>30000||proof.day!==shanghaiTime(proof.observed_at).date||proof.day!==shanghaiTime(now).date)throw new Error('签到状态回执缺少本日新鲜观测')
  return true
}

export const TIEBA_ACCOUNT_HISTORY_FIELDS=Object.freeze(['kind','bar','limit','after_ms','before_ms'])
const kinds=['tieba.sign','tieba.signature']
const digest=text=>createHash('sha256').update(text,'utf8').digest('hex')

export function readTiebaAccountHistory({store,account_uid,args={},bar,through_at=store.now()}={}){
  const settings=store.getDocument('settings')?.value,account=store.getDocument(settings?.platform_document_ids?.tieba??'tieba')?.value?.account_entity_id
  if(!uid(account_uid)||accountSourceUid(store,'tieba',account)!==account_uid||!at(through_at))throw Error('当前贴吧账号或活动时间未核验')
  if(!isPlainObject(args)||Object.keys(args).some(key=>!TIEBA_ACCOUNT_HISTORY_FIELDS.includes(key)))throw Error('贴吧账号活动查询字段无效')
  const {kind,limit=5,after_ms,before_ms}=args
  if(kind!==undefined&&!kinds.includes(kind)||!Number.isSafeInteger(limit)||limit<1||limit>12||after_ms!==undefined&&!at(after_ms)||before_ms!==undefined&&!at(before_ms)||after_ms!==undefined&&before_ms!==undefined&&after_ms>before_ms)throw Error('贴吧账号活动类型、时间或数量无效')
  const scope=bar===undefined?'':canonicalBar(bar),requested=args.bar===undefined?'':canonicalBar(args.bar)
  if(scope&&requested&&scope!==requested)throw Error('目标贴吧超出本轮范围')
  const target=scope||requested,min=Math.max(historyStart(store),after_ms??0),max=Math.min(through_at,before_ms??through_at)
  const result={items:[],source:'tieba_account_readback'}
  if(settings?.memory?.enabled===false||max<min)return result
  const items=[]
  if(!kind||kind==='tieba.sign'){
    const rows=store.db.prepare(`SELECT platform,kind,target_json,metadata_json,receipt_json,request_digest,created_at,confirmed_at FROM actions
      WHERE platform='tieba' AND kind='tieba.sign' AND status='confirmed' AND confirmed_at BETWEEN ? AND ?
        AND json_extract(receipt_json,'$.account_uid')=? AND (?='' OR json_extract(receipt_json,'$.bar')=?)
      ORDER BY confirmed_at DESC,id DESC`).iterate(min,max,account_uid,target,target)
    for(const row of rows){
      const proof=JSON.parse(row.receipt_json),action={...row,target:JSON.parse(row.target_json),metadata:JSON.parse(row.metadata_json)}
      try{validateTiebaSignStateProof(action,proof,{now:row.confirmed_at})}catch{continue}
      if(proof.observed_at<min||proof.observed_at>max)continue
      items.push({kind:'tieba.sign',bar:redactText(proof.bar),day:proof.day,at:proof.observed_at,result:proof.write_attempted?'confirmed':'state_only'})
      if(items.length===limit)break
    }
  }
  if(!requested&&(!kind||kind==='tieba.signature')){
    const rows=store.db.prepare(`SELECT source_at,metadata_json FROM journal_events WHERE platform='tieba' AND status='confirmed'
      AND source_type='native_tieba' AND json_extract(metadata_json,'$.subtype')='profile_signature_updated'
      AND json_extract(metadata_json,'$.account_uid')=? AND source_at BETWEEN ? AND ?
      ORDER BY source_at DESC,id DESC`).iterate(account_uid,min,max)
    let signatures=0
    for(const row of rows){
      const proof=JSON.parse(row.metadata_json),text=proof.signature
      const legacy=proof.source===undefined&&text===undefined&&proof.signature_sha256===undefined
      if(!legacy&&(proof.source!=='server_state_read'||typeof text!=='string'||!text.isWellFormed()||![...text].length||[...text].length>60||redactText(text)!==text||proof.signature_sha256!==digest(text)))continue
      items.push({kind:'tieba.signature',at:row.source_at,result:'confirmed',...(legacy?{}:{text})})
      if(++signatures===limit)break
    }
  }
  result.items=items.sort((a,b)=>b.at-a.at).slice(0,limit)
  return result
}
