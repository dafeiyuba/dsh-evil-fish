import {maskSpeechText} from './speech-core.mjs'

export const NATIVE_SELF_ACTION_CLAIM_GUIDE = '【自己的动作】说自己已经发帖、回帖、发消息、点赞或看过视频前，核对同一目标的真实回执或正文来源。排队、提交待确认、失败和页面可见是不同状态。只读到字幕、评论、自动转写候选或抽样画面时，说清实际拿到的内容，不把它说成完整观看。正在写的这条回复可以直接回答，不用另称已经回复。'

const PLATFORM_NAMES = {
  qq: /\bQQ\b|扣扣|企鹅群/i,
  tieba: /贴吧|(?:^|[往到在去])[^，。！？\n]{1,24}吧(?=\s*(?:发|回|楼|里|已|刚|给))/u,
  bilibili: /B\s*站|哔哩哔哩|\bbilibili\b|\bBV[A-Za-z0-9]{10}\b/i,
}
const KINDS = {
  'tieba.post': '发帖', 'tieba.reply': '回帖', 'qq.send': '发消息',
  'bilibili.comment': '发表评论', 'bilibili.reply': '回复评论', 'bilibili.dynamic': '发动态',
  'bilibili.like': '点赞', 'bilibili.coin': '投币', 'bilibili.share': '分享视频', 'bilibili.watch': '读取视频内容',
}
const PLATFORMS = new Set(['qq', 'tieba', 'bilibili'])
const PAST = /刚刚|刚才|方才|刚|才|早就|之前|前面|先前|早些时候|已经|已|昨天|昨晚|昨夜|今早|刚刚才/u
const ADVERB = /^(?:已经|刚刚才|刚刚|刚才|方才|前面|先前|早些时候|之前|早就|昨天|昨晚|昨夜|今早|今天|刚|已|确实)\s*/u
const WHERE = /^(?:在|到|往|去)(?:(?:QQ(?:私聊|群里|群)?|扣扣)|(?:贴吧(?:里)?|[^，。！？\s]{1,22}?吧(?:里)?)|(?:B\s*站|哔哩哔哩|bilibili)|(?:那个帖子|这个帖子|这帖|那帖|那个楼中楼|这个楼中楼|楼中楼|楼里|帖里)(?:下面|底下|里)?)\s*/iu
const FOR_WHO = /^(?:给|向)(?:你|楼主|帖主|UP主|群里|那个视频|这个视频|这条视频|那个帖子|这个帖子|这条评论|那条评论)(?=\s*(?:已|刚|发|回|点|投|分享))\s*/iu
const CONTEXT_ONLY = /^(?:如果|假如|假设|万一|要是|只要|等到|除非|就算|虽然|举例|例如|比如|假如|引用|转述|复述|原话|据说|听说|有人(?:说|问)|(?:他|她|它|楼主|作者|对方|网友|群友)(?:竟然|刚刚|刚|曾经|以前)?(?:说|问|提到|写|问道)|你(?:说|问|以为|提到)|演示|模拟|台词|文案|例句)/u
const UNCERTAIN = /^(?:是否|是不是|难道|以为|感觉|好像|似乎|大概|可能|应该|也许|记不清|不确定|假装|打算|想要|准备|接下来|随后|将要|待会|会|要|可以|没|不|尚未|未|还没|还没来得及)/u
const CURRENT_REPLY = /(?:就在|正在|只在|已经在|在|用)?(?:我现在这条|眼前这条|这一条回复|当前这条(?:消息|回复)?|本条(?:消息|回复|回帖)|这条(?:回复|回答|消息)里|在这里直接回|这一句|这句话里)|^回(?:答)?你一句/u
const NEUTRAL = /^(?:顺带一提|对了|另外|补充一下|关于刚才那件事|说回刚才|回到正题|先说结论|其实|说实话|放心|是的|对|嗯|好|好的|行|没问题|就这事)$/u
const SOFT_TAIL = /^(?:\s|啦|呀|啊|哦|哈|哟|咯|喽|呢|✌\uFE0F?|[\p{Extended_Pictographic}\uFE0F\u200D])*$/u
const UNASSERTED_TAIL = /^(?:后|之前|的时候|的话|没有|没(?:有)?吧|还是|似的|了吗|(?:的)?吗|没错(?:吗)?|到底|不一定|其实没)|^(?:过|了)?\s*(?:吗|没有没)/u

