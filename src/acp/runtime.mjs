import { delegationGuide } from '../store.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { workspaceScope } from '../workspaces.mjs'
import { fileURLToPath } from 'node:url'
import { createBoardBridge } from './bridge.mjs'
import { agentLabel, detectAgents, launchFor } from './agents.mjs'
import { NativeConnection, nativeHistory } from './native.mjs'

const BOARD_MCP = fileURLToPath(new URL('./board-mcp.mjs', import.meta.url))
const TASK_TIMEOUT_MS = Number(process.env.DSH_BOTS_ACP_TASK_TIMEOUT_MS || 60 * 60 * 1000)
const CHAT_TIMEOUT_MS = Number(process.env.DSH_BOTS_ACP_CHAT_TIMEOUT_MS || 60 * 60 * 1000)
const IDLE_TIMEOUT_MS = Number(process.env.DSH_BOTS_ACP_IDLE_TIMEOUT_MS || 20 * 60 * 1000)
const SCAN_TTL_MS = 60_000

export function createAcpRuntime({ store, service, log = () => {}, storageDir }) {
  const bridge = createBoardBridge({ store, service, log })
  const deliveries = new Map()
  const runsDir = join(storageDir, 'acp-runs')
  let scanCache = null
  let driver, restoring
  const attached = new Set()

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

  async function personaText(bot, workspaceId, taskId) {
    const [skills, wsMem, botMem, taskMem] = await Promise.all([
      service.botSkills?.prompt(bot),
      service.memory ? service.memory.workspacePrompt(workspaceId) : Promise.resolve(''),
      service.memory ? service.memory.botPrompt(bot.id, workspaceId) : Promise.resolve(''),
      taskId && service.memory?.taskPrompt?.(taskId),
    ])
    const parts = [bot.systemPrompt?.trim(), skills, wsMem, botMem, taskMem]
    return parts.filter(Boolean).join('\n\n')
  }

  function taskPromptFor(task, bot, scope) {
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
    if (scope.additionalDirectories.length) {
      lines.push('主工作区：' + scope.cwd, '附加工作区：', ...scope.additionalDirectories,
        '- 只在本轮列出的工作区内按任务要求改动文件，不要虚构命令输出或证据。')
    } else lines.push('- 只在当前工作目录内改动文件；不要虚构命令输出或证据。')
    return lines.join('\n')
  }


  function engineKey(bot) {
    return createHash('sha256').update(JSON.stringify([bot.runtime, bot.systemPrompt, bot.botSkills])).digest('hex')
  }

  async function mount(registry) {
    driver = registry
    restoring = restore(registry)
    await restoring
  }

  async function restore(registry) {
    for (const record of await store.listBindings()) {
      if (driver !== registry) break
      if (!record.acp) continue
      try {
        await attach(registry, record, false)
        if (record.taskId) {
          const task = await store.getTask(record.taskId)
          if (task?.activeRoundId && task.sessionId === record.sessionId) {
            // Never replay an interrupted job or automatically drain its queued dispatch.
            await store.finishRound(task.id, {
              expectedRoundId: task.activeRoundId, status: 'failed', note: '外部会话已中断，请检查历史后重新派发。',
            })
          }
        }
      } catch (error) { log('ACP 会话恢复失败 ' + record.sessionId, error) }
    }
  }

  async function unmount(registry) {
    if (driver !== registry) return
    driver = null
    await restoring
    await Promise.allSettled([...attached].map(id => registry.release(id)))
    attached.clear()
  }

  async function ready() {
    await restoring
    if (!driver) throw new Error('请先安装并启用 dsh-agent-acp，再打开外部 Bot。')
    return driver
  }

  async function attach(registry, record, fresh) {
    const { sessionId: id, botId, taskId, workspaceId, cwd, defaults } = record
    const save = patch => store.bindSession({ sessionId: id, ...patch })
    await registry.attach({
      id, cwd, workspaceId, label: record.label, title: record.title, fresh, discardPending: !!taskId,
      ...defaults, configured: record.configured, acpId: record.externalId,
      save: () => store.bindSession(record),
      saveId: externalId => save({ externalId }),
      onConfigured: () => save({ configured: true }),
      async prepare() {
        const bot = await store.getBot(botId)
        if (!bot || bot.archived || engineKey(bot) !== record.engineKey) {
          throw new Error('Bot 已变更或停用，请新开会话。')
        }
        const task = taskId && await store.getTask(taskId)
        const baseScope = await workspaceScope(await service.listWorkspaces(), workspaceId, record.additionalWorkspaceIds)
        const scope = task?.worktree?.enabled && task.worktree.path ? { ...baseScope, cwd: task.worktree.path } : baseScope
        if (cwd !== scope.cwd || JSON.stringify(scope.additionalDirectories) !== JSON.stringify(record.additionalDirectories)) {
          throw new Error('工作区路径已变更，请新开会话。')
        }
        const launch = await resolveLaunch(bot)
        if (!launch) throw new Error(agentLabel(bot.runtime) + ' 不可用，请检查安装和登录状态。')
        if (launch.shell) throw new Error('无法直接执行批处理文件，请指定可执行程序或 Node 脚本。')
        const persona = await personaText(bot, workspaceId, taskId)
        const delivery = { listed: false, agentId: bot.runtime.agentId, at: Date.now() }
        const roundId = task?.sessionId === id ? task.activeRoundId : null
        await bridge.start()
        const token = bridge.issue({
          runId: id, botId, taskId, roomId: record.roomId || null, workspaceId, roundId, label: bot.name, botSkills: bot.botSkills,
          onToolsListed: () => { delivery.listed = true },
        })
        return {
          ...launch, ...scope, persona, mcpServers: mcpServersFor(token),
          ...(launch.native && { createClient: options => new NativeConnection(options) }),
          timeout: taskId ? TASK_TIMEOUT_MS : CHAT_TIMEOUT_MS,
          idleTimeout: IDLE_TIMEOUT_MS,
          onReady(mode) { delivery.mode = mode; deliveries.set(botId, delivery) },
          release: () => bridge.revoke(token),
        }
      },
      async onTurn({ reason, output }) {
        if (record.kind === 'room' && service.rooms?.()) {
          const done = reason.kind === 'completed'
          service.rooms().notifyAcpTurn(id, done ? { output } : { error: reason.error?.message || reason.kind })
          return
        }
        if (!taskId) return
        const task = await store.getTask(taskId)
        if (!task?.activeRoundId || task.sessionId !== id) return
        const done = reason.kind === 'completed'
        await service.finishRound(taskId, {
          expectedRoundId: task.activeRoundId, status: done ? 'completed' : 'failed',
          result: output.slice(-4000), note: done ? '外部 Agent 已结束本轮' : reason.error?.message || reason.kind,
        })
      },
    })
    attached.add(id)
  }

  async function create(bot, kind, scope, task, externalId) {
    const registry = await ready()
    const { model, effort, approval } = bot.runtime
    const record = {
      ...scope, sessionId: 'acp-' + randomUUID(), acp: true, botId: bot.id, kind,
      taskId: task?.id || null, roomId: task?.roomId || null, additionalWorkspaceIds: task?.additionalWorkspaceIds || [],
      engineKey: engineKey(bot), label: agentLabel(bot.runtime), title: task?.title || bot.name,
      ...(externalId && { externalId }),
      defaults: { model, effort, deny: approval === 'never', autoApprove: approval === 'auto' },
    }
    await attach(registry, record, true)
    return { sessionId: record.sessionId, botId: bot.id, workspaceId: scope.workspaceId, created: true }
  }

  async function history(botId, action, id) {
    const bot = await store.getBot(botId)
    if (!bot || bot.archived) throw new Error('Bot 不存在或已停用。')
    const launch = await resolveLaunch(bot)
    if (!launch?.native) throw new Error('请先配置可用的原生引擎。')
    const scope = await workspaceScope(await service.listWorkspaces(), bot.chatWorkspaceId)
    if (action === 'fork') {
      const registry = await ready()
      if (bot.sessionId && await registry.busy(bot.sessionId)) throw new Error('请等当前私聊空闲后再接续。')
    }
    const result = await nativeHistory({ ...launch, ...scope }, action, id)
    if (action !== 'fork') return result
    const current = await store.getBot(botId)
    if (!current || current.archived || current.updatedAt !== bot.updatedAt) throw new Error('Bot 已变更，请刷新。')
    const created = await create(bot, 'private', scope, null, result.externalId)
    await store.updateBot(botId, { sessionId: created.sessionId, chatWorkspaceId: scope.workspaceId })
    return created
  }

  async function openPrivate(bot, options) {
    const registry = await ready()
    const scope = await workspaceScope(await service.listWorkspaces(), options.workspaceId ?? bot.chatWorkspaceId)
    const bound = bot.sessionId && await store.bindingFor(bot.sessionId)
    if (!options.reset && !options.replace && bound?.kind === 'private' && bound.botId === bot.id &&
        bound.engineKey === engineKey(bot) && bound.workspaceId === scope.workspaceId &&
        bound.cwd === scope.cwd && registry.has(bound.sessionId)) {
      return { sessionId: bound.sessionId, created: false }
    }
    if (options.peek) return { sessionId: null, created: false, peek: true }
    const result = await create(bot, 'private', scope)
    await store.updateBot(bot.id, { sessionId: result.sessionId, chatWorkspaceId: scope.workspaceId })
    return result
  }

  async function dispatch(task, bot, scope) {
    let round
    try {
      const registry = await ready()
      if (!await resolveLaunch(bot)) throw new Error(agentLabel(bot.runtime) + ' 不可用，请检查安装。')
      const old = task.sessionId && await store.bindingFor(task.sessionId)
      const reuse = old?.acp && old.taskId === task.id && old.botId === bot.id && !old.dispatched &&
        old.engineKey === engineKey(bot) && old.workspaceId === scope.workspaceId && old.cwd === scope.cwd &&
        JSON.stringify(old.additionalDirectories) === JSON.stringify(scope.additionalDirectories) && registry.has(old.sessionId)
      const { sessionId } = reuse ? old : await create(bot, 'task', scope, task)
      if (reuse && await registry.busy(sessionId)) throw new Error('执行会话正在运行，请等会话空闲后重新派发。')
      round = await store.startRound({ taskId: task.id, botId: bot.id, sessionId })
      if (!round) throw new Error('任务已不存在。')
      bridge.beginRound(task.id, sessionId, round.id)
      await service.deliver(sessionId, taskPromptFor(task, bot, scope))
      return { ok: true, taskId: task.id, roundId: round.id, sessionId, botId: bot.id }
    } catch (error) {
      if (round) await service.finishRound(task.id, { expectedRoundId: round.id, status: 'failed', note: error.message })
      return { ok: false, error: error.message }
    }
  }

  async function readRunFile(runId) {
    if (!/^run-[a-z0-9]+-[a-z0-9]+$/i.test(runId)) return null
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

  return {
    start: () => bridge.start(), mount, unmount, ready, create, openPrivate, dispatch,
    scan, cachedScan, history, readRunFile, listRunsForBot,
    invalidate: id => driver?.invalidate(id),
    state: () => ({ ready: !!driver, deliveries: Object.fromEntries(deliveries) }),
    async dispose() {
      if (driver) await unmount(driver)
      await bridge.close()
    },
  }
}
