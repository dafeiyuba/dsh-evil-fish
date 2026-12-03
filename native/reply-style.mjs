import {maskSpeechText} from './speech-core.mjs'

/* Sentence-boundary handling adapted from lynote-ai/dsh-humanizer,
 * BSD-3-Clause. See legal/lynote-dsh-humanizer-LICENSE.txt. */
function sentenceCount(text){
  const separated=text
    .replace(/([。！？]+)["'”’」』）)\]]*/gu,'$&\n')
    .replace(/[.!?]+["'”’」』)\]]*(?=\s|$)/gu,'$&\n')
    .replace(/…+/gu,'$&\n')
  return separated.split(/\n+/u).filter(part=>/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(part)).length
}

/** Keep only aggregate patterns from recent, owner-approved short replies. */
export function preferredReplyStyleHint(samples,{source='likes'}={}){
  const replies=[]
  for(const sample of (Array.isArray(samples)?samples:[]).slice(0,16)){
    if(typeof sample?.text!=='string'||sample.text.length>200)continue
    const text=maskSpeechText(sample.text).text.replace(/\0+/gu,' ').trim()
    const length=(text.match(/[\p{L}\p{N}]/gu)??[]).length
    if(length>0&&length<=50)replies.push({length,sentences:sentenceCount(text)})
  }
  if(replies.length<4)return ''
  const lengths=replies.map(row=>row.length).sort((a,b)=>a-b),last=lengths.length-1
  const low=lengths[Math.floor(last*.25)],high=lengths[Math.ceil(last*.75)]
  const basis=source==='persona'?'生效人设的短参考句':'主人点赞的同平台短回复'
  const lengthNote=low===high?'遇到相似场景，优先用短句直接接话。':basis+'常见长度约 '+low+'～'+high+' 字。'
  const rhythm=replies.filter(row=>row.sentences===1).length*4>=replies.length*3?'多数一句就说清楚。':''
  return '【主人喜欢的短回复】'+lengthNote+rhythm+'按本轮需要保留关键细节，长短自然变化。'
}
