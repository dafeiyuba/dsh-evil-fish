import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {NativeStore} from '../native/store.mjs'
import {NativeOutbox} from '../native/outbox.mjs'
import {NativeTieba} from '../native/tieba.mjs'
const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'tieba-reply-length-')),store=new NativeStore({file:path.join(dir,'data.sqlite'),create:true}),outbox=new NativeOutbox({store}),results=[];let credentials=0,network=0
store.putDocument({id:'settings',type:'settings',value:{enabled:true,memory:{enabled:false}}});store.putDocument({id:'tieba',type:'platform_settings',value:{platform:'tieba',enabled:true,tieba:{permissions:{reply:true,sub_reply:true,images:true}}}})
const provider=new NativeTieba({store,credentials:()=>{throw Error('Synthetic credentials only')},fetcher:()=>{network++;throw Error('No real network')}});provider._credential=async()=>{credentials++;throw Error('Synthetic stop after local validation')}
try{
 for(const [body,target,allowed]of [['好',{},true],['收到',{},true],['操你妈',{},true],['傻逼',{},true],['你妈死了',{},true],['',{},false],[' \n\t',{},false],['',{emotes:['滑稽']},true],['好'.repeat(400),{},true],['好'.repeat(401),{},true],[['前'.repeat(300),'后'.repeat(373)].join('\n\n'),{},true],['好'.repeat(300),{post_id:'2001'},true],['好'.repeat(301),{post_id:'2001'},false]]){
  const draft=outbox.prepare({platform:'tieba',kind:'tieba.reply',target:{bar:'合成吧',thread_id:'1001',...target},body,approval:'authorized',idempotency_key:'length:'+results.length}),lease=outbox.lease(draft.action.id,{authorization:draft.authorization,expected_digest:draft.action.request_digest}),before=credentials,result=await provider.submit(lease.action,{mark_network_started:()=>{throw Error('No send allowed')}});assert.equal(credentials-before,allowed?1:0);assert.equal(result.outcome,allowed?'not_started':'blocked');assert.equal(outbox.get(draft.action.id).body,body,'validation must not pad or rewrite the frozen text');results.push({characters:body.length,sub_reply:!!target.post_id,emotes:!!target.emotes,passed_local_text_validation:allowed})
 }
 const config=store.getDocument('tieba');store.putDocument({id:config.id,type:config.type,expected_revision:config.revision,value:{...config.value,tieba:{...config.value.tieba,expression:{tone_gate_enabled:true}}}})
 const toneCases=[['希望对你有帮助',false],['“希望对你有帮助”是一个收尾示例。',true],['例如 "值得注意的是" 这句话。',true],['「不难看出」是引用的例句。',true],['“希望对你有帮助”是例句。希望对你有帮助。',false],['> 建议您先检查\n上面只是引用。',true]]
 for(const [body,allowed]of toneCases){const draft=outbox.prepare({platform:'tieba',kind:'tieba.reply',target:{bar:'合成吧',thread_id:'1001'},body,approval:'authorized'}),lease=outbox.lease(draft.action.id,{authorization:draft.authorization,expected_digest:draft.action.request_digest}),before=credentials,result=await provider.submit(lease.action,{mark_network_started:()=>{throw Error('No send allowed')}});assert.equal(credentials-before,allowed?1:0,body);assert.equal(result.outcome,allowed?'not_started':'blocked');assert.equal(outbox.get(draft.action.id).body,body)}
 assert.equal(network,0);console.log(JSON.stringify({ok:true,cases:results.length,tone_quote_cases:toneCases.length,nonempty_short_text_allowed:true,long_top_level_reply_allowed:true,empty_text_and_sub_reply_limit_checked:true,frozen_text_not_rewritten:true,real_model_calls:0,real_network_calls:0,real_publications:0,results}))
}finally{provider.close();store.close();fs.rmSync(dir,{recursive:true,force:true})}
