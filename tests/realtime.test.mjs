import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import vm from 'node:vm'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { BotsStore } from '../src/store.mjs'
import { createMemoryStore } from '../src/memory.mjs'
import { createService } from '../src/service.mjs'
import { createRoomService } from '../src/rooms.mjs'
import { createRealtimeRuntime } from '../src/realtime/runtime.mjs'
import {
  DEFAULT_FAST_PROMPT,
  DEFAULT_SLOW_PROMPT,
  composeFastSystemPrompt,
  composeSlowSystemPrompt,
} from '../src/realtime/prompts.mjs'
import { CHANNELS, EVENT_TYPES, createEventEnvelope } from '../src/realtime/envelope.mjs'
import { createApi, ROUTE_PREFIX } from '../src/bff.mjs'
import { registerTools } from '../src/tools.mjs'

async function makeTempDir(prefix = 'dsh-bots-rt-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function waitFor(predicate, { timeout = 4000, step = 15 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, step))
  }
  throw new Error('waitFor timed out')
}

/**
 * Minimal mock DSH Host `ctx` supporting:
 * - `sessions` (`prepare`, `enter`, `announce`, `get`)
 * - `agents` (`create`, `enter`, `announce`, `get`, `list`)
 * - `sessionController` (`prompt` with `mode: 'queue' | 'steer'`, `cancel`, `selectModel`, `modelCatalog`, `state`)
 * - `jobs` (`list`, `kill`)
 * - `llm` / `tools` registration
 */
function createMockDshHost({ workspaceDir }) {
  const listeners = new Map()
  const liveSessions = new Map()
  const liveAgents = new Map()
  const storedSessions = new Map()
  const registeredTools = new Map()
  const slowPrompts = [] // { sessionId, text, mode }
  const modelSelections = [] // { sessionId, provider, model, reasoningEffort }
  const canceledSessions = []
  const killedJobs = []
  const workspaceMembers = new Set()
  let slowSeq = 0

  function emit(eventName, ...args) {
    for (const fn of listeners.get(eventName) || []) {
      fn(...args)
    }
  }

  function createNativeSlowAgent(explicitId, cwd) {
    const id = explicitId || `slow-sess-${++slowSeq}`
    const events = []
    let systemPrompt = ''
    let selectedModel = null
    const session = {
      id,
      header: { version: 4, id, cwd, createdAt: Date.now() },
      append(type, data) {
        const ev = { seq: events.length, time: Date.now(), type, data }
        events.push(ev)
        emit('session/event', session, ev)
        return ev
      },
      snapshotEvents: () => [...events],
    }
    const agent = {
      id,
      session,
      status: 'idle',
      options: { cwd },
      get systemPrompt() { return systemPrompt },
      get selectedModel() { return selectedModel },
      model: {
        current: () => selectedModel,
        select(sel) { selectedModel = { ...sel } },
      },
      ctx: {
        get(svc) {
          if (svc === 'systemPrompt') {
            return {
              getSectionOrder: () => 0,
              section(spec) {
                systemPrompt = typeof spec?.text === 'function' ? spec.text() : String(spec?.text || '')
                return () => {}
              },
              variable: () => () => {},
              context: () => () => {},
            }
          }
          if (svc === 'toolGuard') {
            return { register: () => () => {} }
          }
          return null
        },
      },
      followup(msg) {
        const text = Array.isArray(msg?.content) ? msg.content.map((c) => c.text || '').join('\n') : String(msg || '')
        slowPrompts.push({ sessionId: id, text, mode: 'queue' })
      },
      steer(msg) {
        const text = Array.isArray(msg?.content) ? msg.content.map((c) => c.text || '').join('\n') : String(msg || '')
        slowPrompts.push({ sessionId: id, text, mode: 'steer' })
      },
      cancel() {
        canceledSessions.push(id)
        agent.status = 'idle'
      },
    }
    liveSessions.set(id, session)
    liveAgents.set(id, agent)
    return agent
  }

  function writableSessionData(id, header, events) {
    let closed = false
    const persist = () => storedSessions.set(id, { header, events })
    const data = {
      header,
      inheritedEventCount: 0,
      get seq() { return events.length },
      get isEmpty() { return events.length === 0 },
      append(next) {
        if (closed) throw new Error(`session "${id}" data is closed`)
        events.push(...next)
        persist()
      },
      async flush() {
        if (closed) throw new Error(`session "${id}" data is closed`)
        persist()
      },
      async close() {
        if (closed) return
        persist()
        closed = true
      },
      snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
      readonlyView() { return data },
    }
    return data
  }

  const fakeJobs = [
    { id: 'job-1', sessionId: 'slow-sess-1', status: 'running' },
  ]

  const workspaceEntity = {
    workspaceId: 'ws-main',
    title: '主工程',
    path: workspaceDir,
    get sessionIds() { return [...workspaceMembers] },
    async attachSession(sessionId) {
      const record = storedSessions.get(sessionId)
      if (!record) throw new Error(`cannot attach session '${sessionId}': its stored header is unavailable`)
      if (record.header?.cwd !== workspaceDir) {
        throw new Error(`cannot attach session '${sessionId}' to workspace '${workspaceDir}': its cwd does not match`)
      }
      workspaceMembers.add(sessionId)
    },
  }

  const services = {
    workspaceRegistry: {
      state: { defaultWorkspaceId: 'ws-main' },
      list: async () => [workspaceEntity],
      get: (id) => id === 'ws-main' ? workspaceEntity : undefined,
    },
    sessionData: {
      async create(id, meta = {}) {
        if (storedSessions.has(id)) throw new Error(`session "${id}" already exists`)
        const header = { version: 4, id, isSeeded: false, createdAt: Date.now(), ...meta }
        const events = []
        const data = writableSessionData(id, header, events)
        storedSessions.set(id, { header, events })
        return data
      },
      async open(id, options = {}) {
        const record = storedSessions.get(id)
        if (!record) {
          const err = new Error(`session "${id}" not found`)
          err.name = 'SessionPersistenceNotFoundError'
          throw err
        }
        if (options.mode !== 'write') throw new Error('mock only opens sessions for writing')
        return writableSessionData(id, record.header, [...record.events])
      },
    },
    sessions: {
      // Mirrors DSH's current contract: prepare(data, { mode }), not prepare(id, opts).
      // Passing the old (id, opts) form must fail here like it did in the real host.
      prepare(data, options = {}) {
        if (!data || typeof data !== 'object' || !data.header) {
          throw new TypeError("Cannot read properties of undefined (reading 'id')")
        }
        const id = data.header.id
        const session = {
          id,
          header: data.header,
          inheritedEventCount: data.inheritedEventCount || 0,
          get seq() { return data.seq },
          append(type, eventData, appendOpts = {}) {
            const ev = Object.freeze({
              seq: session.seq,
              time: Date.now(),
              type,
              data: structuredClone(eventData),
              ...(appendOpts?.surfaceOp ? { surfaceOp: appendOpts.surfaceOp } : {}),
            })
            data.append([ev])
            emit('session/event', session, ev)
            return ev
          },
          snapshotEvents: data.snapshotEvents,
          ownEvents: () => data.snapshotEvents(0),
        }
        return session
      },
      enter(session) {
        liveSessions.set(session.id, session)
        return () => liveSessions.delete(session.id)
      },
      announce() {},
      get: (id) => liveSessions.get(id) || null,
    },
    agents: {
      async create(opts = {}) {
        return createNativeSlowAgent(opts.sessionId, opts.meta?.cwd || opts.cwd || workspaceDir)
      },
      enter(agent) {
        liveAgents.set(agent.id, agent)
        return () => liveAgents.delete(agent.id)
      },
      async announce(agent) {
        emit('agent/ready', agent)
      },
      get: (id) => liveAgents.get(id) || null,
      list: () => [...liveAgents.values()],
    },
    sessionController: {
      async state({ sessionId }) {
        const a = liveAgents.get(sessionId)
        return { running: a?.status === 'running' }
      },
      async selectModel({ sessionId, provider, model, reasoningEffort }) {
        modelSelections.push({ sessionId, provider, model, reasoningEffort })
        const a = liveAgents.get(sessionId)
        a?.model?.select?.({ provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) })
      },
      async modelCatalog() {
        return {
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          groups: [
            {
              id: 'deepseek',
              name: 'DeepSeek',
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek V3 (Fast)', efforts: [] },
                { id: 'deepseek-reasoner', name: 'DeepSeek R1 (Slow)', efforts: [{ id: 'high', label: '高' }] },
              ],
            },
          ],
        }
      },
      async prompt({ sessionId, content, mode = 'queue' }) {
        const a = liveAgents.get(sessionId)
        if (!a) throw new Error(`Agent not found: ${sessionId}`)
        const msg = {
          id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'user',
          content,
          source: { kind: 'user' },
        }
        if (mode === 'steer' && typeof a.steer === 'function') {
          a.steer(msg)
        } else if (typeof a.followup === 'function') {
          a.followup(msg)
        }
      },
      async cancel({ sessionId }) {
        canceledSessions.push(sessionId)
        const a = liveAgents.get(sessionId)
        a?.cancel?.({ kind: 'user' })
      },
    },
    jobs: {
      list: () => fakeJobs,
      async kill(jobId) {
        killedJobs.push(jobId)
      },
    },
    tools: {
      register(spec) {
        registeredTools.set(spec.name, spec)
        return () => registeredTools.delete(spec.name)
      },
    },
  }

  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name)?.delete(fn)
    },
    emit,
    get(name) {
      return services[name] || null
    },
  }

  return {
    ctx,
    liveSessions,
    liveAgents,
    storedSessions,
    workspaceMembers,
    registeredTools,
    slowPrompts,
    modelSelections,
    canceledSessions,
    killedJobs,
    fakeJobs,
  }
}

