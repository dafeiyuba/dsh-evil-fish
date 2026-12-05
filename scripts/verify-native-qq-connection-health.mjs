import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {NativeStore} from '../native/store.mjs'
import {NativeMemoryRuntime} from '../native/memory-runtime.mjs'
import {NativeQQ} from '../native/qq.mjs'
import {NativeQQTransport} from '../native/qq-transport.mjs'

const root=mkdtempSync(join(realpathSync(tmpdir()),'qq-link-health-'))
const store=new NativeStore({file:join(root,'companion.sqlite'),create:true})
const calls=[],checks=[]
const account='90001',peer='90002'
let online=false,identityPromise=null,statusPromise=null
const bridge={
  connected:false,
  flip(connected){this.connected=connected;this.onStatus(connected)},
  async start(){this.flip(true)},
  async stop(){this.flip(false)},
  async accountOnline(){checks.push('status');return statusPromise??online},
  async call(operation,params,{mark_started}={}){
    calls.push(operation)
    if(operation==='get_login_info'){
      if(identityPromise)await identityPromise
      return {status:'ok',retcode:0,data:{user_id:account}}
    }
    assert.equal(operation,'send_private_msg')
    assert.equal(params.user_id,peer)
    await mark_started()
    return {status:'ok',retcode:0,data:{message_id:'701'}}
  },
}
const sessions={async create(){},async resume(){},async prompt(){}}
const qq=new NativeQQ({store,session_controller:sessions,memory_runtime:new NativeMemoryRuntime({store}),connection_factory:()=>bridge})
const signal=online=>bridge.onMeta({post_type:'meta_event',meta_event_type:'heartbeat',status:{online},self_id:account})
const turn=()=>new Promise(resolve=>setImmediate(resolve))