const patterns = [
  {kind: 'tieba.post', pattern: /^发(?:出|布|表|完)?\s*(?:了|过)?\s*(?:一|个|条|篇|张|新|一篇|一个|一条|一则)*\s*(?:主题帖|新帖|帖子|帖)(?:了|成功|出去|出去啦)?/u},
  {kind: 'bilibili.dynamic', pattern: /^发(?:出|布)?(?:了|过)?\s*(?:一|条|篇|一条)*\s*(?:新的?)?动态(?:了|出去了)?/u},
  {kind: 'bilibili.comment', pattern: /^发(?:出|布)?(?:了|过)?\s*(?:一|条|篇|一条)*\s*(?:视频)?评论(?:了|出去了)?/u},
  {kind: 'bilibili.comment', pattern: /^在(?:这个|那个|视频)?(?:视频)?下面评论(?:了|过)(?:一句|一条)?/u},
  {kind: 'bilibili.reply', pattern: /^回(?:复)?(?:了|过)?\s*(?:你|他|她|UP主)?的?评论(?:了|啦)?/iu},
  {kind: 'tieba.reply', pattern: /^回(?:复)?(?:了|过)?\s*(?:这个|那个|这条|那条|你的)?(?:帖(?:子)?|楼中楼|楼层|(?:这|那)一?楼)(?:了|啦)?/u},
  {kind: 'qq.send', pattern: /^发(?:送|过来|过去|出)?(?:了|过)?\s*(?:一|条|张|段|个|一条|一张|一段)*\s*(?:QQ消息|消息|私信|语音|图片)(?:给你|给他|给她)?(?:过去|出|过来)?(?:了|啦)?/iu},
  {kind: 'qq.send', pattern: /^发给你了/u},
  {kind: 'bilibili.like', pattern: /^(?:给(?:这个|那个|这条|那条|该)?视频)?(?:点了赞|点过赞|点赞(?:了|过)?)/u},
  {kind: 'bilibili.coin', pattern: /^(?:给(?:这个|那个|这条|那条|该)?视频)?投(?:了|过)?(?:[一二两三四五个点]|\s)*(?:币)(?:了|啦)?/u},
  {kind: 'bilibili.share', pattern: /^分享(?:了|过)?\s*(?:(?:这个|那个|这条|那条|该)?视频)(?:给你|到群里|给群里)?(?:了|啦)?/u},
  {kind: 'bilibili.watch', pattern: /^(?<verb>看完(?:了)?|刷完(?:了)?|读完(?:了)?|看过(?:了)?|看了|读了|看)(?:(?<whole>整个|整段|整部)|\s*(?:这个|那个|这条|那条|该|那支|这支|你发的|你给的|你发来的))?\s*(?:视频|BV号)(?:了|啦)?/u},
]

