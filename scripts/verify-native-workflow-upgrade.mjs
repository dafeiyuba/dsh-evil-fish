import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {verifyTiebaPublicResume} from './fixtures/native-tieba-public-resume.mjs'

const repo=fileURLToPath(new URL('../',import.meta.url))
const {values:args}=parseArgs({options:{
  'baseline-package':{type:'string'},
  'baseline-ref':{type:'string'},
  'candidate-package':{type:'string'},
  'require-update':{type:'boolean'},
}})
assert.ok(!(args['baseline-package']&&args['baseline-ref']),'choose one baseline package or Git ref')
// Use an actual pre-workflow v3 tree. Shallow/public checkouts can pass the earlier release tarball.
const baselineRef=args['baseline-ref']??'v3.5.61'
const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'companion-workflow-upgrade-'))
const packageName='dsh-companion-unified'
const repository='https://github.com/goj177/'+packageName
const timestamp=Date.parse('2026-01-15T06:30:00Z')
const now=()=>timestamp
const marker='WORKFLOW_UPGRADE_PRIVATE_FIXTURE'
const vaultValue='invalid-test-cookie-'+marker
const peer='910000001'
const accounts={
  tieba:{id:'910000002',ref:'secret-fixture-tieba',auth:{cookie_header:'BDUSS='+vaultValue}},
  qq:{id:'910000006',ref:'secret-fixture-qq',auth:{access_token:'offline-'+vaultValue}},
  bilibili:{id:'910000007',ref:'secret-fixture-bilibili',
    auth:{sessdata:'session-'+vaultValue,bili_jct:'jct-'+vaultValue,buvid3:'uuid-'+vaultValue}},
}
const fixtureText='那次天文台参观改在周末。'+marker
const publication={
  platform:'tieba',kind:'tieba.reply',target:{bar:'测试天文台',thread_id:'910000003',post_id:'910000004'},
  body:'等周末看完月球再回来聊。'+marker,approval:'required',idempotency_key:'workflow-upgrade-fixture-reply',
}
const network=globalThis.fetch
let networkCalls=0
const rejectNetwork=async()=>{
  networkCalls++
  throw new Error('offline upgrade fixture forbids external network')
}
globalThis.fetch=rejectNetwork

function run(command,parameters,{cwd=repo}={}){
  const result=spawnSync(command,parameters,{cwd,encoding:'utf8',maxBuffer:16*1024*1024})
  if(result.error)throw result.error
  assert.equal(result.status,0,result.stderr.trim()||command+' failed')
  return result.stdout
}

function pack(source,destination){
  fs.mkdirSync(destination)
  const result=JSON.parse(run('npm',['pack','--offline','--ignore-scripts','--json','--cache',path.join(root,'npm-cache'),
    '--pack-destination',destination],{cwd:source}))[0]
  assert.equal(result.name,packageName)
  return path.join(destination,result.filename)
}