// ---------------------------------------------------------------------------
// Test 1: Realtime Bot Schema, Dual Models, Shared Soul & Tiered Prompts
// ---------------------------------------------------------------------------
test('Realtime Bot: 双模型配置、共享基础 Soul、快慢默认/高级定制 Prompt 与快慢会话分流', async () => {
  const dir = await makeTempDir('dsh-rt-schema-')
  let realtime
  let api
  let server
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    const rooms = createRoomService({ store, service, memory, storageDir: dir, emit: () => {}, log: () => {} })
    service.setRoomService(rooms)
    realtime = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime)

    api = createApi({ ctx: host.ctx, store, service, memory, rooms, realtime, log: () => {} })
    server = http.createServer((req, res) => api.handler(req, res))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}${ROUTE_PREFIX}`

    // 1. GET /models exposes host model catalog + built-in default Fast/Slow prompts
    const modelsRes = await fetch(`${base}/models`)
    assert.equal(modelsRes.status, 200)
    const modelsJson = await modelsRes.json()
    assert.equal(modelsJson.groups[0].id, 'deepseek')
    assert.equal(modelsJson.defaultPrompts.fastPrompt, DEFAULT_FAST_PROMPT)
    assert.equal(modelsJson.defaultPrompts.slowPrompt, DEFAULT_SLOW_PROMPT)

    // 2. Create a Realtime Bot via BFF with shared Soul, fastModel, slowModel & append custom prompts
    const createBotRes = await fetch(`${base}/bots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '首席实时搭档',
        systemPrompt: '你是团队的首席架构搭档，说话干练、重证据。',
        workspaceId: 'ws-main',
        runtime: {
          kind: 'realtime',
          fastModel: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 512 },
          slowModel: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
          fastPrompt: '回复开头不要使用客套寒暄。',
          fastPromptMode: 'append',
          slowPrompt: '每次修改后必须运行单元测试。',
          slowPromptMode: 'append',
          slowTarget: 'self',
          feedbackPolicy: 'milestone',
        },
      }),
    })
    assert.equal(createBotRes.status, 200)
    const { bot } = await createBotRes.json()
    assert.equal(bot.runtime.kind, 'realtime')
    assert.equal(bot.runtime.fastModel.model, 'deepseek-chat')
    assert.equal(bot.runtime.slowModel.model, 'deepseek-reasoner')
    assert.equal(bot.runtime.slowModel.reasoningEffort, 'high')
    assert.equal(bot.runtime.feedbackPolicy, 'milestone')

    // 3. Verify Fast & Slow Prompt composition share Soul + apply default/append/override accurately
    const fastComposed = composeFastSystemPrompt({ bot })
    assert.ok(fastComposed.includes('你是团队的首席架构搭档'))
    assert.ok(fastComposed.includes(DEFAULT_FAST_PROMPT))
    assert.ok(fastComposed.includes('回复开头不要使用客套寒暄。'))

    const slowComposed = composeSlowSystemPrompt({ bot })
    assert.ok(slowComposed.includes('你是团队的首席架构搭档'))
    assert.ok(slowComposed.includes(DEFAULT_SLOW_PROMPT))
    assert.ok(slowComposed.includes('每次修改后必须运行单元测试。'))

    // Override mode replaces built-in tier prompt while preserving shared Soul
    const fastOverridden = composeFastSystemPrompt({
      bot: {
        ...bot,
        runtime: { ...bot.runtime, fastPrompt: '只用一句话极简回复。', fastPromptMode: 'override' },
      },
    })
    assert.ok(fastOverridden.includes('你是团队的首席架构搭档'))
    assert.ok(fastOverridden.includes('只用一句话极简回复。'))
    assert.ok(!fastOverridden.includes('实时交互快模型（默认职责与响应准则）'))

    // 4. Opening private chat mounts a `RealtimeFastAgent` (`rt-*`) with `fastModel` selected
    const priv = await service.openBotChat(bot.id)
    assert.ok(priv.sessionId.startsWith('rt-'))
    assert.equal(priv.realtime, true)
    const fastAgent = host.liveAgents.get(priv.sessionId)
    assert.ok(fastAgent)
    // Regression: the rt-* id must be a real, catalog-visible host session backed
    // by the host's persisted SessionData, not a private local event object.
    const hostSession = host.liveSessions.get(priv.sessionId)
    assert.ok(hostSession, 'openBotChat must register the rt-* session in the host SessionStore')
    assert.equal(fastAgent.session, hostSession, 'fast agent must write into the real host session')
    assert.ok(host.storedSessions.has(priv.sessionId), 'rt-* session must have a durable host header/log')
    assert.ok(
      host.workspaceMembers.has(priv.sessionId),
      '私聊必须挂进真实工作区，否则原生界面只会停在选择工作区/新建会话',
    )
    assert.deepEqual(
      host.ctx.get('workspaceRegistry').get('ws-main').sessionIds,
      [priv.sessionId],
      'rt-* session must appear in exactly one workspace membership',
    )
    assert.deepEqual(fastAgent.model.current(), { provider: 'deepseek', model: 'deepseek-chat' })

    // Workspace-initiated realtime chats use the same mount path and must also
    // be accounted for by their workspace.
    const workspaceChat = await service.createWorkspaceChat(bot.id, 'ws-main')
    assert.ok(host.workspaceMembers.has(workspaceChat.sessionId))
    assert.ok(host.ctx.get('workspaceRegistry').get('ws-main').sessionIds.includes(workspaceChat.sessionId))

    // 5. Dispatching a Slow Task to the SAME Realtime Bot runs on a separate native Slow DSH session
    //    with `slowModel` (`deepseek-reasoner` + `high`) and `composeSlowSystemPrompt`!
    const sub = await realtime.coordinator.submitSlowTask({
      conversationId: priv.sessionId,
      bot,
      workspaceId: 'ws-main',
      title: '重构鉴权中间件',
      brief: '检查 JWT 过期校验逻辑并补齐单测',
    })
    assert.equal(sub.ok, true)
    assert.notEqual(sub.sessionId, priv.sessionId)
    const slowAgent = host.liveAgents.get(sub.sessionId)
    assert.ok(slowAgent)
    assert.deepEqual(slowAgent.selectedModel, {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })
    assert.ok(slowAgent.systemPrompt.includes('你是团队的首席架构搭档'))
    assert.ok(slowAgent.systemPrompt.includes(DEFAULT_SLOW_PROMPT))
    assert.ok(slowAgent.systemPrompt.includes('每次修改后必须运行单元测试。'))
  } finally {
    await realtime?.dispose()
    api?.dispose()
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// Test 2: V3 Fast Runtime — Beat-1 Immediate Reply + Multi-Hop FAST_TOOLS Event Loop + Auto-Ack
// ---------------------------------------------------------------------------
test('V3 Fast Runtime: 首拍立即回复释放前台 Turn + 后台多步 FAST_TOOLS Event Loop 自主推进与主动补报', async () => {
  const dir = await makeTempDir('dsh-rt-loop-')
  let realtime
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })

    // Scripted Fast LLM responses across Beat 1 -> Hop 1 (silent tool chain) -> Hop 2 (proactive follow-up) -> Beat 2 (auto-ack test)
    const llmCalls = []
    const scriptedResponses = [
      // Call #1 (Beat 1 — P0 User Message): Immediately replies to user AND calls 2 fast tools
      async function* (req) {
        llmCalls.push(req)
        yield { type: 'text-delta', text: '稍等，我先查一下当前看板并记下这条规范，' }
        yield { type: 'text-delta', text: '马上为你安排支付超时排查。' }
        yield { type: 'tool-call', id: 'tc-list', name: 'fast_task_list', args: { only_current_conversation: false } }
        yield {
          type: 'tool-call',
          id: 'tc-mem',
          name: 'fast_memory_write',
          args: { scope: 'workspace', title: '超时规范', content: '所有外部 RPC 必须显式设置 3s timeout' },
        }
      },
      // Call #2 (Hop 1 — P1 fast.continuation): Sees list & memory results, submits Slow task, stays `<silent/>`!
      async function* (req) {
        llmCalls.push(req)
        yield { type: 'text-delta', text: '<silent/>' }
        yield {
          type: 'tool-call',
          id: 'tc-sub',
          name: 'fast_task_submit',
          args: {
            title: '排查支付网关 RPC 超时',
            brief: '按 3s timeout 规范全面排查支付网关调用链路',
          },
        }
      },
      // Call #3 (Hop 2 — P1 fast.continuation): Sees T-0001 created & dispatched, proactively informs user!
      async function* (req) {
        llmCalls.push(req)
        yield {
          type: 'text-delta',
          text: '已经核对过当前看板无冲突，3s 超时规范已写入工作区记忆，并在后台启动了任务 T-0001「排查支付网关 RPC 超时」。',
        }
      },
      // Call #4 (Auto-ack safety net test): Model emits ONLY a tool call without any text on Beat 1!
      async function* (req) {
        llmCalls.push(req)
        yield {
          type: 'tool-call',
          id: 'tc-only',
          name: 'fast_memory_write',
          args: { scope: 'bot', title: '用户偏好', content: '汇报先给结论' },
        }
      },
      // Call #5 (Continuation after Call #4): settles silently
      async function* (req) {
        llmCalls.push(req)
        yield { type: 'text-delta', text: '<silent/>' }
      },
    ]

    let callIdx = 0
    const llmStream = (req) => {
      const handler = scriptedResponses[callIdx++]
      if (!handler) {
        return (async function* () { yield { type: 'text-delta', text: '<silent/>' } })()
      }
      return handler(req)
    }

    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    realtime = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      llmStream,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime)

    const bot = await store.createBot({
      name: '极速协调员',
      systemPrompt: '你是极速响应协调员。',
      workspaceId: 'ws-main',
      runtime: {
        kind: 'realtime',
        fastModel: { provider: 'deepseek', model: 'deepseek-chat' },
        slowModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
      },
    })

    const { sessionId } = await service.openBotChat(bot.id)
    const fastAgent = realtime.getAgent(sessionId)
    assert.ok(fastAgent)

    // Capture exact state at the moment Beat-1's foreground UI turn ends (`turn/end` for turn 1)
    let turn1EndSnapshot = null
    host.ctx.on('session/event', (sess, ev) => {
      if (sess.id === sessionId && ev.type === 'turn/end' && ev.data?.turn === 1) {
        turn1EndSnapshot = {
          tasksCountAtTurn1End: host.slowPrompts.length,
          eventsSoFar: sess.snapshotEvents().map((e) => e.type),
        }
      }
    })

    // User sends message via DSH sessionController.prompt -> fastAgent.followup
    await host.ctx.get('sessionController').prompt({
      sessionId,
      content: [{ type: 'text', text: '帮我查一下当前有什么任务，把 3s 超时规范记到工作区记忆，然后启动支付超时排查' }],
    })

    // Wait for full 3-beat Event Loop (Beat 1 + Hop 1 silent + Hop 2 proactive follow-up) to drain
    await realtime.flush(sessionId)
    await waitFor(() => llmCalls.length >= 3)
    await realtime.flush(sessionId)

    // Verify Beat 1 closed BEFORE background tools dispatched the Slow task!
    assert.ok(turn1EndSnapshot, 'Turn 1 must have completed immediately')
    assert.equal(turn1EndSnapshot.tasksCountAtTurn1End, 0, 'Beat 1 UI turn closed BEFORE background fast_task_submit ran')
    assert.equal(fastAgent.status, 'idle')

    // Verify FAST_TOOL_SCHEMAS were passed to the Fast Model
    assert.ok(Array.isArray(llmCalls[0].tools) && llmCalls[0].tools.some((t) => t.name === 'fast_task_submit'))

    // Verify Workspace Memory AND Slow Task T-0001 were both executed by the background Event Loop!
    const wsMemories = await memory.listWorkspace('ws-main')
    assert.equal(wsMemories.length, 1)
    assert.equal(wsMemories[0].title, '超时规范')

    const tasks = await store.listTasks()
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].title, '排查支付网关 RPC 超时')
    assert.equal(tasks[0].status, 'in_progress')
    assert.equal(host.slowPrompts.length, 1)

    // Verify UI Session events:
    // - Turn 1: user's real message + Beat-1 immediate reply
    // - Hop 1 (`<silent/>`): produced ZERO UI turns!
    // - Turn 2 (Hop 2 proactive speech): opened lazily with `form: 'notice'` + proactive assistant reply!
    const sessionEvents = fastAgent.session.snapshotEvents()
    const turnStarts = sessionEvents.filter((e) => e.type === 'turn/start')
    assert.equal(turnStarts.length, 2, 'Silent Hop 1 must NOT open an empty UI turn; only Beat 1 and Hop 2 open turns')

    const assistantMsgs = sessionEvents.filter((e) => e.type === 'assistant/message')
    assert.equal(assistantMsgs.length, 2)
    assert.match(assistantMsgs[0].data.message.content[0].text, /稍等，我先查一下当前看板/)
    assert.match(assistantMsgs[1].data.message.content[0].text, /T-0001「排查支付网关 RPC 超时」/)

    const userMsgs = sessionEvents.filter((e) => e.type === 'user/message')
    assert.equal(userMsgs[0].data.source.kind, 'user')
    assert.equal(userMsgs[1].data.source.kind, 'dsh-bots-realtime')
    assert.equal(userMsgs[1].data.source.form, 'notice')

    // Now verify Auto-Ack Safety Net (Call #4 emits tool-call ONLY with empty text):
    await host.ctx.get('sessionController').prompt({
      sessionId,
      content: [{ type: 'text', text: '记住以后汇报先给结论' }],
    })
    await waitFor(() => llmCalls.length >= 5)
    await realtime.flush(sessionId)

    const allAssistantMsgs = fastAgent.session.snapshotEvents().filter((e) => e.type === 'assistant/message')
    assert.equal(allAssistantMsgs.length, 3)
    assert.match(allAssistantMsgs[2].data.message.content[0].text, /记下了.*用户偏好/)
    const botMemories = await memory.listBot(bot.id)
    assert.equal(botMemories.length, 1)
  } finally {
    await realtime?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// Test 3: P0 Interactive Preemption over Background P1 Continuation & P2 Coalescing
// ---------------------------------------------------------------------------
test('V3 Fast Runtime: P0 用户新消息抢占后台未开口的 P1 续步，并自动继承已执行工具结果', async () => {
  const dir = await makeTempDir('dsh-rt-preempt-')
  let realtime
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })

    await store.createTask({
      title: '数据库索引优化',
      brief: '优化 orders 表复合索引',
      status: 'in_progress',
      workspaceId: 'ws-main',
    })

    let continuationStartedResolve
    const continuationStarted = new Promise((r) => { continuationStartedResolve = r })
    let continuationAborted = false
    let secondUserBeatSystemAndHistory = ''

    let callCount = 0
    const llmStream = (req) => {
      const idx = ++callCount
      if (idx === 1) {
        // Beat 1 for User Msg #1: replies fast + calls fast_task_list
        return (async function* () {
          yield { type: 'text-delta', text: '我先帮你看一眼看板上的任务。' }
          yield { type: 'tool-call', id: 'tc-1', name: 'fast_task_list', args: {} }
        })()
      }
      if (idx === 2) {
        // Background P1 continuation: simulates slow 400ms thinking before emitting any token
        return (async function* () {
          continuationStartedResolve()
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 400)
            req.signal?.addEventListener('abort', () => {
              continuationAborted = true
              clearTimeout(t)
              resolve()
            }, { once: true })
          })
          if (req.signal?.aborted) return
          yield { type: 'text-delta', text: '这条慢续步不应该被输出' }
        })()
      }
      // Beat 1 for User Msg #2 (P0 preempting Call #2!): should already contain `recentToolFacts`!
      return (async function* () {
        secondUserBeatSystemAndHistory = JSON.stringify(req.messages)
        yield { type: 'text-delta', text: '收到了你的追问，刚才查到 T-0001 数据库索引优化正在运行！' }
      })()
    }

    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    realtime = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      llmStream,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime)

    const bot = await store.createBot({
      name: '抢占测试助手',
      workspaceId: 'ws-main',
      runtime: { kind: 'realtime' },
    })
    const { sessionId } = await service.openBotChat(bot.id)
    const fastAgent = realtime.getAgent(sessionId)

    // Trigger User Msg #1
    fastAgent.followup({
      id: 'u-msg-1',
      role: 'user',
      content: [{ type: 'text', text: '查一下现在有什么任务' }],
      source: { kind: 'user' },
    })

    // Wait until Beat 1 closed AND background P1 continuation started waiting on LLM
    await continuationStarted

    // Flood 8 P2 background progress events + send a new P0 user message!
    for (let i = 1; i <= 8; i += 1) {
      realtime.eventBus.publish(createEventEnvelope({
        eventType: EVENT_TYPES.TASK_PROGRESS,
        channel: CHANNELS.BACKGROUND,
        conversationId: sessionId,
        taskId: 'T-0001',
        taskRevision: 1,
        executionId: 'R-001',
        sequence: i,
        payload: { stage: 'tool', message: `进度帧 #${i}` },
      }))
    }

    const t0 = Date.now()
    fastAgent.followup({
      id: 'u-msg-2',
      role: 'user',
      content: [{ type: 'text', text: '不用详细展开了，直接告诉我任务名就行' }],
      source: { kind: 'user' },
    })

    await realtime.flush(sessionId)
    const elapsed = Date.now() - t0

    assert.equal(continuationAborted, true, 'Silent background continuation LLM call must be preempted immediately by P0')
    assert.ok(elapsed < 250, `P0 user message should not wait 400ms for P1 continuation (took ${elapsed}ms)`)
    assert.ok(
      secondUserBeatSystemAndHistory.includes('数据库索引优化'),
      'Preempting P0 turn must inherit completed recentToolFacts from Beat 1!',
    )

    // Verify NO aborted/empty UI turn was polluted into the session log!
    const turns = fastAgent.session.snapshotEvents().filter((e) => e.type === 'turn/end')
    assert.equal(turns.length, 2)
    assert.deepEqual(turns.map((t) => t.data.reason.kind), ['completed', 'completed'])
  } finally {
    await realtime?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// Test 4: Mid-Flight Task Control — Steer vs Revise (Revision Fence) vs 0ms Cancel
// ---------------------------------------------------------------------------
test('慢任务运行中控制: steer 无损补充、revise 版本号+1 隔离迟到旧事件、确定性 0ms 停止取消', async () => {
  const dir = await makeTempDir('dsh-rt-control-')
  let realtime
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    realtime = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime)

    const bot = await store.createBot({
      name: '任务管控员',
      workspaceId: 'ws-main',
      runtime: { kind: 'realtime' },
    })
    const { sessionId } = await service.openBotChat(bot.id)
    const fastAgent = realtime.getAgent(sessionId)

    // 1. Submit initial task -> Rev#1, Round 1
    const sub = await realtime.coordinator.submitSlowTask({
      conversationId: sessionId,
      bot,
      workspaceId: 'ws-main',
      title: '排查 Redis 连接泄漏',
      brief: '排查 src/cache 模块的连接池释放问题',
    })
    assert.equal(sub.ok, true)
    const taskId = sub.task.id
    const round1Id = sub.roundId
    const slowSessId = sub.sessionId
    host.fakeJobs[0].sessionId = slowSessId

    // 2. `steerSlowTask` -> delivers via `mode: 'steer'`, keeps taskRevision = 1
    const steered = await realtime.coordinator.steerSlowTask({
      conversationId: sessionId,
      bot,
      taskId,
      note: '重点关注 pipeline 异常分支有没有归还连接',
    })
    assert.equal(steered.ok, true)
    assert.equal(steered.taskRevision, 1)
    assert.equal(steered.deliveryMode, 'steer')
    assert.ok(host.slowPrompts.some((p) => p.sessionId === slowSessId && p.mode === 'steer' && p.text.includes('pipeline 异常分支')))
    assert.equal((await store.getTask(taskId)).supplements.length, 1)

    // 3. `reviseSlowTask` -> bumps taskRevision 1 -> 2, cancels Round 1, starts Round 2
    const revised = await realtime.coordinator.reviseSlowTask({
      conversationId: sessionId,
      bot,
      taskId,
      title: '排查 PostgreSQL 连接池耗尽',
      brief: '改查 Postgres pg.Pool 连接耗尽，不再查 Redis',
      clearSupplements: true,
    })
    assert.equal(revised.ok, true)
    assert.equal(revised.taskRevision, 2)
    assert.notEqual(revised.roundId, round1Id)

    const afterRevise = await store.getTask(taskId)
    assert.equal(afterRevise.taskRevision, 2)
    assert.equal(afterRevise.status, 'in_progress')
    assert.equal(afterRevise.supplements.length, 0)

    // 4. Simulate a LATE ZOMBIE `task.completed` event from stale Rev#1 / Round 1!
    const msgCountBeforeZombie = fastAgent.session.snapshotEvents().filter((e) => e.type === 'assistant/message').length
    realtime.eventBus.publish(createEventEnvelope({
      eventType: EVENT_TYPES.TASK_COMPLETED,
      channel: CHANNELS.EXECUTION,
      conversationId: sessionId,
      taskId,
      taskRevision: 1, // Stale revision! Current is 2
      executionId: round1Id,
      payload: {
        title: '排查 Redis 连接泄漏',
        summary: '旧版本迟到的 Redis 结论（绝不能污染当前对话）',
      },
    }))
    // Also verify store.finishRound rejects stale expectedRevision
    const staleStoreFinish = await store.finishRound(taskId, {
      expectedRevision: 1,
      status: 'completed',
      result: '旧版本脏结果',
    })
    assert.equal(staleStoreFinish, null)
    await realtime.flush(sessionId)

    const msgCountAfterZombie = fastAgent.session.snapshotEvents().filter((e) => e.type === 'assistant/message').length
    assert.equal(msgCountAfterZombie, msgCountBeforeZombie, 'Revision fence MUST drop stale Rev#1 completion!')
    assert.equal((await store.getTask(taskId)).status, 'in_progress')

    // 5. User types deterministic "停止" -> 0ms rule replies immediately AND cancels task + round + jobs!
    fastAgent.followup({
      id: 'u-stop',
      role: 'user',
      content: [{ type: 'text', text: '停止' }],
      source: { kind: 'user' },
    })
    await realtime.flush(sessionId)

    const canceledTask = await store.getTask(taskId)
    assert.equal(canceledTask.status, 'canceled')
    assert.equal(canceledTask.activeRoundId, null)
    assert.ok(host.canceledSessions.includes(slowSessId))
    assert.ok(host.killedJobs.includes('job-1'))
    const lastReply = fastAgent.session.snapshotEvents().filter((e) => e.type === 'assistant/message').pop()
    assert.match(lastReply.data.message.content[0].text, /立即停止/)
  } finally {
    await realtime?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// Test 5: Proactive Private Chat (`form: 'notice'`), `task_ask_user`, & Artifact Externalization
// ---------------------------------------------------------------------------
test('私聊主动消息闭环: 慢模型 task_ask_user 主动追问、用户直接拍板续跑、超大结果自动外置为 Artifact 主动汇报', async () => {
  const dir = await makeTempDir('dsh-rt-proactive-')
  let realtime
  let api
  let server
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    const rooms = createRoomService({ store, service, memory, storageDir: dir, emit: () => {}, log: () => {} })
    service.setRoomService(rooms)
    realtime = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime)
    registerTools({ ctx: host.ctx, store, service, memory })

    api = createApi({ ctx: host.ctx, store, service, memory, rooms, realtime, log: () => {} })
    server = http.createServer((req, res) => api.handler(req, res))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}${ROUTE_PREFIX}`

    const bot = await store.createBot({
      name: '全栈实时助手',
      workspaceId: 'ws-main',
      runtime: { kind: 'realtime' },
    })
    const { sessionId } = await service.openBotChat(bot.id)
    const fastAgent = realtime.getAgent(sessionId)

    const sub = await realtime.coordinator.submitSlowTask({
      conversationId: sessionId,
      bot,
      workspaceId: 'ws-main',
      title: '实现导出报表接口',
      brief: '为财务模块实现订单报表导出接口',
    })
    const taskId = sub.task.id
    const slowAgent = host.liveAgents.get(sub.sessionId)

    // 1. Slow Agent invokes `task_ask_user` tool mid-execution (non-terminal!)
    const askTool = host.registeredTools.get('task_ask_user')
    assert.ok(askTool, 'task_ask_user tool must be registered')
    await askTool.execute(
      {
        task_id: taskId,
        question: '导出格式需要默认用 CSV 还是 XLSX？',
        options: ['CSV（流式低内存）', 'XLSX（带多 Sheet 样式）'],
      },
      { agent: slowAgent },
    )
    await realtime.flush(sessionId)

    const waitingTask = await store.getTask(taskId)
    assert.equal(waitingTask.status, 'in_progress', 'Kanban status stays valid 7-lane in_progress')
    assert.equal(waitingTask.waitingUser.question, '导出格式需要默认用 CSV 还是 XLSX？')

    // Verify Bot PROACTIVELY spoke in the private DSH Session using `form: 'notice'` (NOT fake user bubble!)
    const evsAfterAsk = fastAgent.session.snapshotEvents()
    const noticeMsg = evsAfterAsk.find((e) => e.type === 'user/message' && e.data?.source?.kind === 'dsh-bots-realtime')
    assert.ok(noticeMsg)
    assert.equal(noticeMsg.data.source.form, 'notice')
    const askReply = evsAfterAsk.filter((e) => e.type === 'assistant/message').pop()
    assert.match(askReply.data.message.content[0].text, /CSV/)

    // 2. User answers directly in private chat -> offline policy routes answer via `fast_task_steer`
    fastAgent.followup({
      id: 'u-answer',
      role: 'user',
      content: [{ type: 'text', text: '先用 CSV 流式导出，控制内存占用' }],
      source: { kind: 'user' },
    })
    await realtime.flush(sessionId)

    const resumedTask = await store.getTask(taskId)
    assert.equal(resumedTask.waitingUser, null, 'Answering clears waitingUser')
    assert.ok(host.slowPrompts.some((p) => p.sessionId === sub.sessionId && p.mode === 'steer' && p.text.includes('CSV 流式导出')))

    // 3. Slow Agent completes with a LARGE (> 2000 chars) audit report via `task_complete`
    const completeTool = host.registeredTools.get('task_complete')
    const hugeReport = [
      '# 财务订单 CSV 流式导出实现报告',
      '核心结论：已完成 `/api/finance/export.csv` 流式输出并通过 10 万行压测，峰值内存仅 +14MB。',
      ...Array.from({ length: 80 }, (_, i) => `- 压测分片批次 #${i + 1}: 吞吐 12,500 rows/s，零背压泄漏，校验 SHA256 通过。`),
    ].join('\n')
    assert.ok(hugeReport.length > 2000)

    await completeTool.execute(
      { task_id: taskId, summary: hugeReport, evidence: '10 万行压测全部通过' },
      { agent: slowAgent },
    )
    await realtime.flush(sessionId)

    const doneTask = await store.getTask(taskId)
    assert.equal(doneTask.status, 'in_review')
    assert.equal(doneTask.artifactRefs.length, 1, 'Large output must be externalized into ArtifactStore')
    const artRef = doneTask.artifactRefs[0]
    assert.ok(artRef.uri.startsWith(`artifact://${taskId}/`))

    // Verify BFF GET /artifacts/:taskId/:artifactId serves the full externalized report
    const artRes = await fetch(`${base}/artifacts/${taskId}/${artRef.id}`)
    assert.equal(artRes.status, 200)
    const artJson = await artRes.json()
    assert.ok(artJson.artifact.content.includes(hugeReport))

    // Verify Bot PROACTIVELY delivered concise summary in private chat without flooding raw 2000+ chars
    const finalAssistant = fastAgent.session.snapshotEvents().filter((e) => e.type === 'assistant/message').pop()
    const finalText = finalAssistant.data.message.content[0].text
    assert.match(finalText, /已经完成/)
    assert.ok(finalText.length < 1200, 'Proactive chat summary must stay concise while referencing externalized artifact')
  } finally {
    await realtime?.dispose()
    api?.dispose()
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// Test 6: Group Chat Rooms — Non-Blocking @RealtimeBot + Proactive Room Messages & `room_post`
// ---------------------------------------------------------------------------
test('群聊 Rooms 主动发言: @实时Bot 秒回不阻塞群聊，后台慢任务完成/调用 room_post 时以 Bot 身份主动发群消息', async () => {
  const dir = await makeTempDir('dsh-rt-room-')
  let realtime
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const emitted = []
    const emit = (event, data) => emitted.push({ event, data })

    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    const rooms = createRoomService({ store, service, memory, storageDir: dir, emit, log: () => {} })
    service.setRoomService(rooms)
    realtime = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      emit,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime)
    registerTools({ ctx: host.ctx, store, service, memory })

    const rtBot = await store.createBot({
      name: '实时架构师',
      systemPrompt: '你是群里的实时架构师。',
      workspaceId: 'ws-main',
      runtime: { kind: 'realtime' },
    })

    const room = await store.createRoom({
      title: '订单并发攻坚群',
      workspaceId: 'ws-main',
      botIds: [rtBot.id],
      createdBy: { kind: 'human', id: 'alice', name: '爱丽丝' },
    })

    // 1. User @mentions `@实时架构师` in the Group Chat Room
    await rooms.postUserMessage(room.id, {
      sender: { kind: 'human', id: 'alice', name: '爱丽丝' },
      text: '@实时架构师 帮我深入排查一下订单扣减库存的并发锁竞争问题',
    })

    // Wait for Beat-1 immediate reply in the Room AND background task creation
    await waitFor(async () => {
      const msgs = await rooms.listMessages(room.id)
      return msgs.some((m) => m.sender?.kind === 'bot' && m.sender.id === rtBot.id)
    })
    await waitFor(async () => {
      const list = await store.listTasks()
      return list.length === 1 && list[0].status === 'in_progress'
    })

    // Room activeProgress returns to idle immediately while the Slow task is still `in_progress`!
    await waitFor(() => rooms.activeProgress(room.id).length === 0)
    assert.deepEqual(rooms.activeProgress(room.id), [], 'Room must NOT be blocked while Slow task executes')
    const [task] = await store.listTasks()
    assert.equal(task.sourceRoomId, room.id)
    assert.equal(task.status, 'in_progress')

    // 2. Slow task finishes -> Realtime Bot PROACTIVELY posts a new message as itself into the Room with taskCard!
    const slowAgent = host.liveAgents.get(task.sessionId)
    const completeTool = host.registeredTools.get('task_complete')
    await completeTool.execute(
      {
        task_id: task.id,
        summary: '已定位到 `deductStock` 缺少行级锁 `FOR UPDATE`，已补齐事务锁与并发单测。',
        evidence: 'node --test tests/stock.test.mjs 通过',
      },
      { agent: slowAgent },
    )
    await realtime.flush(`room:${room.id}:${rtBot.id}`)

    await waitFor(async () => {
      const msgs = await rooms.listMessages(room.id)
      const botMsgs = msgs.filter((m) => m.sender?.kind === 'bot' && m.sender.id === rtBot.id)
      return botMsgs.length >= 2
    })

    const roomMsgs = await rooms.listMessages(room.id)
    const botMsgs = roomMsgs.filter((m) => m.sender?.kind === 'bot' && m.sender.id === rtBot.id)
    assert.equal(botMsgs.length, 2)
    assert.match(botMsgs[0].text, /已在后台启动/)
    assert.match(botMsgs[1].text, /已经完成/)
    assert.equal(botMsgs[1].taskCard?.taskId, task.id, 'Proactive room message carries structured taskCard')

    // Verify no duplicate cold system completion card was posted alongside the proactive bot message
    const systemEndCards = roomMsgs.filter((m) => m.sender?.kind === 'system' && m.text.includes('已完成本轮'))
    assert.equal(systemEndCards.length, 0)

    // 3. Also verify `room_post` tool allows a Bot session to proactively post into the Room
    const roomPostTool = host.registeredTools.get('room_post')
    assert.ok(roomPostTool, 'room_post tool must be registered')
    await roomPostTool.execute(
      { room_id: room.id, text: '补充提醒：上线前记得在预发环境跑一遍压测脚本。' },
      { agent: slowAgent },
    )
    const afterToolMsgs = await rooms.listMessages(room.id)
    assert.ok(afterToolMsgs.some((m) => m.sender?.id === rtBot.id && m.text.includes('预发环境跑一遍压测脚本')))
    assert.ok(emitted.some((e) => e.event === 'realtime.task_progress'))
  } finally {
    await realtime?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// Test 7: Cold Session Restore, JSONL Event Replay, BFF Steer/Progress & Client UI Mention
// ---------------------------------------------------------------------------
test('重启恢复与前端集成: JSONL 事件日志回放、冷重启 restore() 重挂载、BFF steer/progress 与客户端 @实时Bot 检索', async () => {
  const dir = await makeTempDir('dsh-rt-restore-')
  let realtime1
  let realtime2
  let api
  let server
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const service = createService({ ctx: host.ctx, store, memory, log: () => {}, storageDir: dir })
    realtime1 = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime1)

    const bot = await store.createBot({
      name: '冷启动搭档',
      workspaceId: 'ws-main',
      runtime: { kind: 'realtime' },
    })
    const { sessionId } = await service.openBotChat(bot.id)
    const agent1 = realtime1.getAgent(sessionId)
    agent1.followup({
      id: 'u-hello',
      role: 'user',
      content: [{ type: 'text', text: '帮我扫描一下安全依赖漏洞' }],
      source: { kind: 'user' },
    })
    await realtime1.flush(sessionId)
    const storedBeforeRestart = host.storedSessions.get(sessionId)
    assert.ok(storedBeforeRestart, 'rt-* session log must be persisted to DSH storage')
    assert.ok(storedBeforeRestart.events.some((e) => e.type === 'user/message'), 'persisted log must contain the user turn')
    assert.ok(storedBeforeRestart.events.some((e) => e.type === 'assistant/message'), 'persisted log must contain the assistant reply')

    // Verify durable JSONL event log recorded P0 user.message and P1 task.started / fast.continuation
    const replayed = await realtime1.eventBus.replayEvents(sessionId)
    assert.ok(replayed.some((e) => e.event_type === EVENT_TYPES.USER_MESSAGE))
    assert.ok(replayed.some((e) => e.event_type === EVENT_TYPES.FAST_CONTINUATION))

    // Dispose runtime1 (simulating plugin/process restart) and mount runtime2.restore()
    await realtime1.dispose()
    realtime1 = null
    assert.equal(host.liveAgents.get(sessionId), undefined)
    // Simulate a persistent rt-* conversation created by the previous release:
    // its log survives, but it was never attached to a workspace.
    host.workspaceMembers.delete(sessionId)

    realtime2 = createRealtimeRuntime({
      ctx: host.ctx,
      store,
      service,
      memory,
      storageDir: dir,
      log: () => {},
    })
    service.setRealtimeRuntime(realtime2)
    await realtime2.restore()
    assert.ok(realtime2.hasSession(sessionId), 'restore() must remount persisted rt-* session')
    assert.ok(
      host.workspaceMembers.has(sessionId),
      'restore() must also backfill workspace membership for old realtime conversations',
    )
    assert.ok(host.liveAgents.get(sessionId))
    const restoredHostSession = host.liveSessions.get(sessionId)
    assert.ok(restoredHostSession, 'restored rt-* session must be catalog-visible again')
    assert.ok(
      restoredHostSession.snapshotEvents().some((e) => e.type === 'assistant/message'),
      'remount must restore the previous host session log rather than create an empty session',
    )

    // Test BFF POST /tasks/:id/steer and GET /realtime/progress
    api = createApi({ ctx: host.ctx, store, service, memory, realtime: realtime2, log: () => {} })
    server = http.createServer((req, res) => api.handler(req, res))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}${ROUTE_PREFIX}`

    const [task] = await store.listTasks()
    const steerRes = await fetch(`${base}/tasks/${task.id}/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: '只检查生产 dependencies，跳过 devDependencies' }),
    })
    assert.equal(steerRes.status, 200)
    const steerJson = await steerRes.json()
    assert.equal(steerJson.ok, true)

    const progRes = await fetch(`${base}/realtime/progress?conversationId=${encodeURIComponent(sessionId)}`)
    assert.equal(progRes.status, 200)
    const progJson = await progRes.json()
    assert.ok(Array.isArray(progJson.progress) && progJson.progress.some((p) => p.taskId === task.id))

    // Verify lib/client.js loads cleanly and `@Bot` mention search matches Realtime Bots by "实时" / "realtime"
    const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    let exported = null
    const proto = {
      jsx() {},
      jsxs() {},
      Fragment: 'fragment',
      createElement(tag, props, ...children) { return { tag, props, children } },
      useState(v) { return [v, () => {}] },
      useReducer(_fn, v) { return [v, () => {}] },
      useCallback(f) { return f },
      useEffect() {},
      useLayoutEffect() {},
      useRef(v) { return { current: v } },
    }
    const req = (name) => {
      if (name === 'react-dom') return { createPortal: (node, target) => ({ node, target }) }
      if (name === 'react') return proto
      if (name === 'react/jsx-runtime') return { jsx: proto.jsx, jsxs: proto.jsxs, Fragment: 'fragment' }
      throw new Error('unexpected require: ' + name)
    }
    vm.runInNewContext(code, {
      window: { __ModuleLoader__: { load(def) { exported = def.factory(req) } } },
      document: {
        body: {},
        createElement: () => ({ set textContent(_) {}, appendChild() {} }),
        head: { appendChild() {} },
        querySelector: () => null,
        addEventListener() {},
        hidden: false,
      },
      fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      URLSearchParams,
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval() {},
    })
    const sampleBots = [
      { id: 'bot-native', name: '普通开发', runtime: null },
      { id: 'bot-rt', name: '敏捷搭档', runtime: { kind: 'realtime' } },
    ]
    const hitsCn = Array.from(exported.__botMention.filterMentionBots(sampleBots, '实时'), (b) => b.id)
    assert.deepEqual(hitsCn, ['bot-rt'])
    const hitsEn = Array.from(exported.__botMention.filterMentionBots(sampleBots, 'realtime'), (b) => b.id)
    assert.deepEqual(hitsEn, ['bot-rt'])
  } finally {
    await realtime1?.dispose()
    await realtime2?.dispose()
    api?.dispose()
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})
