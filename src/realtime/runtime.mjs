import { randomUUID } from 'node:crypto'
import { workspaceScope } from '../workspaces.mjs'
import { CHANNELS, EVENT_TYPES, checkEventFence, createEventEnvelope } from './envelope.mjs'
import { createRealtimeEventBus } from './event-bus.mjs'
import { createContextManager } from './context-manager.mjs'
import { createInteractionPolicy } from './interaction-policy.mjs'
import { createRealtimeFastAgent } from './fast-agent.mjs'
import { executeFastTool } from './fast-tools.mjs'
import { createSlowEventBridge } from './slow-bridge.mjs'

const MAX_FAST_HOPS = 6

/**
 * Top-level Realtime Agent Runtime Coordinator for `dsh-bots`:
 * - Manages `RealtimeFastAgent` instances registered in DSH's `ctx.sessions` & `ctx.agents`
 *   so Realtime Bots (`runtime.kind === 'realtime'`) run natively inside DSH's Session Chat UI.
 * - Manages Realtime Room Coordinators (`room:<roomId>:<botId>`) so `@RealtimeBot` in a group
 *   chat Room replies in < 1s without blocking the room, spins background Fast Tools, and
 *   PROACTIVELY posts in-character Bot messages into the Room when background Slow tasks
 *   ask questions, reach milestones, complete, or fail.
 * - Delegates all complex execution to `dsh-bots`'s existing Task Board + Slow DSH/ACP Agents,
 *   adding `taskRevision` fencing, `steer` mid-flight updates, and 4-layer cancellation.
 */
