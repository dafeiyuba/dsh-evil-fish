import {redactText} from './memory-rules.mjs'
import {maskSpeechText} from './speech-core.mjs'

const week=7*86400000
const splitter=new Intl.Segmenter('zh',{granularity:'word'})
const generic=new Set('上次 昨天 昨晚 前天 刚才 前面 之前 以前 那件 那个 这件 这个 接着 继续 后来 事情 话题 怎么 怎么样 觉得 那边 这里 结果 进展 今天 今晚 明天 时间 还没 已经 我们 我这边 一下 一会 晚点 过会 完了 好了 发给 告诉 回来 再说 现在 时候 处理 确认 测试 准备 试试 之后 就是 因为 如果 有个 给你 帮你 看看 完成 取消 不用 不做 记得'.split(' '))
const callback=/上次|昨晚|昨天|前天|之前(?:跟你)?(?:聊|说|提)|接着(?:聊|说|上次)|前面(?:那个|那件)|刚才(?:那个|那件)|后来(?:怎么样|呢)/u
const open=/等我.{1,45}(?:再|就)(?:告诉|回复|发|说|给|回来)|我.{0,20}(?:测完|修好|改好|弄好|跑完|查完|试完).{0,16}(?:再|就)(?:告诉|回复|发|说|给|回来)|我(?:明天|晚点|今晚|一会儿|等会儿|待会儿).{0,20}(?:把|给你|发你|告诉你)|我.{0,14}(?:还没|还在).{0,6}(?:测|试|查|修|排查|处理|整理|改|录|写|跑)/u
const closed=/已经.{0,20}(?:测完|修好|改好|完成|取消|发给你|通过了)|(?:测完|修好|改好|弄好|跑完|查完|试完|做完)了|(?:这件事|那件事)?(?:取消了|不用继续|不做了|先算了|到此为止)/u
const reported=/^(?:他|她|有人|楼主|对方|别人)(?:之前|刚才|刚刚|说过|又)?(?:说|提到|表示)|^我只是转述/u
const clean=value=>typeof value==='string'?maskSpeechText(value).text.replace(/\0+/gu,' ').replace(/^\s*回复\s+[^:：\n]{1,80}[:：]\s*/u,'').trim().slice(0,800).toWellFormed():''
const isClosed=text=>closed.test(text)&&!/[?？]|是不是|有没|能不能|如果|假如|要是|还没|尚未|没能/u.test(text)&&!reported.test(text)

function keywords(text){
  const words=new Set()
  let loneHan=''
  for(const {isWordLike,segment} of splitter.segment(text.toLowerCase())){
    const single=isWordLike&&/^\p{Script=Han}$/u.test(segment)&&!/[我你他她的了吗呢呀这那都要也是还就再已没有不完]/u.test(segment)
    const word=single?loneHan?loneHan+segment:'':isWordLike&&segment.length>=2?segment:''
    if(word&&/\p{L}/u.test(word)&&!generic.has(word))words.add(word)
    loneHan=single?segment:''
  }
  return words
}
function matchScore(left,right,explicit=false){
  const shared=[...left].filter(word=>right.has(word))
  return explicit||shared.length>=2||shared.some(word=>Array.from(word).length>=3)?shared.length:0
}

/** Suggest one verifiable unfinished topic from the same speaker. The caller
 * must supply only earlier messages it may use in the current conversation. */
export function pendingTopicReference({text,source_at,records}={}){
  const current=clean(text)
  if(!current||!Number.isSafeInteger(source_at)||source_at<=0||!Array.isArray(records))return null
  const currentWords=keywords(current),wantsContinuation=callback.test(current)
  if(!wantsContinuation&&!currentWords.size||isClosed(current))return null
  const previous=records.filter(row=>typeof row?.source_id==='string'&&row.source_id&&Number.isSafeInteger(row.source_at)&&
    row.source_at>0&&row.source_at<source_at&&source_at-row.source_at<=week)
    .sort((a,b)=>b.source_at-a.source_at).slice(0,40).map(row=>({...row,normalized:clean(row.text)}))

  const candidates=[]
  const checkedTexts=new Set()
  for(const row of previous){
    if(!open.test(row.normalized)||isClosed(row.normalized)||reported.test(row.normalized)||checkedTexts.has(row.normalized))continue
    checkedTexts.add(row.normalized)
    const terms=keywords(row.normalized)
    if(!terms.size)continue
    if(previous.some(later=>later.source_at>row.source_at&&isClosed(later.normalized)&&matchScore(terms,keywords(later.normalized))))continue
    const score=matchScore(currentWords,terms,wantsContinuation)
    if(score||wantsContinuation&&!currentWords.size)candidates.push({row,score})
  }
  candidates.sort((a,b)=>b.score-a.score)
  const best=candidates[0]
  if(!best||candidates[1]?.score===best.score)return null
  const {source_id,source_at:at,normalized}=best.row
  return {source_id,source_at:at,text:redactText(normalized).slice(0,180).toWellFormed()}
}
