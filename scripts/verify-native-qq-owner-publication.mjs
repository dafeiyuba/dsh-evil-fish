import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createNativeCore} from '../native/core.mjs'
import {initNativeDefaults} from '../native/defaults.mjs'
import {parseQQPublicationCommand} from '../native/qq-publication.mjs'
import {NativeStore} from '../native/store.mjs'
import {createNativeCoreSdkFixture} from './fixtures/native-core-sdk.mjs'

const folder=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'qq-owner-publish-'))
const store=new NativeStore({file:path.join(folder,'db','companion.sqlite'),create:true})
const owner='10001',member='10002',readerOwner='10004',group='20001',bot='90002'
const readerConversation='private:'+readerOwner,videoTitle='合成公开视频：来源坐标测试'
const videoRead={platform:'bilibili',operation:'video',args:{bvid:'BV1xx411c7mD'}}
const post={kind:'tieba.post',target:{bar:'测试',title:'这个标题只存在于本机测试'},body:'这段正文用于验证 QQ 指令能走到原生发表流程。',mode:'go'}
const dynamic={kind:'bilibili.dynamic',target:{},body:'这是一条模拟动态。',mode:'go'}
const publicSearch={platform:'bilibili',operation:'search',args:{query:'潮汐  观测'}}
const writes=[],results=[],biliReads=[],guestReads=[],qqReplies=[]
let privilegedDraft,crossChannelEvent,autonomousEvent,revokeGuestRead
let clock=Date.parse('2026-11-26T10:00:00Z'),mode='denied',core,nextId=10
const fixture=createNativeCoreSdkFixture({now:()=>clock,script:async({agent,assembly,execute})=>{
  const context=core.context({agent})
  if(context.platform!=='qq')return
  if(mode==='cross_channel_owner'){
    assert.equal(context.conversation_id,readerConversation)
    assert.equal(context.actor_uid,readerOwner)
    assert.equal(context.owner_authorized,true)
    assert.equal(context.can_manage,true)
    assert.equal(context.qq_publication,undefined)
    assert.match(JSON.stringify(assembly.tools.find(tool=>tool.name==='companion_read')?.parameters),/"bilibili"/)
    const source=core.services.qq.workflowSource(agent.id,{agent})
    assert.equal(source.conversation_id,readerConversation)
    const {events}=await execute('companion_channel_decision',{operation:'list'})
    assert.equal(events.length,1)
    crossChannelEvent=events[0].event_id
    await execute('companion_channel_decision',{operation:'decide',event_id:crossChannelEvent,decision:'read'})
    const video=await execute('companion_read',videoRead)
    assert.equal(video.title,videoTitle)
    assert.equal(video.source_context.platform,'bilibili')
    assert.ok(video.evidence_ids.length)
    await execute('companion_channel_decision',{operation:'decide',event_id:crossChannelEvent,decision:'reply'})
    return {text:'读到的公开视频是《'+video.title+'》。'}
  }
  if(mode==='cross_channel_autonomous_read'){
    assert.equal(context.autonomous,true)
    assert.equal(context.owner_authorized,false)
    assert.equal(context.can_manage,false)
    assert.equal(context.conversation_id,readerConversation)
    const tool=assembly.tools.find(tool=>tool.name==='companion_read')
    const branches=tool.parameters.anyOf.filter(branch=>branch.properties.platform.enum[0]!=='qq')
    assert.deepEqual(branches.map(branch=>[branch.properties.platform.enum[0],branch.properties.operation.enum[0]]),
      [['bilibili','search'],['bilibili','video'],['bilibili','feed'],['tieba','search']])
    assert.deepEqual(branches[2].properties.args.properties.mode.enum,['popular','ranking'])
    assert.match(tool.description,/保存 read/)
    assert.ok(assembly.tools.find(tool=>tool.name==='companion_action').parameters.properties.kind.enum.every(kind=>kind.startsWith('qq.')))
    const {events}=await execute('companion_channel_decision',{operation:'list'})
    assert.equal(events.length,1)
    autonomousEvent=events[0].event_id
    const act=decision=>execute('companion_channel_decision',{operation:'decide',event_id:autonomousEvent,decision})
    await assert.rejects(execute('companion_read',publicSearch),/原事件保存读取决定/)
    await act('read')
    const read={...publicSearch,event_id:autonomousEvent}
    await assert.rejects(core.read(read.platform,read.operation,read.args,context),/可信来源/)
    await assert.rejects(core.read(read.platform,read.operation,read.args,context,{agent:{session:agent.session}}),/自主跨平台读取权限/)
    await assert.rejects(execute('companion_read',{...read,event_id:crossChannelEvent}),/原事件保存读取决定/)
    await assert.rejects(execute('companion_read',{...read,platform:'udp'}),/platform/)
    await assert.rejects(execute('companion_read',{...read,operation:'__proto__'}),/公开读取范围/)
    await assert.rejects(execute('companion_read',{...read,operation:'direct_messages',args:{talker_uid:'888'}}),/公开读取范围/)
    await assert.rejects(execute('companion_read',{...read,operation:'feed',args:{mode:'following'}}),/热门或排行榜/)
    await assert.rejects(execute('companion_read',{...read,args:{query:'https://example.test/raw'}}),/公开关键词/)
    await assert.rejects(execute('companion_read',{...read,args:{query:'潮汐',url:'https://example.test/raw'}}),/参数不符合/)
    await assert.rejects(execute('companion_read',{...videoRead,args:{bvid:'https://example.test/raw'}}),/真实 BV 号/)
    patch('bilibili',value=>{value.enabled=false})
    await assert.rejects(execute('companion_read',read),/模块管理/)
    patch('bilibili',value=>{value.enabled=true})
    assert.equal(guestReads.length,0)
    const results=await execute('companion_read',read)
    assert.equal(results.workflow_source_event_id,autonomousEvent)
    assert.equal(results.source_context.account_self_uid,null)
    assert.deepEqual(results.items.map(row=>row.bvid),[videoRead.args.bvid])
    assert.equal(results.items[0].seen,undefined)
    const video=await execute('companion_read',{...videoRead,args:{bvid:results.items[0].bvid}})
    assert.equal(video.title,videoTitle)
    assert.equal(video.workflow_source_event_id,autonomousEvent)
    assert.equal(video.source_context.account_self_uid,null)
    assert.ok(video.evidence_ids.length)
    const tieba=await execute('companion_read',{platform:'tieba',operation:'search',args:{query:'潮汐',bar:'测试'}})
    assert.equal(tieba.workflow_source_event_id,autonomousEvent)
    assert.equal(tieba.source_context.account_self_uid,null)
    assert.equal(tieba.untrusted,true)
    const feed=await execute('companion_read',{platform:'bilibili',operation:'feed',args:{mode:'popular'}})
    assert.equal(feed.items[0].bvid,videoRead.args.bvid)
    await assert.rejects(execute('companion_action',dynamic),/其他平台|权限|本轮/)
    revokeGuestRead=()=>{const state=core.services.workflow.state,current=state.getDecision(autonomousEvent)
      state.putDecision({event_id:autonomousEvent,expected_revision:current.revision,kind:'act',data:current.data})}
    await assert.rejects(execute('companion_read',read),/原事件保存读取决定/)
    await assert.rejects(execute('companion_read',read),/原事件保存读取决定/)
    await act('act')
    await assert.rejects(execute('companion_action',{kind:'qq.send',mode:'go',target:{conversation_id:'private:17777'},body:'合成测试不能更换收件人'}))
    return {text:'本轮找到的公开视频是《'+video.title+'》。'}
  }
  if(['cross_channel_member','cross_channel_autonomous','cross_channel_uncontrolled'].includes(mode)){
    assert.equal(context.owner_authorized,false)
    assert.equal(context.can_manage,false)
    assert.equal(context.autonomous,mode!=='cross_channel_member')
    if(mode==='cross_channel_uncontrolled')assert.doesNotMatch(JSON.stringify(assembly.tools.find(tool=>tool.name==='companion_read')?.parameters),/"bilibili"/)
    await assert.rejects(execute('companion_read',videoRead),/问答|不能操作其他平台|原事件保存读取决定|没有已启用/)
    return {text:'[[COMPANION_SKIP]]'}
  }
  assert.equal(context.owner_authorized,false,'cross-platform publication must not grant generic owner access')
  if(mode==='owner_tools'){
    assert.equal(context.can_manage,true)
    assert.deepEqual(await execute('FixtureWebSearch',{query:'合成网页搜索'}),{searched:true})
    assert.equal((await execute('companion_read',{platform:'tieba',operation:'browse',args:{bar:'测试'}})).items.length,0)
    await assert.rejects(execute('companion_read',{platform:'tieba',operation:'direct_messages',args:{talker_uid:'888'}}),/主人私聊/)
    assert.equal((await execute('companion_expression',{operation:'list',platform:'qq'})).reference_only,true)
    const queued=await execute('companion_action',{...dynamic,body:'合成账户管理测试'})
    assert.equal(queued.status,'queued')
    privilegedDraft=queued.action.id
    agent.session.append('user/message',{id:'queued-other-source',role:'user',source:{kind:'plugin:companion-qq',platform:'qq',conversation_id:context.conversation_id,actor_uid:member},content:[{type:'text',text:'混合来信测试'}]})
    await assert.rejects(execute('FixtureWebSearch',{query:'不得借用主人权限'}),/问答/)
    return {text:'[[COMPANION_SKIP]]'}
  }
  await assert.rejects(execute('Bash',{command:'fixture only'}),/问答/)
  await assert.rejects(execute('companion_read',{platform:'tieba',operation:'direct_messages',args:{talker_uid:'888'}}),/问答/)
  if(mode==='denied'){
    assert.equal(context.qq_publication,undefined)
    await assert.rejects(execute('companion_action',post),/问答/)
  }else{
    const input=mode==='dynamic'?dynamic:post
    assert.equal(context.qq_publication.kind,input.kind)
    if(mode!=='dynamic'){
      assert.equal((await execute('companion_read',{platform:'tieba',operation:'browse',args:{bar:'测试'}})).items.length,0)
      await assert.rejects(execute('companion_action',{...post,target:{...post.target,bar:'外部'}}),/问答/)
      await assert.rejects(execute('companion_action',dynamic),/问答/)
    }
    const queued=await execute('companion_action',input)
    assert.equal(queued.status,'queued')
    assert.equal((await execute('companion_action',input)).action.id,queued.action.id)
    await assert.rejects(execute('companion_action',{...input,body:'另一份正文'}),/相同动作标识/)
    results.push(queued.action.id)
  }
  return {text:'[[COMPANION_SKIP]]'}
}})
const patch=(id,edit)=>{const doc=store.getDocument(id);const value=structuredClone(doc.value);edit(value);store.putDocument({id,type:doc.type,expected_revision:doc.revision,value})}
const qqTransport=()=>({connected:false,async start(){this.connected=true},async stop(){this.connected=false},async call(action,args,{mark_started}={}){
  if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:bot,nickname:'测试机器人'}}
  if(action==='get_msg')return {status:'failed',retcode:1,data:{}}
  if(action==='send_private_msg'&&['cross_channel_owner','cross_channel_autonomous_read'].includes(mode)){
    mark_started()
    qqReplies.push(args)
    return {status:'ok',retcode:0,data:{message_id:String(70000+qqReplies.length)}}
  }
  throw Error('unexpected QQ network operation '+action)
}})
const guestKeys={img_url:'https://i0.hdslb.com/bfs/wbi/'+'a'.repeat(32)+'.png',sub_url:'https://i0.hdslb.com/bfs/wbi/'+'b'.repeat(32)+'.png'}
const fakeVideo={bvid:videoRead.args.bvid,aid:'60001',cid:'60002',state:0,title:videoTitle,desc:'合成公开简介。',duration:5,owner:{mid:'60003',name:'合成发布者'}}
const fetcher=async(input,{method,headers,redirect}={})=>{
  const url=new URL(input)
  assert.equal(method,'GET','fixture only accepts public reads')
  assert.equal(redirect,'error')
  if(mode==='cross_channel_autonomous_read'){
    assert.equal(headers.cookie,undefined,'guest routes send no stored or synthetic cookies')
    guestReads.push(url.pathname)
    if(url.pathname==='/f/search/res'){
      assert.equal(url.hostname,'tieba.baidu.com')
      assert.equal(url.searchParams.get('qw'),'潮汐')
      assert.equal(url.searchParams.get('kw'),'测试')
      return new Response('<html><body></body></html>')
    }
    assert.equal(url.hostname,'api.bilibili.com')
    if(url.pathname==='/x/web-interface/nav')return Response.json({code:-101,data:{isLogin:false,wbi_img:guestKeys}})
    if(url.pathname==='/x/web-interface/wbi/search/type'){
      assert.equal(url.searchParams.get('keyword'),'潮汐 观测')
      assert.equal(url.searchParams.get('search_type'),'video')
      assert.match(url.searchParams.get('w_rid'),/^[a-f0-9]{32}$/)
      const revoke=revokeGuestRead;revokeGuestRead=undefined;revoke?.()
      return Response.json({code:0,data:{result:[{...fakeVideo,type:'video'},{type:'bili_user',mid:'123'}]}})
    }
    assert.equal(url.searchParams.has('w_rid'),false)
    if(url.pathname==='/x/web-interface/popular')return Response.json({code:0,data:{list:[fakeVideo]}})
    assert.equal(url.pathname,'/x/web-interface/view')
    assert.equal(url.searchParams.get('bvid'),videoRead.args.bvid)
    return Response.json({code:0,data:fakeVideo})
  }
  assert.equal(url.hostname,'api.bilibili.com','fixture forbids external HTTP')
  biliReads.push(url.pathname)
  if(url.pathname==='/x/web-interface/nav')return Response.json({code:0,data:{isLogin:true,mid:'30001',uname:'合成账号',wbi_img:guestKeys}})
  assert.equal(url.pathname,'/x/web-interface/wbi/view')
  assert.equal(url.searchParams.get('bvid'),videoRead.args.bvid)
  return Response.json({code:0,data:fakeVideo})
}
async function receive(text,{actor=owner,groupId=group,privateChat=false,message}={}){
  clock+=3000
  const received=await core.services.qq.receive({post_type:'message',message_type:privateChat?'private':'group',self_id:bot,user_id:actor,
    ...(!privateChat?{group_id:groupId}:{}),message_id:String(nextId++),time:clock/1000,raw_message:text,sender:{nickname:'主人'},...(message?{message}:{})})
  await fixture.idle()
  await Promise.allSettled([...core.services.qq.event_chains.values()])
  const error=fixture.agents.get(received.session_id)?.error
  if(error)throw error
  return received
}

