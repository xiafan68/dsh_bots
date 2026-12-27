import { readSteps, planSummary } from './task-plan.mjs'
import { CHANNELS, EVENT_TYPES, createEventEnvelope } from './envelope.mjs'
import { toolContent } from './tool-trace.mjs'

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
export function createSlowEventBridge({ ctx, store, eventBus, contextManager, traceFor, log = () => {} }) {
  const execSeqCounters = new Map() // executionId -> monotonic int
  const toolThrottleAt = new Map()  // executionId -> { at, tool }
  // Only hold a reference to an outstanding, round-bound request. Never
  // broadcast raw command arguments over the shared progress stream.
  const approvals = new Map()
  // Correlate by session and callId before progress throttling. task_complete
  // can close the round before the host appends the actual tool/result.
  const pendingCalls = new WeakMap()
  function observeTool(session, event, task) {
    if (!traceFor) return
    const {type, data = {}} = event
    const pending = pendingCalls.get(session)
    if (type === 'turn/end' || type === 'turn/start') {
      if (pending) for (const finish of pending.values()) finish('本轮结束，未收到工具结果。','stopped')
      pendingCalls.delete(session)
    } else if (type === 'tool/call' && task?.conversationId && !task.sourceRoomId) {
      const trace = traceFor(task.conversationId)
      if (!trace) return
      const calls = pending || new Map()
      const id = data.callId || event.seq
      if (calls.has(id)) return
      if (calls.size >= 40) calls.delete(calls.keys().next().value)
      calls.set(id, trace.start('Slow', {name:data.name,args:data.arguments}, task.id))
      pendingCalls.set(session,calls)
    } else if (type === 'tool/result') {
      const id = data.message?.source?.callId || data.callId
      const finish = pending?.get(id)
      if (!finish) return
      pending.delete(id)
      finish(toolContent(data.message), data.message?.isError ? 'error' : 'success')
    }
  }
  function approvalDetail({ conversationId, taskId, roundId, sessionId, callId }) {
    if (!callId || !sessionId || !roundId || !conversationId) return null
    const task = store.peek(db => db.tasks.find(t => t.id === taskId))
    if (!task || task.sourceRoomId || task.conversationId !== conversationId ||
        task.activeRoundId !== roundId || task.sessionId !== sessionId || task.status !== 'in_progress') return null
    const entry = approvals.get(sessionId)?.get(callId)
    if (!entry || entry.roundId !== roundId || entry.revision !== (task.taskRevision || 1)) return null
    const { session, request, seq } = entry
    const events = session.snapshotEvents?.() || []
    for (let i = Math.min(seq, events.length) - 1; i >= 0; i--) {
      const { type, data } = events[i]
      if (type === 'turn/start') break
      if (type !== 'tool/call' || data.callId !== callId || data.name !== request.toolName) continue
      if (typeof data.arguments !== 'string' || data.arguments.length > 16384) return null
      return { requestId: request.id, tool: request.toolName, args: data.arguments }
    }
    return null
  }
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

  function findActiveRealtimeTaskBySession(sessionId) {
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
        const requests = approvals.get(session.id)
        if (event.type === 'turn/end') approvals.delete(session.id)
        if (event.type === 'approval/decided' && requests) {
          for (const [key, entry] of requests) if (entry.request.id === event.data?.id) requests.delete(key)
          if (!requests.size) approvals.delete(session.id)
        }
        const task = findActiveRealtimeTaskBySession(String(session.id))
        observeTool(session,event,task)
        if (!task) return
        const convId = conversationIdOfTask(task)
        if (!convId) return
        const execId = task.activeRoundId
        const rev = task.taskRevision || 1

        if (event.type === 'approval/asked' || event.type === 'approval/decided') {
          const pending = event.type === 'approval/asked'
          if (pending && !task.sourceRoomId && event.data?.callId && event.data.id) {
            const entries = requests || new Map()
            entries.set(event.data.callId, { session, request: event.data, seq: event.seq, roundId: execId, revision: rev })
            approvals.set(session.id, entries)
          }
          const allowed = event.data?.outcome === 'allowed-once'
          const message = pending
            ? '任务 ' + task.id + ' 正在申请使用 ' + (event.data?.toolName || '工具') + (task.sourceRoomId ? '，请在任务会话中批准或拒绝。' : '，请在输入框上方或任务会话中审批。')
            : '任务 ' + task.id + (allowed ? ' 已获得本次操作授权。' : ' 未获本次操作授权。')
          eventBus.publish(createEventEnvelope({
            eventType: EVENT_TYPES.TASK_APPROVAL, channel: CHANNELS.EXECUTION,
            conversationId: convId, taskId: task.id, taskRevision: rev, executionId: execId,
            sequence: nextSeq(execId),
            payload: { title: task.title, stage: pending ? 'approval_pending' : 'approval_decided',
              requestId: event.data?.id, sessionId: session.id, message },
          }))
          return
        }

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

        if (event.type === 'todo/write') {
          const steps = readSteps(event.data?.todos)
          if (!steps || !Number.isSafeInteger(event.seq)) return
          const updated = await store.recordTaskPlan(task.id, {
            sessionId:session.id, roundId:execId, revision:rev, contextVersion:task.contextVersion, seq:event.seq, steps,
          })
          if (!updated) return
          eventBus.publish(createEventEnvelope({
            eventType:EVENT_TYPES.TASK_PROGRESS, channel:CHANNELS.BACKGROUND,
            conversationId:convId, taskId:task.id, taskRevision:rev, executionId:execId,
            sequence:nextSeq(execId),
            payload:{title:task.title, stage:'planning', status:'in_progress',
              message:planSummary(updated) || '已清空执行计划'},
          }))
          return
        }

        if (event.type === 'tool/call') {
          const toolName = String(event.data?.name || '').trim()
          if (toolName === 'todo_write') return // wait for the committed event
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

  async function notifyTaskWaitingUser(task, { question, options = [], roundId = null, author } = {}) {
    const convId = conversationIdOfTask(task)
    if (!convId) return false
    const execId = roundId || task.activeRoundId || null
    const rev = task.taskRevision || 1
    const cleanQ = String(question || '').trim()
    const cleanOpts = Array.isArray(options) ? options.map(String).map((s) => s.trim()).filter(Boolean) : []
    if (!cleanQ) throw new Error('需要提供一个具体问题。')
    const waiting = await store.askTaskQuestion(task.id, {
      question:cleanQ, options:cleanOpts, roundId:execId, revision:rev, author,
    })
    if (!waiting) throw new Error('任务已结束或轮次变更，没有发送问题。')
    if (waiting.duplicate) return true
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
        status: 'waiting_user', questionId:waiting.id,
        question: cleanQ,
        options: cleanOpts,
      },
    }))
    return true
  }

  async function notifyRoundFinished(task, round, { status, note = '', result = null, following } = {}) {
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
          deliverables: round?.deliverables || [],
          summary: inlineText, following,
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
        error: rawBody || '后台轮次中断或受阻', following,
      },
    }))
    return true
  }

  function dispose() {
    try { offSessionEvent() } catch { /* ignore */ }
    execSeqCounters.clear()
    toolThrottleAt.clear()
    approvals.clear()
  }

  mountHostListeners()

  return {
    conversationIdOfTask,
    approvalDetail,
    notifyRoundStarted,
    notifyTaskIntermediate,
    notifyTaskWaitingUser,
    notifyRoundFinished,
    dispose,
  }
}
