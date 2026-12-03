import {randomUUID} from 'node:crypto'
import {isPlainObject, stringifyJson} from './contracts.mjs'
import {choice, digest, fields, identifier, integer, rawText, redactText} from './memory-rules.mjs'
import {assertRunActive} from './run-scope.mjs'
import {NativeStore} from './store.mjs'
import {historyStart, inHistoryWindow} from './history-window.mjs'
import {learningSourceExcluded} from './learning-source-policy.mjs'

const SOURCE_TYPE = 'native_interests'
const JOURNAL_CONVERSATION = 'companion-interests'
const PLATFORM_OPERATIONS = {
  tieba: new Set(['browse', 'thread', 'sub_replies', 'conversation']),
  bilibili: new Set(['browse', 'watch', 'subtitles', 'comments', 'thread']),
}
const STATUSES = ['active', 'paused', 'resolved']
const STATUS_LABELS = {active: '继续关注', paused: '暂放', resolved: '已结束'}
const SUMMARY_LIMIT = 3
const PAGE_LIMIT = 20
const PAGE_DEFAULT = 10
const MAX_SOURCES = 48
const MAX_OPEN_SCOPES = 128
const PUBLIC_TIEBA = /^https:\/\/tieba\.baidu\.com\/p\/[1-9]\d*(?:\?pid=[1-9]\d*)?(?:#evidence-part-\d+)?$/
const PUBLIC_BILIBILI = /^(?:https:\/\/www\.bilibili\.com\/video\/BV[0-9A-Za-z]{10}|bilibili:(?:comments|thread):[1-9]\d*:[1-9]\d*(?::[1-9]\d*)?)$/
const INTEREST_ID = /^interest-[\da-f-]{36}$/
const SAVE_FIELDS = ['id', 'expected_revision', 'topic', 'question', 'discovery', 'view_change', 'next_step', 'status', 'sources']

function clean(text, name, max, required = false) {
  const value = rawText(text, name, max, required).trim().replace(/\s+/gu, ' ')
  if (value.includes('\0')) throw new Error(name + '包含无效字符')
  return redactText(value)
}

function interestId(id) {
  if (typeof id !== 'string' || !INTEREST_ID.test(id)) throw new Error('请选择已有兴趣的完整ID')
  return id
}

function evidenceRows(value, platform, operation) {
  if (operation === 'browse') {
    return (value.items ?? []).flatMap(item => platform === 'tieba'
      ? item.evidence_ids ?? []
      : [...(item.evidence_ids ?? []), ...(item.comment_context?.evidence_ids ?? [])])
  }
  if (operation === 'watch') return value.content?.evidence_ids ?? []
  return value.evidence_ids ?? []
}

function fragments(row) {
  if (row.platform === 'bilibili' && row.source_message_id.startsWith('subtitle:')) return [row.text]
  try {
    const data = JSON.parse(row.text)
    if (!Array.isArray(data?.records)) return []
    return data.records.filter(record => record?.author_role !== 'account_self' && typeof record?.text === 'string').map(record => record.text)
  } catch {
    // Large native source snapshots can contain a partial JSON fragment. Skip
    // those chunks; in that case the assistant can reread the pertinent page.
    return []
  }
}

function preview(text, max) {
  const inline = text.trim().replace(/\s+/gu, ' ')
  return inline.length <= max ? inline : inline.slice(0, max - 1).toWellFormed() + '…'
}

function pageRecords(records, {limit = PAGE_DEFAULT, offset = 0} = {}) {
  integer(limit, '读取条数', 1, PAGE_LIMIT)
  integer(offset, '读取偏移', 0)
  const items = []
  let skipped = 0
  for (const record of records) {
    if (skipped < offset) {skipped++; continue}
    if (items.length === limit) return {items, next_offset: offset + limit}
    items.push(record)
  }
  return {items, next_offset: null}
}

function recalledInterest(interest, since) {
  // Earlier journals do not record a date for the carried-over wording.
  return since ? {...interest, previous_view_change: ''} : interest
}

/** Discoveries require public material read in the current trusted turn.
 * A status change records a preference and preserves the last discovery.
 * Neither operation starts a model run or contacts the platform. */
export class NativeInterests {
  constructor({store, now, enabled = () => true, getTask = () => null, allowMemory} = {}) {
    if (!(store instanceof NativeStore) || typeof enabled !== 'function' || typeof getTask !== 'function') throw new Error('持续兴趣需要同库与可信任务回调')
    this.store = store
    this.now = now ?? store.now
    this.enabled = enabled
    this.getTask = getTask
    this.allowMemory = allowMemory
    this.sourceScopes = new Map()
  }

  available(context = {}, {preview: showTool = false, write = false} = {}) {
    if (context.in_home_workspace !== true || !context.workspace_id || !context.session_id || !context.persona_platform || context.memory_only) return false
    const settings = this.store.getDocument('settings')?.value
    if (!this.enabled() || settings?.enabled === false || settings?.memory?.enabled === false
      || settings?.memory?.disabled_workspace_ids?.includes(context.workspace_id)) return false
    if (context.read_memory === false || this.allowMemory?.(context, 'read') === false) return false
    if (write && (this.store.readOnly || context.write_memory === false || this.allowMemory?.(context, 'write') === false)) return false
    const task = this.getTask(context.session_id)
    if (task) {
      if (task.done || task.blocked || task.unknown || task.controls?.signal?.aborted || task.study_closing || task.maintenance_kind || task.batch?.kind !== 'activity.explore' || !PLATFORM_OPERATIONS[task.batch.platform]) return false
      return showTool || task.input_bound === true && task.user_committed === true && context.autonomous === true && context.task_id === task.batch.id && !!context.source_scope
    }
    if (context.platform !== 'harness') return false
    return showTool || context.owner_authorized === true && !!context.source_scope
  }

  _scope(context) {
    return stringifyJson([context.workspace_id, context.session_id, context.source_scope])
  }

  _proof(id, platform, since = historyStart(this.store)) {
    const row = this.store.db.prepare(`SELECT id, platform, conversation_id, ref, source_message_id, source_json, source_type, source_at, direction, CAST(text AS BLOB) AS bytes FROM evidence
      WHERE id=? AND direction='observation' AND source_type='platform' AND visibility='public' AND status='confirmed' AND confirmation='source_observation'`).get(id)
    if (!row || platform && row.platform !== platform || !inHistoryWindow(row.source_at, since)) return null
    if (row.platform === 'tieba' ? !PUBLIC_TIEBA.test(row.ref) : row.platform !== 'bilibili' || !PUBLIC_BILIBILI.test(row.ref)) return null
    const source = JSON.parse(row.source_json)
    if (source.pipeline !== 'trusted-source-read' || source.kind !== 'platform_read' || source.explicit !== true) return null
    const proof={...row,text:Buffer.from(row.bytes).toString('utf8')}
    return learningSourceExcluded(this.store,proof,undefined,{requireKnown:true})?null:proof
  }

  observeRead(platform, operation, value, context) {
    if (!PLATFORM_OPERATIONS[platform]?.has(operation) || !isPlainObject(value) || !this.available(context, {write: true})) return
    assertRunActive()
    const scope = this._scope(context)
    const ids = new Set(this.sourceScopes.get(scope) ?? [])
    for (const id of evidenceRows(value, platform, operation).slice(0, MAX_SOURCES)) {
      if (typeof id !== 'string' || !this._proof(id, platform)) continue
      ids.delete(id)
      ids.add(id)
    }
    if (!ids.size) return
    this.sourceScopes.delete(scope)
    this.sourceScopes.set(scope, [...ids].slice(-MAX_SOURCES))
    while (this.sourceScopes.size > MAX_OPEN_SCOPES) this.sourceScopes.delete(this.sourceScopes.keys().next().value)
  }

  _sourceIds(context) {
    return this.sourceScopes.get(this._scope(context)) ?? []
  }

  _sourceList(context) {
    const items = []
    for (const id of [...this._sourceIds(context)].reverse()) {
      const row = this._proof(id)
      if (!row) continue
      const source = fragments(row).find(text => text.trim().length >= 4)
      if (!source) continue
      items.push({evidence_id: row.id, platform: row.platform, ref: row.ref, excerpt: preview(source, 144), narrator: '原作者'})
      if (items.length >= 12) break
    }
    return items
  }

  _sourceLinks(input, context) {
    if (!Array.isArray(input) || !input.length || input.length > 3) throw new Error('持续兴趣每次需提供1到3条本轮真实材料')
    const available = new Set(this._sourceIds(context)), used = new Set()
    return input.map(item => {
      fields(item, ['evidence_id', 'quote'], '持续兴趣来源')
      const id = identifier(item.evidence_id, 'evidence_id'), quote = clean(item.quote, '来源原句', 144, true)
      const source = available.has(id) && !used.has(id) ? this._proof(id) : null
      if (!source || quote.length < 4 || !fragments(source).some(text => text.replace(/\s+/gu, ' ').includes(quote))) throw new Error('请引用本轮读取的真实原句，不能跨轮引用旧文、私聊、标题或自动转写')
      used.add(id)
      return {evidence_id: id, quote, platform: source.platform, ref: source.ref}
    })
  }

  *_latest(since, status) {
    const records = this.store.db.prepare(`SELECT metadata_json FROM (
      SELECT metadata_json, rowid, row_number() OVER (PARTITION BY json_extract(metadata_json, '$.interest.id') ORDER BY rowid DESC) AS version_rank
      FROM journal_events WHERE platform='harness' AND conversation_id=? AND event_type='learning' AND source_type=?
    ) WHERE version_rank=1 AND CASE WHEN ? IS NULL THEN json_extract(metadata_json, '$.interest.status')<>'resolved'
      ELSE json_extract(metadata_json, '$.interest.status')=? END ORDER BY rowid DESC`)
    for (const row of records.iterate(JOURNAL_CONVERSATION, SOURCE_TYPE, status ?? null, status ?? null)) {
      const {interest} = JSON.parse(row.metadata_json)
      if (this._visible(interest, since)) yield recalledInterest(interest, since)
    }
  }

  _versions(id) {
    return this.store.db.prepare(`SELECT metadata_json FROM journal_events WHERE platform='harness' AND conversation_id=?
      AND event_type='learning' AND source_type=? AND json_extract(metadata_json, '$.interest.id')=? ORDER BY rowid DESC`)
  }

  *_history(id, since) {
    for (const row of this._versions(id).iterate(JOURNAL_CONVERSATION, SOURCE_TYPE, id)) {
      const {interest} = JSON.parse(row.metadata_json)
      if (this._visible(interest, since)) yield recalledInterest(interest, since)
    }
  }

  _visible(interest, since = historyStart(this.store)) {
    if (!interest?.sources?.length || !inHistoryWindow(interest.updated_at, since)) return false
    return interest.sources.every(source => this._proof(source.evidence_id, source.platform, since))
  }

  _current(id) {
    const row = this._versions(id).get(JOURNAL_CONVERSATION, SOURCE_TYPE, id)
    if (!row) return null
    const {interest} = JSON.parse(row.metadata_json)
    return this._visible(interest) ? interest : null
  }

  _list({status, limit, offset} = {}) {
    const since = historyStart(this.store)
    if (status !== undefined) choice(status, STATUSES, 'status')
    const page = pageRecords(this._latest(since, status), {limit, offset})
    if (status !== undefined) return page
    return {...page, recently_resolved: pageRecords(this._latest(since, 'resolved'), {limit: SUMMARY_LIMIT}).items}
  }

  _record(interest, key, at, provenance) {
    this.store.appendJournalEvent({
      event_key: key, source_type: SOURCE_TYPE, event_type: 'learning', visibility: 'owner', direction: 'internal',
      platform: 'harness', conversation_id: JOURNAL_CONVERSATION, source_at: at, text: '',
      metadata: {provenance, interest},
    })
    return {recorded: true, interest: recalledInterest(interest, historyStart(this.store))}
  }

  _assertTopicAvailable(topic, id) {
    const label = topic.normalize('NFKC').toLowerCase()
    for (const item of this._latest(historyStart(this.store))) {
      if (item.id !== id && item.topic.normalize('NFKC').toLowerCase() === label) throw new Error('同名兴趣已存在，请续写原记录')
    }
  }

  _changeStatus({id, expected_revision, status}, context) {
    const requestedId = interestId(id)
    integer(expected_revision, 'expected_revision', 1)
    choice(status, STATUSES, 'status')
    const key = 'native:interest:status:' + digest(stringifyJson([this._scope(context), requestedId, expected_revision, status]))
    return this.store.transaction(() => {
      assertRunActive()
      const recorded = this.store.db.prepare('SELECT metadata_json FROM journal_events WHERE event_key=?').get(key)
      const repeated = recorded && JSON.parse(recorded.metadata_json).interest
      if (this._visible(repeated)) return {recorded: true, duplicate: true, interest: recalledInterest(repeated, historyStart(this.store))}
      const old = this._current(requestedId)
      if (old?.revision !== expected_revision) throw new Error('兴趣记录已变化或不在当前可见范围，先读最新版本')
      if (old.status === status) return {recorded: false, interest: recalledInterest(old, historyStart(this.store))}
      if (old.status === 'resolved' && status !== 'resolved') this._assertTopicAvailable(old.topic, requestedId)
      const at = this.now()
      const interest = {...old, status, revision: old.revision + 1, updated_at: at, change_kind: 'status'}
      return this._record(interest, key, at, 'assistant_interest_status')
    })
  }

  _save(input, context) {
    fields(input, SAVE_FIELDS, '持续兴趣记录')
    const requestedId = input.id === undefined ? '' : interestId(input.id)
    if (requestedId) integer(input.expected_revision, 'expected_revision', 1)
    else if (input.expected_revision !== undefined) throw new Error('新增兴趣无需版本号')
    const topic = clean(input.topic, '主题', 64, true), question = clean(input.question, '问题', 160, true)
    const discovery = clean(input.discovery, '新发现', 320, true)
    const viewChange = clean(input.view_change ?? '', '观点变化', 240)
    const nextStep = clean(input.next_step ?? '', '下一步', 160)
    const status = input.status === undefined ? null : choice(input.status, STATUSES, 'status')
    const sources = this._sourceLinks(input.sources, context)
    const original = {topic, question, discovery, view_change: viewChange, next_step: nextStep, status, sources}
    const key = 'native:interest:' + digest(stringifyJson([this._scope(context), requestedId, input.expected_revision ?? 0, original]))
    return this.store.transaction(() => {
      assertRunActive()
      const recorded = this.store.db.prepare('SELECT metadata_json FROM journal_events WHERE event_key=?').get(key)
      const repeated = recorded && JSON.parse(recorded.metadata_json).interest
      if (this._visible(repeated)) return {recorded: true, duplicate: true, interest: recalledInterest(repeated, historyStart(this.store))}
      const old = requestedId && this._current(requestedId)
      if (requestedId && old?.revision !== input.expected_revision) throw new Error('兴趣记录已变化或不在当前可见范围，先读最新版本再继续更新')
      const effectiveStatus = status ?? old?.status ?? 'active'
      if (effectiveStatus === 'active' && !nextStep) throw new Error('继续关注时，请记录下一步要弄清的事')
      if (effectiveStatus !== 'resolved' && (!old || old.status === 'resolved' || old.topic !== topic)) this._assertTopicAvailable(topic, requestedId)
      const at = this.now(), interest = {
        ...original, status: effectiveStatus, id: old?.id ?? 'interest-' + randomUUID(), revision: (old?.revision ?? 0) + 1,
        previous_view_change: viewChange ? '' : old?.view_change || old?.previous_view_change || '', updated_at: at,
        change_kind: 'discovery',
      }
      return this._record(interest, key, at, 'assistant_reflection_on_public_source')
    })
  }

  run(args, context) {
    if (!isPlainObject(args)) throw new Error('持续兴趣需要明确的操作参数')
    const operation = choice(args.operation, ['list', 'read', 'sources', 'save', 'set_status'], 'operation')
    if (!this.available(context, {write: operation === 'save' || operation === 'set_status'})) throw new Error('持续兴趣仅用于欧鲸鲸的家和本插件当前探索活动')
    const controls = this.getTask(context.session_id)?.controls
    if (controls) assertRunActive({...controls, now: this.now})
    if (operation === 'save') {
      const {operation: ignored, ...input} = args
      return this._save(input, context)
    }
    if (operation === 'set_status') {
      fields(args, ['operation', 'id', 'expected_revision', 'status'], '持续兴趣状态')
      return this._changeStatus(args, context)
    }
    fields(args, operation === 'read' ? ['operation', 'id', 'limit', 'offset'] : operation === 'list' ? ['operation', 'status', 'limit', 'offset'] : ['operation'], '持续兴趣')
    if (operation === 'sources') return {items: this._sourceList(context)}
    if (operation === 'read') {
      const {items: versions, next_offset} = pageRecords(this._history(interestId(args.id), historyStart(this.store)), args)
      return {versions, next_offset}
    }
    return this._list(args)
  }

  context(trusted) {
    const exploration = trusted && this.getTask(trusted.session_id)?.batch?.kind === 'activity.explore'
    if (!this.available(trusted, {preview: exploration})) return ''
    const active = this._list({status: 'active', limit: SUMMARY_LIMIT}).items
    const items = [...active, ...(exploration && active.length < SUMMARY_LIMIT ? this._list({status: 'paused', limit: SUMMARY_LIMIT - active.length}).items : [])]
    if (!items.length) return exploration ? '【持续兴趣】真读到新材料，而且有想继续追的问题，可以用companion_interests留一笔；没有新收获就跳过。' : ''
    if (!exploration) return '【持续兴趣】有需要再用companion_interests查自己的旧想法和公开材料。正在关注：'+items.map(item => preview(item.topic, 22)).join('、')+'。'
    const hints = items.map(item => {
      const change = item.view_change || item.previous_view_change
      return `${preview(item.topic, 19)}（${STATUS_LABELS[item.status]}）${item.status === 'active' ? '，已有线索 '+preview(item.discovery, 25)+(change ? '，改想 '+preview(change, 20) : '')+(item.next_step ? '，再看 '+preview(item.next_step, 20) : '') : ''}`
    })
    return '【持续兴趣】'+hints.join('；')+'。顺着仍好奇的地方找新材料，也可以被眼前的新事吸引。有新线索时记发现，想暂放或拾起旧兴趣时只改关注状态。'
  }
}

const string = (maxLength) => ({type: 'string', maxLength})

export function nativeInterestTool(service, {resolveContext, assertMutable}) {
  return {
    name: 'companion_interests',
    description: '自己的持续兴趣，只在相关时用。list按状态看兴趣和id、revision，read看同一兴趣的历史。两者用next_offset续页。sources找本轮真实公开材料，save记一笔新发现，引用本轮原句。想暂放、拾起或结束已有兴趣时用set_status，只填id、expected_revision和status（active、paused或resolved），无需写新发现。不要把作者观点当自己的经历。',
    parameters: {
      type: 'object', required: ['operation'], additionalProperties: false,
      properties: {
        operation: {type: 'string', enum: ['list', 'read', 'sources', 'save', 'set_status']},
        id: string(45), expected_revision: {type: 'integer', minimum: 1}, topic: string(64), question: string(160),
        limit: {type: 'integer', minimum: 1, maximum: PAGE_LIMIT}, offset: {type: 'integer', minimum: 0},
        discovery: string(320), view_change: string(240), next_step: string(160), status: {type: 'string', enum: STATUSES},
        sources: {type: 'array', minItems: 1, maxItems: 3, items: {
          type: 'object', required: ['evidence_id', 'quote'], additionalProperties: false,
          properties: {evidence_id: string(240), quote: string(144)},
        }},
      },
    },
    output: {schema: {type: 'object', additionalProperties: true}, render: (_args, value) => [{type: 'text', text: stringifyJson(value)}]},
    async execute(args, exec) {
      if (args?.operation === 'save' || args?.operation === 'set_status') assertMutable()
      return service.run(args, resolveContext(exec))
    },
  }
}
