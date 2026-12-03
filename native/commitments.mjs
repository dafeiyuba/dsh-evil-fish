import { NativeStore } from './store.mjs'
import { digest, fields, integer, rawText, redactText } from './memory-rules.mjs'
import { isPlainObject } from './contracts.mjs'
import { maskSpeechText } from './speech-core.mjs'
import { shanghaiTime } from '../policy.mjs'
import { validateNativeCommitmentTarget, verifyNativeCommitmentProof, verifyNativeCommitmentBlockedProof } from './commitment-proof.mjs'

const SOURCE = 'native_commitments'
const JOURNAL_CONVERSATION = 'companion-commitments'
const DAY = 86400000
const STATES = ['pending', 'blocked', 'completed', 'cancelled']
const PREFIX = 'commitment:'
const key = (state, id) => `${id}:${state}`
const datePrefix = '(?:今天|今[晚早]|明[天早晚]|后天|本周|下周|周[一二三四五六日天]|星期[一二三四五六日天]|晚点|稍后|待会儿?|等会儿?|一会儿?|(?:\\d{4}年)?\\d{1,2}月\\d{1,2}[日号]|\\d{4}-\\d{1,2}-\\d{1,2})'
const firstPerson = new RegExp(`^(?:我(?:会|答应|保证|一定|来|随后|最迟|[到在]?${datePrefix})|${datePrefix}[^。！？!\n，,]{0,18}我)`, 'u')
const uncertain = /(?:如果|假如|假设|所谓|比如|示例|例句|复述|转述|模拟|假装|举例|玩笑|可能|试着|尽量|也许|或许|看情况|不一定|会不会|能不能|不会|不打算|不能|不准备|不保证)/u
const acts = /提醒|告诉|通知|贴|发|回|分享|看|查|核对|验证|确认|更新|记录|整理|检查|上传|提交|交给|报告|处理|测试|开始|继续|补|读|完成|跟进|交付|问|陪/u
const thirdPerson = /(?:他|她|作者|楼主|对方|别人|这个人|用户)(?:[^。！？\n]{0,10})?(?:说|问|写|承诺|答应|表示)/u
const timed = /今天|今[晚早]|明[天早晚]|后天|本周|下周|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,4}[-年]\d{1,2}[-月]\d{1,2}|[\d一二三四五六七八九十]{1,3}月[\d一二三四五六七八九十]{1,3}[日号]|[\d一二三四五六七八九十两]{1,4}(?:个?小时|分钟|天|点|时)[后钟半整前:]?/u

function ownPromise(quote) {
  const plain = maskSpeechText(quote).text
  const opening = firstPerson.exec(quote)?.[0]
  return !!opening && plain[opening.indexOf('我')] === '我' && acts.test(plain) && !uncertain.test(plain) && !thirdPerson.test(plain) && !/[？?]/u.test(plain)
}

function containsOwnPromise(reply, quote) {
  if (!reply.includes(quote)) return false
  const own = maskSpeechText(reply).text
  const opening = firstPerson.exec(quote)?.[0]
  if (!opening) return false
  const author = opening.indexOf('我')
  for (let start = reply.indexOf(quote); start >= 0; start = reply.indexOf(quote, start + quote.length)) {
    if (own[start + author] !== '我') continue
    const before = own.slice(0, start).split(/[。！？!?\n]/u).at(-1)
    const after = /[。！!；;]$/u.test(quote) ? '' : own.slice(start + quote.length).split(/[。！!\n]/u)[0]
    if (!uncertain.test(before) && !thirdPerson.test(before) && !/[？?]|^(?:呢|吗|么)(?:\s|$)/u.test(after) &&
        (!before.trim() || /[\s，,：:；;—*-]$/u.test(before))) return true
  }
  return false
}

function validateDue(quote, due_at, now) {
  const day = shanghaiTime(integer(now, '来源时间', 1)).midnight
  const due = shanghaiTime(due_at)
  // Time attached to a link or to a referenced artifact is not the promise's time.
  const words = quote.replace(/https?:\/\/[^\s，。！？；]+/gu, '')
  if (!timed.test(words)) throw new Error('原句没有明确时间，承诺只能记录为未定时间')
  const hints = [/(?:今天|今[晚早])/u, /明[天早晚]/u, /后天/u].map(pattern => pattern.test(words))
  const date = /(?:(\d{4})[-年])?(\d{1,2})[-月](\d{1,2})(?:[日号]|\b)/u.exec(words)
  const [year, month, dateDay] = due.date.split('-').map(Number)
  if (hints.filter(Boolean).length === 1 && due.midnight !== day + hints.indexOf(true) * DAY ||
      date && (date[1] && Number(date[1]) !== year || Number(date[2]) !== month || Number(date[3]) !== dateDay)) {
    throw new Error('记录的到期日期与承诺原句不一致')
  }
  const clock = /(?:(早上|上午|中午|下午|傍晚|晚上)\s*)?(\d{1,2})(?:[：:](\d{2})|点(半|\d{1,2}分?)?)/u.exec(words)
  if (!clock || words.slice(clock.index + clock[0].length).startsWith('前')) return
  const [, period, hours, minutes, pointMinutes] = clock
  let hour = Number(hours)
  if (/^(?:下午|傍晚|晚上)$/u.test(period ?? '') && hour < 12 || period === '中午' && hour < 11) hour += 12
  const minute = pointMinutes === '半' ? 30 : Number(minutes ?? pointMinutes?.replace('分', '') ?? 0)
  if (due.minute !== hour * 60 + minute) throw new Error('记录的到期时刻与承诺原句不一致')
}

