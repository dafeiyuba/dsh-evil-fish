import { createHash } from 'node:crypto'
import { NativeMemory } from './memory.mjs'

const replyKinds = { qq: 'qq.send', tieba: 'tieba.reply', bilibili: 'bilibili.reply' }
const sourceType = 'native_reply_feedback'
const uid = value => typeof value === 'string' && /^[1-9]\d*$/.test(value)
const messageId = (platform, value) => uid(value) || platform === 'qq' && typeof value === 'string' && /^-[1-9]\d*$/.test(value) && value !== '-1'
const feedbackKey = ({platform,self_uid,conversation_id,source_message_id}) => 'reply-feedback:' + createHash('sha256').update(JSON.stringify([platform,self_uid,conversation_id,source_message_id])).digest('hex')

function feedbackKind(text) {
  const opening = text.trimStart().slice(0, 180)
  const first = /^[^。！!？?\n]*/.exec(opening)[0]
  if (/[？?]/.test(opening[first.length] ?? '')) return 'followup'
  if (/^你(?:刚才|上条|上一条|前面)?(?:(?:把我)?(?:认|记|理解)错了|误会我了|误解了我的意思)(?=$|[，,；;：:\s])/.test(first)) return 'correction'
  if (/^我(?:刚才|之前)?(?:说的是|指的是|的意思是)[^，,；;]{1,80}[，,；;]\s*不是\s*\S/.test(first)) return 'correction'
  return 'followup'
}

function qqRecipientMatches(store, target, { conversation_id, actor_uid }) {
  if (target.conversation_id !== conversation_id || target.origin !== 'reply' || target.share_intent_id) return false
  if (conversation_id === 'private:' + actor_uid) return true
  if (!/^group:[1-9]\d*$/.test(conversation_id)) return false

  if (!Array.isArray(target.segments)) return false
  const recipients = [...new Set(target.segments.filter(part => part.type === 'at').map(part => part.user_id))]
  if (recipients.some(recipient => recipient !== actor_uid)) return false
  const quotes = [...new Set(target.segments.filter(part => part.type === 'reply').map(part => part.message_id))]
  if (quotes.length === 0) return recipients.length === 1
  if (quotes.length !== 1 || !messageId('qq', quotes[0])) return false
  const row = store.db.prepare('SELECT id,target_json,metadata_json FROM actions WHERE id=? AND platform=? AND kind=?')
    .get('qq-inbound:' + createHash('sha256').update(conversation_id + '\0' + quotes[0]).digest('hex'), 'qq', 'qq.inbound')
  if (!row) return false
  const proof = JSON.parse(row.metadata_json)
  return JSON.parse(row.target_json).conversation_id === conversation_id && proof.record_type === 'qq_inbound' &&
    proof.source_message_id === quotes[0] && proof.actor_uid === actor_uid
}

function publicationMatches(store, target, receipt, proof) {
  if (proof.platform === 'qq') return qqRecipientMatches(store, target, proof)
  if (proof.platform === 'tieba') {
    const { thread_id, post_id, topic_author_uid } = proof.location ?? {}
    if (!uid(thread_id) || !uid(post_id) || proof.conversation_id !== `thread:${thread_id}:${post_id}` ||
        target.thread_id !== thread_id || receipt.thread_id !== undefined && receipt.thread_id !== thread_id) return false
    if (proof.parent_message_id === post_id) {
      return !target.post_id && !target.sub_reply_id && !target.reply_uid && !receipt.parent_post_id &&
        !receipt.parent_sub_reply_id && !receipt.reply_uid && topic_author_uid === proof.actor_uid
    }
    return target.post_id === post_id && receipt.parent_post_id === post_id &&
      (target.sub_reply_id ?? '') === (receipt.parent_sub_reply_id ?? '') && receipt.reply_uid === proof.actor_uid
  }
  const { object_type, object_id, root_reply_id, parent_reply_id, parent_reply_author_uid } = proof.location ?? {}
  return [object_type, object_id, root_reply_id, parent_reply_id].every(uid) &&
    proof.conversation_id === `comment:${object_type}:${object_id}:${root_reply_id}` &&
    (target.channel ?? 'comment') === 'comment' && (target.object_type ?? '1') === object_type && target.object_id === object_id &&
    target.root_reply_id === root_reply_id && target.parent_reply_id === parent_reply_id && parent_reply_author_uid === proof.actor_uid
}