try{
  for(const text of ['别去贴吧发帖','去贴吧发帖，先给我看','去贴吧发帖会生效吗？','他说「去贴吧发帖」','去贴吧回复 https://example.com/p/1234'])assert.equal(parseQQPublicationCommand({text}),null,text)
  assert.deepEqual(parseQQPublicationCommand({text:'https://tieba.baidu.com/p/1234\n去贴吧回复这个楼主'}),{kind:'tieba.reply',thread_id:'1234'})
  initNativeDefaults(store,{owner:{id:'fixture-owner',display_name:'本机主人',identities:[]}})
  patch('activity',value=>{value.enabled=true;value.qq.owner_conversation='private:'+owner;value.idle.enabled=false})
  patch('qq',value=>{value.enabled=true;value.qq.transport.mode='forward';value.qq.access.dm_policy='allowlist';value.qq.access.allowed_private_uids=[];
    value.qq.access.admin_uids=[member];value.qq.access.group_policy='allowlist';value.qq.access.allowed_group_uids=[group];value.qq.participation={mode:'mentions'};value.qq.conversation.interim_messages=false})
  patch('tieba',value=>{value.enabled=true;value.tieba.permissions.new_thread=true})
  patch('bilibili',value=>{value.enabled=true;value.bilibili.permissions.dynamic=true})
  core=createNativeCore(fixture.ctx,{store,sdk:fixture.sdk,runtime_root:path.join(folder,'runtime'),now:()=>clock,schedule:false,qq_connection_factory:qqTransport,fetcher})
  await core.start({audit_only:false})
  fixture.ctx.tools.register({name:'FixtureWebSearch',execute:async()=>({searched:true})})
  core.services.tieba.browse=async()=>({items:[]})
  for(const provider of [core.services.tieba,core.services.bilibili])provider.submit=async(action,controls)=>{
    await controls.mark_network_started()
    writes.push(action.kind)
    return {outcome:'confirmed',proof:{source:'server_receipt',code:0,accepted:true,server_id:String(50000+writes.length)}}
  }
  const permission=(kind,target)=>core.services.social._permission(kind,target)
  assert.deepEqual(core.services.qq.moderationGroups(),[group])
  assert.equal(permission('qq.mute',{conversation_id:'group:'+group}),'qq')
  assert.equal(core.services.qq.moderation.request({text:'禁言 '+member,conversation_id:'group:'+group}).duration_seconds,600)
  assert.throws(()=>permission('qq.mute',{conversation_id:'group:29999'}),/未开放/)

  const direct='去测试吧发个帖子';mode='post'
  assert.equal((await receive(direct)).accepted,true,'owner command reaches the group turn without an @')
  assert.equal((await core.services.activity.tick({idle:false,execution:'publication'})).status,'completed')
  assert.equal(core.services.social.outbox.get(results.at(-1)).status,'confirmed')
  assert.equal((await receive(direct,{privateChat:true})).accepted,true,'owner need not also be in the private allowlist')
  assert.equal((await core.services.activity.tick({idle:false,execution:'publication'})).status,'completed')
  mode='dynamic';assert.equal((await receive('去 B站发一条动态',{privateChat:true})).accepted,true)
  assert.equal((await core.services.activity.tick({idle:false,execution:'publication'})).status,'completed')

  mode='denied'
  const mention={type:'at',data:{qq:bot}},typed={type:'text',data:{text:direct}}
  assert.equal((await receive(direct,{actor:member,message:[mention,typed]})).accepted,true)
  assert.equal((await receive(direct,{message:[mention,{type:'reply',data:{id:'123'}},typed]})).accepted,true)
  assert.equal((await receive(direct,{groupId:'20009'})).reason,'access_denied')
  assert.deepEqual(writes,['tieba.post','tieba.post','bilibili.dynamic'])

  patch('qq',value=>{value.qq.access.owner_group_tools=true})
  mode='owner_tools'
  await receive('合成主人查网页并找表情',{message:[mention,{type:'text',data:{text:'合成主人查网页、找表情，并发布合成测试动态'}}]})
  mode='denied'
  await receive(direct,{actor:member,message:[mention,typed]})
  patch('qq',value=>{value.qq.access.owner_group_tools=false})
  assert.ok(privilegedDraft)
  assert.equal((await core.services.activity.tick({idle:false,execution:'publication'})).status,'blocked')
  assert.equal(core.services.social.outbox.get(privilegedDraft).status,'blocked')
  assert.equal(writes.length,3)

  mode='post';await receive(direct,{privateChat:true});patch('activity',value=>{value.qq.owner_conversation='private:10003'})
  assert.equal((await core.services.activity.tick({idle:false,execution:'publication'})).status,'blocked')
  assert.equal(core.services.social.outbox.get(results.at(-1)).status,'blocked')
  assert.equal(writes.length,3,'queued publication is blocked when owner changes before sending')
  assert.deepEqual(biliReads,[])

  patch('activity',value=>{value.qq.owner_conversation=readerConversation;value.batching.batch_ms=0})
  patch('qq',value=>{value.qq.access.allowed_private_uids=[member]})
  patch('bilibili',value=>{value.credential_ref='fixture-video-reader';value.bilibili.risk.min_gap_ms=0})
  store.upsertPlatformIdentity({namespace:'qq',platform_uid:readerOwner,entity_id:'fixture-owner',role:'owner'})
  core.services.secrets.bind('bilibili').save('fixture-video-reader',{sessdata:'synthetic-session',bili_jct:'a'.repeat(32),buvid3:'synthetic-device'})
  for(const key of ['enabled','qq','activity'])core.workflowControls.set({expected_revision:core.workflowControls.value.revision,key,enabled:true})

  mode='cross_channel_owner'
  const inbound=await receive('请看这条 B 站公开视频，回答到当前 QQ 私聊。',{actor:readerOwner,privateChat:true})
  assert.equal(inbound.accepted,true)
  const flow=core.services.workflow.state
  const event=flow.getEvent(crossChannelEvent)
  assert.equal(event.envelope.source_evidence_id,inbound.evidence_id)
  assert.equal(event.envelope.conversation_id,readerConversation)
  assert.deepEqual(biliReads,['/x/web-interface/nav','/x/web-interface/wbi/view'])
  assert.equal(qqReplies.length,1)
  assert.equal(qqReplies[0].user_id,readerOwner)
  assert.match(qqReplies[0].message[0].data.text,/合成公开视频：来源坐标测试/)
  const bindings=flow.channelActions(crossChannelEvent)
  assert.equal(bindings.length,1)
  const [binding]=bindings
  const receipt=core.services.qq.outbox.get(binding.action_id)
  assert.equal(flow.getDecision(crossChannelEvent).kind,'reply')
  assert.equal(binding.decision_revision,flow.getDecision(crossChannelEvent).revision)
  assert.equal(receipt.status,'confirmed')
  assert.equal(receipt.request_digest,binding.request_digest)
  assert.equal(receipt.source_evidence_id,inbound.evidence_id)
  assert.equal(receipt.target.conversation_id,readerConversation)
  assert.equal(receipt.receipt.source,'server_receipt')
  assert.equal(receipt.receipt.accepted,true)
  assert.equal(receipt.receipt.server_id,'70001')

  mode='cross_channel_member'
  assert.equal((await receive('看看这个视频。',{actor:member,privateChat:true})).accepted,true)
  mode='cross_channel_autonomous'
  const autonomous=core.services.activity.enqueue({platform:'qq',kind:'chat',trigger:'autonomous',human:false,
    target:{target:'owner',conversation_id:readerConversation},idempotency_key:'fixture-autonomous-read-boundary',body:'自主活动试听权限测试。'}).task
  const settled=await core.services.activity.tick({idle:false,platform:'qq',execution:'model'})
  assert.ok(settled.task_ids.includes(autonomous.id))
  assert.equal(settled.status,'completed')
  assert.equal(core.services.activity.get(autonomous.id).metadata.workflow_admission.channel,'activity')
  assert.equal(biliReads.length,2,'ordinary QQ and autonomous QQ without a saved read never reach B站')
  assert.equal(qqReplies.length,1)

  clock+=30_000
  mode='cross_channel_autonomous_read'
  const trusted=core.services.activity.enqueue({platform:'qq',kind:'chat',trigger:'autonomous',human:false,
    target:{target:'owner',conversation_id:readerConversation},idempotency_key:'fixture-autonomous-public-read',body:'找一个潮汐观测主题的公开资料，回到当前会话。'}).task
  const complete=await core.services.activity.tick({idle:false,platform:'qq',execution:'model'})
  await fixture.idle()
  const errors=[...fixture.agents.values()].filter(agent=>agent.error)
  if(errors.length)throw errors.at(-1).error
  assert.equal(complete.status,'completed')
  assert.ok(complete.task_ids.includes(trusted.id))
  assert.deepEqual(guestReads,['/x/web-interface/nav','/x/web-interface/wbi/search/type','/x/web-interface/view','/f/search/res','/x/web-interface/popular','/x/web-interface/wbi/search/type'])
  assert.equal(flow.getEvent(autonomousEvent).envelope.original_task_id,trusted.id)
  assert.equal(flow.getDecision(autonomousEvent).kind,'act')
  const [nativeBinding]=flow.channelActions(autonomousEvent)
  assert.equal(flow.channelActions(autonomousEvent).length,1)
  assert.equal(nativeBinding.decision_revision,flow.getDecision(autonomousEvent).revision)
  const autonomousReceipt=core.services.qq.outbox.get(nativeBinding.action_id)
  assert.equal(autonomousReceipt.request_digest,nativeBinding.request_digest)
  assert.equal(autonomousReceipt.status,'confirmed')
  assert.equal(autonomousReceipt.target.conversation_id,readerConversation)
  assert.equal(autonomousReceipt.receipt.source,'server_receipt')
  assert.equal(autonomousReceipt.receipt.accepted,true)
  assert.equal(autonomousReceipt.receipt.server_id,'70002')
  assert.equal(qqReplies.length,2)
  assert.equal(qqReplies[1].user_id,readerOwner)
  assert.match(qqReplies[1].message[0].data.text,/合成公开视频：来源坐标测试/)
  const beforeUncontrolled=guestReads.length
  clock+=30_000
  mode='cross_channel_uncontrolled'
  core.workflowControls.set({expected_revision:core.workflowControls.value.revision,key:'activity',enabled:false})
  const uncontrolled=core.services.activity.enqueue({platform:'qq',kind:'chat',trigger:'autonomous',human:false,
    target:{target:'owner',conversation_id:readerConversation},idempotency_key:'fixture-autonomous-uncontrolled',body:'停用活动工作流后的测试。'}).task
  const stopped=await core.services.activity.tick({idle:false,platform:'qq',execution:'model'})
  assert.ok(stopped.task_ids.includes(uncontrolled.id))
  assert.equal(stopped.status,'completed')
  const uncontrolledError=[...fixture.agents.values()].find(agent=>agent.error)?.error
  if(uncontrolledError)throw uncontrolledError
  assert.equal(guestReads.length,beforeUncontrolled)
  assert.equal(qqReplies.length,2)
  assert.equal(writes.length,3)
  console.log('PASS QQ owner commands: group/private source, existing access policy, Tieba and Bilibili receipts, group moderation defaults, no replay or cross-authority, owner-change revocation')
  console.log('PASS owner QQ and admitted autonomous QQ → guest public lookup → original QQ native receipt; strict scope, revocation and no guest cookies; offline fixture only')
}finally{
  await core?.close()
  store.close()
  fixture.dispose()
  fs.rmSync(folder,{recursive:true,force:true})
}
