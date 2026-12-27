import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { lexer } from '../lib/vendor/marked.esm.js'
import { normalizeActor } from './store.mjs'

const SAFE_ROOM = /^room-[a-zA-Z0-9_-]{1,64}$/
const WIRE_BOT_RE = /@\[[^\]\n]+\]\(dsh-bot:([^)\s|]+)(?:\|[^)\n]*)?\)/g

function assertRoomId(roomId) {
  const s = String(roomId || '').trim()
  if (!SAFE_ROOM.test(s)) throw new Error(`无效的群聊 ID：${roomId}`)
  return s
}

// Only prose can address a participant. Keep the original message intact for
// rendering and for the model, including code samples and quoted transcripts.
function addressableText(text, onMember) {
  const visit = items => items.map(t => {
    if (['code','codespan','blockquote','html','image','table','escape'].includes(t.type)) return ' '
    if (t.type === 'link') {
      if (onMember && t.href?.startsWith('dsh-member:')) {
        try { onMember(decodeURIComponent(t.href.slice('dsh-member:'.length))) } catch { /* malformed reference */ }
      }
      return t.href?.startsWith('dsh-bot:') ? t.raw : ' '
    }
    if (t.items || t.tokens) return visit(t.items || t.tokens)
    return t.raw
  }).join('')
  try { return visit(lexer(String(text || ''), {gfm:true})) } catch { return '' }
}

// Estimate CJK at one token/character and Latin text at ~4 chars/token.
// A direct request or an explicit quote is never evicted by ambient traffic.
export function roomWindow(all, cursor, trigger, quoted) {
  const required = new Set([trigger.id, quoted?.id])
  const cost = m => 16 + Math.ceil(m.text.replace(/[^\x00-\x7f]/gu,'xxxx').length / 4)
  let left = 8192 - cost(trigger) - (quoted ? cost(quoted) : 0)
  const result = quoted ? [quoted, trigger] : [trigger]
  for (let i=all.length-1; i>=0 && result.length<30 && left>0; i--) {
    const m = all[i]
    if (m.seq <= cursor) break
    if (required.has(m.id) || (m.seq > trigger.seq && !(m.sender.kind==='bot' && m.replyTo===trigger.id))) continue
    const size = cost(m)
    if (size > left) {
      if (left>48) result.push({...m,text:m.text.slice(0,left-32)+'…（可按序号回查）'})
      break
    }
    left -= size
    result.push(m)
  }
  return result.sort((a,b)=>a.seq-b.seq)
}

export function extractMentionedBotIds(text, explicitMentions, roomBots, wireOnly = false) {
  const allowed = new Map((roomBots || []).filter((b) => b && !b.archived).map((b) => [b.id, b]))
  if (!allowed.size) return []
  const ordered = []
  const add = (id) => {
    if (allowed.has(id) && !ordered.includes(id)) ordered.push(id)
  }

  // 1. Structured wire mentions in text order: @[Name](dsh-bot:bot-004|...)
  const raw = addressableText(text)
  WIRE_BOT_RE.lastIndex = 0
  let match
  while ((match = WIRE_BOT_RE.exec(raw)) !== null) {
    add(match[1])
  }

  if (wireOnly) return ordered

  // 2. Explicit mentions passed from client
  for (const m of Array.isArray(explicitMentions) ? explicitMentions : []) {
    if (m && m.kind === 'bot' && m.id) add(String(m.id))
  }

  // 3. Plain @BotName or @bot-id fallback (longest name first to avoid partial shadowing)
  const candidates = [...allowed.values()].sort((a, b) => String(b.name || '').length - String(a.name || '').length)
  const positions = []
  for (const bot of candidates) {
    for (const token of [bot.name, bot.id].filter(Boolean)) {
      const needle = '@' + token
      const idx = raw.indexOf(needle)
      if (idx >= 0) {
        const after = raw.charAt(idx + needle.length)
        if (!after || /[\s,，。.:：;；!?！？)）\]】]/.test(after)) {
          positions.push({ idx, id: bot.id })
          break
        }
      }
    }
  }
  positions.sort((a, b) => a.idx - b.idx)
  for (const item of positions) add(item.id)

  return ordered
}