export function validateNativeCommitmentInput(input, now = Date.now()) {
  fields(input, ['quote', 'due_at', 'target'], '承诺参数')
  const quote = rawText(input.quote, '承诺原句', 500, true).trim()
  if (/[\0\r\n]/u.test(quote) || !ownPromise(quote) || redactText(quote) !== quote) throw new Error('请使用大肥鱼自己明确答应做事的完整原句')
  const due_at = input.due_at == null ? null : integer(input.due_at, '承诺到期时间', 1)
  if (due_at !== null) validateDue(quote, due_at, now)
  return { quote, due_at, target: validateNativeCommitmentTarget(input.target) }
}

function compatibleProof(candidate, earlier) {
  return candidate?.action_id && candidate.action_id === earlier?.action_id || candidate?.watch_id && candidate.watch_id === earlier?.watch_id
}

/** Owner-only persistence for commitments that were actually delivered in the home workspace. */
export class NativeCommitments {
  constructor({ store, home_workspace_id, now = store?.now } = {}) {
    if (!(store instanceof NativeStore) || typeof home_workspace_id !== 'string' || !home_workspace_id || typeof now !== 'function') {
      throw new Error('承诺记录需要本机原生资料和欧鲸鲸的家工作区')
    }
    Object.assign(this, { store, home_workspace_id, now })
  }

  _authorize(context) {
    const identity = this.store.getPlatformIdentity('harness', 'local-owner')
    if (context?.in_home_workspace !== true || context.workspace_id !== this.home_workspace_id || context.platform !== 'harness' ||
        context.conversation_id !== 'local-owner' || context.actor_uid !== 'local-owner' || !context.actor_entity_id ||
        identity?.role !== 'owner' || identity.entity_id !== context.actor_entity_id || context.owner_authorized !== true ||
        context.can_manage !== true || context.autonomous === true || context.memory_only === true || !context.session_id ||
        typeof context.source_scope !== 'string' || !context.source_scope.startsWith('user:') || context.source_scope === 'user:') {
      throw new Error('承诺只能在欧鲸鲸的家由本机主人会话使用')
    }
  }

  _event(eventKey) {
    return this.store.db.prepare('SELECT metadata_json FROM journal_events WHERE event_key=? AND source_type=?').get(eventKey, SOURCE)
  }

  _get(id, context) {
    if (typeof id !== 'string' || !/^commitment:[a-f0-9]{64}$/u.test(id)) throw new Error('请选择现有承诺')
    const opening = this._event(key('pending', id))
    if (!opening) throw new Error('找不到这条承诺')
    const record = JSON.parse(opening.metadata_json)
    if (record.workspace_id !== context.workspace_id || record.owner_entity_id !== context.actor_entity_id) throw new Error('找不到这条承诺')
    const state = ['completed', 'cancelled', 'blocked'].map(status => this._event(key(status, id))).find(Boolean)
    return state ? { ...record, ...JSON.parse(state.metadata_json) } : record
  }

  _project(record, now = this.now()) {
    const { id, quote, target, created_at, due_at, status, source, updated_at, proof } = record
    return { id, quote, target, created_at, due_at, status, source, updated_at,
      is_due: ['pending', 'blocked'].includes(status) && due_at !== null && due_at <= now, ...(proof ? { proof } : {}) }
  }

  _append(eventKey, record, at) {
    this.store.appendJournalEvent({ event_key: eventKey, event_type: 'log', platform: 'harness', conversation_id: JOURNAL_CONVERSATION,
      direction: 'internal', status: 'recorded',
      visibility: 'owner', text: '', source_type: SOURCE, source_at: at, metadata: record })
  }

