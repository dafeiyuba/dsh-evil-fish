import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {PassThrough} from 'node:stream'
import {NativeWorkflowMcp} from '../native/workflow-mcp.mjs'
import {validateWorkflowToolSpec,validateWorkflowToolInput,workflowToolSpecDigest} from '../native/workflow-tool-spec.mjs'

const directory=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'oujingjing-generic-mcp-'))
const fakeImage='sha256:'+'a'.repeat(64)
const shape=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const rows=(...items)=>items.map(([label,score,keep])=>({score,label,keep}))
const input=(items,limit=2)=>({rows:items,context:null,limit})
function summarize({rows,limit,context}){
  const kept=rows.filter(item=>item.keep)
  return {labels:kept.slice(0,limit).map(item=>item.label),total:kept.reduce((sum,item)=>sum+item.score,0),
    truncated:kept.length>limit,context}
}
const firstInput=input(rows(['甲',2.5,true],['乙',8,false],['丙',3,true]))
const secondInput=input(rows(['另一个',1,true],['保留',4.5,true],['末尾',2,true]),1)
const proposal={
  name:'summarize_public_values',description:'统计合成公开表格中的指定条目。',
  inputSchema:shape({rows:{type:'array',minItems:1,maxItems:12,items:shape({
    label:{type:'string',minLength:1,maxLength:30},score:{type:'number',minimum:0,maximum:100},keep:{type:'boolean'},
  })},context:{type:'null'},limit:{type:'integer',minimum:1,maximum:10}}),
  outputSchema:shape({labels:{type:'array',items:{type:'string'}},total:{type:'number'},truncated:{type:'boolean'},context:{type:'null'}}),
  fixtures:[firstInput,secondInput].map(value=>({input:value,expected:summarize(value)})),
}
const spec=validateWorkflowToolSpec(proposal)
const unseen=input(rows(['测试',5.25,true],['忽略',42,false],['另一个样例',8,true]),1)
const tool={name:spec.name,description:spec.description,inputSchema:proposal.inputSchema,outputSchema:proposal.outputSchema}
const protocolVersion='2025-11-25'
const trace=[],requests=[]
const behavior={listed:'valid',invalid:'tool',content:'both',fixtureMismatch:false}

const source=`import {createInterface} from 'node:readline'
const reflectTool=${JSON.stringify(tool)}
const summarize=${summarize.toString()}
function accepted(input){
  return input!==null&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===3&&
    input.context===null&&Number.isSafeInteger(input.limit)&&input.limit>=1&&input.limit<=10&&
    Array.isArray(input.rows)&&input.rows.length>=1&&input.rows.length<=12&&
    input.rows.every(row=>row&&Object.keys(row).length===3&&typeof row.label==='string'&&
      row.label.length>=1&&row.label.length<=30&&Number.isFinite(row.score)&&row.score>=0&&
      row.score<=100&&typeof row.keep==='boolean')
}
for await (const line of createInterface({input:process.stdin})){
  const request=JSON.parse(line)
  if(!Object.hasOwn(request,'id'))continue
  let result
  if(request.method==='initialize')result={protocolVersion:'${protocolVersion}',capabilities:{tools:{}},serverInfo:{name:'synthetic-summary',version:'1'}}
  if(request.method==='tools/list')result={tools:[reflectTool]}
  if(request.method==='tools/call'){
    if(request.params?.name!==reflectTool.name||!accepted(request.params.arguments)){
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32602,message:'Invalid input'}})+'\\n')
      continue
    }
    const value=summarize(request.params.arguments)
    result={structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]}
  }
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n')
}`