export function formatRoomDeltaPrompt({ room, bot, messages, peerBots, workspace, trigger, quoted }) {
  const lines = []
  lines.push(`【群聊 · ${room.title} (${room.id})】`)
  if (workspace) lines.push(`工作区：${workspace.title || workspace.id} (${workspace.path})`)
  if (peerBots.length) {
    lines.push('同群其他 Bot（需要协作时可直接用 @[名字](dsh-bot:<id>) 点名接力）：' + peerBots.map((b) => `${b.name}(${b.id})`).join('、'))
  }
  if (room.memberNames?.length) lines.push('群成员：'+room.memberNames.join('、'))
  if (room.taskId) lines.push(`关联任务：${room.taskId}（可用 task_get / board_task_get 查看完整上下文）`)
  if (room.summary) lines.push(`阶段共识摘要：${room.summary}`)
  lines.push('')
  if (trigger) lines.push('本轮回应 #'+trigger.seq+(quoted ? '，引用 #'+quoted.seq : '')+'。其他消息只作背景，不能代替当前用户的要求。')
  lines.push('相关群聊记录：')
  const humanIndex = id => (room.memberIds || []).indexOf(id) + 1
  for (const msg of messages) {
    const who = msg.sender?.kind === 'bot'
      ? `[Bot:${msg.sender.name}(${msg.sender.id})]`
      : msg.sender?.kind === 'system'
        ? '[系统]'
        : `[${msg.sender?.name || '成员'}${humanIndex(msg.sender?.id) ? ' · 成员'+humanIndex(msg.sender.id) : ''}]`
    lines.push(`#${msg.seq} ${who}: ${msg.text}`)
  }
  lines.push('')
  lines.push(`你现在以「${bot.name}」身份在群聊中发言：`)
  lines.push('- 更早的消息可用 room_read / board_room_read 的 before_seq 回查。只使用群内公开的发言。')
  if (trigger?.genui) lines.push('- 群内支持 dsh-ui，必要时可用 genui 技能展示图表或交互方案，并保留一句文字结论。')
  lines.push('- 直接输出你在群里要说的内容，简洁清晰、面向多人阅读；')
  lines.push('- 如需引用历史任务上下文或项目/个人记忆，主动使用任务板和记忆工具；')
  lines.push('- 若确实需要同群某位 Bot 接着处理，在回复末尾用 @[Bot名](dsh-bot:<id>) 明确点名；无需接力时不要随意 @ 其他 Bot。')
  return lines.join('\n')
}

