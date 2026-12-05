import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import { officialQQMediaHost } from './qq-media.mjs'

const TTL=86400000, QR_TTL=5*60000
// Keep text within the byte limit reported by the official group send API.
export const QQ_OFFICIAL_TEXT_BYTES=2000
const namespaces={user:'971',group:'972',message:'973',bot:'974'}
export const officialQQId=value=>typeof value==='string'&&/^97[1-4]\d{16}$/.test(value)
const remoteId=value=>typeof value==='string'&&/^[A-Za-z0-9_.:+=/-]{1,384}$/.test(value)
// Message IDs and reference indices are opaque response fields, used only
// in JSON bodies and hashes. QQ can include punctuation such as a trailing !.
const messageToken=value=>typeof value==='string'&&/^[!-~]{1,512}$/.test(value)
const appId=value=>typeof value==='string'&&/^[1-9]\d{2,23}$/.test(value)
const ok=data=>({status:'ok',retcode:0,data})
const blocked=message=>Object.assign(new Error(message),{native_action_outcome:'blocked'})
const rows=value=>Array.isArray(value)?value:[]
function qqMediaUrl(value) {
  if(typeof value!=='string'||!value.trim()||value.length>8192)return ''
  try{
    const text=value.trim(),protocolRelative=text.startsWith('//'),hasScheme=/^https?:\/\//i.test(text)
    const url=new URL(protocolRelative?'https:'+text:hasScheme?text:'https://'+text)
    const qqCdn=officialQQMediaHost(url.hostname)||url.hostname.endsWith('.qpic.cn')
    if(url.username||url.password||!['http:','https:'].includes(url.protocol))return ''
    if((url.protocol==='http:'||!protocolRelative&&!hasScheme)&&(!qqCdn||url.port))return ''
    url.protocol='https:'
    return url.href
  }catch{return ''}
}
function mediaSegments(attachments,seen,{quoted=false}={}) {
  const segments=[]
  for(const row of attachments.slice(0,10)){
    const mime=typeof row?.content_type==='string'?row.content_type.trim().toLowerCase():''
    const type={image:'image',audio:'record',voice:'record',video:'video'}[mime.split(/[\/;]/,1)[0]]
      ??(/^\s*(?:application\/octet-stream)?\s*$/.test(mime)&&/\.(?:png|jpe?g|gif|webp)$/i.test(row?.filename??'')?'image':null)
    if(!type)continue
    const url=qqMediaUrl(row.url)
    if(!url){
      if(type==='image')segments.push({type:'text',data:{text:quoted?'\n[引用图片的链接未能读取]\n':'\n[这条消息有图片，附件链接未能读取]\n'}})
      continue
    }
    if(seen.has(url))continue
    seen.add(url)
    segments.push({type,data:{url,...(quoted?{quoted:true}:{})}})
  }
  return segments
}
export function officialQQAlias(app,kind,value) {
  if(!appId(app)||!namespaces[kind]||!(kind==='message'?messageToken(value):remoteId(value)))throw new Error('官方QQ标识无效')
  const digest=createHash('sha256').update(JSON.stringify([app,kind,value])).digest('hex')
  return namespaces[kind]+(BigInt('0x'+digest)%10n**16n).toString().padStart(16,'0')
}

