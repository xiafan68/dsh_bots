import { CHANNELS, EVENT_TYPES, createEventEnvelope } from './envelope.mjs'

/**
 * Zero-invasive Slow -> Fast Event Bridge (Proposal §3.3 & §4.2):
 * - Observes DSH's native `session/event` bus for active Slow Task sessions without
 *   touching `@deepseek-ai/dsh-agent-loop`, translating tool/plan lifecycle into
 *   throttled, structured `task.progress` envelopes (never leaking raw CoT or big blobs).
 * - Bridges explicit `dsh-bots` task lifecycle transitions (`startRound`, `finishRound`,
 *   `task_comment`, `task_ask_user`) into `task.started`, `task.intermediate_result`,
 *   `task.waiting_user`, `task.completed`, and `task.failed` envelopes with externalized
 *   `ArtifactStore` references for oversized outputs.
 */
export function createSlowEventBridge({ ctx, store, eventBus, contextManager, log = () => {} }) {
  const execSeqCounters = new Map() // executionId -> monotonic int
  const toolThrottleAt = new Map()  // executionId -> { at, tool }
  let offSessionEvent = () => {}

  function nextSeq(executionId) {
    const key = String(executionId || 'default')
    const n = (execSeqCounters.get(key) || 0) + 1
    execSeqCounters.set(key, n)
    return n
  }

  function conversationIdOfTask(task) {
    if (!task) return null
    if (task.conversationId) return task.conversationId
    if (task.sourceRoomId && task.assignee?.kind === 'bot') {
      return `room:${task.sourceRoomId}:${task.assignee.id}`
    }
    return null
  }

  function extractActiveTodoStep(rawArgs) {
    try {
      const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
      const todos = Array.isArray(parsed?.todos) ? parsed.todos : Array.isArray(parsed?.steps) ? parsed.steps : null
      if (!todos) return null
      const active = todos.find((item) => item?.status === 'in_progress') || todos[0]
      return active?.content || active?.title || null
    } catch {
      return null
    }
  }

  async function findActiveRealtimeTaskBySession(sessionId) {
    if (!sessionId || !store) return null
    const tasks = store.peek((db) => db.tasks || [])
    const hit = tasks.find((t) => t.sessionId === sessionId && t.activeRoundId && conversationIdOfTask(t))
    return hit || null
  }

  function mountHostListeners() {
    if (!ctx || typeof ctx.on !== 'function') return
    offSessionEvent = ctx.on('session/event', (session, event) => {
      if (!session?.id || !event?.type) return
      void (async () => {
        const task = await findActiveRealtimeTaskBySession(String(session.id))
        if (!task) return
        const convId = conversationIdOfTask(task)
        if (!convId) return
        const execId = task.activeRoundId
        const rev = task.taskRevision || 1

        if (event.type === 'turn/start') {
          eventBus.publish(createEventEnvelope({
            eventType: EVENT_TYPES.TASK_PROGRESS,
            channel: CHANNELS.BACKGROUND,
            conversationId: convId,
            taskId: task.id,
            taskRevision: rev,
            executionId: execId,
            sequence: nextSeq(execId),
            payload: {
              title: task.title,
              stage: 'thinking',
              status: 'in_progress',
              message: '后台慢模型开始深度分析与规划…',
            },
          }))
          return
        }

        if (event.type === 'tool/call') {
          const toolName = String(event.data?.name || '').trim()
          if (toolName === 'todo') {
            const stepTitle = extractActiveTodoStep(event.data?.arguments)
            eventBus.publish(createEventEnvelope({
              eventType: EVENT_TYPES.TASK_PROGRESS,
              channel: CHANNELS.BACKGROUND,
              conversationId: convId,
              taskId: task.id,
              taskRevision: rev,
              executionId: execId,
              sequence: nextSeq(execId),
              payload: {
                title: task.title,
                stage: 'planning',
                status: 'in_progress',
                message: stepTitle ? `规划推进：${stepTitle}` : '已更新任务执行计划',
              },
            }))
            return
          }

          // Throttle repetitive tool/call bursts (e.g., 15 rapid file reads)
          const now = Date.now()
          const last = toolThrottleAt.get(execId)
          if (last && last.tool === toolName && now - last.at < 750) return
          toolThrottleAt.set(execId, { at: now, tool: toolName })

          eventBus.publish(createEventEnvelope({
            eventType: EVENT_TYPES.TASK_PROGRESS,
            channel: CHANNELS.BACKGROUND,
            conversationId: convId,
            taskId: task.id,
            taskRevision: rev,
            executionId: execId,
            sequence: nextSeq(execId),
            payload: {
              title: task.title,
              stage: 'tool',
              tool: toolName || null,
              status: 'in_progress',
              message: toolName ? `正在调用工具 ${toolName}…` : '正在执行工具调用…',
            },
          }))
        }
      })().catch((err) => log('realtime slow-bridge session/event error', err))
    }) || (() => {})
  }

  function notifyRoundStarted(task, round) {
    const convId = conversationIdOfTask(task)
    if (!convId || !round) return false
    eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.TASK_STARTED,
      channel: CHANNELS.BACKGROUND,
      conversationId: convId,
      taskId: task.id,
      taskRevision: round.taskRevision || task.taskRevision || 1,
      executionId: round.id,
      sequence: nextSeq(round.id),
      payload: {
        title: task.title,
        stage: 'started',
        status: 'in_progress',
        sessionId: round.sessionId || task.sessionId || null,
        message: `任务 ${task.id}「${task.title}」已在后台启动`,
      },
    }))
    return true
  }

  async function notifyTaskIntermediate(task, text, { roundId = null, stage = 'milestone' } = {}) {
    const convId = conversationIdOfTask(task)
    if (!convId) return false
    const execId = roundId || task.activeRoundId || null
    const rev = task.taskRevision || 1
    const { inlineText, artifactRef } = await contextManager.externalizeIfLarge({
      taskId: task.id,
      title: `${task.id} 阶段进展`,
      text,
      roundId: execId,
      taskRevision: rev,
    })
    eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.TASK_INTERMEDIATE,
      channel: CHANNELS.EXECUTION,
      conversationId: convId,
      taskId: task.id,
      taskRevision: rev,
      executionId: execId,
      sequence: nextSeq(execId),
      payload: {
        title: task.title,
        stage,
        status: task.status,
        message: inlineText,
        artifact_ref: artifactRef,
      },
    }))
    return true
  }

  async function notifyTaskWaitingUser(task, { question, options = [], roundId = null } = {}) {
    const convId = conversationIdOfTask(task)
    if (!convId) return false
    const execId = roundId || task.activeRoundId || null
    const rev = task.taskRevision || 1
    const cleanQ = String(question || '').trim()
    const cleanOpts = Array.isArray(options) ? options.map(String).map((s) => s.trim()).filter(Boolean) : []
    await store.updateTask(task.id, {
      waitingUser: {
        question: cleanQ,
        options: cleanOpts,
        roundId: execId,
        taskRevision: rev,
        at: Date.now(),
      },
    })
    eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.TASK_WAITING_USER,
      channel: CHANNELS.EXECUTION,
      conversationId: convId,
      taskId: task.id,
      taskRevision: rev,
      executionId: execId,
      sequence: nextSeq(execId),
      payload: {
        title: task.title,
        status: 'waiting_user',
        question: cleanQ,
        options: cleanOpts,
      },
    }))
    return true
  }

  async function notifyRoundFinished(task, round, { status, note = '', result = null } = {}) {
    const convId = conversationIdOfTask(task)
    if (!convId) return false
    const execId = round?.id || null
    const rev = round?.taskRevision || task.taskRevision || 1
    const rawBody = String(result || note || task.result || '').trim()

    if (status === 'completed') {
      const { inlineText, artifactRef } = await contextManager.externalizeIfLarge({
        taskId: task.id,
        title: `${task.id} 交付结果`,
        text: rawBody || '后台任务已完成本轮执行',
        roundId: execId,
        taskRevision: rev,
      })
      eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.TASK_COMPLETED,
        channel: CHANNELS.EXECUTION,
        conversationId: convId,
        taskId: task.id,
        taskRevision: rev,
        executionId: execId,
        sequence: nextSeq(execId),
        payload: {
          title: task.title,
          status: task.status,
          summary: inlineText,
          artifact_ref: artifactRef,
        },
      }))
      return true
    }

    // If the task was blocked specifically because it asked the user a question via
    // `task_block`, and `waitingUser` is not already emitted, emit `task.failed` / `waiting_user`
    eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.TASK_FAILED,
      channel: CHANNELS.EXECUTION,
      conversationId: convId,
      taskId: task.id,
      taskRevision: rev,
      executionId: execId,
      sequence: nextSeq(execId),
      payload: {
        title: task.title,
        status: task.status,
        error: rawBody || '后台轮次中断或受阻',
      },
    }))
    return true
  }

  function dispose() {
    try { offSessionEvent() } catch { /* ignore */ }
    execSeqCounters.clear()
    toolThrottleAt.clear()
  }

  mountHostListeners()

  return {
    conversationIdOfTask,
    notifyRoundStarted,
    notifyTaskIntermediate,
    notifyTaskWaitingUser,
    notifyRoundFinished,
    dispose,
  }
}
