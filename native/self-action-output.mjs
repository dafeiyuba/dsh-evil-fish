import {correctNativeSelfActionClaims} from './self-action-claims.mjs'

function incompleteStatus(fact) {
  if (fact.status === 'confirmed'||fact.status==='state_verified') return null
  if (fact.status === 'submitted_unconfirmed') return fact.record_status === 'unknown' ? 'unknown' : 'submitted'
  if (fact.status === 'rejected' || fact.record_status === 'failed' || fact.record_status === 'blocked') return 'failed'
  if (fact.record_status === 'queued' || fact.record_status === 'leased') return 'queued'
  if (fact.record_status === 'draft') return 'unverified'
  return null
}

export const hasIncompleteNativeTurnAction=evidence=>evidence?.scope==='current_turn'&&evidence.operations.some(incompleteStatus)

/** Reconcile only a claim that can be tied to one real action from the same
 * turn. Prior experiences, other scopes and ambiguous multiple actions are
 * deliberately left to the separate evidence prompt. */
export function reconcileNativeSelfActionOutput(text, evidence, platform, target) {
  const operations = evidence?.scope === 'current_turn' ? evidence.operations ?? [] : []
  if (!operations.some(incompleteStatus)) return {text, corrections:[]}
  const expected_kind = operations.length === 1 ? operations[0].kind : undefined
  return correctNativeSelfActionClaims(text, {
    scope:{platform,expected_kind,target},
    resolve(claim){
      if (claim.time === 'earlier'||!claim.target_hint&&/(?:给|回|发给)(?:他|她|别人)/u.test(text.slice(claim.start,claim.end))) return null
      const matches = operations.filter(fact => fact.kind === claim.kind && Object.entries(claim.target_hint ?? {}).every(([key,value]) => (fact.verification_target?.[key]??fact[key]) === value))
      if (matches.length !== 1) return null
      const status = incompleteStatus(matches[0])
      return status ? {status,scope_verified:true} : null
    },
  })
}

/** Keep the provider's events verbatim unless a short text block contains a
 * claim that the caller can directly disprove from a pending current action. */
export async function* reconcileNativeSelfActionStream(stream,verify) {
  let pending=[],text=''
  function* flush(){
    if(!pending.length)return
    const output=verify(text)
    if(output.corrections.length)yield {...pending[0],text:output.text}
    else yield* pending
    pending=[];text=''
  }
  for await(const part of stream){
    if(part?.type!=='text-delta'||typeof part.text!=='string'){
      yield* flush();yield part;continue
    }
    if(pending.length&&pending[0].index!==part.index)yield* flush()
    if(text.length+part.text.length>1600){yield* flush();yield part;continue}
    pending.push(part);text+=part.text
  }
  yield* flush()
}
