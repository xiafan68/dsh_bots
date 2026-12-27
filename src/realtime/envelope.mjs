import { randomUUID } from 'node:crypto'

export const CHANNELS = Object.freeze({
  INTERACTIVE: 'interactive', // P0: user input, interrupt, stop, goal change
  EXECUTION: 'execution',     // P1: task started, waiting_user, intermediate_result, completed, failed
  BACKGROUND: 'background',   // P2: high-frequency tool progress, heartbeats (coalesced)
})

export const CHANNEL_PRIORITY = Object.freeze({
  [CHANNELS.INTERACTIVE]: 0,
  [CHANNELS.EXECUTION]: 1,
  [CHANNELS.BACKGROUND]: 2,
})

export const EVENT_TYPES = Object.freeze({
  USER_MESSAGE: 'user.message',
  VOICE_TRANSCRIPT: 'voice.transcript',
  USER_INTERRUPT: 'user.interrupt',
  USER_CONTROL: 'user.control',
  FAST_CONTINUATION: 'fast.continuation',
  ADAPTIVE_TOOLS_SETTLED: 'adaptive.tools_settled',
  TASK_STARTED: 'task.started',
  TASK_APPROVAL: 'task.approval',
  TASK_PROGRESS: 'task.progress',
  TASK_INTERMEDIATE: 'task.intermediate_result',
  TASK_WAITING_USER: 'task.waiting_user',
  TASK_COMPLETED: 'task.completed',
  DELIVERIES_READY: 'deliveries.ready',
  TASK_FAILED: 'task.failed',
})

export const COMMAND_TYPES = Object.freeze({
  TASK_SUBMIT: 'task.submit',
  TASK_UPDATE: 'task.update',
  TASK_PAUSE: 'task.pause',
  TASK_RESUME: 'task.resume',
  TASK_CANCEL: 'task.cancel',
})

const MAX_INLINE_TEXT = 2400

export function defaultChannelForEvent(eventType) {
  switch (eventType) {
    case EVENT_TYPES.USER_MESSAGE:
    case EVENT_TYPES.USER_INTERRUPT:
    case EVENT_TYPES.USER_CONTROL:
      return CHANNELS.INTERACTIVE
    case EVENT_TYPES.TASK_PROGRESS:
      return CHANNELS.BACKGROUND
    default:
      return CHANNELS.EXECUTION
  }
}

function sanitizePayload(payload) {
  if (!payload || typeof payload !== 'object') return {}
  const copy = { ...payload }
  for (const key of ['message', 'summary', 'detail', 'question', 'error']) {
    if (typeof copy[key] === 'string' && copy[key].length > MAX_INLINE_TEXT) {
      copy[key] = copy[key].slice(0, MAX_INLINE_TEXT) + '…'
      copy.truncated = true
    }
  }
  return copy
}

export function createEventEnvelope({
  eventId,
  eventType,
  conversationId,
  taskId = null,
  taskRevision = 1,
  executionId = null,
  sequence = 0,
  channel,
  timestamp = Date.now(),
  payload = {},
}) {
  if (!eventType || typeof eventType !== 'string') {
    throw new Error('eventType is required')
  }
  if (!conversationId || typeof conversationId !== 'string') {
    throw new Error('conversationId is required')
  }
  const resolvedChannel = channel && CHANNEL_PRIORITY[channel] !== undefined
    ? channel
    : defaultChannelForEvent(eventType)
  return Object.freeze({
    event_id: typeof eventId === 'string' && eventId.trim() ? eventId.trim() : `evt-${randomUUID()}`,
    event_type: eventType,
    channel: resolvedChannel,
    conversation_id: conversationId,
    task_id: taskId ? String(taskId) : null,
    task_revision: Number.isInteger(taskRevision) && taskRevision >= 1 ? taskRevision : 1,
    execution_id: executionId ? String(executionId) : null,
    sequence: Number.isInteger(sequence) && sequence >= 0 ? sequence : 0,
    timestamp: Number.isFinite(timestamp) ? Math.trunc(timestamp) : Date.now(),
    payload: Object.freeze(sanitizePayload(payload)),
  })
}

/**
 * Revision & Execution Fence (Proposal §6.2 & §10):
 * Late events from an older `task_revision`, a canceled task, or a superseded
 * `execution_id` must be quarantined so they never pollute the user's current view.
 */
export function checkEventFence(envelope, task) {
  if (!envelope) return { ok: false, reason: 'empty_envelope' }
  if (!envelope.task_id) return { ok: true }
  if (!task) return { ok: false, reason: 'task_not_found' }
  if (task.status === 'canceled') {
    return { ok: false, reason: 'task_canceled' }
  }
  if (envelope.event_type === EVENT_TYPES.TASK_COMPLETED && task.deliveryRoundId &&
      envelope.execution_id && task.deliveryRoundId !== envelope.execution_id) {
    return { ok: false, reason: 'stale_execution' }
  }
  if (envelope.event_type === EVENT_TYPES.TASK_WAITING_USER && envelope.payload.questionId &&
      task.waitingUser?.id !== envelope.payload.questionId) return { ok:false, reason:'stale_question' }
  if (!task.activeRoundId && envelope.execution_id &&
      [EVENT_TYPES.TASK_PROGRESS, EVENT_TYPES.TASK_STARTED, EVENT_TYPES.TASK_APPROVAL, EVENT_TYPES.TASK_INTERMEDIATE].includes(envelope.event_type)) {
    return { ok:false, reason:'closed_execution' }
  }
  const currentRev = task.taskRevision || 1
  if (envelope.task_revision !== currentRev) {
    return {
      ok: false,
      reason: 'stale_revision',
      expectedRevision: currentRev,
      actualRevision: envelope.task_revision,
    }
  }
  if (
    task.activeRoundId &&
    envelope.execution_id &&
    envelope.execution_id !== task.activeRoundId
  ) {
    return {
      ok: false,
      reason: 'stale_execution',
      expectedExecutionId: task.activeRoundId,
      actualExecutionId: envelope.execution_id,
    }
  }
  return { ok: true }
}
