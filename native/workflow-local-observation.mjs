import {isWorkflowTurnStatus,workflowEventId,workflowTurnStatus} from './workflow-store.mjs'

export const LOCAL_WORKFLOW_INPUT='local_turn'
export const LOCAL_WORKFLOW_RESULT='local_turn_result'
const sessionReference=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,239}$/
// The trusted SDK message ID is an opaque reference without the delimiter
// used by existing manual task keys.
const messageReference=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,239}$/
const observationId=/^event:[a-f0-9]{64}$/
const time=value=>Number.isSafeInteger(value)&&value>0&&value<=8_640_000_000_000_000
const valid=(pattern,value)=>typeof value==='string'&&pattern.test(value)

/** Call only after the host verifies an opted-in owner's committed SDK input. */
export function recordLocalWorkflowInput(state,{sessionId,messageId,at}={}){
  if(!valid(sessionReference,sessionId)||!valid(messageReference,messageId)||!time(at))return null
  const source_key=workflowEventId('manual',sessionId+':'+messageId)
  return state.recordEvent({
    source:LOCAL_WORKFLOW_INPUT,source_key,platform:'harness',visibility:'owner',source_at:at,
  }).event.id
}

/** The host supplies only the SDK stop kind and its verified output flag. */
export function finishLocalWorkflowInput(state,{id,at,reasonKind,outputCommitted}={}){
  if(!valid(observationId,id)||!time(at)||typeof outputCommitted!=='boolean')return false
  const input=state.getEvent(id)
  if(input?.source!==LOCAL_WORKFLOW_INPUT||!time(input.envelope.source_at)||at<input.envelope.source_at)return false
  return !state.recordEvent({
    source:LOCAL_WORKFLOW_RESULT,source_key:id,platform:'harness',visibility:'owner',source_at:at,
    status:workflowTurnStatus(reasonKind),output_committed:outputCommitted,
  }).duplicate
}

/** Only enumerate safe metadata; absence of a finish is not a decision. */
export function projectLocalWorkflowStatus(inputAt,result){
  if(!result||!time(result.source_at)||result.source_at<inputAt||
    !isWorkflowTurnStatus(result.status)||typeof result.output_committed!=='boolean')
    return {status:'received',at:inputAt,output_committed:false}
  return {status:result.status,at:result.source_at,output_committed:result.output_committed}
}
