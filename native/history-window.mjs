export function historyStart(store){
  return store.getDocument('settings')?.value.memory?.visible_since??0
}

export function inHistoryWindow(at,since){
  return !since||Number.isSafeInteger(at)&&at>=since
}

export function cutoffSessionMessages(agent,messages,since,{public_tieba=false,request_id}={}){
  const mirror=message=>message.source?.kind==='plugin:companion-platform-window'
  if(public_tieba)messages=messages.filter(message=>!mirror(message)||message.source.public_activity===true)
  if(!since)return messages
  let events=[]
  if(since)try{events=agent?.session?.snapshotEvents?.(agent.session.inheritedEventCount??0)??[]}catch{/* Unknown old messages are omitted. */}
  const timestamps=new Map()
  for(const event of events){
    if(!['user/message','assistant/message','tool/result'].includes(event.type))continue
    const message=event.data?.message??event.data
    if(message?.id&&Number.isSafeInteger(event.time))timestamps.set(message.id,event.time)
    if(message?.toolCallId&&Number.isSafeInteger(event.time))timestamps.set(message.toolCallId,event.time)
  }
  // Keep the current request and its tool exchange even before they are flushed.
  const derived=message=>/compact|summary/u.test(message.source?.kind??'')
  const injected=message=>['companion-memory','plugin:companion-memory','runtime-context','time-context','skill-catalog'].includes(message.source?.kind)
  const at=message=>mirror(message)?message.source.activity_source_at:timestamps.get(message.id??message.toolCallId)
  const direct=message=>message.role==='user'&&!derived(message)&&!mirror(message)&&!injected(message)
  const current=messages.findLastIndex(message=>direct(message)&&(!request_id||message.source?.request_id===request_id))
  const start=messages.findIndex(message=>message.role==='user'&&!derived(message)&&inHistoryWindow(at(message),since))
  if(current<0)return messages.filter(message=>message.role==='system'||message.role==='developer')
  return messages.filter((message,index)=>{
    if(derived(message))return false
    if(message.role==='system')return true
    if(message.role==='developer')return message.source?.kind!=='tool-registry'||index>=current
    if(current>=0&&index>=current&&!mirror(message))return true
    if(injected(message))return index===current-1&&message.source?.kind==='plugin:companion-memory'
    return start>=0&&index>=start&&inHistoryWindow(at(message),since)
  })
}

export function cutoffIncomingHistory(value,since){
  if(!since)return value
  const keep=row=>inHistoryWindow(row?.source_at??row?.at,since)
  const context={...value}
  const peer=value=>{
    const rows=value.recent_public_dialogue?.filter(keep)??[]
    const pending=keep(value.pending_topic)?value.pending_topic:undefined
    if(!rows.length&&!pending)return undefined
    return {uid:value.uid,recent_public_dialogue:rows,...(pending?{pending_topic:pending}:{}),
      ...(value.mention_text?{mention_text:value.mention_text}:{}),...(value.public_name?{public_name:value.public_name}:{})}
  }
  for(const key of ['quoted_context','nearby_context','thread_context','parent_floor','peer_context','mentioned_people','shared_events','stance_continuity','background_images','previous_self_reply'])delete context[key]
  if(!keep(context.relationship))delete context.relationship
  for(const key of ['quoted_context','nearby_context']){
    const rows=value[key]?.records?.filter(keep)??[]
    if(rows.length)context[key]={records:rows}
    else if(keep(value[key]))context[key]=value[key]
  }
  if(keep(value.thread_context?.topic))context.thread_context=value.thread_context
  if(keep(value.parent_floor))context.parent_floor=value.parent_floor
  if(value.peer_context){const history=peer(value.peer_context);if(history)context.peer_context=history}
  if(Array.isArray(value.mentioned_people))context.mentioned_people=value.mentioned_people.map(peer).filter(Boolean)
  if(Array.isArray(value.shared_events))context.shared_events=value.shared_events.map(event=>({...event,facts:event.facts.filter(keep)})).filter(event=>event.facts.length)
  return context
}
