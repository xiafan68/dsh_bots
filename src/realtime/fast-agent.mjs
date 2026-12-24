import { runStep } from './work-manager.mjs'
import { ATTENTION, userCommands } from './supervisor.mjs'
import { formatTaskSession, personalTaskRequest, reviewFromChat, taskRefs, taskSessionRequest } from './task-session.mjs'
import { lastDelivery, lastDeliveryId, previewFiles, previewRequest } from './deliverables.mjs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { CHANNELS, EVENT_TYPES, checkEventFence, createEventEnvelope } from './envelope.mjs'
import { projectInfo } from './project-info.mjs'
import { createFastScheduler, discussionOnly } from './fast-budget.mjs'
import { createActivity, toolFailure, toolReceipt } from './activity.mjs'
import { traceCall } from './tool-trace.mjs'
import { createAdaptiveLoop } from './adaptive-loop.mjs'
import { createNativeStep } from './native-step.mjs'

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
 *   background and enqueue `fast.continuation` ticks (`P1`, per-request budget)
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
  adaptive = null,
  eventBus,
  contextManager,
  policy,
  toolEnv, // { store, service, memory, coordinator }
  onProgressFrame,
  getBot,
  getPeerContext,
  onRoundEnd = null,
  log = () => {},
}) {
  const dshLlm = tryRequire(ctx, '@deepseek-ai/dsh-llm')
  let dshScope = tryRequire(ctx, '@deepseek-ai/dsh-scope')
  // External plugins can live outside the host's node_modules. Resolve the
  // host's own scope package so its per-agent registration symbols match.
  if (!dshScope && ctx?.plugin && process.argv[1]) {
    try { dshScope = createRequire(process.argv[1])('@deepseek-ai/dsh-scope') } catch { /* optional on older hosts */ }
  }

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
  let explainingOptions = false
  // The client tags its ordinary DSH prompt with numeric playback metadata.
  // Only resolve references against visible replies from this running session.
  const spokenTurns = new Map()
  function rememberReply(turn, text) {
    spokenTurns.set(turn, text.slice(0, 1400))
    if (spokenTurns.size > 12) spokenTurns.delete(spokenTurns.keys().next().value)
  }
  // Prefetch only the display directory. Task state, access and the user's
  // actual request are always read at submission time.
  let voiceDirectory
  function prepareVoice() {
    if (disposed || !getPeerContext || voiceDirectory?.expires > Date.now()) return
    const entry = { expires:Date.now()+5000 }
    voiceDirectory = entry
    entry.promise = Promise.resolve().then(getBot).then(bot=>bot && getPeerContext(bot)).catch(()=>null)
  }
  function playbackContext(message) {
    const source = message?.source
    if (source?.kind !== 'user' || typeof source.rpcId !== 'string') return
    const match = /^dxbv1:([a-f0-9-]{36}):(\d{1,9}):(none|cut|done|partial|playing|paused|preparing|passed):(\d{1,3}):(\d{1,3})(:more)?$/i.exec(source.rpcId)
    if (!match) return
    const [, , turn, state, at, length, more] = match
    const prompt = { 交互方式:'实时语音通话', 继续收音:!!more, 分段:more ? '达到时长上限或仍有语音，用户可能还在继续说' : '检测到自然停顿' }
    const original = spokenTurns.get(Number(turn))
    if (state==='passed') return { ...prompt, 播报已过期:true, 播报状态:'插话时有播报，转写期间该段已结束', 关联回复:original }
    if (!original || state === 'none' || Number(at) > Number(length) || !Number(length)) return prompt
    return {
      ...prompt,
      关联回复:original, 轮次:Number(turn),
      播报状态:({done:'摘要播报结束',partial:'仅播过开头',cut:'播报被打断',playing:'正在播放',paused:'已暂停',preparing:'合成中，尚未起播'})[state],
      可控制播放:['playing','paused','preparing'].includes(state),
      播报进度:Number(at) ? '这段播报约到第' + at + '字，共' + length + '字' : '实际位置未知',
      提醒:'这是提交时的快照。进度仅对应当前播报片段，可能是估计值。播报不代表听完、选择、确认或授权。',
    }
  }

  // Labels are conversation data only. Keep them in history and the model
  // message, but never use a name for control, routing or authorization.
  function commandText(text, playback) {
    return playback ? text.replace(/^【说话人：[^【】<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,24}】\n/u,'') : text
  }

  // A bare "stop" during playback must not cancel the only background job.
  // Explicit task commands still go through normal routing and permissions.
  function playbackOnly(playback,text) {
    return !!(playback?.可控制播放 || playback?.播报已过期) && /^(?:请)?(?:先)?(?:停一下|停下|停止|停掉|暂停|等等|等一下|继续|接着说|你继续|继续说|继续朗读|继续播放|暂停播放|暂停朗读|不用往下读了|别往下读了|不用继续读了|别说了|stop|pause|resume)[。！!，,？?.\s]*$/iu.test(text.trim())
  }

  // A listener cue must not preempt an in-flight click or cancel a reply.
  // Leave short answers to a question to the model.
  function listenerCue(text) {
    if (!/^(?:嗯+|唔+|呃+|我在听|嗯+[,， ]*我在听)[。！!….\s]*$/.test(text.trim())) return false
    const previous = contextManager.getConversationSnapshot(sessionId)?.recentTurns?.at(-1)
    return previous?.role !== 'assistant' || !/[?？]|(?:吗|呢|好不好|行不行)[。！!\s]*$/.test(previous.text)
  }

  // The microphone can confirm continued speech before the next transcript
  // exists. This is stronger evidence than punctuation inserted by ASR.
  function holdsFloor(playback, text) {
    if (!playback) return false
    const phrase = text.trim().replace(/[。！!，,、：:….\s]+$/u, '')
    if (/^(?:请)?(?:先别做了?|停一下|停止|停掉|取消|中止|别做了|停下|stop|cancel)$/i.test(phrase)) return false
    if (playback.继续收音) return true
    return /(?:我还没说完|等我说完|先听我说完|先别回答|先别接话|我想让你|我想请你|能不能帮我|我想说的是|我的意思是|然后|也就是说|比方说|比如说|但是|以及|还有就是)$/u.test(phrase)
  }

  let activeBeatKind = null // 'user' | 'continuation' | 'slow_event' | null
  let idleWaiters = []
  let disposed = false

  // Preemption epoch: incremented whenever a new P0 user message is admitted
  let userEpoch = 0
  // Only the UI turn yields. Keep the original inference and its cancellation
  // signal until it replies, so an aside cannot replay an execution request.
  const pendingReplies = new Set()
  let stoppedBeforeDispatch = 0
  const recentToolFacts = [] // ring buffer of recent fast tool executions [{ name, args, output, at }]

  let currentModel = session.snapshotEvents?.().findLast(e => e.type === 'model/selection')?.data || null

  const inboxState = {
    'next-turn': [],
    'next-step': [],
  }

  let agentRef = null, voiceFront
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

  function claimAllPendingUserMessages(turn,stepOnly=false) {
    const claimed = []
    if (inboxState['next-step'].length) {
      claimed.push(...appendInboxSplice('next-step', 0, inboxState['next-step'].length, [], false))
    }
    if (!stepOnly && inboxState['next-turn'].length) {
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

  const conversation = contextManager.ensureConversation(sessionId, {
    kind: 'session',
    botId,
    workspaceId,
  })

  // Restore dialogue only. Synthetic tool notices must not become new user intent.
  if (!conversation.recentTurns.length && session.seq && session.snapshotEvents) {
    const events = session.snapshotEvents(Math.max(0, session.seq - 256))
    for (const { type, data, time } of events) {
      if (type === 'user/message' && data?.source?.kind === 'user') {
        contextManager.recordTurnMessage(sessionId, 'user', extractUserText(data), null, time)
      } else if (type === 'assistant/message' && !data?.interrupted) {
        contextManager.recordTurnMessage(sessionId, 'assistant', extractUserText(data?.message), data?.message?.source, time)
      }
    }
  }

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

  // In loop mode the job owns the DSH boundary across asynchronous callbacks.
  // Interleaved status replies and delivery notices share its current step.
  let currentLoop = null
  function beginLoop(native=false) {
    const turn = ++turnCounter
    let step = 0, started = false, opened = false
    const loop = {
      turn, get step() { return step },
      get nextStep() { return step+1 },
      openStep() {
        if (currentLoop!==loop || opened) return
        session.append('step/start',{turn,step:++step})
        opened = true
      },
      closeStep() {
        if (!opened) return
        opened = false
        session.append('step/end',{turn,step})
      },
      inference() {
        if (currentLoop !== loop) return
        if (started) loop.closeStep()
        loop.openStep()
        started = true
      },
      end(reason) {
        if (currentLoop !== loop) return
        currentLoop = null
        try {
          loop.closeStep()
          session.append('turn/end', {turn,reason})
        } finally {
          setStatus('idle')
        }
      },
    }
    session.append('turn/start', {turn})
    currentLoop = loop
    try {
      if (!native) loop.openStep()
    } catch (error) {
      currentLoop = null
      session.append('turn/end',{turn,reason:{kind:'error',error:{code:'UNKNOWN',message:'无法开始推理'}}})
      throw error
    }
    setStatus('running')
    return loop
  }

  /**
   * Commit a visible UI turn to the DSH `Session` (lazily opening the turn only
   * when user messages are claimed OR when a background beat actually produces
   * proactive visible text / notice, so silent background tool hops NEVER create
   * empty turns in the user's chat UI!).
   */
  async function runWithLazyUiTurn({ beatKind = 'user', voiceRequest, voiceKind = 'reply', alwaysOpen = false, taskIds = [], refs, prepareLeadingSurface, runBeat }) {
    let turn = null
    const loop = currentLoop
    let step = 1
    let attemptId = null
    let accumulator = null
    let chunkIndex = 0
    let blockOpened = false
    let streamedText = ''

    const abort = new AbortController()
    activeTurnAbort = abort
    activeTurnCancelCause = null
    activeBeatKind = beatKind

    const emitFrame = (frame) => emitHostAgentEvent('agent/assistant-stream', { frame })

    const ensureTurnOpened = () => {
      if (turn !== null) return
      turn = loop?.turn ?? ++turnCounter
      setStatus('running')
      contextManager.updateConversation(sessionId, (d) => {
        d.interaction.streaming = true
        return d
      })
      if (!loop) {
        session.append('turn/start', { turn })
        session.append('step/start', { turn, step })
      }
      if (typeof prepareLeadingSurface === 'function') {
        prepareLeadingSurface(turn)
      }
    }
    // A claimed user message needs a DSH turn, but a listening turn
    // should not start a stream or create an empty assistant bubble.
    const ensureAssistantStream = () => {
      if (attemptId !== null) return
      if (loop) {
        loop.openStep()
        step = loop.step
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
      ensureAssistantStream()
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
      if (beatKind === 'user' && streamedText.length < 1400) rememberReply(turn, streamedText + delta)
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
      if (loop && currentLoop !== loop) return {turn,interrupted:true,beatRes}
      if (loop) step = loop.step

      if (turn !== null) {
        const finalText = (beatRes?.reply || streamedText || '').trim()
        if (!blockOpened && !finalText && beatRes?.listening) {
          if (loop) return {turn,interrupted,beatRes}
          session.append('step/end', { turn, step })
          // Silent decisions and tool-only requests do not need an empty bubble.
          session.append('turn/end', { turn, reason: interrupted
            ? { kind:'aborted', reason:activeTurnCancelCause || { kind:'user' } }
            : { kind:'completed' },
            ...(!interrupted && beatRes.voiceControl && { dshBotsPlayback:beatRes.voiceControl }) })
          return { turn, interrupted, beatRes }
        }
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
        // Store UI-only associations outside the model-visible message.
        const linked = [...new Set([...taskIds, ...(beatRes?.taskIds || [])])].filter(id => /^T-\d+$/.test(id))
        if (!interrupted && linked.length) {
          payload.dshBotsTaskIds = linked
          const cards = { ...refs, ...beatRes?.taskRefs }
          const pinned = linked.filter(id => cards[id]?.sessionId === sessionId)
          if (pinned.length) payload.dshBotsTaskRefs = Object.fromEntries(pinned.map(id => [id, cards[id]]))
        }
        if (!interrupted && linked.length === 1 && beatRes?.deliveryRoundId)
          payload.dshBotsDeliveryRoundId = beatRes.deliveryRoundId
        if (!interrupted && voiceKind !== 'reply') payload.dshBotsVoice = voiceKind
        const committed = session.append('assistant/message', payload, { surfaceOp: 'append' })
        if (!interrupted && finalText) rememberReply(turn, finalText)
        emitFrame({
          type: 'end',
          attemptId,
          revision: ++streamRevision,
          index: chunkIndex,
          outcome: { kind: 'committed', eventType: 'assistant/message', seq: committed.seq },
        })
        if (!loop) session.append('step/end', { turn, step })
        if (!loop && interrupted) {
          const cause = activeTurnCancelCause || { kind: 'user' }
          session.append('turn/end', { turn, reason: { kind: 'aborted', reason: cause } })
        } else if (!loop) {
          session.append('turn/end', { turn, reason: { kind: 'completed' } })
        }
        if (finalText) {
          contextManager.recordTurnMessage(sessionId, 'assistant', finalText, beatRes?.routeInfo)
          if (!interrupted && (beatKind==='continuation' || beatKind==='slow_event'))
            voiceFront?.notify(finalText,voiceRequest)
        }
        if (!interrupted && beatKind === 'user' && typeof onRoundEnd === 'function') {
          try { onRoundEnd({ bot: await getBot(), conversationId: sessionId, workspaceId, session, turn, assistantText: finalText }) } catch (error) {
            log('realtime memory maintenance enqueue failed', error)
          }
        }
      }

      return { turn, interrupted, beatRes }
    } catch (error) {
      if (turn !== null) {
        const interrupted = abort.signal.aborted
        if (attemptId !== null) emitFrame({
          type: 'end',
          attemptId,
          revision: ++streamRevision,
          index: chunkIndex,
          outcome: { kind: 'abandoned' },
        })
        if (loop) {
          log('realtime loop message error', error)
          return {turn,error}
        }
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
      explainingOptions = false
      if (turn !== null) {
        contextManager.updateConversation(sessionId, (d) => {
          d.interaction.streaming = false
          return d
        })
        if (!loop) setStatus('idle')
      }
    }
  }

  async function continueFast({ bot, hop = 1, ...args }) {
    const peers = typeof getPeerContext === 'function'
      ? await getPeerContext(bot).catch(() => ({})) : {}
    return policy.runContinuationBeat({
      ...args, bot, supervisor:executeAndScheduleFastTools.supervisor, round:hop + 1, conversationId:sessionId, workspaceId, onActivity:activity.event,
      hostSchemas:agentRef.hostTools?.schemas() || [], sessionModelSelection:model.current(),
      peerBotsText:peers.peerBotsText, workspacesText:peers.workspacesText,
    })
  }

  const activity = createActivity(toolEnv?.onWorkChange)
  const executeAndScheduleFastTools = createFastScheduler({
    eventBus, policy, recentToolFacts,
    current: epoch => !disposed && epoch === userEpoch,
    env: { conversationId: sessionId, roomId: null, workspaceId, contextManager, analysisOffset: turnCounter, ...toolEnv,
      monitor:activity, onWorkChange:activity.update,
      projectInfo: () => projectInfo(ctx, agentRef),
      continueFast,
      get hostTools() { return agentRef?.hostTools },
    },
  })

  const supervisor = executeAndScheduleFastTools.supervisor
  let lastPersonalRequest

  // Private single-model chats share the host inbox, streaming UI and task
  // notices. Their inference loop never enters the dual-model beat scheduler.
  const single = adaptive && createAdaptiveLoop({
    adaptive, policy, session, sessionId, workspaceId, toolEnv, activity, getPeerContext, getBot,
    appendNotice:message=>inbox.append('next-step',message),
    contextManager, extractUserText, claimAllPendingUserMessages, runWithLazyUiTurn, beginLoop,
    nativeStep:loop=>createNativeStep(agentRef,ctx,loop),
    hasStepInput:()=>!disposed && inboxState['next-step'].length>0,
    currentModel: () => model.current(), hostTools: () => agentRef.hostTools,
    projectInfo: () => projectInfo(ctx,agentRef), log,
    abortTurn: () => activeTurnAbort?.abort({kind:'user'}),
    hasInput: () => !disposed && (inbox.nextTurn.length || inbox.nextStep.length),
    background: run => eventBus.background(sessionId,run),
    toolsSettled: executionId => eventBus.publish(createEventEnvelope({
      eventType:EVENT_TYPES.ADAPTIVE_TOOLS_SETTLED, conversationId:sessionId, executionId,
    })),
  })

  async function fileDelivery(task, { again = false, signal, summary } = {}) {
    if (task.conversationId!==sessionId || !task.deliveryRoundId || task.status==='canceled') return null
    const files = await previewFiles(ctx, session, task.deliverables, task)
    const latest = await toolEnv.store.getTask(task.id)
    if (signal?.aborted || disposed || !latest || latest.status === 'canceled' ||
        latest.taskRevision !== task.taskRevision || latest.deliveryRoundId !== task.deliveryRoundId ||
        latest.conversationId !== sessionId) return null
    const label = task.id + '「' + task.title + '」'
    const lines = [again ? label + (files.length ? '的交付文件如下。' : '的文件暂时无法预览。') :
      summary]
    if (files.length && !again) lines.push('可在下方预览 ' + files.length + ' 个文件。')
    const missing = task.deliverables.length - files.length
    if (missing > 0) lines.push('有 ' + missing + ' 个文件未能展示，请在任务会话中核对原文件。')
    return { files, deliveryRoundId:task.deliveryRoundId, taskIds: [task.id], taskRefs:taskRefs([task],sessionId),
      reply: lines.join('\n'), toolCalls: [], routeInfo: { provider: 'runtime', model: 'delivery' } }
  }

  function presentFiles(turn, files) {
    if (files.length) session.append('deliverables/presented', { turn, callId: 'delivery-' + randomUUID(), files })
  }

  async function showNotice(notice, taskIds) {
    await runWithLazyUiTurn({
      beatKind: 'slow_event', voiceKind:notice.voiceKind || 'delivery',
      taskIds,
      alwaysOpen: true,
      prepareLeadingSurface() {
        session.append('user/message', {
          id: randomUUID(), role: 'user',
          content: [{ type: 'text', text: notice.detail }],
          source: { kind: 'dsh-bots-realtime', form: 'notice', summary: notice.summary },
        }, { surfaceOp: 'append' })
      },
      runBeat: async ({ onTextDelta }) => {
        onTextDelta(notice.reply)
        return notice
      },
    })
  }

  // Only coalesce nearby text deliveries. Interactive messages, approvals,
  // errors and real file previews never wait for a sibling.
  const pendingDeliveries = new Map()
  function queueDelivery(batchId, event) {
    const group = pendingDeliveries.get(batchId)
    if (group) { group.push(event); return }
    pendingDeliveries.set(batchId, [event])
    eventBus.background(sessionId, async () => {
      await new Promise(resolve => setTimeout(resolve, 400))
      if (!disposed) eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.DELIVERIES_READY, conversationId: sessionId, payload: { batchId },
      }))
    })
  }

  // Native audio owns the conversation. Only delegated work enters the
  // text coordinator, and its output is returned to the same audio session.
  async function attachVoice(front) {
    if (disposed || voiceFront) throw Error('voice-busy')
    front.signal.throwIfAborted()
    voiceFront=front
    const release=()=>{if (voiceFront===front) voiceFront=undefined}
    front.signal.addEventListener('abort',release,{once:true})
    const bot=await getBot()
    const tasks=await contextManager.formatActiveTasksSnapshot(sessionId)
    if (!bot || voiceFront!==front || disposed) throw Error('voice-unavailable')
    const history=contextManager.getConversationSnapshot(sessionId)?.recentTurns || []
    // Amendments can invalidate an in-flight decision. A greeting or an
    // independent request must not terminate other work or posted tasks.
    let revision=new AbortController()
    // Bind a stop decision to this utterance only. The next speaker turn
    // gets a new controller, even if the transcript happens to repeat.
    let direct
    function voiceOperation(utterance) {
      if (direct?.triggerUserText === utterance) return direct
      const controller = new AbortController()
      const op = {controller,triggerUserText:utterance,stage:'voice',stopVoice() {
        if (direct !== op || controller.signal.aborted || front.signal.aborted) return false
        controller.abort()
        return true
      }}
      direct = op
      return op
    }
    const amend=text=>{
      if (/^(?:请|先|等等[，,]?)*(?:不对|更正|改成|改为|不是这个|我说错了|别做了|不要执行|取消操作|停止操作|先别|别点)/u.test(text.trim())) {
        revision.abort()
        revision=new AbortController()
      }
    }
    const tools=[
      {...ATTENTION,name:'dsh_attention',description:'报告现场状态，请后台只读观察或提醒。需要派单或变更任务时使用工作委派。'},
      {name:'dsh_status',description:'查看当前会话真实任务状态、执行中的操作及深度分析。',parameters:{type:'object',properties:{}}},
      {name:'dsh_work',description:'把需要分析、派发、修改或取消的工作交给当前 DSH 协调器。保留用户的限制，不重复提交。',parameters:{type:'object',required:['request'],properties:{request:{type:'string'}}}},
    ]
    const host=agentRef.hostTools?.schemas() || []
    for (const schema of host) if (!/^(fast_|task_)/.test(schema.name) && /^[A-Za-z0-9_-]{1,64}$/.test(schema.name) && !tools.some(t=>t.name===schema.name))
      tools.push({name:schema.name,description:schema.description||schema.name,parameters:schema.parameters||{type:'object',properties:{}}})
    return {
      tools,
      context:JSON.stringify({bot:bot.name,persona:bot.systemPrompt?.slice(0,3000),history:history.slice(-10).map(({role,text})=>({role,text})),tasks}),
      record(role,text,model) {
        if (disposed || voiceFront!==front || !text.trim()) return
        if (role==='user') {
          direct = undefined
          amend(text)
          supervisor.user({bot,epoch:userEpoch,triggerUserText:text,signal:AbortSignal.any([front.signal,revision.signal])})
        }
        eventBus.publish(createEventEnvelope({eventType:EVENT_TYPES.VOICE_TRANSCRIPT,channel:CHANNELS.INTERACTIVE,
          conversationId:sessionId,payload:{role,text:text.slice(0,12000),model}}))
      },
      async invoke(name,args,utterance,requestId) {
        const signal=AbortSignal.any([front.signal,revision.signal])
        signal.throwIfAborted()
        if (voiceFront!==front || disposed || !tools.some(t=>t.name===name)) throw Error('voice-closed')
        if (name==='dsh_status') return JSON.stringify({tasks:await contextManager.formatActiveTasksSnapshot(sessionId),activity:executeAndScheduleFastTools.activity(),advice:supervisor.takeFeedback() || undefined})
        if (!utterance?.trim()) return '还没有收到用户原话，请等用户说清楚，不要执行。'
        if (/^(?:请)?(?:等一下|等等|先停一下|停一下|暂停|停下|停止|先停)[。！!，,.\s]*$/u.test(utterance.trim()))
          return '用户要求停顿，暂停说话，保留后台工作。'
        if (name!=='dsh_work') {
          const op = voiceOperation(utterance)
          if (op.controller.signal.aborted) return '主管已叫停本次操作，先核实结果，等待用户下一步。'
          const input={bot,epoch:userEpoch,signal,triggerUserText:utterance,readOnly:true,origin:{voice:true}}
          if (name==='dsh_attention') {
            supervisor.attention(input,args,op)
            return supervisor.takeFeedback() || '已记录状态，无需播报。'
          }
          if (discussionOnly(utterance)) return '用户仅讨论，不执行操作。'
          op.tool = name
          const toolSignal = AbortSignal.any([signal,op.controller.signal])
          let result
          try {
            result=await activity.track('语音工具 · '+name,utterance,toolSignal,
              id => traceCall(activity.trace,'语音',{name,args},toolSignal,
                () => runStep(toolSignal,token=>agentRef.hostTools.execute({name,args},token)),output=>toolFailure(name,output),id),
              output=>toolReceipt(name,output))
            supervisor.tool(input,op,Boolean(toolFailure(name,result)))
          } catch (error) {
            if (op.controller.signal.aborted) return '主管已叫停操作，尚不能确认已产生的效果，请勿重试。'
            signal.throwIfAborted()
            supervisor.tool(input,op,true)
            return '工具调用失败，操作结果待核实。请勿重复写入。' + String(error?.message || error).slice(0,1000)
          }
          toolSignal.throwIfAborted()
          recentToolFacts.push({name,args,output:String(result).slice(0,1800)})
          if (recentToolFacts.length>2) recentToolFacts.shift()
          return result
        }
        const request=String(args.request||'').slice(0,2200)
        const epoch=userEpoch, startedAt=Date.now()
        const peers=await getPeerContext?.(bot) || {}
        signal.throwIfAborted()
        if (epoch!==userEpoch) return '用户已更新要求，本次未派发。'
        executeAndScheduleFastTools.interrupt(utterance,epoch)
        const result=await activity.track('Fast · 语音协调',utterance,signal,()=>policy.runUserBeat({
          supervisor,onActivity:activity.event,
          conversationId:sessionId,bot,workspaceId,signal,startedAt,userText:utterance,
          playback:{交互方式:'实时语音通话',委派摘要:request,提示:'只处理这次委派，结果由语音前台转达。'},
          work:executeAndScheduleFastTools.work,activity:executeAndScheduleFastTools.activity(),
          interrupted:executeAndScheduleFastTools.takeInterruption(epoch),
          peerBotsText:peers.peerBotsText,workspacesText:peers.workspacesText,
          recentToolFacts:recentToolFacts.slice(-2),sessionModelSelection:model.current(),
          hostSchemas:agentRef.hostTools?.schemas() || [],
        }))
        signal.throwIfAborted()
        if (disposed || voiceFront!==front || epoch!==userEpoch) return '用户已更新要求，本次未派发。'
        if (result.toolCalls?.length) {
          executeAndScheduleFastTools({bot,toolCalls:result.toolCalls,epoch,signal,startedAt,triggerUserText:utterance,
            origin:{turn:turnCounter,voice:true,voiceRequest:requestId},history:policy.captureHistory?.(sessionId)})
          return '已交给 DSH 处理，请等待实际结果，不能宣称已完成。'
        }
        return result.reply || '暂时没有可报告的结果。'
      },
    }
  }

  // Subscribe this Conversation's Continuous Event Loop
  const unsubscribeBus = eventBus.subscribe(sessionId, envelope => {
    if (!single || envelope.channel === CHANNELS.BACKGROUND) return consume(envelope)
    single.enqueue(() => consume(envelope))
  })
  async function consume(envelope) {
    if (disposed) return
    if (envelope.event_type === EVENT_TYPES.ADAPTIVE_TOOLS_SETTLED) {
      if (single) return single.resume(envelope.execution_id)
      return
    }
    const bot = await getBot()
    if (!bot) return

    if (envelope.event_type===EVENT_TYPES.VOICE_TRANSCRIPT) {
      const {role,text,model:modelId}=envelope.payload
      const user=role==='user'
      await runWithLazyUiTurn({beatKind:'native',alwaysOpen:true,
        prepareLeadingSurface() {
          if (!user) return
          session.append('user/message',{id:randomUUID(),role,content:[{type:'text',text}],source:{kind:'user'}},{surfaceOp:'append'})
          contextManager.recordTurnMessage(sessionId,'user',text)
        },
        runBeat:async()=>user ? {listening:true} : {reply:text,routeInfo:{provider:'qwen-voice',model:modelId}},
      })
      return
    }

    // ==================== 1. P0 Interactive: User Message ====================
    if (envelope.event_type === EVENT_TYPES.USER_MESSAGE) {
      if (single) return single.user(bot)
      // Drain all currently pending inbox messages into one cohesive Beat-1 turn
      // One drain can claim several rapid messages. A later wakeup must
      // never replay a claimed (or cancelled) message from its envelope.
      if (!inboxState['next-turn'].length && !inboxState['next-step'].length) {
        return
      }
      const startedAt = Date.now()
      const currentEpoch = userEpoch
      let combinedUserText = '', modelText, playback, listeningOnly, typedUser, personalRequest

      const outcome = await runWithLazyUiTurn({
        beatKind: 'user',
        alwaysOpen: true,
        prepareLeadingSurface: (turn) => {
          const list = claimAllPendingUserMessages(turn)
          typedUser = list.length === 1 && list[0].source?.kind === 'user' &&
            !/^dxbv1:/i.test(list[0].source.rpcId || '') && list[0].content?.length === 1 && list[0].content[0].type === 'text'
          const calls = list.map(playbackContext)
          if (calls.length && calls.every(Boolean)) {
            const last = calls.at(-1)
            playback = { ...calls.findLast(item=>item.关联回复), ...last, 可控制播放:!!last.可控制播放, 播报已过期:!!last.播报已过期, 片段数:calls.length }
          }
          const texts = [], commands = []
          for (const [index,msg] of list.entries()) {
            session.append('user/message', msg, { surfaceOp: 'append' })
            const t = extractUserText(msg)
            if (t) {
              texts.push(t)
              commands.push(commandText(t,calls[index]))
            }
          }
          modelText = texts.join('\n\n') || String(envelope.payload?.text || '').trim()
          combinedUserText = commands.join('\n\n') || modelText
          if (typedUser) {
            const retry = /^(?:请|再)?(?:让\s*slow\s*)?(?:给我|帮我)?(?:创建|添加|建)(?:一下|吧|这条待办)[。！!]*$/i.test(combinedUserText)
            personalRequest = retry && lastPersonalRequest || personalTaskRequest(combinedUserText,list[0].id)
          }
          lastPersonalRequest = personalRequest
          explainingOptions = /区别|优缺点|各自|解释.*选项|哪个更/.test(combinedUserText) &&
            !/新任务|另开|派单|帮我实现|开始执行/.test(combinedUserText)
          listeningOnly = playback && (holdsFloor(playback,combinedUserText) || listenerCue(combinedUserText))
          contextManager.recordTurnMessage(sessionId, 'user', modelText)
        },
        runBeat: async ({ signal, onTextDelta, getTurn }) => {
          if (personalRequest) {
            const reply = '我请主管核对这条本人待办。'
            onTextDelta(reply)
            return {reply,toolCalls:[{name:ATTENTION.name,args:{interaction:'requesting',attention:'required'}}],
              routeInfo:{provider:'runtime',model:'personal-task-request'}}
          }
          const request = typedUser && taskSessionRequest(combinedUserText)
          if (request) {
            if (['card','reviews','accept'].includes(request.action)) {
              const result = await reviewFromChat(toolEnv.store, session, request, signal)
              if (!signal.aborted) onTextDelta(result.reply)
              return {...result, toolCalls:[], routeInfo:{provider:'runtime',model:'task-review'}}
            }
            const recent = lastDelivery(session, true)
            const id = request.taskId || recent?.id
            let reply, deliveryRoundId, toolCalls = [], taskIds = []
            if (!id) reply = '请告诉我任务编号，例如 T-0024。'
            else if (request.action === 'ask') {
              reply = '我查一下 ' + id + ' 的执行记录。'
              toolCalls = userCommands([{id:randomUUID(), name:'fast_task_session', args:{task_id:id}, question:request.question}])
            } else {
              const data = await toolEnv.service.readTaskSession(sessionId, id, {roundId:request.roundId, page:request.page})
              reply = formatTaskSession(data)
              if (data?.text) {
                taskIds = [id]
                deliveryRoundId = data.deliveryRoundId
              }
            }
            if (!signal.aborted) onTextDelta(reply)
            return {reply, taskIds, deliveryRoundId, toolCalls, routeInfo:{provider:'runtime', model:'task-session'}}
          }
          if (!playback && voiceFront?.ready && voiceFront.text(combinedUserText))
            return {listening:true,reply:'',toolCalls:[]}
          if (listeningOnly || (playback?.播报已过期 && playbackOnly(playback,combinedUserText))) return { listening:true, reply:'', toolCalls:[] }
          // A standalone line check can be answered from the accepted transcript.
          // Never consume a partial utterance or a question containing extra work.
          if (playback && !playback.继续收音 &&
              /^(?:喂[，,。！!\s]*)?(?:你)?(?:能听(?:到|见)|听得(?:到|见))(?:我(?:说话|的声音)?)?吗[。？！?!.\s]*$/u.test(combinedUserText.trim())) {
            const reply='听得见，你说。'
            onTextDelta(reply)
            return {reply,toolCalls:[],routeInfo:{provider:'deterministic',model:'voice-check'}}
          }
          // An untargeted stop consumed by a pending request must not fall
          // through to the only unrelated live task on the board.
          if (stoppedBeforeDispatch === currentEpoch) {
            const reply = '已停止刚才还在处理的请求，没有派发新任务。'
            onTextDelta(reply)
            return { reply, toolCalls: [] }
          }
          const preview = previewRequest(combinedUserText)
          if (preview) {
            const id=preview.taskId || lastDeliveryId(session)
            if (!id) return {reply:'请告诉我要预览的任务编号，例如“预览 T-0024 的文档”。',toolCalls:[]}
            const task = await toolEnv.store.getTask(id)
            const delivery = task?.conversationId === sessionId && task.deliveryRoundId && task.deliverables?.length
              ? await fileDelivery(task, { again: true, signal }) : null
            if (delivery) presentFiles(getTurn(), delivery.files)
            const reply = delivery?.reply || '当前对话没有这项任务可核实的交付文件，请在任务会话里查看。'
            if (!signal.aborted) onTextDelta(reply)
            return delivery || { reply, toolCalls: [] }
          }
          const pending = { controller: activeTurnAbort, text: combinedUserText, voice:!!playback }
          const yielded = new Promise(resolve => { pending.yield = resolve })
          pendingReplies.add(pending)
          const controlOnly=playbackOnly(playback,combinedUserText)
          const factsSnapshot = controlOnly ? [] : recentToolFacts.splice(0, recentToolFacts.length)
          const prepared = playback && voiceDirectory?.expires > Date.now() && voiceDirectory.promise
          if (!controlOnly) voiceDirectory = null
          const peers = controlOnly ? Promise.resolve({}) :
            Promise.resolve(prepared).then(value => value || getPeerContext?.(bot) || {}).catch(() => ({}))
          if (!controlOnly) supervisor.user({bot,epoch:currentEpoch,triggerUserText:combinedUserText})
          const answer = activity.track('Fast · 处理请求',combinedUserText,signal,()=>policy.runUserBeat({
            supervisor,onActivity:activity.event,
            startedAt,
            conversationId: sessionId,
            bot,
            userText: combinedUserText, modelText, playback, playbackOnly:controlOnly,
            recentDelivery:controlOnly ? undefined : lastDeliveryId(session) || undefined,
            work: executeAndScheduleFastTools.work,
            activity: controlOnly ? [] : [...executeAndScheduleFastTools.activity(), ...[...pendingReplies]
              .filter(p => p !== pending && !p.controller.signal.aborted)
              .map(p => '正在处理「' + p.text.slice(0, 56) + '」，还没有派发。')],
            interrupted: executeAndScheduleFastTools.takeInterruption(currentEpoch),
            hostSchemas: controlOnly ? [] : agentRef.hostTools?.schemas() || [],
            workspaceId,
            peerContext: peers,
            recentToolFacts: factsSnapshot,
            sessionModelSelection: model.current(),
            signal,
            onTextDelta(delta) {
              if (!pending.detached) onTextDelta(delta)
            },
          })).finally(() => pendingReplies.delete(pending))
          const first = await Promise.race([answer, yielded])
          if (first) return playback && !first.reply ? { ...first, listening:true } : first

          // Capture before the aside enters conversation history.
          const history = policy.captureHistory?.(sessionId)
          // Re-enter through the ordinary receipt/continuation path. No two
          // producers may stream into the same DSH turn.
          eventBus.background(sessionId, async () => {
            const result = await answer.catch(error => {
              if (!signal.aborted) log('deferred fast reply failed', error)
              return { reply: '刚才的请求没有处理成功，请重试。' }
            })
            if (signal.aborted || disposed) return
            if (result.toolCalls?.length) {
              executeAndScheduleFastTools({
                bot, toolCalls: result.toolCalls, epoch: userEpoch, startedAt, history,
                origin: { turn: getTurn(), ...(playback && {voice:true}) }, triggerUserText: combinedUserText,
              })
            } else if (result.reply) {
              eventBus.publish(createEventEnvelope({
                eventType: EVENT_TYPES.FAST_CONTINUATION, conversationId: sessionId,
                payload: { epoch: userEpoch, finalResult: { ...result, reply: playback ? result.reply : '回到刚才的问题，' + result.reply } },
              }))
            }
          })
          if (playback) return { listening:true, reply:'', toolCalls:[] }
          return { reply: '我还在处理「' + combinedUserText.slice(0, 48) + '」。', toolCalls: [] }
        },
      })

      // Foreground UI Turn is ALREADY CLOSED (`status === 'idle'`)!
      // Now execute Beat-1's Fast Tools and spin the background Event Loop!
      const toolCalls = outcome?.beatRes?.toolCalls
      if (!outcome?.interrupted && toolCalls?.length) {
        executeAndScheduleFastTools({
          bot,
          toolCalls,
          epoch: currentEpoch,
          personalRequest,
          startedAt,
          hop: 1,
          origin: { turn: outcome.turn, ...(playback && {voice:true}) },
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
      if (envelope.payload?.feedbackWake) {
        const advice = supervisor.takeIdleFeedback()
        if (!advice) return
        await runWithLazyUiTurn({
          beatKind:'continuation',
          runBeat:({signal,onTextDelta}) => activity.track('Fast · 核对主管反馈','检查最新对话与任务状态',signal,
            () => runStep(signal,token => policy.runFeedbackBeat({conversationId:sessionId,bot,workspaceId,
              sessionModelSelection:model.current(),advice,signal:token,onTextDelta:delta=>{
                if (!token.aborted) onTextDelta(delta)
              }}),45000)),
        })
        return
      }
      const { epoch, startedAt, finalResult, hop = 1, triggerUserText = '', beat1Reply = '', stepRecords = [] } = envelope.payload || {}
      // A detached operation survives an aside only while its owner is live.
      const operationId = envelope.payload?.operationId
      const operation = operationId && executeAndScheduleFastTools.takeOperation(operationId)
      if (operationId && !operation) return
      const ref = envelope.payload?.analysis
      const receipt = envelope.payload?.taskReceipt && finalResult && !finalResult.toolCalls?.length
      if (ref ? !executeAndScheduleFastTools.work.accept(ref, finalResult) : !operation && !receipt && typeof epoch === 'number' && epoch < userEpoch) {
        return
      }

      // accept() only hands back executable assignments after checking their
      // authorization against the current input, including read-only queries.
      const acceptedEpoch = operation?.epoch ?? (ref && finalResult?.toolCalls?.length ? userEpoch : epoch)
      let noticeLogged = false
      const outcome = await runWithLazyUiTurn({
        beatKind: 'continuation', voiceRequest:envelope.payload?.origin?.voiceRequest, voiceKind:ref ? 'analysis' : 'reply',
        taskIds: stepRecords.flatMap(record => record.taskIds || []),
        refs: Object.assign({}, ...stepRecords.map(record => record.taskRefs)),
        alwaysOpen: false, // Only open a UI turn if this background tick actually speaks to the user!
        prepareLeadingSurface: () => {
          if (noticeLogged) return
          noticeLogged = true
          const toolNames = [...new Set(stepRecords.map((r) => r.name))].join(' / ')
          session.append('user/message', {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: stepRecords.map((r) => r.name === 'fast_task_session'
              ? '已查询任务会话 ' + (r.taskIds?.join('、') || '') : `[${r.name}] ${r.output}`).join('\n') || '慢模型已完成接管' }],
            source: {
              kind: 'dsh-bots-realtime',
              form: 'notice',
              summary: `后台协调完成（${toolNames || '任务跟进'}）`.slice(0, 120),
            },
          }, { surfaceOp: 'append' })
        },
        runBeat: async ({ signal, onTextDelta }) => {
          if (finalResult) {
            if (finalResult.reply) onTextDelta(finalResult.reply)
            return finalResult
          }
          return activity.track('Fast · 核对结果',triggerUserText,signal,() =>
            continueFast({ ...envelope.payload, bot, signal, onTextDelta }))
        },
      })

      if (envelope.payload.supervisedOperation && !outcome?.interrupted)
        executeAndScheduleFastTools.rememberReply(envelope.payload.supervisedOperation,outcome?.beatRes?.reply)

      // Consume facts if we settled without preemption
      if (!ref && epoch === userEpoch && !outcome?.beatRes?.toolCalls?.length) {
        // A silent interface change has no assistant text in history.
        recentToolFacts.length = 0
        if (envelope.payload?.origin?.voice && !outcome?.interrupted && !outcome?.beatRes?.reply)
          recentToolFacts.push(...stepRecords.slice(-2))
      }

      const nextTools = outcome?.beatRes?.toolCalls
      if (ref && nextTools?.length) userCommands(nextTools)
      if (!outcome?.interrupted && nextTools?.length && acceptedEpoch === userEpoch) {
        executeAndScheduleFastTools({
          bot,
          toolCalls: nextTools,
          epoch: acceptedEpoch, operation,
          hop: hop + 1, startedAt,
          origin: envelope.payload.origin,
          triggerUserText,
          beat1Reply: outcome.beatRes.reply || beat1Reply,
          priorStepRecords: stepRecords,
        })
      }
      return
    }

    // ==================== 3. P1 & P2: Slow Runtime Events ====================
    if (envelope.event_type === EVENT_TYPES.DELIVERIES_READY) {
      const { batchId } = envelope.payload
      const events = pendingDeliveries.get(batchId) || []
      pendingDeliveries.delete(batchId)
      const tasks = await contextManager.activeTasksForConversation(sessionId, { includeRecentDone: true })
      const notices = []
      for (const event of events) {
        const item = tasks.find(t => t.id === event.task_id && t.batchId === batchId && t.conversationId === sessionId)
        if (!item || !checkEventFence(event, item).ok) continue
        const notice = policy.taskNotice(bot, event, item, tasks)
        if (notice) notices.push({ ...notice, id: item.id, item })
      }
      if (notices.length) await showNotice({
        ...notices[0],
        taskRefs: taskRefs(notices.map(n => n.item), sessionId),
        deliveryRoundId: notices.length === 1 ? notices[0].item.deliveryRoundId : undefined,
        summary: notices.map(n => n.id).join('、') + ' 的交付记录',
        reply: notices.map(n => n.reply).join('\n\n'),
        detail: notices.map(n => n.summary + '\n' + n.detail).join('\n\n'),
      }, notices.map(n => n.id))
      return
    }
    const related = envelope.task_id && contextManager
      ? await contextManager.activeTasksForConversation(sessionId, { includeRecentDone: true }) : []
    const task = related.find(t => t.id === envelope.task_id)

    const fence = checkEventFence(envelope, task)
    if (!fence.ok) {
      log(`realtime fence dropped stale event ${envelope.event_type} for ${envelope.task_id}: ${fence.reason}`)
      return
    }

    if (!single) supervisor.task({bot,epoch:userEpoch,triggerUserText:''},envelope,task)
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

    if (envelope.event_type === EVENT_TYPES.TASK_COMPLETED && task?.batchId && !envelope.payload.following?.length &&
        task.conversationId === sessionId && !task.deliverables?.length && task.priority !== 'urgent') {
      queueDelivery(task.batchId, envelope)
      return
    }
    const notice = policy.taskNotice(bot, envelope, task, related)
    if (!notice) return
    if (envelope.event_type === EVENT_TYPES.TASK_WAITING_USER) executeAndScheduleFastTools.work.noteQuestion(task)

    // Files are selected by DSH in the owning round, never by the summarizer.
    // Commit the original metadata in the same turn as the closing message.
    if (envelope.event_type === EVENT_TYPES.TASK_COMPLETED && task?.deliverables?.length &&
        task.deliveryRoundId === envelope.execution_id && task.conversationId === sessionId) {
      const delivery = await fileDelivery(task, { summary: notice.reply })
      if (!delivery) return
      await runWithLazyUiTurn({
        beatKind: 'slow_event', voiceKind:'delivery', alwaysOpen: true,
        prepareLeadingSurface(turn) {
          // Keep the executor's evidence available without asking Fast to
          // reconstruct links from it or presenting the text archive as a file.
          session.append('user/message', {
            id: randomUUID(), role: 'user',
            content: [{ type: 'text', text: String(task.result || task.title).slice(0, 2400) }],
            source: { kind: 'dsh-bots-realtime', form: 'notice', summary: task.id + ' 的执行摘要和验证记录' },
          }, { surfaceOp: 'append' })
          presentFiles(turn, delivery.files)
        },
        runBeat: async ({ onTextDelta }) => {
          onTextDelta(delivery.reply)
          return delivery
        },
      })
      return
    }

    if (notice.voiceKind === 'delivery' && task && task.deliveryRoundId === envelope.execution_id) {
      notice.deliveryRoundId = task.deliveryRoundId
      notice.taskRefs = taskRefs([task],sessionId)
    }
    await showNotice(notice, task ? [task.id] : [])
  }

  const agent = {
    id: sessionId,
    ...(single && {adaptive:true}),
    options: initialModelSelection ? { ...initialModelSelection } : {},
    session,
    model,
    inbox,
    get status() {
      return status
    },
    ctx: ctx || { get: () => null },

    attachVoice,
    supportsVoiceListening: true,
    supportsPlaybackControl: true,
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
      if (single && normalized.source?.kind==='tool-jobs') {
        single.background.notice(normalized)
        return
      }
      inbox.append(target === 'next-step' ? 'next-step' : 'next-turn', normalized)
      if (!wakeup) return
      if (single) {
        userEpoch++
        const text = extractUserText(normalized)
        eventBus.publish(createEventEnvelope({eventType: EVENT_TYPES.USER_MESSAGE,
          conversationId:sessionId,payload:{text,rawMessage:normalized,target,epoch:userEpoch}}))
        single.interrupt(text)
        return
      }

      // Advance userEpoch so any queued P1 background continuation ticks yield to this P0 user message!
      const playback = playbackContext(normalized)
      const input = commandText(extractUserText(normalized),playback)
      const continuing = holdsFloor(playback,input)
      const controlling = playbackOnly(playback,input)
      const listening = continuing || controlling || (playback && listenerCue(input))
      // A correction may arrive while the previous voice request is still
      // deciding which tool to call. Stop that inference, not existing jobs.
      if (continuing && !listenerCue(input)) {
        for (const pending of pendingReplies) {
          if (pending.voice && !pending.detached) pending.controller.abort({kind:'user'})
        }
      }
      if (!listening) userEpoch += 1
      const aside = !listening && executeAndScheduleFastTools.interrupt(input, userEpoch)
      if (!controlling && pendingReplies.size && /^(?:请)?(?:先别做了?|停一下|停止|停掉|取消|中止|别做了|停下|stop|cancel)[。！!.\s]*$/i.test(input)) {
        stoppedBeforeDispatch = userEpoch
      }
      if (!listening) for (const pending of pendingReplies) {
        if (aside) {
          pending.detached = true
          pending.yield()
        } else {
          pending.controller.abort({ kind: 'user' })
        }
      }

      if (
        !listening && activeTurnAbort &&
        !activeTurnAbort.signal.aborted &&
        ((target === 'next-step' && !aside) || activeBeatKind === 'continuation' ||
          (explainingOptions && executeAndScheduleFastTools.work.isDecision(input)))
      ) {
        activeTurnCancelCause = { kind: 'user' }
        activeTurnAbort.abort(activeTurnCancelCause)
      }

      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.USER_MESSAGE,
        channel: CHANNELS.INTERACTIVE,
        conversationId: sessionId,
        payload: {
          text: input,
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
      if (single) single.cancel(cause)
      executeAndScheduleFastTools.interrupt()
      for (const pending of pendingReplies) pending.controller.abort(cause)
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

    prepareVoice,
    workSnapshot: executeAndScheduleFastTools.work.snapshot,
    activitySnapshot: activity.snapshot,
    backgroundTools:single?.background,
    queueInput:single?.queueInput,
    stopLoop(id) {
      // Compare and cancel synchronously: a delayed click from the previous
      // loop must never interrupt a new user request in this conversation.
      if (!single?.matches(id)) return false
      agent.cancel({kind:'user'})
      activity.event('已停止本轮')
      return true
    },
    toolTrace: activity.trace,
    focusWork: executeAndScheduleFastTools.work.focusWork,
    stopAnalysis: executeAndScheduleFastTools.work.stop,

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
      voiceFront?.close()
      disposed = true
      activity.trace.clear()
      spokenTurns.clear()
      voiceDirectory = null
      unsubscribeBus()
      this.cancel({ kind: 'disposed' }, { keepInbox: true })
      await this.whenIdle()
      try { agentRef?.hostTools?.dispose?.() } catch { /* ignore */ }
      if (scope && typeof scope.dispose === 'function') {
        try { await scope.dispose() } catch { /* ignore */ }
      }
    },
  }

  // The DSH scope key must match scopeTarget(agent, agent). Sharing a key
  // across restored private chats makes host prompt registrations collide.
  const scope = ctx && dshScope?.createScope?.(ctx, agent)
  if (scope) agent.ctx = scope.ctx
  agentRef = agent
  return agent
}
