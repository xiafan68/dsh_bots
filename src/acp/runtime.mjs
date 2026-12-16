import { delegationGuide } from '../store.mjs'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpClient } from './client.mjs'
import { createBoardBridge } from './bridge.mjs'
import { agentLabel, detectAgents, launchFor } from './agents.mjs'

const BOARD_MCP = fileURLToPath(new URL('./board-mcp.mjs', import.meta.url))
const TASK_TIMEOUT_MS = Number(process.env.DSH_BOTS_ACP_TASK_TIMEOUT_MS || 30 * 60 * 1000)
const CHAT_TIMEOUT_MS = Number(process.env.DSH_BOTS_ACP_CHAT_TIMEOUT_MS || 10 * 60 * 1000)
const CHAT_IDLE_MS = Number(process.env.DSH_BOTS_ACP_CHAT_IDLE_MS || 20 * 60 * 1000)
const MAX_EVENTS = 2000
const MAX_OUTPUT = 200_000
const SCAN_TTL_MS = 60_000

export function createAcpRuntime({ store, service, log = () => {}, storageDir }) {
  const bridge = createBoardBridge({ store, service, log })
  const runs = new Map()
  const taskClients = new Map()
  const chats = new Map()
  const deliveries = new Map()
  const openings = new Map()
  const runsDir = join(storageDir, 'acp-runs')
  let scanCache = null
  let disposed = false

  const trace = (line) => log(`dsh-bots: acp ${line}`)

  // ------------------------------------------------------------------ scanning
  async function scan({ refresh = false } = {}) {
    if (!refresh && scanCache && Date.now() - scanCache.at < SCAN_TTL_MS) return scanCache.data
    const data = await detectAgents({ includeVersions: Boolean(refresh), privateBin: join(storageDir, 'bin') })
    scanCache = { at: Date.now(), data }
    trace(`scan: ${data.ready} ready of ${data.agents.length}`)
    return data
  }

  function cachedScan() {
    return scanCache ? scanCache.data : null
  }

  async function resolveLaunch(bot) {
    const runtime = bot.runtime
    if (!runtime || runtime.kind !== 'acp') return null
    if (runtime.command) return launchFor(runtime)
    const detected = await scan()
    return launchFor(runtime, { detected })
  }

  // ------------------------------------------------------------------ run state
  function newRun(fields) {
    const run = {
      id: `run-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      status: 'starting',
      startedAt: Date.now(),
      endedAt: null,
      events: [],
      output: '',
      error: null,
      usage: null,
      acpSessionId: null,
      ...fields,
    }
    runs.set(run.id, run)
    return run
  }

  function push(run, event) {
    const last = run.events[run.events.length - 1]
    // Coalesce streamed text so the transcript is not one event per token.
    if (last && event.type === 'text' && last.type === 'text' && Date.now() - last.at < 1500) {
      last.text = (last.text + event.text).slice(-MAX_OUTPUT)
      run.output = (run.output + event.text).slice(-MAX_OUTPUT)
      return
    }
    if (last && event.type === 'thought' && last.type === 'thought' && Date.now() - last.at < 1500) {
      last.text = (last.text + event.text).slice(-8000)
      return
    }
    if (event.type === 'tool' && event.toolCallId) {
      const existing = run.events.find((item) => item.type === 'tool' && item.toolCallId === event.toolCallId)
      if (existing) {
        Object.assign(existing, event, { at: existing.at, updatedAt: Date.now() })
        return
      }
    }
    run.events.push({ at: Date.now(), ...event })
    if (event.type === 'text') run.output = (run.output + event.text).slice(-MAX_OUTPUT)
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS)
  }

  function wireClient(client, runRef) {
    // A chat client is shared across messages, so the run to stream into is
    // looked up per event instead of captured once.
    const current = () => (typeof runRef === 'function' ? runRef() : runRef)
    client.on('update', (params) => {
      const run = current()
      const update = params && params.update
      if (!run || !update || run.status === 'completed' || run.status === 'failed') return
      const kind = update.sessionUpdate
      if (kind === 'agent_message_chunk') {
        const text = (Array.isArray(update.content) ? update.content : [update.content])
          .filter((block) => block && block.type === 'text')
          .map((block) => block.text)
          .join('')
        if (text) push(run, { type: 'text', text })
        return
      }
      if (kind === 'agent_thought_chunk') {
        const text = (Array.isArray(update.content) ? update.content : [update.content])
          .filter((block) => block && block.type === 'text')
          .map((block) => block.text)
          .join('')
        if (text) push(run, { type: 'thought', text })
        return
      }
      if (kind === 'tool_call') {
        push(run, {
          type: 'tool',
          toolCallId: update.toolCallId,
          title: update.title || update.name || 'tool',
          toolKind: update.kind || null,
          toolStatus: update.status || 'running',
          detail: '',
        })
        return
      }
      if (kind === 'tool_call_update') {
        const detail = (Array.isArray(update.content) ? update.content : [])
          .map((item) => {
            if (!item) return ''
            if (item.type === 'diff') return `diff ${item.path}`
            if (item.type === 'content' && item.content && item.content.type === 'text') return item.content.text
            if (item.type === 'text') return item.text
            return ''
          })
          .filter(Boolean)
          .join('\n')
        push(run, {
          type: 'tool',
          toolCallId: update.toolCallId,
          title: update.title || '',
          toolKind: update.kind || null,
          toolStatus: update.status || null,
          detail,
        })
        return
      }
      if (kind === 'plan') {
        push(run, { type: 'plan', entries: update.entries || [] })
        return
      }
      if (kind === 'usage_update') {
        run.usage = { used: update.used, size: update.size, cost: update.cost || null }
        return
      }
      if (kind === 'available_commands_update') {
        run.commands = update.availableCommands || update.available_commands || []
        return
      }
      if (kind === 'current_mode_update') {
        run.mode = update.currentModeId || null
        return
      }
      if (kind === 'notice') {
        push(run, { type: 'notice', text: String(update.text || update.message || '') })
      }
    })
    client.on('permission', ({ toolCall, options }) => {
      const run = current()
      if (!run) return
      push(run, {
        type: 'permission',
        toolCallId: toolCall && toolCall.toolCallId,
        title: (toolCall && (toolCall.title || toolCall.name)) || 'tool',
        options: (options || []).map((option) => ({ optionId: option.optionId, name: option.name, kind: option.kind })),
        note: '已按运行策略自动选择允许（如需人工确认请在后续版本接入审批）',
      })
    })
    client.on('exit', (info) => {
      const run = current()
      if (run && (run.status === 'running' || run.status === 'starting' || run.status === 'queued')) {
        run.exitInfo = info
      }
    })
  }

  function mcpServersFor(token) {
    return [
      {
        name: 'board',
        command: process.execPath,
        args: [BOARD_MCP],
        env: [
          { name: 'DSH_BOTS_BRIDGE_URL', value: bridge.url() },
          { name: 'DSH_BOTS_BRIDGE_TOKEN', value: token },
          // node is the DSH desktop binary; ELECTRON_RUN_AS_NODE makes it a
          // plain script runner inside the agent's environment.
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        ],
      },
    ]
  }

  async function personaText(bot) {
    const parts = [bot.systemPrompt?.trim(), await service.botSkills?.prompt(bot)]
    return parts.filter(Boolean).join('\n\n')
  }

  // The optional append capability is negotiated per process. Only retry
  // an explicitly rejected parameter, never a timeout or a failed prompt.
  async function createSession(client, bot, cwd, grant, persona, delivery) {
    const params = { cwd, mcpServers: mcpServersFor(grant) }
    let session
    const caps = client.agentCapabilities
    const standard = caps?.sessionCapabilities?.systemPrompt
    const agy = caps?._meta?.antigravity?.systemPrompt?.append === true
    if (persona && (standard || agy)) {
      const extra = standard
        ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: persona }] } }
        : { _meta: { antigravity: { systemPrompt: { append: persona } } } }
      try {
        session = await client.newSession({ ...params, ...extra })
      } catch (error) {
        if (error.code !== -32602 && !/unsupported.*system.?prompt|system.?prompt.*(unsupported|not supported)/i.test(error.message)) throw error
      }
    }
    const mode = !persona ? 'none' : session ? 'system' : 'message'
    if (!session) session = await client.newSession(params)
    if (!session?.sessionId) throw new Error('Agent 没有返回 sessionId')
    Object.assign(delivery, { mode, agentId: bot.runtime.agentId || null, at: Date.now() })
    deliveries.set(bot.id, delivery)
    return { session, mode, prefix: mode === 'message' ? '【角色设定】\n' + persona + '\n\n【当前请求】\n' : '' }
  }

  function taskPromptFor(task, bot) {
    const lines = []
    lines.push(`【任务板 · ${task.id}】${task.title}`)
    lines.push('')
    lines.push(task.brief && task.brief.trim() ? task.brief.trim() : '（任务没有更详细的描述，请先 board_task_get 确认，必要时 board_task_block 请主控补充。）')
    lines.push('')
    if (task.labels && task.labels.length) lines.push(`标签：${task.labels.join('、')}`)
    lines.push(`指派人：${bot.name}　优先级：${task.priority}`)
    lines.push('')
    lines.push(delegationGuide(task))
    lines.push('你在本机任务板（dsh-bots）上接活，通过 MCP 工具 board_* 操作任务板：')
    lines.push('- 开始前先 board_task_get 读一遍任务全文；')
    lines.push('- 完成后必须 board_task_complete，附上改动、验证方式、未做到的部分；没有证据的「已完成」会被打回；')
    lines.push('- 做不下去就 board_task_block 说明缺什么；有实质进展或需要决策时用 board_task_comment 留言。')
    lines.push('- 只在当前工作目录内改动文件；不要虚构命令输出或证据。')
    return lines.join('\n')
  }

  async function resolveCwd(task, bot) {
    const workspace = (task && task.workspaceId) || (bot && bot.workspaceId) || null
    let cwd = null
    if (workspace) cwd = await service.workspacePathFor(workspace).catch(() => null)
    if (!cwd && workspace && isAbsolute(String(workspace))) cwd = String(workspace)
    return cwd || process.cwd()
  }

  function killLater(client, runId, ms = 1500) {
    const timer = setTimeout(() => {
      client.stop({ graceMs: 800 }).catch(() => {})
      taskClients.delete(runId)
    }, ms)
    if (timer.unref) timer.unref()
  }

  async function persist(run) {
    try {
      await mkdir(runsDir, { recursive: true })
      const { client, ...rest } = run
      await writeFile(join(runsDir, `${run.id}.json`), JSON.stringify(rest, null, 2), 'utf8')
    } catch (error) {
      trace(`persist ${run.id} failed: ${String(error && error.message ? error.message : error)}`)
    }
  }

  // ------------------------------------------------------------------ task runs
  async function startTaskRun({ task, bot, roundId }) {
    if (disposed) return { ok: false, error: 'acp runtime is disposed' }
    const launch = await resolveLaunch(bot)
    if (!launch) return { ok: false, error: `${bot.name} 配置的外部 agent 不可用（未安装或未找到命令）` }
    if (!bridge.url()) await bridge.start()

    const run = newRun({
      kind: 'task',
      botId: bot.id,
      taskId: task.id,
      roundId,
      title: `${task.id} · ${task.title}`,
      agent: launch.label,
    })
    runs.set(run.id, run)
    await store.updateTask(task.id, { acpRunId: run.id }).catch(() => {})

    const delivery = { listed: false }
    const token = bridge.issue({ onToolsListed: () => { delivery.listed = true }, botSkills: bot.botSkills, runId: run.id, botId: bot.id, taskId: task.id, label: `${bot.name}（${launch.label}）` })
    const cwd = await resolveCwd(task, bot)
    run.cwd = cwd

    void (async () => {
      let client = null
      try {
        client = new AcpClient({ file: launch.file, args: launch.args, cwd, log, label: launch.label })
        taskClients.set(run.id, client)
        wireClient(client, run)
        push(run, { type: 'status', text: `启动 ${launch.label}（${cwd}）` })
        await client.start()
        run.status = 'running'
        const { session, prefix, mode } = await createSession(client, bot, cwd, token, await personaText(bot), delivery)
        run.personaMode = mode
        run.acpSessionId = session && session.sessionId
        run.modes = session && session.modes ? session.modes : null
        const response = await client.prompt(run.acpSessionId, [{ type: 'text', text: prefix + taskPromptFor(task, bot) }], {
          timeoutMs: TASK_TIMEOUT_MS,
        })
        const stopReason = response && response.stopReason
        await settleTaskRun(run, { stopReason })
      } catch (error) {
        run.error = String(error && error.message ? error.message : error)
        if (client && !run.acpSessionId && client.stderrTail) {
          run.error += `\nagent stderr:\n${client.stderrTail.slice(-1500)}`
        }
        await settleTaskRun(run, { error: run.error })
      } finally {
        bridge.revoke(token)
        if (client) killLater(client, run.id)
        void persist(run)
      }
    })()

    return { ok: true, run }
  }

  async function settleTaskRun(run, { stopReason, error } = {}) {
    const fresh = await store.getTask(run.taskId).catch(() => null)
    if (!fresh) {
      run.status = error ? 'failed' : 'completed'
      run.endedAt = Date.now()
      return
    }
    // The MCP bridge may already have finished the round (board_task_complete).
    const stillRunning = fresh.activeRoundId && fresh.activeRoundId === run.roundId
    if (stillRunning) {
      if (error) {
        await service
          .finishRound(run.taskId, { status: 'failed', note: `外部 agent 执行失败：${String(error).slice(0, 500)}` })
          .catch((finishError) => trace(`finishRound failed: ${finishError.message}`))
      } else {
        await service
          .finishRound(run.taskId, {
            status: 'completed',
            note:
              stopReason === 'cancelled'
                ? '外部 agent 被中止'
                : '外部 agent 回合结束（未调用 board_task_complete）',
            result: run.output.trim() ? run.output.trim().slice(-4000) : null,
          })
          .catch((finishError) => trace(`finishRound failed: ${finishError.message}`))
      }
    }
    if (error) run.status = 'failed'
    else if (stopReason === 'cancelled') run.status = 'canceled'
    else run.status = 'completed'
    run.endedAt = Date.now()
  }

  async function cancelRun(runId) {
    const run = runs.get(runId)
    if (!run) return { ok: false, error: `run ${runId} 不存在` }
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'canceled') {
      return { ok: false, error: '这次执行已经结束' }
    }
    const client = taskClients.get(runId) || (run.kind === 'chat' ? chatClientFor(run.botId) : null)
    if (client && run.acpSessionId) client.cancel(run.acpSessionId)
    if (run.kind === 'task' && run.taskId) {
      const task = await store.getTask(run.taskId).catch(() => null)
      if (task && task.activeRoundId === run.roundId) {
        await service.finishRound(run.taskId, { status: 'failed', note: '人工中止（外部 agent）' }).catch(() => {})
      }
    }
    run.status = 'canceled'
    run.endedAt = Date.now()
    push(run, { type: 'status', text: '已请求中止' })
    void persist(run)
    return { ok: true }
  }

  // ------------------------------------------------------------------ chat runs
  function chatState(botId) {
    let state = chats.get(botId)
    if (!state) {
      state = { client: null, sessionId: null, cwd: null, launch: null, queue: [], busy: false, idleTimer: null, activeRunId: null }
      chats.set(botId, state)
    }
    return state
  }

  function chatClientFor(botId) {
    const state = chats.get(botId)
    return state ? state.client : null
  }

  function armIdle(botId) {
    const state = chats.get(botId)
    if (!state) return
    if (state.idleTimer) clearTimeout(state.idleTimer)
    state.idleTimer = setTimeout(() => {
      const live = chats.get(botId)
      if (!live || live.busy) return
      resetChat(botId)
      trace(`chat client for ${botId} closed after idle timeout`)
    }, CHAT_IDLE_MS)
    if (state.idleTimer.unref) state.idleTimer.unref()
  }

  async function ensureChatClient(bot) {
    const persona = await personaText(bot)
    const key = JSON.stringify([bot.runtime, bot.workspaceId, bot.botSkills, persona])
    const existing = openings.get(bot.id)
    if (existing) {
      await existing
      return ensureChatClient(bot)
    }
    const live = chats.get(bot.id)
    if (live?.sessionId && !live.client.closed && live.key === key) {
      armIdle(bot.id)
      return live
    }
    if (live?.busy) throw new Error('当前回复结束后再发送，新会话会使用更新后的 Bot 配置。')
    if (live) resetChat(bot.id)
    const pending = startChat(bot, persona, key)
    openings.set(bot.id, pending)
    try { return await pending }
    catch (error) { resetChat(bot.id); throw error }
    finally { openings.delete(bot.id) }
  }

  async function startChat(bot, persona, key) {
    const state = chatState(bot.id)
    const launch = await resolveLaunch(bot)
    if (!launch) throw new Error(`${bot.name} 配置的外部 agent 不可用（未安装或未找到命令）`)
    if (!bridge.url()) await bridge.start()
    const cwd = await resolveCwd(null, bot)
    const client = new AcpClient({ file: launch.file, args: launch.args, cwd, log, label: launch.label })
    const delivery = { listed: false }
    const chatGrant = bridge.issue({ onToolsListed: () => { delivery.listed = true }, botSkills: bot.botSkills, runId: `chat-${bot.id}`, botId: bot.id, taskId: null, label: `${bot.name}（${launch.label}）` })
    state.launch = launch
    state.cwd = cwd
    state.grant = chatGrant
    state.client = client
    // Chat clients are long-lived: the transcript is per message, the ACP
    // session behind it is not, so updates are routed to whichever run is
    // currently active for this bot.
    wireClient(client, () => {
      const live = chats.get(bot.id)
      return live && live.activeRunId ? runs.get(live.activeRunId) : null
    })
    await client.start()
    const { session, prefix, mode } = await createSession(client, bot, cwd, chatGrant, persona, delivery)
    state.sessionId = session.sessionId
    state.key = key
    state.prefix = prefix
    state.mode = mode
    armIdle(bot.id)
    trace(`chat session for ${bot.id} ready (${session.sessionId})`)
    return state
  }

  async function sendChat(botId, text) {
    const bot = await store.getBot(botId)
    if (!bot) throw new Error('bot not found')
    if (!bot.runtime || bot.runtime.kind !== 'acp') throw new Error('bot 不是外部 agent')
    const state = await ensureChatClient(bot)
    const run = newRun({
      kind: 'chat',
      botId: bot.id,
      title: `私聊 · ${bot.name}`,
      agent: state.launch.label,
      acpSessionId: state.sessionId,
      personaMode: state.mode,
      cwd: state.cwd,
    })
    push(run, { type: 'user', text: String(text) })
    push(run, { type: 'status', text: '排队中' })
    state.queue.push({ run, text: String(text) })
    armIdle(bot.id)
    void pumpChat(bot.id)
    return run
  }

  async function pumpChat(botId) {
    const state = chats.get(botId)
    if (!state || state.busy) return
    state.busy = true
    try {
      while (state.queue.length) {
        const item = state.queue.shift()
        const { run, text } = item
        state.activeRunId = run.id
        run.status = 'running'
        push(run, { type: 'status', text: '运行中' })
        try {
          const response = await state.client.prompt(state.sessionId, [{ type: 'text', text: state.prefix + text }], { timeoutMs: CHAT_TIMEOUT_MS })
          run.status = response && response.stopReason === 'cancelled' ? 'canceled' : 'completed'
        } catch (error) {
          run.status = 'failed'
          run.error = String(error && error.message ? error.message : error)
          push(run, { type: 'status', text: `失败：${run.error}` })
        }
        run.endedAt = Date.now()
        state.activeRunId = null
        void persist(run)
      }
    } finally {
      state.busy = false
      armIdle(botId)
    }
  }

  async function openChat(botId) {
    const bot = await store.getBot(botId)
    if (!bot) throw new Error('bot not found')
    if (!bot.runtime || bot.runtime.kind !== 'acp') throw new Error('bot 不是外部 agent')
    const state = await ensureChatClient(bot)
    return { sessionId: `acp:${bot.id}`, kind: 'acp', botId: bot.id, agent: state.launch.label, cwd: state.cwd }
  }

  function resetChat(botId) {
    const state = chats.get(botId)
    if (!state) return
    if (state.idleTimer) clearTimeout(state.idleTimer)
    if (state.grant) bridge.revoke(state.grant)
    if (state.client) state.client.stop({ graceMs: 300 }).catch(() => {})
    chats.delete(botId)
    trace(`chat session for ${botId} reset`)
  }

  function activeRunFor(botId) {
    const state = chats.get(botId)
    if (!state || !state.activeRunId) return null
    return runs.get(state.activeRunId) || null
  }

  // ------------------------------------------------------------------ queries
  function getRun(runId, { since = 0 } = {}) {
    const run = runs.get(runId)
    if (!run) return null
    const start = Math.max(0, Math.min(Number(since) || 0, run.events.length))
    return {
      id: run.id,
      kind: run.kind,
      personaMode: run.personaMode,
      status: run.status,
      botId: run.botId,
      taskId: run.taskId || null,
      roundId: run.roundId || null,
      title: run.title,
      agent: run.agent || null,
      cwd: run.cwd || null,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      error: run.error || null,
      usage: run.usage || null,
      output: run.output ? run.output.slice(-20000) : '',
      events: run.events.slice(start),
      cursor: run.events.length,
    }
  }

  async function readRunFile(runId) {
    try {
      const raw = await readFile(join(runsDir, `${runId}.json`), 'utf8')
      return JSON.parse(raw)
    } catch {
      return null
    }
  }

  async function listRunsForBot(botId, limit = 20) {
    let files = []
    try {
      files = await readdir(runsDir)
    } catch {
      return []
    }
    const rows = []
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const data = await readRunFile(file.replace(/\.json$/, ''))
      if (data && data.botId === botId) rows.push(data)
    }
    rows.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    return rows.slice(0, limit).map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      title: row.title,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      error: row.error || null,
    }))
  }

  function state() {
    const active = []
    for (const state of chats.values()) {
      if (state.activeRunId) {
        const run = runs.get(state.activeRunId)
        if (run) active.push({ id: run.id, kind: run.kind, botId: run.botId, status: run.status, title: run.title })
      }
    }
    for (const [runId, client] of taskClients) {
      const run = runs.get(runId)
      if (run && (run.status === 'running' || run.status === 'starting')) {
        active.push({ id: run.id, kind: run.kind, botId: run.botId, taskId: run.taskId, status: run.status, title: run.title })
      }
    }
    return { active, deliveries: Object.fromEntries(deliveries), chatSessions: [...chats.keys()] }
  }

  async function dispose() {
    disposed = true
    for (const [runId, client] of taskClients) {
      await client.stop({ graceMs: 500 }).catch(() => {})
      taskClients.delete(runId)
    }
    for (const [botId, state] of chats) {
      if (state.idleTimer) clearTimeout(state.idleTimer)
      if (state.client) await state.client.stop({ graceMs: 300 }).catch(() => {})
      chats.delete(botId)
    }
    await bridge.close()
  }

  return {
    start: () => bridge.start(),
    scan,
    cachedScan,
    agentLabel,
    startTaskRun,
    cancelRun,
    getRun,
    readRunFile,
    listRunsForBot,
    sendChat,
    openChat,
    resetChat,
    activeRunFor,
    resolveLaunch,
    state,
    dispose,
  }
}