const decode=value=>{
  if(typeof value!=='string')return ''
  try{return (/%[0-9a-f]{2}/iu.test(value)?decodeURIComponent(value):value).normalize('NFKC').trim().toLowerCase().replace(/吧$/u,'')}catch{return ''}
}

export function excludedLearningBars(store){
  const id=store.getDocument('settings')?.value.platform_document_ids?.tieba??'tieba'
  return new Set((store.getDocument(id)?.value.tieba?.learning?.excluded_bars??[]).map(decode).filter(Boolean))
}

export const learningBarExcluded=(store,bar)=>excludedLearningBars(store).has(decode(bar))

export function tiebaLearningSourceBar(store,row){
  if(row?.platform!=='tieba')return ''
  if(row.source_type==='platform'&&row.direction==='observation')try{
    const source=JSON.parse(row.text).source_context
    if(source?.platform==='tieba'&&source.bar)return decode(source.bar)
  }catch{/* For split snapshots, use the trusted thread location. */}
  let thread=/^thread:([1-9]\d*)(?::|$)/u.exec(row.conversation_id??'')?.[1]
  if(row.ref)try{
    const url=new URL(row.ref)
    if(url.hostname==='tieba.baidu.com'&&/^https?:$/u.test(url.protocol)){
      if(['/f','/f/search/res'].includes(url.pathname)&&url.searchParams.has('kw'))return decode(url.searchParams.get('kw'))
      thread??=/^\/p\/([1-9]\d*)\/?$/u.exec(url.pathname)?.[1]
    }
  }catch{/* Inbound evidence can have no URL. */}
  if(!thread)return ''
  const cached=store.db.prepare("SELECT json_extract(value_json,'$.bar') AS bar FROM cache_entries WHERE key=? AND kind='tieba.thread_forum'").get('tieba.forum:'+thread)
  return decode(cached?.bar)
}

export function learningSourceExcluded(store,row,bars=excludedLearningBars(store),{requireKnown=false}={}){
  if(!bars.size||row?.platform!=='tieba')return false
  const bar=tiebaLearningSourceBar(store,row)
  return bar?bars.has(bar):requireKnown
}

export function learningEvidenceExcluded(store,ids,bars=excludedLearningBars(store)){
  if(!bars.size||!ids?.length)return false
  const load=store.db.prepare('SELECT platform,ref,conversation_id,text,source_type,direction FROM evidence WHERE id=?')
  return ids.some(id=>learningSourceExcluded(store,load.get(id),bars))
}
