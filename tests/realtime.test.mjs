import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import vm from 'node:vm'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

import { roundFiles, previewFiles, lastDeliveryId, previewRequest } from '../src/realtime/deliverables.mjs'
import { ongoingGoal, reviewGoal } from '../src/realtime/goal-review.mjs'
import { projectInfo } from '../src/realtime/project-info.mjs'
import { mountHostTools } from '../src/realtime/host-tools.mjs'
import { createInteractionPolicy, matchDeterministicRule } from '../src/realtime/interaction-policy.mjs'
import { budgetState, normalizeFastBudget, runBudgetedBeat, createFastScheduler, routeToolCalls } from '../src/realtime/fast-budget.mjs'
import { createRealtimeEventBus } from '../src/realtime/event-bus.mjs'
import { BotsStore } from '../src/store.mjs'
import { createMemoryStore } from '../src/memory.mjs'
import { createService } from '../src/service.mjs'
import { createRoomService } from '../src/rooms.mjs'
import { createLocalEventSession } from '../src/realtime/fast-agent.mjs'
import { createThinkingAdapter } from '../src/realtime/subagent-adapter.mjs'
import { createContextManager } from '../src/realtime/context-manager.mjs'
import { attentionReply, isAttentionQuestion, inspectRequest, recentActivity } from '../src/realtime/progress.mjs'
import { executeFastTool } from '../src/realtime/fast-tools.mjs'
import { createSupervisor, userCommands } from '../src/realtime/supervisor.mjs'
const askSupervisor = {type:'tool-call',name:'fast_attention',args:{interaction:'requesting',attention:'required'}}
const silentSupervisor = {type:'tool-call',name:'fast_supervision',args:{response:'silent'}}
const supervisorRequest = req => req.tools?.some(t=>t.name==='fast_supervision')
async function* taskManagerModel(req) {
  if (!supervisorRequest(req)) {
    yield {type:'text-delta',text:'正在安排后台核对。'}
    yield askSupervisor
    return
  }
  const {用户原话:brief,任务} = JSON.parse(req.messages.at(-1).content[0].text)
  if (!brief) yield silentSupervisor
  else if (brief.startsWith('先用 CSV')) yield {type:'tool-call',name:'fast_task_steer',args:{task_id:任务.match(/T-\d+/)[0],note:brief}}
  else yield {type:'tool-call',name:'fast_task_submit',args:{title:brief,brief}}
}
import { createRealtimeRuntime } from '../src/realtime/runtime.mjs'
import {
  DEFAULT_FAST_PROMPT,
  DEFAULT_SLOW_PROMPT,
  composeFastSystemPrompt,
  composeSlowSystemPrompt,
} from '../src/realtime/prompts.mjs'
import { CHANNELS, EVENT_TYPES, createEventEnvelope, checkEventFence } from '../src/realtime/envelope.mjs'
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
      get seq() { return events.length },
      snapshotEvents: (from = 0) => events.slice(from),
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
    permissionPresets: { current: () => 'workspace-write', set() {} },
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

    const permission = preset => fetch(base + '/settings/task-permission',{
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({preset}),
    })
    assert.equal((await (await fetch(base+'/state')).json()).taskPermission,'danger-full-access')
    assert.equal((await permission('invalid')).status,400)
    assert.equal(await store.taskPermission(),'danger-full-access')
    assert.equal((await (await permission('inherit')).json()).taskPermission,'inherit')
    assert.equal(await new BotsStore({dir}).taskPermission(),'inherit')
    assert.equal((await permission('danger-full-access')).status,200)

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
        yield askSupervisor
      },
      async function* (req) {
        assert.ok(supervisorRequest(req))
        assert.equal(req.model,'deepseek-reasoner')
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
      // Call #3 (Auto-ack safety net test): Model emits ONLY a tool call without any text on Beat 1!
      async function* (req) {
        llmCalls.push(req)
        yield {
          type: 'tool-call',
          id: 'tc-only',
          name: 'fast_memory_write',
          args: { scope: 'bot', title: '用户偏好', content: '汇报先给结论' },
        }
      },
      // Call #4 (Continuation after Call #3): settles silently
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
    await waitFor(() => llmCalls.length >= 2)
    await realtime.flush(sessionId)

    // Verify Beat 1 closed BEFORE background tools dispatched the Slow task!
    assert.ok(turn1EndSnapshot, 'Turn 1 must have completed immediately')
    assert.equal(turn1EndSnapshot.tasksCountAtTurn1End, 0, 'Beat 1 UI turn closed BEFORE background fast_task_submit ran')
    assert.equal(fastAgent.status, 'idle')

    // Verify FAST_TOOL_SCHEMAS were passed to the Fast Model
    assert.ok(llmCalls[0].tools.some(t=>t.name==='fast_attention'))
    assert.ok(llmCalls.slice(0,2).every(req=>!req.tools.some(t=>t.name==='fast_task_submit')))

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
    // - Turn 2 (Hop 2 proactive speech): opened lazily with an internal notice + proactive assistant reply!
    const sessionEvents = fastAgent.session.snapshotEvents()
    const turnStarts = sessionEvents.filter((e) => e.type === 'turn/start')
    assert.equal(turnStarts.length, 2, 'Silent Hop 1 must NOT open an empty UI turn; only Beat 1 and Hop 2 open turns')

    const assistantMsgs = sessionEvents.filter((e) => e.type === 'assistant/message')
    assert.equal(assistantMsgs.length, 2)
    assert.match(assistantMsgs[0].data.message.content[0].text, /稍等，我先查一下当前看板/)
    assert.match(assistantMsgs[1].data.message.content[0].text, /T-0001「排查支付网关 RPC 超时」/)

    const userMsgs = sessionEvents.filter((e) => e.type === 'user/message')
    assert.equal(userMsgs[0].data.source.kind, 'user')
    assert.equal(userMsgs.length, 1)

    // Now verify Auto-Ack Safety Net (Call #4 emits tool-call ONLY with empty text):
    await host.ctx.get('sessionController').prompt({
      sessionId,
      content: [{ type: 'text', text: '记住以后汇报先给结论' }],
    })
    await waitFor(() => llmCalls.length >= 4)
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
    const replies = fastAgent.session.snapshotEvents().filter(e => e.type === 'assistant/message')
    assert.match(replies.at(-2).data.message.content[0].text, /立即停止/)
    assert.match(lastReply.data.message.content[0].text, /已取消并停止任务/)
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
      llmStream:taskManagerModel,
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

    // Verify Bot PROACTIVELY spoke in the private DSH Session using an internal notice (NOT a fake user bubble!)
    const evsAfterAsk = fastAgent.session.snapshotEvents()
    const noticeMsg = evsAfterAsk.find((e) => e.type === 'user/message' && e.data?.source?.kind === 'dsh-bots-realtime')
    assert.equal(noticeMsg, undefined)
    const askReply = evsAfterAsk.filter((e) => e.type === 'assistant/message').pop()
    assert.match(askReply.data.message.content[0].text, /CSV/)
    assert.ok(waitingTask.waitingUser.id)
    const question = waitingTask.waitingUser
    await realtime.slowBridge.notifyTaskWaitingUser(waitingTask, question)
    await realtime.flush(sessionId)
    assert.equal(fastAgent.session.snapshotEvents().filter(e=>e.type==='assistant/message').length,1)
    assert.equal((await store.getTask(taskId)).comments.filter(c=>c.text.includes('【请求用户确认】')).length,1)
    const oldOption = await fetch(base + '/tasks/' + taskId + '/steer', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({note:question.options[0],questionId:'expired'}),
    })
    assert.equal(oldOption.status,409)
    assert.equal((await store.getTask(taskId)).waitingUser.id,question.id)

    // 2. User answers directly in private chat -> supervisor routes answer via `fast_task_steer`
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
    assert.match(finalText,/10 万行压测全部通过/)
    await assert.rejects(realtime.slowBridge.notifyTaskWaitingUser(waitingTask, question),/已结束或轮次变更/)
    assert.equal((await store.getTask(taskId)).waitingUser,null)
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
      llmStream:taskManagerModel,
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
      return botMsgs.length >= 3
    })

    const roomMsgs = await rooms.listMessages(room.id)
    const botMsgs = roomMsgs.filter((m) => m.sender?.kind === 'bot' && m.sender.id === rtBot.id)
    assert.equal(botMsgs.length, 3)
    assert.match(botMsgs[0].text, /正在安排/)
    assert.ok(botMsgs[1].text.includes(task.id))
    assert.equal(botMsgs[1].taskCard?.taskId, task.id, '派单卡本身就是发起 Bot 的回执，不重复刷屏')
    assert.match(botMsgs[2].text, /已经完成/)
    assert.equal(botMsgs[2].taskCard?.taskId, task.id, 'Proactive room message carries structured taskCard')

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

    // The task can still start if writing its dispatch card fails.
    rooms.postTaskCard = async () => { throw new Error('card unavailable') }
    const retry = await rooms.postUserMessage(room.id, {
      sender: { kind:'human', id:'alice', name:'爱丽丝' },
      text:'@实时架构师 帮我深入排查一下退款并发问题',
    })
    await retry.dispatchPromise
    await realtime.flush(`room:${room.id}:${rtBot.id}`)
    const next = (await store.listTasks()).find(t=>t.id!==task.id)
    assert.equal(next?.status,'in_progress')
    const fallback = (await rooms.listMessages(room.id)).filter(m=>m.text.includes(next.id))
    assert.equal(fallback.length,1)
    assert.match(fallback[0].text,/已启动/)
    assert.ok(!fallback[0].taskCard)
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
      llmStream:taskManagerModel,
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
    const focus = patch => fetch(base + '/realtime/focus', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({conversationId:sessionId, kind:'task', id:task.id,
        round:task.activeRoundId, revision:task.taskRevision || 1, ...patch}),
    })
    assert.equal((await focus({round:'obsolete'})).status,409)
    assert.equal((await focus({})).status,200)
    const trace = realtime2.getAgent(sessionId).toolTrace
    const done = trace.start('Fast',{name:'read',args:{path:'example.txt',apiKey:'secret-data'}})
    const detailUrl = base + '/realtime/tool-detail?id=' + trace.rows()[0].id + '&conversationId='
    assert.equal((await fetch(detailUrl+'another-session')).status,404)
    const reading = await fetch(detailUrl+encodeURIComponent(sessionId))
    assert.equal(reading.headers.get('cache-control'),'no-store')
    const detail = await reading.json()
    assert.equal(detail.status,'running')
    assert.equal(JSON.parse(detail.args).path,'example.txt')
    assert.doesNotMatch(detail.args,/secret-data/)
    done('file content')
    assert.equal((await (await fetch(detailUrl+encodeURIComponent(sessionId))).json()).result,'file content')
    const noteId=trace.note('阶段描述 password=hidden-secret')
    const noteUrl=base+'/realtime/tool-detail?id='+noteId+'&conversationId='
    assert.equal((await fetch(noteUrl+'another-session')).status,404)
    const response=await fetch(noteUrl+encodeURIComponent(sessionId))
    assert.equal(response.headers.get('cache-control'),'no-store')
    const note=await response.json()
    assert.match(note.result,/阶段描述/)
    assert.doesNotMatch(note.result,/hidden-secret/)
    assert.equal(trace.rows().length,1)
    trace.clear()
    assert.equal((await fetch(noteUrl+encodeURIComponent(sessionId))).status,404)
    assert.equal((await fetch(detailUrl+encodeURIComponent(sessionId))).status,404)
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
    let exported = null, savedBot, reviewRequest
    const proto = {
      jsx() {},
      jsxs() {},
      Fragment: 'fragment',
      createElement(tag, props, ...children) { return { tag, props, children } },
      useState(v) { return [v, () => {}] },
      useReducer(_fn, v) { return [v, () => {}] },
      useCallback(f) { return f },
      useMemo(f) { return f() },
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
      fetch: async (url, init) => {
        if (url.endsWith('/models')) return fetch(base+'/models')
        if (init?.method === 'PATCH') savedBot = JSON.parse(init.body)
        if (init?.method === 'POST' && url.endsWith('/review')) reviewRequest = JSON.parse(init.body)
        return { ok: true, status: 200, json: async () => ({}) }
      },
      URLSearchParams,
      console,
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval() {},
    })
    // Only committed references in this conversation are actionable, including
    // after replay. A task number quoted in the model's prose is inert.
    const { definition, TurnTaskCards } = exported.__turnTasks
    const event = { type: 'assistant/message', data: { turn: 7, message: { text: 'T-0001' } } }
    assert.equal(definition.match(event), null)
    event.data.dshBotsTaskIds = ['T-0002', 'T-0001', 'T-0002', 'invalid', 'T-0003']
    assert.equal(definition.match({ ...event, data: { ...event.data, interrupted: true } }), null)
    const match = definition.match(event)
    assert.equal(match.id, '7')
    const state = definition.start({}, { ...match, event })
    assert.equal(definition.buildLocationData({ state }, 'step'), null)
    const link = definition.buildLocationData({ state }, 'turn')
    assert.equal(link.turn, 7)
    assert.deepEqual([...link.value], ['T-0002', 'T-0001', 'T-0003'])
    const turn = { data: new Map([[link.key, link.value]]) }
    const linked = TurnTaskCards({ turn, workSessionId: 'main' })
    exported.__publishDirectory({ tasks: [
      { id: 'T-0001', conversationId: 'other', title: '其他对话' },
      { id: 'T-0002', conversationId: 'main', title: '本对话', status: 'in_progress' },
    ] })
    assert.equal(linked.tag({ ...linked.props, workSessionId: 'fork' }), null)
    const articles = linked.tag(linked.props).children[0]
    assert.equal(articles.length, 1)
    assert.equal(articles[0].props['aria-label'], 'T-0002 本对话')
    const actions = articles[0].children[1]
    const buttons = task => actions.tag({ task }).children.filter(child => child?.tag === 'button')
      .map(child => child.props['aria-label'])
    assert.deepEqual(buttons(actions.props.task), ['查看任务 T-0002'])
    assert.deepEqual(buttons({ ...actions.props.task, sessionId: 'worker' }), ['查看任务 T-0002', '进入对话 T-0002'])

    const path=join(tmpdir(),'桌面','交付 文件.docx')
    const delivery={...actions.props.task,status:'in_review',deliveryRoundId:'round-a',deliverables:[{path}]}
    const labels=props=>actions.tag({task:delivery,openFile:()=>{},...props}).children
      .filter(child=>child?.tag==='button').map(child=>child.props['aria-label'])
    assert.deepEqual(labels({}),['查看任务 T-0002','预览 交付 文件.docx'])
    assert.deepEqual(labels({presented:[{path}]}),['查看任务 T-0002'])
    assert.deepEqual(labels({task:{...delivery,status:'canceled'}}),['查看任务 T-0002'])
    const closed = definition.start({}, {event:{...event, data:{...event.data,
      dshBotsTaskIds:['T-0002'], dshBotsDeliveryRoundId:'round-a'}}})
    const card = definition.buildLocationData({state:closed},'turn')
    const latest = TurnTaskCards({turn:{data:new Map([[card.key,card.value]])}, workSessionId:'main'})
    assert.equal(latest.props.roundId,'round-a')
    assert.ok(labels({roundId:latest.props.roundId}).includes('标记完成 T-0002'))
    assert.ok(!labels({roundId:'old'}).includes('标记完成 T-0002'))
    assert.ok(!labels({roundId:'round-a',task:{...delivery,humanReview:true}}).includes('标记完成 T-0002'))
    assert.ok(labels({roundId:'round-a',task:{...delivery,humanReview:true}}).includes('确认验收 T-0002'))
    const board = {...delivery,conversationId:null,updatedAt:112,deliveryRoundId:null,humanReview:true}
    const refs = {'T-0002':{sessionId:'main',updatedAt:112,review:true,roundId:null}}
    const query = definition.start({}, {event:{...event,data:{turn:9,dshBotsTaskIds:[board.id],dshBotsTaskRefs:refs}}})
    const row = definition.buildLocationData({state:query},'turn')
    const receipt = TurnTaskCards({turn:{data:new Map([[row.key,row.value]])},workSessionId:'main'})
    exported.__publishDirectory({ tasks:[board] })
    assert.equal(receipt.tag({...receipt.props,workSessionId:'fork'}),null)
    const boardActions = receipt.tag(receipt.props).children[0][0].children[1]
    const reviewButtons = task => boardActions.tag({...boardActions.props,task}).children.filter(c=>c?.tag==='button')
    assert.ok(!reviewButtons({...board,updatedAt:113}).some(b=>b.props['aria-label'].startsWith('确认验收')))
    assert.ok(reviewButtons(board).some(b=>b.props['aria-label']==='退回修改 T-0002'))
    await reviewButtons(board).find(b=>b.props['aria-label']==='确认验收 T-0002').props.onClick()
    assert.deepEqual(reviewRequest,{action:'accept',expectedUpdatedAt:112})

    const siblings = [
      {id:'T-0002', conversationId:'main', batchId:'one', title:'页面', status:'in_review'},
      {id:'T-0003', conversationId:'main', batchId:'one', title:'查询', status:'in_progress'},
      {id:'T-0001', conversationId:'other', batchId:'one', title:'别的对话', status:'done'},
    ]
    exported.__publishDirectory({ tasks:siblings })
    const grouped = linked.tag(linked.props)
    assert.match(grouped.props.className,/dxb-turn-group/)
    assert.match(grouped.children[0].children[1],/1 项待验收 · 1 项处理中/)
    const one = linked.tag({...linked.props, ids:['T-0002']})
    const related = one.children[1]
    const peers = related.tag(related.props).children[1]
    assert.deepEqual(Array.from(peers, row=>row.children[0].children[0]), ['查询'])
    exported.__publishDirectory({ tasks:[siblings[0],{...siblings[1],batchId:'two'}] })
    assert.doesNotMatch(linked.tag(linked.props).props.className,/dxb-turn-group/)

    const sampleBots = [
      { id: 'bot-native', name: '普通开发', runtime: null },
      { id: 'bot-rt', name: '敏捷搭档', runtime: { kind: 'realtime' } },
    ]
    const hitsCn = Array.from(exported.__botMention.filterMentionBots(sampleBots, '实时'), (b) => b.id)
    assert.deepEqual(hitsCn, ['bot-rt'])
    const hitsEn = Array.from(exported.__botMention.filterMentionBots(sampleBots, 'realtime'), (b) => b.id)
    assert.deepEqual(hitsEn, ['bot-rt'])

    // Rerender the editor with stateful hooks to exercise the actual settings
    // handlers and serialized PATCH body without a desktop browser.
    const fields = []
    let cursor
    proto.useState = init => {
      const index = cursor++
      if (!(index in fields)) fields[index] = typeof init === 'function' ? init() : init
      return [fields[index], value => { fields[index] = value }]
    }
    let editorError = assert.fail
    function renderEditor() {
      cursor = 0
      const tree = exported.__BotDialog({
        bot: sampleBots[1], workspaces: [], onSaved() {}, onError: editorError,
      })
      const nodes = []
      function walk(node) {
        if (Array.isArray(node)) return node.forEach(walk)
        if (!node?.tag) return
        nodes.push(node)
        if (node.tag.name === 'AdaptiveSettings') walk(node.tag(node.props))
        walk(node.children)
      }
      walk(tree)
      return nodes
    }
    const field = label => renderEditor().find(node => node.props?.['aria-label'] === label)
    assert.equal(field('委派策略').props.value, 'auto')
    field('委派策略').props.onChange({ target: { value: 'gradual' } })
    field('最多推理轮数').props.onChange({ target: { value: '2' } })
    field('最长时间（秒）').props.onChange({ target: { value: '8' } })
    field('委派策略').props.onChange({ target: { value: 'auto' } })
    assert.equal(field('最长时间（秒）'), undefined)
    field('委派策略').props.onChange({ target: { value: 'force' } })
    assert.equal(field('提醒轮次'), undefined)
    renderEditor().find(n => n.tag === 'button' && n.children.includes('保存')).props.onClick()
    assert.equal(savedBot.runtime.fastBudget.maxRounds, 2)
    assert.equal(savedBot.runtime.fastBudget.maxSeconds, 8)
    assert.equal(savedBot.runtime.fastBudget.mode, 'force')

    // Exercise mode switches, parameter metadata from the real endpoint,
    // restoring defaults, and preserving the original dual-model budget.
    proto.useEffect = fn=>fn()
    assert.equal(field('私聊运行模式').props.value,'dual')
    field('私聊运行模式').props.onChange({target:{value:'native'}})
    await waitFor(()=>fields.some(v=>v?.adaptiveFields?.length))
    assert.equal(field('委派策略'),undefined)
    assert.equal(field('工具前台等待上限').props.value,10)
    assert.equal(field('后台等待复核间隔').props.value,300)
    assert.equal(field('后台等待复核间隔').props.max,600)
    field('后台等待复核间隔').props.onChange({target:{value:'135'}})
    assert.equal(field('工具最大并发数').props.value,0)
    field('工具前台等待上限').props.onChange({target:{value:'12'}})
    assert.equal(field('连续低强度').props.value,10)
    field('连续低强度').props.onChange({target:{value:'6'}})
    renderEditor().find(n=>n.children.includes('恢复调度默认值')).props.onClick()
    assert.equal(field('工具前台等待上限').props.value,10)
    assert.equal(field('后台等待复核间隔').props.value,300)
    field('后台等待复核间隔').props.onChange({target:{value:'420'}})
    field('工具最大并发数').props.onChange({target:{value:'4'}})
    assert.equal(field('连续低强度').props.value,10)
    for(const [label,value] of [['连续低强度','7'],['插话等待上限','0'],['默认思考强度','high'],['主模型 Provider','test'],['主模型 模型 ID','one']])
      field(label).props.onChange({target:{value}})
    field('私聊运行模式').props.onChange({target:{value:'dual'}})
    assert.equal(field('委派策略').props.value,'force')
    field('私聊运行模式').props.onChange({target:{value:'native'}})
    renderEditor().find(n=>n.tag==='button' && n.children.includes('保存')).props.onClick()
    assert.equal(savedBot.runtime.adaptive.enabled,true)
    assert.equal(savedBot.runtime.adaptive.lowRounds,7)
    assert.equal(savedBot.runtime.adaptive.interruptMs,0)
    assert.equal(savedBot.runtime.adaptive.toolConcurrency,4)
    assert.equal(savedBot.runtime.adaptive.toolWaitSeconds,10)
    assert.equal(savedBot.runtime.adaptive.jobWaitSeconds,420)
    assert.equal(savedBot.runtime.adaptive.defaultEffort,'high')
    assert.equal(savedBot.runtime.adaptive.model,'one')
    assert.equal(savedBot.runtime.realtimeMode,'native')
    assert.equal(savedBot.runtime.fastBudget.mode,'force')

    // Legacy model-only records already inherit the DSH route. Switching to
    // native must not require a provider in a field no longer on the page.
    const saveButton = () => renderEditor().find(n=>n.tag==='button' && n.children.includes('保存'))
    const saveEditor = () => saveButton().props.onClick()
    const input = prefix => renderEditor().find(n=>n.props?.placeholder?.startsWith(prefix))
    await waitFor(saveButton)
    fields.length = 0
    sampleBots[1].runtime = {kind:'realtime',fastModel:{model:'legacy'},slowModel:{model:'legacy'}}
    field('私聊运行模式').props.onChange({target:{value:'native'}})
    assert.equal(input('交互模型 Provider'),undefined)
    assert.equal(input('思考模型 ID').props.value,'')
    saveEditor()
    assert.equal(savedBot.runtime.realtimeMode,'native')
    assert.equal(savedBot.runtime.fastModel,null)
    assert.equal(savedBot.runtime.slowModel,null)
    assert.equal(savedBot.runtime.adaptive.provider,'')
    assert.equal(savedBot.runtime.adaptive.model,'')
    await waitFor(saveButton)

    fields.length = 0
    const previous = {provider:'existing',model:'chat',maxTokens:2048,reasoningEffort:'low'}
    sampleBots[1].runtime = {kind:'realtime',fastModel:previous}
    input('交互模型 Provider').props.onChange({target:{value:''}})
    field('私聊运行模式').props.onChange({target:{value:'native'}})
    saveEditor()
    assert.deepEqual(savedBot.runtime.fastModel,previous)
    await waitFor(saveButton)
    const errors = []
    editorError = message => errors.push(message)
    savedBot = null
    field('主模型 模型 ID').props.onChange({target:{value:'chat'}})
    saveEditor()
    assert.match(errors.pop(),/^交互模型/)
    field('主模型 Provider').props.onChange({target:{value:'test'}})
    input('思考模型 Provider').props.onChange({target:{value:'test'}})
    saveEditor()
    assert.match(errors.pop(),/^思考模型/)
    assert.equal(savedBot,null)
    input('思考模型 ID').props.onChange({target:{value:'think'}})
    saveEditor()
    assert.equal(savedBot.runtime.adaptive.provider,'test')
    assert.equal(savedBot.runtime.slowModel.model,'think')

  } finally {
    await realtime1?.dispose()
    await realtime2?.dispose()
    api?.dispose()
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

test('Fast 委派策略按轮次或累计耗时触发，支持仅提醒与仅强制', () => {
  const bot = { runtime: { fastBudget: { prompt: '提醒交接' } } }
  const state = (round, seconds) => budgetState(bot, 100, round, 100 + seconds * 1000)
  assert.equal(state(1, 9).hint, '')
  assert.equal(state(2, 1).hint, '提醒交接')
  assert.equal(state(1, 10).hint, '提醒交接')
  assert.equal(state(3, 1).last, true)
  assert.equal(state(1, 30).remaining, 0)
  bot.runtime.fastBudget.mode = 'force'
  assert.equal(state(2, 15).hint, '')
  assert.equal(state(3, 0).last, true)
  bot.runtime.fastBudget.mode = 'auto'
  assert.equal(state(4, 31).remaining, Infinity)
  assert.equal(state(4, 31).last, false)
  assert.equal(state(4, 31).hint, '提醒交接')
  const normalized = normalizeFastBudget({ maxRounds: 1, warnRound: 4, maxSeconds: -1, mode: 'invalid' })
  assert.equal(normalized.warnRound, 1)
  assert.equal(normalized.maxSeconds, 30)
  assert.equal(normalized.mode, 'gradual')
})

test('Fast 超时后忽略不响应取消的模型迟到文本和工具调用', async () => {
  let late, visible = ''
  const result = await runBudgetedBeat(({ signal, onTextDelta }) => new Promise(resolve => {
    late = () => {
      assert.equal(signal.aborted, true)
      onTextDelta('迟到文本')
      resolve({ toolCalls: [{ name: 'fast_memory_write' }] })
    }
  }), {
    bot: { runtime: { fastBudget: { maxSeconds: 1 } } }, startedAt: Date.now() - 950,
    onTextDelta: text => { visible += text },
  })
  late()
  assert.equal(result.toolCalls[0].name, 'fast_delegate')
  assert.match(visible, /转交/)
  assert.doesNotMatch(visible, /迟到/)
})

test('Fast 在途工具不阻塞输入，超时后交接已有结果和未执行提案', async () => {
  const eventBus = createRealtimeEventBus()
  const conversationId = 'timer'
  let release, handoff, writes = 0, responsive = false
  const memory = { async writeBot() { writes++ } }
  const env = { conversationId, memory, store: { listBots: () => new Promise(resolve => { release = resolve }) } }
  const scheduler = createFastScheduler({
    eventBus, env, current: () => true, recentToolFacts: [],
    policy: { async runSlowThinking(args) { handoff = args; return { reply: '完成' } } },
  })
  eventBus.subscribe(conversationId, e => { if (e.event_type === EVENT_TYPES.USER_MESSAGE) responsive = true })
  const startedAt = Date.now() - 850
  scheduler({ bot: { id: 'b', runtime: { fastBudget: { maxSeconds: 1 } } }, epoch: 1, startedAt,
    toolCalls: [{ name: 'fast_bot_list', args: {} }, { name: 'fast_memory_write', args: { title: '未执行' } }] })
  await waitFor(() => release)
  eventBus.publish(createEventEnvelope({ conversationId, eventType: EVENT_TYPES.USER_MESSAGE }))
  await waitFor(() => responsive)
  await new Promise(resolve => setTimeout(resolve, Math.max(0, startedAt + 1010 - Date.now())))
  release([])
  await eventBus.flush(conversationId)
  assert.equal(handoff.stepRecords.length, 1)
  assert.equal(handoff.stepRecords[0].name, 'fast_bot_list')
  assert.equal(handoff.pending[0].name, 'fast_memory_write')
  assert.equal(writes, 0)
  eventBus.dispose()
})

for (const roomMode of [false, true]) {
  test((roomMode ? '群聊' : '私聊') + '渐进委派保留原文和工具结果，慢模型接管后不重复写入', async () => {
    const dir = await makeTempDir()
    let realtime
    try {
      const host = createMockDshHost({ workspaceDir: dir })
      const store = new BotsStore({ dir })
      const memory = createMemoryStore({ dir: join(dir, 'memory') })
      const service = createService({ ctx: host.ctx, store, memory, storageDir: dir })
      const messages = []
      service.setRoomService({ postProactiveBotMessage: async (_, msg) => messages.push(msg.text) })
      const calls = []
      const write = { type: 'tool-call', name: 'fast_memory_write', args: { scope: 'bot', title: '测试偏好', content: '短回复' } }
      async function* llmStream(req) {
        calls.push(req)
        if (calls.length === 1) yield write
        else if (calls.length === 2) yield { type: 'tool-call', name: 'fast_delegate', args: { note: '待判断' } }
        else yield { type: 'text-delta', text: '慢模型已核对' }
      }
      realtime = createRealtimeRuntime({ ctx: host.ctx, store, service, memory, storageDir: dir, llmStream })
      service.setRealtimeRuntime(realtime)
      const bot = await store.createBot({ name: '预算测试', workspaceId: 'ws-main', runtime: {
        kind: 'realtime', fastModel: { provider: 'p', model: 'fast' }, slowModel: { provider: 'p', model: 'slow' },
        fastBudget: { mode: 'gradual', maxRounds: 2, warnRound: 2, prompt: '复杂时交接' },
      } })
      assert.equal((await store.getBot(bot.id)).runtime.fastBudget.maxRounds, 2)
      const prompt = '帮我记住偏好并分析原因'
      let id
      if (roomMode) {
        id = (await realtime.runRoomTurn({ room: { id: 'test', workspaceId: 'ws-main' }, bot, prompt })).sessionId
      } else {
        id = (await service.openBotChat(bot.id)).sessionId
        realtime.getAgent(id).followup(prompt)
      }
      await realtime.flush(id)
      assert.deepEqual(calls.map(c => c.model), ['fast', 'fast', 'slow'])
      assert.deepEqual(calls[1].tools.map(t => t.name), ['fast_delegate', 'fast_attention'])
      assert.equal(calls[2].tools, undefined)
      assert.match(JSON.stringify(calls[1].messages[0]), /复杂时交接/)
      assert.match(JSON.stringify(calls[2].messages), /帮我记住偏好并分析原因/)
      assert.match(JSON.stringify(calls[2].messages), /已写入个人长期记忆/)
      assert.match(JSON.stringify(calls[2].messages), /待判断/)
      assert.equal((await store.listTasks()).length, 0)
      assert.equal((JSON.stringify(calls[2].messages).match(/已写入个人长期记忆/g) || []).length, 1)
      if (roomMode) assert.deepEqual(messages, ['慢模型已核对'])
      else assert.equal(realtime.contextManager.getConversationSnapshot(id).recentTurns.at(-1).text, '慢模型已核对')
    } finally {
      await realtime?.dispose()
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
    }
  })
}

test('单轮模式直接交接，新消息打断慢推理，旧请求不能启动工具', async () => {
  const dir = await makeTempDir()
  let realtime
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const store = new BotsStore({ dir })
    const service = createService({ ctx: host.ctx, store, storageDir: dir })
    const models = []
    let slowSignal
    async function* llmStream(req) {
      models.push(req.model)
      if (models.length === 1) {
        yield { type: 'tool-call', name: 'fast_bot_list', args: {} }
      } else if (req.model === 'slow') {
        slowSignal = req.signal
        await new Promise(resolve => req.signal.addEventListener('abort', resolve, { once: true }))
        yield { type: 'tool-call', name: 'fast_task_submit', args: { title: '迟到的派单' } }
      } else {
        yield { type: 'text-delta', text: '已收到新要求' }
      }
    }
    realtime = createRealtimeRuntime({ ctx: host.ctx, store, service, storageDir: dir, llmStream })
    service.setRealtimeRuntime(realtime)
    const bot = await store.createBot({ name: '单轮测试', workspaceId: 'ws-main', runtime: {
      kind: 'realtime', fastModel: { provider: 'p', model: 'fast' }, slowModel: { provider: 'p', model: 'slow' },
      fastBudget: { mode: 'force', maxRounds: 1 },
    } })
    const { sessionId } = await service.openBotChat(bot.id)
    const agent = realtime.getAgent(sessionId)
    agent.followup('请查看现有的机器人')
    await waitFor(() => slowSignal)
    agent.followup('只需要看名称')
    await realtime.flush(sessionId)
    assert.equal(slowSignal.aborted, true)
    assert.deepEqual(models, ['fast', 'slow', 'fast'])
    assert.equal((await store.listTasks()).length, 0)
    assert.equal(realtime.contextManager.getConversationSnapshot(sessionId).recentTurns.at(-1).text, '已收到新要求')
  } finally {
    await realtime?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

test('DSH 0.2 的持久化接口可创建和恢复私聊，历史回复携带模型来源', async () => {
  const dir = await makeTempDir()
  let realtime
  try {
    const host = createMockDshHost({ workspaceDir: dir })
    const { ctx, storedSessions } = host
    const get = ctx.get
    const persistence = {
      async create(header) {
        storedSessions.set(header.id, { header, events: [] })
        return { flush() {}, close() {} }
      },
      async open(id, mode) {
        assert.equal(mode, 'write')
        const { header, events } = storedSessions.get(id)
        return { header, read: () => ({ events: [...events] }), flush() {}, close() {} }
      },
    }
    ctx.get = key => key === 'sessionData' ? null : key === 'sessionPersistence' ? persistence : get(key)
    ctx.get('sessions').prepare = (id, { meta, seed = [] }) => {
      assert.equal(typeof id, 'string')
      const session = createLocalEventSession(id, meta, (_, event) => storedSessions.get(id).events.push(event))
      session.events.push(...seed)
      return session
    }
    const store = new BotsStore({ dir })
    const service = createService({ ctx, store, storageDir: dir })
    const requests = []
    const start = () => {
      realtime = createRealtimeRuntime({ ctx, store, service, storageDir: dir, llmStream: async function* (req) {
        requests.push(req)
        yield { type: 'text-delta', text: '上次的答案' }
      } })
      service.setRealtimeRuntime(realtime)
    }
    start()
    const bot = await store.createBot({ name: 'legacy', workspaceId: 'ws-main', runtime: {
      kind: 'realtime', fastModel: { provider: 'fixture', model: 'fast' },
    } })
    const { sessionId } = await service.openBotChat(bot.id)
    realtime.getAgent(sessionId).followup('上次的问题')
    await realtime.flush(sessionId)
    await realtime.dispose()
    start()
    await realtime.restore()
    realtime.getAgent(sessionId).followup('继续')
    await realtime.flush(sessionId)
    const messages = requests.at(-1).messages
    assert.ok(messages.some(m => m.role === 'user' && m.content[0].text === '上次的问题'))
    const assistant = messages.find(m => m.role === 'assistant')
    assert.equal(assistant.content[0].text, '上次的答案')
    assert.deepEqual(assistant.source, { kind: 'model', provider: 'fixture', model: 'fast' })
    assert.equal(storedSessions.get(sessionId).events.filter(e => e.type === 'assistant/message').length, 2)
  } finally {
    await realtime?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

test('原生思考必须有工具拦截，使用慢模型并在用户打断时停止子会话', async () => {
  let guard, unmount, activation, finish
  const parent = { session: { header: { cwd: '/work' } } }
  const services = {
    agents: { get: () => parent },
    tools: { guard(fn) { guard = fn; return () => { guard = null } } },
    subagents: {
      getProvider: name => name === 'spawn',
      startActivation(options) {
        activation = options
        const result = new Promise(resolve => { finish = resolve })
        return { childId: options.childId, result, dispose() { finish({ stopReason: 'cancelled' }) } }
      },
    },
  }
  const ctx = { get: key => services[key], effect(setup) { unmount = setup() } }
  const adapter = createThinkingAdapter({ ctx })
  const controller = new AbortController()
  const args = { conversationId: 'main', signal: controller.signal, route: { provider: 'p', model: 'slow' }, prompt: '分析' }
  assert.equal(await adapter.run(args), null)
  adapter.mount(ctx)
  const first = adapter.run(args)
  assert.equal(activation.request.parent, parent)
  assert.deepEqual(activation.request.agentOptions, args.route)
  assert.match(guard({ agent: { id: activation.childId } }), /只用于分析/)
  assert.equal(guard({ agent: { id: 'main' } }), undefined)
  finish({ stopReason: 'completed', output: [{ type: 'text', text: '结论' }] })
  assert.equal((await first).reply, '结论')
  const second = adapter.run(args)
  controller.abort()
  await assert.rejects(second, { name: 'AbortError' })
  unmount()
  assert.equal(guard, null)
  assert.equal(await adapter.run(args), null)
})

test('更改实时策略保留私聊，正式任务走原生审批并通过事件回收轮次', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({ workspaceDir: dir })
  const { ctx } = host
  delete ctx.get('sessionController').state
  const permissions = []
  ctx.get('permissionPresets').set = (session, preset) => permissions.push(preset)
  const store = new BotsStore({ dir })
  const service = createService({ ctx, store, storageDir: dir, log: () => {} })
  const realtime = createRealtimeRuntime({ ctx, store, service, storageDir: dir,
    llmStream: async function* () { yield { type: 'text-delta', text: '收到' } },
  })
  service.setRealtimeRuntime(realtime)
  try {
    await store.setTaskPermission('workspace-write')
    const bot = await store.createBot({ name: '审批测试', workspaceId: 'ws-main', runtime: { kind: 'realtime' } })
    const { sessionId } = await service.openBotChat(bot.id)
    await store.updateBot(bot.id, { runtime: { ...bot.runtime, slowExecution: 'subagent' } })
    assert.equal((await service.openBotChat(bot.id)).sessionId, sessionId)
    const sub = await realtime.coordinator.submitSlowTask({
      conversationId: sessionId, bot, workspaceId: 'ws-main', title: '测试查询', brief: '读取列表',
    })
    assert.equal(sub.ok, true)
    assert.ok(permissions.length && permissions.every(p => p === 'workspace-write'))
    const session = host.liveAgents.get(sub.sessionId).session
    const received = text => realtime.contextManager.getConversationSnapshot(sessionId).recentTurns.some(t => t.text.includes(text))
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', { callId: 'call', name: 'task_list', arguments: '{}' })
    session.append('approval/asked', { id: 'a', callId: 'call', toolName: 'task_list' })
    const query = { taskId: sub.task.id, sessionId: sub.sessionId, roundId: sub.roundId, conversationId: sessionId, callId: 'call' }
    const inspect = patch => realtime.slowBridge.approvalDetail({ ...query, ...patch })
    assert.deepEqual(inspect(), { requestId: 'a', tool: 'task_list', args: '{}' })
    for (const key of Object.keys(query)) assert.equal(inspect({ [key]: 'wrong' }), null)
    await waitFor(() => received('正在申请使用 task_list'))
    session.append('approval/decided', { id: 'a', outcome: 'rejected' })
    await waitFor(() => received('未获本次操作授权'))
    assert.equal(inspect(), null)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitFor(async () => !(await store.getTask(sub.task.id)).activeRoundId)
    assert.equal((await store.getTask(sub.task.id)).status, 'blocked')
    await realtime.flush(sessionId)
  } finally {
    await service.dispose()
    await realtime.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('同轮明确派单优先于分析，独立任务并发启动、去重、逐项回报失败', async () => {
  const conversationId = 'parallel'
  const eventBus = createRealtimeEventBus()
  const started = []
  let release, result, analyses = 0
  const coordinator = {
    async submitSlowTask({ title }) {
      started.push(title)
      if (title === '甲') {
        await new Promise(resolve => { release = resolve })
        return { ok: true, task: { id: 'T-0001', title } }
      }
      return { ok: false, error: '工作区不可用' }
    },
  }
  const scheduler = createFastScheduler({
    eventBus, env: { conversationId, coordinator }, current: () => true, recentToolFacts: [],
    policy: { async runSlowThinking() { analyses++ } },
  })
  eventBus.subscribe(conversationId, envelope => { result = envelope.payload })
  const job = title => ({ name: 'fast_task_submit', args: { title, brief: '独立执行' + title } })
  try {
    scheduler({ bot: { runtime: { fastBudget: { maxRounds: 2 } } }, epoch: 1, hop: 2,
      triggerUserText: '先分析再实施，甲乙分别执行',
      toolCalls: userCommands([job('甲'), { name: 'fast_delegate', args: {} }, job('乙'), job('甲')]) })
    await waitFor(() => started.length >= 2)
    assert.deepEqual(started, ['甲', '乙'])
    release()
    await eventBus.flush(conversationId)
    assert.equal(analyses, 0)
    assert.equal(result.stepRecords.length, 2)
    assert.deepEqual(result.stepRecords.map(r => r.taskIds || []), [['T-0001'], []])
    assert.match(result.finalResult.reply, /T-0001「甲」.*乙.*工作区不可用/s)
  } finally {
    release?.()
    eventBus.dispose()
  }
})

test('仅讨论时拒绝误派单，后台分析即使返回工具调用也不执行', async () => {
  const dir = await makeTempDir()
  const { ctx } = createMockDshHost({ workspaceDir: dir })
  const store = new BotsStore({ dir })
  const service = createService({ ctx, store, storageDir: dir, log: () => {} })
  const calls = []
  const realtime = createRealtimeRuntime({ ctx, store, service, storageDir: dir, llmStream: async function* (req) {
    calls.push(req)
    if (req.model === 'fast') { yield {type:'tool-call',name:'fast_delegate',args:{}}; return }
    yield { type: 'tool-call', name: 'fast_task_submit', args: { title: '误派单', brief: '跑测试' } }
  } })
  service.setRealtimeRuntime(realtime)
  try {
    const bot = await store.createBot({ name: '分流测试', workspaceId: 'ws-main', runtime: {
      kind: 'realtime', fastModel: { provider: 'p', model: 'fast' }, slowModel: { provider: 'p', model: 'slow' },
    } })
    const { sessionId } = await service.openBotChat(bot.id)
    realtime.getAgent(sessionId).followup('只讨论如何跑测试，不要执行')
    await realtime.flush(sessionId)
    assert.deepEqual(calls.map(c => c.model), ['fast', 'slow'])
    assert.equal(calls[1].tools, undefined)
    assert.match(realtime.contextManager.getConversationSnapshot(sessionId).recentTurns.at(-1).text, /未执行/)
    assert.equal((await store.listTasks()).length, 0)
  } finally {
    await service.dispose()
    await realtime.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('临时查询只向会话提供依赖名，跳过硬链接和脚本', async t => {
  const dir = await makeTempDir()
  t.after(() => rm(dir, { recursive:true, force:true }))
  const pkg = join(dir, 'package.json')
  fs.writeFileSync(pkg, JSON.stringify({
    dependencies: { 'solid-js': 'private-registry' }, scripts: { build: 'not-for-chat' },
  }))
  fs.writeFileSync(join(dir, 'outside'), 'unrelated')
  fs.linkSync(join(dir, 'outside'), join(dir, 'requirements.txt'))
  const paths = []
  const ctx = { get: () => ({ async read(scope, file) {
    assert.deepEqual(scope, { sessionId: 'rt-a', workspaceRoot: dir })
    paths.push(file)
    return { absolutePath: pkg, eof: true, text: fs.readFileSync(pkg, 'utf8') }
  } }) }
  const info = await projectInfo(ctx, { session: { id:'rt-a', header:{ cwd:dir } } })
  assert.deepEqual(paths, ['package.json'])
  assert.match(info, /package.json.*solid-js/)
  assert.doesNotMatch(info, /not-for-chat|private-registry|unrelated/)
})

test('直接分流深度讨论和指定任务反馈，批量派单缺项时整批停止', () => {
  const deep = matchDeterministicRule('只讨论可行性，逐项比较两种方式。')
  assert.equal(deep.toolCalls[0].name, 'fast_delegate')
  const active = ['T-0001','T-0002'].map(id => ({ id, status: 'in_progress' }))
  const steer = matchDeterministicRule('给 T-0002 补充一个要求，保留旧版接口。', active)
  assert.deepEqual(steer.toolCalls[0].args, { task_id: 'T-0002', note: '保留旧版接口。' })
  assert.equal(matchDeterministicRule('停止', active).toolCalls.length, 0)
  const batch = jobs => routeToolCalls('分开做，修复和测试', [{ id:'b', name:'fast_task_batch', args:{ jobs } }])
  const job = { title:'甲', brief:'修复' }
  assert.deepEqual(batch([job, { title:'乙', brief:'测试' }]).map(t => t.args.title), ['修复','测试'])
  assert.equal(batch([job, { brief:'执行测试' }]).every(t => t.name === 'fast_task_submit'), true)
  assert.equal(batch([job, { title:'乙' }]).some(t => t.name === 'fast_task_submit'), false)
})

test('连续输入只消费一次，明确插话先回答，原分析随后返回', async () => {
  const dir = await makeTempDir()
  const { ctx } = createMockDshHost({ workspaceDir: dir })
  const store = new BotsStore({ dir })
  const service = createService({ ctx, store, storageDir: dir, log: () => {} })
  let release, slowSignal
  const prompts = []
  const realtime = createRealtimeRuntime({ ctx, store, service, storageDir: dir, llmStream: async function* (req) {
    if (req.model === 'slow') {
      slowSignal = req.signal
      await new Promise(resolve => { release = resolve })
      yield { type: 'text-delta', text: '乙更合适。' }
    } else {
      prompts.push(req.messages.at(-1).content[0].text)
      yield { type: 'text-delta', text: '17' }
    }
  } })
  service.setRealtimeRuntime(realtime)
  try {
    const bot = await store.createBot({ name: '连续性', workspaceId: 'ws-main', runtime: {
      kind:'realtime', fastModel:{ provider:'p',model:'fast' }, slowModel:{ provider:'p',model:'slow' },
    } })
    const { sessionId } = await service.openBotChat(bot.id)
    const agent = realtime.getAgent(sessionId)
    agent.followup('只讨论方案，深入比较甲乙')
    await waitFor(() => release)
    agent.followup('顺便问一句，8 加 9 是多少？')
    const turns = () => realtime.contextManager.getConversationSnapshot(sessionId).recentTurns
    await waitFor(() => turns().at(-1).text === '17')
    assert.equal(slowSignal.aborted, false)
    release()
    await realtime.flush(sessionId)
    assert.equal(turns().at(-1).text, '回到刚才的问题，乙更合适。')
    agent.followup('第一条')
    agent.followup('第二条')
    await realtime.flush(sessionId)
    assert.equal(turns().filter(t => t.role === 'user' && t.text.includes('第二条')).length, 1)
    assert.equal(prompts.filter(t => t.includes('第二条')).length, 1)
  } finally {
    release?.()
    await service.dispose()
    await realtime.dispose()
    await rm(dir, { recursive:true, force:true })
  }
})

test('并行执行方不能串单，交回要有证据，失败时不写评论', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({ workspaceDir: dir })
  const { ctx } = host
  const store = new BotsStore({ dir })
  const service = createService({ ctx, store, storageDir: dir, log: () => {} })
  const realtime = createRealtimeRuntime({ ctx, store, service, storageDir: dir })
  service.setRealtimeRuntime(realtime)
  const unregister = registerTools({ ctx, store, service })
  try {
    const bot = await store.createBot({ name:'验证', workspaceId:'ws-main', runtime:{ kind:'realtime' } })
    const { sessionId } = await service.openBotChat(bot.id)
    const [a,b] = await Promise.all(['甲','乙'].map(title => realtime.coordinator.submitSlowTask({
      conversationId:sessionId, bot, title, brief:title, workspaceId:'ws-main',
    })))
    const exec = { agent:host.liveAgents.get(a.sessionId) }
    const args = { task_id:b.task.id, summary:'甲报告', evidence:'甲已读回', question:'确认吗', reason:'暂无' }
    for (const name of ['task_complete','task_block','task_ask_user']) {
      assert.match(await host.registeredTools.get(name).execute(args, exec), /任务号不匹配/)
    }
    assert.equal((await store.getTask(b.task.id)).activeRoundId, b.roundId)
    assert.equal((await store.getTask(b.task.id)).comments.length, 0)
    const complete = host.registeredTools.get('task_complete')
    assert.match(await complete.execute({ ...args, task_id:a.task.id, evidence:'' }, exec), /未交回/)
    assert.equal((await store.getTask(a.task.id)).comments.length, 0)
    await complete.execute({ ...args, task_id:a.task.id }, exec)
    await realtime.flush(sessionId)
    const task = await store.getTask(a.task.id)
    assert.equal(task.status, 'in_review')
    assert.equal(task.comments.length, 1)
    assert.match(task.result, /甲已读回/)
  } finally {
    unregister?.()
    await service.dispose()
    await realtime.dispose()
    await rm(dir, { recursive:true, force:true })
  }
})

test('快慢强度隔离，临时分析不取得原生工具，明确讨论不允许执行', async () => {
  const calls = []
  const policy = createInteractionPolicy({
    contextManager: { activeTasksForConversation: async () => [], formatActiveTasksSnapshot: async () => '', getConversationSnapshot: () => null },
    ctx: { get: key => key === 'agentDefaultModel' ? { currentSelection: () => ({ provider:'p', model:'default', reasoningEffort:'high' }) } : null },
    llmStream: async function* (req) {
      calls.push(req)
      yield { type:'text-delta', text:'已回答' }
    },
  })
  const bot = { runtime:{ kind:'realtime', fastModel:{ provider:'p', model:'f', reasoningEffort:'off' }, slowModel:{ reasoningEffort:'medium' } } }
  const request = { bot, conversationId:'demo', hostSchemas:[{ name:'read' }], signal:new AbortController().signal }
  await policy.runUserBeat({ ...request, userText:'帮我读一下 README' })
  await policy.runSlowThinking({ ...request, triggerUserText:'比较两个方案', pending:[], stepRecords:[] })
  await policy.runUserBeat({ ...request, userText:'只讨论思路' })
  await policy.runUserBeat({ ...request, userText:'看看目录', conversationId:'room:shared' })
  assert.deepEqual(calls.map(r => [r.model,r.reasoningEffort]), [['f','off'],['default','medium'],['f','off'],['f','off']])
  assert.deepEqual(calls.map(r => !!r.tools?.some(t => t.name === 'read')), [true,false,false,false])
  assert.equal(calls[1].tools, undefined)
})

test('实时 Fast 在 chat 默认值和旧轻量会话中挂载 standard，保留自定义预设与会话权限',async t=>{
  const dir=await makeTempDir()
  const mounted=[]
  const presets={defaultId:'chat',list:async()=>[{id:'chat'},{id:'standard'},{id:'custom'}],
    presetForSession:s=>s.recorded,
    async mount(scope,id){mounted.push(id);scope.id=id;return {id}}}
  const ctx={get:k=>k==='agentPresets'?presets:null}
  const service=createService({ctx,store:new BotsStore({dir}),storageDir:dir,log:()=>{}})
  t.after(async()=>{await service.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3})})
  for(const recorded of [undefined,'chat','minimal','coding','custom']){
    const registry={getAll:agent=>(agent.ctx.id==='chat'?['web_search','web_fetch']:
      ['pwsh','read','aif_manifest','mcp__test__read','bot_create','task_dispatch','call_deferred_tool']).map(name=>({name})),
      execute:async()=>assert.fail('查询工具不能执行它们')}
    const agent={ctx:{get:()=>registry},session:{recorded,append:()=>assert.fail('不重写旧会话')}}
    const tools=await mountHostTools(ctx,agent,service,e=>assert.fail(e))
    assert.deepEqual(tools.schemas().map(t=>t.name),['pwsh','read','aif_manifest','mcp__test__read'])
    assert.equal(tools.preset,recorded==='custom'?'custom':'standard')
  }
  assert.deepEqual(mounted,['standard','standard','standard','standard','custom'])
})

test('原生工具使用当前会话预设和执行入口，工具撤销、拒绝、异常均不绕过', async () => {
  const calls = []
  let visible = true
  const registry = {
    wireSchemas: agent => ({ schemas: visible ? [{ name:'read' }, { name:'task_complete' }] : [] }),
    async execute(exec) {
      calls.push(exec)
      if (exec.arguments.deny) return { isError:true, content:[{type:'text',text:'审批已拒绝'}] }
      return { content:[{type:'text',text:'project-a'}] }
    },
  }
  const agent = { ctx:{ get: () => registry }, session:{ header:{ agentPreset:'restricted' } } }
  const ctx = { get: k => k === 'agentPresets' ? { async mount(scope, id) {
    assert.equal(scope, agent.ctx)
    assert.equal(id, 'restricted')
  } } : null }
  const tools = await mountHostTools(ctx, agent, { WORKER_TOOLS:['task_complete'] }, e => assert.fail(e))
  assert.deepEqual(tools.schemas().map(t => t.name), ['read'])
  const signal = new AbortController().signal
  assert.equal(await tools.execute({name:'read',args:{}}, signal), 'project-a')
  assert.equal(calls[0].agent,agent)
  assert.equal(calls[0].signal,signal)
  await assert.rejects(tools.execute({name:'read',args:{deny:true}}, signal), /审批已拒绝/)
  visible = false
  await assert.rejects(tools.execute({name:'read',args:{}}, signal), /未提供/)
  assert.equal(calls.length,2)
})

test('当前 DSH 用 getAll 发现 AIF，按会话批量入口调用并保留权限拒绝', async () => {
  const agent={session:{header:{agentPreset:'standard'}}}
  const signal=new AbortController().signal
  const schema={name:'aif_manifest',description:'目录',parameters:{type:'object',properties:{}}}
  let visible=true, count=0
  const registry={
    getAll(scope){
      assert.equal(scope,agent)
      return visible ? [{...schema,execute:()=>assert.fail('不能直接执行定义')},{name:'bot_create'},{name:'fast_task_submit'}] : []
    },
    async execute(input){
      assert.equal(input.agent,agent)
      assert.equal(input.signal,signal)
      assert.equal(input.calls.length,1)
      const [call]=input.calls
      assert.equal(call.type,'tool-call')
      assert.ok(call.id)
      assert.equal(call.name,schema.name)
      assert.equal(call.arguments,'{}')
      const isError=++count>1
      return {results:[{result:{isError,content:[{type:'text',text:isError?'审批已拒绝':'已获取目录'}]}}]}
    }
  }
  agent.ctx={get:()=>registry}
  const ctx={get:key=>key==='agentPresets'?{mount:async(scope,id)=>assert.equal(id,'standard')}:null}
  const tools=await mountHostTools(ctx,agent,{},e=>assert.fail(e))
  assert.deepEqual(tools.schemas(),[schema])
  const call={name:schema.name,args:{}}
  assert.equal(await tools.execute(call,signal),'已获取目录')
  await assert.rejects(tools.execute(call,signal),/审批已拒绝/)
  visible=false
  await assert.rejects(tools.execute(call,signal),/未提供/)
  assert.equal(count,2)
})

test('原生工具中途查询进度、新增任务只保留已有结果，停止后不执行后续操作', async () => {
  const eventBus = createRealtimeEventBus()
  const conversationId = 'native'
  let epoch = 1, release, signal
  const events = [], ran = []
  eventBus.subscribe(conversationId, e => events.push(e.payload))
  const scheduler = createFastScheduler({
    eventBus, policy:{}, current: n => n === epoch, recentToolFacts:[],
    env:{ conversationId, hostTools:{ execute(tc, s) {
      ran.push(tc.name)
      signal = s
      return new Promise(resolve => { release = resolve })
    } } },
  })
  const schedule = () => scheduler({ epoch, bot:{runtime:{}}, triggerUserText:'读取文件', toolCalls:[
    { name:'read', native:true, args:{} }, { name:'write', native:true, args:{} },
  ] })
  schedule()
  await waitFor(() => release)
  scheduler.interrupt('给我看看现场', ++epoch)
  assert.equal(signal.aborted,false)
  assert.match(scheduler.work.resolve('看看现场',[]).reply,/read.*读取文件/)
  scheduler.interrupt('还有哪些等我处理？', ++epoch)
  assert.equal(signal.aborted,false)
  scheduler.interrupt('报表选第二个', ++epoch)
  assert.equal(signal.aborted,false)
  scheduler.interrupt('现在进度如何？', ++epoch)
  assert.match(scheduler.activity()[0], /read/)
  scheduler.interrupt('另外再帮我做个独立任务', ++epoch)
  assert.equal(signal.aborted,false)
  release('结果甲')
  await eventBus.flush(conversationId)
  assert.equal(events[0].summaryOnly,true)
  assert.equal(events[0].epoch,epoch)
  assert.deepEqual(ran,['read'])
  release = null
  schedule()
  await waitFor(() => release)
  scheduler.interrupt('停止', ++epoch)
  assert.equal(signal.aborted,true)
  assert.equal(scheduler.takeInterruption(epoch).tool,'read')
  await eventBus.flush(conversationId)
  release('迟到结果')
  assert.equal(events.length,1)
  assert.deepEqual(ran,['read','read'])
  eventBus.dispose()
})

test('多项反馈消歧、共享约束原文和相同操作防重', () => {
  const tasks = ['A','B'].map((title,i) => ({ title,id:'T-000'+(i+1),status:'in_progress' }))
  assert.equal(matchDeterministicRule('补充一点，不改 API',tasks).toolCalls.length,0)
  assert.equal(matchDeterministicRule('补充一点，不改 API',tasks.slice(0,1)).toolCalls[0].args.task_id,'T-0001')
  assert.match(matchDeterministicRule('刚才那两项现在进展如何？',tasks).reply,/T-0001.*\nT-0002/)
  assert.deepEqual(matchDeterministicRule('刚才那两项现在进展如何？', tasks).taskIds, ['T-0001', 'T-0002'])
  assert.equal(matchDeterministicRule('看一下进度然后取消',tasks),null)
  const batch = briefs => routeToolCalls('分别修复 A，验证 B。两项都不要改数据库。',[
    {name:'fast_task_batch',args:{jobs:briefs.map(brief=>({brief}))}},
  ])
  const jobs = batch(['修复 A。(不要改数据库)','验证 B'])
  assert.equal(jobs.length,2)
  for (const job of jobs) assert.equal(job.args.brief.split('不要改数据库').length,2)
  assert.equal(batch(['修复 A','修复 A'])[0].name,'fast_invalid_batch')
  assert.equal(batch(['修复 A','检查 B'])[1].args.brief,'检查 B\n共同要求：不要改数据库')
  const write = { native:true, name:'write',args:{} }
  assert.equal(routeToolCalls('只讨论方案',[write])[0].name,'fast_delegate')
  assert.deepEqual(routeToolCalls('写文件',[write,jobs[0]]),[jobs[0]])
})

test('分析中途修正按原问题和新条件重新分析，停止分析不误取消正式任务', async () => {
  const policy = createInteractionPolicy({
    contextManager:{ activeTasksForConversation:async()=>[{id:'T-0029',status:'in_progress'}] },
  })
  const args = { bot:{ runtime:{ kind:'realtime' } }, conversationId:'c', interrupted:{ original:'比较甲乙' } }
  const revised = await policy.runUserBeat({ ...args, userText:'补充一点，预算不超过三千' })
  assert.equal(revised.toolCalls[0].name,'fast_delegate')
  assert.match(revised.toolCalls[0].args.note,/比较甲乙[\s\S]*三千/)
  const stop = await policy.runUserBeat({ ...args, userText:'停止' })
  assert.deepEqual(stop.toolCalls,[])
  assert.match(stop.reply,/停止刚才的分析.*仍在继续/)
})

test('原生工具拒绝后交给模型判断，不执行剩余调用；预算超时仍停止', async () => {
  for (const timeout of [false,true]) {
    const eventBus = createRealtimeEventBus()
    const conversationId = 'native-failure'
    const ran = [], events = []
    eventBus.subscribe(conversationId,e => events.push(e.payload))
    const scheduler = createFastScheduler({
      eventBus, current:()=>true, recentToolFacts:[], policy:{},
      env:{ conversationId, hostTools:{ async execute(tc) {
        ran.push(tc.name)
        if (timeout) return new Promise(()=>{})
        throw new Error('未授予权限')
      } } },
    })
    scheduler({ bot:{runtime:{fastBudget:{maxSeconds:1}}}, epoch:1, startedAt: Date.now() - 850,
      toolCalls:['read','write'].map(name=>({native:true,name,args:{}})) })
    await eventBus.flush(conversationId)
    assert.deepEqual(ran,['read'])
    assert.equal(events.length,1)
    if (timeout) assert.match(events[0].finalResult.reply,/超时/)
    else {
      assert.equal(events[0].finalResult,undefined)
      assert.equal(events[0].stepRecords[0].failed,true)
      assert.match(events[0].stepRecords[0].output,/未授予权限/)
    }
    assert.deepEqual(scheduler.activity(),[])
    eventBus.dispose()
  }
})

test('交付只收集本轮成功写入，优先使用原生 present，主会话重新核对访问范围', async () => {
  const cwd = join(tmpdir(), 'rt-demo')
  const session = createLocalEventSession('worker', { cwd })
  session.append('deliverables/presented', { files: [{ path: '上一轮.txt' }] })
  const round = { sessionId:session.id, startSeq:session.seq }
  const append = (callId, name, file_path, isError = false, path) => {
    session.append('tool/call',{ callId,name,arguments:JSON.stringify({ file_path, content:'test' }) })
    session.append('tool/result',{ message:{ source:{callId}, isError }, meta:{path} })
  }
  append('a','write','old.txt',false,join(cwd,'甲 报告.txt'))
  append('b','edit','甲 报告.txt')
  append('c','write','失败.txt',true)
  append('d','read','输入.txt')
  session.append('assistant/message',{ text:'交付 pretend.txt' })
  assert.deepEqual(roundFiles(session,round),[{path:join(cwd,'甲 报告.txt')}])
  assert.deepEqual(roundFiles(session,{...round,sessionId:'other'}),[])
  assert.deepEqual(roundFiles(session,{sessionId:session.id}),[])
  session.append('deliverables/presented',{files:[{path:'beta final.md',description:'乙交付'}]})
  const files = roundFiles(session,round)
  assert.deepEqual(files,[{path:join(cwd,'beta final.md'),description:'乙交付'}])
  const main = createLocalEventSession('main',{cwd})
  const calls = []
  const ctx = {get:()=>({stat:async(scope,path)=>{
    calls.push(scope.sessionId)
    if (path.endsWith('missing.md')) throw new Error('not found')
    return { absolutePath:path.endsWith('link') ? join(cwd,'other') : path }
  }})}
  const valid = await previewFiles(ctx,main,[...files,{path:join(cwd,'..','other.txt')},{path:join(cwd,'missing.md')},{path:join(cwd,'link')}])
  assert.deepEqual(valid,files)
  assert.deepEqual(calls,['main','main','main'])
  const outside={path:join(cwd,'..','桌面','任务 报告.docx')}
  const delivery={conversationId:main.id,deliveryRoundId:'round-42',deliverables:[outside]}
  const input=[outside,{path:join(cwd,'..','另一个文件.docx')}]
  assert.deepEqual(await previewFiles(ctx,main,input,delivery),[outside])
  for (const changed of [{conversationId:'other'},{deliveryRoundId:null},{status:'canceled'}])
    assert.deepEqual(await previewFiles(ctx,main,input,{...delivery,...changed}),[])
  const denied={get:()=>({stat:async()=>{throw Error('denied')}})}
  assert.deepEqual(await previewFiles(denied,main,input,delivery),[])
  const redirected={get:()=>({stat:async()=>({absolutePath:join(cwd,'other.docx')})})}
  assert.deepEqual(await previewFiles(redirected,main,input,delivery),[])
  assert.equal(checkEventFence({event_type:EVENT_TYPES.TASK_COMPLETED,task_id:'t',execution_id:'old',task_revision:1},
    {id:'t',deliveryRoundId:'new',status:'in_review'}).ok,false)
})

test('原生分析优先 fork 已结束的 Fast 对话，不把历史拼两次；空会话回退到 spawn', async () => {
  const calls = []
  const parent = {session:createLocalEventSession('main',{cwd:tmpdir()})}
  const services = {
    agents:{get:()=>parent},tools:{guard:()=>()=>{}},
    subagents:{
      getProvider:name => ({ inheritsParentContext:name==='fork' }),
      async startActivation(opts) {
        calls.push(opts)
        return {childId:opts.childId,result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'分析完成'}]})}
      },
    },
  }
  const ctx = {get:k=>services[k],effect(){}}
  const adapter = createThinkingAdapter({ctx})
  adapter.mount(ctx)
  const args = {conversationId:'main',signal:new AbortController().signal,route:{provider:'p',model:'slow',reasoningEffort:'high'},
    prompt:'当前交接',history:'历史摘录'}
  await adapter.run(args)
  assert.equal(calls[0].provider,'spawn')
  assert.match(calls[0].request.prompt[0].text,/历史摘录/)
  parent.session.append('turn/start',{turn:1})
  parent.session.append('turn/end',{turn:1})
  await adapter.run(args)
  assert.equal(calls[1].provider,'fork')
  assert.equal(calls[1].request.parent,parent)
  assert.equal(calls[1].request.agentPreset,undefined)
  assert.equal(calls[1].request.prompt[0].text,'当前交接')
  assert.deepEqual(calls[1].request.agentOptions,args.route)
})

test('文件回传和重新预览复用交付记录，路径不经 Fast 模型改写', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({ workspaceDir:dir })
  const {ctx} = host
  const oldGet = ctx.get
  ctx.get = (key,...rest)=>key==='workspaceFiles' ? {stat:async(scope,path)=>({absolutePath:path})} : oldGet(key,...rest)
  const store = new BotsStore({dir})
  const service = createService({ctx,store,storageDir:dir,log:()=>{}})
  let requests=0
  const realtime = createRealtimeRuntime({ctx,store,service,storageDir:dir,llmStream:async function*(req){
    if (supervisorRequest(req)) {yield silentSupervisor;return}
    requests++
    yield { type:'text-delta',text:'wrong-file.txt' }
  }})
  service.setRealtimeRuntime(realtime)
  const dispose = registerTools({ctx,store,service})
  try {
    const bot=await store.createBot({name:'交付',workspaceId:'ws-main',runtime:{kind:'realtime'}})
    const {sessionId}=await service.openBotChat(bot.id)
    const main=realtime.getAgent(sessionId)
    const sub=await realtime.coordinator.submitSlowTask({conversationId:sessionId,bot,title:'交付报告',brief:'生成报告',workspaceId:'ws-main'})
    const agent=host.liveAgents.get(sub.sessionId)
    const file={path:join(dir,'..','桌面','唯一 文件.docx'),description:'真实报告'}
    agent.session.append('deliverables/presented',{turn:1,callId:'present-a',files:[file]})
    await host.registeredTools.get('task_complete').execute({task_id:sub.task.id,summary:'报告完成',evidence:'已读回'}, {agent})
    await realtime.flush(sessionId)
    const cards=()=>main.session.snapshotEvents().filter(e=>e.type==='deliverables/presented')
    assert.deepEqual((await store.getTask(sub.task.id)).deliverables,[file])
    assert.deepEqual(cards().map(e=>e.data.files),[[file]])
    main.followup('重新预览 '+sub.task.id+' 的文件')
    await realtime.flush(sessionId)
    assert.deepEqual(cards().map(e=>e.data.files),[[file],[file]])
    assert.notEqual(cards()[0].data.turn,cards()[1].data.turn)
    const replies = main.session.snapshotEvents().filter(e => e.type === 'assistant/message')
    assert.deepEqual(replies.map(e => e.data.dshBotsTaskIds), [[sub.task.id], [sub.task.id]])
    assert.deepEqual(replies.map(e => e.data.turn), cards().map(e => e.data.turn))
    assert.match(replies[0].data.message.content[0].text,/报告完成[\s\S]*验证 · 已读回/)
    assert.doesNotMatch(replies[1].data.message.content[0].text,/报告完成/)
    for(const text of ['再展示一下刚才生成的文档','预览 '+sub.task.id+' 的 Word 文档']){
      main.followup(text)
      await realtime.flush(sessionId)
    }
    assert.deepEqual(cards().map(e=>e.data.files),[[file],[file],[file],[file]])
    assert.equal(requests,0)
  } finally {
    dispose?.()
    await service.dispose()
    await realtime.dispose()
    await rm(dir,{recursive:true,force:true})
  }
})

test('并行分析独立接受修正、停止和提问，过期结果不回流，结论仅按明确指令转任务一次', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({ workspaceDir: dir })
  const store = new BotsStore({ dir })
  const service = createService({ ctx: host.ctx, store, storageDir: dir })
  const pending = []
  const fast = []
  const realtime = createRealtimeRuntime({
    ctx: host.ctx, store, service, storageDir: dir,
    llmStream: async function* (req) {
      if (req.model === 'slow') {
        const text = req.messages.at(-1).content[0].text
        const answer = await new Promise(resolve => pending.push({ signal: req.signal, text, resolve }))
        yield { type: 'text-delta', text: answer }
        return
      }
      fast.push(req)
      if (req.messages.at(-1).content[0].text.includes('带宽')) {
        yield { type:'tool-call', name:'fast_refine_analysis', args:{ number:1 } }
      } else yield { type:'text-delta', text:'17' }
    },
  })
  service.setRealtimeRuntime(realtime)
  try {
    const bot = await store.createBot({ name:'分析助手', workspaceId:'ws-main', runtime:{
      kind:'realtime', fastModel:{provider:'p', model:'fast'}, slowModel:{provider:'p', model:'slow'},
    } })
    const { sessionId } = await service.openBotChat(bot.id)
    const agent = realtime.getAgent(sessionId)
    const rows = () => realtime.activeWork()[sessionId] || []
    const replies = () => realtime.contextManager.getConversationSnapshot(sessionId).recentTurns.filter(t => t.role === 'assistant').map(t => t.text)
    const send = async text => {
      const count = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').length
      agent.followup(text)
      await waitFor(() => agent.session.snapshotEvents().filter(e => e.type === 'turn/end').length > count)
    }
    await send('只讨论方案，深入比较主备策略')
    await waitFor(() => pending.length === 1)
    await send('只讨论方案，深入比较存储费用')
    await waitFor(() => pending.length === 2)
    const [one, two] = rows()
    assert.equal(one.origin.turn, 1)
    assert.equal(two.origin.turn, 2)
    assert.deepEqual(rows().map(t => t.number), [1,2])
    await send('八加九等于几？')
    assert.equal(replies().at(-1), '17')
    await send('进展如何了')
    assert.match(replies().at(-1), /分析 1.*主备[\s\S]*分析 2.*存储/)
    await send('补充一点，考虑成本')
    assert.match(replies().at(-1), /哪一项/)
    assert.ok(pending.every(t => !t.signal.aborted))
    await send('给第一个分析补充，恢复时间优先')
    await waitFor(() => pending.length === 3)
    assert.equal(pending[0].signal.aborted, true)
    assert.equal(pending[1].signal.aborted, false)
    assert.equal(agent.stopAnalysis(one.id, one.revision), false)
    assert.equal(rows()[0].revision, 2)
    await send('主备那边还得算带宽')
    await waitFor(() => pending.length === 4)
    assert.ok(fast.at(-1).tools.find(t => t.name === 'fast_refine_analysis'))
    assert.match(pending[3].text, /主备策略[\s\S]*恢复时间优先[\s\S]*带宽/)
    assert.equal(rows()[0].revision, 3)
    assert.deepEqual(rows()[0].origin,one.origin)
    assert.match(pending[3].text,/原始锚点.*turn.*1/)
    assert.equal(agent.stopAnalysis(two.id, two.revision), true)
    assert.equal(pending[1].signal.aborted, true)
    assert.equal(pending[3].signal.aborted, false)
    pending[3].resolve('选方案乙，先验证切换。')
    await realtime.flush(sessionId)
    assert.deepEqual(rows(), [])
    assert.match(replies().at(-1), /分析 1.*选方案乙/)
    for (const call of pending.slice(0,3)) call.resolve('废弃的结论')
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!replies().some(text => text.includes('废弃')))
    await send('按分析 2 的方案执行')
    assert.equal((await store.listTasks()).length, 0)
    await send('就按分析 1 的方案执行')
    await realtime.flush(sessionId)
    await send('按分析 1 实施')
    await realtime.flush(sessionId)
    const tasks = await store.listTasks()
    assert.equal(tasks.length, 1)
    assert.match(tasks[0].brief, /主备策略[\s\S]*恢复时间优先[\s\S]*带宽[\s\S]*选方案乙/)
    assert.doesNotMatch(tasks[0].brief, /存储费用/)
    assert.match(replies().at(-1), /没有重复派发/)
  } finally {
    for (const call of pending) call.resolve('结束')
    await service.dispose()
    await realtime.dispose()
    await rm(dir, { recursive:true, force:true })
  }
})

test('分析修订等待用户消歧，按选择更新，完成后紧邻的实施指令能复用结论', async () => {
  const eventBus = createRealtimeEventBus()
  const conversationId = 'choose'
  const changes = []
  const pending = []
  const replies = []
  const turns = []
  const scheduler = createFastScheduler({
    eventBus, current: () => true, recentToolFacts: [],
    env: { conversationId, onWorkChange: rows => changes.push(rows),
      contextManager: { getConversationSnapshot: () => ({ recentTurns: turns }) } },
    policy: { runSlowThinking: args => new Promise(resolve => pending.push({ ...args, resolve })) },
  })
  const work = scheduler.work
  eventBus.subscribe(conversationId, ({ payload }) => {
    if (work.accept(payload.analysis)) replies.push(payload.finalResult.reply)
  })
  try {
    for (const name of ['甲','乙']) work.start({ triggerUserText:name, stepRecords:[], epoch:1 })
    await waitFor(() => pending.length === 2)
    assert.match(work.resolve('补充一点，保留原接口', []).reply, /哪一项/)
    assert.match(work.resolve('第二个', []).reply, /重新分析.*乙/)
    await waitFor(() => pending.length === 3)
    assert.deepEqual(pending[2].adjustments, ['补充一点，保留原接口'])
    assert.equal(pending[0].signal.aborted, false)
    assert.equal(pending[1].signal.aborted, true)
    assert.match(work.resolve('停止', []).reply, /哪一项/)
    assert.match(work.resolve('分析 1', []).reply, /已停止分析 1/)
    assert.equal(pending[0].signal.aborted, true)
    assert.equal(pending[2].signal.aborted, false)
    pending[2].resolve({ reply:'兼容原接口', analysisComplete:true })
    await eventBus.flush(conversationId)
    assert.equal(replies.length, 1)
    assert.deepEqual(changes.at(-1), [])
    const extra = '补充一点，客户端不升级'
    turns.push({ role:'assistant', text:replies[0] }, { role:'user', text:extra })
    const task = { id:'T-0088', status:'in_progress',title:'无关的任务' }
    assert.match(work.resolve(extra, [task]).reply,/哪一项/)
    turns.push({role:'assistant',text:'哪一项？'}, {role:'user',text:'第一个'})
    assert.match(work.resolve('第一个',[task]).reply,/重新分析.*乙/)
    await waitFor(() => pending.length === 4)
    assert.deepEqual(pending[3].adjustments,['补充一点，保留原接口',extra])
    assert.equal(pending[3].previousAnswer,'兼容原接口')
    pending[3].resolve({ reply:'兼容原接口和旧客户端', analysisComplete:true })
    await eventBus.flush(conversationId)
    turns.push({ role:'assistant', text:replies[1] }, { role:'user', text:'再补充一句，保留移动端' })
    assert.match(work.resolve(turns.at(-1).text,[]).reply,/重新分析.*乙/)
    await waitFor(() => pending.length === 5)
    pending[4].resolve({ reply:'兼容原接口和移动端', analysisComplete:true })
    await eventBus.flush(conversationId)
    turns.push({ role:'assistant', text:replies[2] }, { role:'user', text:'就按这个方案做' })
    const promote = work.resolve('就按这个方案做', [])
    assert.equal(promote.toolCalls[0].name, 'fast_task_submit')
    assert.match(promote.toolCalls[0].args.brief, /乙[\s\S]*保留原接口[\s\S]*兼容原接口/)
    turns.push({ role:'assistant', text:'其它内容' }, { role:'user', text:'就按这个方案做' })
    assert.deepEqual(work.resolve('就按这个方案做', []).toolCalls, [])
  } finally {
    work.cancelAll()
    eventBus.dispose()
  }
})

test('确认反馈时保留分析与任务的共同顺序，换轮或结束后不得改动其他工作', async () => {
  const eventBus = createRealtimeEventBus()
  const conversationId = 'mixed'
  const scheduler = createFastScheduler({
    eventBus, current: () => true, recentToolFacts: [], env: { conversationId },
    policy: { runSlowThinking: () => new Promise(() => {}) },
  })
  const work = scheduler.work
  const a = { id:'T-0011', title:'测试', status:'in_progress', taskRevision:1, activeRoundId:'r1', updatedAt:12 }
  const b = { ...a, id:'T-0012', title:'开发' }
  const feedback = '补充一点，保留旧接口。'
  try {
    work.start({ triggerUserText:'比较主备', stepRecords:[], epoch:1 })
    const question = work.resolve(feedback,[a,b])
    assert.match(question.reply, /1\. 分析 1.*\n2\. T-0011.*\n3\. T-0012/)
    assert.equal(work.isSelection('第二个。'), true)
    const answer = work.resolve('第二个。',[b,a])
    assert.deepEqual(answer.toolCalls[0].args,{ task_id:a.id, note:feedback })
    assert.equal(answer.toolCalls[0].expectedUpdatedAt,12)
    assert.equal(work.snapshot()[0].revision,1)
    assert.deepEqual(work.resolve('第二个',[b,a]).toolCalls,[])
    for (const changed of [{ activeRoundId:'r2' },{ taskRevision:2 },{ status:'done' },{ waitingUser:{ question:'继续吗' } }]) {
      work.resolve(feedback,[a,b])
      const stale = work.resolve('第二个',[b,{ ...a, ...changed }])
      assert.match(stale.reply,/已变更或结束/)
      assert.deepEqual(stale.toolCalls,[])
    }
    work.resolve(feedback,[a,b])
    assert.deepEqual(work.resolve('T-0012',[a,b]).toolCalls[0].args,{ task_id:b.id,note:feedback })
    work.resolve('停止',[a,b])
    assert.equal(work.resolve('第一个任务',[b,a]).toolCalls[0].args.task_id,a.id)
    assert.equal(work.snapshot().length,1)
    work.cancelAll()
    assert.match(work.resolve('停止',[a,b]).reply,/停止哪一项/)
    assert.deepEqual(work.resolve('第九个',[a,b]).toolCalls,[])
    assert.equal(work.resolve('2',[b,a]).toolCalls[0].args.task_id,b.id)
    assert.equal(work.resolve('增加一个导出功能',[a,b]),null)
    const targets = [a, { ...b, title:'测试' }]
    const named = '给测试那项加一个要求，兼容旧接口。'
    assert.deepEqual(work.resolve(named, [a,b]).toolCalls[0].args, { task_id:a.id, note:'兼容旧接口。' })
    assert.match(work.resolve(named,targets).reply, /哪一项/)
    assert.equal(work.resolve('第二个', targets).toolCalls[0].args.task_id, b.id)
    work.start({ triggerUserText:'测试兼容策略', stepRecords:[], epoch:2 })
    assert.match(work.resolve(named,[a]).reply,/哪一项/)
    assert.equal(work.resolve(a.id,[a]).toolCalls[0].args.task_id,a.id)
    assert.equal(work.snapshot()[0].revision,1)
  } finally {
    work.cancelAll()
    await eventBus.flush(conversationId)
    eventBus.dispose()
  }
})

test('私聊补充后只回序号，原文送达选中的正式任务，不调用模型，写入时再核对版本', async () => {
  const dir = await makeTempDir()
  const { ctx } = createMockDshHost({ workspaceDir: dir })
  const store = new BotsStore({ dir })
  const service = createService({ ctx, store, storageDir:dir, log:()=>{} })
  let calls = 0
  const realtime = createRealtimeRuntime({ ctx, store, service, storageDir:dir,
    llmStream: async function* () { calls++; yield { type:'text-delta',text:'错误兜底' } } })
  service.setRealtimeRuntime(realtime)
  try {
    const bot = await store.createBot({ name:'分配', workspaceId:'ws-main', runtime:{
      kind:'realtime', fastModel:{ provider:'p', model:'fast' },
    } })
    const { sessionId } = await service.openBotChat(bot.id)
    const agent = realtime.getAgent(sessionId)
    for (const title of ['搜索','导出']) {
      const submission = await realtime.coordinator.submitSlowTask({ conversationId:sessionId, bot, workspaceId:'ws-main', title, brief:title })
      assert.ok(submission.ok,submission.error)
    }
    const send = async text => {
      agent.followup(text)
      await realtime.flush(sessionId)
      return realtime.contextManager.getConversationSnapshot(sessionId).recentTurns.at(-1).text
    }
    const text = '补充一点，只使用本地数据。'
    const prompt = await send(text)
    assert.match(prompt,/2\. T-/, JSON.stringify([prompt,(await store.listTasks()).map(t => [t.id,t.status])]))
    const id = prompt.match(/2\. (T-\d+)/)[1]
    const before = await store.getTask(id)
    assert.match(await send('第二个'),new RegExp(id))
    assert.equal(calls,0)
    const after = await store.getTask(id)
    assert.deepEqual(after.supplements.map(s => s.text),[text])
    assert.equal((await store.listTasks()).find(t => t.id !== id).supplements.length,0)
    await assert.rejects(store.addTaskSupplement(id,{text:'过期',expectedUpdatedAt:before.updatedAt}), /更新/)
    await assert.rejects(realtime.coordinator.cancelSlowTask({ conversationId:sessionId, bot, taskId:id, expectedUpdatedAt:before.updatedAt }), /更新/)
    assert.equal((await store.getTask(id)).status, 'in_progress')
    assert.equal((await store.getTask(id)).supplements.length,1)
  } finally {
    await service.dispose()
    await realtime.dispose()
    await rm(dir,{recursive:true,force:true})
  }
})

test('群聊连续点名不会吞消息，直接回复只触发被回复成员，停止后丢弃迟到文本', async () => {
  const dir = await makeTempDir()
  const store = new BotsStore({ dir })
  let release
  const seen = []
  const svc = createRoomService({ store, storageDir:dir, service:{ cancelSession:async () => {} },
    runTurn: async ({ trigger, quoted, bot }) => {
      seen.push([bot.id,trigger.text,quoted?.text])
      if (seen.length === 1 || trigger.text === '别回复') await new Promise(resolve => { release = resolve })
      return { text:'答复 ' + trigger.seq }
    },
  })
  const human = {kind:'human',id:'me',name:'我'}
  try {
    const a = await store.createBot({ name:'甲' })
    const b = await store.createBot({ name:'乙' })
    const room = await store.createRoom({title:'排队测试',botIds:[a.id,b.id],createdBy:human})
    const send = (text,replyTo) => svc.postUserMessage(room.id,{text,replyTo,sender:human})
    const first = await send('@甲 第一个问题')
    await waitFor(() => release)
    const second = await send('@甲 第二个问题')
    assert.equal(seen.length,1)
    release()
    await Promise.all([first.dispatchPromise,second.dispatchPromise])
    assert.deepEqual(seen.map(a=>a[1]),['@甲 第一个问题','@甲 第二个问题'])
    const answers = (await svc.listMessages(room.id)).filter(m=>m.sender.kind==='bot')
    assert.deepEqual(answers.map(a=>a.replyTo), [first.message.id, second.message.id])
    const follow = await send('继续',answers[0].id)
    assert.deepEqual(follow.triggeredBotIds,[a.id])
    await follow.dispatchPromise
    assert.deepEqual(seen.at(-1),[a.id,'继续',answers[0].text])
    const explicit = await send('@乙 你怎么看',answers[0].id)
    assert.deepEqual(explicit.triggeredBotIds,[b.id])
    await explicit.dispatchPromise
    await assert.rejects(send('继续','missing'),/找不到/)
    const stopped = await send('别回复',answers[0].id)
    await waitFor(()=>seen.at(-1)[1]==='别回复')
    await svc.stopBot(room.id,a.id)
    release()
    await stopped.dispatchPromise
    assert.ok(!(await svc.listMessages(room.id)).some(m=>m.replyTo===stopped.message.id))
  } finally {
    release?.()
    await rm(dir,{ recursive:true,force:true })
  }
})

test('群聊的分析锚定点名消息，引用回复只更新对应项，Fast 上下文变化不改工具和系统前缀', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({ workspaceDir:dir })
  const store = new BotsStore({ dir })
  const service = createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  const rooms = createRoomService({store,service,storageDir:dir})
  service.setRoomService(rooms)
  const calls = [], slow = []
  const realtime = createRealtimeRuntime({ctx:host.ctx,store,service,storageDir:dir,
    llmStream:async function* (req) {
      if (req.model==='slow') {
        await new Promise(resolve => slow.push({req,resolve}))
        yield { type:'text-delta',text:'已分析' }
      } else {
        calls.push(req)
        yield { type:'text-delta',text:'收到' }
      }
    },
  })
  service.setRealtimeRuntime(realtime)
  try {
    const bot = await store.createBot({name:'助手',workspaceId:'ws-main',runtime:{kind:'realtime',
      fastModel:{provider:'p',model:'fast'},slowModel:{provider:'p',model:'slow'}}})
    const sender = {kind:'human',id:'me',name:'我'}
    const room = await store.createRoom({title:'群聊分析',botIds:[bot.id],createdBy:sender})
    const conv = 'room:' + room.id + ':' + bot.id
    async function send(text,replyTo) {
      const p = await rooms.postUserMessage(room.id,{sender,text,replyTo})
      await p.dispatchPromise
      return p.message
    }
    await send('@助手 在吗')
    const first = await send('@[助手](dsh-bot:' + bot.id + '|dsh) 只讨论方案，深入比较主备')
    const ack = (await rooms.listMessages(room.id)).find(m=>m.analysisOrigin===first.id)
    await send('@助手 只讨论方案，深入比较存储')
    await waitFor(()=>slow.length===2)
    await send('补充一点，恢复时间优先',ack.id)
    await waitFor(()=>slow.length===3)
    assert.equal(slow[0].req.signal.aborted,true)
    assert.equal(slow[1].req.signal.aborted,false)
    assert.equal(realtime.activeWork()[conv][0].origin.messageId,first.id)
    const handoff = JSON.parse(slow[2].req.messages.at(-1).content[0].text)
    assert.equal(handoff.原始请求,'只讨论方案，深入比较主备')
    assert.equal(handoff.原始锚点.messageId,first.id)
    assert.match(handoff.用户历次调整[0],/恢复时间优先/)
    assert.doesNotMatch(JSON.stringify(slow[2].req.messages),/深入比较存储/)
    await send('@助手 你刚才听到的新增条件是什么？')
    assert.deepEqual(calls[0].tools,calls[1].tools)
    assert.deepEqual(calls[0].messages[0],calls[1].messages[0])
    assert.match(calls[1].messages.at(-2).content[0].text,/恢复时间优先/)
    await send('怎么样了？',ack.id)
    const status = (await rooms.listMessages(room.id)).at(-1)
    assert.match(status.text,/主备.*恢复时间优先/)
    assert.doesNotMatch(status.text,/存储/)
    assert.equal(status.analysisOrigin,first.id)
    await send('@助手 它现在参考的条件是什么？')
    assert.deepEqual(calls[0].tools,calls[2].tools)
    assert.deepEqual(calls[0].messages[0],calls[2].messages[0])
    const focusState = JSON.parse(calls[2].messages.at(-2).content[0].text.split('\n')[1]).刚查看的工作
    assert.equal(focusState.分析编号,1)
    assert.match(focusState.最新补充,/恢复时间优先/)
    await send('@助手 进展如何了')
    assert.equal(calls.length,3)
    assert.match((await rooms.listMessages(room.id)).at(-1).text,/主备.*恢复时间优先[\s\S]*存储/)
    const other = realtime.activeWork()[conv][1]
    assert.ok(realtime.stopAnalysis(conv,other.id,other.revision))
    slow[2].resolve()
    await realtime.flush(conv)
    const prior = (await rooms.listMessages(room.id)).at(-1)
    await send('补充一点，切换须小于五秒',prior.id)
    await waitFor(()=>slow.length===4)
    assert.match(slow[3].req.messages.at(-1).content[0].text,/恢复时间优先.*切换须小于五秒/)
    assert.equal(JSON.parse(slow[3].req.messages.at(-1).content[0].text).上版分析结论仅供参考,'已分析')
    assert.equal(realtime.activeWork()[conv][0].revision,3)
    slow[3].resolve()
    await realtime.flush(conv)
    const result = (await rooms.listMessages(room.id)).at(-1)
    assert.equal(result.analysisResult.revision,3)
    assert.equal(result.analysisResult.id,prior.analysisResult.id)
    await send('就按这个方案做',prior.id)
    await realtime.flush(conv)
    assert.equal((await store.listTasks()).length,0)
    assert.equal(result.replyTo, first.id)
    assert.equal(result.analysisResult.number, 1)
    assert.equal(realtime.activeWork()[conv],undefined)
    await send('@助手 就按这个方案做')
    assert.equal((await store.listTasks()).length,0)
    const postCard = rooms.postTaskCard
    rooms.postTaskCard = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 35))
      return postCard(...args)
    }
    await send('就按这个方案做',result.id)
    await realtime.flush(conv)
    const task = (await store.listTasks())[0]
    assert.equal(task.sourceRoomId,room.id)
    assert.match(task.brief,/主备[\s\S]*恢复时间优先[\s\S]*已分析/)
    assert.doesNotMatch(task.brief,/比较存储/)
    assert.match(task.brief,/切换须小于五秒/)
    const card = (await rooms.listMessages(room.id)).find(m=>m.taskCard?.taskId===task.id)
    assert.ok(card?.taskCard.round)
    assert.equal(card.taskCard.round,task.activeRoundId)
    await send('补充一点，兼容旧版',card.id)
    await realtime.flush(conv)
    assert.match((await store.getTask(task.id)).supplements.at(-1).text,/兼容旧版/)
    await send('就按这个方案做',result.id)
    await realtime.flush(conv)
    assert.equal((await store.listTasks()).length,1)
    await rooms.resetBot(room.id,bot.id)
    const ref = {kind:'task',id:task.id,revision:task.taskRevision,round:task.activeRoundId}
    assert.equal(await realtime.focusWork(conv+'x',ref,sender.id),false)
    assert.equal(await realtime.focusWork(conv,ref,sender.id),true)
    await send('@助手 给我看看现场')
    const detail = (await rooms.listMessages(room.id)).at(-1)
    assert.equal(detail.taskRef.taskId,task.id)
    assert.match(detail.text,/兼容旧版/)
    await send('就按这个方案做',result.id)
    await realtime.flush(conv)
    assert.equal((await store.listTasks()).length,1)
    assert.match((await rooms.listMessages(room.id)).at(-1).text,/暂未派单/)
  } finally {
    for (const call of slow) call.resolve()
    await service.dispose()
    await realtime.dispose()
    await rm(dir,{recursive:true,force:true})
  }
})

test('私聊和群聊只报告当前轮次的进度，审批优先，待验收可展开查询', () => {
  const job = { id:'T-6081', title:'检查日志', status:'in_progress', activeRoundId:'r3', conversationId:'chat', taskRevision:2 }
  const old = { id:'T-6082', title:'旧报告', status:'in_review', result:'长篇验收结果' }
  const frame = { taskId:job.id, taskRevision:2, conversationId:'chat', executionId:'r3', eventType:'task.progress', message:'正在调用工具 read…' }
  const ask = (query, f) => matchDeterministicRule(query, [old,job], [], [f])
  assert.match(ask('怎么样了？',frame).reply,/检查日志.*read.*\n另有 1 项待验收/)
  assert.deepEqual(ask('怎么样了？',frame).taskIds,[job.id])
  assert.match(ask('全部任务进度',frame).reply,/旧报告/)
  assert.doesNotMatch(ask('T-6081 进度如何？',frame).reply,/旧报告|验收/)
  for (const change of [{executionId:'r2'},{taskRevision:1},{conversationId:'elsewhere'}]) {
    assert.doesNotMatch(ask('进度',{...frame,...change}).reply,/read/)
  }
  assert.match(ask('进度',{...frame,stage:'approval_pending',message:'请在任务会话中批准或拒绝。'}).reply,/等你审批.*批准/)
  assert.equal(matchDeterministicRule('怎么样了？',[]),null)
})

test('群聊任务卡过期不误操作，成员各自选择正在补充的任务', async () => {
  const eventBus = createRealtimeEventBus()
  const conversationId = 'room:alpha:bot'
  const { work } = createFastScheduler({eventBus,current:()=>true,recentToolFacts:[],policy:{},env:{conversationId,roomId:'alpha'}})
  const job = { id:'T-0051', title:'审查', status:'in_progress', activeRoundId:'r3', taskRevision:2, updatedAt:42, conversationId }
  const another = {...job,id:'T-0052',title:'文档'}
  const replyTask = {taskId:job.id,revision:2,round:'r3'}
  try {
    const answer = work.resolve('停止',[another,job],{replyTask})
    assert.equal(answer.toolCalls[0].args.task_id,job.id)
    assert.equal(answer.toolCalls[0].expectedUpdatedAt,42)
    for (const change of [{activeRoundId:'r4'},{conversationId:'other'},{taskRevision:3},{status:'in_review'}]) {
      assert.deepEqual(work.resolve('补充一点，别联网',[another,{...job,...change}],{replyTask}).toolCalls,[])
    }
    assert.doesNotMatch(work.resolve('怎么样了？',[another,job],{replyTask}).reply,/文档/)
    for (const speaker of ['甲','乙']) work.resolve('补充一点，按'+speaker+'的意见',[job,another],{speaker})
    assert.match(work.resolve('第二个',[another,job],{speaker:'甲'}).toolCalls[0].args.note,/甲/)
    assert.match(work.resolve('第一个',[another,job],{speaker:'乙'}).toolCalls[0].args.note,/乙/)
  } finally {eventBus.dispose()}
})


test('现场只展示用户条件和操作名称，点开后插话不换对象，显式指定优先且群成员隔离', async () => {
  const eventBus = createRealtimeEventBus()
  const conversationId = 'room:demo:bot'
  const {work} = createFastScheduler({eventBus,current:()=>true,recentToolFacts:[],env:{conversationId,roomId:'demo'},
    policy:{runSlowThinking:()=>new Promise(()=>{})}})
  const first = {speaker:'a'}, second = {speaker:'b'}
  try {
    for (const [index,title] of ['主备切换','流量成本'].entries()) {
      work.start({triggerUserText:title,origin:{messageId:'m'+index,seq:index+21},
        focus:'内部交接内容', stepRecords:[{name:'read',args:{command:'隐私命令'},output:'隐私数据'}]})
    }
    assert.doesNotMatch(JSON.stringify(work.snapshot()),/隐私|内部交接/)
    assert.match(work.resolve('给我看看现场',[],first).reply,/想看哪一项/)
    assert.match(work.resolve('第二个',[],first).reply,/群消息 #22.*\n原问题 · 流量成本/)
    const [a,b] = work.snapshot()
    assert.equal(await work.focusWork(a,first.speaker),true)
    assert.equal(await work.focusWork(b,second.speaker),true)
    assert.equal(work.resolve('顺便问，8+9是多少',[],first),null)
    const view = work.resolve('看看刚才那个的现场',[],first)
    assert.match(view.reply,/主备切换[\s\S]*read/)
    assert.doesNotMatch(view.reply,/隐私|流量成本|内部交接/)
    assert.deepEqual(view.toolCalls,[])
    assert.match(work.resolve('刚才那个怎么样了？',[],second).reply,/流量成本/)
    work.resolve('刚才那个，补充一点，切换不超过十秒',[],first)
    assert.equal(work.snapshot()[0].revision,2)
    assert.equal(work.snapshot()[1].revision,1)
    assert.match(work.resolve('给我看看现场',[],first).reply,/十秒/)
    assert.equal(await work.focusWork(a,first.speaker),false)
    assert.match(work.resolve('查看分析 2 的现场',[],first).reply,/流量成本/)
    assert.ok(work.stop(b.id,b.revision))
    assert.match(work.resolve('刚才那个，改成三天',[],first).reply,/已变更或结束/)
    assert.equal(work.snapshot()[0].revision,2)
    assert.equal(work.resolve('刚才那个改成三天会怎样？',[],first),null)
  } finally {work.cancelAll();await eventBus.flush(conversationId);eventBus.dispose()}
})

test('任务现场按执行轮次聚合六条实际事件，去掉连续重复，不保留调用参数', () => {
  assert.equal(inspectRequest('给我看看现场然后取消'),null)
  assert.equal(inspectRequest('T-0001 的执行记录').taskId,'T-0001')
  const frame = {conversationId:'chat',taskId:'T-0001',taskRevision:2,executionId:'r',eventType:'task.progress',
    stage:'tool',args:'不展示',output:'不展示',message:'读取文件',at:1}
  let recent = recentActivity(null,frame)
  recent = recentActivity({...frame,recent},{...frame,at:2})
  assert.deepEqual(recent,[{at:2,text:'读取文件'}])
  for (let i=3;i<=10;i++) recent = recentActivity({...frame,recent},{...frame,at:i,message:'操作'+i})
  assert.equal(recent.length,6)
  assert.equal(recent[0].text,'操作5')
  for (const change of [{executionId:'r2'},{taskRevision:3},{taskId:'T-0002'},{conversationId:'elsewhere'}]) {
    assert.deepEqual(recentActivity({...frame,recent},{...frame,...change}),[{at:1,text:'读取文件'}])
  }
})


test('提问直达，先问区别再选序号只送达一次，已变更的问题不能沿用旧选择', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({workspaceDir:dir})
  const store = new BotsStore({dir})
  const service = createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  const calls = []
  let release
  const rt = createRealtimeRuntime({ctx:host.ctx,store,service,storageDir:dir,llmStream:async function* (request) {
    if (supervisorRequest(request)) {yield silentSupervisor;return}
    calls.push(request)
    if (calls.length === 2) {
      await new Promise(resolve=>{release=resolve})
      yield {type:'text-delta',text:'过期的解释'}
      return
    }
    yield {type:'text-delta',text:'CSV 适合流式导出，XLSX 可以保留样式。'}
  }})
  service.setRealtimeRuntime(rt)
  try {
    const bot = await store.createBot({name:'续跑',workspaceId:'ws-main',runtime:{kind:'realtime',fastModel:{provider:'p',model:'fast'}}})
    const {sessionId} = await service.openBotChat(bot.id)
    const agent = rt.getAgent(sessionId)
    const sub = await rt.coordinator.submitSlowTask({conversationId:sessionId,bot,title:'报表',brief:'导出',workspaceId:'ws-main'})
    const get = () => store.getTask(sub.task.id)
    const replies = () => agent.session.snapshotEvents().filter(e=>e.type==='assistant/message').map(e=>e.data.message.content[0].text)
    const user = async text => {agent.followup(text);await rt.flush(sessionId)}
    const ask = async options => {
      await rt.slowBridge.notifyTaskWaitingUser(await get(), {question:'选哪种格式？',options})
      await rt.flush(sessionId)
    }
    await ask(['CSV','XLSX'])
    assert.equal(calls.length,0)
    assert.match(replies().at(-1),/1\. CSV\n2\. XLSX/)
    await user('先别选，这两种有什么区别？')
    assert.equal(calls.length,1)
    assert.match(JSON.stringify(calls[0].messages),/CSV.*XLSX/)
    assert.ok((await get()).waitingUser)
    assert.equal((await get()).supplements.length,0)
    const count = replies().length
    await user('选第二个')
    assert.equal(replies().length,count+1)
    assert.match(replies().at(-1),/XLSX/)
    assert.equal(calls.length,1)
    assert.deepEqual((await get()).supplements.map(s=>s.text),['XLSX'])
    assert.equal((await get()).waitingUser,null)
    await user('选第二个')
    assert.match(replies().at(-1),/已处理或更新/)
    assert.equal((await get()).supplements.length,1)
    await ask(['全量','增量'])
    await user('第九个')
    assert.match(replies().at(-1),/没有这个选项/)
    assert.ok((await get()).waitingUser)
    agent.followup('两个选项的区别是什么？')
    await waitFor(()=>release)
    agent.followup('第一个')
    await waitFor(()=>calls[1].signal.aborted)
    await rt.flush(sessionId)
    assert.deepEqual((await get()).supplements.map(s=>s.text),['XLSX','全量'])
    release()
    await new Promise(resolve=>setImmediate(resolve))
    assert.ok(!replies().some(text=>text.includes('过期的解释')))
  } finally {release?.();await service.dispose();await rt.dispose();await rm(dir,{recursive:true,force:true})}
})

test('派发过程中插问不会抹掉已落单的任务卡，也不会再次启动旧工具', async () => {
  const dir = await makeTempDir()
  const host = createMockDshHost({workspaceDir:dir})
  const store = new BotsStore({dir})
  const service = createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  let release, launches=0, calls=0
  const dispatch = service.dispatchTask
  service.dispatchTask = async (...args) => {
    launches++
    await new Promise(resolve=>{ release=resolve })
    return dispatch(...args)
  }
  const rt = createRealtimeRuntime({ctx:host.ctx,store,service,storageDir:dir,llmStream:async function* (req) {
    if (supervisorRequest(req)) yield {type:'tool-call',name:'fast_task_submit',args:{title:'并发验证',brief:'检查导出'}}
    else if (++calls === 1) yield askSupervisor
    else yield {type:'text-delta',text:'17'}
  }})
  service.setRealtimeRuntime(rt)
  try {
    const bot = await store.createBot({name:'插问',workspaceId:'ws-main',runtime:{kind:'realtime',fastModel:{provider:'p',model:'fast'}}})
    const {sessionId} = await service.openBotChat(bot.id)
    const agent = rt.getAgent(sessionId)
    const replies = () => agent.session.snapshotEvents().filter(e=>e.type==='assistant/message').map(e=>e.data)
    agent.followup('请检查导出')
    await waitFor(()=>release)
    agent.followup('顺便问，八加九等于几？')
    await waitFor(()=>replies().some(r=>r.message.content[0].text==='17'))
    release()
    await rt.flush(sessionId)
    const [task] = await store.listTasks()
    assert.deepEqual(replies().at(-1).dshBotsTaskIds,[task.id])
    assert.equal(launches,1)
    assert.equal(calls,2)
  } finally {release?.();await service.dispose();await rt.dispose();await rm(dir,{recursive:true,force:true})}
})

test('群聊选项按问题标识匹配，旧卡片不会回答替换后的问题', async () => {
  const eventBus=createRealtimeEventBus()
  const conversationId='room:r:b'
  const {work}=createFastScheduler({eventBus,current:()=>true,policy:{},recentToolFacts:[],env:{conversationId,roomId:'r'}})
  const job={id:'T-0091',conversationId,status:'blocked',activeRoundId:null,updatedAt:108,
    waitingUser:{id:'new',question:'范围？',options:['仅本地','全部']}}
  const quote = id => ({speaker:'甲',replyTask:{taskId:job.id,questionId:id,round:'old'}})
  try {
    assert.deepEqual(work.resolve('第二个',[job],quote('old')).toolCalls,[])
    assert.deepEqual(work.resolve('第二个',[job],{speaker:'甲'}).toolCalls,[])
    const [call] = work.resolve('第二个',[job],quote('new')).toolCalls
    assert.equal(call.expectedUpdatedAt,108)
    assert.deepEqual(call.args,{task_id:job.id,note:'全部'})
  } finally {eventBus.dispose()}
})


test('阶段进展在现场可查，里程碑通知按任务和轮次去重，审批与交付立即返回', () => {
  const policy = createInteractionPolicy({})
  const bot = {runtime:{kind:'realtime',feedbackPolicy:'quiet'}}
  const task = {id:'T-0027',title:'验证',conversationId:'test',status:'in_progress',activeRoundId:'r1'}
  const notify = (eventType,payload,round='r1') => policy.taskNotice(bot,createEventEnvelope({
    eventType,taskId:task.id,conversationId:'test',executionId:round,payload,
  }), task)
  const update = {message:'备份可用'}
  assert.equal(notify(EVENT_TYPES.TASK_INTERMEDIATE,update),null)
  const frame={taskId:task.id,taskRevision:1,conversationId:'test',executionId:'r1',
    eventType:EVENT_TYPES.TASK_INTERMEDIATE,message:update.message,at:1}
  assert.equal(recentActivity(null,frame)[0].text,update.message)
  assert.match(matchDeterministicRule('进度',[task],[],[frame]).reply,/备份可用/)
  bot.runtime.feedbackPolicy='milestone'
  assert.match(notify(EVENT_TYPES.TASK_INTERMEDIATE,update).reply,/备份可用/)
  assert.equal(notify(EVENT_TYPES.TASK_INTERMEDIATE,update),null)
  const milestone=notify(EVENT_TYPES.TASK_INTERMEDIATE,update,'r2')
  assert.equal(milestone.voiceKind,'progress')
  assert.match(milestone.reply,/备份可用/)
  const request = {message:'等待审批',requestId:'approval',stage:'approval_pending'}
  const prompt=notify(EVENT_TYPES.TASK_APPROVAL,request)
  assert.equal(prompt.voiceKind,'decision')
  assert.equal(prompt.reply,'等待审批')
  assert.equal(notify(EVENT_TYPES.TASK_APPROVAL,request),null)
  const resolved=notify(EVENT_TYPES.TASK_APPROVAL,{...request,stage:'approval_decided',message:'已拒绝'})
  assert.equal(resolved.voiceKind,'resolved')
  assert.equal(resolved.reply,'已拒绝')
  const result = {summary:'已核对记录'}
  assert.match(notify(EVENT_TYPES.TASK_COMPLETED,result).reply,/已核对记录/)
  assert.equal(notify(EVENT_TYPES.TASK_COMPLETED,result),null)
  assert.equal(checkEventFence(createEventEnvelope({eventType:EVENT_TYPES.TASK_WAITING_USER,conversationId:'test',
    taskId:task.id,executionId:'r1',payload:{questionId:'gone'}}),task).ok,false)
})

test('待办只展开需要介入的事项，按本轮审批、提问、受阻排序，验收单独展开', () => {
  for (const text of ['还有什么等我处理？','目前有哪些任务需要我确认','还有哪些在等我？','有需要我处理的事吗','我的待办','哪些任务等我验收？']) {
    assert.equal(isAttentionQuestion(text),true,text)
  }
  for (const text of ['等我处理','这一步需要我确认吗','请帮我审批这个请求','待办加一条提醒','我决定选第二项']) {
    assert.equal(isAttentionQuestion(text),false,text)
  }
  const task = (n,extra) => ({id:'T-000'+n,conversationId:'c',title:'任务'+n,status:'in_progress',activeRoundId:'r',...extra})
  const jobs=[task(1,{status:'in_review',activeRoundId:null}), task(2,{status:'blocked',result:'缺少文件'}),
    task(3,{waitingUser:{question:'哪一版？',options:['甲','乙']}}),task(4),task(5),task(6,{status:'canceled'})]
  const frame={taskId:'T-0004',conversationId:'c',executionId:'r',taskRevision:1,stage:'approval_pending'}
  const result=attentionReply('我的待办',jobs,[frame])
  assert.deepEqual(result.taskIds,['T-0004','T-0003','T-0002'])
  assert.deepEqual(result.toolCalls,[])
  assert.match(result.reply,/待审批[\s\S]+等你确认[\s\S]+哪一版？ 1. 甲  2. 乙[\s\S]+受阻[\s\S]+缺少文件[\s\S]+待验收 · 1 项/)
  assert.doesNotMatch(result.reply,/T-000[156]/)
  assert.match(result.reply,/缺少文件\n\n待验收/)
  assert.deepEqual(attentionReply('哪些任务等我验收？',jobs,[frame]).taskIds,['T-0001'])
  const reviews=Array.from({length:10},(_,i)=>task(10-i,{status:'in_review',activeRoundId:null}))
  assert.deepEqual(attentionReply('哪些任务等我验收？',reviews).taskIds,reviews.slice(0,8).map(t=>t.id))
  for(const change of [{executionId:'prev'},{taskRevision:2},{conversationId:'other'},{stage:'approval_decided'}]) {
    assert.deepEqual(attentionReply('有什么需要我审批？',jobs,[{...frame,...change}]).taskIds,[])
  }
})

test('并行提问不按到达顺序猜，点名后重发不会落到剩下的任务，重问待办可继续选', () => {
  const eventBus=createRealtimeEventBus()
  const conversationId='multi'
  const {work}=createFastScheduler({eventBus,current:()=>true,policy:{},recentToolFacts:[],env:{conversationId}})
  const make=(id,title)=>({id,title,conversationId,status:'blocked',updatedAt:80,waitingUser:{id:'q'+id,question:'格式？',options:['CSV','XLSX']}})
  const a=make('T-0091','报表'), b=make('T-0092','清单')
  try {
    work.noteQuestion(a)
    work.noteQuestion(b)
    for(const input of ['选第二个','2','XLSX','选XLSX']) {
      const result = work.resolve(input,[b,a])
      assert.deepEqual(result.toolCalls,[])
      assert.deepEqual(result.taskIds,[a.id,b.id])
    }
    assert.deepEqual(work.resolve('报表选第二个',[a,{...b,title:'报表'}]).toolCalls,[])
    assert.deepEqual(work.resolve('日历选第二个',[a,b]).toolCalls,[])
    assert.deepEqual(work.resolve('T-0092 选第二个',[a,b],{replyTask:{taskId:a.id,questionId:a.waitingUser.id}}).toolCalls,[])
    const [call]=work.resolve('报表选第二个',[b,a]).toolCalls
    assert.deepEqual(call.args,{task_id:a.id,note:'XLSX'})
    assert.equal(call.decision,a.waitingUser.id)
    assert.equal(call.expectedUpdatedAt,80)
    assert.deepEqual(work.resolve('选第二个',[b]).toolCalls,[])
    assert.deepEqual(work.resolve('还有什么需要我决定？',[b]).taskIds,[b.id])
    assert.deepEqual(work.resolve('第一个',[b]).toolCalls[0].args,{task_id:b.id,note:'CSV'})
    assert.deepEqual(work.resolve('T-0091 选第二个',[b,a]).toolCalls[0].args,call.args)
  } finally {eventBus.dispose()}
})

test('有其他问题或授权未处理时，阶段进展只更新现场，阻塞与交付仍提醒', () => {
  const approval={taskId:'T-0002',conversationId:'c',executionId:'r',taskRevision:1,stage:'approval_pending'}
  const policy=createInteractionPolicy({listConversationProgress:()=>[approval]})
  const bot={runtime:{feedbackPolicy:'milestone'}}
  const task={id:'T-0001',conversationId:'c',title:'报表',status:'in_progress'}
  const other={...task,id:approval.taskId,activeRoundId:'r'}
  const notify=(related,eventType=EVENT_TYPES.TASK_INTERMEDIATE)=>policy.taskNotice(bot,createEventEnvelope({
    conversationId:'c',taskId:task.id,executionId:'r1',eventType,payload:{message:'生成完成'}
  }),task,related)
  assert.equal(notify([other]),null)
  assert.equal(notify([{...other,activeRoundId:null,waitingUser:{id:'q'}}]),null)
  assert.match(notify([other],EVENT_TYPES.TASK_FAILED).reply,/无法继续/)
  assert.match(notify([other],EVENT_TYPES.TASK_COMPLETED).reply,/待验收/)
  assert.match(notify([{...other,activeRoundId:'new'}]).reply,/新进展/)
})

test('八条历史记录不能挤掉本轮问题和正在运行的任务',async()=>{
  const tasks=Array.from({length:8},(_,i)=>({id:'T-'+i,conversationId:'c',title:'旧任务',status:'done'}))
  tasks.push({id:'T-0088',conversationId:'c',title:'导出数据',status:'in_progress'},
    {id:'T-0089',conversationId:'c',title:'备份',status:'blocked',waitingUser:{question:'存在哪？'}})
  const manager=createContextManager({store:{listTasks:async()=>tasks}})
  const text=await manager.formatActiveTasksSnapshot('c')
  assert.match(text,/T-0089.*存在哪？\n- T-0088/)
  assert.equal(text.split('\n').length,8)
})

test('先做这项按当前对话现场调优先级，不回答提问、不改轮次、不新派任务', async()=>{
  const dir=await makeTempDir()
  const host=createMockDshHost({workspaceDir:dir})
  const store=new BotsStore({dir})
  const service=createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  let calls=0
  const rt=createRealtimeRuntime({ctx:host.ctx,store,service,storageDir:dir,llmStream:async function*(req){
    if (supervisorRequest(req)) {yield silentSupervisor;return}
    calls++
    yield {type:'text-delta',text:'不应请求模型'}
  }})
  service.setRealtimeRuntime(rt)
  try {
    const bot=await store.createBot({name:'排序',workspaceId:'ws-main',runtime:{kind:'realtime'}})
    const {sessionId}=await service.openBotChat(bot.id)
    const agent=rt.getAgent(sessionId)
    const user=async text=>{
      agent.followup(text)
      await rt.flush(sessionId)
      return agent.session.snapshotEvents().filter(e=>e.type==='assistant/message').at(-1).data.message.content[0].text
    }
    const submit=async title=>{
      const {task}=await rt.coordinator.submitSlowTask({conversationId:sessionId,bot,title,brief:'查询',workspaceId:'ws-main'})
      await rt.slowBridge.notifyTaskWaitingUser(await store.getTask(task.id),{question:'格式？',options:['CSV','XLSX']})
      await rt.flush(sessionId)
      return store.getTask(task.id)
    }
    const a=await submit('报表'), b=await submit('清单')
    assert.match(await user('查看 '+b.id+' 的现场'),/清单/)
    assert.match(await user('先做这个，其他的晚点再说'),/清单.*紧急/)
    const pending=await user('我的待办')
    assert.ok(pending.indexOf(b.id)<pending.indexOf(a.id))
    assert.match(pending,/紧急/)
    const updated=await store.getTask(b.id)
    assert.equal(updated.priority,'urgent')
    assert.equal(updated.activeRoundId,b.activeRoundId)
    assert.deepEqual(updated.waitingUser,b.waitingUser)
    assert.deepEqual(updated.supplements,b.supplements)
    assert.equal((await store.getTask(a.id)).priority,'normal')
    assert.match(await user('把'+b.id+'恢复普通优先级'),/普通优先级/)
    assert.equal((await store.getTask(b.id)).priority,'normal')
    assert.match(await user('优先处理报表'),/报表.*紧急/)
    assert.match(await user('看看刚才那个的现场'),/报表/)
    assert.match(await user('先做 T-9999'),/请指定/)
    assert.equal((await store.listTasks()).length,2)
    assert.equal(calls,0)
  } finally {await service.dispose();await rt.dispose();await rm(dir,{recursive:true,force:true})}
})

test('紧急任务执行期间降低其他进展的打扰，交回时合并提醒未答问题',()=>{
  const policy=createInteractionPolicy({})
  const bot={runtime:{feedbackPolicy:'milestone'}}
  const a={id:'T-0001',title:'甲',conversationId:'c',status:'in_progress',activeRoundId:'a',priority:'urgent'}
  const b={...a,id:'T-0002',title:'乙',activeRoundId:'b',priority:'normal'}
  const notice=(task,related,eventType=EVENT_TYPES.TASK_INTERMEDIATE)=>policy.taskNotice(bot,createEventEnvelope({
    conversationId:'c',taskId:task.id,eventType,executionId:task.activeRoundId,payload:{message:'已生成'}
  }),task,related)
  assert.equal(notice(b,[a,b]),null)
  assert.match(notice(a,[a,b]).reply,/新进展/)
  assert.match(notice(a,[{...b,waitingUser:{id:'q'}}],EVENT_TYPES.TASK_COMPLETED).reply,/还有 1 项等你确认/)
  assert.match(notice(b,[{...a,status:'in_review',activeRoundId:null}]).reply,/新进展/)
})

async function assignmentFixture(t, fastReply, slowReply, supervisorReply, adaptive, memory) {
  const dir=await makeTempDir()
  const host=createMockDshHost({workspaceDir:dir})
  const store=new BotsStore({dir})
  const service=createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  const rooms=createRoomService({store,service,storageDir:dir})
  service.setRoomService(rooms)
  const calls=[]
  const intent={checks:[]}
  const rt=createRealtimeRuntime({ctx:host.ctx,store,service,memory,storageDir:dir,llmStream:async function* (req) {
    if(req.tools?.length===1 && req.tools[0].name==='fast_intent') {
      intent.checks.push(req)
      return
    }
    if (req.model !== 'slow') {
      if (fastReply) yield* fastReply(req)
      else yield {type:'text-delta',text:'17'}
      return
    }
    if (supervisorRequest(req)) {
      if (supervisorReply) yield* supervisorReply(req,JSON.parse(req.messages.at(-1).content[0].text))
      else yield silentSupervisor
      return
    }
    if (slowReply) { yield* slowReply(req); return }
    const text=await new Promise(resolve=>calls.push({req,resolve}))
    yield {type:'text-delta',text}
  }})
  service.setRealtimeRuntime(rt)
  t.after(async()=>{for(const c of calls)c.resolve('');await service.dispose();await rt.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3})})
  const bot=await store.createBot({name:'助手',workspaceId:'ws-main',runtime:{kind:'realtime',
    adaptive,fastModel:{provider:'p',model:'fast'},slowModel:{provider:'p',model:'slow'}}})
  const web=await store.createBot({name:'前端',skills:['ui'],systemPrompt:'其他 Bot 的私有指令'})
  const api=await store.createBot({name:'接口',botSkills:['database']})
  const old=await store.createBot({name:'旧成员'})
  await store.updateBot(old.id,{archived:true})
  const {sessionId}=await service.openBotChat(bot.id)
  const agent=rt.getAgent(sessionId)
  const replies=()=>agent.session.snapshotEvents().filter(e=>e.type==='assistant/message').map(e=>e.data.message.content[0].text)
  const send=text=>agent.followup(text)
  const flush=()=>rt.flush(sessionId)
  const owners=JSON.stringify({owners:[web.id,api.id]})
  return {bot,web,api,send,flush,replies,store,calls,rooms,rt,owners,agent,host,service,sessionId,intent}
}

function adaptiveFixture(t,respond,config={},memory) {
  return assignmentFixture(t,respond,null,null,{enabled:true,provider:'p',model:'single',...config},memory)
}

async function nativeFixture(t,stream,options={}) {
  const f=await adaptiveFixture(t,async function*(){assert.fail('unexpected fallback')},{turnMode:'native',...options.config},options.memory)
  const {agent}=f, {session}=agent
  const events=()=>session.snapshotEvents()
  const hooks=[], requests=[]
  const hostTools=options.tools || [{name:'inspect',description:'read',parameters:{type:'object'}}]
  const create=role=>input=>({role,id:crypto.randomUUID(),...input})
  const modules={
    agent:{agentEvents:()=>agent.ctx,assembleContextFor:(agent,signal)=>({agent,session,signal})},
    'tools/pipeline':{ToolStep:{capture:()=>({captured:true})}},
    'system-prompt':{renderContextSections:a=>a.sections},
    'session-store':{canonicalHeader:x=>x,headerEquals:(x,y)=>JSON.stringify(x)===JSON.stringify(y)},
    llm:{createUserMessage:create('user'),createAssistantMessage:create('assistant'),
      createToolResultMessage:x=>create('tool')({...x,source:{kind:'tool',callId:x.callId},toolCallId:x.callId}),
      createDeveloperMessage:create('developer'),createSystemMessage:text=>create('system')({content:[{type:'text',text}]}),
      markAgentLoopRequest:x=>x},
    session:{ToolCallRecovery:class {
      pending=new Map()
      observe(e) {
        const {message}=e.data
        if(e.type==='assistant/message') for(const b of message.content) this.pending.set(b.id,false)
        if(e.type==='tool/call') this.pending.set(e.data.callId,true)
        if(e.type==='tool/result') this.pending.delete(message.toolCallId)
      }
      results(){return [...this.pending].map(([id,started])=>({type:'tool/result',data:{message:modules.llm.createToolResultMessage(
        {callId:id,isError:true,content:[{type:'text',text:started?'unknown':'not started'}]})}}))}
    }},
  }
  const svc={
    tools:{getAll:()=>hostTools},
    systemPrompt:{assemble:async ({toolStep})=>{
      assert.equal(toolStep.captured,true)
      return {tools:agent.ctx.get('tools').getAll(agent),sections:[{name:'test',text:'runtime-marker'}],systemUpdates:()=>events().some(e=>e.type==='system/message')
        ? []:[{message:modules.llm.createSystemMessage('memory-marker'),intent:{surfaceOp:'append'}}]}
    },refreshContext:a=>a},
    llm:{providerRetryPolicy:()=>options.retryPolicy,prepareCall:async config=>{
      let used=false
      return {config,stream:req=>{
        assert.equal(used,false,'prepared call must be used only once')
        used=true
        requests.push(req)
        return stream(req,requests.length)
      }}
    }},
  }
  f.host.ctx.require=id=>modules[id.split('dsh-').at(-1)]
  const originalGet=agent.ctx.get.bind(agent.ctx)
  agent.ctx.get=(id,...args)=>svc[id] || originalGet(id,...args)
  agent.ctx.waterfall=async(name,data,next)=>{
    hooks.push([name,data.step])
    if (name==='agent/pre-step' && options.pre) return options.pre(data,next)
    return next()
  }
  agent.ctx.serial=async(name,{turn})=>{hooks.push([name,turn]);await options.stop?.(agent)}
  session.requestHeader=()=>events().findLast(e=>e.type==='request/header')?.data.header
  session.requestContext=()=>events().findLast(e=>e.type==='request/context')?.data
  session.deriveMessages=()=>events().filter(e=>e.surfaceOp).map(e=>e.data.message || e.data)
  session.toolHistory=()=>['declared-tools']
  agent.hostTools={schemas:()=>hostTools,execute:options.execute || (async()=> 'verified-932')}
  return {...f,hooks,events,requests}
}

const liveRetryPolicy={mode:'normal',maxRetries:3,retryableCodes:['TRANSPORT'],initialDelayMs:1,maxDelayMs:100}
test('专用会话：在连接重试前插话，下一次推理只按合并后的要求启动',async t=>{
  let closed=false
  const f=await nativeFixture(t,async function*(_,n){
    if(n===1) {
      try { yield {type:'finish',reason:{kind:'error',failure:{code:'TRANSPORT'}}} }
      finally { closed=true }
    } else yield {type:'text-delta',text:'收到更正'}
  },{retryPolicy:{...liveRetryPolicy,initialDelayMs:100}})
  f.agent.hostTools.dedicated=true
  f.send('检查原文件')
  await waitFor(()=>closed)
  f.send('只查副本')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/检查原文件.*只查副本/)
  assert.deepEqual(f.replies(),['收到更正'])
  assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
})
test('专用原生会话：仅在首个模型块之前按提供方策略恢复一次，单轮单条入站消息',async t=>{
  const f=await nativeFixture(t,async function*(_,n){
    if(n===1) yield {type:'finish',reason:{kind:'error',failure:{code:'TRANSPORT'}}}
    else yield {type:'text-delta',text:'恢复成功'}
  },{retryPolicy:liveRetryPolicy})
  f.agent.hostTools.dedicated=true
  f.send('继续')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.deepEqual(f.replies(),['恢复成功'])
  for(const name of ['user/message','turn/start','turn/end']) assert.equal(f.events().filter(e=>e.type===name).length,1)
})
test('专用原生会话：半截工具参数、非重试错误和过长等待不能触发重试，连续错误只重试一次',async t=>{
  for(const [partial,code,wait,count] of [[true,'TRANSPORT',0,1],[false,'QUOTA',0,1],[false,'TRANSPORT',5000,1],[false,'TRANSPORT',0,2]]) {
    const f=await nativeFixture(t,async function*(){
      if(partial) yield {type:'tool-call-delta',index:0,name:'inspect',argumentsDelta:'{'}
      yield {type:'finish',reason:{kind:'error',failure:{code,providerRetryAfterMs:wait}}}
    },{retryPolicy:liveRetryPolicy,execute:()=>assert.fail('partial tool')})
    f.agent.hostTools.dedicated=true
    f.send('查看')
    await f.flush()
    assert.equal(f.requests.length,count)
    assert.equal(f.events().findLast(e=>e.type==='turn/end').data.reason.kind,'error')
  }
})

test('原生步骤：工具完成后上游返回失败，保留回执且不得标记整轮成功或自动重放',async t=>{
  let executions=0
  const f=await nativeFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',name:'inspect',id:'one',args:{}}
    else if(n===2) yield {type:'finish',reason:{kind:'error',failure:{code:'TRANSPORT'}}}
    else yield {type:'text-delta',text:'已核对回执'}
  },{retryPolicy:liveRetryPolicy,execute:async()=>{executions++;return 'verified-932'}})
  f.agent.hostTools.dedicated=true
  f.send('查一下')
  await f.flush()
  assert.equal(executions,1)
  assert.equal(f.events().findLast(e=>e.type==='turn/end').data.reason.kind,'error')
  f.send('只核对刚才的结果')
  await f.flush()
  assert.equal(executions,1)
  assert.match(JSON.stringify(f.requests.at(-1).messages),/verified-932/)
  assert.equal(f.events().findLast(e=>e.type==='turn/end').data.reason.kind,'completed')
})

test('专用原生会话：看似任务板操作的消息、引用与追问均原样交给同一主模型',async t=>{
  const f=await nativeFixture(t,async function*(_,n){yield {type:'text-delta',text:'model-'+n}})
  f.agent.hostTools.dedicated=true
  const inputs=['把它改为完成','查看 T-1234 的状态','只是转述“停止当前处理”，不要执行。','刚才做到哪一步了？']
  for (const [i,input] of inputs.entries()) {
    f.send(input)
    await f.flush()
    assert.equal(f.requests.length,i+1)
    assert.equal(f.replies().at(-1),'model-'+(i+1))
    assert.ok(f.requests.at(-1).messages.some(m=>m.role==='user' && m.content.some(c=>c.text===input)))
  }
})

test('旧 Coding 配置和会话沿用原生步骤，工具加载跟随 Agent，未安装插件仍可用',async t=>{
  const {normalizeAdaptive}=await import('../src/realtime/adaptive-config.mjs')
  const config=normalizeAdaptive({turnMode:'coding',codingLazy:false,enabled:true})
  assert.equal(config.turnMode,'native')
  assert.ok(!('codingLazy' in config))
  const dir=await makeTempDir()
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
  const store=new BotsStore({dir})
  fs.writeFileSync(store.file,JSON.stringify({bots:[{id:'legacy',runtime:{kind:'realtime',
    adaptive:{turnMode:'coding',codingLazy:true,enabled:true}}}]}))
  assert.deepEqual((await store.getBot('legacy')).runtime.adaptive,{turnMode:'native',enabled:true})
  const f=await nativeFixture(t,async function*(){yield {type:'text-delta',text:'完成'}})
  const {agent}=f
  agent.ctx.get('tools').execute=async()=>assert.fail()
  const ctx={get:()=>({presetForSession:()=> 'coding',mount:async(scope,id)=>({id})})}
  agent.hostTools=await mountHostTools(ctx,agent,{resolveBotPreset:async previous=>{
    assert.equal(previous,undefined)
    return 'custom'
  }},e=>assert.fail(e))
  assert.equal(agent.hostTools.preset,'custom')
  assert.ok(!('toolLoading' in agent))
  f.send('请看一眼')
  await f.flush()
  assert.equal(f.replies().at(-1),'完成')
  assert.equal(f.requests.length,1)
})

// Optional cross-repository integration. Use a locally built Harness, never
// the user's settings, model provider, workspace, or live terminal.
const harnessPath=process.env.DSH_CODING_HARNESS
async function codingFixture(t,stream,universalDeferral={activationMode:'native-unlock'}) {
  const load=file=>import(pathToFileURL(join(harnessPath,file)).href)
  const harness=await load('dist/index.js')
  const {MockCordisContext,MockToolsService,MockTerminalService}=await load('tests/helpers.ts')
  const tools=new MockToolsService()
  const ctx=new MockCordisContext({tools,terminals:new MockTerminalService()})
  const seen=[]
  tools.register({name:'sample_inspect',description:'read a test value',parameters:{type:'object'},
    execute:async()=>{seen.push('inspect');return 'value-321'}})
  const dispose=harness.apply(ctx,{persistSettings:false,universalDeferral})
  t.after(dispose)
  const f=await nativeFixture(t,stream,{config:{turnMode:'native'},
    pre:(data,next)=>ctx.emitWaterfall('agent/pre-step',{...data,agent:f.agent},next)})
  const {agent}=f
  agent.session.surface={get nodes(){return f.events().flatMap((e,i)=>e.surfaceOp?[i]:[])}}
  agent.session.eventAt=seq=>agent.session.snapshotEvents(seq,seq+1)[0]
  agent.session.deriveEventMessage=e=>e.data.message || e.data
  const get=agent.ctx.get.bind(agent.ctx)
  agent.ctx.get=(id,...args)=>id==='toolDeferral'?ctx.get(id):get(id,...args)
  const registry=get('tools')
  registry.getAll=viewer=>tools.getAll(viewer).map(({name,description,parameters})=>({name,description,parameters}))
  registry.restrict=filter=>tools.restrictScoped(agent,filter)
  registry.execute=async({agent,calls,signal})=>{
    const [{id,name,arguments:raw}]=calls
    const args=JSON.parse(raw)
    const def=tools.get(name,agent)
    const value=await def.execute(args,{agent,callId:id,name,arguments:args,signal})
    const content=def.output?.render(args,value) || value
    return {results:[{result:{content}}]}
  }
  agent.ctx.extend=fields=>Object.assign(Object.create(agent.ctx),fields)
  const pipeline={
    ToolExecutionPipeline:class { constructor(scope,source){this.source=source} },
    executeToolBatch:async(input,p)=>{
      const call=input.calls[0]
      const def=p.source.get(call.name,input.agent)
      if(!def) throw Error('未提供')
      const args=JSON.parse(call.arguments)
      const denial=tools.checkGuards({name:call.name,agent:input.agent,arguments:args})
      if(denial) throw Error(denial.reason || denial)
      const value=await def.execute(args,{agent:input.agent,signal:input.signal})
      return {results:[{result:{content:def.output?.render(args,value) || value}}]}
    },
  }
  agent.hostTools=await mountHostTools({get:()=>({mount:async(_,id)=>({id})}),
    require:id=>id==='@deepseek-ai/dsh-tools/pipeline'?pipeline:null},agent,{},e=>assert.fail(e))
  ctx.emitSync('agent/created',{agent})
  return {...f,seen,tools,ctx,harness}
}

test('Coding 联合：工具搜索仅为本 Agent 解锁，下一步原生调用，保留会话限制',{skip:!harnessPath},async t=>{
  const f=await codingFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'search',name:'tool_search',args:{names:['sample_inspect']}}
    else if(n===2) yield {type:'tool-call',id:'call',name:'sample_inspect',args:{}}
    else yield {type:'text-delta',text:'核对完成'}
  })
  const {ctx,agent,tools}=f
  assert.ok(!('toolLoading' in agent))
  assert.equal(ctx.get('toolDeferral').config.activationMode,'native-unlock')
  f.send('查一下示例值')
  await f.flush()
  const names=f.requests.map(r=>r.tools.map(t=>t.name))
  assert.equal(names.length,3,JSON.stringify(f.replies()))
  assert.ok(names[0].includes('tool_search') && names[0].includes('pty_exec'))
  assert.ok(!names[0].includes('sample_inspect') && names[1].includes('sample_inspect'))
  assert.ok(names.every(list=>!list.includes('call_deferred_tool')))
  assert.deepEqual(f.seen,['inspect'])
  assert.match(JSON.stringify(f.requests[2].messages),/value-321/)
  assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
  assert.equal(f.events().filter(e=>e.type==='step/start').length,3)
  const other={session:{},ctx:{get:()=>({restrict:filter=>tools.restrictScoped(other,filter)})}}
  ctx.emitSync('agent/created',{agent:other})
  assert.equal(tools.get('sample_inspect',other),undefined)
  tools.restrictScoped(agent,{deny:['sample_inspect']})
  await assert.rejects(agent.hostTools.execute({name:'sample_inspect'},new AbortController().signal),/未提供/)
})

test('Coding 联合：默认按消息加载，经真实工具名校验权限，可热切换',{skip:!harnessPath},async t=>{
  const args={name:'sample_inspect',arguments:{}}
  const f=await codingFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'search',name:'tool_search',args:{names:[args.name]}}
    else if(n===2) yield {type:'tool-call',id:'call',name:'call_deferred_tool',args}
    else yield {type:'text-delta',text:'已核对'}
  },{})
  const {agent,tools,ctx}=f
  const invoke=name=>agent.hostTools.execute({name:'call_deferred_tool',args:{...args,name}},new AbortController().signal)
  await assert.rejects(invoke(args.name),/未提供/)
  f.send('检查示例')
  await f.flush()
  assert.deepEqual(f.seen,['inspect'],JSON.stringify(f.replies()))
  assert.ok(f.requests.every(r=>r.tools.some(t=>t.name==='call_deferred_tool') && !r.tools.some(t=>t.name===args.name)))
  assert.match(JSON.stringify(f.requests[1].messages),/activated_tools_schema/)
  assert.match(JSON.stringify(f.requests[2].messages),/value-321/)
  for(const name of ['task_dispatch','fast_task_submit','bot_create']) {
    tools.register({name,description:name,execute:()=>assert.fail()})
    ctx.get('toolDeferral').recordActivatedTools(agent,[name])
    await assert.rejects(invoke(name),/未提供/)
  }
  const release=tools.restrictScoped(agent,{deny:[args.name]})
  await assert.rejects(invoke(args.name),/未提供/)
  release()
  tools.guard(exec=>exec.name===args.name?'denied by scope':undefined)
  await assert.rejects(invoke(args.name),/denied by scope/)
  assert.deepEqual(f.seen,['inspect'])
  const settings=ctx.get('codingHarnessSettings')
  await settings.update({universalDeferral:{enabled:false}})
  assert.ok(agent.hostTools.schemas().some(t=>t.name===args.name))
  await settings.update({universalDeferral:{enabled:true,activationMode:'native-unlock'}})
  assert.ok(!agent.hostTools.schemas().some(t=>[args.name,'call_deferred_tool'].includes(t.name)))
  await settings.update({toolSearch:{enabled:false}})
  assert.ok(agent.hostTools.schemas().some(t=>t.name===args.name))
})

test('Coding 联合：恢复时 pre-step 解锁的工具在首次请求即可用',{skip:!harnessPath},async t=>{
  const f=await codingFixture(t,async function*(){yield {type:'text-delta',text:'已恢复'}})
  f.agent.session.append('developer/message',{message:{role:'developer',content:[{type:'tool-addition',toolName:'sample_inspect'}]}})
  assert.equal(f.tools.get('sample_inspect',f.agent),undefined)
  f.send('接着查一下')
  await f.flush()
  assert.ok(f.requests[0].tools.some(t=>t.name==='sample_inspect'))
  assert.equal(f.hooks.filter(([type])=>type==='agent/pre-step').length,1)
})

test('Coding 联合：工具运行中可问进度和停止，迟到结果不再唤醒模型',{skip:!harnessPath},async t=>{
  const f=await codingFixture(t,async function*(req,n){
    if (n===2) {
      yield {type:'text-delta',text:'检查尚无回执'}
      return
    }
    yield {type:'tool-call',id:'search',name:'tool_search',args:{names:['sample_inspect']}}
  })
  const registry=f.agent.ctx.get('tools')
  let release,token
  registry.execute=async({signal})=>{
    token=signal
    await new Promise(r=>{release=r})
    return {results:[{result:{content:'late-result'}}]}
  }
  f.send('请查工具')
  try {
    await waitFor(()=>token)
    f.send('进展如何了？')
    await waitFor(()=>f.replies().some(r=>r?.includes('检查尚无回执')))
    assert.equal(token.aborted,true)
    assert.match(JSON.stringify(f.requests[1].messages),/进展如何/)
    f.send('停止')
    await waitFor(()=>f.replies().some(r=>r?.includes('已停止')))
    assert.equal(token.aborted,true)
  } finally {release?.()}
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.doesNotMatch(JSON.stringify(f.events()),/late-result/)
  assert.equal(f.events().filter(e=>e.type==='tool/result').length,1)
})

test('Coding 联合：不响应取消的压缩准备不会拖住下一轮，也不能迟到裁剪',{skip:!harnessPath},async t=>{
  const f=await codingFixture(t,async function*(){yield {type:'text-delta',text:'新答复'}},{enabled:false})
  const {agent,ctx,harness}=f
  assert.ok(!('toolLoading' in agent))
  assert.ok(agent.hostTools.schemas().some(t=>t.name==='sample_inspect'))
  f.send('首次对话')
  await f.flush()
  let release,waiting,pruned=0
  ctx.set('tokenMeter',{measure:()=>({totalTokens:999999,nodes:[]})})
  ctx.set('toolResultPruner',{pruneSession:()=>{pruned++;return {pruned:[]}}})
  ctx.set('llm',{resolveModelInfo:async(p,m,signal)=>{
    if (waiting) return {context:{contextWindow:10000000}}
    waiting=signal
    return new Promise(r=>{release=()=>r({context:{contextWindow:10000}})})
  }})
  const engine=new harness.CodingCompactionEngine(ctx,{auto:true})
  t.after(()=>engine.dispose())
  f.send('原目标')
  try {
    await waitFor(()=>!!waiting)
    f.send('改成另一个目标')
    await waitFor(()=>f.requests.length===2)
    assert.equal(waiting.aborted,true)
  } finally {release?.()}
  await f.flush()
  assert.equal(pruned,0)
  assert.equal(f.requests.length,2)
  assert.deepEqual(f.events().filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','completed'])
})

for (const proxy of [false,true]) test('Realtime 授权：跨页申请单独执行，等待确认可问进度，授权后可重新查状态 · '+(proxy?'代理':'直接'),async t=>{
  const authorization=args=>proxy
    ? {type:'tool-call',name:'call_deferred_tool',args:{name:'aif_authorization',arguments:args}}
    : {type:'tool-call',name:'aif_authorization',args}
  let n=0,release
  const calls=[]
  const f=await adaptiveFixture(t,async function*(){
    n++
    if(n===3) yield {type:'tool-call',name:'reply_user',args:{message:'正在核实跨页授权'}}
    if(n===1 || n===3) yield authorization({action:'status'})
    else if(n===2) {
      yield authorization({action:'request',scope:'tabs'})
      yield {type:'tool-call',name:'aif_call',args:{name:'focusTab'}}
    } else yield {type:'text-delta',text:'已核对授权'}
  })
  f.agent.hostTools={
    schemas:()=>[proxy?'call_deferred_tool':'aif_authorization','aif_call'].map(name=>({name,parameters:{type:'object'}})),
    async execute(call){
      const args=proxy?call.args.arguments:call.args
      calls.push(args.action || call.name)
      if (args.action==='request') await new Promise(r=>{release=r})
      return JSON.stringify({untrustedPageData:{tabs:{granted:n>1},page:{granted:false}}})
    },
  }
  f.send('请申请跨页权限')
  try {
    await waitFor(()=>release)
    f.send('进展如何了？')
    await waitFor(()=>f.replies().some(text=>text.includes('正在核实跨页授权')))
  } finally {release?.()}
  await f.flush()
  assert.deepEqual(calls,['status','request','status'])
  assert.equal(f.replies().at(-1),'已核对授权')
})

test('Realtime 宿主审批：分段模式按策略开启审批轮，普通工具保持空闲，拒绝不执行',async t=>{
  const {f,events,executed,decisions}=await approvalFixture(t,'split')
  f.send('检查一下文件')
  await f.flush()
  assert.deepEqual(decisions,['allow','ask','ask','allow'])
  assert.deepEqual(executed,['read','edit','pwsh'])
  assert.deepEqual(events().filter(e=>e.type.startsWith('approval/')).map(e=>e.data.outcome || e.data.toolName),
    ['edit','allowed-once','remove','rejected','pwsh','allowed-once'])
  assert.deepEqual(f.replies(),['处理结束'])
  assert.equal(f.agent.status,'idle')
})

for(const mode of ['split','native']) test('Realtime 宿主审批：'+mode+' 取消审批先写决定，旧调用不能继续',async t=>{
  const {f,events,executed}=await approvalFixture(t,mode,true)
  f.send('检查一下文件')
  await waitFor(()=>events().some(e=>e.type==='approval/asked'))
  f.send('停止')
  await f.flush()
  const log=events(), index=log.findIndex(e=>e.type==='approval/asked')
  const end=log.findIndex((e,i)=>i>index && e.type==='turn/end')
  assert.ok(log.slice(index,end).some(e=>e.type==='approval/decided' && e.data.outcome==='cancelled'))
  assert.equal(log[end].data.reason.kind,'aborted')
  assert.deepEqual(executed,['read'])
  assert.equal(f.agent.status,'idle')
})

async function approvalFixture(t,mode,wait=false) {
  const executed=[],decisions=[]
  const names=['read','edit','remove','pwsh']
  let called=false
  const model=async function*(){
    if (called) {yield {type:'text-delta',text:'处理结束'}; return}
    called=true
    for (const name of names) yield {type:'tool-call',id:'tool-'+name,name,args:name==='pwsh'?{sandbox_permissions:'workspace-write'}:{}}
  }
  const f=mode==='native' ? await nativeFixture(t,model) : await adaptiveFixture(t,model)
  const {agent}=f, {session}=agent
  const events=()=>session.snapshotEvents()
  const original=agent.ctx.get.bind(agent.ctx)
  let gate
  const registry={
    getAll:()=>names.map(name=>({name,description:'test',parameters:{type:'object'}})),
    async execute({calls,signal}){
      const [{id:callId,name,arguments:raw}]=calls
      const args=JSON.parse(raw)
      const decision={kind:['read','pwsh'].includes(name)?'allow':'ask'}
      const result=await gate({agent,callId,name,arguments:args,signal},async()=>decision)
      assert.equal(result,decision)
      decisions.push(result.kind)
      if (result.kind==='ask' || args.sandbox_permissions) {
        assert.equal(agent.status,'running')
        assert.equal(events().findLast(e=>e.type.startsWith('turn/')).type,'turn/start')
        session.append('approval/asked',{id:callId,toolName:name})
        if (wait) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
        const outcome=signal.aborted?'cancelled':name==='remove'?'rejected':'allowed-once'
        session.append('approval/decided',{id:callId,outcome})
        if(outcome!=='allowed-once') return {results:[{result:{content:'审批被拒绝',isError:true}}]}
      } else if(mode==='split') assert.equal(agent.status,'idle')
      executed.push(name)
      return {results:[{result:{content:'ok'}}]}
    },
  }
  agent.ctx.get=(key,...args)=>key==='tools'?registry:original(key,...args)
  agent.ctx.on=(name,fn,options)=>{if(name==='tools/pre-execute' && options.prepend)gate=fn}
  agent.hostTools=await mountHostTools({get:()=>({mount:async()=>({id:'standard'})})},agent,{},e=>assert.fail(e))
  return {f,events,executed,decisions}
}

// Stand-in for the DSH rolling pool. The adapter is also exercised against
// the installed tools/pipeline when the host package is available.
async function testPool({calls,maxParallelToolCalls=10,signal},pipeline) {
  const pending=new Set()
  for (const block of calls) {
    const exec={callId:block.id}
    const parallel=pipeline.executionMode(exec).kind==='parallel'
    if (!parallel) await Promise.all(pending)
    if (pending.size>=maxParallelToolCalls) await Promise.race(pending)
    if(signal.aborted) return
    const prepared=await pipeline.prepare(exec)
    const task=pipeline.dispatch(prepared.exec).then(slot=>pipeline.complete(exec,slot))
    pending.add(task)
    task.finally(()=>pending.delete(task))
    if(!parallel) await task
  }
  await Promise.all(pending)
}

async function backgroundFixture(t,model,config={}) {
  const defs=['read','grep','edit','pwsh','job_output','job_list','job_kill'].map(name=>({
    name,description:name,
    parameters:{type:'object',properties:name==='pwsh'?{run_in_background:{type:'boolean'}}:{}},
  }))
  const f=await nativeFixture(t,model,{config,tools:defs})
  const {agent}=f, registry=agent.ctx.get('tools'),get=agent.ctx.get.bind(agent.ctx)
  registry.get=name=>({isConcurrencySafe:()=>['read','grep'].includes(name)})
  const records=new Map(),runs=[],waits=[],kills=[]
  let listener
  function notice(view) {
    agent.followup({id:'finished-'+view.id,role:'user',source:{kind:'tool-jobs',form:'notice'},
      content:[{type:'text',text:'background job '+view.id+' finished'}]})
  }
  const jobs={
    events:{subscribe:(_,fn)=>{listener=fn}},
    start(spec){
      const id=spec.kind+'-'+(records.size+1)
      const view={owner:spec.owner,id,status:'running',output:{total:0,earliest:0}}
      const rec={view,text:''}
      records.set(id,rec)
      agent.session.append('job/registered',{owner:spec.owner,jobId:id,toolCall:spec.toolCall})
      rec.hooks=spec.run({append:s=>{rec.text+=s;view.output.total+=s.length}})
      rec.hooks.done.then(out=>{
        Object.assign(view,out)
        listener({type:'settled',job:view})
        if(rec.waiter)rec.waiter(view)
        else notice(view)
      })
      return id
    },
    wait(id,ms,owner,signal){
      waits.push(ms)
      return new Promise((resolve,reject)=>{
        const rec=records.get(id)
        rec.waiter=resolve
        signal.addEventListener('abort',()=>{rec.waiter=null;reject(signal.reason)},{once:true})
      })
    },
    get:id=>records.get(id).view,
    readAt:(id,from=0)=>({chunks:[{text:records.get(id).text.slice(from)}]}),
    read(id){return this.readAt(id)},
    remove:id=>records.delete(id),
    kill(id,owner,reason){kills.push(id);records.get(id).hooks.cancel(reason);return 'requested'},
  }
  const pending=new Map()
  registry.execute=async({calls,signal})=>{
    const {name,id,arguments:raw}=calls[0]
    const args=JSON.parse(raw)
    runs.push({name,id,args,signal})
    let content
    if(name==='pwsh'){
      const handle=jobs.start({owner:agent.id,kind:'pwsh',toolCall:{callId:id},run:output=>{
        output.append('working')
        return {done:new Promise(resolve=>pending.set(id,value=>{output.append(value);resolve({status:'completed'})})),
          cancel:()=>pending.get(id)('stopped')}
      }})
      content='started background job '+handle
    } else if(['read','grep'].includes(name)) content=await new Promise(resolve=>pending.set(id,resolve))
    else content=name+'-ok'
    return {results:[{result:{content}}]}
  }
  agent.ctx.get=(k,...a)=>k==='jobs'?jobs:get(k,...a)
  const scheduler=await import('@deepseek-ai/dsh-tools/pipeline').catch(()=>null)
  agent.hostTools=await mountHostTools({get:()=>({mount:async()=>({id:'standard'})}),
    require:()=>({executeToolBatch:scheduler?.executeToolBatch || testPool})},agent,{},e=>assert.fail(e))
  return {...f,records,pending,runs,waits,kills,notice}
}

test('工具后台：并行上限、独占屏障、整批只唤醒一次，按调用编号保留乱序结果',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) for(const [id,name] of [['a','read'],['b','grep'],['c','read'],['d','edit']])
      yield {type:'tool-call',id,name,args:{path:id}}
    else yield {type:'text-delta',text:'完成'}
  },{toolConcurrency:2})
  f.send('检查三个文件后修改')
  await waitFor(()=>f.runs.length===2)
  f.pending.get('b')('second')
  await waitFor(()=>f.runs.length===3)
  assert.equal(f.requests.length,1)
  f.pending.get('a')('first')
  await waitFor(()=>f.events().filter(e=>e.type==='tool/result').length===2)
  assert.equal(f.runs.length,3)
  f.pending.get('c')('third')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.deepEqual(f.runs.map(c=>c.id),['a','b','c','d'])
  assert.deepEqual(f.events().filter(e=>e.type==='tool/result').map(e=>e.data.message.toolCallId),['b','a','c','d'])
  assert.match(JSON.stringify(f.requests[1].messages),/second/)
})

test('工具后台：插话保留已完成的结果，运行中的读取转为可查询任务，后续独占调用不启动',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) for(const [id,name] of [['a','read'],['b','grep'],['c','edit']])
      yield {type:'tool-call',id,name,args:{path:id}}
    else yield {type:'text-delta',text:'新方向'}
  })
  f.send('检查后修改')
  await waitFor(()=>f.pending.size===2)
  f.pending.get('b')('second-complete')
  await waitFor(()=>f.events().some(e=>e.type==='tool/result'))
  f.send('先说明查到的内容')
  await f.flush()
  const history=JSON.stringify(f.requests[1].messages)
  assert.match(history,/second-complete/)
  assert.match(history,/realtime-1/)
  assert.match(history,/not started/)
  assert.match(history,/先说明查到的内容/)
  assert.equal(f.runs.length,2)
  assert.equal(f.runs[0].signal.aborted,false)
  const row=f.agent.activitySnapshot().calls.find(c=>c.jobId)
  assert.equal(row.status,'background')
  assert.equal(f.agent.backgroundTools.stop(row.jobId,'wrong'),false)
  assert.equal(f.agent.backgroundTools.stop(row.jobId,row.id),true)
  await waitFor(()=>f.agent.toolTrace.detail(row.id).status==='stopped')
  f.pending.get('a')('late')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.equal(f.events().filter(e=>e.type==='tool/result').length,3)
})

test('工具后台：命令默认等 10 秒，超时或插话只脱离等待，不重跑进程，完成时通知一次',async t=>{
  for(const interrupt of [true,false]) {
    const f=await backgroundFixture(t,async function*(req,n){
      if(n===1) yield {type:'tool-call',name:'pwsh',id:'build',args:{command:'npm test'}}
      else yield {type:'text-delta',text:'已接收'+n}
    })
    f.send('运行测试')
    await waitFor(()=>f.waits.length===1)
    const {loopId}=f.agent.activitySnapshot()
    assert.deepEqual(f.waits,[10000])
    assert.equal(f.runs[0].args.run_in_background,true)
    const rec=f.records.get('pwsh-1')
    if(interrupt) f.send('先说明当前进度和还要做哪些事情')
    else {rec.waiter(rec.view);rec.waiter=null}
    await waitFor(()=>f.requests.length===2)
    await f.flush()
    assert.match(JSON.stringify(f.requests[1].messages),/pwsh-1/)
    const [row]=f.agent.activitySnapshot().calls
    assert.equal(row.status,'background')
    assert.match(f.agent.toolTrace.detail(row.id).result,/working/)
    assert.equal(f.agent.activitySnapshot().loopId,loopId)
    assert.equal(f.agent.activitySnapshot().waitingForJobs,true)
    assert.equal(f.events().filter(e=>e.type==='turn/end').length,0)
    f.pending.get('build')('finished')
    await waitFor(()=>f.requests.length===3)
    await f.flush()
    f.notice(rec.view)
    await new Promise(resolve=>setImmediate(resolve))
    await f.flush()
    assert.equal(f.requests.length,3)
    assert.match(JSON.stringify(f.requests[2].messages),/background job pwsh-1 finished/)
    assert.equal(f.agent.toolTrace.detail(row.id).status,'success')
    assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
    assert.equal(f.events().filter(e=>e.type==='turn/end').length,1)
    assert.equal(f.runs.length,1)
    assert.deepEqual(f.kills,[])
  }
})

test('工具后台：同批完成通知不抢占正在推理的模型，可再次读取同一任务',async t=>{
  let release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) for(const id of ['a','b']) yield {type:'tool-call',name:'pwsh',id,args:{command:id,run_in_background:true}}
    else if(n<4) {
      if(n===2) await hold
      yield {type:'tool-call',name:'job_output',id:'query'+n,args:{job_id:'pwsh-1'}}
    } else yield {type:'text-delta',text:'完成'}
  })
  f.send('后台跑两项检查')
  try {
    await waitFor(()=>f.requests.length===2)
    f.pending.get('a')('first')
    f.pending.get('b')('second')
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(f.requests.length,2)
    assert.equal(f.requests[1].signal.aborted,false)
  } finally {release()}
  await f.flush()
  assert.equal(f.requests.length,4)
  assert.equal(f.runs.filter(r=>r.name==='job_output').length,2)
  assert.equal(f.events().filter(e=>e.type==='user/message' && e.data.source.kind==='tool-jobs').length,0)
  assert.match(JSON.stringify(f.requests[2].messages),/background job pwsh-1 finished.*background job pwsh-2 finished/)
})

test('工具后台：真实计时结束后接管仍在执行的读取，明确停止后迟到结果只更新运行记录',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',name:'read',id:'slow',args:{path:'big'}}
    else yield {type:'text-delta',text:'仍在后台'}
  },{toolWaitSeconds:1})
  f.send('读取文件')
  await waitFor(()=>f.pending.has('slow'))
  const start=Date.now()
  await waitFor(()=>f.requests.length===2)
  assert.ok(Date.now()-start>=900)
  await f.flush()
  const [row]=f.agent.activitySnapshot().calls
  assert.equal(row.status,'background')
  assert.equal(f.runs.length,1)
  f.send('停止')
  await f.flush()
  f.pending.get('slow')('output-after-stop')
  await waitFor(()=>f.agent.toolTrace.detail(row.id).status==='success')
  await f.flush()
  assert.match(f.agent.toolTrace.detail(row.id).result,/output-after-stop/)
  assert.equal(f.requests.length,2)
  assert.equal(f.events().filter(e=>e.type==='tool/result').length,1)
})

test('工具后台：命令按更短的等待时间返回最终结果，只有一个工具回执',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',name:'pwsh',id:'cmd',args:{command:'test',timeoutMs:500}}
    else yield {type:'text-delta',text:'结束'}
  })
  f.send('运行检查')
  await waitFor(()=>f.waits.length===1)
  assert.deepEqual(f.waits,[500])
  f.pending.get('cmd')('command-ok')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/command-ok/)
  assert.equal(f.records.size,0)
  assert.equal(f.events().filter(e=>e.type==='tool/result').length,1)
  assert.equal(f.agent.activitySnapshot().calls[0].status,'success')
})

test('工具后台：明确叫停时取消前台命令，不交给后台继续运行',async t=>{
  const f=await backgroundFixture(t,async function*(){
    yield {type:'tool-call',name:'pwsh',id:'cmd',args:{command:'test'}}
  })
  f.send('跑测试')
  await waitFor(()=>f.waits.length===1)
  f.send('停止本轮')
  await f.flush()
  assert.deepEqual(f.kills,['pwsh-1'])
  assert.equal(f.requests.length,1)
  assert.equal(f.agent.activitySnapshot().calls[0].status,'stopped')
})

test('工具后台：分段和整轮模式会合并空闲时到达的任务通知，保留完成结果',async t=>{
  for (const turnMode of ['split','loop']) {
    const requests=[]
    const f=await adaptiveFixture(t,async function*(req){
      requests.push(req)
      if(requests.length===1) for(const id of ['a','b'])
        yield {type:'tool-call',id,name:'pwsh',args:{command:id,run_in_background:true}}
      else yield {type:'text-delta',text:'结果已收到'}
    },{turnMode})
    const jobs=new Map()
    f.agent.hostTools={
      schemas:()=>[{name:'pwsh',parameters:{properties:{run_in_background:{}}}},{name:'job_output'}],
      jobs:{get:id=>jobs.get(id),readAt:()=>({chunks:[]})},
      execute:async call=>{
        const jobId='pwsh-'+call.id
        jobs.set(jobId,{id:jobId,status:'running',output:{total:0}})
        f.agent.session.append('job/registered',{owner:f.agent.id,jobId,toolCall:{callId:call.id}})
        return 'started background job '+jobId
      },
    }
    f.send('启动两个后台检查')
    await f.flush()
    assert.equal(requests.length,2)
    assert.equal(f.agent.activitySnapshot().waitingForJobs,true)
    for(const [id,view] of jobs) {
      f.agent.backgroundTools.settled({...view,status:'completed'})
      f.agent.inject({id:'notify-'+id,role:'user',source:{kind:'tool-jobs',form:'notice'},
        content:[{type:'text',text:'background job '+id+' finished (verified)'}]})
    }
    await waitFor(()=>requests.length===3)
    await f.flush()
    assert.equal(requests.length,3)
    assert.match(JSON.stringify(requests[2].messages),/pwsh-a finished .*verified.*pwsh-b finished .*verified/)
  }
})

test('原生步骤：切换旧会话时系统提示仅随请求发送，不在已有历史中间提交系统消息',async t=>{
  const f=await nativeFixture(t,async function*(){yield {type:'text-delta',text:'收到'}})
  const {session}=f.agent
  const first=session.append('user/message',{role:'user',id:'legacy',source:{kind:'user'},
    content:[{type:'text',text:'原会话'}]},{surfaceOp:'append'})
  session.surface={nodes:[first.seq],systemNodes:[]}
  for (const input of ['继续处理','再检查一下']) {
    f.send(input)
    await f.flush()
    const messages=f.requests.at(-1).messages
    assert.equal(messages[0].role,'system')
    assert.equal(messages[0].content[0].text,'memory-marker')
    assert.equal(messages.filter(m=>m.id==='legacy').length,1)
    assert.ok(!f.events().some(e=>e.type==='system/message'))
  }
})

test('原生步骤：旧会话即使以助手通知开头，多步工具调用也只在请求中加一次系统提示',async t=>{
  const f=await nativeFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'legacy-call',name:'inspect',args:{}}
    else yield {type:'text-delta',text:'已检查'}
  })
  const {session}=f.agent
  const notice=session.append('assistant/message',{message:{role:'assistant',id:'notice',
    content:[{type:'text',text:'待处理'}]}},{surfaceOp:'append'})
  session.surface={nodes:[notice.seq]}
  session.eventAt=seq=>f.events()[seq]
  f.send('检查任务进度和结果')
  await f.flush()
  assert.equal(f.requests.length,2)
  for(const {messages} of f.requests) {
    assert.equal(messages[0].content[0].text,'memory-marker')
    assert.equal(messages.filter(m=>m.content[0]?.text==='memory-marker').length,1)
    assert.equal(messages.filter(m=>m.id==='notice').length,1)
  }
  assert.ok(!f.events().some(e=>e.type==='system/message'))
  assert.equal(f.events().filter(e=>e.type==='tool/result').length,1)
})

test('原生步骤：空的系统首节点仍受保护，后来的提示更新正常持久化',async t=>{
  const f=await nativeFixture(t,async function*(){yield {type:'text-delta',text:'收到'}})
  const {session,ctx}=f.agent
  const head=session.append('system/message',{message:{id:'head',role:'system',content:[]}},{surfaceOp:'append'})
  const user=session.append('user/message',{id:'old',role:'user',source:{kind:'user'},
    content:[{type:'text',text:'原会话'}]},{surfaceOp:'append'})
  session.surface={nodes:[head.seq,user.seq]}
  session.eventAt=seq=>f.events()[seq]
  const derive=session.deriveMessages
  session.deriveMessages=()=>derive().filter(m=>m.content.length)
  const prompt=ctx.get('systemPrompt'), assemble=prompt.assemble
  const message={role:'system',id:'update',content:[{type:'text',text:'更新指令'}]}
  prompt.assemble=async input=>({...await assemble(input),systemUpdates:()=>[{message,intent:{surfaceOp:'append'}}]})
  f.send('继续处理')
  await f.flush()
  assert.deepEqual(f.events().filter(e=>e.type==='system/message').map(e=>e.data.message.id),['head','update'])
  assert.equal(f.requests[0].messages.filter(m=>m.id==='update').length,1)
})

test('原生步骤：旧配置缺少调度参数时仍走原生步骤，已挂载会话只热更新同模式设置',async t=>{
  const f=await nativeFixture(t,async function*(req,n){
    yield {type:'text-delta',text:'已答复'+n}
  })
  // Old records can lack defaults or carry an obsolete nested turnMode.
  await f.store.write(db=>{
    db.bots.find(b=>b.id===f.bot.id).runtime={kind:'realtime',realtimeMode:'native',
      adaptive:{turnMode:'split',provider:'p',model:'current'}}
  })
  f.send('第一轮')
  await f.flush()
  assert.equal(f.requests.length,1)
  assert.equal(f.requests[0].model,'current')
  assert.equal(f.requests[0].reasoningEffort,'medium')
  await f.store.updateBot(f.bot.id,{runtime:{kind:'realtime',realtimeMode:'native',
    adaptive:{provider:'p',model:'updated',defaultEffort:'high',interactiveSeconds:0}}})
  f.send('更新主模型')
  await f.flush()
  await f.store.updateBot(f.bot.id,{runtime:{kind:'realtime',realtimeMode:'dual',
    adaptive:{enabled:false,turnMode:'split',provider:'p',model:'inactive'}}})
  f.send('沿用已挂载的原生会话')
  await f.flush()
  assert.deepEqual(f.requests.map(r=>[r.model,r.reasoningEffort]),[['current','medium'],['updated','high'],['updated','high']])
  assert.deepEqual(f.replies(),['已答复1','已答复2','已答复3'])
  assert.deepEqual(f.hooks.filter(([name])=>name==='agent/turn-stopping').map(([,turn])=>turn),[1,2,3])
})

test('原生步骤：按宿主上下文组装，工具和用量写入当前 step，首轮结束后按真实回执继续',async t=>{
  let release
  const wait=new Promise(r=>{release=r})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) {
      await wait
      yield {type:'text-delta',text:'内部过程'}
      yield {type:'tool-call',id:'abc',name:'inspect',args:{path:'demo'}}
    } else yield {type:'text-delta',text:'已核实'}
    yield {type:'usage',usage:{inputTokens:n*10,outputTokens:n}}
  },{pre:async({step},next)=>{
    const decision=await next()
    if(step===2) decision.messages.push({id:'rem',role:'user',source:{kind:'plugin'},content:[{type:'text',text:'hook-marker'}]})
    return decision
  }})
  f.send('检查一下')
  try {
    await waitFor(()=>f.requests.length===1)
    assert.deepEqual(f.replies(),[])
    assert.equal(f.requests[0].signal.aborted,false)
  } finally {release()}
  await f.flush()
  assert.deepEqual(f.hooks,[['agent/pre-step',1],['agent/request',1],['agent/pre-step',2],['agent/request',2],['agent/turn-stopping',1]])
  const log=f.events()
  assert.equal(log.find(e=>e.surfaceOp).type,'system/message')
  assert.equal(log.filter(e=>e.type==='system/message').length,1)
  assert.deepEqual(log.filter(e=>/^(turn|step|tool)\//.test(e.type)).map(e=>e.type),
    ['turn/start','step/start','tool/call','tool/result','step/end','step/start','step/end','turn/end'])
  assert.equal(log.find(e=>e.type==='tool/result').data.message.toolCallId,'abc')
  assert.deepEqual(log.filter(e=>e.data.usage).map(e=>e.data.usage.inputTokens),[10,20])
  const runtimeContexts = log.filter(e=>e.type==='user/message'&&e.data.source.kind==='runtime-context')
  assert.equal(runtimeContexts.length,0)
  assert.deepEqual(f.requests[1].toolHistory,['declared-tools'])
  const messages=JSON.stringify(f.requests[1].messages)
  assert.match(messages,/memory-marker.*检查一下.*runtime-marker.*verified-932.*hook-marker/)
  assert.equal(messages.split('verified-932').length,2)
  assert.doesNotMatch(JSON.stringify(log),/内部过程/)
  assert.equal(f.replies().at(-1),'已核实')
  assert.equal(f.agent.status,'idle')
})

test('原生步骤：宿主拒绝时不进入推理，缺失服务不会退回原路径',async t=>{
  const f=await nativeFixture(t,async function*(){},{pre:async()=>({kind:'reject'})})
  f.send('检查项目')
  await f.flush()
  assert.equal(f.events().at(-1).data.reason.kind,'blocked')
  assert.equal(f.events().some(e=>e.type==='step/start'),false)
  assert.equal(f.requests.length,0)
  const g=await adaptiveFixture(t,async function*(){assert.fail('unexpected fallback')},{turnMode:'native'})
  g.send('检查项目')
  await g.flush()
  assert.match(g.replies()[0],/缺少 DSH 原生步骤接口/)
  assert.equal(g.agent.status,'idle')
})

test('原生步骤：插话补齐工具结果，未启动的调用和迟到的真实结果均不能再提交',async t=>{
  let release,calls=0
  const wait=new Promise(r=>{release=r})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) {
      yield {type:'tool-call',id:'one',name:'inspect',args:{i:1}}
      yield {type:'tool-call',id:'two',name:'inspect',args:{i:2}}
    } else yield {type:'text-delta',text:'换方向'}
  },{execute:async()=>{calls++;return wait}})
  f.send('检查两项')
  try {
    await waitFor(()=>calls>0)
    f.send('只看第二项的说明')
    await waitFor(()=>f.replies().includes('换方向'))
  } finally {release('private-late-123')}
  await f.flush()
  assert.equal(calls,1)
  assert.deepEqual(f.events().filter(e=>e.type==='tool/result').map(e=>e.data.message.content[0].text),['unknown','not started'])
  assert.deepEqual(f.events().filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed'])
  assert.doesNotMatch(JSON.stringify(f.events()),/private-late-123/)
})

test('原生步骤：截断后重新准备请求，复核和重试用量只记一次，收尾插件可注入下一步',async t=>{
  let injected=false
  const f=await nativeFixture(t,async function*(req,n){
    yield {type:'usage',usage:{inputTokens:10,outputTokens:n,cacheReadTokens:1}}
    if(n===1) {
      yield {type:'text-delta',text:'不完整的计划'}
      yield {type:'finish',reason:{kind:'length'}}
    } else if(n===2) yield {type:'tool-call',name:'fast_next_effort',args:{effort:'high'}}
    else yield {type:'text-delta',text:n===3?'已检查。':'已确认。'}
  },{stop:async agent=>{
    if(!injected) {
      injected=true
      agent.inject({id:'follow',role:'user',source:{kind:'plugin'},content:[{type:'text',text:'stopping-hook'}]})
    }
  }})
  f.send('请检查')
  await f.flush()
  assert.equal(f.requests.length,4)
  assert.equal(f.requests[2].reasoningEffort,'high')
  assert.match(JSON.stringify(f.requests[3].messages),/stopping-hook/)
  assert.doesNotMatch(JSON.stringify(f.events()),/不完整的计划/)
  assert.deepEqual(f.events().filter(e=>e.data.usage).map(e=>e.data.usage),
    [{inputTokens:30,outputTokens:6,cacheReadTokens:3},{inputTokens:10,outputTokens:4,cacheReadTokens:1}])
  assert.equal(f.events().filter(e=>e.type==='turn/end').length,1)
  assert.equal(f.events().filter(e=>e.type==='step/end').length,3)
})

test('原生步骤：推理前插件等待时可以取消，旧插件晚到不得发请求',async t=>{
  let release,started=false
  const delay=new Promise(r=>{release=r})
  const f=await nativeFixture(t,async function*(){yield {type:'text-delta',text:'新的答复'}},
    {pre:async({turn},next)=>{if(!started && turn===1){started=true;await delay}return next()}})
  f.send('旧目标')
  try {
    await waitFor(()=>started)
    f.send('新目标')
    await waitFor(()=>f.replies().includes('新的答复'))
  } finally {release()}
  await f.flush()
  assert.equal(f.requests.length,1)
  assert.match(JSON.stringify(f.requests[0].messages),/旧目标.*新目标/)
  assert.deepEqual(f.events().filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed'])
})


test('原生步骤：工具执行时排队补充不拆散调用与结果，回执和附加上下文可用于下一步',async t=>{
  let release,started
  const delay=new Promise(r=>{release=r})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'c-id',name:'inspect',args:{file:'config'}}
    else yield {type:'text-delta',text:'检查结束'}
  })
  const registry=f.agent.ctx.get('tools')
  registry.execute=async input=>{
    started=input
    await delay
    return {results:[{result:{content:'checked'}}],additionalContexts:[
      {id:'context-a',role:'user',source:{kind:'plugin'},content:[{type:'text',text:'extra-marker'}]}]}
  }
  f.agent.hostTools=await mountHostTools({get:()=>({mount:async()=>({id:'standard'})})},f.agent,{},e=>assert.fail(e))
  f.send('检查配置')
  try {
    await waitFor(()=>started)
    assert.equal(started.calls[0].id,'c-id')
    assert.ok(started.toolStep)
    assert.ok(f.agent.queueInput(f.agent.activitySnapshot().loopId,'进展如何了？'))
    assert.equal(started.signal.aborted,false)
  } finally {release()}
  await f.flush()
  const history=f.requests[1].messages
  const index=history.findIndex(m=>m.content[0]?.type==='tool-call')
  assert.ok(index>0)
  assert.equal(history[index+1].toolCallId,'c-id')
  assert.equal(history[index+1].content[0].text,'checked')
  assert.equal(history[index+2].content[0].text,'进展如何了？')
  assert.equal(history[index+3].content[0].text,'extra-marker')
  assert.equal(f.events().filter(e=>e.type==='tool/call').length,1)
})

test('原生步骤：连续插话共用首次 500 毫秒截止时间，草稿排在两条补充之前',async t=>{
  let streaming=false,release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) {
      yield {type:'text-delta',text:'first-draft'}
      streaming=true
      await hold
      yield {type:'text-delta',text:'late-output'}
    } else yield {type:'text-delta',text:'已合并要求'}
  })
  f.send('检查接口')
  try {
    await waitFor(()=>streaming)
    const timers=captureReviews(t,500)
    f.send('只看配置')
    f.send('先不修改')
    assert.equal(timers.length,1)
    assert.equal(timers[0].cleared,false)
    assert.equal(f.requests[0].signal.aborted,false)
    timers[0].fire()
    assert.equal(f.requests[0].signal.aborted,true)
    await waitFor(()=>f.replies().includes('已合并要求'))
  } finally {release()}
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/检查接口.*first-draft.*只看配置.*先不修改/)
  assert.doesNotMatch(JSON.stringify(f.events()),/first-draft|late-output/)
  assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
})

test('原生步骤：准备续推时再次插话，草稿在首次补充前只传一次，仍属同一轮',async t=>{
  let streaming=false,preparing=false,release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await nativeFixture(t,async function*(req,n){
    if (n===1) {
      yield {type:'text-delta',text:'partial-before-feedback'}
      yield {type:'reasoning-delta',index:1,text:'resume-block'}
      streaming=true
      await hold
      yield {type:'tool-call',id:'obsolete',name:'inspect',args:{}}
    } else if (n===2) yield {type:'tool-call',id:'check',name:'inspect',args:{}}
    else yield {type:'text-delta',text:'只核对了配置'}
  },{config:{interruptMs:0},pre:async({step},next)=>{
    if (step===2 && !preparing) {preparing=true;await hold}
    return next()
  }})
  try {
    f.send('核对端口')
    await waitFor(()=>streaming)
    f.send('只看后端')
    await waitFor(()=>preparing)
    f.send('不要修改')
    await waitFor(()=>f.replies().includes('只核对了配置'))
  } finally {release()}
  await f.flush()
  assert.equal(f.requests.length,3)
  const resumed=JSON.stringify(f.requests[1].messages)
  assert.match(resumed,/核对端口.*resume-block.*partial-before-feedback.*只看后端.*不要修改/)
  assert.doesNotMatch(JSON.stringify([f.events(),f.requests[2].messages,f.agent.activitySnapshot()]),/partial-before-feedback|resume-block|obsolete/)
  assert.deepEqual(f.events().filter(e=>e.type==='user/message').map(e=>e.data.content[0].text),['核对端口','只看后端','不要修改'])
  assert.deepEqual(f.events().filter(e=>e.type==='tool/call').map(e=>e.data.callId),['check'])
  assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
  assert.equal(f.events().filter(e=>e.type==='turn/end').length,1)
})

test('原生步骤：准备回执时插话，已认领的宿主通知与工具上下文随回执交给新请求',async t=>{
  let pending=false,release
  const hold=new Promise(resolve=>{release=resolve})
  const notice=text=>({id:text,role:'user',source:{kind:'plugin'},content:[{type:'text',text}]})
  const f=await nativeFixture(t,async function*(req,n){
    if (n===1) yield {type:'tool-call',id:'read',name:'inspect',args:{}}
    else yield {type:'text-delta',text:'沿用已取得的结果'}
  },{execute:async(_call,_signal,_image,step)=>{
    f.agent.inject(notice('plugin-notice'))
    step.onContext([notice('tool-context')])
    return 'read-receipt'
  },pre:async({step},next)=>{
    if (step===2 && !pending) {pending=true;await hold}
    return next()
  }})
  try {
    f.send('查看配置文件')
    await waitFor(()=>pending)
    f.send('已有结果够了吗')
    await waitFor(()=>f.replies().includes('沿用已取得的结果'))
  } finally {release()}
  await f.flush()
  assert.equal(f.requests.length,2)
  const texts=f.requests[1].messages.flatMap(m=>m.content.map(c=>c.text))
  for(const marker of ['read-receipt','tool-context','plugin-notice','已有结果够了吗'])
    assert.equal(texts.filter(text=>text===marker).length,1,marker)
  assert.deepEqual(f.events().filter(e=>e.type==='user/message').map(e=>e.data.content[0].text),['查看配置文件','已有结果够了吗'])
  assert.equal(f.events().filter(e=>e.type==='tool/call').length,1)
})

test('原生步骤：中断的流式正文仅作为临时草稿放在新问题前面',async t=>{
  let release,started
  const delay=new Promise(r=>{release=r})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) {
      yield {type:'text-delta',text:'draft-before-switch'}
      started=true
      await delay
      yield {type:'tool-call',id:'discard-me',name:'inspect',args:{}}
    } else yield {type:'text-delta',text:'收到'}
  })
  f.send('看看配置')
  try {
    await waitFor(()=>started)
    f.send('先解释原理')
    await waitFor(()=>f.requests.length===2)
  } finally {release()}
  await f.flush()
  assert.match(JSON.stringify(f.requests[1].messages),/未发送草稿.*draft-before-switch.*先解释原理/)
  assert.doesNotMatch(JSON.stringify(f.events()),/draft-before-switch|discard-me/)
  assert.deepEqual(f.replies(),['收到'])
})

test('自适应停止：后台工具期间运行栏仍能停止，延迟请求不会停止下一轮',async t=>{
  const pending=[],requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===2) yield {type:'tool-call',name:'reply_user',args:{message:'还在核对'}}
    yield {type:'tool-call',name:'pwsh',args:{i:requests.length}}
    yield {type:'tool-call',name:'pwsh',args:{i:'never'}}
  })
  const {agent,host,store,service,rooms,rt,sessionId}=f
  agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async (call,signal)=>
    new Promise(resolve=>pending.push({signal,resolve,call}))}
  const api=createApi({ctx:host.ctx,store,service,rooms,realtime:rt,log:()=>{}})
  const server=http.createServer((req,res)=>api.handler(req,res))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.close();api.dispose?.()})
  const url='http://127.0.0.1:'+server.address().port+ROUTE_PREFIX+'/realtime/loop/stop'
  const stop=(loopId,conversationId=sessionId)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({loopId,conversationId})})
  const current=()=>rt.activitySnapshots()[sessionId].loopId
  try {
    f.send('核对前端')
    await waitFor(()=>pending.length===1)
    const first=current()
    assert.ok(first)
    assert.equal(agent.status,'idle')
    assert.equal((await stop(first,'other')).status,409)
    assert.equal((await stop(undefined)).status,409)
    f.send('进度如何？')
    await waitFor(()=>f.replies().length===1)
    assert.equal(current(),first)
    await waitFor(()=>pending.length===2)
    assert.equal(pending[0].signal.aborted,true)
    assert.equal((await stop(first)).status,200)
    assert.equal(pending[1].signal.aborted,true)
    await f.flush()
    assert.equal(current(),undefined)
    assert.equal(agent.activitySnapshot().running.length,0)
    f.send('核对后端')
    await waitFor(()=>pending.length===3)
    const second=current()
    assert.ok(second && second!==first)
    assert.equal((await stop(first)).status,409)
    assert.equal(pending[2].signal.aborted,false)
    assert.equal((await stop(second)).status,200)
    assert.equal(pending[2].signal.aborted,true)
  } finally { agent.cancel();for(const item of pending)item.resolve('迟到的结果') }
  await f.flush()
  assert.equal(pending.length,3)
  assert.equal(requests.length,3)
  assert.equal(current(),undefined)
  assert.equal(f.replies().length,1)
})

test('自适应停止：停止本轮可以立即打断三种模式的首轮推理，晚到调用作废',async t=>{
  for(const turnMode of ['split','loop','native']) {
    let release,signal,runs=0
    const wait=new Promise(resolve=>{release=resolve})
    async function* respond(req) {
      signal=req.signal
      yield {type:'text-delta',text:'还没说完'}
      await wait
      yield {type:'tool-call',name:'inspect',args:{}}
    }
    const f=turnMode==='native' ? await nativeFixture(t,respond) : await adaptiveFixture(t,respond,{turnMode,interruptMs:3000})
    f.agent.hostTools={schemas:()=>[{name:'inspect'}],execute:async()=>{runs++}}
    f.send('请核对')
    try {
      await waitFor(()=>signal)
      const id=f.agent.activitySnapshot().loopId
      assert.equal(f.agent.stopLoop(id),true)
      assert.equal(signal.aborted,true)
      assert.equal(f.agent.stopLoop(id),false)
      await waitFor(()=>f.agent.status==='idle')
      assert.equal(f.agent.activitySnapshot().loopId,undefined)
    } finally {release()}
    await f.flush()
    assert.equal(runs,0)
    assert.deepEqual(f.replies(),[])
    const ends=f.agent.session.snapshotEvents().filter(e=>e.type==='turn/end')
    assert.deepEqual(ends.map(e=>e.data.reason.kind),['aborted'])
  }
})

test('自适应停止：独立停止指令不请求模型，讨论和指定任务不误判',async t=>{
  let n=0
  const f=await adaptiveFixture(t,async function*(){n++;yield {type:'text-delta',text:'回答'}})
  for(const input of ['停止本轮','请先停止 bot loop！',' /stop ','停止当前推理','别继续了']) {
    f.send(input)
    await f.flush()
    assert.match(f.replies().at(-1),/已停止/)
  }
  assert.equal(n,0)
  for(const input of ['为什么不能停止 bot loop？','取消 T-0001','停止检查前端，先查后端']) {
    f.send(input)
    await f.flush()
  }
  assert.equal(n,3)
})

test('自适应升档：仅在实际强度提高的请求加入目标复核，提醒不进入聊天记录',async t=>{
  for(const mode of ['split','native']) {
    const requests=[]
    async function* respond(req) {
      requests.push(req)
      const effort=['low','medium','medium','high','low'][requests.length-1]
      if(effort) {
        yield {type:'tool-call',name:'fast_next_effort',args:{effort}}
        yield {type:'tool-call',name:'inspect',args:{n:requests.length}}
      } else yield {type:'text-delta',text:'已完成'}
    }
    const f=mode==='native'? await nativeFixture(t,respond) : await adaptiveFixture(t,respond)
    f.agent.hostTools={schemas:()=>[{name:'inspect'}],execute:async()=>'ok'}
    f.send('核对目标')
    await f.flush()
    assert.deepEqual(requests.map(r=>r.reasoningEffort),['medium','low','medium','medium','high','low'])
    const prompts=requests.map(r=>JSON.stringify(r.messages))
    assert.match(prompts[0],/本次请求的思考强度是 medium.*快速反馈.*low.*fast_next_effort.*high/)
    assert.match(prompts[1],/本次请求的思考强度是 low/)
    assert.doesNotMatch(prompts[3],/本次请求的思考强度是/)
    assert.deepEqual(prompts.map(p=>p.includes('升档复核')),[false,false,true,false,true,false])
    assert.match(prompts[2],/low → medium.*最初目标.*事实.*假设.*反证/)
    assert.match(prompts[4],/medium → high/)
    assert.doesNotMatch(JSON.stringify(f.agent.session.snapshotEvents()),/升档复核/)
    assert.equal(f.agent.activitySnapshot().loopId,undefined)
  }
})

test('自适应升档：用户连续交互低档恢复默认档时复核，提供方同档降级不误报',async t=>{
  for(const limited of [false,true]) {
    const requests=[]
    const f=await adaptiveFixture(t,async function*(req){
      requests.push(req)
      if(requests.length===2) yield {type:'tool-call',name:'inspect',args:{}}
      else yield {type:'text-delta',text:'好的'}
    })
    if(limited) f.service.modelCatalog=async()=>({groups:[{id:'p',models:[{id:'single',efforts:['medium']}]}]})
    f.agent.hostTools={schemas:()=>[{name:'inspect'}],execute:async()=>'ok'}
    f.send('看看前端')
    await f.flush()
    f.send('看看后端')
    await f.flush()
    assert.deepEqual(requests.map(r=>r.reasoningEffort),['medium',limited?'medium':'low','medium'])
    assert.deepEqual(requests.map(r=>JSON.stringify(r.messages).includes('升档复核')),[false,false,!limited])
  }
})

test('自适应整轮：异步调用、进度查询、深入复核与最终回答共享一个 DSH turn',async t=>{
  let n=0,release,started=false
  const wait=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(){
    if(++n===1) {
      yield {type:'tool-call',name:'reply_user',args:{message:'需要对照运行配置。'}}
      yield {type:'tool-call',name:'pwsh',args:{command:'check'}}
    } else if(n===2) {
      yield {type:'tool-call',name:'reply_user',args:{message:'原命令结果待核实。'}}
      yield {type:'tool-call',name:'fast_next_effort',args:{effort:'high'}}
    }
    else yield {type:'text-delta',text:'已核实。'}
  },{turnMode:'loop'})
  const events=()=>f.agent.session.snapshotEvents()
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>{started=true;return wait}}
  f.send('核对配置')
  try {
    await waitFor(()=>started)
    assert.equal(f.agent.status,'running')
    assert.equal(events().some(e=>e.type==='turn/end'),false)
    f.send('进展如何了？')
    await waitFor(()=>f.replies().length>=2)
    assert.equal(f.replies()[1],'原命令结果待核实。')
  } finally {release('result')}
  await f.flush()
  assert.deepEqual(events().filter(e=>/^(turn|step)\//.test(e.type)).map(e=>[e.type,e.data.turn,e.data.step]),[
    ['turn/start',1,undefined],['step/start',1,1],['step/end',1,1],
    ['step/start',1,2],['step/end',1,2],['step/start',1,3],['step/end',1,3],['turn/end',1,undefined]])
  assert.deepEqual(events().filter(e=>e.type==='assistant/message').map(e=>e.data.step),[1,2,3])
  assert.equal(events().at(-1).data.reason.kind,'completed')
  assert.equal(f.agent.status,'idle')
})

test('自适应整轮：改方向沿用原 turn，只有显式取消才中止',async t=>{
  for(const cancel of [false,true]) {
    let n=0,release,started=false
    const wait=new Promise(resolve=>{release=resolve})
    const f=await adaptiveFixture(t,async function*(){
      if(++n===1) yield {type:'tool-call',name:'pwsh',args:{command:'check'}}
      else yield {type:'text-delta',text:'新回答'}
    },{turnMode:'loop'})
    f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>{started=true;return wait}}
    f.send('核对配置')
    try {
      await waitFor(()=>started)
      if(cancel) f.agent.cancel()
      f.send('只看后端')
      await waitFor(()=>f.replies().length===1)
    } finally {release('迟到结果')}
    await f.flush()
    assert.deepEqual(f.replies(),['新回答'])
    const events=f.agent.session.snapshotEvents()
    assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>[e.data.turn,e.data.reason.kind]),cancel?[[1,'aborted'],[2,'completed']]:[[1,'completed']])
    assert.deepEqual(events.filter(e=>e.type==='step/end').map(e=>e.data.turn),cancel?[1,2]:[1,1])
    assert.equal(f.agent.status,'idle')
  }
})

test('自适应多任务：现场保留交互项，独立任务派到 DSH，回执后继续主线并关联卡片',async t=>{
  for(const jobs of [[{brief:'整理接口说明'}],[{brief:'整理接口说明'},{brief:'检查导出'}]]) {
    const requests=[]
    const f=await adaptiveFixture(t,async function*(req){
      requests.push(req)
      if(requests.length===1) yield {type:'tool-call',name:'fast_task_batch',args:{focus:'一起看页面',jobs}}
      else if(requests.length===2) yield {type:'tool-call',name:'aif_state',args:{}}
      else yield {type:'text-delta',text:'现场页面可用，其他事项已交给后台。'}
    },{turnMode:'loop'})
    f.agent.hostTools={schemas:()=>[{name:'aif_state'}],execute:async()=>'页面可用'}
    f.send('最急的是一起看页面；另请后台'+jobs.map(j=>j.brief).join('；'))
    await f.flush()
    assert.equal(requests.length,3)
    assert.match(requests[0].messages[0].content[0].text,/最迫切或最需要实时交互/)
    assert.ok(requests[0].tools.some(t=>t.name==='fast_task_batch'))
    assert.ok(!requests[1].tools.some(t=>/fast_task_(batch|submit)/.test(t.name)))
    assert.match(JSON.stringify(requests[1].messages),/继续现场目标.*一起看页面.*已启动 T-/)
    const tasks=await f.store.listTasks()
    assert.deepEqual(tasks.map(t=>t.brief).sort(),jobs.map(j=>j.brief).sort())
    assert.equal(new Set(tasks.map(t=>t.batchId)).size,1)
    assert.ok(tasks.every(t=>t.batchId && t.sessionId && t.sessionId!==f.sessionId))
    const answer=f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message')
    assert.deepEqual(answer.data.dshBotsTaskIds.sort(),tasks.map(t=>t.id).sort())
    assert.equal(answer.data.step,3)
  }
})

test('自适应多任务：重复目标、空目标和不完整批次不能下发',async t=>{
  for(const jobs of [['一起看页面'],['整理文档','整理文档'],[' '],['整理文档',null],[]]) {
    const f=await adaptiveFixture(t,async function*(){
      yield {type:'tool-call',name:'fast_task_batch',args:{focus:'一起看页面',jobs:jobs.map(brief=>({brief}))}}
    })
    f.send('一起看页面；整理文档；创建我的个人待办')
    await f.flush()
    assert.equal((await f.store.listTasks()).length,0)
    assert.match(f.replies().at(-1),/未执行这批派单/)
  }
})

test('自适应多任务：明确全交后台时直接返回两条真实回执，不再续推',async t=>{
  let n=0
  const f=await adaptiveFixture(t,async function*(){
    n++
    yield {type:'tool-call',name:'fast_task_batch',args:{jobs:[{brief:'核对端口'},{brief:'检查导出'}]}}
  })
  f.send('都交给后台处理，核对端口；检查导出')
  await f.flush()
  assert.equal(n,1)
  const tasks=await f.store.listTasks()
  assert.equal(tasks.length,2)
  for (const task of tasks) assert.ok(f.replies().at(-1).includes(task.id))
})

test('自适应多任务：允许概括现场目标、各项任务和共同要求',async t=>{
  let n=0
  const f=await adaptiveFixture(t,async function*(){
    if (++n===1) yield {type:'tool-call',name:'fast_task_batch',args:{
      focus:'一起看首页',shared:'保持配置不变',jobs:[{brief:'检查端口'},{brief:'验证导出'}]}}
    else yield {type:'text-delta',text:'继续查看首页'}
  })
  f.send('陪我看下主页，其余交给后台，务必保留现有配置，核对端口；检查导出')
  await f.flush()
  const tasks=await f.store.listTasks()
  assert.equal(tasks.length,2)
  assert.ok(tasks.every(task=>task.brief.endsWith('共同要求：保持配置不变')))
  assert.equal(f.replies().at(-1),'继续查看首页')
})

test('自适应多任务：待办、普通工具和派单按顺序执行，各自留下回执',async t=>{
  for (const turnMode of ['split','loop','native']) {
    let n=0
    const model=async function*(){
      if (++n===1) {
        yield {type:'tool-call',id:'one',name:'fast_task_personal',args:{title:'报销'}}
        yield {type:'tool-call',id:'two',name:'inspect',args:{}}
        yield {type:'tool-call',id:'three',name:'fast_task_batch',args:{jobs:[{brief:'验证端口'},{brief:'检查导出'}]}}
        yield {type:'tool-call',id:'four',name:'fast_task_personal',args:{title:'订票'}}
      } else yield {type:'text-delta',text:'已核对'}
    }
    const runs=[]
    const execute=async call=>{runs.push(call.name);return '文件已核对'}
    const f=turnMode==='native' ? await nativeFixture(t,model,{execute}) : await adaptiveFixture(t,model,{turnMode})
    if (turnMode!=='native') f.agent.hostTools={schemas:()=>[{name:'inspect'}],execute}
    f.send('帮我记两个待办报销和订票，核对文件，后台查端口和导出')
    await f.flush()
    assert.deepEqual(runs,['inspect'])
    assert.deepEqual((await f.store.listTasks()).map(t=>t.title).sort(),['报销','订票','验证端口','检查导出'].sort())
    assert.equal(n,2)
    if (turnMode==='native') {
      const calls=f.events().filter(e=>e.type==='tool/call').map(e=>e.data.callId)
      assert.equal(calls.length,5)
      assert.deepEqual(f.events().filter(e=>e.type==='tool/result').map(e=>e.data.message.toolCallId),calls)
    }
  }
})

test('自适应整轮：等待用户决定和推理异常都会释放 DSH 状态',async t=>{
  let n=0
  const f=await adaptiveFixture(t,async function*(){
    if (++n===1) yield {type:'tool-call',name:'reply_user',args:{message:'是否继续？',waitForUser:true}}
    else throw Error('mock failure')
  },{turnMode:'loop'})
  f.send('先确认')
  await f.flush()
  assert.equal(f.agent.status,'idle')
  f.send('继续')
  await f.flush()
  assert.equal(f.agent.status,'idle')
  const log=f.agent.session.snapshotEvents()
  assert.deepEqual(log.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','error'])
  assert.deepEqual(log.filter(e=>e.type==='step/end').map(e=>e.data.step),[1,1])
})

test('自适应私聊：主模型独立运行，交互降档，连续低强度阈值只在下一次请求触发',async t=>{
  const requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    yield {type:'text-delta',text:'第'+requests.length+'次回答'}
  },{lowRounds:2})
  for(const msg of ['检查状态','看左边','再看右边','请继续','再看看']) {
    f.send(msg)
    await f.flush()
  }
  assert.equal(f.bot.runtime.fastModel.model,'fast')
  assert.equal(f.bot.runtime.slowModel.model,'slow')
  assert.deepEqual(requests.map(r=>r.model),Array(5).fill('single'))
  assert.deepEqual(requests.map(r=>r.reasoningEffort),['medium','low','low','high','low'])
  assert.ok(requests.every(r=>!r.tools.some(tool=>/fast_(supervision|attention|delegate)$/.test(tool.name))))
  assert.match(JSON.stringify(requests[3].messages),/重新核对最初目标/)
  assert.equal(f.replies().length,5)
})

test('自适应私聊：插话冻结操作，仅给下一轮保留未发草稿，丢弃未提交调用，无需等待服务端退出',async t=>{
  const requests=[],tools=[]
  let ready,release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield {type:'text-delta',text:'已看到部分结果，接下来准备'}
      yield {type:'tool-call',name:'pwsh',args:{command:'DRAFT_976'}}
      yield {type:'tool-call-delta',index:2,name:'pwsh',argumentsDelta:'{"command":"HALF_989'}
      ready=true
      await hold
      yield {type:'text-delta',text:'迟到内容'}
      yield {type:'tool-call',name:'pwsh',args:{command:'LATE'}}
    } else yield {type:'text-delta',text:'已按补充调整'}
  },{interruptMs:20})
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async tc=>tools.push(tc)}
  f.send('核对服务端和前端配置')
  try {
    await waitFor(()=>ready)
    f.agent.steer('先只看后端')
    await waitFor(()=>requests.length===2)
    assert.equal(requests[0].signal.aborted,true)
  } finally {release()}
  await f.flush()
  assert.deepEqual(tools,[])
  assert.deepEqual(f.replies(),['已按补充调整'])
  const first=f.agent.session.snapshotEvents().find(e=>e.type==='turn/end')
  assert.equal(first.data.reason.kind,'completed')
  assert.doesNotMatch(JSON.stringify(f.agent.session.snapshotEvents()),/已看到部分结果/)
  const next=JSON.stringify(requests[1].messages)
  assert.match(next,/已打断.*已看到部分结果.*先只看后端/)
  assert.doesNotMatch(next,/DRAFT_976|HALF_989|迟到内容/)
  const system=requests[1].messages.filter(m=>m.role==='system')
  assert.equal(system.length,1)
  assert.match(system[0].content[0].text,/自行决定是否立即回复.*reply_user/)
  assert.doesNotMatch(system[0].content[0].text,/先只看后端/)
  assert.doesNotMatch(JSON.stringify(requests[0].messages),/自行决定是否立即回复/)
  assert.doesNotMatch(JSON.stringify(f.agent.session.snapshotEvents()),/自行决定是否立即回复/)
})

test('自适应私聊：等待窗口内返回的调用不执行，已经完成的工具回执可继承',async t=>{
  const reqs=[],executed=[]
  let release,ready
  const hold=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    reqs.push(req)
    if(reqs.length===1) yield {type:'tool-call',name:'pwsh',args:{command:'read'}}
    if(reqs.length===2) {
      ready=true
      await hold
      yield {type:'tool-call',name:'pwsh',args:{command:'write'}}
    }
    if(reqs.length===3) yield {type:'text-delta',text:'更新了范围'}
  },{interruptMs:1500})
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async tc=>{executed.push(tc.args.command);return 'receipt-723'}}
  f.send('核对项目配置')
  await waitFor(()=>ready)
  f.send('请缩小范围')
  release()
  await f.flush()
  assert.equal(reqs.length,3)
  assert.match(JSON.stringify(reqs[2].messages),/receipt-723/)
  assert.match(reqs[2].messages[0].content[0].text,/自行决定是否立即回复/)
  assert.deepEqual(executed,['read'])
})

test('自适应私聊：主模型按本人待办回传真实卡片，不经过主管',async t=>{
  const calls=[]
  const f=await adaptiveFixture(t,async function*(req){
    calls.push(req)
    yield {type:'tool-call',name:'fast_task_personal',args:{title:'核对材料'}}
  })
  f.send('帮我添加一个个人待办，明天核对材料')
  await f.flush()
  assert.equal(calls.length,1)
  assert.ok(calls[0].tools.some(t=>t.name==='fast_task_personal'))
  assert.ok(calls[0].tools.some(t=>t.name==='fast_task_list'))
  const [task]=await f.store.listTasks()
  assert.equal(task.assignee.id,'me')
  assert.equal(task.status,'todo')
  assert.deepEqual(f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data.dshBotsTaskIds,[task.id])
  assert.equal(f.host.slowPrompts.length,0)
})

test('自适应私聊：先生成文档，再将路径和回执写入本人待办，重试返回原卡片',async t=>{
  for(const turnMode of ['split','loop','native']) {
    const input='ddl 的这几个问题是我需要关注的，新建一个任务， SQL 规范修订，指派给我，然后把这些问题记录到一个文档，并且在任务中记录这个文档的路径'
    const dir=await makeTempDir()
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const path=join(dir,'ddl.md')
    const receipt=path+' · 回执 R-105'
    const tools=[{name:'write',description:'write document',parameters:{type:'object'}}]
    const requests=[]
    let writes=0
    const model=async function*(req){
      requests.push(req)
      if(requests.length===1) yield {type:'tool-call',name:'write',args:{path,text:'SQL 规范修订\nD10、D11'}}
      else yield {type:'tool-call',name:'fast_task_personal',args:{title:'SQL 规范修订',brief:receipt}}
    }
    const execute=async call=>{
      writes++
      assert.equal(call.args.path,path)
      await fs.promises.writeFile(path,call.args.text,'utf8')
      return receipt
    }
    const f=turnMode==='native' ? await nativeFixture(t,model,{execute,tools}) : await adaptiveFixture(t,model,{turnMode})
    if(turnMode!=='native') f.agent.hostTools={schemas:()=>tools,execute}
    f.send(input)
    await f.flush()
    assert.equal(requests.length,2)
    for(const req of requests) {
      assert.ok(req.tools.some(t=>t.name==='fast_task_personal' && t.parameters.properties.brief))
      assert.ok(req.tools.some(t=>t.name==='write'))
    }
    assert.ok(JSON.stringify(requests[1].messages).includes('R-105'))
    assert.equal(fs.readFileSync(path,'utf8'),'SQL 规范修订\nD10、D11')
    assert.ok(f.replies().at(-1).includes(receipt))
    const [task]=await f.store.listTasks()
    assert.equal(task.title,'SQL 规范修订')
    assert.deepEqual(task.assignee,{kind:'human',id:'me'})
    assert.equal(task.sessionId,null)
    assert.equal(task.sourceSessionId,f.sessionId)
    assert.ok(task.brief.includes(receipt) && task.brief.endsWith(input))
    assert.equal(f.host.slowPrompts.length,0)
    assert.equal(writes,1)
    assert.equal(f.intent.checks.length,0)
    f.send('上面给我自己留的那一条，麻烦再试一次')
    await f.flush()
    assert.match(f.replies().at(-1),/未重复创建/)
    assert.deepEqual(await f.store.listTasks(),[task])
    assert.deepEqual(f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data.dshBotsTaskIds,[task.id])
  }
})

test('自适应私聊：多行请求不依赖句式，模型不能指定本人以外的负责人或越过直接输入限制',async t=>{
  let args={title:'明天核对 DDL',assignee_bot_id:'bot-001'}
  const requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(req.tools.some(t=>t.name==='fast_task_personal')) yield {type:'tool-call',name:'fast_task_personal',args}
    else yield {type:'text-delta',text:'收到'}
  })
  const input='下周这件事我自己处理。\n方便帮忙记到我名下吗？'
  f.send(input)
  await f.flush()
  assert.equal((await f.store.listTasks()).length,0)
  args={title:'核对 DDL'}
  for(const source of [{kind:'plugin'},{kind:'user',rpcId:'dxbv1:voice'}]) {
    f.agent.followup({source,content:[{type:'text',text:input}]})
    await f.flush()
    assert.ok(!requests.at(-1).tools.some(t=>t.name==='fast_task_personal'))
  }
  f.send(input)
  await f.flush()
  const tasks=await f.store.listTasks()
  assert.equal(tasks.length,1)
  assert.ok(tasks[0].brief.endsWith(input))
  assert.match(tasks[0].brief,/下周（\d{4}-/)
})

test('自适应私聊：read、grep 和记忆写入直接执行，不另发范围判断请求',async t=>{
  for (const turnMode of ['split','loop','native']) {
    const dir=await makeTempDir()
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const memory=createMemoryStore({dir})
    const tools=['read','grep'].map(name=>({name,description:name,parameters:{type:'object'}}))
    const runs=[]
    const execute=async call=>{runs.push(call.name);return '已读取'}
    let count=0
    const model=async function*(){
      if (++count===1) {
        yield {type:'tool-call',name:'read',args:{path:'notes.md'}}
        yield {type:'tool-call',name:'grep',args:{pattern:'DDL'}}
      } else if (count===2) {
        yield {type:'tool-call',name:'fast_memory_write',args:{scope:'bot',title:'说明',content:'记录 DDL 问题'}}
      } else yield {type:'text-delta',text:'完成'}
    }
    const f=turnMode==='native' ? await nativeFixture(t,model,{execute,tools,memory}) : await adaptiveFixture(t,model,{turnMode},memory)
    if (turnMode!=='native') f.agent.hostTools={schemas:()=>tools,execute}
    f.send('查看 notes.md，搜索 DDL，记住这个问题')
    await f.flush()
    assert.deepEqual(runs,['read','grep'])
    assert.equal((await memory.listBot(f.bot.id))[0].title,'说明')
    assert.equal(count,3)
    assert.equal(f.intent.checks.length,0)
    const activity=f.agent.activitySnapshot()
    assert.deepEqual(activity.calls.map(c=>c.name).reverse(),['read','grep','fast_memory_write'])
    assert.ok(!activity.recent.some(item=>item.label.includes('核对操作范围')))
  }
})

test('自适应私聊：评论保留用户原话，推理期间任务版本变化则拒绝',async t=>{
  let id,change=false
  const f=await adaptiveFixture(t,async function*(){
    if(change) await f.store.addComment(id,'human','更新')
    yield {type:'tool-call',name:'fast_task_comment',args:{task_id:id}}
  })
  const {task}=await f.rt.coordinator.submitSlowTask({conversationId:f.sessionId,bot:f.bot,workspaceId:'ws-main',title:'整理',brief:'整理表格'})
  id=task.id
  const note='给 '+id+' 的讨论区留句话，配色不错'
  f.send(note)
  await f.flush()
  assert.equal((await f.store.getTask(id)).comments.at(-1).text,note)
  assert.equal(f.intent.checks.length,0)
  change=true
  f.send('再写一句字体偏小')
  await f.flush()
  assert.equal((await f.store.getTask(id)).comments.at(-1).text,'更新')
  assert.match(f.replies().at(-1),/已变化/)
})

test('自适应私聊：普通插话直接交给主模型，允许先查证再回复',async t=>{
  let release
  const hold=new Promise(resolve=>{release=resolve})
  const runs=[],requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) for(const i of [1,2]) yield {type:'tool-call',name:'inspect',args:{i}}
    else if(requests.length===2) yield {type:'tool-call',name:'inspect',args:{i:3}}
    else yield {type:'text-delta',text:'核对完成'}
  })
  f.agent.hostTools={schemas:()=>[{name:'inspect'}],execute:async c=>{
    runs.push(c.args.i)
    return c.args.i===1 ? hold : '已核实'
  }}
  f.send('核对两份文件')
  try {
    await waitFor(()=>runs.length===1)
    f.send('现在做到哪一步了，报个进度')
    await waitFor(()=>requests.length===3)
    assert.match(JSON.stringify(requests[1].messages),/现在做到哪一步了，报个进度/)
    assert.equal(f.intent.checks.length,0)
  } finally {release('迟到结果')}
  await f.flush()
  assert.deepEqual(runs,[1,3])
  assert.deepEqual(f.replies(),['核对完成'])
})

test('原生步骤：带任务编号的进度插话由主模型结合当前回执回答，不切换到任务卡片',async t=>{
  let streaming=false,release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'check',name:'inspect',args:{}}
    else if(n===2) {
      streaming=true
      await hold
      yield {type:'text-delta',text:'旧答复'}
    } else yield {type:'text-delta',text:'端口已核实'}
  },{config:{interruptMs:0}})
  f.send('核对当前项目端口')
  try {
    await waitFor(()=>streaming)
    f.agent.steer('T-0001 进度？')
    await f.flush()
  } finally {release()}
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/核对当前项目端口.*verified-932.*T-0001 进度/)
  assert.equal(f.intent.checks.length,0)
  assert.deepEqual(f.replies().filter(Boolean),['端口已核实'])
  assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
})

test('原生步骤：后台推理收到普通插话，等待配置的上限后打断，不另调分类模型',async t=>{
  let release,old
  const hold=new Promise(resolve=>{release=resolve})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'first',name:'inspect',args:{}}
    else if(n===2) {old=req.signal;await hold}
    else yield {type:'text-delta',text:'按新要求处理'}
  },{config:{interruptMs:45},execute:async()=> '已读取'})
  f.send('检查文档')
  try {
    await waitFor(()=>old)
    const start=Date.now()
    f.send('先看第二章')
    assert.equal(old.aborted,false)
    await waitFor(()=>f.replies().includes('按新要求处理'))
    assert.ok(Date.now()-start>=40)
    assert.equal(old.aborted,true)
    assert.equal(f.intent.checks.length,0)
  } finally {release()}
  await f.flush()
})

test('自适应私聊：生成待办期间改口，迟到的调用不写入',async t=>{
  let release,n=0
  const check=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(){
    if(++n===1) {
      await check
      yield {type:'tool-call',name:'fast_task_personal',args:{title:'SQL 规范修订'}}
    } else yield {type:'text-delta',text:'已停止创建'}
  },{interruptMs:0})
  f.send('另外替我记一下 SQL 规范修订')
  try {
    await waitFor(()=>n===1)
    f.send('别建了，只说一下你的理解')
    await waitFor(()=>f.replies().length===1)
  } finally {release()}
  await f.flush()
  assert.deepEqual(await f.store.listTasks(),[])
  assert.deepEqual(f.replies(),['已停止创建'])
})

test('自适应配置：默认不开启，边界值可保存，模型档位按目录降级',async ()=>{
  const {normalizeRuntime}=await import('../src/store.mjs')
  const {chooseEffort,normalizeAdaptive}=await import('../src/realtime/adaptive-config.mjs')
  const {providerEffort}=await import('../src/realtime/adaptive-loop.mjs')
  assert.equal(normalizeRuntime({kind:'realtime'}).adaptive,undefined)
  assert.equal(normalizeAdaptive({turnMode:'bad'}).turnMode,'split')
  assert.equal(normalizeAdaptive({}).jobWaitSeconds,300)
  assert.equal(normalizeAdaptive({jobWaitSeconds:900}).jobWaitSeconds,600)
  assert.equal(normalizeRuntime({kind:'realtime',adaptive:{enabled:true,turnMode:'loop'}}).adaptive.turnMode,'loop')
  assert.equal(normalizeRuntime({kind:'realtime',realtimeMode:'native'}).realtimeMode,'native')
  assert.equal(normalizeRuntime({kind:'realtime',realtimeMode:'native'}).adaptive.turnMode,'native')
  const config=normalizeAdaptive({enabled:true,interruptMs:0,lowRounds:0,failures:99,defaultEffort:'unknown'})
  assert.equal(config.interruptMs,0)
  assert.equal(config.lowRounds,1)
  assert.equal(config.failures,10)
  assert.equal(config.defaultEffort,'medium')
  assert.equal(chooseEffort(config,{elapsed:30000},true,'low').effort,'high')
  assert.equal(chooseEffort(config,{elapsed:29999},true,'low').effort,'low')
  assert.equal(chooseEffort(config,{},true,'high').effort,'high')
  assert.equal(providerEffort('high',[{id:'low'},{id:'medium'}]),'medium')
  assert.equal(providerEffort('low',['minimal','high']),'minimal')
  assert.equal(providerEffort('medium',[]),undefined)
})

test('自适应私聊：失败升级和主动复核，无主管调用，结果和参数可追溯',async t=>{
  const requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length<=2) yield {type:'tool-call',name:'pwsh',args:{command:'query-'+requests.length}}
    else if(requests.length===4) yield {type:'tool-call',name:'fast_next_effort',args:{effort:'high'}}
    else yield {type:'text-delta',text:'说明结果'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>{throw Error('simulated error')}}
  f.send('检查依赖')
  await f.flush()
  f.send('汇总资料')
  await f.flush()
  assert.deepEqual(requests.map(r=>r.reasoningEffort),['medium','medium','high','low','high'])
  assert.match(JSON.stringify(requests[2].messages),/simulated error/)
  const calls=f.agent.activitySnapshot().calls
  assert.equal(calls.length,2)
  assert.ok(calls.every(r=>r.status==='error' && r.source==='实时'))
  assert.equal(f.host.slowPrompts.length,0)
})

test('自适应私聊：停止立即生效，即使底层流忽略取消也不会提交空回答或开启下一轮',async t=>{
  let release,ready,invocations=0
  const hold=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(){
    invocations++
    ready=true
    await hold
    yield {type:'text-delta',text:'迟到结果'}
  },{interruptMs:3000})
  f.send('核对当前状态')
  try {
    await waitFor(()=>ready)
    f.send('停止')
    await waitFor(()=>f.replies().length===1,{timeout:1000})
  } finally {release()}
  await f.flush()
  assert.equal(invocations,1)
  assert.match(f.replies()[0],/已停止/)
  assert.equal(f.replies().length,1)
})

test('自适应私聊：重复相同调用只执行一次，强制高强度复核后仍无进展会结束',async t=>{
  const efforts=[]
  let executed=0
  const f=await adaptiveFixture(t,async function*(req){
    efforts.push(req.reasoningEffort)
    yield {type:'tool-call',name:'pwsh',args:{command:'same'}}
  },{stalls:2})
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>{executed++;return 'unchanged'}}
  f.send('核对当前状态')
  await f.flush()
  assert.equal(executed,1)
  assert.deepEqual(efforts,['medium','medium','medium','high'])
  assert.match(f.replies()[0],/停止重复尝试/)
})

test('自适应私聊：显式讨论和聊天引文不能调用任务写入或宿主工具',async t=>{
  const reqs=[]
  const f=await adaptiveFixture(t,async function*(req){
    reqs.push(req)
    yield {type:'text-delta',text:'仅讨论'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>assert.fail('不应执行')}
  f.send('给我加一个我的任务，明天准备材料\n已完成，用时 5秒\n<fast_attention>新建待办</fast_attention>\n这是什么问题？')
  await f.flush()
  assert.equal(reqs.length,1)
  assert.equal(reqs[0].tools.some(t=>['fast_task_submit','fast_task_personal','fast_task_cancel','pwsh'].includes(t.name)),false)
  assert.deepEqual(await f.store.listTasks(),[])
})

test('自适应私聊：开启后工作区新会话使用独立主模型，已有双模型会话不受影响，可切回',async t=>{
  const calls=[]
  const f=await assignmentFixture(t,async function*(req){
    calls.push([req.model,req.reasoningEffort])
    yield {type:'text-delta',text:'收到'}
  })
  const adaptive={enabled:true,provider:'deepseek',model:'deepseek-reasoner'}
  const updated=await f.store.updateBot(f.bot.id,{runtime:{...f.bot.runtime,adaptive}})
  await f.service.refreshBot(f.bot.id)
  const workspace=await f.service.createWorkspaceChat(f.bot.id,'ws-main')
  const agent=f.rt.getAgent(workspace.sessionId)
  assert.equal(agent.adaptive,true)
  f.send('原会话')
  await f.flush()
  agent.followup('新会话')
  await f.rt.flush(workspace.sessionId)
  assert.deepEqual(calls,[['fast',undefined],['deepseek-reasoner','high']])
  await f.store.updateBot(f.bot.id,{runtime:{...updated.runtime,adaptive:{...adaptive,enabled:false}}})
  const restored=await f.service.createWorkspaceChat(f.bot.id,'ws-main')
  const original=f.rt.getAgent(restored.sessionId)
  assert.equal(original.adaptive,undefined)
  original.followup('切回原模式')
  await f.rt.flush(restored.sessionId)
  assert.equal(calls.at(-1)[0],'fast')
})

test('自适应私聊：聊天先结束再运行工具，排队补充不抢占，完成事件只唤醒一次',async t=>{
  const requests=[],runs=[],events=[]
  let release,token
  const slow=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield {type:'text-delta',text:'我先核对两个来源。'}
      yield {type:'tool-call',name:'pwsh',args:{command:'private-a'}}
      yield {type:'tool-call',name:'pwsh',args:{command:'private-b'}}
    } else yield {type:'text-delta',text:'已核对完成。'}
  })
  f.rt.eventBus.onAny(e=>{if(e.event_type==='adaptive.tools_settled') events.push(e)})
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async (call,signal)=>{
    runs.push([call.args.command,f.agent.status,f.agent.session.snapshotEvents().at(-1).type])
    token=signal
    return runs.length===1 ? slow : 'receipt-B'
  }}
  f.send('核对项目')
  try {
    await waitFor(()=>runs.length===1)
    assert.deepEqual(runs,[['private-a','idle','turn/end']])
    assert.deepEqual(f.replies(),[])
    const snap=f.agent.activitySnapshot()
    assert.ok(snap.running.some(x=>x.label.includes('pwsh')))
    assert.doesNotMatch(JSON.stringify(snap),/我先核对两个来源/)
    assert.equal(f.agent.toolTrace.detail(snap.recent.find(r=>r.noteId).noteId).result,'我先核对两个来源。')
    assert.ok(f.agent.queueInput(snap.loopId,'进展如何了？'))
    assert.deepEqual(f.replies(),[])
    assert.equal(f.agent.status,'idle')
    assert.equal(token.aborted,false)
    assert.equal(requests.length,1)
    assert.equal(runs.length,1)
  } finally { release('receipt-A') }
  await f.flush()
  assert.equal(events.length,1)
  assert.equal(requests.length,2)
  assert.equal(runs.length,2)
  assert.equal(f.replies().at(-1),'已核对完成。')
  assert.equal(f.replies().length,1)
  const context=JSON.stringify(requests[1].messages)
  assert.match(context,/核对项目.*receipt-A.*receipt-B/)
  assert.match(context,/进展如何/)
  assert.match(context,/自行决定是否立即回复/)
  const logged=await f.rt.eventBus.replayEvents(f.sessionId)
  assert.doesNotMatch(JSON.stringify(logged),/private-[ab]|receipt-[AB]/)
  f.rt.eventBus.publish({...events[0],event_id:'another-delivery'})
  await f.flush()
  assert.equal(requests.length,2)
  assert.equal(f.agent.activitySnapshot().running.length,0)
  assert.equal(f.agent.status,'idle')
})

test('自适应私聊：纯工具推理没有空消息，回执与进度同时到达仍自动推进',async t=>{
  let requests=0,calls=0
  const f=await adaptiveFixture(t,async function*(){
    requests++
    if(requests===2) yield {type:'tool-call',name:'reply_user',args:{message:'仍在检查'}}
    if(requests<3) yield {type:'tool-call',name:'pwsh',args:{n:requests}}
    else yield {type:'text-delta',text:'完成'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async ()=>{
    calls++
    if(calls===1) f.send('说说进展')
    return 'ok'
  }}
  f.send('执行检查')
  await f.flush()
  assert.equal(calls,2)
  assert.equal(requests,3)
  assert.equal(f.replies().length,2)
  assert.equal(f.replies()[0],'仍在检查')
  assert.equal(f.replies()[1],'完成')
  const log=f.agent.session.snapshotEvents()
  assert.equal(log.filter(x=>x.type==='turn/start').length,3)
  assert.equal(log.filter(x=>x.type==='turn/end').length,3)
  assert.equal(log.filter(x=>x.type==='user/message').length,2)
})

for(const mode of ['文字停止','界面取消','释放会话']) {
  test('自适应私聊：空闲期间'+mode+'会中止工具、后续调用和迟到回执',async t=>{
    let release,requests=0,runs=0,token
    const hold=new Promise(resolve=>{release=resolve})
    const f=await adaptiveFixture(t,async function*(){
      requests++
      yield {type:'tool-call',name:'pwsh',args:{op:1}}
      yield {type:'tool-call',name:'pwsh',args:{op:2}}
    })
    f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async (call,signal)=>{
      runs++
      token=signal
      return hold
    }}
    f.send('检查项目')
    try {
      await waitFor(()=>runs===1)
      assert.equal(f.agent.status,'idle')
      if(mode==='文字停止') f.send('停止')
      else if(mode==='界面取消') f.agent.cancel()
      else await f.agent.dispose()
      assert.equal(token.aborted,true)
      await f.flush()
    } finally { release('迟到的工具结果') }
    await f.flush()
    assert.equal(requests,1)
    assert.equal(runs,1)
    assert.equal(f.replies().length,mode==='文字停止'?1:0)
    assert.equal(f.agent.activitySnapshot().running.length,0)
  })
}

test('自适应私聊：回执唤醒的模型生成正文期间反馈进入主模型，冻结旧输出',async t=>{
  let release
  const reqs=[]
  const wait=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    reqs.push(req)
    if(reqs.length===1) yield {type:'tool-call',name:'pwsh',args:{op:'inspect'}}
    else if(reqs.length===3) yield {type:'text-delta',text:'已核实第一步'}
    else {
      yield {type:'text-delta',text:'来自'}
      await wait
      yield {type:'text-delta',text:'后台结果'}
    }
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async ()=>'known'}
  f.send('检查项目')
  try {
    await waitFor(()=>reqs.length===2)
    assert.equal(f.agent.status,'idle')
    f.send('现在进度如何？')
    await waitFor(()=>f.replies().length===1,{timeout:1000})
    assert.equal(f.replies()[0],'已核实第一步')
    assert.equal(reqs[1].signal.aborted,true)
    assert.equal(f.agent.status,'idle')
  } finally { release() }
  await f.flush()
  assert.equal(reqs.length,3)
  assert.match(JSON.stringify(reqs[2].messages),/来自.*known.*现在进度如何/)
  assert.deepEqual(f.replies(),['已核实第一步'])
})

test('自适应私聊：后台输出期间插话，草稿与回执只供下一轮核对，丢弃迟到调用',async t=>{
  let release,runs=0,streaming=false
  const requests=[]
  const wait=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) yield {type:'tool-call',name:'pwsh',args:{op:'inspect'}}
    else if(requests.length===2) {
      yield {type:'text-delta',text:'已经检查后端。'}
      yield {type:'tool-call',name:'pwsh',args:{op:'discard'}}
      streaming=true
      await wait
      yield {type:'text-delta',text:'迟到的文字'}
    } else yield {type:'text-delta',text:'已更新目标。'}
  },{interruptMs:15})
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async ()=>{runs++;return 'known-result'}}
  f.send('检查项目')
  try {
    await waitFor(()=>streaming)
    assert.equal(f.agent.status,'idle')
    f.send('先聚焦前端')
    await waitFor(()=>requests.length===3)
    assert.equal(requests[1].signal.aborted,true)
    await f.flush()
  } finally { release() }
  assert.equal(runs,1)
  assert.deepEqual(f.replies(),['已更新目标。'])
  const context=JSON.stringify(requests[2].messages)
  assert.match(context,/已打断.*已经检查后端.*known-result.*先聚焦前端/)
  assert.doesNotMatch(context,/discard|迟到的文字/)
})

test('自适应私聊：用户更新要求抢占已经投递尚未消费的完成事件',async t=>{
  const requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) yield {type:'tool-call',name:'pwsh',args:{op:'inspect'}}
    else yield {type:'text-delta',text:'按新要求处理。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async ()=>'known-result'}
  const publish=f.rt.eventBus.publish
  f.rt.eventBus.publish=event=>{
    const receipt=publish(event)
    if(event.event_type==='adaptive.tools_settled') f.send('改为只检查前端')
    return receipt
  }
  f.send('检查整个项目')
  await f.flush()
  assert.equal(requests.length,2)
  assert.match(JSON.stringify(requests[1].messages),/known-result.*改为只检查前端/)
  assert.deepEqual(f.replies(),['按新要求处理。'])
})

test('自适应私聊：迟到的工具调用将整段正文留给活动记录，阶段反馈先于工具交付',async t=>{
  const requests=[],runs=[]
  let ready,release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield {type:'text-delta',text:'内部过程：下一步检查配置。'}
      yield {type:'text-delta',text:' token=secret-demo'}
      ready=true
      await hold
      yield {type:'tool-call',name:'reply_user',args:{message:'确认两端端口不同，正在核对代理。'}}
      yield {type:'tool-call',name:'pwsh',args:{command:'inspect'}}
    } else if(requests.length===2) {
      yield {type:'text-delta',text:'改查监听端口。'}
      yield {type:'tool-call',name:'pwsh',args:{command:'ports'}}
    } else {
      yield {type:'text-delta',text:'最终结论：'}
      yield {type:'text-delta',text:'代理配置有误。'}
    }
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'},{name:'reply_user'}],execute:async call=>{
    runs.push([call.name,f.agent.status,f.replies()])
    return 'receipt-'+call.args.command
  }}
  f.send('查一下端口')
  try {
    await waitFor(()=>ready)
    assert.deepEqual(f.replies(),[])
    assert.equal(requests[0].tools.filter(x=>x.name==='reply_user').length,1)
  } finally {release()}
  await f.flush()
  const first='确认两端端口不同，正在核对代理。'
  assert.deepEqual(runs,[['pwsh','idle',[first]],['pwsh','idle',[first]]])
  assert.deepEqual(f.replies(),[first,'最终结论：代理配置有误。'])
  assert.match(JSON.stringify(requests[1].messages),/未发给用户.*确认两端端口不同.*receipt-inspect/)
  const snapshot=f.agent.activitySnapshot()
  assert.equal(snapshot.calls.length,2)
  const notes=snapshot.recent.filter(r=>r.noteId).map(r=>f.agent.toolTrace.detail(r.noteId).result)
  assert.equal(notes.length,2)
  assert.match(notes[1],/内部过程/)
  assert.doesNotMatch(notes[1],/secret-demo/)
  assert.doesNotMatch(JSON.stringify([snapshot,f.agent.session.snapshotEvents(),await f.rt.eventBus.replayEvents(f.sessionId)]),/内部过程|secret-demo|改查监听端口/)
})

test('自适应私聊：单独发阶段反馈会接着工作，重复消息和相同最终答复只发一次',async t=>{
  const requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield {type:'tool-call',name:'reply_user',args:{message:'A 已验证。'}}
    } else if(requests.length===2) {
      yield {type:'tool-call',name:'reply_user',args:{message:'A 已验证。'}}
      yield {type:'tool-call',name:'pwsh',args:{command:'B'}}
    } else if(requests.length===3) {
      yield {type:'tool-call',name:'reply_user',args:{message:'B 也已验证。'}}
    } else yield {type:'text-delta',text:'B 也已验证。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async ()=>'B OK'}
  f.send('核对 A 和 B')
  await f.flush()
  assert.equal(requests.length,4)
  assert.match(JSON.stringify(requests[1].messages),/A 已验证。.*阶段反馈已送达/)
  assert.deepEqual(f.replies(),['A 已验证。','B 也已验证。'])
})

test('自适应私聊：等待确认、无效阶段消息和重复调用都不会放行同批操作',async t=>{
  for(const args of [[{message:'要继续吗？',waitForUser:true}],[{message:'   '}],[{message:'确认',waitForUser:'true'}],[{message:'A'},{message:'B'}]]) {
    let ran=false,count=0
    const f=await adaptiveFixture(t,async function*(){
      count++
      yield {type:'text-delta',text:'不该显示的计划'}
      for(const a of args) yield {type:'tool-call',name:'reply_user',args:a}
      yield {type:'tool-call',name:'pwsh',args:{command:'do-not-run'}}
    })
    f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>{ran=true}}
    f.send('请先问我')
    await f.flush()
    assert.equal(ran,false)
    assert.equal(count,1)
    assert.deepEqual(f.replies(),[args[0].waitForUser===true?'要继续吗？':'阶段消息格式无效，已停止本轮，未执行同批操作。'])
  }
})

test('自适应私聊：复核前的描述不进入聊天，空答重试后不回显原始工具输出',async t=>{
  let count=0
  const f=await adaptiveFixture(t,async function*(){
    count++
    if(count===1) {
      yield {type:'text-delta',text:'我先深度想想'}
      yield {type:'tool-call',name:'fast_next_effort',args:{effort:'high'}}
    } else if(count===2) yield {type:'tool-call',name:'pwsh',args:{command:'inspect'}}
    else yield {type:'text-delta',text:'<silent/>'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async ()=>'raw-output-877'}
  f.send('检查配置')
  await f.flush()
  assert.equal(count,4)
  assert.equal(f.replies().length,1)
  assert.match(f.replies()[0],/没有收到有效回答/)
  assert.doesNotMatch(JSON.stringify(f.agent.session.snapshotEvents()),/我先深度想想|raw-output-877/)
})

test('自适应私聊：只发阶段通知不能造成模型自我唤醒死循环',async t=>{
  let count=0
  const f=await adaptiveFixture(t,async function*(){
    count++
    if(count>3) throw Error('unexpected repeated request')
    yield {type:'tool-call',name:'reply_user',args:{message:'已经核对了前端。'}}
  })
  f.send('检查一下')
  await f.flush()
  assert.equal(count,2)
  assert.deepEqual(f.replies(),['已经核对了前端。'])
})

test('自适应私聊：截断的正文和阶段消息不会拼到重试后的回答里',async t=>{
  const requests=[]
  const f=await adaptiveFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield {type:'text-delta',text:'这是截断前的临时计划。'}
      yield {type:'tool-call',name:'reply_user',args:{message:'未完成的通知'}}
      yield {type:'finish',reason:{kind:'length'}}
    } else yield {type:'text-delta',text:'已核实。'}
  })
  f.send('检查配置')
  await f.flush()
  assert.equal(requests.length,2)
  assert.doesNotMatch(JSON.stringify(requests[1].messages),/临时计划|未完成的通知|已显示的文字/)
  assert.deepEqual(f.replies(),['已核实。'])
})

test('自适应私聊：中断执行中的工具，结果尚不明确时拒绝自动重放',async t=>{
  const reqs=[]
  let release,executed=0
  const pending=new Promise(resolve=>{release=resolve})
  const f=await adaptiveFixture(t,async function*(req){
    reqs.push(req)
    if(reqs.length<=2) yield {type:'tool-call',name:'pwsh',args:{command:'simulate'}}
    else yield {type:'text-delta',text:'需要先确认结果。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async()=>{executed++;return pending}}
  try {
    f.send('核对项目')
    await waitFor(()=>executed===1)
    f.send('再看看结果')
    await waitFor(()=>reqs.length===3)
    assert.match(JSON.stringify(reqs[1].messages),/结果未知/)
    assert.match(reqs[1].messages[0].content[0].text,/自行决定是否立即回复/)
    assert.doesNotMatch(JSON.stringify(reqs[2].messages),/自行决定是否立即回复/)
    assert.match(JSON.stringify(reqs[2].messages),/未重复执行/)
    assert.equal(executed,1)
  } finally {release('迟到结果')}
  await f.flush()
})

test('Fast 截断后保留两次工具结果，只重试模型，丢弃整批未提交调用后可继续执行',async t=>{
  const requests=[],executed=[]
  const command=command=>({type:'tool-call',name:'pwsh',args:{command}})
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield command('first')
      yield command('second')
    } else if(requests.length===2) {
      yield command('discard')
      yield {type:'tool-call-delta',name:'pwsh',id:'partial',argumentsDelta:'{"command":"broken'}
      yield {type:'finish',reason:{kind:'max-tokens'}}
    } else if(requests.length===3) yield command('third')
    else yield {type:'text-delta',text:'核对完成'}
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async tc=>{
    executed.push(tc.args.command)
    return 'receipt-'+tc.args.command
  }}
  f.send('核对三个数据来源')
  await f.flush()
  assert.deepEqual(executed,['first','second','third'])
  assert.equal(requests.length,4)
  assert.ok(requests.every(r=>!Object.hasOwn(r,'maxTokens')))
  assert.equal(requests[1].signal,requests[2].signal)
  assert.deepEqual(requests[1].tools,requests[2].tools)
  const retry=JSON.stringify(requests[2].messages)
  assert.match(retry,/receipt-first.*receipt-second/)
  assert.doesNotMatch(retry,/discard|broken/)
  assert.equal(f.replies().at(-1),'核对完成')
  assert.ok(f.agent.activitySnapshot().recent.some(r=>r.label.includes('重试一次')))
})

test('Fast 连续截断只重试一次，保留显式 token 设置，不提交残缺操作',async t=>{
  const caps=[],executed=[]
  const f=await assignmentFixture(t,async function*(req){
    caps.push(req.maxTokens)
    yield {type:'tool-call',name:'pwsh',args:{command:'not-run'}}
    yield {type:'finish',reason:{kind:'max_tokens'}}
  })
  await f.store.updateBot(f.bot.id,{runtime:{...f.bot.runtime,fastModel:{...f.bot.runtime.fastModel,maxTokens:2048}}})
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async tc=>executed.push(tc)}
  f.send('检查当前环境')
  await f.flush()
  assert.deepEqual(caps,[2048,2048])
  assert.deepEqual(executed,[])
  assert.match(f.replies().at(-1),/重试后.*截断/)
})

test('Fast 首轮已有可见文字时从断点续写，历史和流式回复保留同一份前文',async t=>{
  const reqs=[]
  const f=await assignmentFixture(t,async function*(req){
    reqs.push(req)
    if(reqs.length===1){
      yield {type:'text-delta',text:'已核对两项，'}
      yield {type:'finish',reason:{kind:'length'}}
    }else yield {type:'text-delta',text:'还有一项待核实。'}
  })
  f.send('刚才的结论是什么')
  await f.flush()
  assert.equal(reqs.length,2)
  assert.equal(reqs[1].messages.at(-2).role,'assistant')
  assert.equal(reqs[1].messages.at(-2).content[0].text,'已核对两项，')
  assert.deepEqual(f.replies(),['已核对两项，还有一项待核实。'])
})

test('Fast 截断恢复遵守取消，迟到的工具调用无效',async t=>{
  let count=0,release,signal
  const executed=[]
  const f=await assignmentFixture(t,async function*(req){
    if(++count===1) yield {type:'finish',reason:{kind:'length'}}
    else {
      signal=req.signal
      await new Promise(resolve=>{release=resolve})
      yield {type:'tool-call',name:'pwsh',args:{command:'late'}}
    }
  })
  f.agent.hostTools={schemas:()=>[{name:'pwsh'}],execute:async tc=>executed.push(tc)}
  f.send('检查当前目录')
  try {
    await waitFor(()=>release)
    f.agent.cancel()
    assert.ok(signal.aborted)
  } finally { release?.() }
  await f.flush()
  assert.deepEqual(executed,[])
  assert.equal(count,2)
})

test('Fast 根据真实清单回答工具问题，首轮与续轮可用终端和插件，撤销实时生效',async t=>{
  const requests=[],executed=[]
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req.tools.map(t=>t.name))
    if(requests.length===1) yield {type:'tool-call',name:'pwsh',args:{command:'Get-Location'}}
    else yield {type:'text-delta',text:'已核对'}
  })
  assert.ok(!('toolLoading' in f.agent))
  let names=['web_search','web_fetch','pwsh','read','aif_manifest','project_lookup']
  f.agent.hostTools={schemas:()=>names.map(name=>({name})),execute:async tc=>{executed.push(tc.name);return 'D:/demo'}}
  f.send('你可以看到什么工具')
  await f.flush()
  assert.equal(requests.length,0)
  const reply=f.replies().at(-1)
  assert.match(reply,/终端.*pwsh/)
  assert.match(reply,/aif_manifest/)
  assert.match(reply,/fast_task_list/)
  assert.match(reply,/project_lookup/)
  f.send('用 PowerShell 查看当前目录')
  await f.flush()
  assert.deepEqual(executed,['pwsh'])
  assert.equal(requests.length,2)
  assert.ok(requests.every(tools=>names.every(name=>tools.includes(name))))
  assert.deepEqual([...reply.matchAll(/`([a-z_]+)`/g)].map(m=>m[1]).sort(),requests[0].sort())
  names=['read']
  f.send('你现在能看到哪些工具？')
  await f.flush()
  assert.doesNotMatch(f.replies().at(-1),/pwsh|aif_manifest/)
  assert.equal(requests.length,2)
})

test('只讨论分工时不派单，明确确认后两项分别交给原负责人，重复确认不会重派',async t=>{
  const {web,api,send,flush,replies,store,calls,owners}=await assignmentFixture(t)
  send('只讨论分工：实现列表页；验证接口')
  await waitFor(()=>calls.length)
  const req=calls[0].req
  const handoff=JSON.parse(req.messages.at(-1).content[0].text)
  assert.deepEqual(handoff.分工目标,['实现列表页','验证接口'])
  assert.deepEqual(handoff.候选Bot.map(b=>b.skills),[[],['ui'],['database']])
  assert.doesNotMatch(JSON.stringify(req.messages),/其他 Bot 的私有指令|旧成员/)
  calls[0].resolve(owners)
  await flush()
  assert.match(replies().at(-1),/前端.*实现列表页[\s\S]*接口.*验证接口[\s\S]*尚未派发/)
  assert.equal((await store.listTasks()).length,0)
  send('就按这个方案做')
  await flush()
  const tasks=await store.listTasks()
  assert.deepEqual(Object.fromEntries(tasks.map(job=>[job.brief,job.assignee.id])),{'实现列表页':web.id,'验证接口':api.id})
  assert.equal(new Set(tasks.map(job=>job.sessionId)).size,2)
  assert.ok(tasks[0].batchId)
  assert.equal(tasks[0].batchId,tasks[1].batchId)
  send('按分析 1 执行')
  await flush()
  assert.match(replies().at(-1),/没有重复派发/)
  assert.equal((await store.listTasks()).length,2)
})

test('明确要求分工执行才自动派发，模型无法改写范围，失效的人员不会回退给自己',async t=>{
  const {send,flush,store,calls,owners,replies,api}=await assignmentFixture(t)
  for (const bad of ['{"owners":["bot-999","bot-001"]}', '{"owners":["bot-001"]}',
    '{"owners":["bot-001","bot-002"],"brief":"替换任务内容"}']) {
    const n=calls.length
    send('分工并执行：实现列表页；验证接口')
    await waitFor(()=>calls[n])
    calls[n].resolve(bad)
    await flush()
    assert.match(replies().at(-1),/未派发/)
    assert.equal((await store.listTasks()).length,0)
  }
  send('分工并执行：实现列表页；验证接口')
  await waitFor(()=>calls[3])
  calls[3].resolve(owners)
  await flush()
  assert.deepEqual((await store.listTasks()).map(t=>t.brief).sort(),['实现列表页','验证接口'])
  send('分工并执行：检查日志')
  await waitFor(()=>calls[4])
  await store.updateBot(api.id,{archived:true})
  calls[4].resolve(JSON.stringify({owners:[api.id]}))
  await flush()
  assert.equal((await store.listTasks()).length,2)
  assert.match(replies().at(-1),/已停用/)
})

test('规划期间插问只保留建议，叫停后迟到的结果不能开工',async t=>{
  const {send,flush,store,calls,owners,replies}=await assignmentFixture(t)
  send('分工并执行：实现列表页；验证接口')
  await waitFor(()=>calls.length)
  send('顺便问，8+9是多少？')
  await waitFor(()=>replies().includes('17'))
  calls[0].resolve(owners)
  await flush()
  assert.match(replies().at(-1),/尚未派发/)
  send('分工并执行：实现列表页；验证接口')
  await waitFor(()=>calls[1])
  send('先别派单')
  await waitFor(()=>calls[1].req.signal.aborted)
  calls[1].resolve(owners)
  await flush()
  assert.equal((await store.listTasks()).length,0)
})

test('群聊分工仅可选择群成员，回复原建议才执行',async t=>{
  const {bot,web,api,store,calls,rooms,rt}=await assignmentFixture(t)
  const sender={kind:'human',id:'me',name:'我'}
  const room=await store.createRoom({title:'协作',workspaceId:'ws-main',botIds:[bot.id,web.id],createdBy:sender})
  const conv='room:'+room.id+':'+bot.id
  const send=async(text,replyTo)=>{const p=await rooms.postUserMessage(room.id,{sender,text,replyTo});await p.dispatchPromise}
  await send('@助手 只讨论分工：实现列表页')
  await waitFor(()=>calls.length)
  assert.ok(!JSON.parse(calls[0].req.messages.at(-1).content[0].text).候选Bot.some(b=>b.id===api.id))
  calls[0].resolve(JSON.stringify({owners:[web.id]}))
  await rt.flush(conv)
  const result=(await rooms.listMessages(room.id)).at(-1)
  assert.ok(result.analysisResult)
  assert.equal((await store.listTasks()).length,0)
  await send('就按这个方案做',result.id)
  await rt.flush(conv)
  assert.deepEqual((await store.listTasks()).map(t=>t.assignee.id),[web.id])
  await waitFor(async()=> (await rooms.listMessages(room.id)).some(m=>m.taskCard?.assignee?.id===web.id))
})

test('分工和原有批量派发共用共同要求，目标数量不符时不启动',async t=>{
  const {send,flush,store,calls,owners,replies}=await assignmentFixture(t)
  send('分工并执行：核对页面；检查接口。三项都只读')
  await flush()
  assert.match(replies().at(-1),/未派发/)
  assert.equal(calls.length,0)
  send('分工并执行：核对页面；检查接口。两项都只读')
  await waitFor(()=>calls[0])
  calls[0].resolve(owners)
  await flush()
  const tasks=await store.listTasks()
  assert.equal(tasks.length,2)
  assert.ok(tasks.every(t=>t.brief.endsWith('\n共同要求：只读')))
  assert.deepEqual(tasks.map(t=>t.title).sort(), ['核对页面','检查接口'].sort())
})

test('规划中途缩小范围，早先的两项分工即使迟到也不能执行',async t=>{
  const {send,flush,store,calls,owners,replies}=await assignmentFixture(t)
  send('分工并执行：实现列表页；验证接口')
  await waitFor(()=>calls[0])
  send('改成只讨论页面，先别动手')
  await waitFor(()=>calls[1])
  assert.ok(calls[0].req.signal.aborted)
  calls[0].resolve(owners)
  calls[1].resolve('只讨论列表页，未执行。')
  await flush()
  assert.match(replies().at(-1),/只讨论列表页/)
  assert.equal((await store.listTasks()).length,0)
})

test('首轮仍在推理时，插问、进度和独立请求先响应，原任务只派发一次', async t => {
  let release, original, count = 0
  const {send,flush,replies,store,agent} = await assignmentFixture(t, async function* (req) {
    const input = req.messages.at(-1).content[0].text
    if (input === '修复登录页') {
      count++
      original = req.signal
      await new Promise(r => {release = r})
      yield askSupervisor
    } else if (input === '再帮我检查导出') {
      yield askSupervisor
    } else yield {type:'text-delta',text:'17'}
  },null,async function* (_, {用户原话:brief}) {
    yield {type:'tool-call',name:'fast_task_submit',args:{title:brief.replace('再帮我',''),brief}}
  })
  try {
    send('修复登录页')
    await waitFor(()=>release)
    send('我的待办')
    await waitFor(()=>replies().some(text=>text.includes('等你处理')))
    send('进展怎么样了？')
    await waitFor(()=>replies().at(-1).includes('还没有派发'))
    agent.steer('顺便问，八加九等于几？')
    await waitFor(()=>replies().at(-1)==='17')
    send('再帮我检查导出')
    await waitFor(()=>replies().at(-1).includes('已启动'))
    assert.equal(original.aborted,false)
    assert.deepEqual((await store.listTasks()).map(t=>t.title),['检查导出'])
    release()
    await flush()
    const tasks=await store.listTasks()
    assert.equal(count,1)
    assert.deepEqual(tasks.map(t=>t.title).sort(),['修复登录页','检查导出'])
    assert.equal(tasks.some(t=>t.batchId),false)
    assert.equal(replies().filter(r=>r.includes('已启动')).length,2)
  } finally {release?.()}
})

test('插问后叫停或在首轮改口，不执行忽略取消的旧模型发来的工具', async t => {
  let release, signal
  const {send,flush,replies,store,rt,bot,sessionId}=await assignmentFixture(t,async function* (req){
    if (req.messages.at(-1).content[0].text!=='修复登录页') {
      yield {type:'text-delta',text:'17'}
      return
    }
    signal=req.signal
    await new Promise(r=>{release=r})
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'错误派发',brief:'修复登录页'}}
  })
  const existing=await rt.coordinator.submitSlowTask({conversationId:sessionId,bot,title:'独立任务',brief:'整理文件'})
  for (const change of ['先别做了','停止','改成只检查，不要动代码']) {
    release=null
    send('修复登录页')
    await waitFor(()=>release)
    if (change==='先别做了') {
      send('顺便问，八加九等于几？')
      await waitFor(()=>replies().at(-1)==='17')
    }
    send(change)
    assert.equal(signal.aborted,true)
    release()
    await flush()
    assert.equal((await store.listTasks()).length,1)
    assert.equal((await store.getTask(existing.task.id)).activeRoundId,existing.roundId)
    assert.ok(!replies().some(r=>r.includes('错误派发')))
    if (change!=='改成只检查，不要动代码') assert.match(replies().at(-1),/没有派发新任务/)
  }
})

test('同一次批量派发才关联，邻近交付按组汇报，验证和卡片跟随各自的任务',async t=>{
  const {host,store,service,sessionId,rt,send,flush,agent}=await assignmentFixture(t,async function* (req){
    yield askSupervisor
  },null,async function* (req,{用户原话}) {
    if (!用户原话) {yield silentSupervisor;return}
    const jobs=用户原话.split('；').map(brief=>({brief}))
    yield {type:'tool-call',name:'fast_task_batch',args:{jobs}}
  })
  const unregister=registerTools({ctx:host.ctx,store,service})
  t.after(()=>unregister?.())
  send('检查页面；检查查询')
  await flush()
  send('检查表格；检查导出')
  await flush()
  const tasks=await store.listTasks()
  assert.equal(tasks.length,4)
  assert.equal(new Set(tasks.map(t=>t.batchId)).size,2)
  const snapshot=await rt.contextManager.formatActiveTasksSnapshot(sessionId)
  for (const task of tasks) {
    const peers=tasks.filter(t=>task.batchId===t.batchId && t.id!==task.id)
    assert.ok(task.batchId)
    assert.equal(peers.length,1)
    assert.ok(snapshot.split('\n').find(line=>line.startsWith('- '+task.id)).includes('同一请求：'+peers[0].id))
  }
  const before=agent.session.snapshotEvents().length
  await Promise.all(tasks.map(task=>host.registeredTools.get('task_complete').execute({
    task_id:task.id,summary:task.title+'已完成',evidence:task.title+'已核实',
  },{agent:host.liveAgents.get(task.sessionId)})))
  await flush()
  const notices=agent.session.snapshotEvents().slice(before).filter(e=>e.type==='assistant/message')
  assert.equal(notices.length,2)
  for (const {data} of notices) {
    assert.equal(data.dshBotsTaskIds.length,2)
    for (const id of data.dshBotsTaskIds) {
      assert.equal(data.dshBotsTaskRefs[id].review,true)
      assert.equal(data.dshBotsTaskRefs[id].roundId,(await store.getTask(id)).deliveryRoundId)
    }
    const batch=tasks.filter(task=>data.dshBotsTaskIds.includes(task.id))
    assert.equal(batch[0].batchId,batch[1].batchId)
    for(const task of batch) assert.ok(data.message.content[0].text.includes('验证 · '+task.title+'已核实'))
  }
})

test('执行会话的原生计划同步到目标清单，规划后自动续做，沿用同一会话和轮次', async t=>{
  let fastCalls=0
  const {rt,store,bot,host,service,sessionId,send,replies,flush,calls}=await assignmentFixture(t,async function*(){
    fastCalls++
    yield askSupervisor
  },null,async function* (req,{用户原话}) {
    if (!用户原话) {yield silentSupervisor;return}
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'登录修复',brief:'定位登录错误，修复后验证'}}
  })
  const unregister=registerTools({ctx:host.ctx,store,service})
  t.after(()=>unregister?.())
  send('定位登录错误，修复后验证')
  await flush()
  const [task]=await store.listTasks()
  const worker=host.liveAgents.get(task.sessionId)
  const {session}=worker
  const prompts=()=>host.slowPrompts.filter(p=>p.sessionId===session.id)
  assert.equal(worker.selectedModel.model,'slow')
  assert.match(prompts()[0].text,/todo_write/)
  const todos=[{content:'复现问题',status:'completed'},{content:'修复登录',status:'in_progress'},{content:'验证登录',status:'pending'}]
  session.append('turn/start',{turn:1})
  session.append('tool/call',{name:'todo_write',arguments:JSON.stringify({todos})})
  assert.equal((await store.getTask(task.id)).plan,undefined)
  session.append('todo/write',{todos})
  const updated=await store.getTask(task.id)
  assert.equal(updated.updatedAt,task.updatedAt)
  assert.deepEqual(updated.plan.steps,todos)
  const cold=new BotsStore({dir:store.dir})
  assert.deepEqual((await cold.getTask(task.id)).plan.steps,todos)
  session.append('tool/call',{name:'read',arguments:'{"file_path":"secret.internal"}'})
  await flush()
  send('我的目标')
  await flush()
  assert.match(replies().at(-1),/登录修复.*1\/3.*修复登录/)
  assert.doesNotMatch(replies().at(-1),/secret.internal/)
  send('查看'+task.id+'的现场')
  await flush()
  assert.match(replies().at(-1),/已完成 · 复现问题[\s\S]*待开始 · 验证登录/)
  assert.equal(fastCalls,1)
  send('只讨论方案，深入比较两个实现')
  await waitFor(()=>calls.length)
  assert.match(calls[0].req.messages.at(-1).content[0].text,/1\/3.*修复登录/)
  calls[0].resolve('方案甲。')
  await flush()
  session.append('turn/end',{turn:1,reason:{kind:'completed'}})
  await waitFor(()=>prompts().length===2)
  assert.match(prompts()[1].text,/继续当前任务.*不重复/)
  assert.equal((await store.getTask(task.id)).activeRoundId,task.activeRoundId)
  session.append('turn/start',{turn:2})
  session.append('todo/write',{todos:todos.map(item=>({...item,status:'completed'}))})
  await host.registeredTools.get('task_complete').execute({task_id:task.id,summary:'已修复',evidence:'登录测试通过'},{agent:worker})
  session.append('turn/end',{turn:2,reason:{kind:'completed'}})
  await flush()
  assert.equal((await store.listRounds(task.id)).length,1)
  assert.equal((await store.getTask(task.id)).status,'in_review')
  assert.equal((await store.getTask(task.id)).plan,undefined)
  assert.equal(prompts().length,2)
})

test('同一计划没有进展时仅提醒一次，审批、改口、失败、取消和用户提问不自动续做', async t=>{
  const {rt,store,bot,host,sessionId}=await assignmentFixture(t)
  const todos=[{content:'调查',status:'in_progress'},{content:'验证',status:'pending'}]
  const jobs=[]
  for (const kind of ['repeat','approval','change','error','aborted','question','stage','toolError']) {
    const receipt=await rt.coordinator.submitSlowTask({conversationId:sessionId,bot,title:kind,brief:kind})
    assert.equal(receipt.ok,true)
    const {task}=receipt
    const {sessionId:workerId,roundId}=receipt.queued ? await waitFor(async()=>{
      const live=await store.getTask(task.id)
      return live.activeRoundId && host.slowPrompts.some(p=>p.sessionId===live.sessionId) &&
        {sessionId:live.sessionId,roundId:live.activeRoundId}
    }) : receipt
    const session=host.liveAgents.get(workerId).session
    const prompts=()=>host.slowPrompts.filter(p=>p.sessionId===workerId)
    session.append('turn/start',{turn:1})
    session.append('todo/write',{todos})
    if(kind==='approval') session.append('approval/asked',{id:'approval',callId:'test',toolName:'write'})
    if(kind==='toolError') session.append('tool/result',{message:{isError:true}})
    if(kind==='change') await store.addTaskSupplement(task.id,{text:'只做调查'})
    if(kind==='stage') await store.updateTask(task.id,{alignment:'stage'})
    if(kind==='question') await store.askTaskQuestion(task.id,{question:'确认吗',options:['是','否'],roundId,revision:1})
    session.append('turn/end',{turn:1,reason:{kind:['aborted','error'].includes(kind)?kind:'completed'}})
    jobs.push({kind,task,session,prompts})
  }
  const first=jobs[0]
  await waitFor(()=>first.prompts().length===2)
  first.session.append('turn/start',{turn:2})
  first.session.append('todo/write',{todos})
  first.session.append('turn/end',{turn:2,reason:{kind:'completed'}})
  await waitFor(async()=> (await store.listTasks()).every(t=>!t.activeRoundId))
  for(const job of jobs) assert.equal(job.prompts().length,job.kind==='repeat'?2:1,job.kind)
  assert.ok((await store.getTask(jobs.find(j=>j.kind==='question').task.id)).waitingUser)
})

test('查看目标和进度不撤回已授权的分工，也不会恢复已失效的分工',async t=>{
  const {send,flush,store,calls,owners,replies}=await assignmentFixture(t)
  send('分工并执行：实现列表页；验证接口')
  await waitFor(()=>calls[0])
  send('我的目标')
  await waitFor(()=>replies().at(-1).includes('正在进行'))
  send('进展怎么样了？')
  await waitFor(()=>replies().length===3)
  calls[0].resolve(owners)
  await flush()
  assert.equal((await store.listTasks()).length,2)
  send('分工并执行：阅读文档；核对接口')
  await waitFor(()=>calls[1])
  send('顺便问，8+9是多少？')
  await waitFor(()=>replies().at(-1)==='17')
  send('我的目标')
  await waitFor(()=>replies().at(-1).includes('正在进行'))
  calls[1].resolve(owners)
  await flush()
  assert.match(replies().at(-1),/尚未派发/)
  assert.equal((await store.listTasks()).length,2)
})

test('用户已经接续时不抢回合，连续取得进展也最多自动续做三次', async t=>{
  const {rt,bot,host,sessionId,store}=await assignmentFixture(t)
  const job=await rt.coordinator.submitSlowTask({conversationId:sessionId,bot,title:'多步排查',brief:'依次排查并核实'})
  const {session}=host.liveAgents.get(job.sessionId)
  const prompts=()=>host.slowPrompts.filter(p=>p.sessionId===session.id)
  const finish=turn=>session.append('turn/end',{turn,reason:{kind:'completed'}})
  const start=turn=>{
    session.append('turn/start',{turn})
    session.append('todo/write',{todos:Array.from({length:6},(_,i)=>({content:'步骤'+i,status:i<turn?'completed':'pending'}))})
  }
  start(1)
  finish(1)
  start(2)
  await new Promise(r=>setTimeout(r,600))
  assert.equal(prompts().length,1)
  assert.equal((await store.getTask(job.task.id)).activeRoundId,job.roundId)
  for(let turn=2;turn<=4;turn++){
    finish(turn)
    await waitFor(()=>prompts().length===turn)
    start(turn+1)
  }
  finish(5)
  await waitFor(async()=>!(await store.getTask(job.task.id)).activeRoundId)
  assert.equal(prompts().length,4)
  assert.equal((await store.getTask(job.task.id)).status,'blocked')
})

async function goalFixture(t, request='持续优化登录流程，直到回归通过，只改登录模块') {
  const fixture=await assignmentFixture(t,async function* (req) {
    const text=req.messages.at(-1).content[0].text
    if (text.startsWith('顺便问')) { yield {type:'text-delta',text:'17'}; return }
    yield askSupervisor
  },null,async function* (req,{用户原话}) {
    if (!用户原话) {yield silentSupervisor;return}
    yield {type:'tool-call',name:'fast_task_submit',args:{
      title:'登录',brief:'优化登录',goal:'持续优化所有其他模块',
    }}
  })
  const {host,store,service,send,flush}=fixture
  const unregister=registerTools({ctx:host.ctx,store,service})
  t.after(()=>unregister?.())
  send(request)
  await flush()
  const [task]=await store.listTasks()
  const complete=(evidence,signal)=>host.registeredTools.get('task_complete').execute({
    task_id:task.id,summary:'已修复登录',evidence,
  },{agent:host.liveAgents.get(task.sessionId),signal})
  return {...fixture,task,complete}
}

test('持续目标以原话为准，独立复核只读核对证据，缺口回到原执行方，补齐后只交回一次',async t=>{
  const {calls,send,flush,task,store,replies,complete}=await goalFixture(t)
  assert.equal(task.goal,'持续优化登录流程，直到回归通过，只改登录模块')
  const first=complete('登录测试 2/3 通过')
  await waitFor(()=>calls[0])
  assert.equal(calls[0].req.tools,undefined)
  const reviewMessages=calls[0].req.messages
  assert.equal(reviewMessages.length,2)
  assert.equal(JSON.parse(reviewMessages.at(-1).content[0].text).用户目标,task.goal)
  assert.doesNotMatch(JSON.stringify(reviewMessages),/所有其他模块|其他 Bot 的私有指令/)
  send('顺便问，8+9是多少？')
  await waitFor(()=>replies().at(-1)==='17')
  calls[0].resolve(JSON.stringify({decision:'more',reason:'缺少过期凭证回归结果'}))
  assert.match(await first,/暂未交回.*过期凭证/)
  await flush()
  const current=await store.getTask(task.id)
  assert.equal(current.activeRoundId,task.activeRoundId)
  assert.equal(current.status,'in_progress')
  assert.equal(current.result,null)
  assert.ok(!replies().some(r=>r.includes('待验收')))
  send('我的目标')
  await flush()
  assert.match(replies().at(-1),/过期凭证/)
  const second=complete('登录测试 3/3 通过，含过期凭证')
  await waitFor(()=>calls[1])
  assert.match(calls[1].req.messages.at(-1).content[0].text,/上次缺口.*过期凭证/)
  calls[1].resolve(JSON.stringify({decision:'met',reason:'三项回归全部通过'}))
  assert.match(await second,/已交回/)
  await flush()
  assert.equal((await store.listRounds(task.id)).length,1)
  assert.equal((await store.getTask(task.id)).status,'in_review')
  assert.equal(replies().filter(r=>r.includes('目标复核')).length,1)
  assert.match(replies().at(-1),/3\/3[\s\S]*三项回归全部通过/)
})

test('复核期间补充要求后，迟到结论不能结束或指挥旧任务',async t=>{
  const {calls,task,store,complete}=await goalFixture(t)
  const result=complete('测试 2/3')
  await waitFor(()=>calls[0])
  await store.addTaskSupplement(task.id,{text:'只记录现状，暂停修改'})
  calls[0].resolve(JSON.stringify({decision:'more',reason:'旧版建议'}))
  assert.match(await result,/未交回/)
  const latest=await store.getTask(task.id)
  assert.equal(latest.goalReview,undefined)
  assert.equal(latest.activeRoundId,task.activeRoundId)
  assert.equal(latest.comments.length,1)
})

test('重复证据保留阶段结果让人判断，不伪报目标完成',async t=>{
  const {task,complete,calls,store,flush,replies}=await goalFixture(t)
  const first=complete('已通过 2 项')
  await waitFor(()=>calls[0])
  calls[0].resolve('{"decision":"more","reason":"缺少第三项验证"}')
  await first
  await complete(' 已通过   2 项 ')
  await flush()
  assert.equal(calls.length,1)
  const last=await store.getTask(task.id)
  assert.equal(last.status,'in_review')
  assert.match(last.result,/已通过/)
  const pending=attentionReply('我的待办',[last])
  assert.match(pending.reply,/等你确认[\s\S]*缺少第三项验证/)
  assert.deepEqual(pending.taskIds,[task.id])
  assert.deepEqual(attentionReply('等我验收',[last]).taskIds,[task.id])
  assert.deepEqual(attentionReply('等我审批',[last]).taskIds,[])
  assert.match(replies().at(-1),/阶段结果[\s\S]*没有新的验证证据/)
  assert.doesNotMatch(replies().at(-1),/已经完成/)
})

test('一次性任务不接受模型自行添加的持续目标，越界复核、审批约束和达到上限均转人工',async t=>{
  const {task,complete,calls}=await goalFixture(t,'检查一次登录问题')
  assert.equal(task.goal,undefined)
  assert.match(await complete('回归通过'),/已交回/)
  assert.equal(calls.length,0)
  for(const text of ['只讨论持续优化方案','持续优化可行吗？','先别持续优化','持续优化前等我确认'])
    assert.equal(ongoingGoal(text),null)
  const base={goal:'持续优化登录流程'}
  const check=(task,raw)=>reviewGoal({task,summary:'修复',evidence:'新证据'},async()=>raw)
  for(const invalid of ['不是 JSON','{"decision":"more","reason":"发邮件","command":"send"}','{"decision":"other","reason":"不确定"}'])
    assert.equal((await check(base,invalid)).decision,'manual')
  const pending=await reviewGoal({task:base,summary:'已通过',evidence:'回归 8/8',gaps:'生产写入，需要用户批准。'},
    async()=>{throw new Error('should not reach model')})
  assert.equal(pending.decision,'manual')
  assert.match(pending.reason,/待授权/)
  const next='{"decision":"more","reason":"还缺一项"}'
  for(const attrs of [{supplements:[{text:'早期约束'.repeat(700)}]},{humanReview:true},{alignment:'stage'},{goalReview:{attempt:2}},{goalReview:{reason:'还缺一项'}}])
    assert.equal((await check({...base,...attrs},next)).decision,'manual')
})

test('等前项交回再开工，排队时能补充，复核补做不提前放行，也不重复派发',async t=>{
  const {task,send,flush,replies,store,service,complete,calls,host}=await goalFixture(t)
  const ask=async text=>{send(text);await flush();return replies().at(-1)}
  const refreshes=[]
  t.after(store.onChange(event=>{if(event.refreshTaskControls) refreshes.push(event)}))
  const plan='等 '+task.id+' 做完，再根据结果写报告'
  assert.match(await ask(plan),/已排在.*尚未开始/)
  assert.ok(refreshes.length,'排队项没有执行进度事件，需单独刷新任务卡')
  await ask(plan)
  const tasks=await store.listTasks()
  assert.equal(tasks.length,2)
  const next=tasks.find(t=>t.id!==task.id)
  assert.equal(next.afterTask.roundId,task.activeRoundId)
  assert.equal(next.sessionId,null)
  assert.equal((await service.dispatchTask(next.id)).ok,false)
  assert.match(await ask('我的目标'),new RegExp('等待 '+task.id+' 交回'))
  assert.match(await ask('给 '+next.id+' 补充，只写三条'),/已保存到.*等待/)
  assert.equal((await store.getTask(next.id)).sessionId,null)
  const first=complete('2/3 通过')
  await waitFor(()=>calls[0])
  calls[0].resolve('{"decision":"more","reason":"缺一项"}')
  await first
  assert.equal((await store.getTask(next.id)).sessionId,null)
  const last=complete('3/3 通过')
  await waitFor(()=>calls[1])
  calls[1].resolve('{"decision":"met","reason":"验证完整"}')
  await last
  await waitFor(()=>host.slowPrompts.length===2)
  await flush()
  const started=await store.getTask(next.id)
  assert.equal(started.status,'in_progress')
  assert.equal(started.afterTask,undefined)
  assert.equal((await store.listRounds(next.id)).length,1)
  assert.match(host.slowPrompts.at(-1).text,new RegExp(task.id+'[\\s\\S]*'+task.activeRoundId+'[\\s\\S]*只写三条'))
  assert.match(replies().at(-1),new RegExp(next.id+' 将接着执行'))
})

test('取消排队项不影响前项，阶段结果不会触发剩余任务',async t=>{
  const {task,send,flush,replies,store,complete,calls,host}=await goalFixture(t)
  const ask=async text=>{send(text);await flush();return replies().at(-1)}
  assert.match(await ask('等 T-9999 结束后再写总结'),/尚未安排/)
  assert.match(await ask('等 '+task.id+' 做完再写报告可以吗？'),/还没有安排/)
  assert.equal((await store.listTasks()).length,1)
  await ask('等 '+task.id+' 做完再整理结论')
  const a=(await store.listTasks()).find(t=>t.afterTask)
  await ask('取消 '+a.id)
  assert.equal((await store.getTask(a.id)).status,'canceled')
  assert.equal((await store.getTask(task.id)).activeRoundId,task.activeRoundId)
  await ask('等 '+task.id+' 交回后再检查证据')
  const b=(await store.listTasks()).find(t=>t.afterTask)
  const last=complete('2/3 通过')
  await waitFor(()=>calls[0])
  calls[0].resolve('{"decision":"manual","reason":"还需确认"}')
  await last
  await flush()
  assert.equal((await store.getTask(b.id)).status,'blocked')
  assert.match(await ask('我的待办'),/未按原计划交回/)
  assert.equal(host.slowPrompts.length,1)
})

test('后续安排能按查看的任务指代，模糊补充先澄清，改优先级不抢跑，前项取消后保留原因',async t=>{
  const {task,send,flush,replies,store,host}=await goalFixture(t,'检查登录')
  const ask=async text=>{send(text);await flush();return replies().at(-1)}
  await ask('查看 '+task.id+' 的现场')
  assert.match(await ask('等这个做完再总结验证步骤'),/已排在/)
  const next=(await store.listTasks()).find(t=>t.afterTask)
  assert.match(await ask('优先处理 '+next.id),/紧急.*仍需等/)
  assert.match(await ask('补充一点，只写中文'),/给哪一项/)
  await ask(next.id)
  assert.match((await store.getTask(next.id)).supplements[0].text,/只写中文/)
  assert.equal((await store.getTask(task.id)).supplements.length,0)
  await ask('取消 '+task.id)
  assert.equal((await store.getTask(next.id)).status,'blocked')
  assert.equal(host.slowPrompts.length,1)
})

test('后续安排遇到目标修订或普通交付仍需授权时不派发，旧依赖无法重放',async t=>{
  for(const mode of ['revise','approval']){
    const {task,send,flush,store,complete,host,rt,sessionId,bot}=await goalFixture(t,'检查登录')
    send('等 '+task.id+' 完成再写一份摘要')
    await flush()
    const next=(await store.listTasks()).find(t=>t.afterTask)
    if(mode==='approval') await complete('测试环境已验证，生产环境需要用户批准。')
    else await rt.coordinator.reviseSlowTask({conversationId:sessionId,bot,taskId:task.id,title:'注册',brief:'改查注册'})
    await flush()
    assert.equal((await store.getTask(next.id)).status,'blocked')
    assert.equal((await store.listRounds(next.id)).length,0)
    assert.equal(host.slowPrompts.some(p=>p.text.includes('写一份摘要')),false)
    await assert.rejects(store.createTask({...next,brief:'再次提交'}),/未安排后续任务/)
    assert.equal(await store.startRound({taskId:next.id,botId:bot.id,afterRoundId:task.activeRoundId}),null)
  }
})

test('后续安排从任务详情补充不抢跑，前项在看板改目标后拒绝旧页面的补充',async t=>{
  const {task,send,flush,store,host,rt,service,rooms}=await goalFixture(t,'检查登录')
  send('等 '+task.id+' 做完再整理报告')
  await flush()
  const next=(await store.listTasks()).find(t=>t.afterTask)
  const api=createApi({ctx:host.ctx,store,service,rooms,realtime:rt,log:()=>{}})
  const server=http.createServer((req,res)=>api.handler(req,res))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.close();api.dispose?.()})
  const url='http://127.0.0.1:'+server.address().port+ROUTE_PREFIX+'/tasks/'+next.id+'/steer'
  const steer=()=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({note:'只写三条',afterRoundId:next.afterTask.roundId})})
  assert.equal((await steer()).status,200)
  assert.equal((await store.getTask(next.id)).sessionId,null)
  await store.updateTask(task.id,{brief:'改为核对注册'})
  assert.equal((await store.getTask(next.id)).status,'blocked')
  assert.equal((await steer()).status,409)
  assert.equal((await store.getTask(next.id)).supplements.length,1)
  assert.equal(host.slowPrompts.length,1)
})

async function linkedPlanFixture(t, mode='分工并执行') {
  const f=await assignmentFixture(t)
  const {host,store,service,send,flush,web,api,calls}=f
  const unregister=registerTools({ctx:host.ctx,store,service})
  t.after(()=>unregister?.())
  send(mode+'：查数据库表结构；根据结果写接口说明；据此制作页面示例；并行检查页面样式。共同要求：只读')
  await waitFor(()=>calls[0])
  calls[0].resolve(JSON.stringify({owners:[api.id,api.id,web.id,web.id],after:[0,1,2,0]}))
  await flush()
  const tasks=async ()=>(await store.listTasks()).sort((a,b)=>a.id.localeCompare(b.id))
  async function deliver(task,evidence,decision) {
    const n=calls.length
    const result=host.registeredTools.get('task_complete').execute({task_id:task.id,summary:'已核对',evidence},{
      agent:host.liveAgents.get(task.sessionId),
    })
    if (decision) {
      await waitFor(()=>calls[n])
      calls[n].resolve(JSON.stringify({decision,reason:decision==='more'?'没有实际字段清单':'已核对字段'}))
    }
    return result
  }
  return {...f,tasks,deliver}
}

test('分工接续：独立项并行，三步顺序和原话保留，前项复核补齐才放行，中途补充随下一项送达',async t=>{
  const {tasks,host,deliver,calls,send,flush,replies}=await linkedPlanFixture(t)
  const [a,b,c,d]=await tasks()
  assert.ok(a?.activeRoundId && d?.activeRoundId,replies().join('\n'))
  assert.equal(new Set([a,b,c,d].map(t=>t.batchId)).size,1)
  assert.ok(b.batchId)
  assert.equal(b.afterTask.roundId,a.activeRoundId)
  assert.equal(c.afterTask.id,b.id)
  assert.equal(c.afterTask.roundId,null)
  assert.equal(host.slowPrompts.length,2)
  assert.equal(b.brief,'根据结果写接口说明\n共同要求：只读')
  assert.match(replies().join('\n'),/等第 1 项交回后开始[\s\S]*等第 2 项交回后开始/)
  send('给 '+c.id+' 补充，只使用示例数据')
  await flush()
  assert.match(await deliver(a,'只读了任务卡','more'),/暂未交回/)
  assert.deepEqual(JSON.parse(calls[1].req.messages.at(-1).content[0].text).后续用途,['根据结果写接口说明'])
  assert.equal(host.slowPrompts.length,2)
  await deliver(a,'查到 id 和 name 两列','met')
  await waitFor(()=>host.slowPrompts.length===3)
  const [,started,waiting]=await tasks()
  assert.equal(waiting.afterTask.roundId,started.activeRoundId)
  assert.equal(waiting.sessionId,null)
  await deliver(started,'接口返回 id 和 name','met')
  await waitFor(()=>host.slowPrompts.length===4)
  assert.match(host.slowPrompts.at(-1).text,/只使用示例数据/)
  assert.equal((await tasks())[2].afterTask,undefined)
  assert.equal(calls.length,4)
})

test('分工接续：只建议需确认，重复确认不重发，取消前项仅阻塞这一分支',async t=>{
  const {send,flush,replies,tasks,host}=await linkedPlanFixture(t,'只讨论分工')
  assert.equal((await tasks()).length,0)
  assert.match(replies().at(-1),/等第 1 项交回后开始/)
  send('就按这个方案做')
  await flush()
  const [a,,,other]=await tasks()
  send('按分析 1 执行')
  await flush()
  assert.match(replies().at(-1),/没有重复派发/)
  send('取消 '+a.id)
  await flush()
  const all=await tasks()
  assert.deepEqual(all.map(t=>t.status),['canceled','blocked','blocked','in_progress'])
  assert.equal(all[3].activeRoundId,other.activeRoundId)
  assert.equal(host.slowPrompts.length,2)
})

test('分工接续：无效顺序、越界参数及失效负责人均不启动部分任务',async t=>{
  const {send,calls,flush,store,api,web,replies}=await assignmentFixture(t)
  for(const after of [[0,0],[1,0],[0,2],[0,1.5],[0,'1'],[0],null,[0,1]]){
    const n=calls.length
    send('分工并执行：读取接口字段；据此整理页面说明')
    await waitFor(()=>calls[n])
    if(after?.[1]===1) await store.updateBot(web.id,{archived:true})
    calls[n].resolve(JSON.stringify({owners:[api.id,web.id],after}))
    await flush()
    assert.equal((await store.listTasks()).length,0)
    assert.match(replies().at(-1),/未派发/)
  }
})

test('分工接续：用户取消唯一后续用途后，迟到的补做建议不再生效',async t=>{
  const {tasks,host,send,flush,calls}=await linkedPlanFixture(t)
  const [a,b]=await tasks()
  const pending=host.registeredTools.get('task_complete').execute({
    task_id:a.id,summary:'查完表结构',evidence:'已读取表结构',
  },{agent:host.liveAgents.get(a.sessionId)})
  await waitFor(()=>calls[1])
  send('取消 '+b.id)
  await waitFor(async()=>(await tasks())[1].status==='canceled')
  calls[1].resolve('{"decision":"more","reason":"接口文档缺少字段类型"}')
  assert.match(await pending,/已交回/)
  await flush()
  const all=await tasks()
  assert.deepEqual(all.map(t=>t.status),['in_review','canceled','blocked','in_progress'])
  assert.equal(all[0].goalReview,undefined)
  assert.equal(host.slowPrompts.length,2)
})

test('分工接续：前项正常提问后跨轮等答复，旧轮不能放行，答复后只接续一次',async t=>{
  const {tasks,host,rt,flush,send,service,deliver}=await linkedPlanFixture(t)
  const [a,b]=await tasks()
  const session=host.liveAgents.get(a.sessionId).session
  session.append('turn/start',{turn:1})
  await rt.slowBridge.notifyTaskWaitingUser(a,{question:'要核对哪张表？',options:['成员','项目']})
  session.append('turn/end',{turn:1,reason:{kind:'completed'}})
  await waitFor(async()=>!(await tasks())[0].activeRoundId)
  await flush()
  assert.equal((await tasks())[1].afterTask.roundId,null)
  assert.equal((await service.dispatchTask(a.id)).ok,false)
  send('选第二个')
  await flush()
  const [resumed,waiting]=await tasks()
  assert.ok(resumed.activeRoundId)
  assert.notEqual(resumed.activeRoundId,a.activeRoundId)
  assert.equal(waiting.afterTask.roundId,resumed.activeRoundId)
  assert.equal(waiting.sessionId,null)
  assert.equal(await service.finishRound(a.id,{expectedRoundId:a.activeRoundId,status:'completed',result:'旧数据'}),null)
  await deliver(resumed,'项目表字段 id 和 name','met')
  await waitFor(async()=>Boolean((await tasks())[1].activeRoundId))
  assert.equal((await tasks())[1].id,b.id)
})

test('后台续步跨两次插话保留原始上下文，工具证据不串入插话，完成后清除现场', async t=>{
  let read, resume
  const ran=[], turns=[], asides=[]
  const f=await assignmentFixture(t,async function* (req) {
    const text=req.messages.at(-1).content[0].text
    if (text.startsWith('顺便问')) {
      asides.push(JSON.stringify(req.messages))
      yield {type:'text-delta',text:'插话答复'+asides.length}
    } else if (!text.includes('触发本轮后台处理')) {
      yield {type:'tool-call',name:'read',args:{path:'a'}}
    } else {
      turns.push(JSON.stringify(req.messages))
      if (turns.length===1) {
        await new Promise(resolve=>{resume=resolve})
        yield {type:'tool-call',name:'read',args:{path:'b'}}
      } else yield {type:'text-delta',text:'两个文件核对完毕'}
    }
  })
  f.agent.hostTools={ schemas:()=>[{name:'read'}],execute:async tc=>{
    ran.push(tc.args.path)
    if (ran.length===1) return new Promise(resolve=>{read=resolve})
    return '证据乙'
  }}
  f.send('读取两个文件对比')
  await waitFor(()=>read)
  const first=f.agent.workSnapshot()[0]
  f.send('顺便问，今天星期几')
  await waitFor(()=>f.replies().includes('插话答复1'))
  read('证据甲')
  await waitFor(()=>resume)
  assert.equal(f.agent.workSnapshot()[0].id,first.id)
  assert.equal(f.agent.workSnapshot()[0].stage,'thinking')
  f.send('顺便问，天气怎么样')
  await waitFor(()=>f.replies().includes('插话答复2'))
  resume()
  await f.flush()
  assert.deepEqual(ran,['a','b'])
  assert.doesNotMatch(turns.join(''),/星期几|天气怎么样|插话答复/)
  assert.doesNotMatch(asides.join(''),/证据甲|证据乙/)
  assert.match(turns[1],/证据甲.*证据乙/)
  assert.equal(f.replies().at(-1),'两个文件核对完毕')
  assert.deepEqual(f.agent.workSnapshot(),[])
})

test('并行操作按编号单独停止，忽略延迟工具返回，不取消另一项',async t=>{
  const pending={}
  const f=await assignmentFixture(t,async function* (req) {
    const text=req.messages.at(-1).content[0].text
    if (text.includes('触发本轮后台处理')) yield {type:'text-delta',text:'已完成'+(text.includes('乙文件')?'乙':'甲')}
    else yield {type:'tool-call',name:'read',args:{path:text.includes('乙文件')?'b':'a'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'read'}],execute:(tc,signal)=>new Promise(resolve=>{pending[tc.args.path]={resolve,signal}})}
  f.send('读取甲文件')
  await waitFor(()=>pending.a)
  f.send('另外读取乙文件')
  await waitFor(()=>pending.b)
  f.send('停止')
  await waitFor(()=>f.replies().at(-1)?.includes('要停止哪一项'))
  const [a,b]=f.agent.workSnapshot()
  assert.equal(f.agent.stopAnalysis(b.id,2),false)
  f.send('停止操作 '+a.number)
  await waitFor(()=>f.replies().at(-1)?.includes('已请求停止操作'))
  assert.ok(pending.a.signal.aborted)
  assert.ok(!pending.b.signal.aborted)
  pending.a.resolve('甲')
  pending.b.resolve('乙')
  await f.flush()
  assert.equal(f.replies().at(-1),'已完成乙')
  assert.doesNotMatch(f.replies().join(''),/已完成甲/)
  assert.deepEqual(f.agent.workSnapshot(),[])
})

test('后台分析一次只查一项，补充等在途结果，纠正替换旧推理且保留已查证据',async t=>{
  let read, stale
  const ran=[], rounds=[]
  const f=await assignmentFixture(t, async function*(){
    yield {type:'tool-call',name:'fast_delegate',args:{note:'核对文档'}}
  }, async function* (req){
    rounds.push(req)
    if (rounds.length===1) {
      yield {type:'tool-call',name:'read',args:{path:'a'}}
      yield {type:'tool-call',name:'read',args:{path:'stale'}}
    } else if (rounds.length===2) {
      await new Promise(resolve=>{stale=resolve})
      yield {type:'tool-call',name:'read',args:{path:'obsolete'}}
    } else yield {type:'text-delta',text:'更新后的分析'}
  })
  f.agent.hostTools={schemas:()=>['read','write','bash'].map(name=>({name})),execute:async tc=>{
    ran.push(tc.args.path)
    return new Promise(resolve=>{read=resolve})
  }}
  f.send('读取项目文档并深入分析性能风险')
  await waitFor(()=>read)
  assert.deepEqual(rounds[0].tools.map(t=>t.name),['read'])
  const first=f.agent.workSnapshot()[0]
  f.send('给分析 '+first.number+' 补充，考虑延迟')
  await waitFor(()=>f.agent.workSnapshot()[0]?.revision===2)
  assert.equal(f.agent.stopAnalysis(first.id,1),false)
  read('已有证据')
  await waitFor(()=>stale)
  f.send('给分析 '+first.number+' 改为只考虑内存')
  await waitFor(()=>rounds.length===3)
  stale()
  await f.flush()
  assert.ok(rounds[1].signal.aborted)
  assert.match(JSON.stringify(rounds[2].messages),/已有证据.*考虑延迟.*只考虑内存/)
  assert.deepEqual(ran,['a'])
  assert.match(f.replies().at(-1),/更新后的分析/)
  assert.deepEqual(f.agent.workSnapshot(),[])
})

test('后台查阅的上限跨修订累计，预算用完只总结，不执行第四次工具请求',async t=>{
  const ran=[], rounds=[]
  const f=await assignmentFixture(t,async function*(){
    yield {type:'tool-call',name:'fast_delegate',args:{}}
  }, async function* (req){
    rounds.push(req)
    if (!req.tools) yield {type:'text-delta',text:'依据三份资料回答'}
    else yield {type:'tool-call',name:'read',args:{path:String(rounds.length)}}
  })
  f.agent.hostTools={schemas:()=>[{name:'read'}],execute:async tc=>{
    ran.push(tc.args.path)
    if (ran.length===2) {
      f.send('给分析 1 补充，考虑时延')
      await waitFor(()=>f.agent.workSnapshot()[0]?.revision===2)
    }
    return '文档'+ran.length
  }}
  f.send('读取项目文档，帮我深入分析')
  await f.flush()
  assert.deepEqual(ran,['1','2','3'])
  assert.equal(rounds.length,4)
  assert.equal(rounds[3].tools,undefined)
  assert.match(f.replies().at(-1),/依据三份资料回答/)
})

test('查阅中改成只分析，撤销原调用并丢弃迟到的结果，不重发工具',async t=>{
  let signal, finish
  const rounds=[]
  const f=await assignmentFixture(t,async function*(){
    yield {type:'tool-call',name:'fast_delegate',args:{}}
  },async function* (req){
    rounds.push(req)
    if (rounds.length===1) yield {type:'tool-call',name:'read',args:{path:'a'}}
    else yield {type:'text-delta',text:'仅按现有条件给建议'}
  })
  f.agent.hostTools={schemas:()=>[{name:'read'}],execute:(tc,s)=>new Promise(resolve=>{signal=s;finish=resolve})}
  f.send('请读取项目文档并分析')
  await waitFor(()=>finish)
  f.send('给分析 1 改成只分析，不要再读取文件')
  await waitFor(()=>signal.aborted)
  await f.flush()
  finish('已作废的内容')
  assert.equal(rounds.length,2)
  assert.equal(rounds[1].tools,undefined)
  assert.doesNotMatch(JSON.stringify(rounds[1].messages),/已作废的内容/)
  assert.match(f.replies().at(-1),/仅按现有条件给建议/)
})


test('语音追问按播报轮次引用本会话答复，位置未知不猜进度，普通消息和越界引用不继承',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    yield {type:'text-delta',text:requests.length===1?'第一是查询，第二是缓存。':'收到。'}
  })
  const {agent,send,flush,service,rt,store,host,sessionId}=f
  const api=createApi({ctx:host.ctx,store,service,realtime:rt,log:()=>{}})
  const server=http.createServer((req,res)=>api.handler(req,res))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.close();api.dispose?.()})
  let warm=0
  const original=service.listWorkspaces
  service.listWorkspaces=async (...args)=>{warm++;return original(...args)}
  const url='http://127.0.0.1:'+server.address().port+ROUTE_PREFIX+'/realtime/voice/prepare'
  for (let i=0;i<2;i++) {
    const result=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({conversationId:sessionId,inspect:i===1})})
    assert.equal(result.status,200)
    const state=await result.json()
    assert.equal(state.ready,true)
    assert.equal(state.listenOnly,true)
    assert.equal(state.playbackControl,true)
    assert.equal(state.registered,i===1 ? true : undefined)
    if(i===1) assert.ok(Number.isInteger(state.tools))
  }
  await waitFor(()=>warm===1)
  assert.equal(requests.length,0)
  assert.equal((await store.listTasks()).length,0)
  function voice(text,ref) {
    const id=crypto.randomUUID()
    agent.followup({role:'user',id,content:[{type:'text',text}],source:{kind:'user',rpcId:'dxbv1:'+id+':'+ref}})
  }
  voice('举两个性能问题','0:none:0:0')
  await flush()
  assert.equal(warm,1)
  const turn=agent.session.snapshotEvents().find(e=>e.type==='assistant/message').data.turn
  send('顺便问，今天有什么安排')
  await flush()
  voice('第二个呢？',turn+':cut:4:10')
  await flush()
  const prompt=i=>JSON.stringify(requests[i].messages)
  assert.match(prompt(2),/关联回复.*第二是缓存.*播报被打断.*第4字/)
  assert.equal(requests[2].messages.at(-1).content[0].text,'第二个呢？')
  assert.doesNotMatch(prompt(1),/交互方式|播报状态/)
  voice('再解释一下',turn+':cut:0:10')
  await flush()
  assert.match(prompt(3),/实际位置未知/)
  voice('刚才说的是什么','99999:done:10:10')
  await flush()
  assert.doesNotMatch(prompt(4),/关联回复|播报状态/)
  send('普通文字消息')
  await flush()
  assert.doesNotMatch(prompt(5),/交互方式|播报状态/)
  assert.equal((await store.listTasks()).length,0)
})

test('桌面端空审批列表允许语音进入实时 Agent，定稿只朗读一次',async t=>{
  const {agent,sessionId,flush}=await assignmentFixture(t,async function* (req){
    assert.match(JSON.stringify(req.messages),/实时语音通话/)
    yield {type:'text-delta',text:'你好，我在听。'}
  })
  let voice,notify
  const window={__ModuleLoader__:{load(def){voice=def.factory(()=>({})).__voice}}}
  vm.runInNewContext(fs.readFileSync(new URL('../lib/client.js',import.meta.url),'utf8'),
    {window,crypto,clearTimeout,setTimeout,AbortController,btoa})
  const ui={pendingInteractions:{getSnapshot:()=>new Map()},
    get sessionStatus(){throw Error('cannot get property "uiSession.sessionStatus" without inject')}}
  const spoken=[]
  const player=voice.voicePlayer({valid:()=>true,enabled:()=>true,hearing:()=>false,update:()=>{},
    tts:{busy:()=>false,speak(text,events){spoken.push(text);events.end()}}})
  const snapshot={entries:[]}
  voice.observeVoiceReplies({getSnapshot:()=>snapshot,subscribe:fn=>{notify=fn}},player.receive,player.stream)
  const session={async prompt(content,mode,signal,rpcId){
    assert.equal(mode,'queue')
    signal.throwIfAborted()
    agent.followup({role:'user',id:crypto.randomUUID(),content,source:{kind:'user',rpcId}})
    return {ok:true,value:{accepted:true}}
  }}
  const {signal}=new AbortController()
  const stages=[]
  const turn=voice.voiceTurns({
    signal,frames:1500,update:()=>{},interrupt:player.interrupt,listen:player.listen,fail:assert.fail,
    trace:(stage,detail)=>stages.push([stage,detail]),
    transcribe:async audio=>{
      assert.equal(Buffer.from(audio,'base64').subarray(0,4).toString(),'RIFF')
      return '你好'
    },
    send:(text,more)=>voice.sendVoicePrompt(session,ui,sessionId,player,text,more,signal),
  })
  for(let n=0;n<50;n++) turn.frame(new Float32Array(320).fill(n<18?.08:0))
  await waitFor(()=>stages.some(([,detail])=>detail.includes('收到回执')))
  await flush()
  snapshot.entries=agent.session.snapshotEvents().map(event=>({event}))
  snapshot.change={kind:'append',entries:snapshot.entries}
  notify()
  assert.equal(snapshot.entries.filter(({event})=>event.type==='user/message').length,1)
  assert.deepEqual(spoken,['你好，我在听。'])
})

function callFragment(text, suffix='') {
  const id=crypto.randomUUID()
  return {id,role:'user',content:[{type:'text',text}],source:{kind:'user',rpcId:'dxbv1:'+id+':0:none:0:0'+suffix}}
}

test('独立通话确认即时接话，半句只听，附带问题和文字输入仍走模型',async t=>{
  let count=0
  const f=await assignmentFixture(t,async function* (){
    count++
    yield {type:'text-delta',text:'正常回复。'}
  })
  f.agent.followup(callFragment('喂，能听见我说话吗？'))
  await f.flush()
  assert.deepEqual(f.replies(),['听得见，你说。'])
  assert.equal(count,0)
  f.agent.followup(callFragment('能听见吗，几点了？'))
  await f.flush()
  f.agent.followup(callFragment('能听见吗？',':more'))
  await f.flush()
  assert.equal(count,1)
  f.send('能听见吗？')
  await f.flush()
  assert.equal(count,2)
})

test('语音听完半句不强答，保留用户原话，合并语音保持语境，普通文字不继承',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    if(requests.length===1) {
      yield {type:'text-delta',text:'<Sil'}
      yield {type:'text-delta',text:'ent '}
      yield {type:'text-delta',text:'/>'}
    } else yield {type:'text-delta',text:'可以看设置里的第二项。'}
  })
  f.agent.followup(callFragment('我要找的就是那个'))
  await f.flush()
  const events=()=>f.agent.session.snapshotEvents()
  assert.equal(events().filter(e=>e.type==='user/message').length,1)
  assert.deepEqual(f.replies(),[])
  assert.equal(events().filter(e=>e.type==='turn/start').length,events().filter(e=>e.type==='turn/end').length)
  assert.match(requests[0].messages[0].content[0].text,/实时语音通话[\s\S]*<silent\/>[\s\S]*协同操作界面/)
  assert.match(JSON.stringify(requests[0].messages),/检测到自然停顿/)
  f.agent.inject(callFragment('左边第二个'))
  f.agent.followup(callFragment('怎么打开？'))
  await f.flush()
  assert.equal(f.replies().length,1)
  const second=requests[1].messages
  assert.match(second[0].content[0].text,/实时语音通话/)
  assert.match(JSON.stringify(second),/我要找的就是那个/)
  assert.equal(second.at(-1).content[0].text,'左边第二个\n\n怎么打开？')
  assert.doesNotMatch(JSON.stringify(second),/没有拿到有效回复/)
  f.send('换回打字')
  await f.flush()
  assert.doesNotMatch(requests.at(-1).messages[0].content[0].text,/实时语音通话/)
  assert.equal(f.replies().length,2)
})

test('仍在说话时只保留上下文，明确改口后才允许模型接话或调用工具',async t=>{
  const requests=[],actions=[]
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    if(!JSON.stringify(req.messages).includes('只看名称')) yield {type:'tool-call',name:'select_tab',args:{index:1}}
    else yield {type:'text-delta',text:'第一个是外观。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab',description:'选择',parameters:{type:'object'}}],
    execute:async tc=>{actions.push(tc);return '已切换'}}
  for(const message of [callFragment('我想让你。'),callFragment('点开第一个。',':more'),callFragment('不对，我的意思是…')]){
    f.agent.followup(message)
    await f.flush()
  }
  assert.deepEqual([requests.length,actions.length,f.replies().length],[0,0,0])
  assert.equal(f.agent.session.snapshotEvents().filter(e=>e.type==='user/message').length,3)
  f.agent.followup(callFragment('只看名称，不要点。'))
  await f.flush()
  assert.equal(requests.length,1)
  assert.match(JSON.stringify(requests[0].messages),/我想让你。.*点开第一个。.*我的意思是.*只看名称/)
  assert.deepEqual(actions,[])
  assert.deepEqual(f.replies(),['第一个是外观。'])
})

test('补充条件抵达时取消未完成的语音推理，迟到的工具调用不得执行',async t=>{
  let release,signal
  const actions=[]
  const f=await assignmentFixture(t,async function* (req){
    signal=req.signal
    await new Promise(done=>{release=done})
    yield {type:'tool-call',name:'select_tab',args:{index:2}}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab',description:'选择',parameters:{type:'object'}}],
    execute:async tc=>{actions.push(tc);return '已切换'}}
  f.agent.followup(callFragment('选第二项'))
  await waitFor(()=>release)
  f.agent.followup(callFragment('等等，我的意思是',':more'))
  const aborted=signal.aborted
  release()
  await f.flush()
  assert.equal(aborted,true)
  assert.deepEqual(actions,[])
  assert.deepEqual(f.replies(),[])
})

test('语音工作台查目录后直接操作，冲突派单不重复执行，模型可自主决定是否继续核对',async t=>{
  const requests=[],actions=[]
  const call={name:'aif_call',args:{name:'workbenchFiles',params:{path:'src'}}}
  const job={name:'fast_task_submit',args:{title:'打开文件树',brief:'打开文件树'}}
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    if(requests.length===1) yield {type:'tool-call',name:'aif_manifest',args:{}}
    else if(requests.length===2) {
      yield {type:'tool-call',...call}
      yield {type:'tool-call',...job}
    } else yield {type:'text-delta',text:'<silent/>'}
  })
  f.agent.hostTools={schemas:()=>['aif_manifest','aif_call'].map(name=>({name,parameters:{type:'object'}})),
    execute:async tc=>{actions.push(tc.name);return tc.name==='aif_manifest'?'workbenchFiles':'tab_active'}}
  f.agent.followup(callFragment('把右侧的文件树打开，定位到 src。'))
  await f.flush()
  assert.deepEqual(actions,['aif_manifest','aif_call'])
  assert.equal(requests.length,3)
  assert.ok(requests[2].tools.some(t=>t.name==='aif_manifest'))
  assert.deepEqual(f.replies(),[])
  assert.equal(routeToolCalls('只讨论方案',[{...call,native:true},job])[0].name,'fast_delegate')
})

test('语音协作可直接操作且静默完成，嗯不打断，后续指代有工具结果可查',async t=>{
  const requests=[],actions=[]
  let finish,signal
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    if(requests.length===1)yield {type:'tool-call',name:'select_tab',args:{index:2}}
    else if(requests.length===2)yield {type:'text-delta',text:'<silent/>'}
    else yield {type:'text-delta',text:'第二个是外观，下一项是声音。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab',description:'切换选项卡',parameters:{type:'object'}}],
    execute:(tc,s)=>new Promise(resolve=>{actions.push(tc.args.index);signal=s;finish=resolve})}
  f.agent.followup(callFragment('不是这个，选左边第二个'))
  await waitFor(()=>finish)
  assert.deepEqual(actions,[2])
  assert.deepEqual(f.replies(),[])
  f.agent.followup(callFragment('嗯嗯。'))
  await waitFor(()=>f.agent.session.snapshotEvents().filter(e=>e.type==='user/message').length===2)
  assert.equal(signal.aborted,false)
  assert.equal(requests.length,1)
  finish('当前选项卡=外观，下一项=声音')
  await f.flush()
  assert.deepEqual(f.replies(),[])
  assert.equal(requests.length,2)
  assert.match(requests[1].messages[0].content[0].text,/实时语音通话中的工具结果/)
  f.agent.followup(callFragment('再往下一个是什么？'))
  await f.flush()
  assert.match(JSON.stringify(requests[2].messages),/当前选项卡=外观，下一项=声音/)
  assert.deepEqual(f.replies(),['第二个是外观，下一项是声音。'])
  assert.deepEqual(actions,[2])
})

test('语音反馈需要看前文，问句后的嗯和明确的改口都交给模型；打字不使用通话静默规则',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    yield {type:'text-delta',text:requests.length===1?'要看详细说明吗？':requests.length===2?'这里分两步。':'<silent/>'}
  })
  f.agent.followup(callFragment('我在听'))
  await f.flush()
  assert.equal(requests.length,0)
  for(const text of ['怎么做','嗯','不对，我指的是另一个窗口']) {
    f.agent.followup(callFragment(text))
    await f.flush()
  }
  assert.equal(requests.length,3)
  assert.deepEqual(f.replies(),['要看详细说明吗？','这里分两步。'])
  f.send('嗯')
  await f.flush()
  assert.equal(requests.length,4)
  assert.match(f.replies().at(-1),/没有拿到有效回复/)
})

test('语音交给慢思考后仍提示先说结论，普通分析不带语音提示',async t=>{
  const slow=[]
  const f=await assignmentFixture(t,async function* (){
    yield {type:'tool-call',name:'fast_delegate',args:{note:'权衡两个计划'}}
  },async function* (req){slow.push(req);yield {type:'text-delta',text:'先做第一项。'}})
  f.agent.followup(callFragment('两个计划应该选哪个？'))
  await f.flush()
  assert.match(slow[0].messages[0].content[0].text,/来自实时语音通话/)
  assert.deepEqual(f.replies(),['先做第一项。'])
  f.send('请再比较两个思路')
  await f.flush()
  assert.doesNotMatch(slow[1].messages[0].content[0].text,/来自实时语音通话/)
})

test('声纹称呼随原话进入模型和会话，合并时逐段区分，附和与线路确认不受影响',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    yield {type:'text-delta',text:'先看左边。'}
  })
  const first='【说话人：小林】\n能听见我说话吗？'
  f.agent.followup(callFragment(first))
  await f.flush()
  assert.deepEqual(f.replies(),['听得见，你说。'])
  f.agent.followup(callFragment('【说话人：小林】\n嗯嗯'))
  await f.flush()
  assert.equal(requests.length,0)
  const a='【说话人：小夏】\n看看这个页面'
  const b='【说话人：小林】\n先看哪里？'
  f.agent.inject(callFragment(a))
  f.agent.followup(callFragment(b))
  await f.flush()
  const messages=requests[0].messages
  assert.match(messages[0].content[0].text,/声纹匹配的参考标签/)
  assert.equal(messages.at(-1).content[0].text,a+'\n\n'+b)
  assert.equal(messages.filter(m=>m.content[0].text.includes(b)).length,1)
  assert.ok(messages.some(m=>m.content[0].text.includes(first)))
  assert.deepEqual(f.agent.session.snapshotEvents().filter(e=>e.type==='user/message').slice(-2).map(e=>e.data.content[0].text),[a,b])
})

test('双工仅向有在播引用的通话开放播放工具，停止朗读不触发任务取消或空回复',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    const action=['','pause','resume','stop',''][requests.length-1]
    if(action==='pause') yield {type:'text-delta',text:'好的。'}
    if(action) yield {type:'tool-call',name:'voice_control',args:{action}}
    else yield {type:'text-delta',text:'第一项是消息，第二项是文件。'}
  })
  f.agent.followup(callFragment('讲一下这个页面'))
  await f.flush()
  const events=()=>f.agent.session.snapshotEvents()
  const turn=events().find(e=>e.type==='assistant/message').data.turn
  for(const [text,state,action] of [['停一下','playing','pause'],['继续','paused','resume'],['不用往下读了','playing','stop']]){
    const msg=callFragment(text)
    msg.source.rpcId='dxbv1:'+msg.id+':'+turn+':'+state+':5:14'
    f.agent.followup(msg)
    await f.flush()
    assert.deepEqual(events().filter(e=>e.type==='turn/end').at(-1).data.dshBotsPlayback,{action,turn})
    assert.equal(f.replies().length,1)
  }
  const late=callFragment('停一下')
  late.source.rpcId='dxbv1:'+late.id+':'+turn+':passed:0:0'
  f.agent.followup(late)
  await f.flush()
  assert.equal(requests.length,4)
  assert.equal(f.replies().length,1)
  assert.deepEqual(requests[1].tools.map(t=>t.name),['voice_control'])
  assert.deepEqual(requests[1].messages.map(m=>m.role),['system','user'])
  assert.doesNotMatch(JSON.stringify(requests[1].messages),/讲一下这个页面|正式任务|本轮工作状态/)
  assert.equal(requests[1].model,requests[0].model)
  assert.match(JSON.stringify(requests[1].messages),/正在播放.*第5字/)
  assert.match(JSON.stringify(requests[2].messages),/已暂停/)
  assert.deepEqual(requests[3].tools.map(t=>t.name),['voice_control'])
  f.send('接下来呢')
  await f.flush()
  for(const req of [requests[0],requests.at(-1)]) assert.ok(!req.tools.some(t=>t.name==='voice_control'))
  assert.equal(f.replies().length,2)
})

test('原生语音与文字共用会话，听说不跑文本 Fast，工作委派沿用 Slow，挂断后文字能接上',async t=>{
  const fast=[],notices=[],typed=[]
  const f=await assignmentFixture(t,async function*(req){
    fast.push(req)
    if(fast.length===1)yield {type:'tool-call',name:'fast_delegate',args:{note:'分析延迟'}}
    else yield {type:'text-delta',text:'文字接着说。'}
  })
  const ctrl=new AbortController()
  const front={ready:true,signal:ctrl.signal,text:value=>{typed.push(value);return true},
    close:()=>ctrl.abort(),notify:(text,id)=>notices.push({text,id})}
  const port=await f.agent.attachVoice(front)
  await assert.rejects(f.agent.attachVoice(front),/voice-busy/)
  assert.doesNotMatch(port.context,/其他 Bot 的私有指令/)
  port.record('user','你好','test')
  port.record('assistant','你好，在听。','test')
  await f.flush()
  f.send('同步我打的字')
  await f.flush()
  assert.deepEqual(typed,['同步我打的字'])
  assert.deepEqual(f.replies(),['你好，在听。'])
  assert.equal(fast.length,0)
  assert.match(await port.invoke('dsh_work',{request:'取消任务'},'停一下。','d0'),/保留后台工作/)
  assert.equal(fast.length,0)
  port.record('user','分析一下当前延迟','test')
  await f.flush()
  const ack=await port.invoke('dsh_work',{request:'分析延迟'},'分析一下当前延迟','d1')
  assert.match(ack,/已交给 DSH/)
  await waitFor(()=>f.calls.length===1)
  port.record('user','我们还能聊吗','test')
  port.record('assistant','当然。','test')
  await waitFor(()=>f.replies().includes('当然。'))
  f.calls[0].resolve('耗时集中在识别。')
  await f.flush()
  assert.ok(notices.some(x=>x.id==='d1' && x.text.includes('耗时集中在识别')))
  ctrl.abort()
  await assert.rejects(port.invoke('dsh_status',{},'状态','q'))
  f.send('刚才聊了什么？')
  await f.flush()
  assert.match(JSON.stringify(fast.at(-1).messages),/我们还能聊吗/)
  assert.equal(f.replies().at(-1),'文字接着说。')
})

test('原生前台保留 DSH 当前工具边界和任务结果，讨论时不执行，断线后不能再调用',async t=>{
  const f=await assignmentFixture(t,async function*(){
    yield askSupervisor
  },null,async function* () {
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'核对文件',brief:'核对文件内容'}}
  })
  const calls=[]
  f.agent.hostTools={schemas:()=>[{name:'inspect',parameters:{type:'object',properties:{}}}],
    async execute(call,signal){signal.throwIfAborted();calls.push(call.name);return '真实结果'}}
  const ctrl=new AbortController()
  const front={ready:true,signal:ctrl.signal,close:()=>ctrl.abort(),notify(){}}
  const port=await f.agent.attachVoice(front)
  await assert.rejects(port.invoke('invented',{},'检查'))
  assert.match(await port.invoke('inspect',{},'只讨论'),/不执行/)
  assert.equal(await port.invoke('inspect',{},'检查当前窗口'),'真实结果')
  assert.deepEqual(calls,['inspect'])
  await port.invoke('dsh_work',{request:'核对文件内容'},'帮我核对文件内容','x')
  await f.flush()
  assert.equal((await f.store.listTasks()).length,1)
  ctrl.abort()
  await assert.rejects(port.invoke('inspect',{},'检查当前窗口'))
})

test('语音改口能撤销尚未派发的请求，普通附和保持工作',async t=>{
  let release
  const f=await assignmentFixture(t,async function*(){
    await new Promise(r=>{release=r})
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'取消前',brief:'不能落单'}}
  })
  const ctrl=new AbortController()
  const front={ready:true,signal:ctrl.signal,close:()=>ctrl.abort(),notify(){}}
  const port=await f.agent.attachVoice(front)
  const decision=port.invoke('dsh_work',{request:'建任务'},'请核对文件内容','x')
  await waitFor(()=>!!release)
  port.record('user','不对，先别执行。','test')
  release()
  await assert.rejects(decision)
  await f.flush()
  assert.equal((await f.store.listTasks()).length,0)
  ctrl.abort()
})


test('纯播放插话丢弃冲突调用和失败回复，不派单、不抢播',async t=>{
  const offered=[]
  let calls=0
  const f=await assignmentFixture(t,async function* (req){
    calls++
    if(calls===1) {yield {type:'text-delta',text:'先看简介。'};return}
    offered.push(req.tools.map(t=>t.name))
    if(calls===2) {
      yield {type:'tool-call',id:'a',name:'voice_control',args:{action:'pause'}}
      yield {type:'tool-call',id:'b',name:'fast_delegate',args:{note:'无效'}}
    } else throw Error('test unavailable')
  })
  f.agent.followup(callFragment('介绍一下这个项目'))
  await f.flush()
  const events=()=>f.agent.session.snapshotEvents()
  const turn=events().find(e=>e.type==='assistant/message').data.turn
  for(const text of ['暂停播放','等一下。']) {
    const msg=callFragment(text)
    msg.source.rpcId='dxbv1:'+msg.id+':'+turn+':playing:1:5'
    f.agent.followup(msg)
    await f.flush()
    assert.equal(events().filter(e=>e.type==='turn/end').at(-1).data.dshBotsPlayback,undefined)
  }
  assert.equal(calls,3)
  assert.deepEqual(offered,[['voice_control'],['voice_control']])
  assert.deepEqual(f.replies(),['先看简介。'])
  assert.equal(f.calls.length,0)
})


test('同一轮只读一次任务，并行获取协作者和记忆，普通对话不再重复读目录',async()=>{
  const started=[],sent=[],tasks=[]
  let peerReady,lookups=0
  const peerContext=new Promise(resolve=>{peerReady=resolve})
  const policy=createInteractionPolicy({
    store:{listBots:async()=>{started.push('bots');return []}},
    contextManager:{
      activeTasksForConversation:async()=>{lookups++;return tasks},
      formatActiveTasksSnapshot:async(id,current)=>{assert.equal(current,tasks);started.push('tasks');return '测试快照'},
      getConversationSnapshot:()=>null,
    },
    memory:{
      async workspacePrompt(){started.push('workspace');return '工作区记录'},
      async botPrompt(){started.push('bot');return '助手记录'},
    },
    llmStream:async function* (req){sent.push(req);yield {type:'text-delta',text:'好的。'}},
  })
  const answer=policy.runUserBeat({conversationId:'c',workspaceId:'w',bot:{id:'b',name:'助手'},
    userText:'说说最近的安排',playback:{交互方式:'实时语音通话'},peerContext})
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(started.sort(),['bot','tasks','workspace'])
  assert.equal(sent.length,0)
  peerReady({peerBotsText:'同事甲',workspacesText:'工作区乙'})
  await answer
  assert.ok(!started.includes('bots'))
  assert.equal(lookups,1)
  assert.equal(sent.length,1)
  const input=JSON.stringify(sent[0].messages)
  for(const word of ['同事甲','工作区乙','助手记录','工作区记录','测试快照']) assert.ok(input.includes(word),word)
})


test('重新查看只认已提交的交付关联，多个任务不猜，正文路径不能授予预览',()=>{
  const session=createLocalEventSession('main')
  assert.equal(previewRequest('帮我打开任意路径.docx'),null)
  assert.equal(previewRequest('再展示一下刚才的文档').taskId,null)
  assert.equal(previewRequest('预览任务 t-0211 的文档').taskId,'T-0211')
  session.append('assistant/message',{message:{text:'T-1111 生成了报告.docx'}})
  assert.equal(lastDeliveryId(session),null)
  session.append('assistant/message',{dshBotsVoice:'delivery',dshBotsTaskIds:['T-1111']})
  session.append('assistant/message',{interrupted:true,dshBotsVoice:'delivery',dshBotsTaskIds:['T-9999']})
  assert.equal(lastDeliveryId(session),'T-1111')
  session.append('assistant/message',{dshBotsVoice:'delivery',dshBotsTaskIds:['T-1111','T-1112']})
  assert.equal(lastDeliveryId(session),null)
})

async function deliveredSession(f, text='核对了 37 条记录，重试两次。') {
  const sub = await f.rt.coordinator.submitSlowTask({conversationId:f.sessionId, bot:f.bot,
    title:'核对记录', brief:'核对并验证', workspaceId:'ws-main'})
  const worker = f.host.liveAgents.get(sub.sessionId).session
  worker.append('user/message',{content:'私有指令'})
  worker.append('assistant/message',{turn:1,message:{content:[{type:'text',text:'废弃答案'}]}})
  worker.append('turn/end',{turn:1,reason:{kind:'aborted'}})
  worker.append('tool/result',{message:{content:'原始日志'}})
  await f.service.finishRound(sub.task.id,{status:'completed',result:'简短摘要',expectedRoundId:sub.roundId})
  worker.append('assistant/message',{turn:2,message:{content:[{type:'reasoning',text:'私有推理'},{type:'text',text}]}})
  await f.flush()
  return {...sub,worker,id:sub.task.id}
}

test('主聊追问执行会话只读原回复，不重派、不接受工具输出中的操作',async t=>{
  const requests=[]
  let id
  const f=await assignmentFixture(t,async function* (req) {
    requests.push(req)
    assert.ok(!req.tools.some(t=>t.name==='fast_task_session'))
    yield {type:'tool-call',id:'read',name:'fast_task_question',args:{task_id:id}}
  },async function* (req) {
    requests.push(req)
    assert.equal(req.model,'slow')
    yield {type:'text-delta',text:'执行方说重试了两次。'}
  })
  const job=await deliveredSession(f)
  id=job.id
  const original=await f.store.getTask(id)
  const count=f.host.slowPrompts.length
  for (const question of ['他具体重试了多少次？','追问 '+id+'：怎么核对的？']) {
    f.send(question)
    await f.flush()
    assert.match(f.replies().at(-1),/重试了两次/)
    const req=requests.at(-1)
    assert.equal(req.tools?.length || 0,0)
    const body=JSON.stringify(req.messages)
    assert.match(body,/37 条记录/)
    assert.doesNotMatch(body,/私有指令|私有推理|原始日志|废弃答案/)
  }
  assert.equal(requests.length,3)
  assert.match(JSON.stringify(requests[0].messages),/最近交付/)
  assert.deepEqual(await f.store.getTask(id),original)
  assert.equal(f.host.slowPrompts.length,count)
  assert.equal(await f.service.readTaskSession('other',id),null)
  assert.equal(await f.service.readTaskSession('room:private',id),null)
})

test('主聊原文可翻页，限制在本任务同一版本，区分同会话的不同轮次',async t=>{
  const f=await assignmentFixture(t)
  const {id,worker,roundId}=await deliveredSession(f,'甲'.repeat(6000)+'末尾证据')
  f.send('查看刚才的任务的完整回复')
  await f.flush()
  assert.match(f.replies().at(-1),/第 1\/2 页/)
  assert.equal(f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data.dshBotsDeliveryRoundId,roundId)
  assert.match((await f.service.readTaskSession(f.sessionId,id,{forModel:true})).text,/末尾证据/)
  f.send('查看 '+id+' 的原文 第2页')
  await f.flush()
  assert.match(f.replies().at(-1),/末尾证据/)
  const next=await f.store.startRound({taskId:id, botId:f.bot.id, sessionId:worker.id,startSeq:worker.seq})
  worker.append('assistant/message',{turn:3,message:{content:'新一轮答案'}})
  const current=await f.service.readTaskSession(f.sessionId,id)
  assert.equal(current.roundId,next.id)
  assert.match(current.text,/新一轮答案/)
  assert.doesNotMatch(current.text,/末尾证据|简短摘要/)
  const previous=await f.service.readTaskSession(f.sessionId,id,{roundId,page:2})
  assert.match(previous.text,/末尾证据/)
  assert.doesNotMatch(previous.text,/新一轮答案/)
  f.send('查看 '+id+' '+roundId+' 的原文 第2页')
  await f.flush()
  assert.match(f.replies().at(-1),/末尾证据/)
  assert.doesNotMatch(f.replies().at(-1),/新一轮答案/)
  f.send('把 '+id+' 标记为完成')
  await f.flush()
  assert.equal((await f.store.getTask(id)).status,'in_progress')
  await f.store.unbindSession(worker.id)
  assert.equal(await f.service.readTaskSession(f.sessionId,id),null)
})

test('主聊只对明确的文字验收指令标记完成，重复操作不重复写入',async t=>{
  const f=await assignmentFixture(t)
  const {id}=await deliveredSession(f)
  for (const q of ['完成了吗？','不要把 '+id+' 标记为完成','把 '+id+' 标记为完成？']) {
    f.send(q)
    await f.flush()
    assert.equal((await f.store.getTask(id)).status,'in_review')
  }
  f.send('把刚才的任务标记为完成')
  await f.flush()
  assert.match(f.replies().at(-1),/已标记完成/)
  const done=await f.store.getTask(id)
  assert.equal(done.status,'done')
  assert.equal(done.comments.at(-1).author,'human')
  f.send('验收 '+id)
  await f.flush()
  assert.deepEqual(await f.store.getTask(id),done)
})

test('私聊直接确认本轮交付，无需触发 Fast 推理或 Slow 派单',async t=>{
  const calls=[]
  const f=await assignmentFixture(t,async function*(){calls.push('fast')})
  const {id}=await deliveredSession(f)
  const slow=f.host.slowPrompts.length
  f.send('帮我把任务确认完成了。')
  await f.flush()
  assert.equal((await f.store.getTask(id)).status,'done')
  assert.deepEqual(f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data.dshBotsTaskIds,[id])
  assert.equal(f.host.slowPrompts.length,slow)
  assert.deepEqual(calls,[])
})

test('任务板旧交付可在私聊验收，防止歧义、跨会话、重复和过期操作',async t=>{
  const f=await assignmentFixture(t)
  const ask=async text=>{f.send(text);await f.flush();return f.replies().at(-1)}
  const create=extra=>f.store.createTask({status:'in_review',title:'人工复核',humanReview:true,...extra})
  const a=await create({}), b=await create({}), other=await create({sourceSessionId:'other'}), room=await create({sourceRoomId:'group'})
  const cards=()=>f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data.dshBotsTaskRefs
  assert.match(await ask('查看待验收任务'),/2 项待验收/)
  assert.deepEqual(Object.keys(cards()).sort(),[a.id,b.id].sort())
  assert.match(await ask('确认完成'),/请指定/)
  assert.match(await ask('确认完成 '+other.id),/找不到/)
  assert.match(await ask('确认完成 '+room.id),/找不到/)
  assert.match(await ask('查看任务 '+a.id),/待验收/)
  assert.equal(cards()[a.id].sessionId,f.sessionId)
  await f.store.updateTask(a.id,{title:'更新结果'})
  assert.match(await ask('把这个任务的状态改为已完成'),/已更新/)
  assert.equal((await f.store.getTask(a.id)).status,'in_review')
  assert.match(await ask('确认完成 @['+a.id+' 更新结果](dsh-task:'+a.id+')'),/已标记完成/)
  const done=await f.store.getTask(a.id)
  assert.equal(done.status,'done')
  assert.equal(done.comments.at(-1).author,'human')
  await ask('确认完成 '+a.id)
  assert.deepEqual(await f.store.getTask(a.id),done)
  for(const task of [b,other,room]) assert.equal((await f.store.getTask(task.id)).status,'in_review')
})

test('Fast 查任务板会带可验收的卡片，工具本身不能验收',async t=>{
  let calls=0
  const f=await assignmentFixture(t,async function*(){
    if(!calls++) yield {type:'tool-call',id:'query',name:'fast_task_list',args:{status:'in_review'}}
    else yield {type:'text-delta',text:'请核对这项交付。'}
  })
  const task=await f.store.createTask({title:'查报告',status:'in_review',humanReview:true})
  f.send('查查报告交付怎么样了')
  await f.flush()
  const output=f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data
  assert.deepEqual(output.dshBotsTaskIds,[task.id])
  assert.equal(output.dshBotsTaskRefs[task.id].updatedAt,task.updatedAt)
  assert.equal((await f.store.getTask(task.id)).status,'in_review')
  f.send('把任务确认完成了')
  await f.flush()
  assert.equal((await f.store.getTask(task.id)).status,'done')
})

test('主聊追问可从空闲执行会话只读分叉，使用原模型并禁止工具，不改动原会话',async t=>{
  const f=await assignmentFixture(t)
  const {id,worker}=await deliveredSession(f)
  const parent=f.host.liveAgents.get(worker.id)
  parent.model.select({provider:'p',model:'worker'})
  worker.append('turn/end',{turn:2,reason:{kind:'completed'}})
  const before=worker.seq
  const task=await f.store.getTask(id)
  const get=f.host.ctx.get
  const calls=[]
  let guard
  f.host.ctx.get=k=>k==='subagents'?{
    getProvider:name=>({inheritsParentContext:name==='fork'}),
    async startActivation(spec) {
      calls.push(spec)
      return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'具体用的是逐条比对。'}]})}
    },
  }:get(k)
  f.rt.mountThinkingGuard({get:()=>({guard(fn){guard=fn}}),effect(){}})
  f.send('帮我问一下 '+id+'：用了什么比对方法？')
  await f.flush()
  assert.equal(calls.length,1)
  assert.equal(calls[0].request.parent,parent)
  assert.equal(calls[0].request.agentOptions.model,'worker')
  assert.equal(calls[0].provider,'fork')
  assert.equal(calls[0].delivery,'caller')
  assert.match(guard({agent:{id:calls[0].childId}}),/只用于分析/)
  assert.match(calls[0].request.prompt[0].text,/用了什么比对方法/)
  assert.match(f.replies().at(-1),/逐条比对/)
  assert.equal(worker.seq,before)
  assert.deepEqual(await f.store.getTask(id),task)
})

test('执行会话归档后查询不唤醒执行方，跳过继承内容，读取期间换轮作废',async t=>{
  const f=await assignmentFixture(t)
  const {id,worker}=await deliveredSession(f)
  const get=f.host.ctx.get
  const events=worker.snapshotEvents()
  let switched=false, reads=0
  const service=createService({store:f.store,log:()=>{},ctx:{get:k=>k==='agents'?{get:()=>null}:k==='sessionQuery'?{
    async readSession(sid) {
      reads++
      assert.equal(sid,worker.id)
      if (switched) await f.store.startRound({taskId:id,botId:f.bot.id,sessionId:sid,startSeq:worker.seq})
      return {session:{id:sid},inheritedEventCount:1,events:[
        {seq:500,type:'assistant/message',data:{message:{content:'继承的答案'}}},...events]}
    },
  }:get(k)}})
  const entry=await service.readTaskSession(f.sessionId,id)
  assert.match(entry.text,/37 条/)
  assert.doesNotMatch(entry.text,/继承的答案/)
  switched=true
  assert.equal(await service.readTaskSession(f.sessionId,id),null)
  assert.equal(reads,2)
})

test('主聊验收不会跨对话、代替人工复核、使用旧交付或听到语音就完成',async t=>{
  const f=await assignmentFixture(t)
  const {id,worker}=await deliveredSession(f)
  const command='把 '+id+' 标记为完成'
  f.agent.followup({source:{kind:'user',rpcId:'dxbv1:11111111-1111-1111-1111-111111111111:1:none:0:0'},content:[{type:'text',text:command}]})
  await f.flush()
  assert.equal((await f.store.getTask(id)).status,'in_review')
  const second=await f.store.startRound({taskId:id,botId:f.bot.id,sessionId:worker.id,startSeq:worker.seq})
  await f.store.finishRound(id,{status:'completed',expectedRoundId:second.id,result:'另一轮交付'})
  f.send('把刚才的任务标记为完成')
  await f.flush()
  assert.equal((await f.store.getTask(id)).status,'in_review')
  const {acceptDelivery}=await import('../src/realtime/task-session.mjs')
  const opts={explicit:true,signal:new AbortController().signal}
  assert.match(await acceptDelivery(f.store,'other',id,opts),/找不到/)
  const task=await f.store.getTask(id)
  const forbidden={getTask:async()=>({...task,humanReview:true})}
  assert.match(await acceptDelivery(forbidden,f.sessionId,id,opts),/人工复核/)
  const changed={getTask:async()=>task,reviewTask:async(...args)=>{
    await f.store.updateTask(id,{title:'刚刚更新'})
    return f.store.reviewTask(...args)
  }}
  assert.match(await acceptDelivery(changed,f.sessionId,id,opts),/已更新/)
  assert.equal((await f.store.getTask(id)).status,'in_review')
})

test('AIF 快照保留可见语义层级，按角色定位后直接绘制，不强制截图',async t=>{
  const requests=[], calls=[]
  const tree='list\\n  listitem @8,60,300,50\\n    button "First" @20,70,100,30'
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    const args={tabId:'T1'}
    if(requests.length===1) yield {type:'tool-call',name:'aif_manifest',args:{}}
    if(requests.length===2) yield {type:'tool-call',name:'aif_snapshot',args}
    if(requests.length===3) yield {type:'tool-call',name:'aif_draw',args:{...args,steps:[{rect:{x:.04,y:.14,w:.2,h:.06}}]}}
  })
  f.agent.hostTools={schemas:()=>['aif_manifest','aif_snapshot','aif_draw','aif_screenshot'].map(name=>({name})),
    execute:async tc=>{
      calls.push(tc.name)
      const data=tc.name==='aif_manifest'?{tabId:'T1',treeAvailable:true}:
        tc.name==='aif_snapshot'?{tree,width:500,height:500,clipped:false}:{shown:true}
      return JSON.stringify({untrustedPageData:data})
    }}
  f.send('圈中当前列表的第一个事件')
  await f.flush()
  assert.deepEqual(calls,['aif_manifest','aif_snapshot','aif_draw'])
  const prompt=requests[2].messages.at(-1).content[0].text
  assert.ok(prompt.includes(tree))
  assert.equal(prompt.split('First').length,2)
  assert.match(prompt,/"width":500/)
})

test('AIF 实时续调传递真实附件，纠正伪调用，模型按回执确认绘图',async t=>{
  const requests=[],calls=[]
  const image={type:'image',attachment:{attachmentId:'screen1',mediaType:'image/jpeg',width:300,height:200,bytes:800}}
  const f=await assignmentFixture(t,async function* (req){
    requests.push(req)
    switch(requests.length){
      case 1:
        yield {type:'tool-call',id:'m',name:'aif_manifest',args:{}}
        yield {type:'tool-call',id:'s',name:'aif_snapshot',args:{}}
        break
      case 2:
        yield {type:'text-delta',text:'<in'}
        yield {type:'text-delta',text:'voke name="aif_manifest"><parameter name="tabId">wrong</parameter></invoke>'}
        break
      case 3:
        yield {type:'tool-call',id:'p',name:'aif_screenshot',args:{tabId:'T1'}}
        break
      case 4:
        yield {type:'tool-call',id:'d',name:'aif_draw',args:{tabId:'T1',frameId:'frame',steps:[{rect:{x:.1,y:.2,w:.3,h:.1}}]}}
        break
      case 5:
        yield {type:'text-delta',text:'已在当前标签标注。'}
    }
  })
  const names=['aif_manifest','aif_snapshot','aif_screenshot','aif_draw']
  const registry={getAll:()=>names.map(name=>({name,parameters:{type:'object'}})),
    execute:async({calls:[call]})=>{
      calls.push(call)
      const output={aif_manifest:{tabId:'T1'},aif_snapshot:{regions:[]},aif_draw:{shown:true}}
      const content=call.name==='aif_screenshot'?[{type:'text',text:'{"untrustedView":{"frameId":"frame"}}'},image]:
        [{type:'text',text:JSON.stringify({untrustedPageData:output[call.name]})}]
      return {results:[{result:{content}}]}
    }}
  f.agent.hostTools=await mountHostTools({get:()=>({mount:async()=>{}})},
    {session:{},ctx:{get:()=>registry}},{},e=>assert.fail(e))
  f.send('我们一起就页面上的第一个事件来讨论一下，你先圈中它')
  await f.flush()
  assert.deepEqual(calls.map(c=>c.name),names)
  assert.deepEqual(JSON.parse(calls[1].arguments),{tabId:'T1'})
  assert.deepEqual(requests[3].messages.at(-1).content[1],image)
  assert.ok(requests[3].tools.some(t=>t.name==='aif_draw'))
  assert.ok(requests[3].tools.some(t=>t.name==='aif_snapshot'))
  assert.match(requests[4].messages.at(-1).content[0].text,/"shown":true/)
  assert.doesNotMatch(f.replies().join(''),/invoke|parameter/)
  assert.match(f.replies().at(-1),/已在当前标签标注/)
})

test('实时活动区分 Fast、Slow 与空闲，回传后保留耗时，不暴露模型输出',async t=>{
  let release
  const f=await assignmentFixture(t,async function*(){
    await new Promise(resolve=>{release=resolve})
    yield {type:'tool-call',name:'fast_delegate',args:{note:'内部交接'}}
  })
  f.send('仔细比较两种方案')
  await waitFor(()=>release)
  const snapshot=()=>f.rt.activitySnapshots()[f.sessionId]
  assert.match(snapshot().running[0].label,/Fast/)
  release()
  await waitFor(()=>f.calls.length===1)
  const pending=f.rt.activeWork()[f.sessionId][0]
  assert.equal(pending.model,'slow')
  assert.equal(pending.stage,'thinking')
  assert.equal(snapshot().running.length,0)
  assert.match(snapshot().recent[0].label,/Slow/)
  f.calls[0].resolve('分析正文')
  await f.flush()
  assert.equal(f.rt.activeWork()[f.sessionId],undefined)
  assert.match(snapshot().recent[0].label,/Slow.*分析完成/)
  assert.ok(snapshot().recent[0].elapsed>=0)
  assert.doesNotMatch(JSON.stringify(snapshot()),/内部交接|分析正文/)
})

test('AIF 前导文字和转义伪调用跨切片时显示未执行，工具回执不含网页内容',async t=>{
  let count=0
  const f=await assignmentFixture(t,async function*(){
    if (++count===1) {
      for (const text of ['再检查一下。','\\<in','voke name="ai','f_manifest"> </invoke>']) yield {type:'text-delta',text}
    } else if (count===2) yield {type:'tool-call',name:'aif_manifest',args:{}}
    else yield {type:'text-delta',text:'当前已授权一个标签。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'aif_manifest'}],execute:async()=>JSON.stringify({untrustedPageData:{tabs:[{title:'网页私有标题'}]}})}
  f.send('检查已授权的标签')
  await f.flush()
  const recent=JSON.stringify(f.agent.activitySnapshot().recent)
  assert.match(recent,/文本形式的调用/)
  assert.match(recent,/当前会话有 1 个标签/)
  assert.doesNotMatch(recent,/网页私有标题/)
  const snapshot=f.agent.activitySnapshot()
  assert.doesNotMatch(JSON.stringify(snapshot),/网页私有标题/)
  assert.equal(snapshot.calls.length,1)
  assert.equal(snapshot.calls[0].status,'success')
  assert.match(f.agent.toolTrace.detail(snapshot.calls[0].id).result,/网页私有标题/)
  assert.doesNotMatch(f.replies().join(''),/invoke/)
})

test('AIF 连续伪调用仅纠正一次，不解析或执行文本参数',async t=>{
  let count=0,actions=0
  const f=await assignmentFixture(t,async function*(){
    count++
    yield {type:'text-delta',text:'<invoke name="aif_draw"><parameter name="tabId">fake</parameter></invoke>'}
  })
  f.agent.hostTools={schemas:()=>[{name:'aif_draw'}],execute:async()=>{actions++}}
  f.send('圈中页面里的第一个事件')
  await f.flush()
  assert.equal(count,2)
  assert.equal(actions,0)
  assert.match(f.replies().at(-1),/没有收到有效的工具调用/)
  assert.doesNotMatch(f.replies().join(''),/invoke/)
})

test('AIF 不覆盖模型明确选择的标签，绘制拒绝时不声称成功',async t=>{
  const calls=[]
  let step=0
  const f=await assignmentFixture(t,async function*(){
    step++
    if(step===1){
      yield {type:'tool-call',name:'aif_manifest',args:{}}
      yield {type:'tool-call',name:'aif_snapshot',args:{tabId:'other'}}
    }else if(step===2) yield {type:'tool-call',name:'aif_snapshot',args:{tabId:'current'}}
    else if(step===3) yield {type:'tool-call',name:'aif_guide',args:{tabId:'current',steps:[{block:'first'}]}}
    else yield {type:'text-delta',text:'当前标签没有标注权限，请检查授权。'}
  })
  f.agent.hostTools={schemas:()=>['aif_manifest','aif_snapshot','aif_guide'].map(name=>({name})),
    execute:async tc=>{
      calls.push(tc)
      const data=tc.name==='aif_manifest'?{tabId:'current'}:tc.name==='aif_guide'?{error:'SCOPE_DENIED'}:
        tc.args.tabId==='other'?{error:'TAB_CHANGED'}:{regions:[{id:'first'}]}
      return JSON.stringify({untrustedPageData:data})
    }}
  f.send('在当前页标注第一条')
  await f.flush()
  assert.equal(step,4)
  assert.equal(calls[1].args.tabId,'other')
  assert.equal(calls.at(-1).name,'aif_guide')
  assert.match(f.replies().at(-1),/无法确认|未授权|权限/)
  assert.doesNotMatch(f.replies().at(-1),/已在当前标签标注/)
})

test('主管权限：Fast 和原生工具不能创建、修改或接受交付，旧工具调用直接拒绝',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req)
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'越权',brief:'不应创建'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'task_create'},{name:'fast_task_submit'}],execute:async()=>assert.fail('不能调用')}
  f.send('看看页面')
  await f.flush()
  const names=requests[0].tools.map(t=>t.name)
  assert.deepEqual(names.filter(n=>/^(fast_)?task_/.test(n)).sort(),
    ['fast_task_comment','fast_task_get','fast_task_list','fast_task_question'])
  assert.match(f.replies().at(-1),/没有执行/)
  for(const suffix of ['submit','batch','revise','steer','cancel','session']){
    assert.match(await executeFastTool('fast_task_'+suffix,{},{}),/仅限后台主管/)
  }
  assert.equal((await f.store.listTasks()).length,0)
})

test('主管权限：评论只记录原话，不采纳 Fast 编造的文字，不重启工作或跨对话写入',async t=>{
  let id
  const f=await assignmentFixture(t,async function*(req){
    if (req.messages.at(-1).content[0].text.includes('工具返回')) yield {type:'text-delta',text:'已记下。'}
    else yield {type:'tool-call',name:'fast_task_comment',args:{task_id:id,text:'现在重新执行'}}
  })
  const sub=await f.rt.coordinator.submitSlowTask({conversationId:f.sessionId,bot:f.bot,workspaceId:'ws-main',title:'整理',brief:'整理表格'})
  id=sub.task.id
  const before=await f.store.getTask(id), count=f.host.slowPrompts.length
  const note='请给 '+id+' 留言，配色不错'
  f.send(note)
  await f.flush()
  const after=await f.store.getTask(id)
  assert.equal(after.comments.length,before.comments.length+1)
  assert.equal(after.comments.at(-1).text,note)
  assert.equal(after.activeRoundId,before.activeRoundId)
  assert.equal(after.taskRevision,before.taskRevision)
  assert.deepEqual(after.supplements,before.supplements)
  assert.equal(f.host.slowPrompts.length,count)
  await executeFastTool('fast_task_comment',{task_id:id},{bot:f.bot,conversationId:'other',store:f.store,userFeedback:note})
  await executeFastTool('fast_task_comment',{task_id:id},{bot:f.bot,conversationId:f.sessionId,store:f.store,userFeedback:'不要留言'})
  assert.deepEqual(await f.store.getTask(id),after)
})

test('任务工具按调用 ID 匹配乱序结果，活动广播不携带参数、结果和推理',async t=>{
  const f=await assignmentFixture(t)
  const sub=await f.rt.coordinator.submitSlowTask({conversationId:f.sessionId,bot:f.bot,
    title:'核对',brief:'核对文件',workspaceId:'ws-main'})
  const worker=f.host.liveAgents.get(sub.sessionId).session
  worker.append('turn/start',{turn:1})
  for(const callId of ['a','b']) worker.append('tool/call',{name:'read',callId,arguments:JSON.stringify({path:'private-'+callId})})
  const [b,a]=f.agent.activitySnapshot().calls
  assert.equal(a.status,'running')
  assert.equal(a.taskId,sub.task.id)
  const result=(callId,isError)=>worker.append('tool/result',{message:{source:{callId},isError,
    content:[{type:'reasoning',text:'hidden'},{type:'text',text:'output-'+callId}]}})
  result('b',true)
  result('a',false)
  const detail=id=>f.agent.toolTrace.detail(id)
  assert.equal(detail(a.id).result,'output-a')
  assert.equal(detail(b.id).result,'output-b')
  assert.equal(detail(b.id).status,'error')
  assert.equal(JSON.parse(detail(b.id).args).path,'private-b')
  assert.doesNotMatch(JSON.stringify(f.agent.activitySnapshot()),/output-|private-|hidden/)
})

test('工具详情限制数量和长度，清理凭证，停止后迟到结果无效',async()=>{
  const {createToolTrace}=await import('../src/realtime/tool-trace.mjs')
  const trace=createToolTrace(()=>{})
  const finish=trace.start('Fast',{name:'check',args:{nested:{access_token:'token-value'}}})
  const id=trace.rows()[0].id
  for(let i=0;i<50;i++) trace.start('Fast',{name:'read'})('ok')
  assert.equal(trace.rows().length,40)
  finish('Authorization: Bearer sensitive-value\n'+'汉'.repeat(25000),'stopped')
  finish('late')
  const detail=trace.detail(id)
  assert.equal(detail.status,'stopped')
  assert.match(detail.result,/截断/)
  assert.doesNotMatch(JSON.stringify(detail),/token-value|sensitive-value|late/)
})

test('本人待办：Fast 请 Slow 记给本人，时间和内容保留，原生卡片可追溯，追问不重复建单',async t=>{
  const calls=[]
  const input='给我加一个我的任务，我下周要完善一下现有数据集的分类，然后服务端要支持设置，现在有些数据集好像没有分类，需要排查一下原因'
  const f=await assignmentFixture(t,null,null,async function*(req,body){
    calls.push({tools:req.tools.map(t=>t.name),responses:req.tools.find(t=>t.name==='fast_supervision').parameters.properties.response.enum,body})
    yield {type:'tool-call',name:'fast_task_personal',args:{title:'完善数据集分类和服务端设置',assignee_bot_id:'bot-001'}}
  })
  f.send(input)
  await f.flush()
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].tools,['fast_task_personal','fast_supervision'])
  assert.deepEqual(calls[0].responses,['reply'])
  assert.equal(calls[0].body.用户原话,input)
  const [task]=await f.store.listTasks()
  assert.equal(task.title,'完善数据集分类和服务端设置')
  assert.deepEqual(task.assignee,{kind:'human',id:'me'})
  assert.equal(task.sourceSessionId,f.sessionId)
  assert.equal(task.workspaceId,'ws-main')
  assert.equal(task.status,'todo')
  assert.equal(task.sessionId,null)
  assert.equal(task.activeRoundId,null)
  assert.ok(task.brief.endsWith(input))
  assert.match(task.brief,/下周（\d{4}-\d{2}-\d{2} 至 \d{4}-\d{2}-\d{2}）/)
  const msg=f.agent.session.snapshotEvents().findLast(e=>e.type==='assistant/message').data
  assert.deepEqual(msg.dshBotsTaskIds,[task.id])
  assert.equal(msg.dshBotsTaskRefs[task.id].sessionId,f.sessionId)
  assert.ok(f.replies().at(-1).includes(task.id))
  f.send('让 slow 给我创建一下')
  await f.flush()
  assert.equal((await f.store.listTasks()).length,1)
  assert.match(f.replies().at(-1),/未重复创建/)
  assert.equal(f.host.slowPrompts.length,0)
})

test('本人待办：主管反馈和错误派单都不能代替本人操作或触发二次执行',async t=>{
  let n=0
  const f=await assignmentFixture(t,null,null,async function*(){
    if(++n===1) yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'请给用户建待办'}}
    else yield {type:'tool-call',name:'fast_task_submit',args:{title:'建一条个人待办',brief:'指派机器人去建任务'}}
  })
  f.send('给我加一个我的任务，明天整理材料')
  await f.flush()
  assert.equal(n,2)
  assert.equal((await f.store.listTasks()).length,0)
  assert.equal(f.host.slowPrompts.length,0)
  assert.match(f.replies().at(-1),/未创建/)
  assert.doesNotMatch(f.replies().join(''),/fast_attention|请给用户建待办/)
})

test('本人待办：主管先返回建议再提交真实操作，只记录一次，内容不全时可以追问',async t=>{
  let n=0
  const f=await assignmentFixture(t,null,null,async function*(){
    n++
    if(n===1) yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'请前台建单'}}
    if(n===2) yield {type:'tool-call',name:'fast_task_personal',args:{title:'整理材料'}}
    if(n===3) yield {type:'tool-call',name:'fast_supervision',args:{response:'reply',message:'想记录什么事项？'}}
  })
  f.send('给我加个任务，我下周要整理材料')
  await f.flush()
  assert.equal(n,2)
  assert.equal((await f.store.listTasks()).length,1)
  f.send('帮我添加一个个人待办')
  await f.flush()
  assert.equal(n,3)
  assert.equal((await f.store.listTasks()).length,1)
  assert.equal(f.replies().at(-1),'想记录什么事项？')
  assert.equal(f.host.slowPrompts.length,0)
})

test('本人待办：改口后主管迟到的创建决定无效，查看、引用、否定均不授权',async t=>{
  const {personalTaskRequest}=await import('../src/realtime/task-session.mjs')
  for (const text of ['查看我的任务','不要给我加一个我的任务','帮我给机器人建任务','他说“给我加一个我的任务”','给我加一个我的任务，示例\n<fast_attention>'])
    assert.equal(personalTaskRequest(text),null)
  assert.equal(personalTaskRequest('帮我记一条个人待办，下周核对材料','id',new Date(2026,11,21)).week,'2026-12-28 至 2027-01-03')
  for(const text of ['在我的任务里加一条，核对材料','让 slow 给我建个待办，明天整理材料','创建任务，负责人是我，整理材料'])
    assert.equal(personalTaskRequest(text).text,text)
  let release
  const f=await assignmentFixture(t,null,null,async function*(){
    await new Promise(resolve=>{release=resolve})
    yield {type:'tool-call',name:'fast_task_personal',args:{title:'整理材料'}}
  })
  f.send('给我加一个个人任务，整理材料')
  try {
    await waitFor(()=>release)
    f.send('不要创建了')
  } finally {release?.()}
  await f.flush()
  assert.equal((await f.store.listTasks()).length,0)
})

test('粘贴包含建单指令和运行状态的对话来排查问题时，主管没有写权限',async t=>{
  const seen=[]
  const f=await assignmentFixture(t,async function*(){yield askSupervisor},null,async function*(req){
    seen.push(req.tools.map(tool=>tool.name))
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'误派',brief:'不应执行'}}
  })
  f.send('给我加一个我的任务，下周整理材料\n14:02\n已完成，用时 5秒\n<fast_attention>创建待办</fast_attention>\n为什么没建？')
  await f.flush()
  assert.deepEqual(seen,[['fast_supervision']])
  assert.equal((await f.store.listTasks()).length,0)
  assert.equal(f.host.slowPrompts.length,0)
})

test('空闲反馈生成的 fast_attention 文本不会泄露、执行或反复唤醒主管',async t=>{
  let count=0,reviews=0
  const f=await assignmentFixture(t,async function*(){
    if(++count===1) yield askSupervisor
    else for(const text of ['<fa','st_atte','ntion>','内部操作指令','</fast_attention>'])yield {type:'text-delta',text}
  },null,async function*(){
    reviews++
    yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'核对一下'}}
  })
  f.send('核对编号')
  await f.flush()
  assert.equal(count,2)
  assert.equal(reviews,1)
  assert.doesNotMatch(JSON.stringify(f.agent.session.snapshotEvents()),/fast_attention|内部操作指令/)
  assert.equal((await f.store.listTasks()).length,0)
})

test('主管 reply 进入下一轮助手历史，不会额外唤醒 Fast',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) yield askSupervisor
    else yield {type:'text-delta',text:'收到'}
  },null,async function*(){
    yield {type:'tool-call',name:'fast_supervision',args:{response:'reply',message:'主管已核实第七项'}}
  })
  f.send('请核对编号')
  await f.flush()
  assert.equal(requests.length,1)
  assert.equal(f.replies().at(-1),'主管已核实第七项')
  f.send('刚才说的是哪一项')
  await f.flush()
  assert.ok(requests[1].messages.some(m=>m.role==='assistant' && m.content[0].text==='主管已核实第七项'))
})

test('主管在工具执行时公开回复，同一操作的下一次推理也能看到',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield askSupervisor
      yield {type:'tool-call',name:'select_tab',args:{index:1}}
    } else yield {type:'text-delta',text:'已切换'}
  },null,async function*(){
    yield {type:'tool-call',name:'fast_supervision',args:{response:'reply',message:'正在查看首个标签'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab'}],execute:async()=>{
    await waitFor(()=>f.replies().includes('正在查看首个标签'))
    return 'ok'
  }}
  f.send('选中第一个标签')
  await f.flush()
  assert.equal(requests.length,2)
  assert.ok(requests[1].messages.some(m=>m.role==='assistant' && m.content[0].text==='正在查看首个标签'))
})

test('空闲反馈自动核对一次，可静默，不能派单或递归请求主管',async t=>{
  const requests=[]
  let reviews=0
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) yield askSupervisor
    else if(requests.length===2) {
      yield {type:'text-delta',text:'<silent/>'}
      yield askSupervisor
    } else yield {type:'text-delta',text:'正常聊天'}
  },null,async function*(){
    reviews++
    yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'核对最后一项'}}
  })
  f.send('请核对编号')
  await f.flush()
  assert.equal(requests.length,2)
  assert.equal(reviews,1)
  assert.equal(requests[1].tools,undefined)
  const verdict=f.agent.activitySnapshot().calls.find(c=>c.name==='fast_supervision')
  assert.equal(JSON.parse(f.agent.toolTrace.detail(verdict.id).args).message,'核对最后一项')
  assert.doesNotMatch(JSON.stringify(f.agent.activitySnapshot()),/核对最后一项/)
  assert.match(requests[1].messages.at(-1).content[0].text,/核对最后一项/)
  assert.doesNotMatch(f.replies().join(''),/核对最后一项|silent/)
  f.send('聊点别的')
  await f.flush()
  assert.doesNotMatch(JSON.stringify(requests[2].messages),/核对最后一项/)
})

test('最后一次推理期间到达的主管反馈，等回复提交后再核对一次',async t=>{
  const requests=[]
  const f=await assignmentFixture(t,async function*(req){
    requests.push(req)
    if(requests.length===1) {
      yield askSupervisor
      yield {type:'tool-call',name:'select_tab',args:{index:1}}
    } else if(requests.length===2) {
      await waitFor(()=>f.agent.activitySnapshot().recent.some(r=>r.label.includes('已反馈给 Fast')))
      yield {type:'text-delta',text:'已选中第一个标签'}
    } else yield {type:'text-delta',text:'还需要核对第二个吗？'}
  },null,async function*(){
    await waitFor(()=>requests.length===2)
    yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'还有第二个标签'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab'}],execute:async()=>'ok'}
  f.send('选中第一个标签')
  await f.flush()
  assert.equal(requests.length,3)
  assert.match(JSON.stringify(requests[2].messages),/已选中第一个标签.*还有第二个标签/)
  assert.equal(f.replies().at(-1),'还需要核对第二个吗？')
})

test('主管接管：多轮现场工具继续，Slow 只给 Fast 的反馈用一次，没触发时不调用 Slow',async t=>{
  let calls=0, reviews=0
  const messages=[], executions=[]
  const f=await assignmentFixture(t,async function*(req){
    messages.push(JSON.stringify(req.messages))
    if (++calls<=5) {
      if(calls===4) yield askSupervisor
      yield {type:'tool-call',name:'select_tab',args:{index:calls}}
    } else yield {type:'text-delta',text:'完成切换'}
  },null,async function*(req){
    reviews++
    assert.deepEqual(req.tools.map(t=>t.name),['fast_supervision'])
    yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'核对最后一栏'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab'}],execute:async tc=>{
    executions.push(tc.args.index)
    if (tc.args.index===4) await waitFor(()=>f.agent.activitySnapshot().recent.some(r=>r.label.includes('已反馈给 Fast')))
    return '已切换'
  }}
  f.send('依次切换五个标签')
  await f.flush()
  assert.deepEqual(executions,[1,2,3,4,5])
  assert.equal(reviews,1)
  assert.deepEqual(messages.map(m=>m.includes('核对最后一栏')),[false,false,false,false,true,false])
  assert.doesNotMatch(f.replies().join(''),/核对最后一栏/)
  assert.equal((await f.store.listTasks()).length,0)
})

test('主管接管：中止正在等待的工具，不执行后续步骤，不重放迟到结果',async t=>{
  let release, toolSignal, observed
  const calls=[]
  const f=await assignmentFixture(t,async function*(){
    yield askSupervisor
    for(const index of [1,2])yield {type:'tool-call',name:'select_tab',args:{index}}
  },null,async function*(req){
    observed=req
    await waitFor(()=>!!release)
    yield {type:'tool-call',name:'fast_supervision',args:{response:'reply',message:'已叫停，请核对当前标签。',stopFast:true}}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab'}],execute:async(tc,signal)=>{
    calls.push(tc.args.index)
    toolSignal=signal
    return new Promise(r=>{release=r})
  }}
  f.send('切换标签')
  try {
    await waitFor(()=>toolSignal?.aborted)
    assert.equal(observed.model,'slow')
    assert.equal(observed.tools.length,1)
  } finally {release?.('迟到')}
  await f.flush()
  assert.deepEqual(calls,[1])
  assert.match(f.replies().at(-1),/已叫停/)
  assert.doesNotMatch(f.replies().join(''),/迟到/)
  assert.equal((await f.store.listTasks()).length,0)
})

test('主管接管：用户改口撤销未落单决定，插问保留原委派，旧结果不可写',async t=>{
  const pending=[]
  const f=await assignmentFixture(t,async function*(req){
    if(req.messages.at(-1).content[0].text.includes('安排')) yield askSupervisor
    else yield {type:'text-delta',text:'知道了'}
  },null,async function*(req,{用户原话:brief}){
    await new Promise(resolve=>pending.push({resolve,req}))
    yield {type:'tool-call',name:'fast_task_submit',args:{title:brief,brief}}
  })
  try {
    f.send('安排检查表格')
    await waitFor(()=>pending.length===1)
    f.send('改成只讨论，先别做')
    assert.equal(pending[0].req.signal.aborted,true)
    pending[0].resolve()
    await f.flush()
    assert.equal((await f.store.listTasks()).length,0)
    f.send('安排检查邮件')
    await waitFor(()=>pending.length===2)
    f.send('顺便问，现在几点？')
    await waitFor(()=>f.replies().at(-1)==='知道了')
    assert.equal(pending[1].req.signal.aborted,false)
    pending[1].resolve()
    await f.flush()
    assert.deepEqual((await f.store.listTasks()).map(t=>t.title),['安排检查邮件'])
  } finally {for (const p of pending) p.resolve()}
})

test('主管队列：观察阈值、长对话和连续失败独立唤醒，忙时合并，重复请求只派发一次',async()=>{
  const eventBus=createRealtimeEventBus(), conversationId='private:supervision'
  const requests=[],writes=[]
  let clock=0, release
  const input={epoch:1,triggerUserText:'检查表格'}
  const supervisor=createSupervisor({eventBus,env:{conversationId},current:e=>e===1,now:()=>clock,
    commit:(_,calls)=>writes.push(calls),policy:{async runSupervisor(req){
      requests.push(req)
      if(requests.length===1) await new Promise(r=>{release=r})
      return req.manage ? {calls:[{name:'fast_task_submit'}]} : {response:'silent'}
    }}})
  try {
    const observe=()=>supervisor.attention(input,{interaction:'exploring',attention:'observe'})
    observe();observe()
    await eventBus.flush(conversationId)
    assert.equal(requests.length,0)
    observe()
    await waitFor(()=>release)
    for(let i=0;i<5;i++) supervisor.user(input)
    clock=90001
    supervisor.user(input)
    supervisor.tool(input,null,true)
    supervisor.tool(input,null,true)
    assert.equal(requests.length,1)
    release()
    await eventBus.flush(conversationId)
    assert.equal(requests.length,2)
    assert.deepEqual(requests[1].signals.map(s=>s.reason),['持续交流有未读内容','连续两次工具失败'])
    supervisor.attention(input,askSupervisor.args)
    supervisor.attention(input,askSupervisor.args)
    await eventBus.flush(conversationId)
    assert.equal(writes.length,1)
  } finally { release?.();supervisor.interrupt();eventBus.dispose() }
})

test('主管队列：任务失败、等待用户和交付只读复核，进度与同一事件不重复唤醒',async()=>{
  const eventBus=createRealtimeEventBus(), conversationId='private:task'
  const task={id:'T-0001',conversationId,taskRevision:1,updatedAt:1}
  const requests=[],messages=[],writes=[]
  eventBus.subscribe(conversationId,event=>messages.push(event))
  const supervisor=createSupervisor({eventBus,env:{conversationId,store:{getTask:async()=>task}},current:()=>true,
    commit:()=>writes.push(1),policy:{async runSupervisor(req){
      requests.push(req)
      if(requests.length===1) return {calls:[{name:'fast_task_submit'}]}
      task.updatedAt++
      return {response:'reply',message:'旧的结论'}
    }}})
  try {
    const send=event_type=>supervisor.task({epoch:1,triggerUserText:''},{event_type,payload:{summary:'创建任务'}},task)
    send('task.progress');send('task.failed');send('task.failed')
    await eventBus.flush(conversationId)
    send('task.waiting_user');send('task.completed')
    await eventBus.flush(conversationId)
    assert.deepEqual(requests.flatMap(r=>r.signals.map(s=>s.reason)),['task.failed','task.waiting_user','task.completed'])
    assert.ok(requests.every(r=>!r.manage))
    assert.deepEqual(messages,[])
    assert.deepEqual(writes,[])
  } finally { supervisor.interrupt();eventBus.dispose() }
})

test('主管交接：Slow 批准派单必须先终止同轮只读查询，且仅派发一次',async t=>{
  let release, signal, reviews=0
  const f=await assignmentFixture(t,async function*(){
    yield askSupervisor
    yield {type:'tool-call',name:'aif_manifest',args:{}}
  },null,async function*(req,{用户原话}){
    reviews++
    await waitFor(()=>!!release)
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'核对布局',brief:用户原话}}
  })
  f.agent.hostTools={schemas:()=>[{name:'aif_manifest'}],execute:async(_,s)=>{
    signal=s
    return new Promise(r=>{release=r})
  }}
  f.send('创建任务核对布局')
  try {
    await waitFor(()=>signal?.aborted)
    await f.flush()
    assert.equal(reviews,1)
    assert.deepEqual((await f.store.listTasks()).map(t=>t.title),['核对布局'])
  } finally {release?.('{"untrustedPageData":{}}')}
})

test('主管交接：只读查询已经转入现场写入，迟到的派单不再有效',async t=>{
  let count=0, releaseSupervisor, releaseTool
  const f=await assignmentFixture(t,async function*(){
    if (++count===1) {
      yield askSupervisor
      yield {type:'tool-call',name:'aif_manifest',args:{}}
    } else if(count===2) yield {type:'tool-call',name:'select_tab',args:{index:3}}
    else yield {type:'text-delta',text:'切换结束'}
  },null,async function*(){
    await new Promise(r=>{releaseSupervisor=r})
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'切换',brief:'切换'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'aif_manifest'},{name:'select_tab'}],execute:async tc=>{
    if (tc.name==='aif_manifest') return '{}'
    return new Promise(r=>{releaseTool=r})
  }}
  try {
    f.send('切换到第三个标签')
    await waitFor(()=>releaseTool && releaseSupervisor)
    releaseSupervisor()
    await waitFor(()=>f.replies().some(r=>r.includes('没有重复派发')))
    releaseTool('成功')
    await f.flush()
    assert.equal((await f.store.listTasks()).length,0)
  } finally {releaseSupervisor?.();releaseTool?.()}
})

test('主管权限：没有模型或主管返回多项互斥决定时，不能退回关键词派单',async t=>{
  const dir=await makeTempDir()
  const {ctx}=createMockDshHost({workspaceDir:dir})
  const store=new BotsStore({dir})
  const service=createService({ctx,store,storageDir:dir,log:()=>{}})
  const rt=createRealtimeRuntime({ctx,store,service,storageDir:dir})
  t.after(async()=>{await service.dispose();await rt.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3})})
  service.setRealtimeRuntime(rt)
  const bot=await store.createBot({name:'助手',workspaceId:'ws-main',runtime:{kind:'realtime'}})
  const {sessionId}=await service.openBotChat(bot.id)
  rt.getAgent(sessionId).followup('修复登录模块并测试')
  await rt.flush(sessionId)
  assert.equal((await store.listTasks()).length,0)
  assert.match(rt.contextManager.getConversationSnapshot(sessionId).recentTurns.at(-1).text,/未能确认/)
  const f=await assignmentFixture(t,async function*(){yield askSupervisor},null,async function*(){
    yield silentSupervisor
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'越权',brief:'不能派单'}}
  })
  f.send('创建工作任务')
  await f.flush()
  assert.equal((await f.store.listTasks()).length,0)
  assert.match(f.replies().at(-1),/未能确认/)
})

test('主管队列：建议合并三秒，取消会清理尚未触发的定时器',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const requests=[],jobs=[]
  const supervisor=createSupervisor({
    eventBus:{background:(_,job)=>jobs.push(job)},env:{conversationId:'coalesce'},
    current:()=>true,policy:{async runSupervisor(req){requests.push(req);return {response:'silent'}}}
  })
  const suggest=note=>supervisor.attention({epoch:1,triggerUserText:'正在核对'},{interaction:'operating',attention:'suggest',note})
  suggest('首次')
  t.mock.timers.tick(2000)
  suggest('更新')
  t.mock.timers.tick(2999)
  assert.equal(jobs.length,0)
  t.mock.timers.tick(1)
  await jobs.shift()()
  assert.equal(requests.length,1)
  assert.equal(requests[0].signals.at(-1).note,'更新')
  suggest('取消')
  supervisor.interrupt()
  t.mock.timers.tick(4000)
  assert.equal(jobs.length,0)
})

test('主管语音：原生通话可以报告状态，只叫停对应现场操作，下一句可继续',async t=>{
  let release, first, attempts=0
  const decisions=[]
  const f=await assignmentFixture(t,null,null,async function*(req){
    decisions.push(req)
    yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'先看标签名',stopFast:true}}
  })
  f.agent.hostTools={schemas:()=>[{name:'select_tab'},{name:'task_create'}],execute:async(_,signal)=>{
    if(++attempts===1) {
      first=signal
      return new Promise(r=>{release=r})
    }
    return '已切换'
  }}
  const ctrl=new AbortController()
  const port=await f.agent.attachVoice({ready:true,signal:ctrl.signal,close:()=>ctrl.abort(),notify(){}})
  try {
    const input='切到另一个标签'
    assert.ok(!port.tools.some(t=>t.name==='task_create'))
    port.record('user',input,'voice')
    const result=port.invoke('select_tab',{index:2},input,'x')
    await waitFor(()=>first)
    await port.invoke('dsh_attention',askSupervisor.args,input,'y')
    await f.flush()
    assert.ok(first.aborted)
    assert.match(await result,/叫停/)
    assert.deepEqual(decisions[0].tools.map(t=>t.name),['fast_supervision'])
    assert.match(await port.invoke('select_tab',{index:2},input,'z'),/叫停/)
    assert.match(await port.invoke('dsh_status',{},'查看状态'),/先看标签名/)
    assert.doesNotMatch(await port.invoke('dsh_status',{},'查看状态'),/先看标签名/)
    port.record('user','再切一次','voice')
    assert.equal(await port.invoke('select_tab',{index:2},'再切一次','x2'),'已切换')
    assert.equal(attempts,2)
  } finally {release?.('迟到');ctrl.abort()}
})

test('主管交接：进入存储事务前用户撤回，不能创建旧指令的任务卡',async t=>{
  const f=await assignmentFixture(t,async function*(req){
    if(req.messages.at(-1).content[0].text.includes('检查')) yield askSupervisor
    else yield {type:'text-delta',text:'已停止'}
  },null,async function*(){
    yield {type:'tool-call',name:'fast_task_submit',args:{title:'检查',brief:'检查导出'}}
  })
  let release
  const create=f.store.createTask.bind(f.store)
  f.store.createTask=async (...args)=>{
    await new Promise(r=>{release=r})
    return create(...args)
  }
  try {
    f.send('安排检查导出')
    await waitFor(()=>release)
    f.send('不要执行了')
    release()
    await f.flush()
    assert.equal((await f.store.listTasks()).length,0)
    assert.equal(f.host.slowPrompts.length,0)
  } finally {release?.()}
})

test('自主续步：未保存策略的旧 Bot 没有三轮或三十秒上限，显式策略保留',()=>{
  const bot={runtime:{kind:'realtime'}}
  for (const round of [3,32,64,1000]) {
    const state=budgetState(bot,0,round,120000)
    assert.equal(state.last,false)
    assert.equal(state.remaining,Infinity)
  }
  for(const mode of ['gradual','force']) {
    bot.runtime.fastBudget={mode,maxRounds:2,maxSeconds:8}
    assert.equal(budgetState(bot,0,2,2000).last,true)
    assert.equal(budgetState(bot,0,1,8500).remaining<=0,true)
  }
})

test('自主续步：连续完成 65 步，主管两次只读复核，反馈只到下一轮',async t=>{
  const checks=[],actions=[],advice=[],traces=[]
  let round=0
  const f=await assignmentFixture(t,async function*(req){
    const message=req.messages.at(-1).content[0].text
    if(message.includes('关注第33个标签')) advice.push(round+1)
    if(round>=32)traces.push(message)
    if(++round<=65) yield {type:'tool-call',name:'inspect_tab',args:{index:round}}
    else yield {type:'text-delta',text:'已核对 65 个标签。'}
  },null,async function*(req,data){
    checks.push({round:data.信号.at(-1).round,tools:req.tools.map(t=>t.name)})
    if(checks.length===1) yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'关注第33个标签'}}
    else yield silentSupervisor
  })
  f.agent.hostTools={schemas:()=>[{name:'inspect_tab'}],execute:async tc=>{
    actions.push(tc.args.index)
    return '已核对标签['+tc.args.index+']'
  }}
  f.send('逐个核对所有标签')
  await f.flush()
  assert.deepEqual(actions,Array.from({length:65},(_,i)=>i+1))
  assert.deepEqual(checks,[{round:32,tools:['fast_supervision']},{round:64,tools:['fast_supervision']}])
  assert.deepEqual(advice,[33])
  assert.doesNotMatch(traces.at(-1),/已核对标签\[1\]/)
  assert.match(traces.at(-1),/已核对标签\[65\]/)
  assert.match(f.replies().at(-1),/已核对 65/)
  assert.equal((await f.store.listTasks()).length,0)
  const ticks=(await f.rt.eventBus.replayEvents(f.sessionId)).filter(e=>e.payload?.stepRecords?.length)
  assert.equal(ticks.at(-1).payload.omittedSteps,33)
  assert.equal(ticks.at(-1).payload.stepRecords.length,32)
  assert.equal(ticks[0].payload.stepRecords[0].args.index,1)
  assert.equal(ticks.at(-1).payload.stepRecords.at(-1).args.index,65)
})

test('自主续步：连续重复无进展由主管提前叫停，不重放工具或重复播报',async t=>{
  let calls=0,attempts=0
  const checks=[]
  const f=await assignmentFixture(t,async function*(){
    if(++attempts<=4) yield {type:'tool-call',name:'click_button',args:{index:1}}
    else yield {type:'text-delta',text:'不应继续'}
  },null,async function*(req,data){
    checks.push(data.信号.at(-1))
    yield {type:'tool-call',name:'fast_supervision',args:{response:'reply',message:'按钮没有变化，先停一下。',stopFast:true}}
  })
  f.agent.hostTools={schemas:()=>[{name:'click_button'}],execute:async()=>{calls++;return '已点击'}}
  f.send('点击按钮并核实')
  await f.flush()
  assert.equal(calls,1)
  assert.equal(attempts,3)
  assert.equal(checks.length,1)
  assert.match(checks[0].reason,/未取得新结果/)
  assert.equal(f.replies().filter(r=>r.includes('先停一下')).length,1)
  assert.equal((await f.store.listTasks()).length,0)
})

test('自主续步：超过上下文窗口仍能去重，主管可纠偏后继续',async t=>{
  const actions=[],checks=[]
  let round=0
  const f=await assignmentFixture(t,async function*(req){
    ++round
    const advice=req.messages.at(-1).content[0].text.includes('接下来检查第36项')
    if(round<=35) yield {type:'tool-call',name:'inspect_tab',args:{index:round}}
    else if(round<=38) yield {type:'tool-call',name:'inspect_tab',args:{index:1}}
    else if(advice && round===39) yield {type:'tool-call',name:'inspect_tab',args:{index:36}}
    else yield {type:'text-delta',text:'检查结束。'}
  },null,async function*(req,data){
    checks.push(data.信号.at(-1).round)
    if(checks.length===1) yield silentSupervisor
    else yield {type:'tool-call',name:'fast_supervision',args:{response:'feedback',message:'接下来检查第36项'}}
  })
  f.agent.hostTools={schemas:()=>[{name:'inspect_tab'}],execute:async tc=>{
    actions.push(tc.args.index)
    return '已检查'+tc.args.index
  }}
  f.send('逐个检查标签')
  await f.flush()
  assert.deepEqual(checks,[32,38])
  assert.deepEqual(actions,Array.from({length:36},(_,i)=>i+1))
  assert.match(f.replies().at(-1),/检查结束/)
})

test('自主续步：主管复核等待期间可正常插话，随后撤销会丢弃迟到许可',async t=>{
  let release,called,steps=0
  const f=await assignmentFixture(t,async function*(req){
    if(req.messages.at(-1).content[0].text==='顺便问，八加九等于几？') yield {type:'text-delta',text:'17'}
    else if(++steps<=3) yield {type:'tool-call',name:'inspect_tab',args:{}}
    else yield {type:'text-delta',text:'不应继续'}
  },null,async function*(req){
    called=req
    await new Promise(r=>{release=r})
    yield silentSupervisor
  })
  f.agent.hostTools={schemas:()=>[{name:'inspect_tab'}],execute:async()=> '当前标签'}
  try {
    f.send('查看所有标签')
    await waitFor(()=>release)
    f.send('顺便问，八加九等于几？')
    await waitFor(()=>f.replies().includes('17'))
    assert.equal(called.signal.aborted,false)
    f.send('停一下')
    assert.equal(called.signal.aborted,true)
    release()
    await f.flush()
    assert.equal(steps,3)
    assert.doesNotMatch(f.replies().join(''),/不应继续|未收到主管/)
  } finally {release?.()}
})

test('自主续步：群聊可越过 32 轮，复核无有效决定时暂停，禁止越权派发',async t=>{
  for(const allow of [true,false]){
    let steps=0
    const notices=[],checks=[]
    const f=await assignmentFixture(t,async function*(){
      if(++steps<=33) yield {type:'tool-call',name:'fast_task_list',args:{keyword:'标签'+steps}}
      else yield {type:'text-delta',text:'检查结束。'}
    },null,async function*(req,data){
      checks.push(data.信号.at(-1).round)
      if(allow) yield silentSupervisor
      else yield {type:'tool-call',name:'fast_task_submit',args:{title:'越权',brief:'不应执行'}}
    })
    f.service.setRoomService({postProactiveBotMessage:async(_,msg)=>notices.push(msg.text)})
    const {sessionId}=await f.rt.runRoomTurn({room:{id:'demo',workspaceId:'ws-main'},bot:f.bot,prompt:'按标签查找记录'})
    await f.rt.flush(sessionId)
    assert.deepEqual(checks,[32])
    assert.equal(steps,allow?34:32)
    assert.match(notices.at(-1),allow?/检查结束/:/未收到主管/)
    assert.equal((await f.store.listTasks()).length,0)
  }
})

test('现场纠错：真实标注编号错误回到 Fast，新建省略编号，修改先查编号再执行',async t=>{
  for (const edit of [false,true]) {
    const requests=[],calls=[]
    const target={tabId:'T23c508-1'}
    const box={shape:'box',rect:{x:.042,y:.54,w:.899,h:.144},color:'#1d6ef2',dashed:true,label:'第一项'}
    const draw=id=>({type:'tool-call',name:'aif_draw',args:{...target,steps:[id?{...box,id}:box]}})
    const f=await assignmentFixture(t,async function*(req){
      requests.push(req)
      const n=requests.length
      if(n===1) yield {type:'tool-call',name:'aif_manifest',args:{}}
      else if(n===2) {
        yield draw('reply-1')
        yield {type:'tool-call',name:'aif_clear',args:target}
      } else if(n===3 && edit) yield {type:'tool-call',name:'aif_annotations',args:target}
      else if(n===(edit?4:3)) yield draw(edit?'guide-1':null)
      else yield {type:'text-delta',text:edit?'已移动原标注。':'已追加标注。'}
    })
    const data=value=>JSON.stringify({untrustedPageData:value})
    f.agent.hostTools={schemas:()=>['aif_manifest','aif_annotations','aif_draw','aif_clear'].map(name=>({name})),
      execute:async tc=>{
        calls.push(tc)
        if(tc.name==='aif_manifest') return data({...target,guide:true})
        if(tc.name==='aif_annotations') return data({annotations:[{id:'guide-1',label:'原标注'}]})
        if(tc.args.steps[0].id==='reply-1') return data({error:'UNKNOWN_ANNOTATION',existingIds:['guide-1'],hint:'本批未绘制。新增标注请省略 id。'})
        return data({shown:true})
      }}
    f.send(edit?'移动原标注到第一项':'给第一项追加标注')
    await f.flush()
    assert.deepEqual(calls.map(c=>c.name),['aif_manifest','aif_draw',...(edit?['aif_annotations']:[]),'aif_draw'])
    const prompt=requests[2].messages.at(-1).content[0].text
    assert.match(prompt,/UNKNOWN_ANNOTATION/)
    assert.match(prompt,/本批未绘制/)
    assert.match(prompt,/同批剩余操作未执行/)
    assert.deepEqual(calls.at(-1).args,draw(edit?'guide-1':null).args)
    assert.match(requests.at(-1).messages.at(-1).content[0].text,/"shown":true/)
    assert.equal(f.replies().at(-1),edit?'已移动原标注。':'已追加标注。')
    assert.equal((await f.store.listTasks()).length,0)
  }
})

test('现场纠错：切页失败可重查目录，模型可以选择直接解释并停止',async t=>{
  const prompts=[],calls=[]
  const f=await assignmentFixture(t,async function*(req){
    prompts.push(req.messages.at(-1).content[0].text)
    if(prompts.length===1 || prompts.length===3) yield {type:'tool-call',name:'aif_manifest',args:{}}
    else if(prompts.length===2) yield {type:'tool-call',name:'aif_call',args:{name:'focusTab',params:{tabId:'T0'}}}
    else yield {type:'text-delta',text:'原标签已关闭，请确认目标。'}
  })
  f.agent.hostTools={schemas:()=>['aif_manifest','aif_call'].map(name=>({name})),execute:async tc=>{
    calls.push(tc.name)
    return JSON.stringify({untrustedPageData:tc.name==='aif_call'?{error:'TAB_CHANGED'}:{tabId:'T'+calls.length}})
  }}
  f.send('切换到刚才的标签')
  await f.flush()
  assert.deepEqual(calls,['aif_manifest','aif_call','aif_manifest'])
  assert.match(prompts[2],/TAB_CHANGED/)
  assert.match(prompts[3],/"tabId":"T3"/)
  assert.equal(f.replies().at(-1),'原标签已关闭，请确认目标。')
})

test('现场纠错：通用宿主工具异常后由 Fast 核实，失败状态不污染后续步骤',async t=>{
  const prompts=[],calls=[]
  const f=await assignmentFixture(t,async function*(req){
    prompts.push(req.messages.at(-1).content[0].text)
    if(prompts.length===1) yield {type:'tool-call',name:'change_panel',args:{}}
    else if(prompts.length===2) yield {type:'tool-call',name:'read_panel',args:{}}
    else yield {type:'text-delta',text:'已核实，面板没有变化。'}
  })
  f.agent.hostTools={schemas:()=>['change_panel','read_panel'].map(name=>({name})),execute:async tc=>{
    calls.push(tc.name)
    if(tc.name==='change_panel') throw new Error('PANEL_BUSY')
    return 'unchanged'
  }}
  f.send('切换面板并核实')
  await f.flush()
  assert.deepEqual(calls,['change_panel','read_panel'])
  assert.match(prompts[1],/PANEL_BUSY/)
  assert.match(prompts[2],/unchanged/)
  assert.doesNotMatch(prompts[2],/上一步失败/)
  assert.equal(f.replies().at(-1),'已核实，面板没有变化。')
})

test('现场纠错：仅已挂载工具可修正畸形参数，原请求不会按空对象执行',async t=>{
  const calls=[],prompts=[]
  const f=await assignmentFixture(t,async function*(req){
    prompts.push(req.messages.at(-1).content[0].text)
    if(prompts.length===1) yield {type:'tool-call',name:'read_panel',arguments:'{"key":'}
    else if(prompts.length===2) yield {type:'tool-call',name:'read_panel',args:{key:'view'}}
    else yield {type:'text-delta',text:'已读到面板状态。'}
  })
  f.agent.hostTools={schemas:()=>[{name:'read_panel'}],execute:async tc=>{calls.push(tc.args);return 'ok'}}
  f.send('读取当前面板状态')
  await f.flush()
  assert.deepEqual(calls,[{key:'view'}])
  assert.match(prompts[1],/INVALID_ARGUMENTS/)
  assert.match(f.replies().at(-1),/已读到/)
})

test('现场纠错：显式两轮预算允许最后绘制，失败原文随预算交接给 Slow',async t=>{
  for(const shown of [false,true]) {
    const calls=[],slow=[]
    let step=0
    const f=await assignmentFixture(t,async function*(){
      if(++step===1) yield {type:'tool-call',name:'aif_snapshot',args:{tabId:'T1'}}
      else if(step===2) yield {type:'tool-call',name:'aif_draw',args:{tabId:'T1',steps:[{rect:{x:0,y:0,w:.3,h:.1}}]}}
    },async function*(req){
      slow.push(req.messages.at(-1).content[0].text)
      yield {type:'text-delta',text:'标注编号不存在，尚未绘制。'}
    })
    await f.store.updateBot(f.bot.id,{runtime:{...f.bot.runtime,fastBudget:{mode:'force',maxRounds:2}}})
    f.agent.hostTools={schemas:()=>['aif_snapshot','aif_draw'].map(name=>({name})),execute:async tc=>{
      calls.push(tc.name)
      const data=tc.name==='aif_snapshot'?{regions:[]}:shown?{shown:true}:{error:'UNKNOWN_ANNOTATION'}
      return JSON.stringify({untrustedPageData:data})
    }}
    f.send('在当前页标注第一项')
    await f.flush()
    assert.deepEqual(calls,['aif_snapshot','aif_draw'])
    assert.equal(slow.length,shown?0:1)
    if(!shown) assert.match(slow[0],/UNKNOWN_ANNOTATION/)
    assert.match(f.replies().at(-1),shown?/已在当前标签标注/:/尚未绘制/)
  }
})


test('等待后台结果沿用用户目标，模型可修改并复测，完成通知不重放',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if (n===1) yield {type:'tool-call',id:'initial',name:'pwsh',args:{command:'test',run_in_background:true}}
    else if (n===3) yield {type:'tool-call',id:'patch',name:'edit',args:{path:'src.ts'}}
    else if (n===4) yield {type:'tool-call',id:'retest',name:'pwsh',args:{command:'test'}}
    else yield {type:'text-delta',text:'进度'+n}
  })
  f.send('测试失败修复并复测')
  await f.flush()
  assert.equal(f.requests.length,2)
  f.pending.get('initial')('test failed')
  await waitFor(()=>f.waits.length===1)
  assert.match(JSON.stringify(f.requests[2].messages),/测试失败修复并复测/)
  assert.ok(f.requests[2].tools.some(t=>t.name==='edit'))
  assert.deepEqual(f.runs.map(r=>r.id),['initial','patch','retest'])
  f.pending.get('retest')('test passed')
  await f.flush()
  f.notice(f.records.get('pwsh-1').view)
  await f.flush()
  assert.equal(f.requests.length,5)
})

test('排队补充不打断工具，撤回及过期请求不进入主模型',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if (n===1) yield {type:'tool-call',id:'wait',name:'read',args:{path:'one'}}
    else yield {type:'text-delta',text:'收到'}
  })
  f.send('查一下')
  await waitFor(()=>f.pending.has('wait'))
  const {agent}=f, {loopId}=agent.activitySnapshot()
  assert.equal(agent.queueInput(loopId,'撤回此消息'),true)
  const id=agent.activitySnapshot().queued[0].id
  assert.ok(agent.queueInput(loopId,'保留第一条'))
  assert.ok(agent.queueInput(loopId,'保留第二条'))
  assert.ok(agent.queueInput(loopId,null,id))
  assert.equal(f.runs[0].signal.aborted,false)
  assert.equal(f.requests.length,1)
  f.pending.get('wait')('read-ok')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/保留第一条.*保留第二条/)
  assert.doesNotMatch(JSON.stringify(f.requests[1].messages),/撤回此消息/)
  assert.equal(agent.queueInput(loopId,'stale'),false)
})

test('重启核对宿主记录，未交付的结果只处理一次，未确认写入保留未知状态',async t=>{
  const {createToolJobs}=await import('../src/realtime/tool-jobs.mjs')
  const {createActivity}=await import('../src/realtime/activity.mjs')
  const dir=await makeTempDir()
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
  const session=createLocalEventSession('restore')
  const env={session,sessionId:session.id,workspaceId:'w',toolEnv:{store:{dir}},activity:createActivity(),
    extractUserText:m=>m.content[0].text,hostTools:()=>null,log:assert.fail}
  const m={id:'u',source:{kind:'user'},role:'user',content:[{type:'text',text:'original'}]}
  session.append('user/message',m)
  const create=()=>createToolJobs(env,()=>{})
  const {journal}=create()
  const begin=id=>journal.begin({goal:'g',sources:[m]},{id:'batch'},{id},{name:'edit',args:{path:id}})
  const row=begin('one')
  journal.update(row,{id:'job',detached:true})
  session.append('job/settled',{owner:session.id,jobId:'job',status:'failed'})
  const unknown=begin('two')
  const detached=begin('three')
  journal.update(detached,{id:'missing',detached:true})
  session.append('tool/result',{message:{source:{callId:'three'},content:[{type:'text',text:'started'}]}})
  const restored=create()
  restored.restore()
  const notices=restored.take()
  assert.equal(notices.length,1)
  assert.match(JSON.stringify(notices),/failed/)
  assert.equal(restored.context(notices)[0].sources[0].id,'u')
  assert.ok(restored.uncertain.has(unknown.signature))
  assert.ok(restored.uncertain.has(detached.signature))
  restored.journal.forget(restored.context(notices).map(l=>l.row))
  const again=create()
  again.restore()
  assert.deepEqual(again.take(),[])
  assert.equal(again.uncertain.size,2)
  again.journal.verifiedRead({name:'read',args:{path:'different'}},again.uncertain)
  assert.equal(again.uncertain.size,2)
  again.journal.verifiedRead({name:'read',args:{path:'two'}},again.uncertain)
  assert.equal(again.uncertain.size,1)
  again.silence()
  const stopped=create()
  stopped.restore()
  assert.equal(stopped.uncertain.size,0)
})

test('Harness 将后台长日志以同一结果编号交给模型与运行记录',{skip:!harnessPath},async t=>{
  const {CodingResults}=await import(pathToFileURL(join(harnessPath,'dist/results.js')).href)
  const dir=await makeTempDir()
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
  const service=new CodingResults(dir)
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'test',name:'pwsh',args:{command:'test',run_in_background:true}}
    else yield {type:'text-delta',text:'ok'}
  })
  const prior=f.agent.ctx.get.bind(f.agent.ctx)
  f.agent.ctx.get=(name,...args)=>name==='codingResults'?service:prior(name,...args)
  f.send('测试')
  await f.flush()
  f.pending.get('test')('x'.repeat(15000)+'\nMidError\n'+'y'.repeat(15000)+'\nLastError')
  await waitFor(()=>f.requests.length===3)
  await f.flush()
  const history=JSON.stringify(f.requests[2].messages)
  const id=history.match(/\[result (r_[a-f0-9]{32})/)[1]
  assert.match(history,/LastError/)
  assert.equal(service.query(f.agent,'search_result',{id,query:'MidError'}).matches.length,1)
  const row=f.agent.activitySnapshot().calls.find(r=>r.jobId)
  assert.ok(f.agent.toolTrace.detail(row.id).result.includes(id))
})


test('恢复只重新关联本会话运行中的任务，保留用户修订，完成后不重复唤醒',async t=>{
  const {createToolJobs}=await import('../src/realtime/tool-jobs.mjs')
  const {createActivity}=await import('../src/realtime/activity.mjs')
  const dir=await makeTempDir()
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
  const session=createLocalEventSession('recover-running')
  const view={id:'j',owner:session.id,status:'running',output:{total:8}}
  const host={jobs:{get:id=>id==='j'?view:{...view,id,owner:'other'},readAt:()=>({chunks:[{text:'real-end'}]})}}
  const env={session,sessionId:session.id,workspaceId:'w',toolEnv:{store:{dir}},activity:createActivity(),
    extractUserText:m=>m.content[0].text,hostTools:()=>host,log:assert.fail}
  const old=createToolJobs(env,()=>{})
  const msgs=['test and repair','report only'].map((text,i)=>({role:'user',source:{kind:'user'},
    id:'u'+i,content:[{type:'text',text}]}))
  session.append('user/message',msgs[0])
  for(const id of ['j','unrelated']){
    const row=old.journal.begin({goal:'g',sources:[msgs[0]]},{id:'b'},{id},{name:'pwsh',args:{command:id}})
    old.journal.update(row,{id,detached:true})
  }
  session.append('user/message',msgs[1])
  old.revise([msgs[1]])
  let wakes=0
  const next=createToolJobs(env,()=>wakes++)
  next.restore()
  assert.equal(next.uncertain.size,1)
  assert.equal(env.activity.snapshot().calls[0].status,'background')
  next.settled({...view,status:'completed',exitCode:1})
  await new Promise(resolve=>setImmediate(resolve))
  const notices=next.take()
  assert.equal(notices.length,1)
  assert.match(JSON.stringify(notices),/real-end/)
  assert.deepEqual(next.context(notices)[0].sources.map(m=>m.id),['u0','u1'])
  next.settled({...view,status:'completed',exitCode:1})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(wakes,1)
  assert.equal(env.activity.snapshot().calls[0].status,'error')
})


test('等待后台事件保持同一 Loop，进度由主模型回答，空闲不轮询，完成只恢复一次',async t=>{
  const f=await backgroundFixture(t,async function*(req,n){
    if(n===1) yield {type:'tool-call',id:'start',name:'pwsh',args:{command:'build',run_in_background:true}}
    else if(n<6){
      if(n>2) yield {type:'tool-call',id:'feedback'+n,name:'reply_user',args:{message:'构建还在进行 '+n}}
      yield {type:'tool-call',id:'wait'+n,name:'wait_for_jobs',args:{}}
    } else yield {type:'text-delta',text:'已核对完成结果'}
  })
  f.send('构建项目')
  await f.flush()
  const state=()=>f.agent.activitySnapshot()
  const {loopId}=state()
  assert.ok(loopId)
  assert.equal(state().waitingForJobs,true)
  assert.ok(f.requests[1].tools.some(tool=>tool.name==='wait_for_jobs'))
  for(const [i,text] of ['进展如何','先告送我进度','遇到了什么问题'].entries()){
    f.send(text)
    await f.flush()
    assert.equal(f.requests.length,i+3)
    assert.match(JSON.stringify(f.requests.at(-1).messages),new RegExp(text))
    assert.equal(f.replies().at(-1),'构建还在进行 '+(i+3))
    assert.equal(state().loopId,loopId)
    assert.equal(state().waitingForJobs,true)
  }
  f.pending.get('start')('build-complete')
  await waitFor(()=>f.requests.length===6)
  await f.flush()
  f.notice(f.records.get('pwsh-1').view)
  await f.flush()
  assert.match(JSON.stringify(f.requests[5].messages),/build-complete/)
  assert.equal(f.requests.length,6)
  assert.deepEqual(f.runs.map(r=>r.name),['pwsh'])
  assert.ok(!state().loopId && !state().waitingForJobs)
})

test('job_output 只读取结果，不等待后台任务',async t=>{
  const f=await backgroundFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'bg',name:'pwsh',args:{command:'build',run_in_background:true}}
    else if(n===2) yield {type:'tool-call',id:'query',name:'job_output',args:{job_id:'pwsh-1',wait:true,timeout_ms:90000}}
    else yield {type:'text-delta',text:'正在构建'}
  },{toolWaitSeconds:10})
  const registry=f.agent.ctx.get('tools'), execute=registry.execute
  let observed
  registry.execute=async o=>{
    if(o.calls[0].name!=='job_output') return execute(o)
    observed=o
    return execute(o)
  }
  f.send('构建')
  await f.flush()
  assert.ok(observed)
  assert.deepEqual(JSON.parse(observed.calls[0].arguments),{job_id:'pwsh-1'})
  assert.deepEqual(f.kills,[])
  assert.equal(f.records.get('pwsh-1').view.status,'running')
})

test('用户插话保留未发送长正文和可复用推理块，丢弃未提交的调用',async t=>{
  let release,ready=false
  const hold=new Promise(resolve=>{release=resolve})
  const f=await nativeFixture(t,async function*(req,n){
    if(n===1){
      yield {type:'text-delta',text:'draft-marker'+'a'.repeat(6500)}
      yield {type:'reasoning-delta',index:1,text:'opaque-state'}
      ready=true
      await hold
      yield {type:'tool-call',id:'stale',name:'inspect',args:{}}
    } else yield {type:'text-delta',text:'正在检查'}
  })
  f.send('检查')
  await waitFor(()=>ready)
  f.send('先告送我进度')
  release()
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.equal(f.requests[0].signal.aborted,false)
  const input=JSON.stringify(f.requests[1].messages)
  assert.match(input,/draft-marker/)
  assert.match(input,/opaque-state/)
  assert.doesNotMatch(JSON.stringify([f.events(),f.agent.activitySnapshot()]),/opaque-state|draft-marker|stale/)
})


test('任务在等待决策返回前完成，事件不丢失也不重复消费',async t=>{
  let ready, release
  const hold=new Promise(resolve=>{release=resolve})
  const f=await backgroundFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'job',name:'pwsh',args:{command:'build',run_in_background:true}}
    else if(n===2) {
      ready=true
      await hold
      yield {type:'tool-call',id:'wait',name:'wait_for_jobs',args:{}}
    } else yield {type:'text-delta',text:'已收到'}
  })
  f.send('构建')
  try {
    await waitFor(()=>ready)
    f.pending.get('job')('early-completion')
    await waitFor(()=>f.records.get('pwsh-1').view.status==='completed')
  } finally {release()}
  await f.flush()
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/early-completion/)
  assert.equal(f.agent.activitySnapshot().loopId,undefined)
})

test('明确停止等待中的 Loop，迟到的后台完成事件不再唤醒模型',async t=>{
  const f=await backgroundFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'job',name:'pwsh',args:{command:'build',run_in_background:true}}
    else yield {type:'tool-call',id:'wait',name:'wait_for_jobs',args:{}}
  })
  f.send('构建')
  await f.flush()
  const {loopId,waitingForJobs}=f.agent.activitySnapshot()
  assert.equal(waitingForJobs,true)
  assert.equal(f.agent.stopLoop(loopId),true)
  f.pending.get('job')('late-completion')
  await f.flush()
  assert.equal(f.requests.length,2)
  assert.ok(!f.agent.activitySnapshot().waitingForJobs)
  assert.equal(f.agent.activitySnapshot().loopId,undefined)
})


test('后台复核：同批等待取最短，真实到期提交增量，继续等最多十分钟，完成后清除定时器',async t=>{
  const f=await backgroundFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'job',name:'pwsh',args:{command:'build',run_in_background:true}}
    else if(n===2) for (const s of [400,1,180]) yield {type:'tool-call',id:'w'+s,name:'wait_for_jobs',args:{timeout_seconds:s}}
    else if(n===3) yield {type:'tool-call',id:'again',name:'wait_for_jobs',args:{timeout_seconds:900}}
    else yield {type:'text-delta',text:'构建结束'}
  })
  f.send('编译')
  await f.flush()
  const state=()=>f.agent.activitySnapshot()
  const {loopId,jobReviewAt}=state()
  assert.ok(jobReviewAt-Date.now()<=1000 && jobReviewAt>Date.now())
  const schema=f.requests[1].tools.find(tool=>tool.name==='wait_for_jobs')
  assert.equal(schema.parameters.properties.timeout_seconds.maximum,600)
  const rec=f.records.get('pwsh-1')
  rec.text+='compile-50'
  rec.view.output.total=rec.text.length
  await waitFor(()=>f.requests.length>=3)
  await f.flush()
  assert.equal(f.requests.length,3)
  assert.equal(state().loopId,loopId)
  assert.ok(state().jobReviewAt-Date.now()>598000 && state().jobReviewAt-Date.now()<=600000)
  const review=f.requests[2].messages.at(-1).content[0].text
  assert.match(review,/后台等待已满 1 秒.*\n.*pwsh-1.*running.*elapsedSeconds.*compile-50/)
  assert.doesNotMatch(review,/working/)
  assert.doesNotMatch(JSON.stringify(f.events()),/后台等待已满/)
  assert.deepEqual(f.kills,[])
  assert.equal(f.runs.length,1)
  f.pending.get('job')('done')
  await waitFor(()=>f.requests.length===4)
  await f.flush()
  assert.equal(state().jobReviewAt,undefined)
  assert.equal(f.requests.length,4)
  assert.equal(f.events().filter(e=>e.type==='turn/start').length,1)
  assert.equal(f.events().filter(e=>e.type==='turn/end').length,1)
})

// Keep the event bus's short flush delays real. Simulate an already queued
// timeout after clearTimeout to exercise the ownership check as well.
function captureReviews(t,ms) {
  const timers=[]
  const schedule=globalThis.setTimeout, cancel=globalThis.clearTimeout
  t.mock.method(globalThis,'setTimeout',(fn,delay,...args)=>{
    if (delay!==ms) return schedule(fn,delay,...args)
    const timer={fire:fn,cleared:false}
    timers.push(timer)
    return timer
  })
  t.mock.method(globalThis,'clearTimeout',timer=>{
    if(timers.includes(timer)) timer.cleared=true
    else cancel(timer)
  })
  return timers
}

test('后台复核：到期与插话同时发生，文字回复重新等待，过期和停止后的回调无效',async t=>{
  const f=await backgroundFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'bg',name:'pwsh',args:{command:'build',run_in_background:true}}
    else if(n===2) yield {type:'tool-call',id:'wait',name:'wait_for_jobs',args:{}}
    else yield {type:'text-delta',text:'编译中'}
  },{jobWaitSeconds:413})
  const timers=captureReviews(t,413000)
  f.send('构建')
  await f.flush()
  const {loopId}=f.agent.activitySnapshot()
  assert.equal(timers.length,1)
  timers[0].fire()
  f.send('先告诉我进度')
  await f.flush()
  assert.ok(timers[0].cleared)
  assert.equal(timers.length,2)
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/先告诉我进度/)
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages),/后台等待已满/)
  timers[0].fire()
  await f.flush()
  assert.equal(f.requests.length,3)
  assert.equal(f.agent.activitySnapshot().loopId,loopId)
  assert.equal(f.agent.stopLoop(loopId),true)
  assert.ok(timers[1].cleared)
  timers[1].fire()
  await f.flush()
  assert.equal(f.requests.length,3)
  assert.equal(f.agent.activitySnapshot().jobReviewAt,undefined)
})

test('后台复核：到期核实宿主已完成，补回遗漏通知，迟到的完成事件不重复恢复',async t=>{
  const f=await backgroundFixture(t,async function*(_,n){
    if(n===1) yield {type:'tool-call',id:'bg',name:'pwsh',args:{command:'build',run_in_background:true}}
    else if(n===2) yield {type:'tool-call',id:'wait',name:'wait_for_jobs',args:{}}
    else yield {type:'text-delta',text:'构建成功'}
  })
  const timers=captureReviews(t,300000)
  f.send('构建')
  await f.flush()
  const rec=f.records.get('pwsh-1')
  rec.text='build-ok'
  rec.view.status='completed'
  timers[0].fire()
  await f.flush()
  f.notice(rec.view)
  await f.flush()
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/build-ok/)
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages),/后台等待已满/)
  assert.equal(f.agent.activitySnapshot().loopId,undefined)
})

test('群聊 Realtime 同一轮连续插话，首次截止、提前返回、保留草稿、丢弃旧工具与显式停止',async t=>{
  const dir=await makeTempDir()
  const store=new BotsStore({dir})
  const host=createMockDshHost({workspaceDir:dir})
  const service=createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  const frames=[],calls=[],pending=[]
  const rooms=createRoomService({store,service,storageDir:dir,emit:(ev,data)=>frames.push([ev,data])})
  service.setRoomService(rooms)
  const rt=createRealtimeRuntime({ctx:host.ctx,store,service,storageDir:dir,
    llmStream:async function* (req) {
      calls.push(req)
      if (calls.length%2) {
        yield {type:'reasoning-delta',text:'保留的推理摘要'}
        yield {type:'text-delta',text:'未发送的内容'}
        yield {type:'tool-call',name:'fast_room_read',args:{}}
        await new Promise(resolve=>pending.push(resolve))
        yield {type:'text-delta',text:'迟到的文字'}
      } else yield {type:'text-delta',text:'新结论'}
    }})
  service.setRealtimeRuntime(rt)
  t.after(async()=>{pending.forEach(fn=>fn());await rt.dispose();await rm(dir,{recursive:true,force:true})})
  const bot=await store.createBot({name:'甲',workspaceId:'ws-main',runtime:{kind:'realtime',fastModel:{provider:'p',model:'fast'}}})
  const room=await store.createRoom({title:'讨论',botIds:[bot.id]})
  const send=text=>rooms.postUserMessage(room.id,{sender:{kind:'human',id:'u',name:'我'},text:'@甲 '+text})
  const first=await send('比较 A B')
  await waitFor(()=>pending.length===1)
  const start=Date.now()
  await send('只看七天')
  await new Promise(r=>setTimeout(r,260))
  assert.equal(calls[0].signal.aborted,false)
  const latest=await send('进度怎么样')
  await first.dispatchPromise
  assert.ok(Date.now()-start<740)
  assert.equal(calls[0].signal.aborted,true)
  assert.equal(calls.length,2)
  const prompt=JSON.stringify(calls[1].messages)
  for (const s of ['比较 A B','只看七天','进度怎么样','保留的推理摘要','未发送的内容']) assert.ok(prompt.includes(s),s)
  assert.equal((await rooms.listMessages(room.id)).at(-1).replyTo,latest.message.id)
  pending[0]()
  const second=await send('比较成本')
  await waitFor(()=>pending.length===2)
  await send('按周计算')
  pending[1]()
  await second.dispatchPromise
  assert.equal(calls[2].signal.aborted,false)
  const stop=await send('比较风险')
  await waitFor(()=>pending.length===3)
  await rooms.stopBot(room.id,bot.id)
  await stop.dispatchPromise
  pending[2]()
  await new Promise(r=>setTimeout(r,40))
  assert.deepEqual((await rooms.listMessages(room.id)).filter(m=>m.sender.kind==='bot').map(m=>m.text),['新结论','新结论'])
  assert.doesNotMatch(JSON.stringify(frames),/未发送的内容|保留的推理摘要|迟到的文字/)
  assert.equal(calls.length,5)
})

test('群聊工具返回后插话会带回原目标和回执，旧续步不重复执行',async t=>{
  const dir=await makeTempDir()
  const host=createMockDshHost({workspaceDir:dir})
  const store=new BotsStore({dir})
  const service=createService({ctx:host.ctx,store,storageDir:dir,log:()=>{}})
  const rooms=createRoomService({store,service,storageDir:dir})
  service.setRoomService(rooms)
  const calls=[]
  let release
  const rt=createRealtimeRuntime({ctx:host.ctx,store,service,storageDir:dir,
    llmStream:async function* (req) {
      calls.push(req)
      if (calls.length===1) {
        yield {type:'text-delta',text:'我先回看。'}
        yield {type:'tool-call',name:'fast_room_read',args:{limit:1}}
      } else if (calls.length===2) {
        yield {type:'text-delta',text:'暂存正文'}
        await new Promise(resolve=>{release=resolve})
        yield {type:'tool-call',name:'fast_room_read',args:{limit:5}}
      } else yield {type:'text-delta',text:'只看第二项'}
    }})
  service.setRealtimeRuntime(rt)
  t.after(async()=>{release?.();await rt.dispose();await rm(dir,{recursive:true,force:true})})
  const bot=await store.createBot({name:'甲',workspaceId:'ws-main',runtime:{kind:'realtime',fastModel:{provider:'p',model:'fast'}}})
  const room=await store.createRoom({title:'讨论',botIds:[bot.id]})
  const send=text=>rooms.postUserMessage(room.id,{sender:{kind:'human',id:'u',name:'我'},text:'@甲 '+text})
  await (await send('对比三种观点')).dispatchPromise
  await waitFor(()=>release)
  await (await send('进度怎么样')).dispatchPromise
  assert.equal(calls[1].signal.aborted,true)
  release()
  await rt.eventBus.flush('room:'+room.id+':'+bot.id)
  assert.equal(calls.length,3)
  const content=JSON.stringify(calls[2].messages)
  for (const part of ['暂存正文','fast_room_read','对比三种观点','进度怎么样']) assert.ok(content.includes(part),part)
  assert.deepEqual((await rooms.listMessages(room.id)).filter(m=>m.sender.kind==='bot').map(m=>m.text),['我先回看。','只看第二项'])
})