try{
  store.putDocument({id:'settings',type:'settings',value:{enabled:true,memory:{enabled:true}}})
  store.putDocument({id:'qq',type:'platform_settings',value:{platform:'qq',enabled:true,qq:{
    transport:{mode:'forward',url:'ws://fixture.invalid',napcat_login_url:'http://127.0.0.1:6099'},
    access:{dm_policy:'allowlist',allowed_private_uids:[peer]},conversation:{workspace_id:'workspace:main'},
  }}})
  await qq.start()
  assert.deepEqual(calls,['get_login_info'],'ready hook and startup share the identity check')
  assert.deepEqual(checks,['status'])
  assert.equal(qq.status().transport_connected,true)
  assert.equal(qq.status().connected,false)
  assert.equal(qq.status().login_state,'account_offline')
  const expired=await qq.login({operation:'poll',provider:'onebot',login_id:'observation-from-old-host'})
  assert.equal(expired.status,'check_ended')
  assert.doesNotMatch(expired.message,/过期|扫码/)
  const waiting=await qq.login({operation:'start',provider:'onebot'})
  assert.equal(waiting.status,'waiting')
  assert.match(waiting.message,/QQ 账号已离线/)
  assert.equal(waiting.login_page,'http://127.0.0.1:6099/')

  const target={conversation_id:'private:'+peer,origin:'reply',segments:[{type:'text',text:'合成待发'}]}
  const {action:queued}=qq.outbox.prepare({platform:'qq',kind:'qq.send',target,body:'合成待发',
    idempotency_key:'known-unsent',approval:'authorized'})
  const {action:uncertain,authorization}=qq.outbox.prepare({platform:'qq',kind:'qq.send',target,body:'合成待核对',
    idempotency_key:'already-started',approval:'authorized'})
  const lease=qq.outbox.lease(uncertain.id,{authorization,expected_digest:uncertain.request_digest})
  qq.outbox.markNetworkStarted(uncertain.id,lease.lease_token)
  qq.outbox.finish(uncertain.id,{lease_token:lease.lease_token,outcome:'unknown'})
  await qq.flush()
  assert.deepEqual(calls,['get_login_info'],'an explicitly offline account leaves the queued draft untouched')
  assert.equal(qq.outbox.get(queued.id).status,'queued')

  const recovered=Promise.withResolvers()
  identityPromise=recovered.promise
  online=true
  const during=signal(true)
  await turn()
  assert.equal(qq.status().transport_connected,true)
  assert.equal(qq.status().login_state,'connecting','recovery requires the live account to be verified again')
  await qq.flush()
  assert.deepEqual(calls,['get_login_info','get_login_info'],'no old worker sends while account verification is pending')
  identityPromise=null;recovered.resolve()
  await during
  assert.equal(qq.status().login_state,'ready')
  assert.equal(qq.status().connected,true)
  assert.equal(qq.outbox.get(queued.id).status,'confirmed')
  assert.equal(qq.outbox.get(uncertain.id).status,'unknown')
  assert.equal(calls.filter(name=>name==='send_private_msg').length,1)
  assert.equal((await qq.login({operation:'poll',provider:'onebot',login_id:'observation-from-old-host'})).status,'confirmed')

  bridge.flip(false)
  assert.equal(qq.status().transport_connected,false)
  assert.equal(qq.status().login_state,'connecting','loss of socket is not evidence of a QQ account logout')
  const stale=Promise.withResolvers()
  statusPromise=stale.promise
  bridge.flip(true)
  await turn()
  const oldLink=qq.connectionState,oldCheck=oldLink.check
  assert.ok(oldCheck)
  bridge.flip(false)
  statusPromise=null
  bridge.flip(true)
  await qq.connectionState.check
  assert.equal(qq.status().login_state,'ready')
  stale.resolve(false)
  await oldCheck
  assert.equal(qq.status().login_state,'ready','late prior-link offline result cannot overwrite the current account check')
  await qq.flush()
  assert.equal(calls.filter(name=>name==='send_private_msg').length,1,'reconnecting preserves the terminal receipt and never repeats it')

  qq.officialLogin.poll=async()=>({status:'expired'})
  assert.equal((await qq.login({operation:'poll',provider:'official',login_id:'official-fixture'})).status,'expired','official QR expiration retains its semantics')

  const transport=new NativeQQTransport({mode:'forward',url:'invalid-fixture-url',log:()=>{}})
  let retried=0
  transport.scheduleForwardRetry=()=>{retried++}
  transport.socket={readyState:1}
  transport.connectForwardOnce()
  assert.equal(retried,0,'a concurrent forward retry cannot replace an active socket')
  transport.socket=undefined
  transport.connectForwardOnce()
  assert.equal(retried,1,'an actual handshake construction failure remains eligible for the existing retry path')
  transport.stopping=true
  transport.connectForwardOnce()
  assert.equal(retried,1,'a stopped owner cannot start another retry')
  transport.call=async(operation,params,options)=>{
    assert.deepEqual([operation,params,options],['get_status',{},{timeout_ms:3000}])
    return {status:'ok',retcode:0,data:{online:false}}
  }
  assert.equal(await transport.accountOnline(),false)

  const ladder=new NativeQQTransport({mode:'forward',url:'invalid-fixture-url',reconnectMaxAttempts:2,log:()=>{}})
  const timeout=setTimeout,clear=clearTimeout,timers=[]
  let ladderDials=0
  ladder.connectForwardOnce=()=>{ladderDials++}
  globalThis.setTimeout=(callback,delay)=>{
    const timer={delay,active:true,unref(){return this},fire(){assert.ok(this.active);this.active=false;callback()}}
    timers.push(timer)
    return timer
  }
  globalThis.clearTimeout=timer=>{timer.active=false}
  try{
    ladder.scheduleForwardRetry()
    ladder.scheduleForwardRetry()
    assert.deepEqual(timers.map(timer=>timer.delay),[2000],'a scheduled reconnect is single-flight')
    timers[0].fire()
    ladder.scheduleForwardRetry()
    timers[1].fire()
    ladder.scheduleForwardRetry()
    ladder.start()
    assert.deepEqual(timers.map(timer=>timer.delay),[2000,5000,15000],'existing ladder gives way to bounded self-healing')
    assert.equal(ladderDials,2,'explicit start does not duplicate a pending self-heal dial')
    timers[2].fire()
    assert.equal(ladderDials,3,'the slow tier attempts reconnection when its time comes')
    ladder.scheduleForwardRetry()
    await ladder.stop()
    assert.equal(timers[3].active,false,'stop clears the old owner’s pending reconnect')
  }finally{globalThis.setTimeout=timeout;globalThis.clearTimeout=clear}

  console.log('PASS QQ link health: offline account vs disconnected bridge, safe local polling, fresh identity and same-draft resume, guarded duplicate connects, no external network')
}finally{
  await qq.stop()
  store.close()
  rmSync(root,{recursive:true,force:true})
}
