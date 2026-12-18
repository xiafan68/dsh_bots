import { randomUUID } from 'node:crypto'
import { CHANNELS, EVENT_TYPES, checkEventFence, createEventEnvelope } from './envelope.mjs'
import { executeFastTool } from './fast-tools.mjs'

const MAX_FAST_HOPS = 6

function extractUserText(message) {
  if (!message) return ''
  if (typeof message === 'string') return message.trim()
  const content = message.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n\n')
    .trim()
}

export function createLocalEventSession(id, { cwd } = {}, onEvent = null) {
  const events = []
  const header = Object.freeze({
    version: 4,
    id,
    createdAt: Date.now(),
    ...(cwd ? { cwd } : {}),
    isSeeded: false,
  })
  const session = {
    id,
    header,
    inheritedEventCount: 0,
    get seq() {
      return events.length
    },
    append(type, data, opts = {}) {
      const event = Object.freeze({
        seq: events.length,
        time: Date.now(),
        type,
        data: structuredClone(data),
        ...(opts && opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
      })
      events.push(event)
      if (typeof onEvent === 'function') {
        try { onEvent(session, event) } catch { /* ignore */ }
      }
      return event
    },
    snapshotEvents(from = 0, to = events.length) {
      return events.slice(from, to)
    },
    ownEvents() {
      return [...events]
    },
    events,
  }
  return session
}

function tryRequire(ctx, pkg) {
  try {
    if (ctx && typeof ctx.require === 'function') return ctx.require(pkg)
  } catch {
    /* optional host package */
  }
  return null
}

/**
 * RealtimeFastAgent (V3 — Continuous Event Loop + Fast Tools + P0 Beat-1 Immediate Reply):
 *
 * - Implements DSH's public `Agent` contract over a real `Session` so DSH's native
 *   Session Chat UI renders it 100% natively without touching DSH core.
 * - Whenever a user message arrives (`P0 Interactive`), Beat 1 ALWAYS streams an
 *   immediate reply and closes the foreground UI turn (`status -> 'idle'`) right away.
 * - Any `FAST_TOOLS` called in Beat 1 (or in Slow Event beats) execute in the
 *   background and enqueue `fast.continuation` ticks (`P1`, up to `MAX_FAST_HOPS`)
 *   so Fast Runtime's Event Loop keeps spinning autonomously!
 * - If a new `P0` user message arrives while background continuation ticks are queued,
 *   `P0` preempts `P1` immediately, inheriting completed `recentToolFacts` and
 *   discarding obsolete unexecuted continuation ticks from the older `userEpoch`.
 */
export function createRealtimeFastAgent({
  ctx,
  sessionId,
  session,
  botId,
  workspaceId,
  initialModelSelection = null,
  eventBus,
  contextManager,
  policy,
  toolEnv, // { store, service, memory, coordinator }
  onProgressFrame,
  getBot,
  getPeerContext,
  log = () => {},
}) {
  const dshLlm = tryRequire(ctx, '@deepseek-ai/dsh-llm')
  const dshScope = tryRequire(ctx, '@deepseek-ai/dsh-scope')

  const scope = dshScope && typeof dshScope.createScope === 'function' && ctx
    ? dshScope.createScope(ctx, 'realtime-fast-agent')
    : null
  const agentCtx = scope?.ctx || ctx || { get: () => null }

  let status = 'idle'
  let turnCounter = (() => {
    try {
      if (ctx?.get?.('agents', false)?.turnBoundaryOf) {
        return ctx.get('agents', false).turnBoundaryOf(session).lastTurn || 0
      }
      let maxTurn = 0
      const snap = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      for (const ev of snap) {
        if (ev?.type === 'turn/start' && typeof ev.data?.turn === 'number') {
          maxTurn = Math.max(maxTurn, ev.data.turn)
        }
      }
      return maxTurn
    } catch {
      return 0
    }
  })()

  let streamRevision = 0
  let attemptCounter = 0
  let activeTurnAbort = null
  let activeTurnCancelCause = null
  let activeBeatKind = null // 'user' | 'continuation' | 'slow_event' | null
  let activeBeatUiOpened = false
  let idleWaiters = []
  let disposed = false

  // Preemption epoch: incremented whenever a new P0 user message is admitted
  let userEpoch = 0
  const recentToolFacts = [] // ring buffer of recent fast tool executions [{ name, args, output, at }]

  let currentModel = initialModelSelection && initialModelSelection.provider && initialModelSelection.model
    ? { ...initialModelSelection }
    : null

  const inboxState = {
    'next-turn': [],
    'next-step': [],
  }

  let agentRef = null
  const carrierOf = () => {
    if (dshScope && typeof dshScope.scopeTarget === 'function' && agentRef) {
      try { return dshScope.scopeTarget(agentRef, agentRef) } catch { /* fallback */ }
    }
    return agentRef
  }

  function emitHostAgentEvent(eventName, payload) {
    if (!ctx) return
    const fullPayload = { agent: agentRef, ...payload }
    try {
      if (ctx.events && typeof ctx.events.dispatch === 'function') {
        const args = [carrierOf(), eventName, fullPayload]
        for (const cb of ctx.events.dispatch('emit', args)) {
          try { cb(...args) } catch { /* isolate listener error */ }
        }
        return
      }
      if (typeof ctx.emit === 'function') {
        ctx.emit(eventName, fullPayload)
      }
    } catch { /* ignore */ }
  }

  function setStatus(next) {
    if (status === next) return
    status = next
    emitHostAgentEvent('agent/status', { status: next })
    if (next === 'idle' && idleWaiters.length) {
      const waiters = idleWaiters
      idleWaiters = []
      for (const resolve of waiters) resolve()
    }
  }

  function appendInboxSplice(target, start, removedCount, inserted, canceled = false) {
    const list = inboxState[target]
    const clampedStart = Math.max(0, Math.min(list.length, start))
    const clampedRemove = Math.max(0, Math.min(list.length - clampedStart, removedCount))
    const removed = list.splice(clampedStart, clampedRemove, ...inserted)
    try {
      session.append('agent/inbox/spliced', {
        target,
        start: clampedStart,
        ...(clampedRemove > 0 ? { removedCount: clampedRemove } : {}),
        inserted,
        ...(canceled && clampedRemove > 0 ? { outcome: 'canceled' } : {}),
      })
    } catch (err) {
      log('realtime inbox splice append skipped', err)
    }
    for (const msg of inserted) emitHostAgentEvent('agent/inbox/inserted', { message: msg })
    if (canceled) {
      for (const msg of removed) emitHostAgentEvent('agent/inbox/discarded', { message: msg })
    }
    return removed
  }

  const inbox = {
    get nextTurn() { return [...inboxState['next-turn']] },
    get nextStep() { return [...inboxState['next-step']] },
    clear() {
      if (inboxState['next-step'].length) appendInboxSplice('next-step', 0, inboxState['next-step'].length, [], true)
      if (inboxState['next-turn'].length) appendInboxSplice('next-turn', 0, inboxState['next-turn'].length, [], true)
    },
    append(target, message) {
      appendInboxSplice(target, inboxState[target].length, 0, [message], false)
    },
    prepend(target, message) {
      appendInboxSplice(target, 0, 0, [message], false)
    },
    replace(messageId, newMessage) {
      for (const target of ['next-step', 'next-turn']) {
        const idx = inboxState[target].findIndex((m) => m.id === messageId)
        if (idx >= 0) {
          appendInboxSplice(target, idx, 1, [newMessage], false)
          return true
        }
      }
      return false
    },
    remove(messageId) {
      for (const target of ['next-step', 'next-turn']) {
        const idx = inboxState[target].findIndex((m) => m.id === messageId)
        if (idx >= 0) {
          appendInboxSplice(target, idx, 1, [], true)
          return true
        }
      }
      return false
    },
    splice(target, start, deleteCount, inserted = []) {
      return appendInboxSplice(target, start, deleteCount, inserted, inserted.length === 0 && deleteCount > 0)
    },
  }

  function claimAllPendingUserMessages(turn) {
    const claimed = []
    if (inboxState['next-step'].length) {
      claimed.push(...appendInboxSplice('next-step', 0, inboxState['next-step'].length, [], false))
    }
    if (inboxState['next-turn'].length) {
      claimed.push(...appendInboxSplice('next-turn', 0, inboxState['next-turn'].length, [], false))
    }
    for (const msg of claimed) {
      emitHostAgentEvent('agent/inbox/claimed', { message: msg, turn })
    }
    return claimed
  }

  const model = {
    current() {
      return currentModel ? { ...currentModel } : undefined
    },
    select(selection) {
      if (!selection || !selection.provider || !selection.model) return
      const next = {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      }
      if (
        currentModel &&
        currentModel.provider === next.provider &&
        currentModel.model === next.model &&
        currentModel.reasoningEffort === next.reasoningEffort
      ) {
        return
      }
      currentModel = next
      try {
        session.append('model/selection', next)
      } catch (err) {
        log('realtime model/selection append skipped', err)
      }
    },
  }

  contextManager.ensureConversation(sessionId, {
    kind: 'session',
    botId,
    workspaceId,
  })

  function buildAssistantCommitPayload({ turn, step, text, routeInfo, usage, interrupted, streamRecords }) {
    const provider = routeInfo?.provider || currentModel?.provider || 'realtime-fast'
    const modelId = routeInfo?.model || currentModel?.model || 'fast-coordinator'
    const content = text ? [{ type: 'text', text }] : []
    let message
    if (dshLlm && typeof dshLlm.createAssistantMessage === 'function') {
      try {
        message = dshLlm.createAssistantMessage({
          content,
          source: { kind: 'model', provider, model: modelId },
          stopReason: interrupted ? 'aborted' : 'stop',
        })
      } catch { /* fallback below */ }
    }
    if (!message) {
      message = {
        id: randomUUID(),
        role: 'assistant',
        content,
        source: { kind: 'model', provider, model: modelId },
        stopReason: interrupted ? 'aborted' : 'stop',
      }
    }
    return {
      turn,
      step,
      message,
      stream: streamRecords,
      ...(usage ? { usage } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    }
  }

  /**
   * Commit a visible UI turn to the DSH `Session` (lazily opening the turn only
   * when user messages are claimed OR when a background beat actually produces
   * proactive visible text / notice, so silent background tool hops NEVER create
   * empty turns in the user's chat UI!).
   */
  async function runWithLazyUiTurn({ beatKind = 'user', alwaysOpen = false, prepareLeadingSurface, runBeat }) {
    let turn = null
    const step = 1
    let attemptId = null
    let accumulator = null
    let chunkIndex = 0
    let blockOpened = false
    let streamedText = ''

    const abort = new AbortController()
    activeTurnAbort = abort
    activeTurnCancelCause = null
    activeBeatKind = beatKind
    activeBeatUiOpened = false

    const emitFrame = (frame) => emitHostAgentEvent('agent/assistant-stream', { frame })

    const ensureTurnOpened = () => {
      if (turn !== null) return
      turn = ++turnCounter
      activeBeatUiOpened = true
      setStatus('running')
      contextManager.updateConversation(sessionId, (d) => {
        d.interaction.streaming = true
        return d
      })
      session.append('turn/start', { turn })
      session.append('step/start', { turn, step })
      if (typeof prepareLeadingSurface === 'function') {
        prepareLeadingSurface(turn)
      }
      attemptId = `${sessionId}:${++attemptCounter}`
      accumulator = dshLlm && typeof dshLlm.AssistantStreamAccumulator === 'function'
        ? new dshLlm.AssistantStreamAccumulator()
        : null
      emitFrame({
        type: 'start',
        attemptId,
        revision: ++streamRevision,
        turn,
        step,
      })
    }

    const pushStreamChunk = (chunk) => {
      const time = Date.now()
      if (accumulator) {
        try { accumulator.push({ time, chunk }) } catch { /* ignore */ }
      }
      emitFrame({
        type: 'chunk',
        attemptId,
        revision: ++streamRevision,
        index: chunkIndex++,
        time,
        chunk,
      })
    }

    const onTextDelta = (delta) => {
      if (!delta) return
      ensureTurnOpened()
      if (!blockOpened) {
        blockOpened = true
        pushStreamChunk({ type: 'block-start', index: 0, blockType: 'text' })
      }
      streamedText += delta
      pushStreamChunk({ type: 'text-delta', index: 0, text: delta })
    }

    try {
      if (alwaysOpen) ensureTurnOpened()
      const beatRes = await runBeat({
        getTurn: () => turn,
        ensureTurnOpened,
        signal: abort.signal,
        onTextDelta,
      })
      const interrupted = abort.signal.aborted

      if (turn !== null) {
        const finalText = (beatRes?.reply || streamedText || '').trim()
        if (blockOpened) {
          pushStreamChunk({ type: 'block-end', index: 0, block: { type: 'text', text: streamedText } })
        } else if (finalText) {
          pushStreamChunk({ type: 'block-start', index: 0, blockType: 'text' })
          pushStreamChunk({ type: 'text-delta', index: 0, text: finalText })
          pushStreamChunk({ type: 'block-end', index: 0, block: { type: 'text', text: finalText } })
        }
        pushStreamChunk({
          type: 'finish',
          reason: interrupted
            ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } }
            : { kind: 'stop' },
        })

        const streamRecords = accumulator ? [...accumulator.snapshot()] : []
        const payload = buildAssistantCommitPayload({
          turn,
          step,
          text: finalText,
          routeInfo: beatRes?.routeInfo,
          usage: beatRes?.usage,
          interrupted,
          streamRecords,
        })
        const committed = session.append('assistant/message', payload, { surfaceOp: 'append' })
        emitFrame({
          type: 'end',
          attemptId,
          revision: ++streamRevision,
          index: chunkIndex,
          outcome: { kind: 'committed', eventType: 'assistant/message', seq: committed.seq },
        })
        session.append('step/end', { turn, step })
        if (interrupted) {
          const cause = activeTurnCancelCause || { kind: 'user' }
          session.append('turn/end', { turn, reason: { kind: 'aborted', reason: cause } })
        } else {
          session.append('turn/end', { turn, reason: { kind: 'completed' } })
        }
        if (finalText) {
          contextManager.recordTurnMessage(sessionId, 'assistant', finalText)
        }
      }

      return { turn, interrupted, beatRes }
    } catch (error) {
      if (turn !== null) {
        const interrupted = abort.signal.aborted
        emitFrame({
          type: 'end',
          attemptId,
          revision: ++streamRevision,
          index: chunkIndex,
          outcome: { kind: 'abandoned' },
        })
        try { session.append('step/end', { turn, step }) } catch { /* ignore */ }
        if (interrupted) {
          const cause = activeTurnCancelCause || { kind: 'user' }
          try { session.append('turn/end', { turn, reason: { kind: 'aborted', reason: cause } }) } catch { /* ignore */ }
        } else {
          try {
            session.append('turn/end', {
              turn,
              reason: { kind: 'error', error: { code: 'UNKNOWN', message: String(error?.message || error) } },
            })
          } catch { /* ignore */ }
        }
      }
      log('realtime fast beat error', error)
      return { turn, error }
    } finally {
      activeTurnAbort = null
      activeTurnCancelCause = null
      activeBeatKind = null
      activeBeatUiOpened = false
      if (turn !== null) {
        contextManager.updateConversation(sessionId, (d) => {
          d.interaction.streaming = false
          return d
        })
        setStatus('idle')
      }
    }
  }

  async function executeAndScheduleFastTools({
    bot,
    toolCalls,
    epoch,
    hop = 1,
    triggerUserText = '',
    beat1Reply = '',
    priorStepRecords = [],
  }) {
    if (!Array.isArray(toolCalls) || !toolCalls.length || disposed) return
    const stepRecords = [...priorStepRecords]
    for (const tc of toolCalls) {
      if (disposed) return
      const output = await executeFastTool(tc.name, tc.args, {
        conversationId: sessionId,
        roomId: null,
        bot,
        workspaceId,
        contextManager,
        ...toolEnv,
      })
      const rec = { id: tc.id, name: tc.name, args: tc.args, output, at: Date.now() }
      stepRecords.push(rec)
      recentToolFacts.push(rec)
      if (recentToolFacts.length > 16) recentToolFacts.shift()
    }

    if (hop >= MAX_FAST_HOPS || disposed || epoch < userEpoch) return

    // Re-enqueue onto our own Event Loop as a P1 `fast.continuation` event!
    // If a new P0 `user.message` arrived in the meantime, P0 will run BEFORE this P1 tick!
    eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.FAST_CONTINUATION,
      channel: CHANNELS.EXECUTION,
      conversationId: sessionId,
      payload: {
        epoch,
        hop,
        triggerUserText,
        beat1Reply,
        stepRecords,
      },
    }))
  }

  // Subscribe this Conversation's Continuous Event Loop
  const unsubscribeBus = eventBus.subscribe(sessionId, async (envelope) => {
    if (disposed) return
    const bot = await getBot()
    if (!bot) return

    // ==================== 1. P0 Interactive: User Message ====================
    if (envelope.event_type === EVENT_TYPES.USER_MESSAGE) {
      // Drain all currently pending inbox messages into one cohesive Beat-1 turn
      if (!inboxState['next-turn'].length && !inboxState['next-step'].length && !envelope.payload?.rawMessage) {
        return
      }
      const currentEpoch = userEpoch
      let combinedUserText = ''

      const outcome = await runWithLazyUiTurn({
        beatKind: 'user',
        alwaysOpen: true,
        prepareLeadingSurface: (turn) => {
          const claimed = claimAllPendingUserMessages(turn)
          const list = claimed.length
            ? claimed
            : (envelope.payload?.rawMessage ? [envelope.payload.rawMessage] : [])
          const texts = []
          for (const msg of list) {
            session.append('user/message', msg, { surfaceOp: 'append' })
            const t = extractUserText(msg)
            if (t) texts.push(t)
          }
          combinedUserText = texts.join('\n\n') || String(envelope.payload?.text || '').trim()
          contextManager.recordTurnMessage(sessionId, 'user', combinedUserText)
        },
        runBeat: async ({ signal, onTextDelta }) => {
          const peerCtx = typeof getPeerContext === 'function'
            ? await getPeerContext(bot).catch(() => ({ peerBotsText: '', workspacesText: '' }))
            : { peerBotsText: '', workspacesText: '' }

          const factsSnapshot = recentToolFacts.splice(0, recentToolFacts.length)
          return policy.runUserBeat({
            conversationId: sessionId,
            bot,
            userText: combinedUserText,
            workspaceId,
            peerBotsText: peerCtx.peerBotsText,
            workspacesText: peerCtx.workspacesText,
            recentToolFacts: factsSnapshot,
            sessionModelSelection: model.current(),
            signal,
            onTextDelta,
          })
        },
      })

      // Foreground UI Turn is ALREADY CLOSED (`status === 'idle'`)!
      // Now execute Beat-1's Fast Tools and spin the background Event Loop!
      const toolCalls = outcome?.beatRes?.toolCalls
      if (!outcome?.interrupted && toolCalls?.length) {
        await executeAndScheduleFastTools({
          bot,
          toolCalls,
          epoch: currentEpoch,
          hop: 1,
          triggerUserText: combinedUserText,
          beat1Reply: outcome.beatRes.reply || '',
          priorStepRecords: [],
        })
      }
      return
    }

    if (envelope.event_type === EVENT_TYPES.USER_INTERRUPT) {
      return
    }

    // ==================== 2. P1 Fast Continuation Tick ====================
    if (envelope.event_type === EVENT_TYPES.FAST_CONTINUATION) {
      const { epoch, hop = 1, triggerUserText = '', beat1Reply = '', stepRecords = [] } = envelope.payload || {}
      // Preempted by a newer P0 user message! Its completed tool results are already in `recentToolFacts`.
      if (typeof epoch === 'number' && epoch < userEpoch) {
        return
      }

      let noticeLogged = false
      const outcome = await runWithLazyUiTurn({
        beatKind: 'continuation',
        alwaysOpen: false, // Only open a UI turn if this background tick actually speaks to the user!
        prepareLeadingSurface: () => {
          if (noticeLogged) return
          noticeLogged = true
          const toolNames = [...new Set(stepRecords.map((r) => r.name))].join(' / ')
          session.append('user/message', {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: stepRecords.map((r) => `[${r.name}] ${r.output}`).join('\n') }],
            source: {
              kind: 'dsh-bots-realtime',
              form: 'notice',
              summary: `后台协调完成（${toolNames || '任务跟进'}）`.slice(0, 120),
            },
          }, { surfaceOp: 'append' })
        },
        runBeat: async ({ signal, onTextDelta }) => {
          const peerCtx = typeof getPeerContext === 'function'
            ? await getPeerContext(bot).catch(() => ({ peerBotsText: '', workspacesText: '' }))
            : { peerBotsText: '', workspacesText: '' }
          return policy.runContinuationBeat({
            conversationId: sessionId,
            bot,
            workspaceId,
            peerBotsText: peerCtx.peerBotsText,
            workspacesText: peerCtx.workspacesText,
            stepRecords,
            triggerUserText,
            beat1Reply,
            sessionModelSelection: model.current(),
            signal,
            onTextDelta,
          })
        },
      })

      // Consume facts if we settled without preemption
      if (epoch === userEpoch && !outcome?.beatRes?.toolCalls?.length) {
        recentToolFacts.length = 0
      }

      const nextTools = outcome?.beatRes?.toolCalls
      if (!outcome?.interrupted && nextTools?.length && epoch === userEpoch) {
        await executeAndScheduleFastTools({
          bot,
          toolCalls: nextTools,
          epoch,
          hop: hop + 1,
          triggerUserText,
          beat1Reply: outcome.beatRes.reply || beat1Reply,
          priorStepRecords: stepRecords,
        })
      }
      return
    }

    // ==================== 3. P1 & P2: Slow Runtime Events ====================
    const task = envelope.task_id && contextManager
      ? (await contextManager.activeTasksForConversation(sessionId, { includeRecentDone: true })).find((t) => t.id === envelope.task_id)
      : null

    const fence = checkEventFence(envelope, task)
    if (!fence.ok) {
      log(`realtime fence dropped stale event ${envelope.event_type} for ${envelope.task_id}: ${fence.reason}`)
      return
    }

    if (typeof onProgressFrame === 'function') {
      onProgressFrame({
        conversationId: sessionId,
        botId: bot.id,
        taskId: envelope.task_id,
        taskTitle: task?.title || envelope.payload?.title || '',
        taskRevision: envelope.task_revision,
        executionId: envelope.execution_id,
        eventType: envelope.event_type,
        status: task?.status || envelope.payload?.status || 'in_progress',
        stage: envelope.payload?.stage || null,
        message: envelope.payload?.message || envelope.payload?.summary || envelope.payload?.question || envelope.payload?.error || '',
        waitingUser: task?.waitingUser || (envelope.event_type === EVENT_TYPES.TASK_WAITING_USER
          ? { question: envelope.payload?.question, options: envelope.payload?.options || [] }
          : null),
        artifactRef: envelope.payload?.artifact_ref || null,
        at: envelope.timestamp,
      })
    }

    if (envelope.channel === CHANNELS.BACKGROUND || envelope.event_type === EVENT_TYPES.TASK_PROGRESS || envelope.event_type === EVENT_TYPES.TASK_STARTED) {
      return
    }

    if (!policy.shouldProactivelySpeak(bot, envelope)) {
      return
    }

    const currentEpoch = userEpoch
    let pendingNotice = null
    let noticeCommitted = false

    const outcome = await runWithLazyUiTurn({
      beatKind: 'slow_event',
      alwaysOpen: false,
      prepareLeadingSurface: () => {
        if (noticeCommitted || !pendingNotice) return
        noticeCommitted = true
        session.append('user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: pendingNotice.detail }],
          source: {
            kind: 'dsh-bots-realtime',
            form: 'notice',
            summary: String(pendingNotice.summary || '后台任务更新').slice(0, 120),
          },
        }, { surfaceOp: 'append' })
      },
      runBeat: async ({ signal, onTextDelta }) => {
        const peerCtx = typeof getPeerContext === 'function'
          ? await getPeerContext(bot).catch(() => ({ peerBotsText: '', workspacesText: '' }))
          : { peerBotsText: '', workspacesText: '' }
        return policy.runSlowEventBeat({
          conversationId: sessionId,
          bot,
          envelope,
          task,
          workspaceId,
          peerBotsText: peerCtx.peerBotsText,
          workspacesText: peerCtx.workspacesText,
          sessionModelSelection: model.current(),
          signal,
          onNotice: (n) => { pendingNotice = n },
          onTextDelta,
        })
      },
    })

    const nextTools = outcome?.beatRes?.toolCalls
    if (!outcome?.interrupted && nextTools?.length) {
      await executeAndScheduleFastTools({
        bot,
        toolCalls: nextTools,
        epoch: currentEpoch,
        hop: 1,
        triggerUserText: pendingNotice?.summary || '',
        beat1Reply: outcome.beatRes.reply || '',
        priorStepRecords: [],
      })
    }
  })

  const agent = {
    id: sessionId,
    options: initialModelSelection ? { ...initialModelSelection } : {},
    session,
    model,
    inbox,
    get status() {
      return status
    },
    ctx: agentCtx,

    send(message, target = 'next-turn', wakeup = true) {
      if (disposed) return
      const normalized = message && message.id && message.role === 'user'
        ? message
        : {
            id: message?.id || randomUUID(),
            role: 'user',
            content: Array.isArray(message?.content)
              ? message.content
              : [{ type: 'text', text: extractUserText(message) }],
            source: message?.source || { kind: 'user' },
          }
      inbox.append(target === 'next-step' ? 'next-step' : 'next-turn', normalized)
      if (!wakeup) return

      // Advance userEpoch so any queued P1 background continuation ticks yield to this P0 user message!
      userEpoch += 1

      if (
        activeTurnAbort &&
        !activeTurnAbort.signal.aborted &&
        (target === 'next-step' || (activeBeatKind === 'continuation' && !activeBeatUiOpened))
      ) {
        activeTurnCancelCause = { kind: 'user' }
        activeTurnAbort.abort(activeTurnCancelCause)
      }

      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.USER_MESSAGE,
        channel: CHANNELS.INTERACTIVE,
        conversationId: sessionId,
        payload: {
          text: extractUserText(normalized),
          rawMessage: normalized,
          target,
          epoch: userEpoch,
        },
      }))
    },

    followup(message) {
      this.send(message, 'next-turn', true)
    },

    steer(message) {
      this.send(message, 'next-step', true)
    },

    inject(message) {
      this.send(message, 'next-step', false)
    },

    cancel(cause = { kind: 'user' }, options = {}) {
      if (!options?.keepInbox) inbox.clear()
      userEpoch += 1
      if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
        activeTurnCancelCause = cause?.kind ? { kind: cause.kind, ...(cause.reason ? { reason: cause.reason } : {}) } : { kind: 'user' }
        activeTurnAbort.abort(activeTurnCancelCause)
      }
      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.USER_INTERRUPT,
        channel: CHANNELS.INTERACTIVE,
        conversationId: sessionId,
        payload: { cause: cause?.kind || 'user' },
      }))
    },

    whenIdle() {
      if (status === 'idle') return Promise.resolve()
      return new Promise((resolve) => { idleWaiters.push(resolve) })
    },

    async runMaintenance(task) {
      if (status !== 'idle') throw new Error('RealtimeFastAgent is busy')
      const ctrl = new AbortController()
      return task(ctrl.signal)
    },

    async dispose() {
      if (disposed) return
      disposed = true
      unsubscribeBus()
      this.cancel({ kind: 'disposed' }, { keepInbox: true })
      await this.whenIdle()
      if (scope && typeof scope.dispose === 'function') {
        try { await scope.dispose() } catch { /* ignore */ }
      }
    },
  }

  agentRef = agent
  return agent
}
