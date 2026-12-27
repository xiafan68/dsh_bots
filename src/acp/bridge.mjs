import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { runTaskMemory, describeEntry } from '../memory-document.mjs'
import { formatTaskDetail } from '../tools.mjs'

const MAX_BODY = 128 * 1024

/**
 * Loopback bridge that lets an external agent's MCP server (board-mcp.mjs) act
 * on this profile's task board. One bearer token per run: a token can only see
 * and touch the task its run was started for.
 */
export function createBoardBridge({ store, service, log = () => {} }) {
  const grants = new Map()
  let server = null
  let url = ''

  function issue({ runId, botId, taskId = null, roomId = null, workspaceId = null, roundId = null, label = '', botSkills = [], onToolsListed }) {
    const token = randomBytes(24).toString('hex')
    grants.set(token, { runId, botId, taskId, roomId, workspaceId, roundId, label, onToolsListed, botSkills: new Set(botSkills), startedAt: Date.now(), closed: false, delivered: new Set() })
    return token
  }

  // A user may have opened the model picker on a new task session already.
  // Bind its existing MCP connection exactly once, without restarting the engine.
  function beginRound(taskId, runId, roundId) {
    for (const grant of grants.values()) {
      if (grant.taskId === taskId && grant.runId === runId && !grant.roundId && !grant.closed) {
        grant.roundId = roundId
        grant.startedAt = Date.now()
      }
    }
  }

  function revoke(token) {
    grants.delete(token)
  }

  async function toolTaskList(grant, args) {
    let tasks = await store.listTasks()
    if (args.status) tasks = tasks.filter((t) => t.status === args.status)
    const wsId = args.workspace_id || (!args.status && !args.keyword ? grant.workspaceId : null)
    if (args.workspace_id) tasks = tasks.filter((t) => t.workspaceId === String(args.workspace_id))
    else if (wsId && args.all !== true) tasks = tasks.filter((t) => t.workspaceId === wsId)
    if (args.keyword && String(args.keyword).trim()) {
      const q = String(args.keyword).trim().toLowerCase()
      tasks = tasks.filter((t) =>
        String(t.id || '').toLowerCase().includes(q) ||
        String(t.title || '').toLowerCase().includes(q) ||
        String(t.brief || '').toLowerCase().includes(q) ||
        String(t.result || '').toLowerCase().includes(q) ||
        (t.comments || []).some((c) => String(c.text || '').toLowerCase().includes(q)),
      )
    }
    const limit = Math.max(1, Math.min(80, Number(args.limit) || 30))
    if (!tasks.length) return { text: '没有匹配的任务。' }
    return { text: tasks.slice(0, limit).map((t) => formatTaskDetail(t, { compact: true })).join('\n\n') }
  }

  async function toolTaskSearch(_grant, args) {
    const q = String(args.query || '').trim().toLowerCase()
    if (!q) return { text: '缺少 query', isError: true }
    let tasks = await store.listTasks()
    if (args.workspace_id) tasks = tasks.filter((t) => t.workspaceId === String(args.workspace_id))
    const hits = tasks.filter((t) =>
      String(t.id || '').toLowerCase().includes(q) ||
      String(t.title || '').toLowerCase().includes(q) ||
      String(t.brief || '').toLowerCase().includes(q) ||
      String(t.result || '').toLowerCase().includes(q) ||
      (t.comments || []).some((c) => String(c.text || '').toLowerCase().includes(q)),
    )
    const limit = Math.max(1, Math.min(30, Number(args.limit) || 15))
    if (!hits.length) return { text: `没有找到包含「${args.query}」的任务。` }
    return { text: hits.slice(0, limit).map((t) => formatTaskDetail(t, { compact: true })).join('\n\n') }
  }

  async function toolTaskGet(grant, args) {
    const taskId = String(args.task_id || grant.taskId || '')
    if (!taskId) return { text: '缺少 task_id', isError: true }
    const task = await store.getTask(taskId)
    if (!task) return { text: `任务 ${taskId} 不存在`, isError: true }
    const rounds = await store.listRounds(task.id)
    let roomMessages = []
    if (task.sourceRoomId && service.rooms?.()) {
      const all = await service.rooms().listMessages(task.sourceRoomId, { limit: 60 }).catch(() => [])
      roomMessages = task.sourceMessageIds?.length
        ? all.filter((m) => task.sourceMessageIds.includes(m.id))
        : all.slice(-12)
    }
    const maxComments = Math.max(1, Math.min(200, Number(args.comment_limit) || 50))
    return { text: formatTaskDetail(task, { rounds, roomMessages, maxComments }) }
  }

  async function toolTaskComment(grant, args) {
    const taskId = String(args.task_id || grant.taskId || '')
    const text = String(args.text || '').trim()
    if (!taskId || !text) return { text: 'task_id 与 text 都是必需的', isError: true }
    if (grant.taskId && taskId.toUpperCase() !== String(grant.taskId).toUpperCase()) {
      return { text: `这次运行只属于任务 ${grant.taskId}`, isError: true }
    }
    const task = await store.getTask(taskId)
    if (!task) return { text: `任务 ${taskId} 不存在`, isError: true }
    const comment = await store.addComment(task.id, grant.label || 'agent', text)
    log(`acp board: comment ${comment.id} on ${task.id}`)
    return { text: `已记录评论 ${comment.id}。` }
  }

  async function toolTaskComplete(grant, args) {
    const taskId = String(args.task_id || grant.taskId || '')
    const summary = String(args.summary || '').trim()
    if (!taskId || !summary) return { text: 'task_id 与 summary 都是必需的', isError: true }
    if (grant.taskId && taskId.toUpperCase() !== String(grant.taskId).toUpperCase()) {
      return { text: `这次运行只属于任务 ${grant.taskId}`, isError: true }
    }
    const task = await store.getTask(taskId)
    if (!task) return { text: `任务 ${taskId} 不存在`, isError: true }
    if (!grant.roundId || task.activeRoundId !== grant.roundId || task.sessionId !== grant.runId) {
      return { text: '只能交回当前会话正在执行的轮次。', isError: true }
    }
    if (grant.closed) return { text: '任务已经交回过了；如需补充请用 board_task_comment。', isError: true }
    const result = [
      summary,
      String(args.evidence || '').trim() ? `\n验证：${String(args.evidence).trim()}` : '',
      String(args.gaps || '').trim() ? `\n未做到/风险：${String(args.gaps).trim()}` : '',
    ].join('')
    await store.addComment(task.id, grant.label || 'agent', `交回任务\n${result}`)
    grant.closed = true
    await service.finishRound(task.id, { expectedRoundId: grant.roundId, status: 'completed', note: '外部 agent 交回任务', result })
    log(`acp board: task ${task.id} completed by ${grant.label}`)
    return { text: `任务 ${task.id} 已交回，进入待验收。` }
  }

  async function toolTaskBlock(grant, args) {
    const taskId = String(args.task_id || grant.taskId || '')
    const reason = String(args.reason || '').trim()
    if (!taskId || !reason) return { text: 'task_id 与 reason 都是必需的', isError: true }
    if (grant.taskId && taskId.toUpperCase() !== String(grant.taskId).toUpperCase()) {
      return { text: `这次运行只属于任务 ${grant.taskId}`, isError: true }
    }
    const task = await store.getTask(taskId)
    if (!task) return { text: `任务 ${taskId} 不存在`, isError: true }
    if (!grant.roundId || task.activeRoundId !== grant.roundId || task.sessionId !== grant.runId) {
      return { text: '只能交回当前会话正在执行的轮次。', isError: true }
    }
    if (grant.closed) return { text: '任务已经结束；如需补充请用 board_task_comment。', isError: true }
    await store.addComment(task.id, grant.label || 'agent', `受阻：${reason}`)
    grant.closed = true
    await service.finishRound(task.id, { expectedRoundId: grant.roundId, status: 'failed', note: reason })
    log(`acp board: task ${task.id} blocked by ${grant.label}`)
    return { text: `任务 ${task.id} 已标记受阻，主控会收到通知。` }
  }

  async function toolInbox(grant, args) {
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30)
    if (!grant.taskId) return { text: '当前私聊没有关联任务；没有收件箱。' }
    const task = await store.getTask(grant.taskId)
    if (!task) return { text: `任务 ${grant.taskId} 不存在`, isError: true }
    const items = task.comments.filter((comment) => comment.at >= grant.startedAt).slice(-limit)
    if (!items.length) return { text: '没有新的任务板消息。' }
    return { text: items.map((comment) => `[${comment.id}] ${comment.author}：${comment.text}`).join('\n') }
  }

  async function handleTool(name, args, grant) {
    switch (name) {
      case 'internal_tools_listed':
        grant.onToolsListed?.()
        return { text: 'ok' }
      case 'bot_skill_list':
      case 'bot_skill_read': {
        const bot = await store.getBot(grant.botId)
        if (!bot || bot.runtime?.kind !== 'acp') return { text: 'Bot 已删除或已切换引擎', isError: true }
        const botSkills = (bot.botSkills || []).filter(key => grant.botSkills.has(key))
        try { return { text: await service.botSkills.tool({ ...bot, botSkills }, name, args) } }
        catch (error) { return { text: error.message, isError: true } }
      }
      case 'board_task_list':
        return toolTaskList(grant, args)
      case 'board_task_search':
        return toolTaskSearch(grant, args)
      case 'board_task_get':
        return toolTaskGet(grant, args)
      case 'task_memory':
        return {text:await runTaskMemory(service.memory,grant.taskId,args,grant.botId)}
      case 'workspace_memory_list': {
        if (!service.memory || !grant.workspaceId) return { text: '当前运行没有可用的工作区记忆。' }
        const entries = await service.memory.listWorkspace(grant.workspaceId,{query:args.query,related_to:args.related_to})
        if (!entries.length) return { text: '当前工作区暂无公共记忆。' }
        return { text: entries.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n') }
      }
      case 'workspace_memory_read': {
        if (!service.memory || !grant.workspaceId) return { text: '当前运行没有可用的工作区记忆。', isError: true }
        const entry = await service.memory.readWorkspace(grant.workspaceId, args.id, true)
        if (!entry) return { text: `找不到记忆条目 ${args.id}`, isError: true }
        return { text: describeEntry(entry) }
      }
      case 'workspace_memory_write': {
        if (!service.memory || !grant.workspaceId) return { text: '当前运行没有可用的工作区记忆。', isError: true }
        const saved = await service.memory.writeWorkspace(grant.workspaceId, {
          id: args.id, title: args.title, content: args.content, tags: args.tags, topic:args.topic, relations:args.relations,
          updatedBy: `${grant.label || grant.botId}(${grant.botId})`,
          source: grant.taskId || grant.roomId || grant.runId,
        })
        return { text: `已写入工作区公共记忆 ${saved.id}「${saved.title}」。` }
      }
      case 'bot_memory_list': {
        if (!service.memory || !grant.botId) return { text: '记忆服务不可用。' }
        const entries = await service.memory.listBot(grant.botId,{query:args.query,related_to:args.related_to,inWorkspace:grant.workspaceId})
        if (!entries.length) return { text: '你还没有私有记忆。' }
        return { text: entries.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n') }
      }
      case 'bot_memory_read': {
        if (!service.memory || !grant.botId) return { text: '记忆服务不可用。', isError: true }
        const entry = await service.memory.readBot(grant.botId, args.id, grant.workspaceId, true)
        if (!entry) return { text: `找不到私有记忆 ${args.id}`, isError: true }
        return { text: describeEntry(entry) }
      }
      case 'bot_memory_write': {
        if (!service.memory || !grant.botId) return { text: '记忆服务不可用。', isError: true }
        const saved = await service.memory.writeBot(grant.botId, {
          id: args.id, title: args.title, content: args.content, workspaceId:grant.workspaceId,
          inWorkspace:grant.workspaceId, topic:args.topic, relations:args.relations,
          updatedBy: `${grant.label || grant.botId}(${grant.botId})`,
          source: grant.taskId || grant.roomId || grant.runId,
        })
        return { text: `已写入私有记忆 ${saved.id}「${saved.title}」。` }
      }
      case 'board_room_read': {
        const rooms = service.rooms?.()
        if (!rooms) return { text: '群聊服务未启用。' }
        let roomId = args.room_id ? String(args.room_id).trim() : (grant.roomId || '')
        if (!roomId && grant.taskId) {
          const t = await store.getTask(grant.taskId)
          if (t?.sourceRoomId) roomId = t.sourceRoomId
        }
        if (!roomId) return { text: '请提供 room_id。', isError: true }
        const room = await store.getRoom(roomId)
        if (!room) return { text: `群聊 ${roomId} 不存在`, isError: true }
        const msgs = await rooms.listMessages(roomId, { beforeSeq:args.before_seq ?? null, limit: Number(args.limit) || 30 })
        if (!msgs.length) return { text: `群聊「${room.title}」暂无消息。` }
        return { text: `【群聊 · ${room.title} (${room.id})】\n` + msgs.map((m) => `#${m.seq} [${m.sender?.name || '成员'}] ${m.text}`).join('\n') }
      }
      case 'board_task_comment':
        return toolTaskComment(grant, args)
      case 'board_task_complete':
        return toolTaskComplete(grant, args)
      case 'board_task_block':
        return toolTaskBlock(grant, args)
      case 'board_inbox':
        return toolInbox(grant, args)
      default:
        return { text: `未知工具：${name}`, isError: true }
    }
  }

  async function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY) {
          reject(new Error('body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function send(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }

  const handler = async (req, res) => {
    try {
      const target = new URL(req.url || '/', 'http://127.0.0.1')
      if (target.pathname === '/health') return send(res, 200, { ok: true })
      if (target.pathname !== '/tool' || req.method !== 'POST') return send(res, 404, { error: 'not found' })
      const token = String(req.headers['x-dsh-bots-token'] || '')
      const grant = grants.get(token)
      if (!grant) return send(res, 401, { error: 'invalid bridge token' })
      const raw = await readBody(req)
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        return send(res, 400, { error: 'invalid json' })
      }
      const result = await handleTool(String(payload.name || ''), payload.args || {}, grant)
      return send(res, 200, result)
    } catch (error) {
      send(res, 500, { error: String(error && error.message ? error.message : error) })
    }
  }

  async function start() {
    if (server) return url
    server = createServer(handler)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    url = `http://127.0.0.1:${address.port}`
    log(`dsh-bots: acp board bridge listening on ${url}`)
    return url
  }

  async function close() {
    grants.clear()
    if (!server) return
    await new Promise((resolve) => server.close(resolve))
    server = null
  }

  return { start, close, issue, beginRound, revoke, url: () => url, handleTool, formatTask }
}

export function formatTask(task) {
  const lines = []
  lines.push(`【任务板 · ${task.id}】${task.title}`)
  lines.push(`状态：${task.status}　优先级：${task.priority}　指派：${task.assignee && task.assignee.kind === 'bot' ? task.assignee.id : '未指派'}`)
  if (task.labels && task.labels.length) lines.push(`标签：${task.labels.join('、')}`)
  lines.push('')
  lines.push(task.brief && task.brief.trim() ? task.brief.trim() : '（无详细说明）')
  if (task.result) {
    lines.push('')
    lines.push('【最近结果】')
    lines.push(String(task.result))
  }
  const comments = (task.comments || []).slice(-5)
  if (comments.length) {
    lines.push('')
    lines.push('【最近评论】')
    for (const comment of comments) lines.push(`[${comment.id}] ${comment.author}：${comment.text}`)
  }
  return lines.join('\n')
}
