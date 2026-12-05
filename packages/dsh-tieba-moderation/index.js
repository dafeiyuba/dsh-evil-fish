export const name='tieba-moderation'
const app=(path,body)=>({path:'/c/c/bawu/'+path,host:'app',auth:'pc',code:'error_code',body})
const web=(path,body,code='no')=>({path,host:'web',auth:'tbs',code,body})
const thread=(path,flags)=>x=>app(path,{fid:x.forum_id,z:x.thread_id,...flags})
const marked=(path,flags)=>x=>app(path,{fid:x.forum_id,word:x.bar,z:x.thread_id,...flags})
function recover(x){return web('/mo/q/bawurecoverthread',{
  fn:x.bar,fid:x.forum_id,'tid_list[]':x.thread_id,'pid_list[]':x.post_id??'0',
  'type_list[]':x.post_id?'1':'0','is_frs_mask_list[]':x.operation==='unhide_thread'?'1':'0'
})}
const operations={
  ban:['封禁','portrait',x=>app('commitprison',{fid:x.forum_id,day:x.days,is_loop_ban:0,ntn:'banid',portrait:x.portrait,reason:x.reason,word:'-',z:6})],
  unban:['解封','user',x=>web('/mo/q/bawublockclear',{fid:x.forum_id,fn:x.bar,block_un:'-',block_uid:x.user_uid})],
  delete_thread:['删除主题帖','thread',thread('delthread',{is_frs_mask:0})],
  delete_reply:['删除回复或楼中楼','reply',x=>app('delpost',{fid:x.forum_id,z:x.thread_id,pid:x.sub_reply_id??x.post_id})],
  hide_thread:['屏蔽主题帖','thread',thread('delthread',{is_frs_mask:1})],
  restore_thread:['恢复主题帖','deleted_thread',recover],
  restore_reply:['恢复回复','deleted_reply',recover],
  unhide_thread:['取消屏蔽','hidden_thread',recover],
  pin:['置顶','thread',marked('committop',{is_member_top:0,ntn:'set'})],
  unpin:['取消置顶','thread',marked('committop',{is_member_top:0,ntn:''})],
  feature:['加入精华','thread',marked('commitgood',{cid:0,ntn:'set'})],
  unfeature:['取消精华','thread',marked('commitgood',{})],
  add_forum_blacklist:['加入吧务黑名单','user',x=>web('/bawu2/platform/addBlack',{word:x.bar,user_id:x.user_uid,ie:'utf-8'},'errno')],
  remove_forum_blacklist:['移出吧务黑名单','user',x=>web('/bawu2/platform/cancelBlack',{word:x.bar,'list[]':x.user_uid,ie:'utf-8'},'errno')],
  move_thread:['移动分区','section',x=>({path:'/c/c/bawu/moveTabThread',host:'app',auth:'app',code:'error_code',body:{forum_id:x.forum_id,
    threads:`[{"thread_id":${x.thread_id},"from_tab_id":${x.from_tab_id??'0'},"to_tab_id":${x.to_tab_id}}]`}})],
}
const id=(value,label)=>{if(typeof value!=='string'||!/^[1-9]\d{0,29}$/.test(value))throw Error(label+'必须为准确的数字编号');return value}
function standardInput(input){
  const op=Object.hasOwn(operations,input.operation)?operations[input.operation]:null
  if(!op||typeof input.bar!=='string'||!input.bar.trim()||input.bar.length>160||/[\x00-\x1f]/u.test(input.bar))throw Error('请选择吧务操作并填写吧名')
  const [label,target_kind]=op, result={operation:input.operation,bar:input.bar.trim(),label,target_kind}
  if(target_kind==='portrait'){
    if(typeof input.portrait!=='string'||!/^tb\.1\.[a-z0-9_.%-]+$/i.test(input.portrait)||input.portrait.length>240)throw Error('请填写贴吧用户主页的 portrait 标识')
    if(![1,3,10].includes(input.days))throw Error('封禁天数可选 1、3 或 10 天')
    if(typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>120||/[\x00-\x1f]/u.test(input.reason))throw Error('请填写封禁原因')
    return {...result,portrait:input.portrait,days:input.days,reason:input.reason.trim()}
  }
  if(target_kind==='user'){
    if(typeof input.portrait!=='string'||!/^tb\.1\.[a-z0-9_.%-]+$/i.test(input.portrait)||input.portrait.length>240)throw Error('请用目标用户的贴吧主页标识核对账号')
    return {...result,portrait:input.portrait,user_uid:id(input.user_uid,'用户 ID')}
  }
  result.thread_id=id(input.thread_id,'帖号')
  if(['reply','deleted_reply'].includes(target_kind))result.post_id=id(input.post_id,'回复 ID')
  if(target_kind==='reply'&&input.sub_reply_id)result.sub_reply_id=id(input.sub_reply_id,'楼中楼 ID')
  if(target_kind==='section'){
    result.to_tab_id=id(input.to_tab_id,'目标分区 ID')
    if(input.from_tab_id&&input.from_tab_id!=='0')result.from_tab_id=id(input.from_tab_id,'原分区 ID')
  }
  if(target_kind.startsWith('deleted_')||target_kind==='hidden_thread'){
    const page=input.page??1
    if(!Number.isSafeInteger(page)||page<1||page>1000)throw Error('恢复列表页码无效')
    result.page=page
  }
  return result
}
export function createTiebaModerationProvider(){
  return {
    catalog:()=>Object.entries(operations).map(([operation,[label,target_kind]])=>({operation,label,target_kind})),
    normalize:standardInput,
    request(input){const normalized=standardInput(input);return operations[normalized.operation][2]({...normalized,forum_id:id(input.forum_id,'贴吧 ID')})},
  }
}
export function apply(ctx){return ctx.provide('companionTiebaModeration',createTiebaModerationProvider())}
