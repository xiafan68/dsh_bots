import { digest } from './memory-document.mjs'
import { adaptiveFields } from './realtime/adaptive-config.mjs'
import { createVoiceRelay } from './realtime/voice-front.mjs'
import { localSpeaker } from './speaker.mjs'
import { speechConfig, requestSpeech, speechSettings, saveSpeechSettings, previewEndpoint, SpeechInputError } from './speech.mjs'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { ALIGNMENTS, STATUSES, PRIORITY_LIST, TASK_PERMISSIONS } from './store.mjs'
import { inspectRepo, worktreeStatus, mergeTaskWorktree, removeTaskWorktree } from './worktree.mjs'
import { DEFAULT_FAST_PROMPT, DEFAULT_SLOW_PROMPT } from './realtime/prompts.mjs'

export const ROUTE_PREFIX = '/dsh-bots/api'

export const BUILD = 'v65-native-agents'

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
  const voiceRelay=createVoiceRelay({dir:store.dir,credentials:()=>ctx?.get?.('credentials',false),
    agentFor:id=>(realtime || service.realtime?.())?.getAgent?.(id)})
  let speaker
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

  let refreshTaskControls = false
  function scheduleStateEvent(info) {
    if (!sseClients.size) return
    // A member update can already have scheduled this batch before a priority change.
    refreshTaskControls ||= Boolean(info?.refreshTaskControls)
    if (stateTimer) return
    stateTimer = setTimeout(() => {
      stateTimer = null
      emit('state', { at: Date.now(), refreshTaskControls })
      refreshTaskControls = false
    }, 80)
  }

  const offStoreChange = typeof store.onChange === 'function' ? store.onChange(scheduleStateEvent) : () => {}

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

      if (method === 'GET' && path === '/speech.mjs') {
        const source = await readFile(new URL('../lib/speech.mjs', import.meta.url))
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' })
        return res.end(source)
      }
      if (method === 'GET' && path === '/speech/voices') {
        const voices = await readFile(new URL('../lib/qwen-voices.json',import.meta.url))
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=3600' })
        return res.end(voices)
      }
      if (method==='GET' && path==='/native-voice.mjs') {
        const source=await readFile(new URL('../lib/native-voice.mjs',import.meta.url))
        res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'no-cache'})
        return res.end(source)
      }
      if (path==='/speech/call' || path==='/speech/frames' || path === '/speech/settings' || path === '/speech/preview' || path === '/speech/speaker') {
        const peer = req.socket?.remoteAddress
        if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer) || actor.source === 'gateway' ||
            req.headers['x-forwarded-for'] || req.headers.forwarded)
          return sendJson(res,403,{error:'请在 DSH 主机上打开语音设置。远程设备可以在通话前选择已配置的服务。'})
        try {
          if (path === '/speech/speaker') {
            speaker ||= localSpeaker(store.dir)
            if (method === 'GET') return sendJson(res,200,{available:speaker.available()})
            if (method !== 'POST' || !/^application\/json\b/i.test(req.headers['content-type'] || ''))
              return sendJson(res,400,{error:'请使用 JSON 请求。'})
            try {
              const data=await readBody(req,1300000)
              if (typeof data.audioBase64 !== 'string') throw Error()
              const result=await speaker.analyze(data.audioBase64,data.enrollment===true)
              return sendJson(res,200,result)
            } catch {
              return sendJson(res,400,{error:'本机说话人比对失败，未发送录音。请检查模型或稍后重试。'})
            }
          }
          const credentials = ctx?.get?.('credentials',false)
          if (path === '/speech/settings' && method === 'GET') return sendJson(res,200,await speechSettings(store.dir,credentials))
          if (method !== 'POST' || !/^application\/json\b/i.test(req.headers['content-type'] || ''))
            return sendJson(res,400,{error:'请使用 JSON 请求。'})
          const data = await readBody(req,32000)
          if (path==='/speech/call') return await voiceRelay.open(data,res)
          if (path==='/speech/frames') return sendJson(res,voiceRelay.input(data)?200:409,{})
          if (path === '/speech/settings') {
            await saveSpeechSettings(store.dir,data,credentials)
            return sendJson(res,200,{ok:true})
          }
          const controller = new AbortController()
          res.once('close',()=>controller.abort())
          const endpoint = await previewEndpoint(store.dir,data)
          const audio = await requestSpeech('tts',endpoint,{text:'你好，我在听。你想先聊哪件事？',voice:'',rate:data.rate},controller.signal,credentials)
          res.writeHead(200,{'content-type':'audio/mpeg','cache-control':'no-store','x-content-type-options':'nosniff'})
          return res.end(audio)
        } catch (error) {
          if (!res.destroyed) return sendJson(res,400,{error:error instanceof SpeechInputError ? error.message :
            path === '/speech/preview' ? '试听失败，请检查模型、音色和密钥。' : '无法读写语音配置，请检查主机配置和凭据服务。'})
          return
        }
      }
      if (method === 'GET' && path === '/speech/catalog') {
        const { asr, tts, localTts, invalid } = await speechConfig(store.dir)
        return sendJson(res, 200, { asr: asr?.public, tts: tts?.public, localTts: localTts?.public, invalid })
      }
      if (method === 'POST' && (path === '/speech/asr' || path === '/speech/tts')) {
        const kind = path.slice(-3)
        const controller = new AbortController()
        res.once('close', () => controller.abort())
        try {
          const [data,config] = await Promise.all([
            readBody(req, kind === 'asr' ? 1300000 : 32000), speechConfig(store.dir),
          ])
          const service = kind === 'tts' && config.localTts?.public.id === data?.id ? config.localTts : config[kind]
          if (!service || service.public.id !== data?.id) return sendJson(res, 409, { error: '语音服务已变更，请重新选择。' })
          const credentials = service.plan || service.managed ? ctx?.get?.('credentials', false) : undefined
          // Forward each bounded chunk as it arrives. Only advertise progressive
          // MP3 when the body actually looks like MP3 (some local hosts return WAV).
          const writeAudio = async chunk => {
            controller.signal.throwIfAborted()
            if (!res.headersSent) {
              const mp3 = (chunk[0]===0xff && (chunk[1]&0xe6)===0xe2) ||
                (chunk[0]===73 && chunk[1]===68 && chunk[2]===51)
              res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store, no-transform',
                'x-content-type-options': 'nosniff', ...(mp3 && {'x-dsh-stream':'mp3'}) })
            }
            if (!res.write(chunk)) await once(res,'drain',{signal:controller.signal})
          }
          const result = await requestSpeech(kind, service, data, controller.signal, credentials, kind==='tts' ? writeAudio : undefined)
          if (kind === 'asr') return sendJson(res, 200, result)
          return res.end()
        } catch (error) {
          if (res.headersSent) return res.destroy()
          if (!res.destroyed) return sendJson(res, 502, { error: error instanceof SpeechInputError ? error.message : '语音服务请求失败，请检查主机配置。' })
          return
        }
      }

      // Static, packaged parser. The browser renders tokens as React elements.
      if (method === 'GET' && path === '/marked-18.4.2.mjs') {
        const source = await readFile(new URL('../lib/vendor/marked.esm.js', import.meta.url))
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff' })
        return res.end(source)
      }

      if (path !== '/members/me' && (actor.source !== 'default' || method !== 'GET')) {
        void store.touchMember(actor).catch(() => {})
      }

      if (method === 'GET' && (path === '/' || path === '/state')) {
        const state = await service.state()
        const pending = await store.pendingNotifications()
        const inbox = pending.filter((item) => item.target === 'orchestrator' && !item.urgent).length
        return sendJson(res, 200, { ...state, me: actor, alignments: ALIGNMENTS, inbox, build: BUILD, statuses: STATUSES, priorities: PRIORITY_LIST, trace: typeof service.debug === 'function' ? service.debug() : [] })
      }

      if (path === '/settings/task-permission' && method === 'POST') {
        const { preset } = await readBody(req)
        if (!TASK_PERMISSIONS.includes(preset)) return sendJson(res, 400, { error:'不支持的任务权限。' })
        return sendJson(res, 200, { taskPermission:await store.setTaskPermission(preset) })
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
        const member = await store.touchMember(actor.source === 'gateway' ? actor : next)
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

      if (path === '/agents/history' && method === 'POST') {
        if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress) ||
            actor.source === 'gateway' || req.headers['x-forwarded-for'] || req.headers.forwarded ||
            !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
          return sendJson(res, 403, { error: '仅可在 DSH 主机上查看或接续原生会话。' })
        }
        const { botId, action, id } = await readBody(req, 4096)
        try { return sendJson(res, 200, await service.acp().history(botId, action, id)) }
        catch (error) { return sendJson(res, 409, { error: error.message }) }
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
          adaptiveFields,
          defaultPrompts: {
            fastPrompt: DEFAULT_FAST_PROMPT,
            slowPrompt: DEFAULT_SLOW_PROMPT,
          },
        })
      }

      if (path === '/realtime/tool-detail' && method === 'GET') {
        const rt = realtime || service.realtime?.()
        const id = url.searchParams.get('conversationId')
        const detail = id && !id.startsWith('room:') && rt?.getAgent?.(id)?.toolTrace?.detail(url.searchParams.get('id'))
        return detail ? sendJson(res, 200, detail) : sendJson(res, 404, {error:'调用记录已过期或不属于本次对话。'})
      }

      if (path === '/realtime/approval' && method === 'GET') {
        const rt = realtime || service.realtime?.()
        const detail = rt?.slowBridge?.approvalDetail(Object.fromEntries(url.searchParams))
        return detail ? sendJson(res, 200, detail) : sendJson(res, 409, { error: '请在任务会话核对最新审批。' })
      }

      if (path === '/realtime/voice/prepare' && method === 'POST') {
        const { conversationId, inspect } = await readBody(req)
        const rt = realtime || service.realtime?.()
        const agent = rt?.getAgent?.(conversationId)
        agent?.prepareVoice?.()
        const state={ ok:true, ready:!!agent, listenOnly:!!agent?.supportsVoiceListening, playbackControl:!!agent?.supportsPlaybackControl }
        if (agent && inspect===true) {
          const agents=ctx?.get?.('agents',false)
          if (typeof agents?.get==='function') state.registered=agents.get(conversationId)===agent
          state.tools=agent.hostTools?.schemas()?.length ?? 0
        }
        return sendJson(res, 200, state)
      }

      if (path === '/realtime/focus' && method === 'POST') {
        const { conversationId, ...ref } = await readBody(req)
        const rt = realtime || service.realtime?.()
        if (!await rt?.focusWork?.(conversationId, ref, actor.id)) {
          return sendJson(res, 409, { error: '工作状态已更新，请按最新消息指定对象。' })
        }
        return sendJson(res, 200, { ok:true })
      }

      if (path === '/realtime/tool/stop' && method === 'POST') {
        const {conversationId,jobId,id} = await readBody(req)
        const rt = realtime || service.realtime?.()
        if (typeof conversationId!=='string' || conversationId.startsWith('room:') ||
            typeof jobId!=='string' || typeof id!=='string' ||
            !rt?.getAgent?.(conversationId)?.backgroundTools?.stop(jobId,id))
          return sendJson(res,409,{error:'后台工具已结束或不属于本次对话。'})
        return sendJson(res,200,{ok:true})
      }

      if (path === '/realtime/loop/queue' && method === 'POST') {
        const {conversationId,loopId,text,removeId} = await readBody(req)
        const rt = realtime || service.realtime?.()
        if (typeof conversationId!=='string' || conversationId.startsWith('room:') ||
            typeof loopId!=='string' || !rt?.getAgent?.(conversationId)?.queueInput?.(loopId,text,removeId))
          return sendJson(res,409,{error:'本轮已结束、消息已取走或内容无效。'})
        return sendJson(res,200,{ok:true})
      }

      if (path === '/realtime/loop/stop' && method === 'POST') {
        const { conversationId, loopId } = await readBody(req)
        const rt = realtime || service.realtime?.()
        if (typeof conversationId!=='string' || conversationId.startsWith('room:') ||
            typeof loopId!=='string' || !rt?.getAgent?.(conversationId)?.stopLoop?.(loopId)) {
          return sendJson(res, 409, { error: '本轮已结束或已切换到新请求。' })
        }
        return sendJson(res, 200, {ok:true})
      }

      if (path === '/realtime/analysis/stop' && method === 'POST') {
        const { conversationId, id, revision } = await readBody(req)
        const rt = realtime || service.realtime?.()
        if (!rt?.stopAnalysis(conversationId, id, revision)) {
          return sendJson(res, 409, { error: '这项工作已结束或条件已更新，请查看最新进度。' })
        }
        return sendJson(res, 200, { ok: true })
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
        const answering = body.questionId !== undefined
        if (answering && (!task.waitingUser?.id || task.waitingUser.id !== body.questionId ||
            !task.waitingUser.options.includes(note))) {
          return sendJson(res, 409, { error:'问题或选项已更新，请查看最新提问。' })
        }
        const queued = body.afterRoundId !== undefined || body.queueId !== undefined
        if (queued && (body.queueId !== task.pendingDispatch?.queueId || body.afterRoundId !== task.afterTask?.roundId))
          return sendJson(res,409,{error:'等待状态已变化，请确认最新进度后再补充。'})
        const expectedUpdatedAt = answering || queued ? task.updatedAt : undefined
        const rt = realtime || (typeof service.realtime === 'function' ? service.realtime() : null)
        if (rt?.coordinator) {
          const resSteer = await rt.coordinator.steerSlowTask({
            conversationId: task.conversationId || task.sourceSessionId || '',
            bot: null,
            taskId: task.id,
            note, expectedUpdatedAt,
          })
          return sendJson(res, resSteer.ok ? 200 : 409, resSteer)
        }
        await store.addTaskSupplement(task.id, { text: note, actor, expectedUpdatedAt })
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

      // Memory maintenance is scoped to one Bot. The route itself supplies
      // the destination so a page cannot accidentally organize another Bot.
      const botOrganizeMatch = path.match(/^\/bots\/([^/]+)\/memories\/organize$/)
      if (botOrganizeMatch && method === 'POST') {
        const botId = decodeURIComponent(botOrganizeMatch[1])
        if (!(await store.getBot(botId))) return sendJson(res, 404, { error: 'Bot 不存在' })
        const rt = realtime || (typeof service.realtime === 'function' ? service.realtime() : null)
        if (!rt?.memoryMaintenance?.compactBot) return sendJson(res, 409, { error: '记忆整理服务未启用' })
        const result = await rt.memoryMaintenance.compactBot(botId, { all: true })
        const pending = (result.retained || 0) + (result.failed || 0) + (result.unavailable || 0)
        const message = [
          '扫描 ' + (result.sessions || 0) + ' 个会话',
          result.rounds ? '评估 ' + result.reviewed + ' 轮' : '没有新完成的对话需要评估',
          result.reviewed && '发现 ' + (result.proposals || 0) + ' 条候选',
          '新增 Bot 记忆 ' + ((result.candidates || 0) - (result.workspaceWrites || 0)) + ' 条、工作区记忆 ' + (result.workspaceWrites || 0) + ' 条',
          '已有 Bot 记忆 ' + (result.inspected || 0) + ' 条，合并 ' + (result.compacted || 0) + ' 条',
          result.updated && '更新 ' + result.updated + ' 条，旧版可恢复',
          result.retired && '归档失效记忆 ' + result.retired + ' 条',
          result.pending && result.pending + ' 条待确认，请在对应 Bot 或工作区的「待确认与归档」中查看',
          ...Object.entries(result.models || {}).map(([name, count]) => name + ' 返回 ' + count + ' 次'),
          result.unavailable && '有 ' + result.unavailable + ' 个会话暂时无法读取',
          result.retained && '有 ' + result.retained + ' 轮评估失败，已保留待重试',
          result.failed && '有 ' + result.failed + ' 条记忆查重失败，请重试',
        ].filter(Boolean).join('。')
        return sendJson(res, 200, { ok: pending === 0, ...result, message })
      }
      const mem = path.match(/^\/(workspaces|bots|tasks|users)\/([^/]+)\/memories(?:\/([^/]+))?(?:\/(export))?$/)
      if (mem) {
        if (!memory) return sendJson(res,409,{ error:'记忆服务未启用' })
        try {
          const kind = mem[1]
          const id = decodeURIComponent(mem[2])
          const key = mem[3] && decodeURIComponent(mem[3])
          if (kind === 'users' && id !== 'me') return sendJson(res,403,{error:'只能管理自己的记忆。'})
          if (kind === 'tasks' && !(await store.getTask(id))) return sendJson(res,404,{error:'任务不存在。'})
          const scope = kind === 'users' ? digest([actor.source,actor.id]) : id
          const notify = (entryId,deleted=false) => {
            if (kind === 'users') return
            const type = kind.slice(0,-1)
            emit('memory.updated',{scope:type,[type+'Id']:id,id:entryId,deleted})
          }
          if (mem[4] && method === 'GET') {
            return sendJson(res,200,{document:await memory.exportDocument(kind,scope,key)})
          }
          if (key === '~history' && method === 'GET') return sendJson(res,200,await memory.history(kind,scope))
          if ((key === '~archive' || key === '~resolve') && method === 'POST') {
            const body = await readBody(req, 4096)
            const result = key === '~archive'
              ? await memory.archive(kind,scope,body.id,body.revision)
              : await memory.resolve(kind,scope,body,actor.name)
            notify(result.id,key === '~archive' || result.deleted)
            return sendJson(res,200,{ok:true})
          }
          if (key === '~preview' || key === '~import') {
            if (method !== 'POST') return sendJson(res,405,{error:'需要 POST'})
            const body = await readBody(req, 2*1024*1024)
            const preview = key === '~preview'
            const result = await memory.transfer(kind,scope,body.document,preview ? null : {
              action:body.action, expectedRevision:body.expectedRevision, incomingRevision:body.incomingRevision,
              merged:body.merged, workspaceId:body.workspaceId, updatedBy:actor.name
            })
            if (!preview) notify(result.entry.id)
            return sendJson(res,200,result)
          }
          if (!key && (method === 'GET' || (method === 'POST' && url.searchParams.get('rebuild') === '1'))) {
            return sendJson(res,200,await memory.search(kind,scope,{
              query:url.searchParams.get('query'), related_to:url.searchParams.get('related_to'), rebuild:method==='POST'
            }))
          }
          if (!key && method === 'POST') {
            const body = await readBody(req,1024*1024)
            const entry = await memory.write(kind,scope,{
              id:body.id, title:body.title, content:body.content, tags:body.tags, topic:body.topic,
              relations:body.relations, memoryType:body.memoryType, workspaceId:body.workspaceId, expectedRevision:body.expectedRevision,
              updatedBy:actor.name, source:body.source
            })
            notify(entry.id)
            return sendJson(res,201,{entry})
          }
          if (key && method === 'GET') {
            const entry = await memory.read(kind,scope,key)
            return entry ? sendJson(res,200,{entry}) : sendJson(res,404,{error:'找不到记忆。'})
          }
          if (key && method === 'DELETE') {
            const ok = await memory.remove(kind,scope,key,url.searchParams.get('revision'))
            if (ok) notify(key,true)
            return ok ? sendJson(res,200,{ok}) : sendJson(res,404,{error:'找不到记忆。'})
          }
          return sendJson(res,405,{error:'不支持的记忆操作。'})
        } catch (error) { return sendJson(res,400,{error:error.message}) }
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
            beforeSeq: url.searchParams.get('beforeSeq'),
            botId: url.searchParams.get('botId'),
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
              replyTo: body.replyTo, genui:body.genui === true, action:body.action === true,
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
      voiceRelay.dispose()
      speaker?.stop()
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
