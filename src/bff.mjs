import { readFile } from 'node:fs/promises'
import { ALIGNMENTS, STATUSES, PRIORITY_LIST } from './store.mjs'

export const ROUTE_PREFIX = '/dsh-bots/api'

export const BUILD = 'v54-workspace-chats'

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

export function createApi({ ctx, store, service, log }) {
  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = url.pathname.slice(ROUTE_PREFIX.length) || '/'
    const method = (req.method || 'GET').toUpperCase()
    try {
      if (method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'cross-origin write rejected' })

      // Static, packaged parser. The browser renders tokens as React elements.
      if (method === 'GET' && path === '/marked-18.4.2.mjs') {
        const source = await readFile(new URL('../lib/vendor/marked.esm.js', import.meta.url))
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff' })
        return res.end(source)
      }

      if (method === 'GET' && (path === '/' || path === '/state')) {
        const state = await service.state()
        const pending = await store.pendingNotifications()
        const inbox = pending.filter((item) => item.target === 'orchestrator' && !item.urgent).length
        return sendJson(res, 200, { ...state, alignments: ALIGNMENTS, inbox, build: BUILD, statuses: STATUSES, priorities: PRIORITY_LIST, trace: typeof service.debug === 'function' ? service.debug() : [] })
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
        return sendJson(res, ok ? 200 : 404, ok ? { ok } : { error: 'bot not found' })
      }

      if (method === 'POST' && path === '/workspace-chats') {
        const body = await readBody(req)
        try {
          const result = await service.createWorkspaceChat(asString(body.botId), asString(body.workspaceId))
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

      // External agent (ACP) chat: the browser polls the run for streaming text.
      const acpChatMatch = path.match(/^\/bots\/([^/]+)\/acp\/send$/)
      if (acpChatMatch && method === 'POST') {
        const acp = typeof service.acp === 'function' ? service.acp() : null
        if (!acp) return sendJson(res, 409, { error: '外部 agent 运行时不可用' })
        const body = await readBody(req)
        const botId = acpChatMatch[1]
        const bot = await store.getBot(botId)
        if (!bot) return sendJson(res, 404, { error: 'bot not found' })
        if (!bot.runtime || bot.runtime.kind !== 'acp') return sendJson(res, 409, { error: `${bot.name} 不是外部 agent bot` })
        try {
          const run = await acp.sendChat(botId, asString(body.text), { workspaceId: body.workspaceId, cwd: body.cwd })
          return sendJson(res, 200, { ok: true, run })
        } catch (error) {
          return sendJson(res, 500, { error: error && error.message ? error.message : String(error) })
        }
      }
      const acpResetMatch = path.match(/^\/bots\/([^/]+)\/acp\/reset$/)
      if (acpResetMatch && method === 'POST') {
        const acp = typeof service.acp === 'function' ? service.acp() : null
        if (!acp) return sendJson(res, 409, { error: '外部 agent 运行时不可用' })
        await acp.resetChat(acpResetMatch[1])
        return sendJson(res, 200, { ok: true })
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
        let run = await acp.getRun(runMatch[1], { since })
        if (!run) {
          // 进程重启后内存里没有这轮了，从落盘记录里补读
          const saved = await acp.readRunFile(runMatch[1])
          if (saved) {
            run = {
              ...saved,
              events: (saved.events || []).slice(Math.max(0, since)),
              online: false,
            }
          }
        }
        return sendJson(res, run ? 200 : 404, run ? { run } : { error: 'run not found' })
      }
      const runCancelMatch = path.match(/^\/runs\/([^/]+)\/cancel$/)
      if (runCancelMatch && method === 'POST') {
        const acp = typeof service.acp === 'function' ? service.acp() : null
        if (!acp) return sendJson(res, 409, { error: '外部 agent 运行时不可用' })
        const result = await acp.cancelRun(runCancelMatch[1])
        return sendJson(res, result.ok ? 200 : 409, result)
      }

      if (path === '/tasks' && method === 'POST') {
        const body = await readBody(req)
        const task = await store.createTask({
          title: asString(body.title, '未命名任务'),
          brief: asString(body.brief),
          status: body.status,
          humanReview: true,
          sourceSessionId: asString(body.sourceSessionId),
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
        const task = await store.reviewTask(reviewMatch[1], await readBody(req))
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
        const comment = await store.addComment(commentMatch[1], asString(body.author, 'human'), asString(body.text))
        if (!comment) return sendJson(res, 404, { error: 'task not found' })
        return sendJson(res, 200, { comment })
      }

      return sendJson(res, 404, { error: `no route for ${method} ${path}` })
    } catch (error) {
      if (error.message?.startsWith('任务刚刚更新')) return sendJson(res, 409, { error: error.message })
      log('dsh-bots api error', error)
      return sendJson(res, 500, { error: error && error.message ? error.message : String(error) })
    }
  }

  return {
    handler: (req, res) => {
      void handle(req, res)
    },
    registerWebServer(webServer) {
      // DSH 0.3 gates WebRoute behind an explicit auth policy (default
      // "required" yields 401 for browser fetches). The panel is a local
      // plugin UI, so anonymous access matches the pre-0.3 behavior.
      const handler = (req, res) => void handle(req, res)
      const disposeApi = webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, auth: 'anonymous', handler })
      const disposeSkills = webServer.register({ kind: 'exact', path: '/dsh-bots/skills', auth: 'required', handler })
      return () => { disposeSkills(); disposeApi() }
    },
  }
}