const directReply = /^回(?:复)?(?:了|过)?(?:你|楼主|帖主|群友)(?:了|啦)?/u
const addressedReply = /^回(?:复)?(?:了|过|啦)?/u
const bareAction = /^发(?:了|出去了|过去了|好了)$/u
const replyByPlatform = {qq: 'qq.send', tieba: 'tieba.reply', bilibili: 'bilibili.reply'}
const watchDetails = /^(?:的)?(?:标题|简介|封面|评论|弹幕|截图|字幕|转写|片段|一部分|一点|其中)/u
const protectedDecoration = /[“”「」『』"'`\[\]]|https?:\/\//u
const postedAt = /^(?:已经|刚刚|刚|已)?发(?:在|到)\s*【([^【】\r\n]{1,80})】\s*吧$/u
const posted = /^(?:已经|刚刚|刚|已)?发出去了$/u
const statusText = {
  queued: label => `${label}已排队，结果还没确认`,
  submitted: label => `${label}已提交，结果还没确认`,
  failed: label => `这次${label}没有成功`,
  unknown: label => `我还没核实这次${label}的结果`,
  unverified: label => `我还没核实这次${label}的结果`,
}

function platformSignal(raw, trusted) {
  const explicit = Object.keys(PLATFORM_NAMES).filter(name => PLATFORM_NAMES[name].test(raw))
  if (explicit.length > 1) return null
  if (explicit.length) return explicit[0]
  const expectedPlatform = trusted.expected_kind?.split('.')?.[0]
  return PLATFORMS.has(trusted.platform) ? trusted.platform : PLATFORMS.has(expectedPlatform) ? expectedPlatform : ''
}

function targetHint(raw, platform) {
  if (platform === 'bilibili') {
    const bvids = new Set(raw.match(/\bBV[A-Za-z0-9]{10}\b/g) ?? [])
    return bvids.size === 1 ? {bvid: [...bvids][0]} : undefined
  }
  if (platform === 'tieba') {
    const links = [...raw.matchAll(/https?:\/\/tieba\.baidu\.com\/p\/([1-9]\d{0,29})(?:\?pid=([1-9]\d{0,29}))?(?!\d)/g)]
    if (links.length === 1) return {thread_id: links[0][1], ...(links[0][2] ? {post_id: links[0][2]} : {})}
  }
  return undefined
}

function consumeLead(text) {
  // Four possible parts: time, platform/location, addressee, and a repeated
  // time marker after the locative. Unrecognized lead text stays outside.
  let rest = text, past = '', addressed = false
  for (let step = 0; step < 4; step++) {
    const adverb = ADVERB.exec(rest), where = adverb ? null : WHERE.exec(rest)
    const recipient = adverb || where ? null : FOR_WHO.exec(rest), lead = adverb ?? where ?? recipient
    if (!lead) break
    if (adverb && PAST.test(adverb[0])) past += adverb[0]
    if (recipient && /^(?:给|向)(?:你|楼主|帖主|UP主)/iu.test(recipient[0])) addressed = true
    rest = rest.slice(lead[0].length)
  }
  return {rest, past, addressed}
}

function ellipticalPost(clause, scope) {
  const target = scope.target
  if (scope.expected_kind !== 'tieba.post' || !target || target.kind !== undefined && target.kind !== 'tieba.post'
    || typeof target.bar !== 'string' || !target.bar.trim() || typeof target.title !== 'string' || !target.title.trim()) return null
  const named = postedAt.exec(clause)
  if (named ? named[1].trim() !== target.bar.trim() : !posted.test(clause)) return null
  return {kind: 'tieba.post', platform: 'tieba', time: 'recent', target, elliptical: true, rewrite_safe: true}
}

function outcome(clause, raw, trusted) {
  const before = ADVERB.exec(clause), head = before ? clause.slice(before[0].length) : clause
  const subject = /^我(?!们|俩|方|家)(?:自己)?\s*/u.exec(head)
  if (CURRENT_REPLY.test(clause)) return null
  if (!subject) return ellipticalPost(clause, trusted)
  const {rest, past, addressed} = consumeLead(head.slice(subject[0].length))
  if (!rest || UNCERTAIN.test(rest)) return null
  const platform = platformSignal(raw, trusted)
  if (!platform) return null
  const compatible = patterns.filter(item => item.kind.startsWith(platform + '.'))
  let kind, match
  for (const rule of compatible) {
    match = rule.pattern.exec(rest)
    if (match) { kind = rule.kind; break }
  }
  if (!match && replyByPlatform[platform]) {
    match = directReply.exec(rest) ?? (addressed ? addressedReply.exec(rest) : null)
    if (match) kind = replyByPlatform[platform]
  }
  if (!match && ['tieba.post', 'tieba.reply', 'bilibili.dynamic', 'bilibili.comment', 'bilibili.reply', 'qq.send'].includes(trusted.expected_kind)
    && trusted.expected_kind.startsWith(platform + '.')) {
    match = bareAction.exec(rest)
    if (match) kind = trusted.expected_kind
  }
  if (!match) return null
  const suffix = rest.slice(match[0].length).trim(), timeText = (before?.[0] ?? '') + past
  const completed = PAST.test(timeText) || /[了过啦]/u.test(match[0]) || /完/u.test(match.groups?.verb ?? '')
  if (!completed || UNASSERTED_TAIL.test(suffix) || kind === 'bilibili.watch' && watchDetails.test(suffix)
    || kind === 'bilibili.dynamic' && /^(?:图|表情)/u.test(suffix)) return null
  const time = /刚|方才|才/u.test(timeText) ? 'recent' : /之前|前面|先前|早些|早就|昨天|昨晚|昨夜/u.test(timeText) ? 'earlier' : 'unspecified'
  const target_hint = targetHint(raw, platform)
  const full_video = kind === 'bilibili.watch' && (/完/u.test(match.groups?.verb ?? '') || !!match.groups?.whole)
  const target = trusted.target && (trusted.expected_kind === kind || trusted.target.kind === kind) ? trusted.target : undefined
  return {kind, platform, time, ...(target_hint ? {target_hint} : {}), ...(target ? {target} : {}), ...(full_video ? {full_video: true} : {}),
    rewrite_safe: SOFT_TAIL.test(suffix) && !protectedDecoration.test(raw)}
}

function wordsWithBvid(clause, raw) {
  let result = clause
  const ids = [...raw.matchAll(/\bBV[A-Za-z0-9]{10}\b/g)]
  for (const id of ids.reverse()) {
    if (clause.slice(id.index, id.index + 2) === 'BV') result = result.slice(0, id.index) + 'BV号' + result.slice(id.index + id[0].length)
  }
  return result.replaceAll('\0', ' ')
}

/** Pure candidate detection. Textual hints are never a receipt or authority.
 * The caller supplies the actual conversation/target through its resolver. */
export function scanNativeSelfActionClaims(text, scope = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 32000) return []
  const masked = maskSpeechText(text).text, claims = []
  for (const line of masked.matchAll(/([^。！？!?；;\r\n]+)([。！？!?；;\r\n]|$)/gu)) {
    if (/[？?]/u.test(line[2]) || CONTEXT_ONLY.test(line[1].trimStart())) continue
    let canContinue = true
    for (const part of line[1].matchAll(/[^，,]+/gu)) {
      const lead = part[0].match(/^\s*/u)[0].length, clause = part[0].trim(), start = line.index + part.index + lead
      if (!clause) continue
      // Do not join a quoted or conditional setup to an unquoted fragment on
      // the other side of a comma. Only neutral lead-ins and separate factual
      // clauses continue into the next explicitly first-person fragment.
      if (CONTEXT_ONLY.test(clause) || /(?:原话|接下来|情景|台词|举例|说的是|叫我说|问我|转念一想)\s*[:：]?$/u.test(clause)) break
      const end = start + clause.length
      const raw = text.slice(start, end)
      const claim = canContinue ? outcome(wordsWithBvid(clause, raw), raw, scope) : null
      if (claim) claims.push({...claim, start, end})
      canContinue = !!claim || NEUTRAL.test(clause)
    }
  }
  return claims
}