function spawnProcess(command,args,options){
  const child=new EventEmitter()
  child.stdin=new PassThrough()
  child.stdout=new PassThrough()
  child.stderr=new PassThrough()
  child.kill=signal=>{assert.equal(signal,'SIGKILL');queueMicrotask(()=>child.emit('close',null));return true}
  trace.push({command,args,options})
  const verb=args[2]
  if(verb!=='start'){
    queueMicrotask(()=>{
      if(verb==='image')child.stdout.write(JSON.stringify({id:args.at(-1),volumes:null}))
      if(verb==='create')child.stdout.write('b'.repeat(64))
      child.emit('close',0)
    })
    return child
  }
  child.stdin.on('data',chunk=>{
    const message=JSON.parse(chunk.toString())
    requests.push(message)
    if(message.method==='notifications/initialized')return
    let result,rpcError
    if(message.method==='initialize')result={protocolVersion,capabilities:{tools:{}},serverInfo:{name:'generic-fixture',version:'1'}}
    if(message.method==='tools/list'){
      result={tools:[tool]}
      if(behavior.listed==='extra')result.tools.push({...tool,name:'unsolicited'})
      if(behavior.listed==='paging')result.nextCursor='extra'
      if(behavior.listed==='schema')result.tools=[{...tool,outputSchema:shape({total:{type:'number'}})}]
    }
    if(message.method==='tools/call'){
      assert.equal(message.params.name,tool.name)
      let selected
      try{selected=validateWorkflowToolInput(spec,message.params.arguments)}catch{
        if(behavior.invalid==='rpc')rpcError={code:-32602,message:'Invalid synthetic input'}
        else if(behavior.invalid==='tool')result={isError:true,content:[{type:'text',text:'Invalid synthetic input'}]}
      }
      if(!result&&!rpcError){
        const value=summarize(selected??firstInput)
        if(behavior.fixtureMismatch)value.total+=1
        if(behavior.content==='wrong_type')value.total='untyped'
        result={structuredContent:value}
        if(behavior.content==='both')result.content=[{type:'text',text:JSON.stringify(value)}]
        if(behavior.content==='inconsistent')result.content=[{type:'text',text:JSON.stringify({...value,total:-1})}]
        if(behavior.content==='image')result.content=[{type:'image',data:'not accepted'}]
        if(behavior.content==='extra_field')result.structuredContent={...value,unbound:true}
      }
    }
    const messageBody=rpcError?{error:rpcError}:{result}
    child.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,...messageBody})+'\n')
  })
  return child
}

const fake=overrides=>new NativeWorkflowMcp({artifactDirectory:path.join(directory,'fake'),
  docker:'/opt/test/docker',image:fakeImage,spawnProcess,timeoutMs:300,cleanupTimeoutMs:300,...overrides})
const clone=structuredClone
const rejected=mutate=>{
  const bad=clone(proposal)
  mutate(bad)
  assert.throws(()=>validateWorkflowToolSpec(bad),{code:'mcp_spec_invalid'})
}