/** Called only by native adapters after verifying the inbound message and parent against platform data. */
export function recordNativeReplyFeedback(store, proof) {
  const { platform, self_uid, actor_uid, parent_author_uid, source_message_id, parent_message_id, source_at, conversation_id, text } = proof
  if (!Object.hasOwn(replyKinds, platform) || !uid(self_uid) || !uid(actor_uid) || actor_uid === self_uid || parent_author_uid !== self_uid ||
      !messageId(platform, source_message_id) || !messageId(platform, parent_message_id) || source_message_id === parent_message_id ||
      !Number.isSafeInteger(source_at) || source_at <= 0 || typeof conversation_id !== 'string' || typeof text !== 'string') return false

  const key = feedbackKey(proof)
  return store.transaction(() => {
    if (store.db.prepare('SELECT 1 FROM journal_events WHERE event_key=?').get(key)) return false
    const matching = store.db.prepare(`SELECT id,target_json,receipt_json,confirmed_at,metadata_json FROM actions
      WHERE platform=? AND kind=? AND status='confirmed' AND json_extract(receipt_json,'$.server_id')=?`).all(platform, replyKinds[platform], parent_message_id)
      .filter(row => {
        const receipt = JSON.parse(row.receipt_json)
        if (receipt.source !== 'server_receipt' || receipt.accepted !== true || receipt.rejected === true ||
            receipt.code !== undefined && receipt.code !== 0 || receipt.visible === false) return false
        const metadata = JSON.parse(row.metadata_json)
        const publishedAt = receipt.readback?.source_at ?? metadata.attempted_at ?? row.confirmed_at
        return Number.isSafeInteger(publishedAt) && publishedAt > 0 && publishedAt <= source_at + 999 &&
          publicationMatches(store, JSON.parse(row.target_json), receipt, proof)
      })
    if (matching.length !== 1) return false

    const event = store.appendJournalEvent({ event_key: key, event_type: 'log', platform, direction: 'observation', status: 'recorded',
      visibility: 'owner', text: '', source_at, source_type: sourceType,
      metadata: { subtype: 'reply_feedback', kind: feedbackKind(text) } })
    new NativeMemory(store)._relate('journal_event', event.id, 'reply_feedback_for', 'action', matching[0].id)
    return true
  })
}

/** Recover the action linked when a native collector verified this exact reply. */
export function nativeReplyFeedbackParent(store,{platform,self_uid,conversation_id,source_message_id,source_at}) {
  const key=feedbackKey({platform,self_uid,conversation_id,source_message_id})
  const rows=store.db.prepare(`SELECT r.object_id FROM journal_events j JOIN relations r ON r.subject_id=j.id
    WHERE j.event_key=? AND j.platform=? AND j.source_at=? AND j.source_type=? AND j.status='recorded'
    AND r.subject_kind='journal_event' AND r.relation='reply_feedback_for' AND r.object_kind='action' LIMIT 2`)
    .all(key,platform,source_at,sourceType)
  return rows.length===1?rows[0].object_id:null
}

export function nativeReplyFeedbackSummaries(store, actionIds) {
  const ids = [...new Set(actionIds.filter(id => typeof id === 'string' && id))]
  if (!ids.length) return new Map()
  const rows = store.db.prepare(`SELECT r.object_id AS id,
    COUNT(CASE WHEN json_extract(j.metadata_json,'$.kind')='followup' THEN 1 END) AS followups,
    COUNT(CASE WHEN json_extract(j.metadata_json,'$.kind')='correction' THEN 1 END) AS corrections
    FROM relations r JOIN journal_events j ON j.id=r.subject_id
    WHERE r.object_kind='action' AND r.object_id IN (${ids.map(() => '?').join(',')})
      AND r.relation='reply_feedback_for' AND r.subject_kind='journal_event'
      AND j.event_type='log' AND j.status='recorded' AND j.source_type=?
    GROUP BY r.object_id`).all(...ids, sourceType)
  return new Map(rows.map(({ id, followups, corrections }) => [id, { followups, corrections }]))
}

export function nativeReplyFeedbackSummary(store, actionId) {
  return nativeReplyFeedbackSummaries(store, [actionId]).get(actionId) ?? { followups: 0, corrections: 0 }
}
