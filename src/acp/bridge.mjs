import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'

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

  function issue({ runId, botId, taskId = null, roundId = null, label = '', botSkills = [], onToolsListed }) {
    const token = randomBytes(24).toString('hex')
    grants.set(token, { runId, botId, taskId, roundId, label, onToolsListed, botSkills: new Set(botSkills), startedAt: Date.now(), closed: false, delivered: new Set() })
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

  async function toolTaskGet(grant, args) {
    const taskId = String(args.task_id || grant.taskId || '')
    if (!taskId) return { text: '缺少 task_id', isError: true }
    if (grant.taskId && taskId.toUpperCase() !== String(grant.taskId).toUpperCase()) {
      return { text: `这次运行只属于任务 ${grant.taskId}，不能读取其他任务`, isError: true }
    }
    const task = await store.getTask(taskId)
    if (!task) return { text: `任务 ${taskId} 不存在`, isError: true }
    return { text: formatTask(task) }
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
      case 'board_task_get':
        return toolTaskGet(grant, args)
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
