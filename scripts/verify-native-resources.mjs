import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {mock} from 'node:test'
import {NativeStore} from '../native/store.mjs'
import {NativeResources} from '../native/resources.mjs'
const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'native-resources-'));let store,resources,other
try{
  store=new NativeStore({file:path.join(root,'data','companion.sqlite'),create:true})
  resources=new NativeResources({store,runtime_root:path.join(root,'runtime')})
  assert.equal(resources.qq_cache_state,'unbound')
  const bindings=path.join(root,'runtime','bindings'),cache=path.join(root,'qq-cache');fs.mkdirSync(bindings,{mode:0o700});fs.mkdirSync(cache,{mode:0o700})
  const bindingFile=path.join(bindings,'qq-media.json'),binding={schema_id:'companion.qq_image_cache_binding',schema_version:2,bridge_url:'ws://127.0.0.1:3001',roots:[{cache_root:cache,bridge_root:'/known/Pic'},{cache_root:cache,bridge_root:'/known/Emoji'}]}
  fs.writeFileSync(bindingFile,JSON.stringify(binding),{mode:0o600});fs.writeFileSync(path.join(cache,'sample.png'),Buffer.from([137,80,78,71]),{mode:0o600})
  store.putDocument({id:'qq',type:'platform_settings',value:{platform:'qq',enabled:true,qq:{transport:{mode:'forward',url:binding.bridge_url}}}})
  const cacheResources=new NativeResources({store,runtime_root:path.join(root,'runtime')});assert.equal(cacheResources.qq_cache_state,'bound')
  assert.equal(cacheResources.qqBridgeCacheReader({bridge_file:'/known/Pic/sample.png',kind:'image',max_bytes:1024}).bytes.length,4)
  assert.equal(cacheResources.qqBridgeCacheReader({bridge_file:'/known/Emoji/sample.png',kind:'image',max_bytes:1024}).bytes.length,4)
  assert.throws(()=>cacheResources.qqBridgeCacheReader({bridge_file:'/known/private/sample.png',kind:'image',max_bytes:1024}),/目录内/)
  const qq=store.getDocument('qq');store.putDocument({id:'qq',type:'platform_settings',expected_revision:qq.revision,value:{...qq.value,qq:{transport:{mode:'forward',url:'ws://127.0.0.1:3002'}}}})
  assert.throws(()=>cacheResources.qqBridgeCacheReader({bridge_file:'/known/Pic/sample.png',kind:'image',max_bytes:1024}),/不一致/)
  fs.chmodSync(bindingFile,0o644);const invalidResources=new NativeResources({store,runtime_root:path.join(root,'runtime')});assert.equal(invalidResources.qq_cache_state,'invalid');assert.equal(invalidResources.qqBridgeCacheReader,undefined)
  cacheResources.close();invalidResources.close();fs.rmSync(bindingFile)
  assert.throws(()=>new NativeResources({store,runtime_root:path.dirname(store.file)}),/独立/)
  assert.throws(()=>new NativeResources({store,runtime_root:root}),/独立/)
  const workspace=resources.workspace('workspace-qq')
  assert.equal(workspace,resources.workspace('workspace-qq'));assert.equal(fs.statSync(workspace).mode&0o777,0o700)
  assert.ok(resources.workspace('../../outside').startsWith(path.dirname(store.file)+'/workspaces/'))
  assert.throws(()=>resources.workspace('bad\0id'),/标识/)
  const linked=path.join(path.dirname(store.file),'workspaces',createHash('sha256').update('linked').digest('hex'))
  fs.symlinkSync(root,linked);assert.throws(()=>resources.workspace('linked'),/链接/);fs.unlinkSync(linked)
  resources.registerProcess();assert.throws(()=>resources.assertQuiescent(),/仍有Harness/)
  other=new NativeResources({store,runtime_root:path.join(root,'runtime')});other.registerProcess();resources.close();assert.throws(()=>resources.assertQuiescent(),/仍有Harness/)
  other.close();assert.equal(resources.assertQuiescent(),true)

  const heartbeatRoot=path.join(root,'heartbeat-runtime')
  let clock=Date.now(),tick,writeFailure=true
  const heartbeat=new NativeResources({store,runtime_root:heartbeatRoot,now:()=>clock})
  const heartbeatDir=path.join(heartbeatRoot,'processes',createHash('sha256').update(path.dirname(store.file)).digest('hex'))
  const writeFile=fs.writeFileSync
  const writing=mock.method(fs,'writeFileSync',(file,data,options)=>{
    if(writeFailure&&typeof file==='string'&&path.dirname(file)===heartbeatDir&&file.endsWith('.tmp')){
      writeFile(file,'{',options)
      throw Object.assign(new Error('synthetic full disk'),{code:'ENOSPC',syscall:'open'})
    }
    return writeFile(file,data,options)
  })
  const interval=mock.method(globalThis,'setInterval',(callback,intervalMs)=>{
    assert.equal(intervalMs,10000)
    tick=callback
    return setTimeout(()=>{},120000).unref()
  })
  try{
    assert.throws(()=>heartbeat.registerProcess(),{code:'ENOSPC'})
    assert.equal(heartbeat.process_file,null)
    assert.equal(tick,undefined)
    assert.deepEqual(fs.readdirSync(heartbeatDir),[])
    writeFailure=false
    heartbeat.registerProcess()
    const file=heartbeat.process_file,original=fs.readFileSync(file,'utf8')
    assert.equal(JSON.parse(original).updated_at,clock)
    clock+=10000
    writeFailure=true
    assert.doesNotThrow(tick)
    assert.equal(fs.readFileSync(file,'utf8'),original)
    assert.equal(fs.existsSync(file+'.tmp'),false)
    assert.ok(heartbeat.isRegisteredProcessActive({pid:process.pid,token:heartbeat.process_id}))
    assert.throws(()=>heartbeat.assertQuiescent(),/仍有Harness/)
    clock+=10000
    writeFailure=false
    tick()
    assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).updated_at,clock)
    heartbeat.close()
    tick()
    assert.deepEqual(fs.readdirSync(heartbeatDir),[])
    assert.equal(heartbeat.assertQuiescent(),true)
  }finally{heartbeat.close();interval.mock.restore();writing.mock.restore()}

  const image=await resources.cardRenderer({text:'虚构内容：1.5、-1。\n保留数字、中文和 😂。',footer:'测试'})
  assert.ok(image.bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
  await assert.rejects(()=>resources.cardRenderer({text:'行\n'.repeat(10000)}),/过长/)
  await assert.rejects(()=>resources.transcribe({bytes:Buffer.alloc(0)}),/无效/)
  await assert.rejects(()=>resources.resourceRunner({operation:'shell',command:'arbitrary'}),/未开放/)
  assert.equal(fs.readdirSync(path.dirname(store.file)).some(name=>['bili-ai','tieba-duty','shared','.dsh-meow'].includes(name)),false)
  console.log('PASS native resources: managed workspaces, safe process restore locks, heartbeat write-failure containment and recovery, bounded cards, closed media operations')
}finally{other?.close();resources?.close();store?.close();fs.rmSync(root,{recursive:true,force:true})}
