import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {NativeActivity} from '../native/activity.mjs'
import {NativeMemory} from '../native/memory.mjs'
import {NativeStore} from '../native/store.mjs'
import {NativeOutbox} from '../native/outbox.mjs'
import {NativeSessionRunner} from '../native/session-runner.mjs'
const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'tieba-incoming-close-')),store=new NativeStore({file:path.join(dir,'data.sqlite'),create:true}),outbox=new NativeOutbox({store}),agent={session:{id:'synthetic-session'}},runner=new NativeSessionRunner({store,workspace_ids:{tieba:'workspace:tieba'},controller:{create(){},prompt(){},get:()=>agent}}),batch='synthetic-batch',originals=[1,2].map(n=>({id:'task:'+n,source_evidence_id:'evidence:'+n,target:{channel:'comment',thread_id:'500',post_id:'600',sub_reply_id:String(300+n),actor_uid:'200'}})),task={session_id:'synthetic-session',batch:{id:batch,platform:'tieba',kind:'activity.incoming',tasks:originals},input_bound:true,user_committed:true,model_started:true,turn:1,tool_calls:new Map()}
runner.pending.set(task.session_id,task)
function prepared(original,{round=batch,recipient='200',mode='go'}={}){
 const target={thread_id:'500',post_id:'600',sub_reply_id:original.target.sub_reply_id,reply_uid:recipient},p=outbox.prepare({platform:'tieba',kind:'tieba.reply',target,body:'合成回帖',approval:'authorized',idempotency_key:'close:'+Math.random()});store.db.prepare("UPDATE actions SET status='queued',metadata_json=? WHERE id=?").run(JSON.stringify({prepared_in:{round_id:round,task_id:round}}),p.action.id)
 return {call:{name:'companion_action',arguments:JSON.stringify({kind:'tieba.reply',mode,target})},value:{status:'queued',action:{id:p.action.id,request_digest:p.action.request_digest}}}
}
try{
 const a=prepared(originals[0]);runner._incomingResult(task,a.call,a.value,false);assert.equal(runner.incomingClosed(agent,{turn:1}),false,'a batch with another unanswered message must stay open')
 for(const options of [{round:'another-batch'},{recipient:'201'},{mode:'dry'}]){const x=prepared(originals[1],options);runner._incomingResult(task,x.call,x.value,false);assert.equal(runner.incomingClosed(agent,{turn:1}),false)}
 const b=prepared(originals[1]);runner._incomingResult(task,b.call,b.value,true);assert.equal(runner.incomingClosed(agent,{turn:1}),false,'failed preparation cannot close a task');runner._incomingResult(task,b.call,b.value,false);assert.equal(runner.incomingClosed(agent,{turn:1}),true);assert.match(task.stop_reason,/回执/)
 task.unknown=true;assert.equal(runner.incomingClosed(agent,{turn:1}),false);task.unknown=false;task.incoming_resolved.delete(originals[1].id)
 const event=store.appendJournalEvent({event_key:'synthetic-skip',event_type:'log',platform:'tieba',direction:'internal',status:'recorded',visibility:'owner',text:'',source_at:Date.now(),source_type:'native_social_participation',metadata:{task_id:batch,session_id:task.session_id,action:'skip',incoming_task_id:originals[1].id,source_evidence_id:originals[1].source_evidence_id}})
 runner._incomingResult(task,{name:'companion_participation',arguments:JSON.stringify({action:'skip'})},{ok:true,journal_id:event.id},false);assert.equal(runner.incomingClosed(agent,{turn:1}),true)
 assert.equal(runner.incomingClosed(agent,{turn:2}),false);task.batch.platform='bilibili';assert.equal(runner.incomingClosed(agent,{turn:1}),false)

 const emitted=[],sdk={createUserMessage:input=>({...input,role:'user'})}
 const repairAgent={status:'running',session:{id:'repair-session'},inject:message=>emitted.push(message),followup(){throw Error('same-turn repair cannot wake another turn')}}
 let missing=['301'],leaseActive=true
 const repairRunner=new NativeSessionRunner({store,workspace_ids:{tieba:'workspace:tieba'},
  controller:{create(){},prompt(){},get:()=>repairAgent,sdk:async()=>sdk},pending_tieba_reply_sources:()=>missing})
 store.putDocument({id:'activity',type:'activity',value:{enabled:true,budget:{max_steps:3}}})
 const arm=(overrides={})=>{
   const repairTask={session_id:repairAgent.session.id,session:repairAgent.session,
     batch:{id:batch,platform:'tieba',kind:'activity.incoming',model:{max_steps:3},
       tasks:originals.map(row=>({...row,metadata:{workflow_admission:{channel:'tieba'}}}))},
     input_bound:true,user_committed:true,model_started:true,turn:3,step:2,tool_calls:new Map(),attempts:new Map(),event_seqs:new Set(),
     controls:{assert_active(){if(!leaseActive)throw Error('expired lease')}},...overrides}
   repairRunner.pending.set(repairTask.session_id,repairTask)
   return repairTask
 }
 const finishText=kind=>repairRunner.onSessionEvent(repairAgent.session,{type:'assistant/message',data:{turn:3,step:2,
   message:{content:[{type:'text',text:'合成模型先结束了'}]},stream:[{chunk:{type:'finish',reason:{kind}}}]}})
 const repair=()=>repairRunner.repairIncomingTurn(repairAgent,{turn:3,signal:new AbortController().signal})
 arm();finishText('stop')
 assert.deepEqual((await Promise.all([repair(),repair()])).sort(),[false,true])
 assert.equal(emitted.length,1)
 assert.equal(emitted[0].source.kind,'plugin:companion-tieba-reply-repair')
 assert.match(emitted[0].content[0].text,/301/)
 assert.doesNotMatch(emitted[0].content[0].text,/302/,'the other source was not selected')
 arm({step:3});finishText('stop');assert.equal(await repair(),false)
 arm();finishText('max-tokens');finishText('stop');assert.equal(await repair(),false)
 arm();finishText('tool-calls');assert.equal(await repair(),false)
 arm();finishText('stop');missing=[];assert.equal(await repair(),false)
 arm();finishText('stop');missing=['301'];leaseActive=false;await assert.rejects(repair(),/expired lease/)
 assert.equal(emitted.length,1)

 const now=()=>Date.parse('2026-10-28T04:30:00Z'),finishStore=new NativeStore({file:path.join(dir,'finish.sqlite'),now,create:true})
 try{
   finishStore.putDocument({id:'activity',type:'activity',value:{enabled:true,batching:{batch_ms:0,human_batch_ms:0,max_batch:5}}})
   const memory=new NativeMemory(finishStore,{now}),finishOutbox=new NativeOutbox({store:finishStore,now})
   const finishRunner=new NativeSessionRunner({store:finishStore,now,workspace_ids:{tieba:'workspace:tieba'},controller:{create(){},prompt(){},get(){},dispose(){}}})
   const activity=new NativeActivity({store:finishStore,now,runner:async(packet,controls)=>{
     const current=activity.freezeWorkflowAdmission(packet,row=>row.target.sub_reply_id==='304'?null:{channel:'tieba',since:now(),thread:null})
     const [preparedSource,replyOnly,readSource]=['301','302','303'].map(id=>current.tasks.find(source=>source.target.sub_reply_id===id))
     assert.equal(current.tasks.length,4)
     const session_id='synthetic-finish-session',sourceTask={session_id,batch:current,controls,attempts:new Map(),model_started:true}
     controls.mark_started()
     controls.record_usage({total_tokens:11})

     const target={thread_id:'500',post_id:'600',sub_reply_id:'301',reply_uid:'200'}
     const draft=finishOutbox.prepare({platform:'tieba',kind:'tieba.reply',target,body:'合成回帖',approval:'authorized'}).action
     finishStore.db.prepare("UPDATE actions SET status='queued',metadata_json=? WHERE id=?").run(JSON.stringify({prepared_in:{round_id:current.id,task_id:current.id}}),draft.id)
     finishRunner._incomingResult(sourceTask,{name:'companion_action',arguments:JSON.stringify({kind:'tieba.reply',mode:'go',target})},
       {status:'queued',action:{id:draft.id,request_digest:draft.request_digest}},false)
     for(const [original,action] of [[replyOnly,'reply'],[readSource,'resume']]){
       const decision=finishStore.appendJournalEvent({event_key:'synthetic-'+action,event_type:'log',platform:'tieba',direction:'internal',status:'recorded',visibility:'owner',text:'',source_at:now(),source_type:'native_social_participation',
         metadata:{task_id:current.id,session_id,action,incoming_task_id:original.id,source_evidence_id:original.source_evidence_id}})
       finishRunner._incomingResult(sourceTask,{name:'companion_participation',arguments:JSON.stringify({action,addressee:'self'})},{ok:true,journal_id:decision.id,action},false)
     }
     return new Promise(resolve=>{sourceTask.resolve=resolve;void finishRunner._finishTurn(sourceTask,{kind:'completed'})})
   }})
   const tasks=['301','302','303','304'].map(sub_reply_id=>{
     const body='合成来信 '+sub_reply_id,conversation_id='thread:500:600'
     const source=memory.recordEvidence({platform:'tieba',conversation_id,actor_uid:'200',direction:'in',kind:'message',text:body,visibility:'public',source_type:'user',source:{kind:'user'},source_message_id:sub_reply_id,source_at:now()})
     return activity.enqueueIncoming({platform:'tieba',kind:'incoming',body,human:true,idempotency_key:sub_reply_id,source_evidence_id:source.id,
       target:{channel:'comment',bar:'合成吧',thread_id:'500',post_id:'600',sub_reply_id,actor_uid:'200',conversation_id}}).task
   })
   const result=await activity.tick({platform:'tieba'})
   assert.equal(result.dispatched,true,result.reason)
   assert.equal(result.status,'unknown',result.reason)
   const finished=tasks.map(row=>activity.get(row.id))
   assert.deepEqual(finished.map(row=>row.status),['completed','unknown','completed','completed'])
   assert.equal(finished[1].metadata.workflow_outcome,'incoming_unresolved')
   assert.match(finished[1].metadata.last_error,/待发稿.*不自动重放/)
   assert.equal(activity.status().budget.total_tokens,11,'one model batch is accounted for once')
   assert.equal((await activity.tick({platform:'tieba'})).dispatched,false,'the unresolved original is not replayed')
   assert.equal(finishStore.db.prepare("SELECT COUNT(*) AS count FROM actions WHERE kind='tieba.reply' AND status='queued'").get().count,1)
 }finally{finishStore.close()}
 console.log('PASS incoming close: genuine preparation and explicit dispositions only; reply intent without a draft stays unknown per original; resolved and legacy siblings complete; no replay or real network')
}finally{store.close();fs.rmSync(dir,{recursive:true,force:true})}