export class NativeQQOfficialTransport {
  #appSecret
  constructor({store,app_id,app_secret,now=Date.now,bot,log,enabled=()=>true}) {
    if(!appId(app_id)||typeof app_secret!=='string'||!app_secret)throw new Error('官方QQ机器人凭据无效')
    this.store=store
    this.appId=app_id
    this.#appSecret=app_secret
    this.selfId=officialQQAlias(app_id,'bot',app_id)
    this.now=now
    this.bot=bot
    this.log=log
    this.enabled=enabled
    this.connected=false
    this.inbound=new AsyncLocalStorage()
  }
  async start() {
    if(!this.bot){
      const {QQBot}=await import('@tencent-connect/qqbot-nodejs')
      this.bot=new QQBot({appId:this.appId,appSecret:this.#appSecret})
    }
    if(!this.enabled())return
    this.abort=new AbortController()
    const signal=this.abort.signal
    const ready=data=>{
      if(data?.user){
        this.botPlatformId=remoteId(data.user.id)?data.user.id:''
        this.botDisplayName=typeof data.user.username==='string'?data.user.username.trim().slice(0,80):''
      }
      if(signal.aborted||!this.enabled()||this.connected)return
      this.connected=true
      this.onStatus?.(true)
    }
    this.bot.on('ready',ready)
    this.bot.on('resumed',ready)
    this.bot.on('disconnected',()=>{
      if(signal.aborted||!this.enabled()||!this.connected)return
      this.connected=false
      this.onStatus?.(false)
    })
    this.bot.on('message',async(_ctx,msg)=>{
      if(signal.aborted||!this.connected)return
      try {
        const frame=this.message(msg)
        if(frame){
          const result=await this.inbound.run(frame,()=>this.onMessage?.(frame))
          if(result?.accepted===true&&!signal.aborted){
            const content=frame.message.find(row=>row.type==='text')?.data.text??''
            this.remember('message',msg.messageId,frame.official_scope,{user:frame.user_id,content})
            if(messageToken(msg.msgIdx))this.indexQuote(frame.official_scope,msg.msgIdx,frame.message_id)
          }
        }
      }catch{this.log?.('warn','官方QQ消息暂未能交给欧鲸鲸处理')}
    })
    this.bot.on('error',()=>{if(!signal.aborted)this.log?.('warn','官方QQ连接出现异常，正在等待网关恢复')})
    this.run=Promise.resolve(this.bot.start(signal)).catch(()=>{
      if(!signal.aborted)this.log?.('error','官方QQ连接失败，请核对机器人权限和凭据')
    }).finally(()=>{
      if(!signal.aborted&&this.connected){this.connected=false;this.onStatus?.(false)}
    })
  }
  async stop() {
    this.abort?.abort()
    this.connected=false
    this.bot?.stop()
    await this.run
  }
  key(id){return 'qq-official:'+this.appId+':'+id}
  read(id){
    if(!this.store.readOnly&&this.now()>=(this.pruneAt??0)){
      this.pruneAt=this.now()+3600000
      this.store.db.prepare("DELETE FROM cache_entries WHERE key LIKE ? AND kind IN ('qq_official_route','qq_official_sequence','qq_official_quote') AND expires_at<=?").run(this.key('%'),this.now())
    }
    const row=this.store.db.prepare('SELECT value_json FROM cache_entries WHERE key=? AND (expires_at IS NULL OR expires_at>?)').get(this.key(id),this.now())
    return row?JSON.parse(row.value_json):null
  }
  remember(kind,raw,scope,extra={}) {
    const id=officialQQAlias(this.appId,kind,raw),key=this.key(id),existing=this.read(id)
    if(existing&&(existing.raw!==raw||existing.kind!==kind||existing.scope!==scope))throw new Error('官方QQ标识映射冲突')
    this.store.db.prepare(`INSERT INTO cache_entries(key,kind,schema_id,schema_version,value_json,created_at,expires_at)
      VALUES(?,'qq_official_route','companion.qq_official_route',1,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,expires_at=excluded.expires_at`)
      .run(key,JSON.stringify({...existing,...extra,kind,raw,scope}),this.now(),kind==='message'?this.now()+TTL:null)
    return id
  }
  groups() {
    return this.store.db.prepare(`SELECT key,created_at FROM cache_entries
      WHERE key LIKE ? AND kind='qq_official_route' ORDER BY created_at DESC LIMIT 40`).all(this.key('972%'))
      .map(row=>({id:row.key.slice(this.key('').length),seen_at:row.created_at}))
  }
  quoteKey(scope,index){return 'quote:'+createHash('sha256').update(JSON.stringify([scope,index])).digest('hex')}
  indexQuote(scope,index,id){
    const now=this.now()
    this.store.db.prepare(`INSERT INTO cache_entries(key,kind,schema_id,schema_version,value_json,created_at,expires_at)
      VALUES(?,'qq_official_quote','companion.qq_official_quote',1,?,?,?) ON CONFLICT(key) DO NOTHING`)
      .run(this.key(this.quoteKey(scope,index)),JSON.stringify({id}),now,now+TTL)
  }
  message(msg) {
    if(!['c2c','group'].includes(msg?.kind)||msg.author?.isBot===true)return null
    const group=msg.kind==='group',sender=msg.author?.id,peer=group?msg.groupOpenid:sender
    if(!remoteId(sender)||!remoteId(peer)||!messageToken(msg.messageId))return null
    const user=this.remember('user',sender,'user'),target=group?this.remember('group',peer,'group'):user
    const type=group?'group':'private',scope=type+':'+target
    const mentions=rows(msg.mentions),selfMentions=mentions.filter(row=>row?.is_you===true)
    const mentioned=group&&(msg.rawEventType==='GROUP_AT_MESSAGE_CREATE'||selfMentions.length>0)
    const elements=rows(msg.msgElements??msg.raw?.msg_elements),quoted=Number(msg.msgType??msg.raw?.message_type)===103
    const currentElements=quoted?elements.slice(1):elements
    const raw=typeof msg.content==='string'&&msg.content.trim()?msg.content:currentElements.map(row=>typeof row?.content==='string'?row.content:'').join('')
    let content=raw
    if(mentioned){
      const selfIds=new Set([this.appId,this.botPlatformId,...selfMentions.flatMap(row=>[row.id,row.user_openid,row.member_openid])])
      content=content.replace(/^\s*<@!?([A-Za-z0-9_:-]+)>\s*/u,(match,id)=>selfIds.has(id)?'':match)
      const names=[this.botDisplayName,...selfMentions.flatMap(row=>[row.nickname,row.username])].filter(name=>typeof name==='string'&&name.trim())
      const leading=content.trimStart()
      const ownName=names.find(name=>leading.startsWith('@'+name)&&/^\s|^$/.test(leading.slice(name.length+1)))
      if(ownName)content=leading.slice(ownName.length+1).trimStart()
    }
    content=content.slice(0,16000).toWellFormed()
    const id=this.remember('message',msg.messageId,scope,{user})
    const message=[]
    if(mentioned)message.push({type:'at',data:{qq:this.selfId}})
    if(content)message.push({type:'text',data:{text:mentioned?' '+content.trimStart():content}})
    if(messageToken(msg.refMsgIdx)){
      const match=this.read(this.quoteKey(scope,msg.refMsgIdx))
      if(match?.id)message.push({type:'reply',data:{id:match.id}})
    }
    const seen=new Set()
    const attachments=[...rows(msg.attachments??msg.raw?.attachments),...currentElements.flatMap(row=>rows(row?.attachments))]
    message.push(...mediaSegments(attachments,seen))
    if(quoted)message.push(...mediaSegments(rows(elements[0]?.attachments),seen,{quoted:true}))
    if(!message.some(row=>row.type!=='at'))return null
    const at=Date.parse(msg.timestamp)
    return {post_type:'message',message_type:type,official_scope:scope,self_id:this.selfId,user_id:user,...(group?{group_id:target}:{}),message_id:id,message,
      sender:{user_id:user,nickname:typeof msg.author.name==='string'?msg.author.name:user},...(Number.isFinite(at)?{time:Math.floor(at/1000)}:{})}
  }
  async call(action,params,{mark_started}={}) {
    if(!this.enabled()||!this.connected)throw new Error('官方QQ机器人尚未连接')
    if(action==='get_login_info')return ok({user_id:this.selfId,nickname:'官方QQ机器人'})
    if(action==='get_msg'){
      const row=this.read(params.message_id)
      if(row?.kind!=='message')return {status:'failed',retcode:404}
      const [type,id]=row.scope.split(':')
      return ok({message_id:params.message_id,message_type:type,...(type==='group'?{group_id:id}:{}),user_id:row.user,raw_message:row.content})
    }
    const group=action==='send_group_msg'
    if(!group&&action!=='send_private_msg')throw blocked('该操作需要普通QQ账号，官方机器人接口未提供此能力')
    const id=group?params.group_id:params.user_id,route=this.read(id)
    if(route?.kind!==(group?'group':'user'))throw blocked('官方QQ目标尚未收到过可核验的消息')
    const path='/v2/'+(group?'groups':'users')+'/'+encodeURIComponent(route.raw)
    const scope=(group?'group:':'private:')+id,frame=this.inbound.getStore()
    const current=frame&&(group?frame.group_id:frame.user_id)===id?frame.message_id:undefined
    const anchor=this.read(params.reply_message_id??current??'')
    const msgId=anchor?.kind==='message'&&anchor.scope===scope?anchor.raw:undefined
    const payload={msg_type:0,content:''}
    let upload
    for(const segment of params.message??[]){
      if(segment.type==='text')payload.content+=segment.data.text
      else if(segment.type==='at'&&group){
        const person=this.read(segment.data.qq)
        if(person?.kind!=='user')throw blocked('官方QQ无法核验被艾特的群成员')
        payload.content+='<@'+person.raw+'> '
      }else if(['image','record','video'].includes(segment.type)&&!upload){
        const file=segment.data.file
        if(typeof file!=='string'||!file.startsWith('base64://'))throw blocked('该媒体格式不支持官方QQ发送')
        upload={file_type:{image:1,video:2,record:3}[segment.type],file_data:file.slice(9),srv_send_msg:false}
      }else if(segment.type!=='reply')throw blocked('该消息格式暂不支持官方QQ发送')
    }
    if(Buffer.byteLength(payload.content)>QQ_OFFICIAL_TEXT_BYTES)throw blocked('官方QQ文字超过单条消息字节上限')
    const token=await this.bot.api.getToken()
    if(!this.enabled()||!this.connected)throw new Error('官方QQ连接已变化，未开始发送')
    if(upload){
      const file=await this.bot.apiClient.request(token,'POST',path+'/files',upload)
      if(typeof file.file_info!=='string'||!file.file_info)throw blocked('官方QQ未确认媒体上传，未发送')
      payload.msg_type=7
      payload.media={file_info:file.file_info}
    }
    if(msgId){
      const counter=this.key('sequence:'+officialQQAlias(this.appId,'message',msgId)),now=this.now()
      const row=this.store.db.prepare(`INSERT INTO cache_entries(key,kind,schema_id,schema_version,value_json,created_at,expires_at)
        VALUES(?,'qq_official_sequence','companion.qq_official_sequence',1,'{"sequence":1}',?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=json_object('sequence',json_extract(value_json,'$.sequence')+1)
        RETURNING json_extract(value_json,'$.sequence') AS sequence`).get(counter,now,now+TTL)
      Object.assign(payload,{msg_id:msgId,msg_seq:row.sequence})
    }
    if(!this.enabled()||!this.connected)throw new Error('官方QQ连接已变化，未开始发送')
    mark_started?.()
    let receipt
    try{
      receipt=await this.bot.apiClient.request(token,'POST',path+'/messages',payload)
    }catch(error){
      const status=error?.httpStatus
      if(Number.isInteger(status)&&status>=400&&status<500&&status!==408)return {status:'failed',retcode:status}
      throw new Error('官方QQ未返回可核验的发送回执')
    }
    if(!messageToken(receipt?.id))return {status:'unknown'}
    const message_id=this.remember('message',receipt.id,scope,{user:this.selfId,content:payload.content})
    if(messageToken(receipt.ext_info?.ref_idx))this.indexQuote(scope,receipt.ext_info.ref_idx,message_id)
    return ok({message_id})
  }
}

export class NativeQQOfficialLogin {
  constructor({now=Date.now,startQr,verify,save,check=()=>{}}){Object.assign(this,{now,startQr,verify,save,check})}
  cancel(id){
    const current=this.pending
    if(id&&current?.id!==id)return {status:'expired'}
    this.pending=null
    clearTimeout(current?.timer)
    current?.abort.abort()
    return {status:'cancelled'}
  }
  async start(){
    this.check()
    this.cancel()
    const current={id:randomUUID(),expires:this.now()+QR_TTL,abort:new AbortController(),status:'waiting',url:null}
    this.pending=current
    current.timer=setTimeout(()=>this.cancel(current.id),QR_TTL)
    current.timer.unref?.()
    try{
      const {startQrConnect}=this.startQr?{startQrConnect:this.startQr}:await import('@tencent-connect/qqbot-connector')
      if(this.pending!==current)return {status:'cancelled'}
      this.check()
      startQrConnect({
        onQrDisplayed:url=>{
          try{
            const href=new URL(url)
            if(href.protocol==='https:'&&(href.hostname==='qq.com'||href.hostname.endsWith('.qq.com'))&&!href.username&&!href.password){
              current.url=href.href
              current.image=QRCode.toDataURL(href.href,{width:240}).catch(()=>null)
            }
          }catch{}
        },
        onFailure:()=>{if(this.pending===current)current.status='expired'},
        onSuccess:rows=>{
          if(this.pending!==current||current.status!=='waiting')return
          if(!Array.isArray(rows)||rows.length!==1||!appId(rows[0]?.appId)||typeof rows[0]?.appSecret!=='string'||!rows[0].appSecret){current.status='expired';return}
          current.credentials=rows[0]
          current.status='scanned'
        },
      },{displayQrCodeToConsole:false,signal:current.abort.signal})
      return this.view(current)
    }catch{
      this.cancel(current.id)
      throw new Error('官方QQ扫码服务暂不可用')
    }
  }
  async view(current){
    const image=current.status==='waiting'?await current.image:null
    if(this.pending!==current)return {status:'expired'}
    return {status:current.status==='scanned'||current.status==='verifying'?'waiting':current.status,login_id:current.id,...(current.url&&current.status==='waiting'?{qr_url:image??current.url,qr_link:current.url}:{})}
  }
  async poll(id){
    this.check()
    const current=this.pending
    if(!current||id!==current.id)return {status:'expired'}
    if(this.now()>=current.expires||current.status==='expired'){this.cancel();return {status:'expired'}}
    if(current.status!=='scanned')return this.view(current)
    const credential=current.credentials
    current.credentials=null
    current.status='verifying'
    try{
      if(this.verify)await this.verify(credential)
      else{
        const {QQBot}=await import('@tencent-connect/qqbot-nodejs')
        this.check()
        const bot=new QQBot({appId:credential.appId,appSecret:credential.appSecret})
        await bot.messageApi.getGatewayUrl(bot.getCredentials())
      }
      if(this.pending!==current||this.now()>=current.expires)return {status:'expired'}
      this.check()
      this.save(credential)
      this.cancel()
      return {status:'confirmed',account:{uid:officialQQAlias(credential.appId,'bot',credential.appId),name:'官方QQ机器人'}}
    }catch{
      if(this.pending===current)this.cancel()
      throw new Error('无法确认腾讯官方机器人凭据，请检查开放平台权限后重扫')
    }
  }
}