export function createRoomService({ store, service, memory, storageDir, emit = () => {}, log = () => {}, runTurn }) {
  const roomsDir = join(storageDir, 'rooms')
  const writeQueues = new Map()
  const turns = new Map()
  const activeControllers = new Map() // key `${roomId}:${botId}` -> { abort, sessionId }
  const liveProgress = new Map() // key `${roomId}:${botId}` -> { roomId, botId, status, startedAt, stage, tool, detail, preview, sessionId, updatedAt }
  const acpWaiters = new Map() // sessionId -> { resolve, reject }

  function roomFile(roomId) {
    return join(roomsDir, `${assertRoomId(roomId)}.jsonl`)
  }

  function queueFor(roomId, fn) {
    const prev = writeQueues.get(roomId) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    writeQueues.set(roomId, next)
    const cleanup = () => { if (writeQueues.get(roomId) === next) writeQueues.delete(roomId) }
    next.then(cleanup, cleanup)
    return next
  }

  async function readAllMessages(roomId) {
    try {
      const raw = await readFile(roomFile(roomId), 'utf8')
      const out = []
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue
        try { out.push(JSON.parse(line)) } catch { /* skip corrupt line */ }
      }
      return out
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
  }

  async function listMessages(roomId, { limit = 100, afterSeq = 0, beforeSeq = null, botId = null } = {}) {
    const all = await readAllMessages(roomId)
    let filtered = all
    if (botId) {
      const related = new Set(all.filter(m=>m.sender.kind==='bot' && m.sender.id===botId).map(m=>m.replyTo))
      filtered = all.filter(m=>related.has(m.id) || (m.sender.kind==='bot' && m.sender.id===botId) ||
        m.mentions?.some(ref=>ref.kind==='bot' && ref.id===botId))
    }
    if (afterSeq > 0) filtered = filtered.filter((m) => m.seq > afterSeq)
    if (beforeSeq !== null && beforeSeq !== undefined) filtered = filtered.filter((m) => m.seq < Number(beforeSeq))
    const cap = Math.max(1, Math.min(500, Number(limit) || 100))
    return filtered.length > cap ? filtered.slice(-cap) : filtered
  }

  async function appendMessage(roomId, input) {
    return queueFor(roomId, async () => {
      const room = await store.getRoom(roomId)
      if (!room) throw new Error('群聊不存在。')
      await mkdir(roomsDir, { recursive: true })
      const existing = await readAllMessages(roomId)
      const seq = (existing.length ? existing[existing.length - 1].seq : room.lastSeq || 0) + 1
      const sender = normalizeActor(input.sender) || { kind: 'human', id: 'local', name: '我' }
      const message = {
        id: `msg-${String(seq).padStart(5, '0')}-${randomUUID().slice(0, 6)}`,
        seq,
        roomId,
        sender: { ...sender, ...(input.sender?.icon ? { icon: input.sender.icon } : {}) },
        text: String(input.text || '').trim(),
        mentions: Array.isArray(input.mentions) ? input.mentions : [],
        replyTo: input.replyTo ? String(input.replyTo) : null,
        backingSessionId: input.backingSessionId ? String(input.backingSessionId) : null,
        taskCard: input.taskCard || null,
        ...(input.analysisOrigin ? { analysisOrigin: input.analysisOrigin } : {}),
        ...(input.taskRef ? { taskRef: input.taskRef } : {}),
        ...(input.analysisResult ? { analysisResult: input.analysisResult } : {}),
        ...(input.genui && {genui:true}),
        ...(input.action && {action:true}),
        ...(input.turn != null && {turn:input.turn}),
        ...(input.tools?.length && {tools:input.tools}),
        hop: Number.isInteger(input.hop) ? input.hop : 0,
        at: Date.now(),
      }
      await appendFile(roomFile(roomId), JSON.stringify(message) + '\n', 'utf8')
      await store.recordRoomActivity(roomId, {
        seq,
        preview: `${message.sender.name}: ${message.text}`,
        memberId: sender.kind === 'human' ? sender.id : null,
      })
      emit('room.message', { roomId, message })
      return message
    })
  }

  async function setBotStatus(roomId, botId, status, extra = {}) {
    await store.setRoomBotCursor(roomId, botId, { status, ...extra })
    const key = `${roomId}:${botId}`
    if (status === 'running') {
      const prev = liveProgress.get(key) || {}
      const next = {
        roomId,
        botId,
        status: 'running',
        startedAt: prev.startedAt || extra.startedAt || Date.now(),
        stage: extra.stage || prev.stage || 'queued',
        tool: extra.tool !== undefined ? extra.tool : (prev.tool || null),
        detail: extra.detail || prev.detail || '正在准备思考…',
        preview: extra.preview !== undefined ? extra.preview : (prev.preview || ''),
        sessionId: extra.sessionId || prev.sessionId || null,
        updatedAt: Date.now(),
      }
      liveProgress.set(key, next)
      emit('room.status', next)
    } else {
      liveProgress.delete(key)
      emit('room.status', { roomId, botId, status, ...extra })
    }
  }

  function updateBotProgress(roomId, botId, patch = {}) {
    const key = `${roomId}:${botId}`
    const prev = liveProgress.get(key)
    if (!prev) return
    const next = {
      ...prev,
      ...patch,
      roomId,
      botId,
      status: 'running',
      updatedAt: Date.now(),
    }
    liveProgress.set(key, next)
    emit('room.status', next)
  }

  function activeProgress(roomId) {
    const out = []
    for (const entry of liveProgress.values()) {
      if (entry.roomId === roomId) out.push({ ...entry })
    }
    return out
  }

  function notifyAcpTurn(sessionId, payload) {
    const waiter = acpWaiters.get(sessionId)
    if (!waiter) return false
    acpWaiters.delete(sessionId)
    if (payload.error) waiter.reject(new Error(payload.error))
    else waiter.resolve(String(payload.output || ''))
    return true
  }

  async function executeBotTurn({ room, bot, prompt, messages, trigger, quoted, hop, signal, onProgress }) {
    if (typeof runTurn === 'function') {
      return runTurn({ room, bot, prompt, messages, trigger, quoted, hop, signal, onProgress })
    }
    if (typeof service.isRealtimeBot === 'function' && service.isRealtimeBot(bot) && typeof service.realtime === 'function' && service.realtime()) {
      const active = activeControllers.get(room.id + ':' + bot.id)
      return service.realtime().runRoomTurn({ room, bot, prompt, messages, trigger, quoted, hop, signal, onProgress,
        listen: fn => { active.feedback = fn } })
    }
    const { sessionId, acp } = await service.ensureRoomBotSession(room, bot)
    if (signal?.aborted) throw new Error('已取消发言')
    const key = `${room.id}:${bot.id}`
    const prev = activeControllers.get(key)
    if (prev) prev.sessionId = sessionId
    onProgress?.({ sessionId, stage: 'thinking', detail: acp ? '外部 Agent 正在思考与执行…' : '正在思考分析…' })

    if (acp) {
      const replyPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (acpWaiters.get(sessionId)?.resolve === wrapResolve) acpWaiters.delete(sessionId)
          reject(new Error('外部 Bot 群聊响应超时'))
        }, 15 * 60 * 1000)
        const wrapResolve = (v) => { clearTimeout(timer); resolve(v) }
        const wrapReject = (e) => { clearTimeout(timer); reject(e) }
        acpWaiters.set(sessionId, { resolve: wrapResolve, reject: wrapReject })
        if (signal) {
          signal.addEventListener('abort', () => {
            if (acpWaiters.get(sessionId)?.resolve === wrapResolve) acpWaiters.delete(sessionId)
            wrapReject(new Error('已停止本轮发言'))
          }, { once: true })
        }
      })
      await service.deliver(sessionId, prompt)
      const text = await replyPromise
      return { text: String(text || '').trim(), sessionId }
    }

    if (typeof service.runRoomBotTurn === 'function') {
      return service.runRoomBotTurn(sessionId, prompt, signal, onProgress)
    }
    const beforeSeq = await service.lastSessionSeq(sessionId)
    await service.deliver(sessionId, prompt)
    await service.waitForSessionIdle(sessionId, signal)
    const text = await service.readAssistantReplySince(sessionId, beforeSeq)
    return { text: String(text || '').trim(), sessionId }
  }

  function enqueue(roomId, botId, hop, trigger, round) {
    const key = roomId + ':' + botId
    const previous = turns.get(key) || Promise.resolve()
    const next = previous.catch(() => {}).then(() => invokeRoomBot(roomId, botId, hop, trigger, round))
    turns.set(key, next)
    const cleanup = () => { if (turns.get(key) === next) turns.delete(key) }
    next.then(cleanup, cleanup)
    return next
  }

  async function invokeRoomBot(roomId, botId, hop, trigger, round) {
    const key = roomId + ':' + botId
    const room = await store.getRoom(roomId)
    if (!room || !room.botIds.includes(botId)) return null
    const bot = await store.getBot(botId)
    if (!bot || bot.archived) return null

    const abort = new AbortController()
    const initialSessionId = room.botCursors?.[botId]?.sessionId || null
    const active = { abort, sessionId: initialSessionId, trigger, round, tools:[] }
    activeControllers.set(key, active)
    await setBotStatus(roomId, botId, 'running', {
      startedAt: Date.now(),
      stage: 'queued',
      detail: '已收到点名，正在准备思考…',
      sessionId: initialSessionId,
    })

    try {
      const cursor = room.botCursors?.[botId] || { lastSyncedSeq: 0, sessionId: null }
      const all = await readAllMessages(roomId)
      const quoted = trigger.replyTo && all.find(m => m.id === trigger.replyTo)
      const cold = cursor.sessionId?.startsWith('room:') &&
        !service.realtime?.()?.contextManager?.getConversationSnapshot(cursor.sessionId)
      const messages = roomWindow(all, cold ? 0 : cursor.lastSyncedSeq || 0, trigger, quoted)
      const allBots = await store.listBots()
      const peerBots = allBots.filter((b) => !b.archived && b.id !== bot.id && room.botIds.includes(b.id))
      const workspaces = typeof service.listWorkspaces === 'function' ? await service.listWorkspaces().catch(() => []) : []
      const workspace = room.workspaceId ? workspaces.find((w) => w.id === room.workspaceId) : null

      const members = await store.listMembers?.() || []
      const group = {...room,memberNames:members.filter(m=>room.memberIds?.includes(m.id)).map(m=>m.name)}
      const prompt = formatRoomDeltaPrompt({room:group, bot, messages, peerBots, workspace, trigger, quoted})
      if (abort.signal.aborted) return null
      const { text, sessionId, analysisOrigin, taskRef, turn, latest } = await executeBotTurn({
        room:group,
        bot,
        prompt,
        messages, trigger, quoted,
        hop,
        signal: abort.signal,
        onProgress: patch => {
          if (abort.signal.aborted) return
          if (patch.tool) active.tools.push(String(patch.tool).slice(0,100))
          updateBotProgress(roomId, botId, {...patch, tools:active.tools.slice(-30), triggerId:active.trigger.id})
        },
      })
      if (abort.signal.aborted) return null
      const readThrough = trigger.seq
      if (latest) trigger = latest
      if (active.round) round = active.round
      const finalText = text || '（已完成本轮处理，无文本回复）'

      const replyMsg = await appendMessage(roomId, {
        sender: { kind: 'bot', id: bot.id, name: bot.name, icon: bot.icon },
        text: finalText, replyTo: trigger.id, analysisOrigin, taskRef, turn, tools:active.tools.slice(-30),
        backingSessionId: sessionId || cursor.sessionId || null,
        hop,
      })

      await setBotStatus(roomId, botId, 'idle', {
        sessionId: sessionId || cursor.sessionId || null,
        // Do not skip human messages sent while this answer was pending.
        lastSyncedSeq: Math.max(cursor.lastSyncedSeq || 0,
          !latest && replyMsg.seq === messages.at(-1)?.seq + 1 &&
          !all.some(m=>m.seq>trigger.seq && m.sender.kind==='human') ? replyMsg.seq : readThrough),
      })

      // Bot-to-bot @relay with hop circuit breaker
      const nextTargets = extractMentionedBotIds(finalText, [], peerBots, true).filter((id) => id !== bot.id)
      if (nextTargets.length) {
        const limit = room.maxHops ?? 3
        if (hop < limit) {
          void dispatchTargets(roomId, nextTargets, hop + 1, replyMsg, round)
        } else {
          await appendMessage(roomId, {
            sender: { kind: 'system', id: 'system', name: '系统' },
            text: `已达本群自动接力上限（${limit} 轮），已暂停继续自动触发 Bot；如需继续请手动 @。`,
            hop,
          }).catch(() => {})
        }
      }
      return replyMsg
    } catch (error) {
      log(`dsh-bots: room ${roomId} bot ${botId} failed`, error)
      const errMsg = error?.message || String(error)
      if (!abort.signal.aborted) {
        await appendMessage(roomId, {
          sender: { kind: 'system', id: 'system', name: '系统' },
          text: `${bot.name} 本轮发言失败：${errMsg}`,
          hop,
        }).catch(() => {})
      }
      await setBotStatus(roomId, botId, 'idle')
      return null
    } finally {
      activeControllers.delete(key)
    }
  }

  async function dispatchTargets(roomId, botIds, hop, trigger, round = new Set(), quoted) {
    // Reserve ALL original targets before the first sequential speaker can
    // invite the next one. Parallel branches share this same reservation set.
    botIds = botIds.filter(id=>!round.has(id))
    for (const id of botIds) round.add(id)
    const resumed = new Map()
    if (trigger.sender.kind==='human') for (const id of botIds) {
      const key = roomId + ':' + id
      const active = activeControllers.get(key)
      if (active && !active.abort.signal.aborted && active.feedback?.(trigger,quoted)) {
        active.trigger = trigger
        active.round = round
        resumed.set(id,turns.get(key))
      }
    }
    const start = id => resumed.get(id) || enqueue(roomId,id,hop,trigger,round)
    const room = await store.getRoom(roomId)
    if (!room || !botIds.length) return []
    if (room.dispatchMode === 'parallel') {
      return Promise.all(botIds.map(start))
    }
    const results = []
    for (const botId of botIds) {
      results.push(await start(botId))
    }
    return results
  }

  async function postUserMessage(roomId, { sender, text, mentions, replyTo, genui, action }) {
    const content = String(text || '').trim()
    if (!content) throw new Error('消息内容不能为空。')
    const room = await store.getRoom(roomId)
    if (!room) throw new Error('群聊不存在。')
    const allBots = await store.listBots()
    const roomBots = allBots.filter((b) => !b.archived && room.botIds.includes(b.id))
    if (action && (!replyTo || !content.startsWith('[genui-action] ') || content.length>16000)) throw Error('无效的组件操作。')
    const mentionedBotIds = action ? [] : extractMentionedBotIds(content, mentions, roomBots)
    let quoted
    if (replyTo) {
      quoted = (await readAllMessages(roomId)).find(m => m.id === replyTo)
      if (!quoted) throw new Error('该群里找不到要回复的消息。')
      if (!mentionedBotIds.length && quoted.sender.kind === 'bot' && roomBots.some(b => b.id === quoted.sender.id)) {
        mentionedBotIds.push(quoted.sender.id)
      }
    }
    if (action && (!quoted || !/(`{3,}|~{3,})\s*dsh-ui\b/.test(quoted.text))) throw Error('原消息不含可交互组件。')
    if (action && !mentionedBotIds.length) throw Error('原 Bot 已不在本群。')
    const people = new Set()
    if (!action) {
      const add = id => { if (room.memberIds.includes(id)) people.add(id) }
      for (const ref of Array.isArray(mentions) ? mentions : []) {
        if (ref?.kind === 'human' || ref?.kind === 'member') add(ref.id)
      }
      if (content.includes('dsh-member:')) addressableText(content, add)
    }
    const msg = await appendMessage(roomId, {
      sender, genui, action,
      text: content,
      mentions: [
        ...[...people].map(id => ({kind:'human', id})),
        ...mentionedBotIds.map((id) => ({ kind: 'bot', id })),
      ],
      replyTo,
      hop: 0,
    })

    // Fire-and-forget dispatch so HTTP returns immediately; SSE delivers replies live.
    let dispatchPromise = Promise.resolve([])
    if (mentionedBotIds.length) {
      dispatchPromise = dispatchTargets(roomId, mentionedBotIds, 1, msg, new Set(), quoted).catch((err) => {
        log('room dispatch error', err)
        return []
      })
    }
    return { message: msg, triggeredBotIds: mentionedBotIds, dispatchPromise }
  }

  async function stopBot(roomId, botId) {
    const key = `${roomId}:${botId}`
    const running = activeControllers.get(key)
    service.realtime?.()?.stopRoomTurn?.(roomId,botId)
    if (running) {
      running.abort.abort()
      if (running.sessionId && !running.sessionId.startsWith('room:')) {
        await service.cancelSession(running.sessionId).catch(() => {})
      }
    }
    await setBotStatus(roomId, botId, 'idle')
    return { ok: true }
  }

  async function resetBot(roomId, botId) {
    await stopBot(roomId, botId)
    service.realtime?.()?.resetRoomActor?.(roomId, botId)
    const room = await store.getRoom(roomId)
    if (!room) throw new Error('群聊不存在。')
    const oldSession = room.botCursors?.[botId]?.sessionId
    if (oldSession) await store.unbindSession(oldSession).catch(() => {})
    // Rewind cursor to last 10 messages so next turn warms up cleanly.
    const recent = await listMessages(roomId, { limit: 10 })
    const rewindSeq = recent.length ? Math.max(0, recent[0].seq - 1) : 0
    await setBotStatus(roomId, botId, 'idle', { sessionId: null, lastSyncedSeq: rewindSeq })
    return { ok: true, rewindSeq }
  }

  async function postProactiveBotMessage(roomId, { bot, text, backingSessionId = null, taskCard = null, replyTo = null, analysisResult, hop = 1 } = {}) {
    const cleanText = String(text || '').trim()
    if (!cleanText || !bot) return null
    const room = await store.getRoom(roomId)
    if (!room || !room.botIds.includes(bot.id) || room.archived) return null
    const source = activeControllers.get(roomId+':'+bot.id)
    const msg = await appendMessage(room.id, {
      sender: { kind: 'bot', id: bot.id, name: bot.name, icon: bot.icon },
      text: cleanText,
      backingSessionId, replyTo, analysisResult,
      taskCard,
      hop,
    })
    // A proactive report does not mean the speaker has read intervening messages.

    // @ names in a task result or question are quoted data, not a handoff.
    if (taskCard) return msg
    // Support proactive Bot-to-Bot @relay inside the Room with maxHops circuit breaker
    const allBots = await store.listBots()
    const peerBots = allBots.filter((b) => !b.archived && b.id !== bot.id && room.botIds.includes(b.id))
    const nextTargets = extractMentionedBotIds(cleanText, [], peerBots, true).filter((id) => id !== bot.id)
    if (nextTargets.length) {
      const limit = room.maxHops ?? 3
      if (hop < limit) {
        const sameRound = source && (source.trigger.id===replyTo || (backingSessionId && backingSessionId===source.sessionId))
        void dispatchTargets(room.id, nextTargets, hop + 1, msg, sameRound ? source.round : new Set([bot.id]))
      }
    }
    return msg
  }

  async function postTaskCard(task, note) {
    if (!task?.sourceRoomId) return null
    const room = await store.getRoom(task.sourceRoomId)
    if (!room) return null
    const summary = note || `任务 ${task.id}「${task.title}」状态更新为 ${task.status}`
    // For a realtime dispatch the board card also serves as the bot's
    // receipt. Keep other system notices attributed to the board.
    const owner = task.createdBy
    const dispatched = task.status === 'in_progress' && owner?.kind === 'bot' &&
      room.botIds.includes(owner.id) && task.conversationId === 'room:' + room.id + ':' + owner.id
    return appendMessage(room.id, {
      sender: dispatched ? owner : { kind: 'system', id: 'system', name: '任务板' },
      text: task.resuming ? task.id + ' 已继续执行' : summary,
      taskCard: {
        ...(task.resuming && { resuming:true }),
        taskId: task.id, revision: task.taskRevision || 1, round: task.activeRoundId,
        title: task.title,
        status: task.status,
        assignee: task.assignee,
        result: task.result ? String(task.result).slice(0, 300) : null,
      },
      hop: 0,
    })
  }

  async function createTaskFromMessages(roomId, { messageIds = [], title, brief, assignee, reviewer, priority, alignment, worktree, actor }) {
    const room = await store.getRoom(roomId)
    if (!room) throw new Error('群聊不存在。')
    const all = await readAllMessages(roomId)
    const picked = messageIds.length ? all.filter((m) => messageIds.includes(m.id)) : all.slice(-8)
    const excerpt = picked.map((m) => `[${m.sender?.name || '成员'}] ${m.text}`).join('\n')
    const finalBrief = [String(brief || '').trim(), excerpt ? `## 来源群聊讨论（${room.title}）\n\n${excerpt}` : ''].filter(Boolean).join('\n\n')
    const task = await store.createTask({
      title: title || `来自群聊：${room.title}`,
      brief: finalBrief,
      workspaceId: room.workspaceId,
      sourceRoomId: room.id,
      sourceMessageIds: picked.map((m) => m.id),
      assignee,
      reviewer: reviewer || actor,
      createdBy: actor,
      humanReview: true,
      priority: priority || 'normal',
      alignment: alignment || 'decision',
      worktree,
      status: 'todo',
    })
    await postTaskCard(task, `已从群聊创建任务 ${task.id}「${task.title}」`)
    return task
  }

  async function createRoomFromTask(taskId, actor) {
    const task = await store.getTask(taskId)
    if (!task) throw new Error('任务不存在。')
    if (task.sourceRoomId) {
      const existing = await store.getRoom(task.sourceRoomId)
      if (existing) return { room: existing, created: false }
    }
    const allBots = await store.listBots()
    const botIds = []
    if (task.assignee?.kind === 'bot') botIds.push(task.assignee.id)
    const orch = allBots.find((b) => b.isOrchestrator && !b.archived)
    if (orch && !botIds.includes(orch.id)) botIds.push(orch.id)
    const memberIds = [...new Set([
      ...(actor?.id ? [actor.id] : []),
      ...(task.createdBy?.kind === 'human' ? [task.createdBy.id] : []),
      ...(task.reviewer?.kind === 'human' ? [task.reviewer.id] : []),
      ...(task.watchers || []),
    ])]
    const room = await store.createRoom({
      title: `${task.id} · ${task.title}`,
      workspaceId: task.workspaceId,
      taskId: task.id,
      botIds,
      memberIds,
      createdBy: actor,
      summary: task.brief ? task.brief.slice(0, 400) : '',
    })
    await store.updateTask(task.id, { sourceRoomId: room.id })
    await postTaskCard({ ...task, sourceRoomId: room.id }, `已为任务 ${task.id}「${task.title}」拉起群聊`)
    return { room, created: true }
  }

  return {
    listMessages,
    activeProgress,
    appendMessage,
    postUserMessage,
    stopBot,
    resetBot,
    postTaskCard,
    postProactiveBotMessage,
    createTaskFromMessages,
    createRoomFromTask,
    notifyAcpTurn,
    saveMessageToWorkspaceMemory: async (roomId, msgId, { title, tags, actor } = {}) => {
      const room = await store.getRoom(roomId)
      if (!room) throw new Error('群聊不存在。')
      if (!room.workspaceId) throw new Error('该群聊未绑定工作区，无法写入工作区公共记忆。')
      const all = await readAllMessages(roomId)
      const msg = all.find((m) => m.id === msgId)
      if (!msg) throw new Error('找不到目标消息。')
      return memory.writeWorkspace(room.workspaceId, {
        title: title || msg.text.split(/\r?\n/)[0].slice(0, 60) || `群聊结论 (${room.title})`,
        content: `> 来源：群聊「${room.title}」 (${room.id}/${msg.id})\n\n${msg.text}`,
        tags: tags || ['群聊沉淀'],
        updatedBy: actor?.name || actor?.id || 'human',
        source: `${room.id}/${msg.id}`,
      })
    },
  }
}