  record(input, source, context = {}) {
    this._authorize(context)
    const now = integer(this.now(), '承诺时钟', 1)
    fields(source, ['kind', 'source_message_id', 'reply_message_id', 'text', 'source_at'], '后端已交付承诺来源')
    const source_message_id = rawText(source.source_message_id, '主人消息标识', 512, true)
    const reply_message_id = rawText(source.reply_message_id, '最终回复标识', 512, true)
    if (source.kind !== 'owner_reply' || context.source_scope !== 'user:' + source_message_id || source_message_id === reply_message_id ||
        /[\0\r\n]/u.test(source_message_id + reply_message_id)) throw new Error('承诺需要当前主人消息及实际交付的最终回复')
    const source_at = integer(source.source_at, '实际交付时间', 1, now)
    const { quote, due_at, target } = validateNativeCommitmentInput(input, source_at)
    const text = rawText(source.text, '最终回复原文', 256000, true)
    if (!containsOwnPromise(text, quote)) throw new Error('最终回复中没有实际作出这条承诺')
    const id = PREFIX + digest(JSON.stringify([context.workspace_id, context.actor_entity_id, context.session_id, source_message_id, quote]))
    return this.store.transaction(() => {
      const existing = this._event(key('pending', id))
      if (existing) {
        const previous = this._get(id, context)
        if (previous.due_at !== due_at || JSON.stringify(previous.target) !== JSON.stringify(target)) throw new Error('同一回复的这句承诺已有记录，原约定保留')
        return { ...this._project(previous, now), duplicate: true }
      }
      const record = { id, quote, due_at, target, workspace_id: context.workspace_id, owner_entity_id: context.actor_entity_id,
        status: 'pending', created_at: source_at, updated_at: source_at, source: { kind: source.kind, session_id: context.session_id,
          source_message_id, reply_message_id, source_at } }
      this._append(key('pending', id), record, source_at)
      return this._project(record, now)
    })
  }

  list(input = {}, context = {}) {
    this._authorize(context)
    fields(input, ['status', 'due_before', 'limit'], '承诺查询')
    const status = input.status ?? 'open'
    if (!['open', 'all', ...STATES].includes(status)) throw new Error('承诺状态无效')
    const limit = integer(input.limit ?? 20, '承诺查询数量', 1, 100)
    const dueBefore = input.due_before == null ? null : integer(input.due_before, '查询到期时间', 1)
    const sql = `SELECT p.metadata_json AS opened,COALESCE(done.metadata_json,cancelled.metadata_json,blocked.metadata_json) AS changed
      FROM journal_events p INDEXED BY idx_journal_context_time
      LEFT JOIN journal_events done ON done.event_key=json_extract(p.metadata_json,'$.id')||':completed' AND done.source_type=p.source_type
      LEFT JOIN journal_events cancelled ON cancelled.event_key=json_extract(p.metadata_json,'$.id')||':cancelled' AND cancelled.source_type=p.source_type
      LEFT JOIN journal_events blocked ON blocked.event_key=json_extract(p.metadata_json,'$.id')||':blocked' AND blocked.source_type=p.source_type
      WHERE p.platform='harness' AND p.conversation_id=? AND p.event_type='log' AND p.status='recorded'
      AND p.source_type=? AND json_extract(p.metadata_json,'$.status')='pending'
      AND json_extract(p.metadata_json,'$.workspace_id')=? AND json_extract(p.metadata_json,'$.owner_entity_id')=?`
    const statuses = status === 'open' ? ['pending', 'blocked'] : status === 'all' ? STATES : [status]
    const due = `json_extract(p.metadata_json,'$.due_at')`
    const rows = this.store.db.prepare(`${sql}
      AND COALESCE(json_extract(done.metadata_json,'$.status'),json_extract(cancelled.metadata_json,'$.status'),
        json_extract(blocked.metadata_json,'$.status'),'pending') IN (${statuses.map(() => '?').join(',')})
      ${dueBefore === null ? '' : `AND ${due}<=?`}
      ORDER BY ${due} IS NULL,${due},p.source_at DESC,p.event_key LIMIT ?`).all(JOURNAL_CONVERSATION, SOURCE, context.workspace_id,
      context.actor_entity_id, ...statuses, ...(dueBefore === null ? [] : [dueBefore]), limit)
    const now = this.now()
    return { items: rows.map(row => this._project({ ...JSON.parse(row.opened), ...JSON.parse(row.changed ?? '{}') }, now)) }
  }

  _transition(input, context, status, verify) {
    this._authorize(context)
    fields(input, verify ? ['id', 'proof'] : ['id'], '承诺状态变更')
    if (verify && !isPlainObject(input.proof)) throw new Error('请提供本机可核验的实际结果')
    if (verify) fields(input.proof, ['action_id', 'watch_id'], '承诺结果证据')
    return this.store.transaction(() => {
      const commitment = this._get(input.id, context), now = integer(this.now(), '承诺时钟', 1)
      if (commitment.status === status) {
        if (verify && !compatibleProof(input.proof, commitment.proof)) throw new Error('承诺已经用另一条结果更新，保留原证据')
        return { ...this._project(commitment, now), duplicate: true }
      }
      if (!['pending', 'blocked'].includes(commitment.status)) throw new Error('这条承诺已经结束，不能改写原结果')
      const proof = verify?.({ store: this.store, commitment, proof: input.proof, now })
      const transition = { status, updated_at: now, proof: proof ?? null }
      this._append(key(status, commitment.id), transition, now)
      return this._project({ ...commitment, ...transition }, now)
    })
  }

  settle(input, context = {}) { return this._transition(input, context, 'completed', verifyNativeCommitmentProof) }

  block(input, context = {}) { return this._transition(input, context, 'blocked', verifyNativeCommitmentBlockedProof) }

  cancel(input, context = {}) { return this._transition(input, context, 'cancelled') }
}