try{
  assert.deepEqual(validateWorkflowToolSpec(spec),spec)
  assert.deepEqual(validateWorkflowToolInput(spec,unseen),unseen)
  assert.equal(workflowToolSpecDigest(spec),workflowToolSpecDigest({...proposal,outputSchema:{...proposal.outputSchema,
    required:[...proposal.outputSchema.required].reverse()}}))
  rejected(value=>{value.name='compare_thread_text'})
  rejected(value=>{value.capabilities={network:true}})
  rejected(value=>{value.inputSchema.type='array'})
  rejected(value=>{value.outputSchema.additionalProperties=true})
  rejected(value=>{value.inputSchema.properties.rows.items.properties.label.pattern='.*'})
  rejected(value=>{value.inputSchema.properties.rows.maxItems=400})
  rejected(value=>{value.inputSchema.properties.rows.minItems=13})
  rejected(value=>{value.inputSchema.properties.rows.items.properties.label={type:'string',enum:['extras prohibited']}})
  rejected(value=>{value.inputSchema.properties.rows.items.properties=JSON.parse('{"__proto__":{"type":"null"}}')})
  rejected(value=>{value.inputSchema.required.push('nonexistent')})
  rejected(value=>{value.fixtures=[value.fixtures[0],value.fixtures[0]]})
  rejected(value=>{value.fixtures[1].expected=value.fixtures[0].expected})
  rejected(value=>{value.fixtures[1].expected.total='not a number'})
  rejected(value=>{value.fixtures[0].input.rows[0].score=NaN})
  rejected(value=>{value.fixtures[0].input.rows[0].label='过'.repeat(31)})
  rejected(value=>{value.inputSchema.properties.rows.items=value.inputSchema})
  const hostile=JSON.parse(JSON.stringify(unseen))
  hostile.rows[0]=JSON.parse('{"label":"synthetic","score":1,"keep":true,"__proto__":null}')
  assert.throws(()=>validateWorkflowToolInput(spec,hostile),{code:'mcp_input_invalid'})
  assert.throws(()=>validateWorkflowToolInput(spec,{...unseen,limit:1.5}),{code:'mcp_input_invalid'})
  assert.throws(()=>validateWorkflowToolInput(spec,{...unseen,context:false}),{code:'mcp_input_invalid'})
  assert.throws(()=>validateWorkflowToolInput(spec,{...unseen,rows:[new (class Record {})()]}),{code:'mcp_input_invalid'})

  const mcp=fake()
  const {digest}=await mcp.stage({taskId:'generic-synthetic',source})
  await assert.rejects(mcp.call({digest,spec,input:unseen}),{code:'mcp_artifact_unverified'})
  assert.equal(trace.length,0)
  assert.deepEqual(await mcp.preflight(),{available:true})
  assert.deepEqual(trace.map(item=>item.args[2]),['image'],'preflight inspects the local image without creating a container')
  const abort=new AbortController()
  abort.abort()
  await assert.rejects(mcp.preflight({signal:abort.signal}),{code:'mcp_cancelled'})
  for(const listed of ['extra','paging','schema']){
    behavior.listed=listed
    await assert.rejects(mcp.verify({digest,spec}),{code:'mcp_protocol_invalid'})
  }
  behavior.listed='valid'
  behavior.invalid='accepted'
  await assert.rejects(mcp.verify({digest,spec}),{code:'mcp_protocol_invalid'})
  behavior.invalid='rpc'
  behavior.fixtureMismatch=true
  await assert.rejects(mcp.verify({digest,spec}),{code:'mcp_result_invalid'})
  behavior.fixtureMismatch=false
  const receipt=await mcp.verify({digest,spec})
  assert.deepEqual(receipt,{digest,tool:spec.name,fixtures:spec.fixtures.length+1,spec_digest:workflowToolSpecDigest(spec)})
  const create=trace.find(item=>item.args[2]==='create')
  for(const flag of ['--pull=never','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges=true',
    '--user=65534:65534','--memory=128m','--permission','--allow-fs-read=/artifact/server.mjs'])assert.ok(create.args.includes(flag),flag)
  assert.equal(create.args.filter(arg=>arg.startsWith('--mount=')).length,1)
  assert.ok(requests.some(row=>row.params?.arguments?.unexpected_workflow_field===null),'the host tests an undeclared JSON property')
  assert.deepEqual(await fake().call({digest,spec,input:unseen}),summarize(unseen),'a verified exact contract survives reopening')
  const changed=clone(spec)
  changed.fixtures[0].expected.total+=1
  assert.notEqual(workflowToolSpecDigest(changed),receipt.spec_digest)
  const count=trace.length
  await assert.rejects(mcp.call({digest,spec:changed,input:unseen}),{code:'mcp_artifact_unverified'})
  await assert.rejects(mcp.call({digest,before:'a',after:'b'}),{code:'mcp_artifact_unverified'})
  await assert.rejects(fake({image:'sha256:'+'e'.repeat(64)}).call({digest,spec,input:unseen}),{code:'mcp_artifact_unverified'})
  await assert.rejects(mcp.call({digest,spec,input:{...unseen,extra:'unbound'}}),{code:'mcp_input_invalid'})
  assert.equal(trace.length,count,'changed contracts and malformed live data never touch Docker')
  for(const content of ['wrong_type','extra_field','inconsistent','image']){
    behavior.content=content
    await assert.rejects(mcp.call({digest,spec,input:unseen}),{code:content==='image'?'mcp_protocol_invalid':'mcp_result_invalid'})
  }
  assert.equal(trace.filter(item=>item.args[2]==='create').length,trace.filter(item=>item.args[2]==='rm').length)

  const dockerOptions={docker:process.env.NATIVE_WORKFLOW_SDK_DOCKER,image:process.env.NATIVE_WORKFLOW_SDK_IMAGE,
    socket:process.env.NATIVE_WORKFLOW_SDK_SOCKET}
  const realDocker=Object.values(dockerOptions).some(Boolean)
  if(realDocker){
    assert.ok(Object.values(dockerOptions).every(Boolean),'real proof requires a bound local Docker executable, pinned image and socket')
    const real=new NativeWorkflowMcp({artifactDirectory:path.join(directory,'real'),...dockerOptions})
    assert.deepEqual(await real.preflight(),{available:true})
    const staged=await real.stage({taskId:'generic-docker-fixture',source})
    assert.deepEqual(await real.verify({digest:staged.digest,spec}),receipt)
    assert.deepEqual(await real.call({digest:staged.digest,spec,input:unseen}),summarize(unseen))
  }
  console.log(JSON.stringify({ok:true,sandbox:realDocker?'docker':'mock',tool:spec.name,verifiedFixtures:receipt.fixtures,
    fullContractReceipt:true,legacyReceiptSeparate:true,outputCheckedOnEveryCall:true,externalNetworkCalls:0}))
}finally{
  fs.rmSync(directory,{recursive:true,force:true})
}
