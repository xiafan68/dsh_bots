import { readFile } from 'node:fs/promises'
import { ALIGNMENTS, STATUSES, PRIORITY_LIST } from './store.mjs'
import { inspectRepo, worktreeStatus, mergeTaskWorktree, removeTaskWorktree } from './worktree.mjs'
import { DEFAULT_FAST_PROMPT, DEFAULT_SLOW_PROMPT } from './realtime/prompts.mjs'

export const ROUTE_PREFIX = '/dsh-bots/api'

export const BUILD = 'v61-realtime-dual-runtime'

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload === undefined ? null : payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function asBool(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

// 客户端可能用 assignee / assigneeBotId / assignee_bot_id 三种写法，统一归一。
function assigneeOf(body) {
  if (!body) return null
  if (body.assignee && typeof body.assignee === 'object') return body.assignee
  const botId = body.assigneeBotId || body.assignee_bot_id
  if (typeof botId === 'string' && botId.trim()) return { kind: 'bot', id: botId.trim() }
  if (body.assignee === null) return null
  if (body.assignee === 'human' || body.assignee === 'me') return { kind: 'human', id: 'me' }
  return undefined
}

function decodeHeader(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (!raw) return ''
  try { return decodeURIComponent(raw) } catch { return raw }
}

function actorOf(req) {
  const h = (req && req.headers) || {}
  const gwId = decodeHeader(h['x-dsh-user-id'] || h['x-forwarded-user'])
  const gwName = decodeHeader(h['x-dsh-user-name'] || h['x-dsh-user-display-name'] || gwId)
  if (gwId) {
    return { kind: 'human', id: gwId.slice(0, 80), name: (gwName || gwId).slice(0, 80), source: 'gateway' }
  }
  const localId = decodeHeader(h['x-dsh-bots-member-id'])
  const localName = decodeHeader(h['x-dsh-bots-member-name'])
  if (localId || localName) {
    const id = (localId || localName).slice(0, 80)
    const name = (localName || localId).slice(0, 80)
    return { kind: 'human', id, name, source: 'local' }
  }
  return { kind: 'human', id: 'local', name: '我', source: 'default' }
}

export function createApi({ ctx, store, service, memory = null, rooms = null, realtime = null, log }) {
  const sseClients = new Set()
  let sseSeq = 0
  let stateTimer = null

  function emit(event, data) {
    if (!sseClients.size) return
    sseSeq += 1
    const frame = `id: ${sseSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of [...sseClients]) {
      try {
        if (client.res.writableEnded || client.res.destroyed) {
          sseClients.delete(client)
          continue
        }
        client.res.write(frame)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  function scheduleStateEvent() {
    if (!sseClients.size || stateTimer) return
    stateTimer = setTimeout(() => {
      stateTimer = null
      emit('state', { at: Date.now() })
    }, 80)
  }

  const offStoreChange = typeof store.onChange === 'function' ? store.onChange(() => scheduleStateEvent()) : () => {}

  const heartbeat = setInterval(() => {
    for (const client of [...sseClients]) {
      try {
        if (client.res.writableEnded || client.res.destroyed) sseClients.delete(client)
        else client.res.write(': ping\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }, 25000)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname.slice(ROUTE_PREFIX.length) || '/'
    const method = (req.method || 'GET').toUpperCase()
    const actor = actorOf(req)
    try {
      if (method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-origin write rejected' })

      if (method === 'GET' && path === '/events') {
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-cache, no-transform')
        res.setHeader('connection', 'keep-alive')
        res.setHeader('x-accel-buffering', 'no')
        if (typeof res.flushHeaders === 'function') res.flushHeaders()
        const client = { res, memberId: actor.id, connectedAt: Date.now() }
        sseClients.add(client)
        res.write(`event: hello\ndata: ${JSON.stringify({ build: BUILD, me: actor, at: Date.now() })}\n\n`)
        req.on('close', () => { sseClients.delete(client) })
        return
      }

      // Static, packaged parser. The browser renders tokens as React elements.
      if (method === 'GET' && path === '/marked-18.4.2.mjs') {
        const source = await readFile(new URL('../lib/vendor/marked.esm.js', import.meta.url))
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff' })
        return res.end(source)
      }

      if (actor.source !== 'default' || method !== 'GET') {
        void store.touchMember(actor).catch(() => {})
      }

      if (method === 'GET' && (path === '/' || path === '/state')) {
        const state = await service.state()
        const pending = await store.pendingNotifications()
        const inbox = pending.filter((item) => item.target === 'orchestrator' && !item.urgent).length
        return sendJson(res, 200, { ...state, me: actor, alignments: ALIGNMENTS, inbox, build: BUILD, statuses: STATUSES, priorities: PRIORITY_LIST, trace: typeof service.debug === 'function' ? service.debug() : [] })
      }

      if (path === '/members' && method === 'GET') {
        return sendJson(res, 200, { me: actor, members: await store.listMembers() })
      }
      if (path === '/members/me' && method === 'POST') {
        const body = await readBody(req)
        const next = {
          kind: 'human',
          id: asString(body.id, actor.id).trim() || actor.id,
          name: asString(body.name, actor.name).trim() || actor.name,
        }
        const member = await store.touchMember(next)
        return sendJson(res, 200, { member, members: await store.listMembers() })
      }

      if (url.pathname === '/dsh-bots/skills' && url.searchParams.get('library') === 'bot') {
        if (method === 'GET') return sendJson(res, 200, await service.botSkills.catalog())
        if (method === 'POST') {
          const body = await readBody(req, 640 * 1024)
          try { return sendJson(res, 201, await service.botSkills.add(asString(body.text))) }
          catch (error) { return sendJson(res, 400, { error: error.message }) }
        }
      }
      if (url.pathname === '/dsh-bots/skills' && method === 'GET') {
        const catalog = await service.skillCatalog({
          workspaceId: url.searchParams.get('workspaceId'),
          botId: url.searchParams.get('botId'),
        })
        return sendJson(res, 200, catalog)
      }

      if (path === '/agents' && method === 'GET') {
        const acp = typeof service.acp === 'function' ? service.acp() : null
        if (!acp) return sendJson(res, 200, { ok: false, error: '外部 agent 运行时不可用', agents: [] })
        const refresh = url.searchParams.get('refresh') === '1'
        const data = await acp.scan({ refresh })
        return sendJson(res, 200, data)
      }

      if (path === '/models' && method === 'GET') {
        const catalog = typeof service.modelCatalog === 'function'
          ? await service.modelCatalog()
          : { default: null, groups: [] }
        return sendJson(res, 200, {
          ok: true,
          ...catalog,
          defaultPrompts: {
            fastPrompt: DEFAULT_FAST_PROMPT,
            slowPrompt: DEFAULT_SLOW_PROMPT,
          },
        })
      }

      if (path === '/realtime/progress' && method === 'GET') {
        const rt = realtime || (typeof service.realtime === 'function' ? service.realtime() : null)
        const convId = url.searchParams.get('conversationId')
        const progress = !rt
          ? (convId ? [] : {})
          : (convId ? rt.listConversationProgress(convId) : rt.allActiveProgress())
        return sendJson(res, 200, { ok: true, progress })
      }

      const artifactMatch = path.match(/^\/artifacts\/([^/]+)\/([^/]+)$/)
      if (artifactMatch && method === 'GET') {
        const rt = realtime || (typeof service.realtime === 'function' ? service.realtime() : null)
        if (!rt) return sendJson(res, 409, { error: '实时运行时未启用' })
        const art = await rt.readArtifact(decodeURIComponent(artifactMatch[1]), decodeURIComponent(artifactMatch[2]))
        return art ? sendJson(res, 200, { artifact: art }) : sendJson(res, 404, { error: 'artifact not found' })
      }

      if (path === '/bots' && method === 'POST') {
        const body = await readBody(req)
        const bot = await store.createBot({
          name: asString(body.name, '未命名 Bot'),
          icon: asString(body.icon, 'bot'),
          systemPrompt: asString(body.systemPrompt),
          botSkills: body.botSkills,
          skills: Array.isArray(body.skills) ? body.skills : asString(body.skills).split(',').map((item) => item.trim()).filter(Boolean),
          isOrchestrator: asBool(body.isOrchestrator),
          workspaceId: body.workspaceId ? String(body.workspaceId) : null,
          chatWorkspaceId: asString(body.chatWorkspaceId),
          runtime: body.runtime || null,
        })
        return sendJson(res, 200, { bot })
      }

      const botMatch = path.match(/^\/bots\/([^/]+)$/)
      if (botMatch && method === 'PATCH') {
        const body = await readBody(req)
        const bot = await store.updateBot(botMatch[1], body)
        if (!bot) return sendJson(res, 404, { error: 'bot not found' })
        await service.refreshBot(bot.id).catch(error => log('refresh bot settings failed', error))
        return sendJson(res, 200, { bot })
      }
      if (botMatch && method === 'DELETE') {
        const ok = await store.deleteBot(botMatch[1])
        if (ok) await service.refreshBot(botMatch[1])
        return sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: 'bot not found' })
      }

      if (method === 'POST' && path === '/workspace-chats') {
        const body = await readBody(req)
        try {
          const result = await service.createWorkspaceChat(body.botId === null ? null : asString(body.botId), asString(body.workspaceId))
          return sendJson(res, 201, result)
        } catch (error) { return sendJson(res, 409, { error: error.message }) }
      }
      if (method === 'PUT' && path === '/workspace-chats/bot') {
        const body = await readBody(req)
        if (!asString(body.sessionId) || (body.botId !== null && !asString(body.botId))) {
          return sendJson(res, 400, { error: '请提供会话 ID 和 Bot ID，取消选择请传 null。' })
        }
        try {
          return sendJson(res, 200, await service.setWorkspaceBot(body.sessionId, body.botId))
        } catch (error) { return sendJson(res, 409, { error: error.message }) }
      }

      const chatMatch = path.match(/^\/bots\/([^/]+)\/chat$/)
      if (chatMatch && method === 'POST') {
        const body = await readBody(req)
        const result = await service.openBotChat(chatMatch[1], {
          cwd: asString(body.cwd),
          sessionId: asString(body.sessionId),
          workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
          peek: body.peek === true,
          replace: body.replace === true,
          reset: body.reset === true,
        })
        return sendJson(res, 200, result)
      }

      const botRunsMatch = path.match(/^\/bots\/([^/]+)\/runs$/)
      if (botRunsMatch && method === 'GET') {
        const acp = typeof service.acp === 'function' ? service.acp() : null
        if (!acp) return sendJson(res, 200, { runs: [] })
        const runs = await acp.listRunsForBot(botRunsMatch[1], Number(url.searchParams.get('limit') || 20))
        return sendJson(res, 200, { runs })
      }
      const runMatch = path.match(/^\/runs\/([^/]+)$/)
      if (runMatch && method === 'GET') {
        const acp = typeof service.acp === 'function' ? service.acp() : null
        if (!acp) return sendJson(res, 409, { error: '外部 agent 运行时不可用' })
        const since = Number(url.searchParams.get('since') || 0)
        const saved = await acp.readRunFile(runMatch[1])
        if (!saved) return sendJson(res, 404, { error: 'run not found' })
        return sendJson(res, 200, { run: { ...saved, events: (saved.events || []).slice(Math.max(0, since)), online: false } })
      }

      if (path === '/tasks' && method === 'POST') {
        const body = await readBody(req)
        const task = await store.createTask({
          title: asString(body.title, '未命名任务'),
          brief: asString(body.brief),
          status: body.status,
          humanReview: true,
          sourceSessionId: asString(body.sourceSessionId),
          sourceRoomId: asString(body.sourceRoomId),
          sourceMessageIds: body.sourceMessageIds,
          createdBy: body.createdBy || actor,
          reviewer: body.reviewer !== undefined ? body.reviewer : actor,
          watchers: body.watchers,
          worktree: body.worktree,
          alignment: asString(body.alignment),
          assignee: assigneeOf(body) ?? null,
          agentRequired: body.agentRequired,
          priority: body.priority,
          notify: body.notify,
          additionalWorkspaceIds: body.additionalWorkspaceIds,
          labels: body.labels,
          workspaceId: body.workspaceId || null,
        })
        return sendJson(res, 200, { task })
      }

      const reviewMatch = path.match(/^\/tasks\/([^/]+)\/review$/)
      if (reviewMatch && method === 'POST') {
        const body = await readBody(req)
        const task = await store.reviewTask(reviewMatch[1], { ...body, actor })
        if (task && rooms && task.sourceRoomId) {
          const note = body.action === 'accept'
            ? `${actor.name} 已验收通过任务 ${task.id}「${task.title}」`
            : `${actor.name} 对任务 ${task.id} 提出了回复/修改要求`
          void rooms.postTaskCard(task, note).catch(() => {})
        }
        return task ? sendJson(res, 200, { task }) :
          sendJson(res, 409, { error: '任务状态已变化或缺少答复，请刷新确认本轮交付。' })
      }

      const taskMatch = path.match(/^\/tasks\/([^/]+)$/)
      if (taskMatch && method === 'PATCH') {
        const body = await readBody(req)
        const assignee = assigneeOf(body)
        if (assignee !== undefined) body.assignee = assignee
        else delete body.assignee
        const task = await store.updateTask(taskMatch[1], body)
        if (!task) return sendJson(res, 404, { error: 'task not found' })
        return sendJson(res, 200, { task })
      }
      if (taskMatch && method === 'DELETE') {
        const task = await store.getTask(taskMatch[1])
        if (!task) return sendJson(res, 404, { error: 'task not found' })
        const updated = await store.updateTask(task.id, { status: 'canceled' })
        return sendJson(res, 200, { task: updated })
      }

      if (method === 'GET' && path === '/debug/skills') {
        const skills = ctx.get('skills', false)
        if (!skills) return sendJson(res, 200, { error: 'skills service unavailable' })
        const cwd = url.searchParams.get('cwd') || process.cwd()
        const attempts = []
        const shapes = [[cwd], [{ cwd }], [{ cwd, modelInvocable: true }], []]
        for (const args of shapes) {
          try {
            const value = await skills.list(...args)
            const items = Array.isArray(value) ? value : (value && Array.isArray(value.items) ? value.items : null)
            attempts.push({ args, ok: true, count: items ? items.length : null, sample: items ? items.slice(0, 4) : String(value).slice(0, 200) })
          } catch (error) {
            attempts.push({ args, ok: false, error: String((error && error.message) || error) })
          }
        }
        return sendJson(res, 200, { cwd, attempts })
      }

      if (method === 'GET' && path === '/debug/workspaces') {
        const sessionQuery = new URL(req.url || '/', 'http://localhost').searchParams.get('session')
        let rows = []
        try {
          const registry = ctx.get('workspaceRegistry', false)
          const list = registry && typeof registry.list === 'function' ? await registry.list() : []
          rows = (list || []).map((w) => {
            const ids = (w.record && w.record.sessionIds) || w.sessionIds || w.sessions || null
            return {
              id: String(w.workspaceId || w.id),
              keys: Object.keys(w),
              header: w.header || null,
              sessionCount: Array.isArray(ids) ? ids.length : null,
              sessionIds: Array.isArray(ids) ? ids.slice(0, 3) : null,
              has: Array.isArray(ids) && sessionQuery ? ids.includes(sessionQuery) : undefined,
            }
          })
        } catch (err) {
          return sendJson(res, 500, { error: String((err && err.message) || err) })
        }
        return sendJson(res, 200, { build: BUILD, rows })
      }

      if (method === 'GET' && path === '/debug') {
        const names = ['agents','tools','skills','webServer','sessionController','sessions','sessionStore','workspaces','workspaceRegistry','workingDirectory','modelCatalog','models','providers','approvals','approval','permissions','permission','permissionPresets','policy','sandbox','settings','preferences','config','profile','agentPresets','agentPresetRegistry','systemPrompt','subagents','hooks','commands','usage','locale','sessionTitle','environment','runtime','capabilities']
        const out = {}
        for (const name of names) {
          try {
            const value = ctx.get(name, false)
            if (!value) { out[name] = null; continue }
            const methods = []
            const seen = new Set()
            let cursor = value
            for (let depth = 0; cursor && depth < 4; depth++) {
              for (const key of Object.getOwnPropertyNames(cursor)) {
                if (key === 'constructor' || seen.has(key)) continue
                seen.add(key)
                let descriptor
                try { descriptor = Object.getOwnPropertyDescriptor(cursor, key) } catch { continue }
                if (descriptor && typeof descriptor.value === 'function') methods.push(key)
              }
              cursor = Object.getPrototypeOf(cursor)
            }
            let peek = null
            try {
              const slim = {}
              for (const key of Object.keys(value).slice(0, 12)) {
                const item = value[key]
                if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) slim[key] = item
                else if (Array.isArray(item)) slim[key] = `array(${item.length})`
                else if (typeof item === 'object') slim[key] = '{' + Object.keys(item).slice(0, 8).join(',') + '}'
              }
              peek = JSON.stringify(slim).slice(0, 1200)
            } catch { peek = 'unserializable' }
            out[name] = { keys: Object.keys(value).slice(0, 24), methods: [...new Set(methods)].slice(0, 80), peek }
          } catch (error) {
            out[name] = 'ERR ' + String(error && error.message ? error.message : error)
          }
        }
        return sendJson(res, 200, { build: BUILD, services: out, inbox: typeof service.inboxText === 'function' ? service.inboxText() : null, trace: typeof service.debug === 'function' ? service.debug() : [] })
      }

      if (path === '/debug/say' && method === 'POST') {
        const body = await readBody(req)
        const bot = body.botId ? await store.getBot(String(body.botId)) : null
        let sessionId = String(body.sessionId || (bot && bot.sessionId) || '')
        // A bot that has never been chatted with has no session yet: open its
        // private chat instead of answering with a 400 that reads like a bug.
        if (!sessionId && bot) {
          try {
            const opened = await service.openBotChat(bot.id, {})
            sessionId = String((opened && opened.sessionId) || '')
          } catch (error) {
            return sendJson(res, 409, { error: 'cannot open a session for ' + bot.id + ': ' + (error && error.message ? error.message : error) })
          }
        }
        if (!sessionId) return sendJson(res, 400, { error: 'sessionId or botId required' })
        const result = await service.deliver(sessionId, String(body.text || ''))
        return sendJson(res, 200, { ok: true, sessionId, result })
      }

      const stopMatch = path.match(/^\/tasks\/([^/]+)\/stop$/)
      if (stopMatch && method === 'POST') {
        const result = await service.stopRound(stopMatch[1])
        return sendJson(res, result.ok ? 200 : 409, result)
      }
      const steerMatch = path.match(/^\/tasks\/([^/]+)\/steer$/)
      if (steerMatch && method === 'POST') {
        const body = await readBody(req)
        const note = asString(body.note || body.text).trim()
        if (!note) return sendJson(res, 400, { error: '补充内容不能为空' })
        const task = await store.getTask(steerMatch[1])
        if (!task) return sendJson(res, 404, { error: 'task not found' })
        const rt = realtime || (typeof service.realtime === 'function' ? service.realtime() : null)
        if (rt?.coordinator) {
          const resSteer = await rt.coordinator.steerSlowTask({
            conversationId: task.conversationId || task.sourceSessionId || '',
            bot: null,
            taskId: task.id,
            note,
          })
          return sendJson(res, resSteer.ok ? 200 : 409, resSteer)
        }
        await store.addTaskSupplement(task.id, { text: note, actor })
        const resSteer = await service.steerTask(task.id, note)
        return sendJson(res, resSteer.ok ? 200 : 409, resSteer)
      }
      const dispatchMatch = path.match(/^\/tasks\/([^/]+)\/dispatch$/)
      if (dispatchMatch && method === 'POST') {
        const body = await readBody(req)
        const result = await service.dispatchTask(dispatchMatch[1], { expectedUpdatedAt: body.expectedUpdatedAt })
        if (result.ok && result.queued) return sendJson(res, 202, result)
        return sendJson(res, result.ok ? 200 : 409, result)
      }

      // Replace a task's execution session (wrong workspace, unreadable log).
      const sessionMatch = path.match(/^\/tasks\/([^/]+)\/session$/)
      if (sessionMatch && method === 'POST') {
        const body = await readBody(req)
        const result = await service.newTaskSession(sessionMatch[1], {
          workspaceId: body.workspaceId ? String(body.workspaceId) : undefined,
        })
        return sendJson(res, result.ok ? 200 : 409, result)
      }

      // "Jump to the task's conversation": the client needs the host to confirm
      // the session is openable before it hands the id to openSession().
      const openSessionMatch = path.match(/^\/tasks\/([^/]+)\/open-session$/)
      if (openSessionMatch && method === 'POST') {
        const result = await service.openTaskSession(openSessionMatch[1])
        return sendJson(res, result.ok ? 200 : 409, result)
      }

      const commentMatch = path.match(/^\/tasks\/([^/]+)\/comment$/)
      if (commentMatch && method === 'POST') {
        const body = await readBody(req)
        const author = asString(body.author, 'human')
        const comment = await store.addComment(commentMatch[1], author, asString(body.text), author === 'human' ? actor : null)
        if (!comment) return sendJson(res, 404, { error: 'task not found' })
        return sendJson(res, 200, { comment })
      }

      // ---------------------------------------------------------------- memories (Workspace & Bot)
      const wsMemListMatch = path.match(/^\/workspaces\/([^/]+)\/memories$/)
      if (wsMemListMatch) {
        if (!memory) return sendJson(res, 409, { error: '记忆服务未启用' })
        const wsId = decodeURIComponent(wsMemListMatch[1])
        if (method === 'GET') return sendJson(res, 200, { entries: await memory.listWorkspace(wsId) })
        if (method === 'POST') {
          const body = await readBody(req)
          try {
            const entry = await memory.writeWorkspace(wsId, {
              id: body.id, title: body.title, content: body.content, tags: body.tags,
              updatedBy: actor.name, source: body.source || null,
            })
            emit('memory.updated', { scope: 'workspace', workspaceId: wsId, id: entry.id })
            return sendJson(res, 201, { entry })
          } catch (error) { return sendJson(res, 400, { error: error.message }) }
        }
      }
      const wsMemItemMatch = path.match(/^\/workspaces\/([^/]+)\/memories\/([^/]+)$/)
      if (wsMemItemMatch) {
        if (!memory) return sendJson(res, 409, { error: '记忆服务未启用' })
        const wsId = decodeURIComponent(wsMemItemMatch[1])
        const entryId = decodeURIComponent(wsMemItemMatch[2])
        if (method === 'GET') {
          const entry = await memory.readWorkspace(wsId, entryId)
          return entry ? sendJson(res, 200, { entry }) : sendJson(res, 404, { error: 'memory not found' })
        }
        if (method === 'DELETE') {
          const ok = await memory.deleteWorkspace(wsId, entryId)
          if (ok) emit('memory.updated', { scope: 'workspace', workspaceId: wsId, id: entryId, deleted: true })
          return ok ? sendJson(res, 200, { ok }) : sendJson(res, 404, { error: 'memory not found' })
        }
      }

      const botMemListMatch = path.match(/^\/bots\/([^/]+)\/memories$/)
      if (botMemListMatch) {
        if (!memory) return sendJson(res, 409, { error: '记忆服务未启用' })
        const botId = decodeURIComponent(botMemListMatch[1])
        if (method === 'GET') return sendJson(res, 200, { entries: await memory.listBot(botId) })
        if (method === 'POST') {
          const body = await readBody(req)
          try {
            const entry = await memory.writeBot(botId, {
              id: body.id, title: body.title, content: body.content, tags: body.tags,
              workspaceId: body.workspaceId || null, updatedBy: actor.name, source: body.source || null,
            })
            emit('memory.updated', { scope: 'bot', botId, id: entry.id })
            return sendJson(res, 201, { entry })
          } catch (error) { return sendJson(res, 400, { error: error.message }) }
        }
      }
      const botMemItemMatch = path.match(/^\/bots\/([^/]+)\/memories\/([^/]+)$/)
      if (botMemItemMatch) {
        if (!memory) return sendJson(res, 409, { error: '记忆服务未启用' })
        const botId = decodeURIComponent(botMemItemMatch[1])
        const entryId = decodeURIComponent(botMemItemMatch[2])
        if (method === 'GET') {
          const entry = await memory.readBot(botId, entryId)
          return entry ? sendJson(res, 200, { entry }) : sendJson(res, 404, { error: 'memory not found' })
        }
        if (method === 'DELETE') {
          const ok = await memory.deleteBot(botId, entryId)
          if (ok) emit('memory.updated', { scope: 'bot', botId, id: entryId, deleted: true })
          return ok ? sendJson(res, 200, { ok }) : sendJson(res, 404, { error: 'memory not found' })
        }
      }

      // ---------------------------------------------------------------- git worktree
      const wsGitMatch = path.match(/^\/workspaces\/([^/]+)\/git$/)
      if (wsGitMatch && method === 'GET') {
        const wsId = decodeURIComponent(wsGitMatch[1])
        const wsPath = await service.workspacePathFor(wsId)
        if (!wsPath) return sendJson(res, 404, { error: 'workspace not found' })
        return sendJson(res, 200, await inspectRepo(wsPath))
      }
      const taskWtMatch = path.match(/^\/tasks\/([^/]+)\/worktree$/)
      if (taskWtMatch && method === 'GET') {
        const task = await store.getTask(taskWtMatch[1])
        if (!task) return sendJson(res, 404, { error: 'task not found' })
        const repoPath = task.workspaceId ? await service.workspacePathFor(task.workspaceId) : null
        const info = await worktreeStatus({
          repoPath,
          worktreePath: task.worktree?.path || null,
          branch: task.worktree?.branch || null,
          baseBranch: task.worktree?.baseBranch || null,
        })
        return sendJson(res, 200, { worktree: { ...(task.worktree || {}), ...info } })
      }
      const taskWtMergeMatch = path.match(/^\/tasks\/([^/]+)\/worktree\/merge$/)
      if (taskWtMergeMatch && method === 'POST') {
        const task = await store.getTask(taskWtMergeMatch[1])
        if (!task) return sendJson(res, 404, { error: 'task not found' })
        const body = await readBody(req)
        const repoPath = task.workspaceId ? await service.workspacePathFor(task.workspaceId) : null
        try {
          const result = await mergeTaskWorktree({
            repoPath,
            worktreePath: task.worktree?.path,
            branch: task.worktree?.branch,
            baseBranch: body.baseBranch || task.worktree?.baseBranch,
            removeAfter: body.removeAfter === true,
          })
          if (result.removed) {
            await store.updateTask(task.id, { worktree: { ...task.worktree, path: null } })
          }
          await store.addComment(task.id, 'human', `已将分支 ${result.mergedBranch} 合并至 ${result.targetBranch}`, actor)
          return sendJson(res, 200, result)
        } catch (error) { return sendJson(res, 409, { error: error.message }) }
      }
      const taskWtRemoveMatch = path.match(/^\/tasks\/([^/]+)\/worktree\/remove$/)
      if (taskWtRemoveMatch && method === 'POST') {
        const task = await store.getTask(taskWtRemoveMatch[1])
        if (!task) return sendJson(res, 404, { error: 'task not found' })
        const body = await readBody(req)
        const repoPath = task.workspaceId ? await service.workspacePathFor(task.workspaceId) : null
        try {
          const result = await removeTaskWorktree({
            repoPath,
            worktreePath: task.worktree?.path,
            branch: task.worktree?.branch,
            deleteBranch: body.deleteBranch === true,
            force: body.force === true,
          })
          await store.updateTask(task.id, {
            worktree: body.deleteBranch ? null : { ...(task.worktree || {}), path: null },
          })
          return sendJson(res, 200, result)
        } catch (error) { return sendJson(res, 409, { error: error.message }) }
      }

      // ---------------------------------------------------------------- group chat rooms
      if (path === '/rooms' && method === 'GET') {
        return sendJson(res, 200, { rooms: await store.listRooms() })
      }
      if (path === '/rooms' && method === 'POST') {
        const body = await readBody(req)
        const room = await store.createRoom({
          title: asString(body.title, '新群聊'),
          workspaceId: body.workspaceId || null,
          memberIds: body.memberIds,
          botIds: body.botIds,
          dispatchMode: body.dispatchMode,
          maxHops: body.maxHops,
          taskId: body.taskId,
          summary: body.summary,
          createdBy: actor,
        })
        return sendJson(res, 201, { room })
      }
      const roomMatch = path.match(/^\/rooms\/([^/]+)$/)
      if (roomMatch) {
        const roomId = roomMatch[1]
        if (method === 'GET') {
          const room = await store.getRoom(roomId)
          if (!room) return sendJson(res, 404, { error: 'room not found' })
          const messages = rooms ? await rooms.listMessages(roomId, { limit: Number(url.searchParams.get('limit') || 100) }) : []
          const progress = rooms ? rooms.activeProgress(roomId) : []
          return sendJson(res, 200, { room, messages, progress })
        }
        if (method === 'PATCH') {
          const room = await store.updateRoom(roomId, await readBody(req))
          return room ? sendJson(res, 200, { room }) : sendJson(res, 404, { error: 'room not found' })
        }
        if (method === 'DELETE') {
          const ok = await store.deleteRoom(roomId)
          return ok ? sendJson(res, 200, { ok }) : sendJson(res, 404, { error: 'room not found' })
        }
      }
      const roomMsgsMatch = path.match(/^\/rooms\/([^/]+)\/messages$/)
      if (roomMsgsMatch) {
        if (!rooms) return sendJson(res, 409, { error: '群聊服务未启用' })
        const roomId = roomMsgsMatch[1]
        if (method === 'GET') {
          const messages = await rooms.listMessages(roomId, {
            limit: Number(url.searchParams.get('limit') || 100),
            afterSeq: Number(url.searchParams.get('afterSeq') || 0),
          })
          return sendJson(res, 200, { messages, progress: rooms.activeProgress(roomId) })
        }
        if (method === 'POST') {
          const body = await readBody(req)
          try {
            const { message, triggeredBotIds } = await rooms.postUserMessage(roomId, {
              sender: actor,
              text: asString(body.text),
              mentions: body.mentions,
              replyTo: body.replyTo,
            })
            return sendJson(res, 201, { message, triggeredBotIds })
          } catch (error) { return sendJson(res, 400, { error: error.message }) }
        }
      }
      const roomBotActionMatch = path.match(/^\/rooms\/([^/]+)\/bots\/([^/]+)\/(stop|reset)$/)
      if (roomBotActionMatch && method === 'POST') {
        if (!rooms) return sendJson(res, 409, { error: '群聊服务未启用' })
        const [, roomId, botId, action] = roomBotActionMatch
        const result = action === 'stop' ? await rooms.stopBot(roomId, botId) : await rooms.resetBot(roomId, botId)
        return sendJson(res, 200, result)
      }
      const roomTaskMatch = path.match(/^\/rooms\/([^/]+)\/tasks$/)
      if (roomTaskMatch && method === 'POST') {
        if (!rooms) return sendJson(res, 409, { error: '群聊服务未启用' })
        const body = await readBody(req)
        try {
          const task = await rooms.createTaskFromMessages(roomTaskMatch[1], {
            messageIds: body.messageIds,
            title: body.title,
            brief: body.brief,
            assignee: assigneeOf(body) ?? null,
            reviewer: body.reviewer || actor,
            priority: body.priority,
            alignment: body.alignment,
            worktree: body.worktree,
            actor,
          })
          return sendJson(res, 201, { task })
        } catch (error) { return sendJson(res, 400, { error: error.message }) }
      }
      const taskRoomMatch = path.match(/^\/tasks\/([^/]+)\/room$/)
      if (taskRoomMatch && method === 'POST') {
        if (!rooms) return sendJson(res, 409, { error: '群聊服务未启用' })
        try {
          const result = await rooms.createRoomFromTask(taskRoomMatch[1], actor)
          return sendJson(res, result.created ? 201 : 200, result)
        } catch (error) { return sendJson(res, 400, { error: error.message }) }
      }
      const roomMsgMemMatch = path.match(/^\/rooms\/([^/]+)\/messages\/([^/]+)\/memory$/)
      if (roomMsgMemMatch && method === 'POST') {
        if (!rooms) return sendJson(res, 409, { error: '群聊服务未启用' })
        const body = await readBody(req)
        try {
          const entry = await rooms.saveMessageToWorkspaceMemory(roomMsgMemMatch[1], roomMsgMemMatch[2], {
            title: body.title, tags: body.tags, actor,
          })
          emit('memory.updated', { scope: 'workspace', id: entry.id })
          return sendJson(res, 201, { entry })
        } catch (error) { return sendJson(res, 400, { error: error.message }) }
      }

      return sendJson(res, 404, { error: `no route for ${method} ${path}` })
    } catch (error) {
      if (error.message?.startsWith('任务刚刚更新')) return sendJson(res, 409, { error: error.message })
      log('dsh-bots api error', error)
      return sendJson(res, 500, { error: error && error.message ? error.message : String(error) })
    }
  }

  return {
    emit,
    dispose() {
      offStoreChange()
      clearInterval(heartbeat)
      if (stateTimer) clearTimeout(stateTimer)
      for (const client of [...sseClients]) {
        try { client.res.end() } catch { /* ignore */ }
      }
      sseClients.clear()
    },
    handler: (req, res) => {
      void handle(req, res)
    },
    registerWebServer(webServer) {
      // Bot configuration controls local executable paths. Require a DSH peer.
      const handler = (req, res) => void handle(req, res)
      const disposeApi = webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, auth: 'required', handler })
      const disposeSkills = webServer.register({ kind: 'exact', path: '/dsh-bots/skills', auth: 'required', handler })
      return () => { disposeSkills(); disposeApi() }
    },
  }
}