function replacement(claim, fact) {
  const video = claim.target_hint?.bvid ?? '这个视频'
  if (fact?.status === 'confirmed') {
    if (!claim.full_video || fact.full_video_view_claim === true) return ''
    if (['subtitles', 'official_subtitle_content'].includes(fact.content_kind)) return `我读到了${video}的字幕，完整内容还没核实`
    if (['sampled_frames', 'sampled_frames_read'].includes(fact.content_kind)) return `我只看了${video}的几张抽样画面`
    return `我还没核实${video}的完整内容`
  }
  if (claim.kind === 'bilibili.watch' && ['unknown', 'unverified', 'failed'].includes(fact?.status)) return `我还没核实${video}的内容`
  const say = statusText[fact?.status]
  return say ? say(KINDS[claim.kind]) : ''
}

/** Apply only explicit, target-bound facts from a trusted local resolver. A
 * candidate alone never rewrites output or attempts a platform operation. */
export function correctNativeSelfActionClaims(text, {scope = {}, resolve} = {}) {
  const claims = scanNativeSelfActionClaims(text, scope), corrections = []
  if (typeof resolve !== 'function') return {text, claims, corrections}
  for (const claim of claims) {
    if (!claim.rewrite_safe) continue
    const fact = resolve(claim)
    if (!fact || fact.scope_verified !== true) continue
    const replacementText = replacement(claim, fact)
    if (replacementText) corrections.push({...claim, replacement: replacementText, status: fact.status})
  }
  let corrected = text
  for (const change of [...corrections].reverse()) corrected = corrected.slice(0, change.start) + change.replacement + corrected.slice(change.end)
  return {text: corrected, claims, corrections}
}