export function createRealtimeRuntime({
  ctx,
  store,
  service,
  memory = null,
  storageDir = '',
  emit = () => {},
  log = () => {},
  warn = (...args) => {
    try { console.warn('[dsh-bots][realtime]', ...args) } catch { /* ignore */ }
  },
  llmStream = null,
}) {
  const eventBus = createRealtimeEventBus({ storageDir, log })
  const contextManager = createContextManager({ store, storageDir })
  const policy = createInteractionPolicy({ ctx, store, contextManager, memory, log, llmStream })
  const slowBridge = createSlowEventBridge({ ctx, store, eventBus, contextManager, log })

  const liveSessions = new Map() // sessionId -> { agent, session, data, detachSession, detachAgent, botId, workspaceId }
  const roomActors = new Map()   // convId `room:${roomId}:${botId}` -> { unsubscribe, getEpoch, bumpEpoch, recentToolFacts }
  const progressByConv = new Map() // conversationId -> Map<taskId, progressFrame>

  function recordAndEmitProgress(frame) {
    if (!frame?.conversationId || !frame?.taskId) return
    let map = progressByConv.get(frame.conversationId)
    if (!map) {
      map = new Map()
      progressByConv.set(frame.conversationId, map)
    }
    map.set(frame.taskId, frame)
    emit('realtime.task_progress', frame)
  }

  function listConversationProgress(conversationId) {
    const map = progressByConv.get(conversationId)
    return map ? [...map.values()] : []
  }

  function allActiveProgress() {
    const out = {}
    for (const [convId, map] of progressByConv.entries()) {
      out[convId] = [...map.values()]
    }
    return out
  }

  async function resolveSlowAssignee(bot, explicitAssigneeBotId = null) {
    if (explicitAssigneeBotId) {
      const target = await store.getBot(explicitAssigneeBotId)
      if (target && !target.archived) return target.id
    }
    const slowTarget = bot?.runtime?.kind === 'realtime' ? (bot.runtime.slowTarget || 'self') : 'self'
    if (slowTarget === 'orchestrator') {
      const all = await store.listBots()
      const orch = all.find((b) => b.isOrchestrator && !b.archived && b.id !== bot.id)
      if (orch) return orch.id
    } else if (slowTarget && slowTarget !== 'self') {
      const named = await store.getBot(slowTarget)
      if (named && !named.archived) return named.id
    }
    return bot.id
  }

  const coordinator = {
    async submitSlowTask({
      conversationId,
      roomId = null,
      bot,
      workspaceId,
      title,
      brief,
      assigneeBotId = null,
      useWorktree = false,
      priority = 'normal',
    }) {
      const assigneeId = await resolveSlowAssignee(bot, assigneeBotId)
      let normWs = workspaceId || bot?.workspaceId || null
      if (normWs && typeof service.normalizeWorkspace === 'function') {
        normWs = (await service.normalizeWorkspace(normWs)) || normWs
      }
      if (!normWs && typeof service.listWorkspaces === 'function') {
        const allWs = await service.listWorkspaces()
        normWs = (allWs.find((w) => w.default) || allWs[0])?.id || null
      }
      const task = await store.createTask({
        title: String(title || '').trim() || '后台执行任务',
        brief: String(brief || '').trim(),
        assignee: { kind: 'bot', id: assigneeId },
        workspaceId: normWs,
        conversationId,
        sourceSessionId: roomId ? null : conversationId,
        sourceRoomId: roomId || null,
        createdBy: { kind: 'bot', id: bot.id, name: bot.name },
        humanReview: false,
        status: 'todo',
        priority,
        worktree: useWorktree ? { enabled: true } : null,
      })
      contextManager.trackConversationTask(conversationId, task.id)

      // Kick off dispatch asynchronously (dispatchTask returns as soon as the prompt is queued
      // into the Slow session; we still catch startup errors and emit task.failed if needed)
      const dispatchRes = await service.dispatchTask(task.id, { byBotId: bot.id })
      if (!dispatchRes?.ok) {
        return { ok: false, error: dispatchRes?.error || '派发失败', task }
      }
      return {
        ok: true,
        task,
        assigneeId,
        roundId: dispatchRes.roundId || null,
        sessionId: dispatchRes.sessionId || null,
      }
    },

    async steerSlowTask({ conversationId, bot, taskId, note }) {
      const task = await store.getTask(taskId)
      if (!task) return { ok: false, error: `任务 ${taskId} 不存在` }
      if (['done', 'canceled'].includes(task.status)) {
        return { ok: false, error: `任务 ${task.id} 已结束（${task.status}）` }
      }
      const added = await store.addTaskSupplement(task.id, {
        text: note,
        actor: bot ? { kind: 'bot', id: bot.id, name: bot.name } : null,
      })
      const updatedTask = added?.task || task
      const res = await service.steerTask(updatedTask.id, note, { wasWaiting: added?.wasWaiting })
      recordAndEmitProgress({
        conversationId,
        botId: bot?.id || null,
        taskId: updatedTask.id,
        taskTitle: updatedTask.title,
        taskRevision: updatedTask.taskRevision || 1,
        executionId: updatedTask.activeRoundId || null,
        eventType: 'task.steered',
        status: updatedTask.status,
        stage: 'steered',
        message: `已注入补充要求：${String(note).slice(0, 80)}`,
        waitingUser: null,
        at: Date.now(),
      })
      return {
        ok: true,
        taskId: updatedTask.id,
        taskRevision: updatedTask.taskRevision || 1,
        deliveryMode: res?.mode || 'recorded',
      }
    },

    async reviseSlowTask({ conversationId, bot, taskId, title, brief, clearSupplements = false }) {
      const existing = await store.getTask(taskId)
      if (!existing) return { ok: false, error: `任务 ${taskId} 不存在` }
      if (existing.status === 'canceled') return { ok: false, error: `任务 ${existing.id} 已取消` }

      // 1. Bump taskRevision IMMEDIATELY (0ms logical fence against late events from old round!)
      const revised = await store.reviseTask(existing.id, {
        title,
        brief,
        note: brief,
        clearSupplements,
        actor: bot ? { kind: 'bot', id: bot.id, name: bot.name } : null,
      })
      if (!revised) return { ok: false, error: `无法修订任务 ${taskId}` }

      // 2. Stop stale running round silently (Execution + Tool cancel)
      if (revised.previousRoundId) {
        await service.stopRound(existing.id, {
          reason: `任务目标升级为 Rev#${revised.task.taskRevision}，中止旧执行`,
          silent: true,
        }).catch(() => {})
      }

      // 3. Reset status to todo and dispatch a fresh Execution (Round) stamped with new taskRevision
      await store.updateTask(existing.id, { status: 'todo' })
      const dispatched = await service.dispatchTask(existing.id, { byBotId: bot?.id || null })
      return {
        ok: Boolean(dispatched?.ok),
        error: dispatched?.error,
        taskId: existing.id,
        taskRevision: revised.task.taskRevision,
        roundId: dispatched?.roundId || null,
      }
    },

    async cancelSlowTask({ conversationId, bot, taskId, reason = '用户取消' }) {
      const existing = await store.getTask(taskId)
      if (!existing) return { ok: false, error: `任务 ${taskId} 不存在` }

      // Layer 1: Logical cancel fence IMMEDIATELY
      await store.updateTask(existing.id, { status: 'canceled', waitingUser: null })

      // Layer 2 & 3: Stop active round + abort DSH session + kill background jobs
      if (existing.activeRoundId) {
        await service.stopRound(existing.id, { reason, silent: true, keepStatusCanceled: true }).catch(() => {})
      } else if (existing.sessionId) {
        await service.cancelSession(existing.sessionId).catch(() => {})
      }
      if (existing.sessionId && typeof service.killSessionJobs === 'function') {
        await service.killSessionJobs(existing.sessionId).catch(() => {})
      }
      // Ensure status stays 'canceled' even if stopRound touched it
      await store.updateTask(existing.id, { status: 'canceled', activeRoundId: null, waitingUser: null })

      recordAndEmitProgress({
        conversationId,
        botId: bot?.id || null,
        taskId: existing.id,
        taskTitle: existing.title,
        taskRevision: existing.taskRevision || 1,
        executionId: null,
        eventType: 'task.canceled',
        status: 'canceled',
        stage: 'canceled',
        message: reason,
        waitingUser: null,
        at: Date.now(),
      })
      return { ok: true, taskId: existing.id }
    },
  }

  async function buildPeerContext(bot) {
    const [allBots, workspaces] = await Promise.all([
      store.listBots(),
      typeof service.listWorkspaces === 'function' ? service.listWorkspaces() : Promise.resolve([]),
    ])
    const others = allBots.filter((b) => !b.archived && b.id !== bot.id)
    const peerBotsText = others.length
      ? others.map((b) => `- ${b.id}「${b.name}」${b.isOrchestrator ? ' [主控]' : ''}${b.runtime?.kind ? ` [${b.runtime.kind}]` : ''}`).join('\n')
      : '（暂无其他协同 Bot）'
    const workspacesText = workspaces.length
      ? workspaces.map((w) => `- ${w.id} · ${w.title || w.path}${w.default ? ' [默认]' : ''}`).join('\n')
      : ''
    return { peerBotsText, workspacesText }
  }

  // ---------------------------------------------------------------- Native DSH Session Registration

  /**
   * Create/restore a real host session through the same services the native
   * agent loop uses.  `SessionStore.prepare` takes a `SessionData`, so the
   * persistence handle and the header must come from `ctx.sessionData`; the
   * old `persistence.open(id, 'write')` + `sessions.prepare(id, opts)` path
   * produced a private fake session that the host catalog could never find.
   * Failures deliberately propagate: a bot without a host session must not
   * report a successful mount.
   */
  async function acquireHostSession(sessionId, cwd, restore = false) {
    const sessionsSvc = ctx?.get?.('sessions', false)
    const sessionDataSvc = ctx?.get?.('sessionData', false)
    if (!sessionsSvc || typeof sessionsSvc.prepare !== 'function' || typeof sessionsSvc.enter !== 'function') {
      throw new Error(`realtime: DSH sessions service is unavailable; cannot mount session "${sessionId}"`)
    }
    if (!sessionDataSvc || typeof sessionDataSvc.create !== 'function' || typeof sessionDataSvc.open !== 'function') {
      throw new Error(`realtime: DSH sessionData service is unavailable; cannot create a persisted session "${sessionId}"`)
    }

    const meta = cwd ? { cwd } : {}
    let data
    let mode
    if (restore) {
      try {
        data = await sessionDataSvc.open(sessionId, { mode: 'write' })
        mode = 'restore'
      } catch (err) {
        // Bindings created before this fix point at rt-* ids that were never
        // written to DSH storage. Recreate only "not found"; surface every
        // other error (corruption, lock, unavailable storage) instead of
        // silently replacing the user's history.
        if (err?.name !== 'SessionPersistenceNotFoundError') throw err
        warn(`realtime session "${sessionId}" has no stored log; creating it under its bound id`, err)
        data = await sessionDataSvc.create(sessionId, meta)
        mode = 'create'
      }
    } else {
      data = await sessionDataSvc.create(sessionId, meta)
      mode = 'create'
    }

    let detachSession = () => {}
    let entered = false
    try {
      const session = sessionsSvc.prepare(data, { mode })
      // Session construction may append the seed/restore marker. Drain those
      // unstored events into the persistence handle before announcing it.
      if (typeof data.flush === 'function') await data.flush()
      detachSession = sessionsSvc.enter(session) || (() => {})
      entered = true
      if (typeof sessionsSvc.announce === 'function') await sessionsSvc.announce(session)
      return { session, data, detachSession }
    } catch (err) {
      if (entered) {
        try { detachSession() } catch { /* ignore */ }
      }
      try { await data.close?.() } catch { /* ignore */ }
      throw err
    }
  }

  async function mountFastSession({ sessionId, bot, kind, workspaceId, cwd, title, restore = false }) {
    if (liveSessions.has(sessionId)) {
      // A runtime hot-reload may still hold sessions mounted before workspace
      // registration existed. Membership is idempotent, so repair it here too.
      await service.attachSessionToWorkspace(sessionId, workspaceId)
      return liveSessions.get(sessionId)
    }

    const initialModel = (bot?.runtime?.kind === 'realtime' && bot.runtime.fastModel?.provider && bot.runtime.fastModel?.model)
      ? {
          provider: bot.runtime.fastModel.provider,
          model: bot.runtime.fastModel.model,
          ...(bot.runtime.fastModel.reasoningEffort ? { reasoningEffort: bot.runtime.fastModel.reasoningEffort } : {}),
        }
      : null

    const { session, data, detachSession } = await acquireHostSession(sessionId, cwd, restore)
    let agent = null
    let detachAgent = () => {}
    try {
      // SessionStore makes the session catalog-visible, while the workspace
      // sidebar and native openSession() require explicit membership.
      await service.attachSessionToWorkspace(sessionId, workspaceId)
      agent = createRealtimeFastAgent({
        ctx,
        sessionId,
        session,
        botId: bot.id,
        workspaceId,
        initialModelSelection: initialModel,
        eventBus,
        contextManager,
        policy,
        toolEnv: { store, service, memory, coordinator },
        onProgressFrame: recordAndEmitProgress,
        getBot: () => store.getBot(bot.id),
        getPeerContext: buildPeerContext,
        log,
      })

      if (initialModel && !restore) {
        agent.model.select(initialModel)
      }

      const agentsSvc = ctx?.get?.('agents', false)
      if (agentsSvc) {
        try {
          if (typeof agentsSvc.enter === 'function' && typeof agentsSvc.announce === 'function') {
            detachAgent = agentsSvc.enter(agent) || (() => {})
            await agentsSvc.announce(agent, restore ? 'resume' : 'startup')
          } else if (typeof agentsSvc.register === 'function') {
            detachAgent = agentsSvc.register(agent) || (() => {})
          }
        } catch (err) {
          warn(`realtime agents.enter/announce failed for ${sessionId}`, err)
        }
      }

      await store.bindSession({
        sessionId,
        botId: bot.id,
        kind,
        taskId: null,
        workspaceId,
        cwd,
        realtime: true,
        title: title || bot.name,
      })

      // Set friendly title via host title service if available
      const cleanTitle = String(title || bot.name || '').trim().slice(0, 80)
      if (cleanTitle) {
        try {
          const titles = ctx?.get?.('sessionTitle', false)
          if (titles?.rename && session) await titles.rename(session, cleanTitle)
        } catch (err) {
          warn(`realtime title rename failed for ${sessionId}`, err)
        }
      }

      const entry = { sessionId, agent, session, data, detachAgent, detachSession, botId: bot.id, workspaceId, kind }
      liveSessions.set(sessionId, entry)
      return entry
    } catch (err) {
      // Leave no half-registered session/agent behind when binding fails.
      if (agent) {
        try { await agent.dispose() } catch { /* ignore */ }
      }
      try { detachAgent() } catch { /* ignore */ }
      try { await data.close?.() } catch { /* ignore */ }
      try { detachSession() } catch { /* ignore */ }
      throw err
    }
  }

  async function releaseSession(sessionId) {
    const entry = liveSessions.get(sessionId)
    if (!entry) return
    liveSessions.delete(sessionId)
    await entry.agent.dispose().catch(() => {})
    try { await entry.data?.close?.() } catch { /* ignore */ }
    try { entry.detachAgent() } catch { /* ignore */ }
    try { entry.detachSession() } catch { /* ignore */ }
  }

  async function openPrivate(bot, options = {}) {
    if (!bot || bot.archived) throw new Error('Bot 已停用或不存在')
    const workspaces = await service.listWorkspaces()
    const scope = await workspaceScope(workspaces, options.workspaceId ?? bot.chatWorkspaceId ?? bot.workspaceId)
    const existingBinding = bot.sessionId ? await store.bindingFor(bot.sessionId) : null

    if (options.peek) {
      const valid = existingBinding?.realtime && existingBinding.botId === bot.id
      return { sessionId: valid ? bot.sessionId : null, created: false, peek: true }
    }

    if (
      !options.reset &&
      !options.replace &&
      bot.sessionId &&
      existingBinding?.realtime &&
      existingBinding.kind === 'private' &&
      existingBinding.botId === bot.id &&
      existingBinding.workspaceId === scope.workspaceId
    ) {
      await mountFastSession({
        sessionId: bot.sessionId,
        bot,
        kind: 'private',
        workspaceId: scope.workspaceId,
        cwd: scope.cwd,
        title: bot.name,
        restore: true,
      })
      return { sessionId: bot.sessionId, created: false, reused: true, realtime: true }
    }

    const sessionId = `rt-${randomUUID()}`
    await mountFastSession({
      sessionId,
      bot,
      kind: 'private',
      workspaceId: scope.workspaceId,
      cwd: scope.cwd,
      title: bot.name,
      restore: false,
    })
    await store.updateBot(bot.id, { sessionId, chatWorkspaceId: scope.workspaceId })
    return {
      sessionId,
      botId: bot.id,
      workspaceId: scope.workspaceId,
      created: true,
      ...(options.reset ? { reset: true } : {}),
      realtime: true,
    }
  }

  async function createWorkspaceChat(bot, scope) {
    const sessionId = `rt-${randomUUID()}`
    await mountFastSession({
      sessionId,
      bot,
      kind: 'workspace',
      workspaceId: scope.workspaceId,
      cwd: scope.cwd,
      title: `${bot.name}`,
      restore: false,
    })
    return { sessionId, botId: bot.id, workspaceId: scope.workspaceId, created: true, realtime: true }
  }

  async function restore() {
    const bindings = await store.listBindings()
    for (const record of bindings) {
      if (!record?.realtime || !record.sessionId || !record.botId) continue
      const bot = await store.getBot(record.botId)
      if (!bot || bot.archived || bot.runtime?.kind !== 'realtime') continue
      try {
        await mountFastSession({
          sessionId: record.sessionId,
          bot,
          kind: record.kind || 'private',
          workspaceId: record.workspaceId,
          cwd: record.cwd,
          title: record.title || bot.name,
          restore: true,
        })
      } catch (err) {
        warn(`realtime session restore failed for ${record.sessionId}`, err)
      }
    }
  }

  // ---------------------------------------------------------------- Group Chat Room Proactive Coordinator

  function ensureRoomActor(roomId, botId, workspaceId = null) {
    const convId = `room:${roomId}:${botId}`
    if (roomActors.has(convId)) return roomActors.get(convId)

    contextManager.ensureConversation(convId, {
      kind: 'room',
      botId,
      roomId,
      workspaceId,
    })

    let epoch = 0
    const recentToolFacts = []

    async function runRoomFastTools({ bot, toolCalls, originEpoch, hop = 1, triggerUserText = '', beat1Reply = '', priorStepRecords = [] }) {
      if (!toolCalls?.length) return
      const stepRecords = [...priorStepRecords]
      for (const tc of toolCalls) {
        const output = await executeFastTool(tc.name, tc.args, {
          conversationId: convId,
          roomId,
          bot,
          workspaceId,
          contextManager,
          store,
          service,
          memory,
          coordinator,
        })
        const rec = { id: tc.id, name: tc.name, args: tc.args, output, at: Date.now() }
        stepRecords.push(rec)
        recentToolFacts.push(rec)
        if (recentToolFacts.length > 16) recentToolFacts.shift()
      }
      if (hop >= MAX_FAST_HOPS) return
      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.FAST_CONTINUATION,
        channel: CHANNELS.EXECUTION,
        conversationId: convId,
        payload: { epoch: originEpoch, hop, triggerUserText, beat1Reply, stepRecords },
      }))
    }

    const unsubscribe = eventBus.subscribe(convId, async (envelope) => {
      const bot = await store.getBot(botId)
      const roomsSvc = service.rooms?.()
      if (!bot || bot.archived || !roomsSvc) return

      // 1. Background Fast Continuation Tick in Room -> speaks proactively if non-silent!
      if (envelope.event_type === EVENT_TYPES.FAST_CONTINUATION) {
        const { epoch: tickEpoch, hop = 1, triggerUserText = '', beat1Reply = '', stepRecords = [] } = envelope.payload || {}
        if (typeof tickEpoch === 'number' && tickEpoch < epoch) return
        const peerCtx = await buildPeerContext(bot)
        const res = await policy.runContinuationBeat({
          conversationId: convId,
          bot,
          workspaceId,
          peerBotsText: peerCtx.peerBotsText,
          workspacesText: peerCtx.workspacesText,
          stepRecords,
          triggerUserText,
          beat1Reply,
        })
        if (res.shouldSpeak && res.reply) {
          contextManager.recordTurnMessage(convId, 'assistant', res.reply)
          await roomsSvc.postProactiveBotMessage(roomId, {
            bot,
            text: res.reply,
          })
        }
        if (res.toolCalls?.length && tickEpoch === epoch) {
          await runRoomFastTools({
            bot,
            toolCalls: res.toolCalls,
            originEpoch: tickEpoch,
            hop: hop + 1,
            triggerUserText,
            beat1Reply: res.reply || beat1Reply,
            priorStepRecords: stepRecords,
          })
        }
        return
      }

      // 2. Slow Runtime Event linked to this Room -> Bot PROACTIVELY posts in the Group Chat!
      const task = envelope.task_id ? await store.getTask(envelope.task_id) : null
      const fence = checkEventFence(envelope, task)
      if (!fence.ok) return

      recordAndEmitProgress({
        conversationId: convId,
        roomId,
        botId: bot.id,
        taskId: envelope.task_id,
        taskTitle: task?.title || envelope.payload?.title || '',
        taskRevision: envelope.task_revision,
        executionId: envelope.execution_id,
        eventType: envelope.event_type,
        status: task?.status || envelope.payload?.status || 'in_progress',
        stage: envelope.payload?.stage || null,
        message: envelope.payload?.message || envelope.payload?.summary || envelope.payload?.question || envelope.payload?.error || '',
        at: envelope.timestamp,
      })

      if (envelope.channel === CHANNELS.BACKGROUND || envelope.event_type === EVENT_TYPES.TASK_PROGRESS || envelope.event_type === EVENT_TYPES.TASK_STARTED) {
        return
      }
      if (!policy.shouldProactivelySpeak(bot, envelope)) return

      const curEpoch = epoch
      const peerCtx = await buildPeerContext(bot)
      const res = await policy.runSlowEventBeat({
        conversationId: convId,
        bot,
        envelope,
        task,
        workspaceId,
        peerBotsText: peerCtx.peerBotsText,
        workspacesText: peerCtx.workspacesText,
      })

      if (res.shouldSpeak && res.reply) {
        contextManager.recordTurnMessage(convId, 'assistant', res.reply)
        await roomsSvc.postProactiveBotMessage(roomId, {
          bot,
          text: res.reply,
          backingSessionId: task?.sessionId || null,
          taskCard: task
            ? {
                taskId: task.id,
                title: task.title,
                status: task.status,
                assignee: task.assignee,
                result: task.result ? String(task.result).slice(0, 300) : null,
              }
            : null,
        })
      }

      if (res.toolCalls?.length) {
        await runRoomFastTools({
          bot,
          toolCalls: res.toolCalls,
          originEpoch: curEpoch,
          hop: 1,
          triggerUserText: res.notice?.summary || '',
          beat1Reply: res.reply || '',
          priorStepRecords: [],
        })
      }
    })

    const actor = {
      convId,
      unsubscribe,
      nextEpoch: () => ++epoch,
      takeToolFacts: () => recentToolFacts.splice(0, recentToolFacts.length),
      runRoomFastTools,
    }
    roomActors.set(convId, actor)
    return actor
  }

  /**
   * Called by `rooms.mjs` when a `realtime` Bot is `@mentioned` in a Group Chat Room:
   * - Beat 1 replies in < 1s so the Room is NEVER blocked!
   * - Background Fast Tools + Slow Tasks run asynchronously, and when done/blocked/asking,
   *   the Bot proactively posts follow-up messages straight into the Room!
   */
  async function runRoomTurn({ room, bot, prompt, messages = [], signal, onProgress }) {
    const actor = ensureRoomActor(room.id, bot.id, room.workspaceId || bot.workspaceId)
    const curEpoch = actor.nextEpoch()
    const latestUserMsg = messages.length ? messages[messages.length - 1] : null
    const userText = latestUserMsg
      ? (messages.length > 1
          ? messages.slice(-6).map((m) => `[${m.sender?.name || '成员'}] ${m.text}`).join('\n')
          : latestUserMsg.text)
      : prompt

    contextManager.recordTurnMessage(actor.convId, 'user', userText)
    onProgress?.({ sessionId: actor.convId, stage: 'thinking', detail: '快模型正在快速响应…' })

    const peerCtx = await buildPeerContext(bot)
    let preview = ''
    const beatRes = await policy.runUserBeat({
      conversationId: actor.convId,
      bot,
      userText,
      workspaceId: room.workspaceId || bot.workspaceId,
      peerBotsText: peerCtx.peerBotsText,
      workspacesText: peerCtx.workspacesText,
      recentToolFacts: actor.takeToolFacts(),
      signal,
      onTextDelta: (delta) => {
        preview += delta
        onProgress?.({ stage: 'drafting', detail: '正在回复群聊…', preview: preview.slice(0, 160) })
      },
    })

    const replyText = (beatRes?.reply || '').trim() || '收到，我马上跟进。'
    contextManager.recordTurnMessage(actor.convId, 'assistant', replyText)

    // Schedule Fast Tools asynchronously AFTER returning the immediate Room reply!
    if (!signal?.aborted && beatRes?.toolCalls?.length) {
      queueMicrotask(() => {
        void actor.runRoomFastTools({
          bot,
          toolCalls: beatRes.toolCalls,
          originEpoch: curEpoch,
          hop: 1,
          triggerUserText: userText,
          beat1Reply: replyText,
          priorStepRecords: [],
        }).catch((err) => log('realtime room fast-tools error', err))
      })
    }

    return { text: replyText, sessionId: actor.convId }
  }

  function getAgent(sessionId) {
    return liveSessions.get(sessionId)?.agent || null
  }

  function hasSession(sessionId) {
    return liveSessions.has(sessionId)
  }

  async function flush(conversationId) {
    await eventBus.flush(conversationId)
  }

  async function dispose() {
    slowBridge.dispose()
    for (const id of [...liveSessions.keys()]) {
      await releaseSession(id)
    }
    for (const actor of roomActors.values()) {
      try { actor.unsubscribe() } catch { /* ignore */ }
    }
    roomActors.clear()
    eventBus.dispose()
  }

  return {
    eventBus,
    contextManager,
    policy,
    slowBridge,
    coordinator,
    openPrivate,
    createWorkspaceChat,
    restore,
    releaseSession,
    runRoomTurn,
    getAgent,
    hasSession,
    listConversationProgress,
    allActiveProgress,
    readArtifact: (taskId, artifactId) => contextManager.readArtifact(taskId, artifactId),
    flush,
    dispose,
  }
}