function installLocalPackage(archive,destination,{clean=false}={}){
  fs.mkdirSync(destination)
  const paths=run('tar',['-tzf',archive]).trim().split('\n')
  for(const entry of paths){
    assert.ok(entry.startsWith('package/')&&!entry.split('/').includes('..'),'unsafe package path')
    if(clean)assert.ok(!/(?:^|\/)(?:\.runtime|\.secrets|memory|backups?|outputs|node_modules)(?:\/|$)|\.(?:db|sqlite[0-9]*|env|zip|tgz)(?:$|-(?:wal|shm|journal)$)/.test(entry),
      'local data included in package: '+entry)
  }
  assert.ok(run('tar',['-tvzf',archive]).trim().split('\n').every(entry=>/^[-d]/.test(entry)),
    'tarball may only contain ordinary files and directories')
  run('tar',['-xzf',archive,'-C',destination])
  const installed=path.join(destination,'package')
  const manifest=JSON.parse(fs.readFileSync(path.join(installed,'package.json'),'utf8'))
  assert.equal(manifest.name,packageName)
  assert.equal(manifest.dsh.bundle.patch,'./bundle.patch.yml')
  const bundle=fs.readFileSync(path.join(installed,manifest.dsh.bundle.patch),'utf8')
  const ids=[...bundle.matchAll(/^\s*(?:-\s*)?id:[\t ]+([^#\s]+)[\t ]*$/gm)].map(match=>match[1])
  assert.deepEqual(ids,['companion-unified'],'update must use the existing DSH entry ID')
  if(clean){
    for(const file of ['bundle.patch.yml','native/bootstrap.mjs','native/core.mjs','native/store.mjs',
      'native/workflow.mjs','native/workflow-events.mjs','native/workflow-host.mjs','native/workflow-store.mjs',
      'native/workflow-mcp.mjs','native/workflow-tool-spec.mjs','native/update-check.mjs']){
      assert.ok(paths.includes('package/'+file),'package omitted '+file)
    }
    for(const entry of paths){
      const file=path.join(destination,entry),stat=fs.lstatSync(file)
      assert.ok(stat.isFile()||stat.isDirectory(),'unexpected package entry: '+entry)
      if(stat.isFile())assert.ok(!fs.readFileSync(file).includes(marker),'synthetic user data included in '+entry)
    }
  }
  // Reuse dependencies already present in the checkout. Installation never contacts a registry.
  fs.symlinkSync(path.join(repo,'node_modules'),path.join(destination,'node_modules'),'dir')
  return {installed,manifest}
}

const load=(installation,module)=>import(pathToFileURL(path.join(installation.installed,'native',module+'.mjs')).href)

async function withCore(installation,scope,callback,{workflow=false}={}){
  const {openNativeInstallation}=await load(installation,'bootstrap')
  const {createNativeCore}=await load(installation,'core')
  fs.mkdirSync(path.join(root,scope,'dsh'),{recursive:true,mode:0o700})
  const current=await openNativeInstallation({
    dsh_home:path.join(root,scope,'dsh'),
    data_home:path.join(root,scope,'companion'),
    runtime_root:path.join(root,scope,'companion-runtime'),
  })
  let core
  try{
    core=createNativeCore({},{
      store:current.store,runtime_root:current.runtime,now,audit_only:true,schedule:false,fetcher:rejectNetwork,
      ...(workflow?{workflow:{enabled:true}}:{}),
    })
    const status=await core.start()
    assert.equal(status.started,true)
    assert.equal(status.audit_only,true)
    assert.equal(status.leader,false)
    assert.equal(status.schema_version,3)
    return await callback({...current,core})
  }finally{
    try{await core?.close()}finally{current.store.close()}
  }
}

async function assertPluginEntry(installation){
  const dshHome=path.join(root,'entry-dsh')
  const environment={DSH_HOME:dshHome,DSH_COMPANION_HOME:path.join(dshHome,'companion')}
  fs.mkdirSync(dshHome,{mode:0o700})
  const originals=Object.fromEntries(Object.keys(environment).map(key=>[key,process.env[key]]))
  Object.assign(process.env,environment)
  try{
    const {apply,name}=await import(pathToFileURL(path.resolve(installation.installed,installation.manifest.main)).href)
    assert.equal(name,'companion-unified')
    const close=await apply({},{auditOnly:true,workflow:{enabled:true}})
    assert.equal(typeof close,'function')
    await close()
  }finally{
    for(const [key,value] of Object.entries(originals)){
      if(value===undefined)delete process.env[key]
      else process.env[key]=value
    }
  }
}

function putSettings(store,id,update){
  const document=store.getDocument(id)
  store.putDocument({id,type:document.type,expected_revision:document.revision,value:update(document.value)})
}

async function seed(legacy,{store,core}){
  const {NativeMemory}=await load(legacy,'memory')
  const {NativeOutbox}=await load(legacy,'outbox')
  const memory=new NativeMemory(store,{now})
  const outbox=new NativeOutbox({store,now})
  const {profiles,learning_loop,secrets}=core.services
  const ownerContext={platform:'harness',session_id:'fixture-owner-session',conversation_id:'local-owner',
    actor_uid:'fixture-owner',owner_authorized:true,visibility:'owner',task_id:'fixture-owner-task'}

  putSettings(store,'settings',value=>({...value,expression:{...value.expression,media_preference:8}}))
  putSettings(store,'tieba',value=>({...value,credential_ref:accounts.tieba.ref,tieba:{...value.tieba,bars:['测试天文台']}}))
  putSettings(store,'qq',value=>({...value,qq:{...value.qq,transport:{...value.qq.transport,credential_ref:accounts.qq.ref},
    conversation:{...value.qq.conversation,split_final_reply:true}}}))
  putSettings(store,'bilibili',value=>({...value,credential_ref:accounts.bilibili.ref,
    bilibili:{...value.bilibili,limits:{...value.bilibili.limits,read_per_round:9}}}))
  profiles.save('main',{name:'离线验收人设',self_ref:'我',owner_address:'主人',body_md:marker,
    expected_revision:profiles.ownProfile('main').revision,reason:'离线升级验收'},ownerContext)
  store.createEntity({id:'fixture-peer',kind:'person',display_name:'模拟熟人',summary:marker})
  store.upsertPlatformIdentity({namespace:'tieba',platform_uid:peer,entity_id:'fixture-peer',role:'person',display_name:'模拟熟人'})
  for(const [platform,account] of Object.entries(accounts)){
    store.upsertPlatformIdentity({namespace:platform,platform_uid:account.id,entity_id:'account-'+platform,
      role:'account',display_name:'模拟绑定账号'})
    secrets.bind(platform).save(account.ref,account.auth)
  }

  const conversation='thread:'+publication.target.thread_id+':'+publication.target.post_id
  const source=memory.recordEvidence({platform:'tieba',conversation_id:conversation,actor_uid:peer,
    actor_entity_id:'fixture-peer',direction:'in',kind:'statement',source_type:'user',visibility:'public',text:fixtureText,
    source_message_id:'fixture-source-id',source_at:now(),source:{kind:'user_statement',explicit:true}})
  const remembered=memory.remember({level:'user',entity_type:'person',subject:'模拟熟人',predicate:'天文台参观时间',
    object:'周末',content:fixtureText,memory_type:'asserted',evidence_ids:[source.id],scope:'global'},
  {platform:'tieba',conversation_id:conversation,actor_uid:peer,actor_entity_id:'fixture-peer',owner_authorized:true})
  assert.equal(remembered.status,'active')
  store.appendJournalEvent({id:'fixture-interaction',event_key:'fixture-interaction',event_type:'interaction',
    platform:'tieba',entity_id:'fixture-peer',actor_uid:peer,conversation_id:conversation,direction:'in',status:'recorded',
    visibility:'public',text:fixtureText,source_at:now(),source_type:'native_fixture',metadata:{evidence_id:source.id}})

  const quote='先接细节是这里的表达习惯。我希望你先回应眼前能核实的一个细节。'
  const lesson=memory.recordEvidence({platform:'harness',conversation_id:'local-owner',actor_uid:ownerContext.actor_uid,
    direction:'in',kind:'message',text:quote,source_message_id:'fixture-lesson',source_at:now(),source_type:'user',
    visibility:'owner',source:{kind:'user',explicit:true,pipeline:'trusted-human-inbound'}})
  const card=learning_loop.create({kind:'phrase',label:'先接细节',meaning:'先回应当前问题中的一个具体细节。',
    cues:['具体','细节'],applies_to:['讨论具体内容'],avoid_in:['只要求固定格式'],example_good:'先接细节，这一段的转折确实突然。',
    example_bad:'任何时候都机械地只说先接细节。',source_quotes:[{evidence_id:lesson.id,quote}],evidence_ids:[lesson.id]},
  {...ownerContext,bound_evidence_ids:[lesson.id]})
  assert.equal(card.item.value.status,'active')

  const prepared=outbox.prepare(publication).action
  const {authorization}=outbox.approve(prepared.id,{expected_digest:prepared.request_digest})
  const {lease_token}=outbox.lease(prepared.id,{authorization,expected_digest:prepared.request_digest})
  outbox.markNetworkStarted(prepared.id,lease_token)
  outbox.finish(prepared.id,{lease_token,outcome:'confirmed',proof:{
    source:'server_receipt',accepted:true,server_id:'910000005',thread_id:publication.target.thread_id,
  }})
  const confirmed=outbox.get(prepared.id)
  assert.equal(confirmed.status,'confirmed')
  assert.equal(confirmed.receipt.server_id,'910000005')
  return {id:prepared.id,cardId:card.item.id,legacyTables:snapshotTables(store)}
}

function snapshotTables(store){
  const tables=store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return Object.fromEntries(tables.map(({name})=>{
    assert.match(name,/^\w+$/)
    return [name,store.db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()]
  }))
}

async function assertUserState(installation,{store,core},fixture){
  assert.deepEqual(snapshotTables(store),fixture.legacyTables,'startup changed existing v3 tables or records')
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,3)
  assert.equal(store.getDocument('learning-loop').value.enabled,true)
  assert.equal(store.getDocument(fixture.cardId).value.status,'active')
  assert.equal(store.getPlatformIdentity('tieba',peer).entity_id,'fixture-peer')
  for(const [platform,account] of Object.entries(accounts)){
    assert.equal(store.getPlatformIdentity(platform,account.id).entity_id,'account-'+platform)
    assert.deepEqual(core.services.secrets.bind(platform)(account.ref),account.auth)
  }
  const {NativeOutbox}=await load(installation,'outbox')
  const outbox=new NativeOutbox({store,now})
  const repeated=outbox.prepare(publication)
  assert.equal(repeated.duplicate,true,'restart lost receipt idempotency')
  assert.equal(repeated.action.id,fixture.id)
  assert.equal(repeated.action.status,'confirmed')
  assert.equal(repeated.action.receipt.server_id,'910000005')
  assert.deepEqual(snapshotTables(store),fixture.legacyTables,'looking up a known confirmed publication should not queue another')
}

async function assertUpdateCheck(legacy,candidate){
  const {NativeUpdateChecker,compareUpdateVersions}=await load(candidate,'update-check')
  const version=candidate.manifest.releaseVersion??candidate.manifest.version
  const oldVersion=legacy.manifest.releaseVersion??legacy.manifest.version,tag='v'+version
  const name=packageName+'-'+version+'.tgz'
  const url=repository+'/releases/download/'+tag+'/'+name
  const fetcher=async(endpoint,options)=>{
    assert.equal(endpoint,'https://api.github.com/repos/goj177/dsh-companion-unified/releases/latest')
    assert.equal(options.credentials,'omit')
    return new Response(JSON.stringify({tag_name:tag,draft:false,prerelease:false,
      assets:[{name,state:'uploaded',browser_download_url:url}]}))
  }
  const checker=new NativeUpdateChecker({current_version:oldVersion,now,fetcher})
  const relation=compareUpdateVersions(version,oldVersion)
  assert.ok(relation>=0,'candidate is older than its test baseline')
  if(args['require-update'])assert.equal(relation,1,'published update must increase the formal package version')
  const result=await checker.check()
  assert.equal(result.status,relation===1?'available':'current')
  assert.equal(result.latest_version,version)
  assert.equal(result.download_url,relation===1?url:null)
  const after=await new NativeUpdateChecker({now,fetcher}).check()
  assert.equal(after.status,'current')
  assert.equal(after.current_version,version)
  assert.equal(after.download_url,null)
  return result.status
}

try{
  let baseline=args['baseline-package']
  if(!baseline){
    assert.equal(spawnSync('git',['rev-parse','--verify','--quiet',baselineRef+'^{commit}'],{cwd:repo}).status,0,
      '缺少本地基线 '+baselineRef+'，请用 --baseline-package 指定已下载的旧版安装包')
    const source=path.join(root,'baseline-source')
    fs.mkdirSync(source)
    const archive=path.join(root,'baseline-source.tar')
    run('git',['archive','--format=tar','--output',archive,baselineRef])
    run('tar',['-xf',archive,'-C',source])
    baseline=pack(source,path.join(root,'baseline-pack'))
  }
  const legacy=installLocalPackage(path.resolve(baseline),path.join(root,'legacy-installed'))
  const fixture=await withCore(legacy,'existing-user',state=>seed(legacy,state))
  const candidateArchive=args['candidate-package']
    ?path.resolve(args['candidate-package'])
    :pack(repo,path.join(root,'candidate-pack'))
  const candidate=installLocalPackage(candidateArchive,path.join(root,'candidate-installed'),{clean:true})
  assert.equal(candidate.manifest.main,legacy.manifest.main)
  assert.equal(candidate.manifest.dsh.bundle.patch,legacy.manifest.dsh.bundle.patch)
  assert.equal(candidate.manifest.engines.dsh,legacy.manifest.engines.dsh)
  if(args['require-update']){
    const versions=[candidate.manifest.releaseVersion,candidate.manifest.version].filter(Boolean)
    assert.ok(versions.some(version=>path.basename(candidateArchive)===packageName+'-'+version+'.tgz'),
      'the verified archive must use the published release name or the native npm pack name')
  }
  const update=await assertUpdateCheck(legacy,candidate)
  await assertPluginEntry(candidate)
  await withCore(candidate,'existing-user',async state=>{
    assert.equal(fs.existsSync(path.join(state.root,'workflow.sqlite')),false,'default upgrade created optional workflow data')
    await assertUserState(candidate,state,fixture)
  })
  let workflowFile,eventId
  await withCore(candidate,'existing-user',async state=>{
    workflowFile=path.join(state.root,'workflow.sqlite')
    const workflow=state.core.services.workflow?.state
    assert.ok(workflow,'opt-in workflow must be wired into the packaged core')
    const envelope={source:'manual',source_key:'offline-upgrade-verification'}
    const recorded=workflow.recordEvent(envelope)
    eventId=recorded.event.id
    assert.equal(recorded.duplicate,false)
    assert.equal(workflow.recordEvent(envelope).duplicate,true)
    assert.equal(workflow.getEvent(eventId).id,eventId)
    await assertUserState(candidate,state,fixture)
  },{workflow:true})
  assert.equal(fs.statSync(workflowFile).mode&0o777,0o600,'workflow state must stay private')
  assert.equal(fs.existsSync(workflowFile+'-wal'),false,'workflow left a SQLite connection open after shutdown')
  const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  const sidecarDigest=digest(workflowFile)
  await withCore(legacy,'existing-user',async state=>{
    await assertUserState(legacy,state,fixture)
    putSettings(state.store,'settings',value=>({...value,expression:{...value.expression,media_preference:6}}))
    fixture.legacyTables=snapshotTables(state.store)
  })
  assert.equal(digest(workflowFile),sidecarDigest,'rollback rewrote workflow data')
  await withCore(candidate,'existing-user',async state=>{
    assert.equal(state.core.services.workflow?.state?.getEvent(eventId)?.id,eventId)
    assert.equal(state.store.getDocument('settings').value.expression.media_preference,6)
    await assertUserState(candidate,state,fixture)
  },{workflow:true})
  await withCore(candidate,'new-user',({root:userRoot,store})=>{
    assert.equal(fs.existsSync(path.join(userRoot,'workflow.sqlite')),false,'clean defaults created optional workflow data')
    for(const table of ['memory_entries','evidence','platform_identities','actions'])
      assert.equal(store.db.prepare('SELECT count(*) n FROM '+table).get().n,0,'fresh package seeded '+table)
    const journal=store.db.prepare('SELECT event_key,source_type,platform,direction,visibility,status,metadata_json FROM journal_events ORDER BY event_key').all()
    const defaults=['appearance','bilibili','qq','tieba','tieba_moderation'].map(id=>({event_key:`optional-module:${id}:1`,
      source_type:'native_optional_module',platform:'harness',direction:'internal',visibility:'owner',status:'recorded',
      metadata:{installed:false,enabled:false,revision:1}}))
    assert.deepEqual(journal.map(({metadata_json,...row})=>({...row,metadata:JSON.parse(metadata_json)})),defaults,
      'fresh package must seed only the private opt-in module defaults')
    assert.equal(store.listDocuments({type:'learning_item'}).length,0)
    assert.deepEqual(store.getDocument('tieba').value.tieba.bars,[])
  })
  await verifyTiebaPublicResume({legacy,candidate,load,withCore,timestamp})
  assert.equal(networkCalls,0)
  console.log(JSON.stringify({ok:true,baseline:legacy.manifest.releaseVersion??legacy.manifest.version,
    candidate:candidate.manifest.releaseVersion??candidate.manifest.version,update,
    package_clean:true,existing_schema_and_records_preserved:true,receipt_idempotency_preserved:true,
    rollback_and_reupgrade:true,clean_install:true,workflow_default_off:true,
    tieba_watermark_seen_ids_and_pending_preserved:true,tieba_replayed_and_owned_notifications_ignored:true,
    tieba_gap_notifications_queued_once:true,tieba_original_pending_processed_once_in_fixture:true,network_calls:networkCalls}))
}finally{
  globalThis.fetch=network
  fs.rmSync(root,{recursive:true,force:true})
}
