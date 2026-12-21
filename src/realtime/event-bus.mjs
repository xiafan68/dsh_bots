import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CHANNELS, EVENT_TYPES, createEventEnvelope } from './envelope.mjs'

function safeFileKey(id) {
  return String(id || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 120)
}

/**
 * Per-Conversation 3-priority Event Bus + Append-only JSONL Event Store.
 *
 * Guarantees:
 * - P0 (Interactive) always preempts queued P1 (Execution) & P2 (Background) events,
 *   and is never dropped.
 * - Within one Conversation, reducer/handler execution is strictly serialized;
 *   across different Conversations, execution runs in parallel.
 * - Duplicate `event_id` deliveries are idempotently ignored.
 * - Per-execution `sequence` watermarks reject out-of-order stale progress frames.
 * - Queued P2 `task.progress` frames for the same `(task_id, execution_id)` coalesce
 *   in place so tool bursts never cause queue buildup or block Fast responses.
 */
export function createRealtimeEventBus({ storageDir = '', log = () => {} } = {}) {
  const eventsDir = storageDir ? join(storageDir, 'realtime', 'events') : ''
  const mailboxes = new Map() // conversationId -> mailbox state
  const subscribers = new Map() // conversationId -> Set<handler>
  const globalListeners = new Set()

  function getMailbox(conversationId) {
    let box = mailboxes.get(conversationId)
    if (!box) {
      box = {
        conversationId,
        p0: [],
        p1: [],
        p2: [], // coalesced by key `${task_id}:${execution_id}`
        draining: false,
        pending: new Set(),
        seenIds: new Set(),
        seenOrder: [],
        execSeqWatermarks: new Map(), // executionId -> last sequence
        convSeq: 0,
        writeChain: Promise.resolve(),
      }
      mailboxes.set(conversationId, box)
    }
    return box
  }

  function rememberEventId(box, eventId) {
    if (box.seenIds.has(eventId)) return false
    box.seenIds.add(eventId)
    box.seenOrder.push(eventId)
    if (box.seenOrder.length > 500) {
      const oldest = box.seenOrder.shift()
      if (oldest) box.seenIds.delete(oldest)
    }
    return true
  }

  function persistEnvelope(box, envelope) {
    if (!eventsDir || envelope.channel === CHANNELS.BACKGROUND) return Promise.resolve()
    const record = { conv_seq: ++box.convSeq, ...envelope }
    // Earlier receipts are already in previous ticks. Keep the live envelope
    // intact for duplicate checks without growing the JSONL log quadratically.
    const steps = envelope.payload?.stepRecords
    if (envelope.event_type === EVENT_TYPES.FAST_CONTINUATION && steps?.length > 32) {
      record.payload = {...envelope.payload,stepRecords:steps.slice(-32),omittedSteps:steps.length - 32}
    }
    const next = box.writeChain.catch(() => {}).then(async () => {
      await mkdir(eventsDir, { recursive: true })
      const file = join(eventsDir, `${safeFileKey(box.conversationId)}.jsonl`)
      await appendFile(file, JSON.stringify(record) + '\n', 'utf8')
    }).catch((err) => {
      log('realtime event-store write failed', err)
    })
    box.writeChain = next
    return next
  }

  async function replayEvents(conversationId, { afterConvSeq = 0, limit = 200 } = {}) {
    if (!eventsDir) return []
    const file = join(eventsDir, `${safeFileKey(conversationId)}.jsonl`)
    try {
      const raw = await readFile(file, 'utf8')
      const rows = []
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if ((parsed.conv_seq || 0) > afterConvSeq) rows.push(parsed)
        } catch {
          /* skip corrupt line */
        }
      }
      return rows.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))
    } catch (err) {
      if (err?.code === 'ENOENT') return []
      throw err
    }
  }

  function dequeueNext(box) {
    if (box.p0.length > 0) return box.p0.shift()
    if (box.p1.length > 0) return box.p1.shift()
    if (box.p2.length > 0) return box.p2.shift()
    return null
  }

  async function drainMailbox(box) {
    if (box.draining) return
    box.draining = true
    try {
      while (true) {
        const envelope = dequeueNext(box)
        if (!envelope) break
        const handlers = subscribers.get(box.conversationId)
        if (handlers && handlers.size) {
          for (const handler of [...handlers]) {
            try {
              await handler(envelope)
            } catch (err) {
              log(`realtime bus handler error (${box.conversationId}, ${envelope.event_type})`, err)
            }
          }
        }
        for (const listener of [...globalListeners]) {
          try {
            listener(envelope)
          } catch {
            /* ignore observer error */
          }
        }
      }
    } finally {
      box.draining = false
      if (box.p0.length || box.p1.length || box.p2.length) {
        void drainMailbox(box)
      }
    }
  }

  function publish(input) {
    const envelope = input && input.event_id && input.event_type && input.conversation_id
      ? input
      : createEventEnvelope(input)
    const box = getMailbox(envelope.conversation_id)

    // 1. Idempotent deduplication by event_id
    if (!rememberEventId(box, envelope.event_id)) {
      return { accepted: false, reason: 'duplicate_event_id', envelope }
    }

    // 2. Per-execution sequence ordering check (drop out-of-order background frames,
    //    record watermark for execution events)
    if (envelope.execution_id && envelope.sequence > 0) {
      const prevSeq = box.execSeqWatermarks.get(envelope.execution_id) || 0
      if (envelope.sequence <= prevSeq && envelope.channel === CHANNELS.BACKGROUND) {
        return { accepted: false, reason: 'out_of_order_background', envelope }
      }
      if (envelope.sequence > prevSeq) {
        box.execSeqWatermarks.set(envelope.execution_id, envelope.sequence)
      }
    }

    // 3. Persist durable Interactive & Execution events asynchronously
    void persistEnvelope(box, envelope)

    // 4. Enqueue into priority lane (coalescing P2 progress by task + execution)
    if (envelope.channel === CHANNELS.INTERACTIVE) {
      box.p0.push(envelope)
    } else if (envelope.channel === CHANNELS.EXECUTION) {
      box.p1.push(envelope)
    } else {
      const coalesceKey = `${envelope.task_id || ''}:${envelope.execution_id || ''}:${envelope.event_type}`
      const existingIdx = box.p2.findIndex(
        (item) => `${item.task_id || ''}:${item.execution_id || ''}:${item.event_type}` === coalesceKey,
      )
      if (existingIdx >= 0) box.p2[existingIdx] = envelope
      else box.p2.push(envelope)
    }

    queueMicrotask(() => { void drainMailbox(box) })
    return { accepted: true, envelope }
  }

  function subscribe(conversationId, handler) {
    if (!conversationId || typeof handler !== 'function') return () => {}
    let set = subscribers.get(conversationId)
    if (!set) {
      set = new Set()
      subscribers.set(conversationId, set)
    }
    set.add(handler)
    const box = mailboxes.get(conversationId)
    if (box && (box.p0.length || box.p1.length || box.p2.length)) {
      queueMicrotask(() => { void drainMailbox(box) })
    }
    return () => {
      const cur = subscribers.get(conversationId)
      if (!cur) return
      cur.delete(handler)
      if (!cur.size) subscribers.delete(conversationId)
    }
  }

  function onAny(listener) {
    if (typeof listener !== 'function') return () => {}
    globalListeners.add(listener)
    return () => globalListeners.delete(listener)
  }

  function background(conversationId, run) {
    const box = getMailbox(conversationId)
    const work = Promise.resolve().then(run)
      .catch(err => log('realtime background execution failed', err))
      .finally(() => box.pending.delete(work))
    box.pending.add(work)
  }

  async function flush(conversationId) {
    const box = mailboxes.get(conversationId)
    if (!box) return
    while (box.pending.size || box.draining || box.p0.length || box.p1.length || box.p2.length) {
      await new Promise((r) => setTimeout(r, 10))
    }
    await box.writeChain
  }

  function dispose() {
    subscribers.clear()
    globalListeners.clear()
    mailboxes.clear()
  }

  return {
    publish,
    subscribe,
    onAny,
    replayEvents,
    background,
    flush,
    dispose,
  }
}
