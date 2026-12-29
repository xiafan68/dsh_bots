import { adaptiveActor } from './adaptive-loop.mjs'
import { sessionAdaptive } from './adaptive-config.mjs'
import { userCommands } from './supervisor.mjs'
import { botDirectory } from './assignments.mjs'
import { recentActivity } from './progress.mjs'
import { mountHostTools } from './host-tools.mjs'
import { createThinkingAdapter } from './subagent-adapter.mjs'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { workspaceScope } from '../workspaces.mjs'
import { CHANNELS, EVENT_TYPES, checkEventFence, createEventEnvelope } from './envelope.mjs'
import { createRealtimeEventBus } from './event-bus.mjs'
import { createContextManager } from './context-manager.mjs'
import { createInteractionPolicy } from './interaction-policy.mjs'
import { createRealtimeFastAgent } from './fast-agent.mjs'
import { createFastScheduler } from './fast-budget.mjs'
import { createSlowEventBridge } from './slow-bridge.mjs'
import { createMemoryMaintenance } from './memory-maintenance.mjs'
import { memoryReviewContext } from './prompts.mjs'

// Transient provider state. Never attach this to room messages, task notices,
// the event journal, or progress frames.
function roomInference(parent) {
  const ctrl = new AbortController()
  const signal = parent ? AbortSignal.any([parent,ctrl.signal]) : ctrl.signal
  const reasoning = new Map()
  const step = {
    ctrl, signal, reasoning, text:'',
    freeze() {
      if (step.frozen) return
      step.frozen = true
      step.timer = setTimeout(()=>ctrl.abort({kind:'feedback'}),500)
    },
    draft(delta) {
      if (signal.aborted) return
      if (delta==null) { step.text=''; reasoning.clear() }
      else step.text+=delta
    },
    reason(chunk) {
      if (signal.aborted) return
      const key=chunk.index ?? 0
      reasoning.set(key,chunk.block || {type:'reasoning',text:(reasoning.get(key)?.text || '')+chunk.text})
    },
  }
  return step
}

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
  userId = 'local',
  llmStream = null,
}) {
  const eventBus = createRealtimeEventBus({ storageDir, log })
  const contextManager = createContextManager({ store, storageDir })
  const thinking = createThinkingAdapter({ ctx, log })
  const liveSessions = new Map() // sessionId -> { agent, session, data, detachSession, detachAgent, botId, workspaceId }
  const policy = createInteractionPolicy({
    listConversationProgress, thinking, ctx, store, contextManager, memory, userId, log, llmStream,
    skillPromptFor: async ({ conversationId, bot }) => {
      const host = liveSessions.get(conversationId)?.agent?.hostTools
      return typeof host?.skillPrompt === 'function' ? await host.skillPrompt(bot) : ''
    },
  })
  const memoryMaintenance = createMemoryMaintenance({
    memory, store, service, storageDir, log,
    sessionFor: async id => {
      const live = liveSessions.get(id)?.session
      if (live) return live
      const log = await ctx.get('sessionQuery', false)?.readSession(id)
      if (!log) return null
      return { inheritedEventCount: log.inheritedEventCount, snapshotEvents: (from,to) => log.events.slice(from,to) }
    },
    currentLogicFor: ({ bot }) => memoryReviewContext(bot),
    review: async ({ bot, systemText, data }) => {
      // A host-provided stream is commonly a deterministic foreground/test
      // transport. Never consume it from an invisible maintenance job.
      if (llmStream) return ''
      const entry = [...liveSessions.values()].find(item => item.botId === bot.id && item.kind === 'private')
      const selection = entry?.agent?.model?.current?.()
      const rt = bot.runtime
      const actor = rt?.realtimeMode === 'native' || rt?.adaptive?.enabled ? adaptiveActor(bot, rt.adaptive || {}) : bot
      const modelRoute = await policy.resolveFastModelRoute(actor, selection)
      const result = await policy.streamModel({
        bot, systemText, modelRoute, tools: [], signal: AbortSignal.timeout(90000),
        messages: [{ role: 'user', content: [{ type: 'text', text: data }] }],
      })
      // Maintenance requires a complete JSON response. Preserve the round
      // when the model is unavailable or returns no usable text so a manual
      // retry can process it later.
      const text = typeof result?.text === 'string' ? result.text.trim() : ''
      return text && !result.toolCalls?.length ? { text, route: result.route } : null
    },
  })
  const slowBridge = createSlowEventBridge({ ctx, store, eventBus, contextManager, log,
    traceFor: id => getAgent(id)?.toolTrace })
  const roomActors = new Map()   // convId `room:${roomId}:${botId}` -> { unsubscribe, getEpoch, bumpEpoch, recentToolFacts }
  const progressByConv = new Map() // conversationId -> Map<taskId, progressFrame>

  function recordAndEmitProgress(frame) {
    if (!frame?.conversationId || !frame?.taskId) return
    let map = progressByConv.get(frame.conversationId)
    if (!map) {
      map = new Map()
      progressByConv.set(frame.conversationId, map)
    }
    frame = { ...frame, recent: recentActivity(map.get(frame.taskId), frame) }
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
      return target && !target.archived ? target.id : null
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

  async function taskWorkspace(workspaceId, bot) {
    let normWs = workspaceId || bot?.workspaceId || null
    if (normWs && typeof service.normalizeWorkspace === 'function') {
      normWs = (await service.normalizeWorkspace(normWs)) || normWs
    }
    if (!normWs && typeof service.listWorkspaces === 'function') {
      const allWs = await service.listWorkspaces()
      normWs = (allWs.find((w) => w.default) || allWs[0])?.id || null
    }
    return normWs
  }

  const coordinator = {
    async submitPlan({bot, conversationId, workspaceId, plan, current}) {
      const tasks = await store.createTaskPlan({plan, bot, conversationId, current,
        workspaceId:await taskWorkspace(workspaceId,bot)})
      for (const task of tasks) contextManager.trackConversationTask(conversationId,task.id)
      const roots = tasks.filter(t=>!t.afterTask)
      const messages = new Map()
      for (let i=0; i<roots.length; i+=4) {
        await Promise.all(roots.slice(i,i+4).map(async task=>{
          const res = current() ? await service.dispatchTask(task.id,{byBotId:bot.id,expectedUpdatedAt:task.updatedAt})
            .catch(e=>({error:e.message})) : {error:'对话已更新'}
          if (res.ok) return
          const reason = res.error || '启动失败'
          messages.set(task.id,reason)
          const live = await store.getTask(task.id)
          if (live?.status==='todo' && !live.activeRoundId)
            await store.updateTask(task.id,{status:'blocked',result:reason,expectedUpdatedAt:live.updatedAt})
              .catch(e=>log('dsh-bots: changed during plan dispatch',e))
        }))
      }
      const fresh = await Promise.all(tasks.map(t=>store.getTask(t.id)))
      return {taskIds:tasks.map(t=>t.id),output:fresh.map(t=>{
        const state = t.pendingDispatch?.queueId ? '已排队，等待执行名额' : t.afterTask ? '等待 '+t.afterTask.id+' 交回' :
          t.status==='blocked' ? '未启动，'+(messages.get(t.id) || t.result || '请查看任务详情') :
          t.status==='canceled' ? '已取消' : t.activeRoundId ? '已启动' : '已登记'
        return t.id+'「'+t.title+'」'+state
      }).join('  \n')}
    },

    async submitSlowTask({
      conversationId, batchId = null, goal = null, afterTask = null, current,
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
      if (!assigneeId) return { ok: false, error: '指定的 Bot 不存在或已停用' }
      if (afterTask && (await store.getBot(assigneeId))?.runtime?.kind==='acp')
        return {ok:false,error:'后续任务暂时需要 DSH 执行方。'}
      const normWs = await taskWorkspace(workspaceId,bot)
      const task = await store.createTask({
        title: String(title || '').trim() || '后台执行任务',
        brief: String(brief || '').trim(),
        assignee: { kind: 'bot', id: assigneeId },
        workspaceId: normWs,
        conversationId, batchId, goal, afterTask,
        sourceSessionId: roomId ? null : conversationId,
        sourceRoomId: roomId || null,
        createdBy: { kind: 'bot', id: bot.id, name: bot.name },
        humanReview: false,
        status: 'todo',
        priority,
        worktree: useWorktree ? { enabled: true } : null,
      },{current})
      if (!task) return {ok:false,error:'用户要求已变化，未创建任务。'}
      contextManager.trackConversationTask(conversationId, task.id)
      if (task.afterTask) return {ok:true,task,assigneeId}

      // Kick off dispatch asynchronously (dispatchTask returns as soon as the prompt is queued
      // into the Slow session; we still catch startup errors and emit task.failed if needed)
      const dispatchRes = await service.dispatchTask(task.id, { byBotId: bot.id })
        .catch(error => ({ ok: false, error: error.message }))
      if (!dispatchRes?.ok) {
        return { ok: false, error: dispatchRes?.error || '派发失败', task }
      }
      return {
        ok: true,
        task,
        assigneeId,
        cardPosted: dispatchRes.cardPosted,
        queued: dispatchRes.queued,
        roundId: dispatchRes.roundId || null,
        sessionId: dispatchRes.sessionId || null,
      }
    },

    async steerSlowTask({ conversationId, bot, taskId, note, expectedUpdatedAt }) {
      const task = await store.getTask(taskId)
      if (!task || (bot && (task.conversationId || task.sourceSessionId) !== conversationId)) return { ok: false, error: `任务 ${taskId} 不存在` }
      if (['done', 'canceled'].includes(task.status)) {
        return { ok: false, error: `任务 ${task.id} 已结束（${task.status}）` }
      }
      const added = await store.addTaskSupplement(task.id, {
        expectedUpdatedAt,
        text: note,
        actor: bot ? { kind: 'bot', id: bot.id, name: bot.name } : null,
      })
      const updatedTask = added?.task || task
      const res = await service.steerTask(updatedTask.id, note, { wasWaiting: added?.wasWaiting })
      if (!res.ok) return { ok:false, error:res.error || '已保存补充，但执行方未能恢复，请查看任务详情。' }
      recordAndEmitProgress({
        conversationId,
        botId: bot?.id || null,
        taskId: updatedTask.id,
        taskTitle: updatedTask.title,
        taskRevision: updatedTask.taskRevision || 1,
        executionId: res.roundId || updatedTask.activeRoundId || null,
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

    async reviseSlowTask({ conversationId, bot, taskId, title, brief, clearSupplements = false, expectedUpdatedAt }) {
      const existing = await store.getTask(taskId)
      if (!existing || (existing.conversationId || existing.sourceSessionId) !== conversationId) return { ok: false, error: `任务 ${taskId} 不存在` }
      if (existing.status === 'canceled') return { ok: false, error: `任务 ${existing.id} 已取消` }

      if (existing.afterTask) return {ok:false,error:'这项任务正在等待前一项交回，请补充要求或取消后重新安排。'}
      // 1. Bump taskRevision IMMEDIATELY (0ms logical fence against late events from old round!)
      const revised = await store.reviseTask(existing.id, {
        expectedUpdatedAt,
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
        queued: dispatched?.queued,
      }
    },

    async cancelSlowTask({ conversationId, bot, taskId, reason = '用户取消', expectedUpdatedAt }) {
      const existing = await store.getTask(taskId)
      if (!existing || (existing.conversationId || existing.sourceSessionId) !== conversationId) return { ok: false, error: `任务 ${taskId} 不存在` }

      // Layer 1: Logical cancel fence IMMEDIATELY
      await store.updateTask(existing.id, { status: 'canceled', waitingUser: null, expectedUpdatedAt })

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

  async function buildPeerContext(bot, botIds) {
    const [allBots, workspaces] = await Promise.all([
      store.listBots(),
      typeof service.listWorkspaces === 'function' ? service.listWorkspaces() : Promise.resolve([]),
    ])
    const others = botDirectory(allBots).filter(b => b.id !== bot.id && (!Array.isArray(botIds) || botIds.includes(b.id)))
    const peerBotsText = others.length
      ? JSON.stringify(others)
      : '（暂无其他协同 Bot）'
    const workspacesText = workspaces.length
      ? workspaces.map((w) => `- ${w.id} · ${w.title || w.path}${w.default ? ' [默认]' : ''}`).join('\n')
      : ''
    return { peerBotsText, workspacesText }
  }

  // ---------------------------------------------------------------- Native DSH Session Registration

  // DSH 0.2 uses an id-based SessionStore and a separate persistence handle.
  // Newer hosts own the header and event log through SessionData instead.
  async function acquireHostSession(sessionId, cwd, restore = false) {
    const sessions = ctx.get('sessions', false)
    const dataService = ctx.get('sessionData', false)
    const storage = dataService || ctx.get('sessionPersistence', false)
    if (!sessions?.prepare || !sessions.enter || !storage?.open || !storage.create) {
      throw new Error('realtime: host session store or persistence service unavailable')
    }
    const meta = cwd ? { cwd } : {}
    let session, data
    let detachSession = () => {}
    let entered = false
    try {
      if (restore) {
        try {
          data = await storage.open(sessionId, dataService ? { mode: 'write' } : 'write')
        } catch (error) {
          if (error?.name !== 'SessionPersistenceNotFoundError') throw error
          warn('realtime: recreating missing session log', sessionId)
        }
      }
      if (dataService) {
        const mode = data ? 'restore' : 'create'
        data ??= await storage.create(sessionId, meta)
        session = sessions.prepare(data, { mode })
      } else {
        const read = data ? await data.read(0) : null
        session = sessions.prepare(sessionId, read ? {
          seed: read.events, eventState: read.eventState, meta: structuredClone(data.header),
          inheritedEventCount: data.inheritedEventCount,
        } : { meta })
        data ??= await storage.create(session.header, { inheritedEventCount: session.inheritedEventCount })
        // After enter(), DSH routes session/event into the writer itself.
        const suffix = session.snapshotEvents(read?.events.length ?? 0)
        if (suffix.length) await data.append(suffix)
      }
      await data.flush?.()
      detachSession = sessions.enter(session) || (() => {})
      entered = true
      await sessions.announce?.(session)
      return { session, data, detachSession }
    } catch (err) {
      if (entered) {
        try { detachSession() } catch { /* ignore */ }
      }
      try { await data?.close?.() } catch { /* ignore */ }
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

    const adaptive = ['private','workspace'].includes(kind) ? sessionAdaptive(bot.runtime) : null
    const initialModel = adaptive
      ? (adaptive.provider && adaptive.model ? {provider:adaptive.provider,model:adaptive.model} : null)
      : (bot?.runtime?.kind === 'realtime' && bot.runtime.fastModel?.provider && bot.runtime.fastModel?.model)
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
        adaptive,
        eventBus,
        contextManager,
        policy,
        toolEnv: { store, service, memory, coordinator, userId, thinking, onWorkChange: (rows, activity) => emit('realtime.work', { sessionId, rows, activity }) },
        onProgressFrame: recordAndEmitProgress,
        getBot: () => store.getBot(bot.id),
        getPeerContext: buildPeerContext,
        log,
      })

      const hostTools = await mountHostTools(ctx, agent, service, warn)
      if (hostTools) agent.hostTools = hostTools
      if (initialModel) {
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

      if (hostTools) await service.attach?.(agent, true)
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
      if (restore) agent.backgroundTools?.restore()
      return entry
    } catch (err) {
      // Leave no half-registered session/agent behind when binding fails.
      if (agent) {
        try { await agent.dispose() } catch { /* ignore */ }
      }
      try { detachAgent() } catch { /* ignore */ }
      try { await data?.close?.() } catch { /* ignore */ }
      try { detachSession() } catch { /* ignore */ }
      throw err
    }
  }

  async function releaseSession(sessionId) {
    const entry = liveSessions.get(sessionId)
    if (!entry) return
    liveSessions.delete(sessionId)
    progressByConv.delete(sessionId)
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

    let continuation
    const inFlight = new Map()
    const runRoomFastTools = createFastScheduler({
      eventBus, policy, recentToolFacts,
      current: origin => origin === epoch && roomActors.has(convId),
      env: { conversationId: convId, roomId, workspaceId, userId, contextManager, store, service, memory, coordinator,
        trackRoomTool(call,origin,goal) {
          const active = [...inFlight.values()].find(t=>t.name===call.name && isDeepStrictEqual(t.args,call.args))
          if (active) return {duplicate:active.id}
          const id=call.id && !inFlight.has(call.id) ? call.id : randomUUID()
          inFlight.set(id,{id,name:call.name,args:call.args,origin,goal})
          return {settled:()=>inFlight.delete(id)}
        },
        onWorkChange: rows => emit('realtime.work', { sessionId:convId, roomId, botId, rows }) },
    })

    const unsubscribe = eventBus.subscribe(convId, async (envelope) => {
      // The actor's synchronous P0 inbox owns the input. Never treat user
      // envelopes as task notifications, even while an older event is draining.
      if (envelope.event_type===EVENT_TYPES.USER_MESSAGE) return
      const bot = await store.getBot(botId)
      const roomsSvc = service.rooms?.()
      if (!bot || bot.archived || !roomsSvc) return

      // 1. Background Fast Continuation Tick in Room -> speaks proactively if non-silent!
      if (envelope.event_type === EVENT_TYPES.FAST_CONTINUATION) {
        const { epoch: tickEpoch, startedAt, finalResult, hop = 1, triggerUserText = '', beat1Reply = '', stepRecords = [] } = envelope.payload || {}
        const ref = envelope.payload?.analysis
        const receipt = envelope.payload?.taskReceipt && finalResult && !finalResult.toolCalls?.length
        if (!ref && !receipt && typeof tickEpoch === 'number' && tickEpoch < epoch) return
        const peerCtx = finalResult ? null : await buildPeerContext(bot,envelope.payload.roomContext?.botIds)
        let res = finalResult
        if (!res) {
          if (tickEpoch!==epoch) return
          const step = continuation = roomInference()
          step.origin=envelope.payload.origin
          step.goal=triggerUserText
          step.records=stepRecords
          try {
            step.done=policy.runContinuationBeat({
              supervisor:runRoomFastTools.supervisor,startedAt, round:hop+1,
              checkpointAdvice:envelope.payload.checkpointAdvice,
              conversationId:convId,bot,workspaceId,...peerCtx,
              stepRecords,triggerUserText,beat1Reply,roomStep:step,signal:step.signal,
            })
            res=await step.done
          } catch (err) {
            if (step.signal.aborted) return
            throw err
          } finally {
            clearTimeout(step.timer)
            continuation=null
          }
          if (step.frozen) return
        }
        if (ref ? !runRoomFastTools.work.accept(ref, res) : !receipt && tickEpoch !== epoch) return
        if (res.shouldSpeak && res.reply) {
          contextManager.recordTurnMessage(convId, 'assistant', res.reply, res.routeInfo)
          await roomsSvc.postProactiveBotMessage(roomId, {
            bot,
            text: res.reply, replyTo: envelope.payload.origin?.messageId,
            analysisResult: ref && res.analysisComplete ? { id:ref.id, number:ref.number, revision:ref.revision } : undefined,
            hop: envelope.payload.origin?.hop || 1,
          })
        }
        if (res.toolCalls?.length && tickEpoch === epoch) {
          runRoomFastTools({
            bot,
            toolCalls: ref ? userCommands(res.toolCalls) : res.toolCalls,
            epoch: tickEpoch,
            hop: hop + 1, startedAt, origin: envelope.payload.origin, roomContext: envelope.payload.roomContext,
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

      runRoomFastTools.supervisor.task({bot,epoch,triggerUserText:''},envelope,task)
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
      const related = (envelope.event_type === EVENT_TYPES.TASK_INTERMEDIATE && bot.runtime?.feedbackPolicy === 'milestone') ||
        (envelope.event_type === EVENT_TYPES.TASK_COMPLETED && task?.priority === 'urgent')
        ? await contextManager.activeTasksForConversation(convId, { includeRecentDone:false }) : []
      const res = policy.taskNotice(bot, envelope, task, related)
      if (res) {
        contextManager.recordTurnMessage(convId, 'assistant', res.reply, res.routeInfo)
        await roomsSvc.postProactiveBotMessage(roomId, {
          bot,
          text: res.reply,
          backingSessionId: task?.sessionId || null,
          taskCard: task
            ? {
                taskId: task.id, revision: task.taskRevision || 1, round: task.activeRoundId,
                questionId: envelope.payload?.questionId,
                title: task.title,
                status: task.status,
                assignee: task.assignee,
                result: null,
              }
            : null,
        })
      }

    })

    const actor = {
      convId,
      takePending() {
        continuation?.freeze()
        const tools=[...inFlight.values()]
        const owner=continuation || tools[0]
        if (!owner) return null
        return {step:continuation,origin:owner.origin,goal:owner.goal,tools}
      },
      stop() {
        epoch++
        continuation?.ctrl.abort({kind:'user'})
        runRoomFastTools.interrupt()
      },
      unsubscribe() {
        continuation?.ctrl.abort({kind:'disposed'})
        epoch++
        runRoomFastTools.interrupt()
        unsubscribe()
      },
      publish(message) {
        eventBus.publish(createEventEnvelope({eventType:EVENT_TYPES.USER_MESSAGE, conversationId:convId,
          payload:{messageId:message.id, seq:message.seq, speaker:message.sender?.id, text:message.text}}))
      },
      nextEpoch(text) {
        runRoomFastTools.interrupt(text, ++epoch)
        return epoch
      },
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
  async function runRoomTurn({ room, bot, prompt, messages = [], trigger, quoted, hop, signal, onProgress, listen }) {
    const actor = ensureRoomActor(room.id, bot.id, room.workspaceId || bot.workspaceId)
    const startedAt = Date.now()
    const message = trigger || messages.at(-1)
    // Routing must use the actual request, not the last speaker in a relay,
    // an @ token, or an old instruction quoted by a group member.
    let userText = message?.text || prompt
    const names = [bot.id, bot.name].filter(Boolean).sort((a,b) => b.length - a.length)
    userText = userText.replace(/@\[[^\]\n]+\]\(dsh-bot:([^)\s|]+)(?:\|[^)\n]*)?\)/g,
      (raw, id) => id === bot.id ? '' : raw)
    for (const name of names) {
      const token = '@' + name
      if (userText.startsWith(token) && /^[\s,，。:：]|^$/.test(userText.slice(token.length))) userText = userText.slice(token.length)
    }
    userText = userText.replace(/^[\s,，:：]+/, '') || '你好'
    const pending=message?.sender?.kind==='bot' ? null : actor.takePending()
    const origin = pending?.origin || (message?.id ? { messageId:message.id,seq:message.seq,hop:hop || 1 } : undefined)
    const excerpt = m => ({ seq:m.seq, name:m.sender?.name, text:m.text })
    const roomContext = message ? {
      human: message.sender?.kind === 'human', botIds: room.botIds, room: room.title, summary: room.summary?.slice(0,800), sender: message.sender?.name,
      members:room.memberNames, taskId:room.taskId || undefined,
      quoted: quoted ? excerpt(quoted) : undefined,
      recent: messages.filter(m => m.id !== message.id && m.id !== quoted?.id).map(excerpt),
      ...(pending && {original:pending.goal, running:pending.tools.map(({id,name})=>({id,name}))}),
      ...(message.genui && {display:'可用 dsh-ui 组件，附上简短文字结论'}),
    } : undefined
    const curEpoch = actor.nextEpoch(pending ? '' : userText)
    if (message) actor.publish(message)
    contextManager.recordTurnMessage(actor.convId, 'user', userText)
    onProgress?.({ sessionId: actor.convId, stage: 'thinking', detail: '正在准备回复…' })

    // A member owns one live inbox. Feedback fences the current inference
    // immediately, while the original task, actor, epoch and receipts survive.
    const inbox = [], previous = [], facts = actor.takeToolFacts()
    let step, beatRes, latest, closed = false
    listen?.((input,quote) => {
      if (closed || signal?.aborted) return false
      inbox.push({input,quote})
      actor.publish(input)
      if (step && !step.frozen) {
        step.freeze()
        onProgress?.({stage:'thinking',detail:'已收到补充，正在更新回复…',preview:''})
      }
      return true
    })
    try {
      if (pending?.step) {
        const old=pending.step
        const cancel=()=>old.ctrl.abort({kind:'user'})
        signal?.addEventListener('abort',cancel,{once:true})
        try { await old.done } catch { /* cut at first deadline */ }
        finally { signal?.removeEventListener('abort',cancel) }
        previous.push({text:old.text,route:old.route,reasoning:old.reasoning})
      }
      const peerCtx = await buildPeerContext(bot,room.botIds)
      signal?.throwIfAborted()
      const supervisor = actor.runRoomFastTools.supervisor
      if (roomContext?.human !== false) supervisor.user({bot,epoch:curEpoch,triggerUserText:userText,roomContext,origin})
      const goal = userText
      const supplements = []
      while (true) {
        signal?.throwIfAborted()
        for (const {input,quote} of inbox.splice(0)) {
          latest = input
          supplements.push({...excerpt(input),quoted:quote ? excerpt(quote) : undefined})
          contextManager.recordTurnMessage(actor.convId,'user',input.text)
        }
        if (latest) {
          userText = goal + '\n群成员的后续补充（按时间顺序）\n' + JSON.stringify(supplements)
        }
        facts.push(...actor.takeToolFacts())
        const current = step = roomInference(signal)
        current.previous = previous
        current.feedback = !!(latest || pending || message?.action)
        const token = current.signal
        const request = policy.runUserBeat({
          supervisor, startedAt, conversationId:actor.convId, bot, userText,
          workspaceId:room.workspaceId || bot.workspaceId,
          peerBotsText:peerCtx.peerBotsText, workspacesText:peerCtx.workspacesText,
          recentToolFacts:facts, work:actor.runRoomFastTools.work,
          roomContext, speaker:(latest || message)?.sender?.id,
          replyTask:message?.sender?.kind==='human' && quoted?.sender?.kind==='bot' && quoted.sender.id===bot.id ? quoted.taskCard || quoted.taskRef : undefined,
          replyOrigin:quoted?.sender?.id===bot.id ? quoted.analysisOrigin : undefined,
          replyResult:message?.sender?.kind==='human' && quoted?.sender?.id===bot.id ? quoted.analysisResult : undefined,
          activity:actor.runRoomFastTools.activity(), interrupted:actor.runRoomFastTools.takeInterruption(curEpoch),
          signal:token, roomStep:current,
        })
        // runBudgetedBeat races the signal even for non-cooperative providers.
        try { beatRes = await request }
        catch (err) { if (!current.frozen) throw err }
        finally { clearTimeout(current.timer) }
        signal?.throwIfAborted()
        if (!current.frozen) break
        previous.push({text:current.text,reasoning:current.reasoning,route:current.route})
      }
    } finally {
      closed=true
      listen?.(null)
    }
    const replyText = (beatRes?.reply || '').trim() || '收到，我马上跟进。'
    contextManager.recordTurnMessage(actor.convId, 'assistant', replyText, beatRes.routeInfo)
    void memoryMaintenance.observeRound({ bot, conversationId: actor.convId, workspaceId: room.workspaceId || bot.workspaceId,
      userText, assistantText: replyText, room: true })

    // Schedule Fast Tools asynchronously AFTER returning the immediate Room reply!
    if (!signal?.aborted && beatRes?.toolCalls?.length) {
      actor.runRoomFastTools({
        bot, startedAt, epoch: curEpoch,
        toolCalls: beatRes.toolCalls,
        priorStepRecords:pending?.step?.records || (pending ? facts : []),
        triggerUserText: userText, origin, roomContext,
        beat1Reply: replyText,
      })
    }

    const analysisOrigin = beatRes.analysisOrigin || (beatRes.toolCalls?.some(tc => tc.name === 'fast_delegate') ? origin?.messageId : undefined)
    const linked = beatRes.taskIds?.length === 1 ? await store.getTask(beatRes.taskIds[0]) : null
    const taskRef = linked?.conversationId === actor.convId && linked.sourceRoomId === room.id
      ? { taskId:linked.id, revision:linked.taskRevision || 1, round:linked.activeRoundId } : undefined
    return { text: replyText, sessionId: actor.convId, analysisOrigin, taskRef, latest }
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
    memoryMaintenance.dispose()
  }

  return {
    eventBus,
    mountThinkingGuard: thinking.mount,
    contextManager,
    policy,
    memoryMaintenance,
    slowBridge,
    coordinator,
    openPrivate,
    createWorkspaceChat,
    restore,
    releaseSession,
    runRoomTurn,
    handlesRoomTask(task) {
      return roomActors.has(slowBridge.conversationIdOfTask(task))
    },
    stopRoomTurn(roomId,botId) {
      roomActors.get('room:'+roomId+':'+botId)?.stop()
    },
    resetRoomActor(roomId, botId) {
      const id = 'room:' + roomId + ':' + botId
      roomActors.get(id)?.unsubscribe()
      roomActors.delete(id)
      progressByConv.delete(id)
      contextManager.forgetConversation(id)
    },
    async focusWork(id, ref, speaker) {
      if (typeof id !== 'string') return false
      if (!id.startsWith('room:')) return getAgent(id)?.focusWork(ref) || false
      let actor = roomActors.get(id)
      // A restored room can show its saved task cards before the first @.
      // Recreate the mailbox only for a verified, still-present owner.
      if (!actor && ref.kind === 'task' && /^T-\d{4,}$/.test(ref.id)) {
        const task = await store.getTask(ref.id)
        const owner = task?.createdBy
        if (!task?.sourceRoomId || owner?.kind !== 'bot' || task.conversationId !== id ||
            id !== 'room:' + task.sourceRoomId + ':' + owner.id) return false
        const [room,bot] = await Promise.all([store.getRoom(task.sourceRoomId),store.getBot(owner.id)])
        if (!room || room.archived || !room.botIds.includes(owner.id) || bot?.runtime?.kind !== 'realtime' || bot.archived) return false
        actor = ensureRoomActor(room.id, bot.id, room.workspaceId || bot.workspaceId)
      }
      return actor?.runRoomFastTools.work.focusWork(ref, speaker) || false
    },
    stopAnalysis(id, workId, revision) {
      const actor = roomActors.get(id)
      if (actor) return actor.runRoomFastTools.work.stop(workId, revision)
      return getAgent(id)?.stopAnalysis(workId, revision)
    },
    getAgent,
    hasSession,
    listConversationProgress,
    allActiveProgress,
    activitySnapshots() {
      return Object.fromEntries([...liveSessions].map(([id,{agent}]) => [id,agent.activitySnapshot()]))
    },
    activeWork() {
      const all = [...liveSessions].map(([id, { agent }]) => [id, agent.workSnapshot()])
      for (const [id, actor] of roomActors) all.push([id, actor.runRoomFastTools.work.snapshot()])
      return Object.fromEntries(all.filter(([, rows]) => rows.length))
    },
    readArtifact: (taskId, artifactId) => contextManager.readArtifact(taskId, artifactId),
    flush,
    dispose,
  }
}
