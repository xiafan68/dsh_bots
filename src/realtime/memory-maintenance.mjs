import { MEMORY_TYPES } from '../memory-document.mjs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const DAY = 24 * 60 * 60 * 1000
const MAX_REVIEW_ROUNDS = 12
const MAX_REVIEW_CHARS = 32000
const clamp = (value, max) => String(value ?? '').trim().slice(0, max)

function parseJson(text) {
  const raw = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  try { return JSON.parse(raw) } catch { return null }
}

function dayStart(now = Date.now()) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
function dateKey(now = Date.now()) {
  const d = new Date(now)
  const pad = value => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function textContent(value) {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  return value.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text.trim()).filter(Boolean).join('\n')
}

function eventText(event) {
  const data = event?.data || {}
  return textContent(data.content) || textContent(data.message?.content)
}

function isUserMessage(event) {
  if (event?.type !== 'user/message') return false
  const kind = event?.data?.source?.kind
  return !kind || kind === 'user'
}

// DSH user/message events do not carry the UI turn number. Prefer explicit
// turn tags when present, then use the turn boundary and the last assistant
// message as a structural fallback. This keeps the original user request in
// maintenance records without copying system notices or tool receipts.
function snapshotUserText(session, turn) {
  if (typeof session?.snapshotEvents !== 'function') return ''
  let events
  try { events = session.snapshotEvents() } catch { return '' }
  if (!Array.isArray(events) || !events.length) return ''

  const tagged = turn == null ? [] : events.filter(event =>
    Number(event?.data?.turn) === Number(turn) && isUserMessage(event))
  if (tagged.length) return tagged.map(eventText).filter(Boolean).join('\n')

  let start = -1
  if (turn != null) start = events.findLastIndex(event =>
    event?.type === 'turn/start' && Number(event?.data?.turn) === Number(turn))
  const end = turn == null ? -1 : events.findLastIndex(event =>
    event?.type === 'assistant/message' && Number(event?.data?.turn) === Number(turn))
  if (start < 0 && end >= 0) {
    start = events.findLastIndex((event, index) => index < end && event?.type === 'assistant/message')
  }
  if (start >= 0) {
    const range = events.slice(start + 1, end >= 0 ? end + 1 : undefined)
    const messages = range.filter(isUserMessage).map(eventText).filter(Boolean)
    if (messages.length) return messages.join('\n')
  }

  const lastAssistant = events.findLastIndex(event => event?.type === 'assistant/message')
  const previousAssistant = lastAssistant < 0 ? -1 : events.findLastIndex((event, index) =>
    index < lastAssistant && event?.type === 'assistant/message')
  return events.slice(previousAssistant + 1, lastAssistant < 0 ? undefined : lastAssistant + 1)
    .filter(isUserMessage).map(eventText).filter(Boolean).join('\n')
}

function reviewBatches(items) {
  const batches = []
  let batch = []
  let chars = 0
  for (const item of items) {
    const size = clamp(item.userText, 3500).length + clamp(item.assistantText, 3500).length + 24
    if (batch.length && (batch.length >= MAX_REVIEW_ROUNDS || chars + size > MAX_REVIEW_CHARS)) {
      batches.push(batch)
      batch = []
      chars = 0
    }
    batch.push(item)
    chars += size
  }
  if (batch.length) batches.push(batch)
  return batches
}

/**
 * Memory maintenance deliberately runs outside the interactive event loop.
 * It only writes conservative, model-reviewed candidates and never exposes a
 * generated maintenance reply to the user conversation.
 */
export function createMemoryMaintenance({ memory, store, service, storageDir = '', review = null, currentLogicFor = null, log = () => {} } = {}) {
  const scopes = new Map()
  const dailyRounds = new Map()
  let timer = null
  let compacting = null
  const pendingFile = storageDir ? join(storageDir, 'memory-maintenance-rounds.json') : null
  let loaded = false
  let loading = null
  let persistQueue = Promise.resolve()

  function register(kind, scope) {
    if (kind && scope) scopes.set(`${kind}:${scope}`, { kind, scope })
  }

  async function loadPendingRounds() {
    if (loaded || !pendingFile) {
      loaded = true
      return
    }
    try {
      const data = JSON.parse(await readFile(pendingFile, 'utf8'))
      for (const [day, rows] of Object.entries(data || {})) {
        if (!Array.isArray(rows)) continue
        for (const row of rows) {
          const bot = await store?.getBot?.(row.botId)
          if (!bot || bot.archived || !row.conversationId) continue
          const item = { key: row.key || `${row.conversationId}:${row.turn ?? Date.now()}`, bot,
            conversationId: row.conversationId, workspaceId: row.workspaceId || null,
            turn: row.turn ?? null, userText: row.userText || '', assistantText: row.assistantText || '', room: !!row.room }
          const items = dailyRounds.get(day) || []
          if (!items.some(existing => existing.key === item.key)) items.push(item)
          dailyRounds.set(day, items)
          register('bots', bot.id)
          if (item.workspaceId) register('workspaces', item.workspaceId)
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log('memory maintenance pending rounds unreadable', error)
    }
    loaded = true
  }

  function ensureLoaded() {
    loading ||= loadPendingRounds()
    return loading
  }

  async function persistPendingRounds() {
    if (!pendingFile) return
    const data = {}
    for (const [day, items] of dailyRounds) {
      data[day] = items.map(item => ({ key: item.key, botId: item.bot.id, conversationId: item.conversationId,
        workspaceId: item.workspaceId, turn: item.turn, userText: item.userText, assistantText: item.assistantText, room: item.room }))
    }
    const body = JSON.stringify(data)
    persistQueue = persistQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(pendingFile), { recursive: true })
      const temp = pendingFile + '.tmp'
      await writeFile(temp, body, { encoding: 'utf8', flag: 'w' })
      await rename(temp, pendingFile)
    })
    return persistQueue
  }

  async function primeScopes() {
    try {
      for (const bot of await store?.listBots?.() || []) if (bot?.id) register('bots', bot.id)
      for (const workspace of await service?.listWorkspaces?.() || []) if (workspace?.id) register('workspaces', workspace.id)
    } catch (error) { log('memory maintenance scope discovery failed', error) }
  }

  async function ask(bot, systemText, data) {
    if (typeof review !== 'function' || !bot) return null
    try { return await review({ bot, systemText, data }) } catch (error) {
      log('memory maintenance review failed', error)
      return null
    }
  }

  async function currentBot(bot) {
    if (!bot?.id) return bot
    try {
      const latest = await store?.getBot?.(bot.id)
      if (latest && !latest.archived) return latest
    } catch (error) { log('memory maintenance current bot lookup failed', error) }
    return bot
  }

  async function currentLogic(bot, workspaceId = null) {
    if (typeof currentLogicFor !== 'function') return ''
    try {
      return clamp(await currentLogicFor({ bot, workspaceId }), 12000)
    } catch (error) {
      log('memory maintenance current bot logic lookup failed', error)
      return ''
    }
  }

  async function observeRound({ bot, conversationId, workspaceId = null, session = null, turn = null,
    userText = '', assistantText = '', room = false } = {}) {
    if (!memory || !bot || !conversationId) return
    await ensureLoaded()
    register('bots', bot.id)
    if (workspaceId) register('workspaces', workspaceId)
    const day = dateKey()
    if (!userText) userText = snapshotUserText(session, turn)
    const items = dailyRounds.get(day) || []
    const key = `${conversationId}:${turn ?? Date.now()}`
    if (!items.some(item => item.key === key)) items.push({ key, bot, conversationId, workspaceId, turn, userText, assistantText, room })
    dailyRounds.set(day, items)
    await persistPendingRounds()
  }

  async function reviewDailyRounds(day = dateKey(), botId = null) {
    const items = dailyRounds.get(day) || []
    const selected = botId ? items.filter(item => item.bot?.id === botId) : items
    if (!selected.length) return { rounds: 0, reviewed: 0, retained: 0, candidates: 0 }
    const groups = new Map()
    for (const item of selected) {
      const key = `${item.bot.id}:${item.workspaceId || ''}`
      const group = groups.get(key) || []
      group.push(item)
      groups.set(key, group)
    }
    let reviewed = 0
    let retained = 0
    let candidates = 0
    const selectedKeys = new Set(selected.map(item => item.key))
    const failedItems = new Set()
    for (const group of groups.values()) {
      for (const batch of reviewBatches(group)) {
        const result = await reviewGroup(batch)
        if (!result.ok) {
          retained += batch.length
          for (const item of batch) failedItems.add(item.key)
          continue
        }
        reviewed += batch.length
        candidates += result.candidates
      }
    }
    const pending = items.filter(item => !selectedKeys.has(item.key) || failedItems.has(item.key))
    if (pending.length) dailyRounds.set(day, pending)
    else dailyRounds.delete(day)
    await persistPendingRounds()
    return { rounds: selected.length, reviewed, retained, candidates }
  }

  async function reviewAllDailyRounds(botId = null) {
    const total = { rounds: 0, reviewed: 0, retained: 0, candidates: 0 }
    // A round kept from a previous date is still a valid candidate. Manual
    // organization is the recovery path for those missed daily runs.
    for (const day of [...dailyRounds.keys()].sort()) {
      const result = await reviewDailyRounds(day, botId)
      for (const key of Object.keys(total)) total[key] += Number(result[key] || 0)
    }
    return total
  }

  async function reviewGroup(items) {
    const first = items[0]
    const bot = await currentBot(first.bot)
    const transcript = items.map((item, index) => [
      `## Round ${index + 1}`,
      item.userText && `User: ${clamp(item.userText, 3500)}`,
      item.assistantText && `Assistant: ${clamp(item.assistantText, 3500)}`,
    ].filter(Boolean).join('\n')).join('\n\n')
    if (!transcript) return { ok: true, candidates: 0 }
    const logic = await currentLogic(bot, first.workspaceId)
    const systemText = [
      'You are the daily long-term memory curator. Extract only durable memories with future guidance value from these completed conversations.',
      logic && `The following is the current Bot logic generated from the latest configuration and runtime rules. It has higher priority than historical conversation.\n--- Current Bot logic ---\n${logic}\n--- End current Bot logic ---`,
      'History is evidence only. Do not turn an old Bot response or old workflow into current guidance. Keep a candidate only when it remains compatible with the current Bot logic and is reusable in the future. If applicability is unclear or history conflicts with current logic, omit it. For workspace facts, do not discard an explicit project fact solely because the Bot role changed. Apply the compatibility check most strongly to guidance, preference, decision, and Bot-scoped records.',
      'Each candidate must be independently understandable and explain why it will help later. fact needs explicit factual evidence in the conversation. preference requires an explicit user preference that may recur. guidance requires a validated result or reusable operating experience. decision requires an explicitly settled plan. Without strong evidence, do not record it.',
      'Exclude greetings, one-off task details, temporary status, unverified guesses, sensitive data, tool-call mechanics, file paths, and content that merely repeats the dialogue. Do not record a one-off delivery result as a long-term memory. Prefer no entry over a weak entry.',
      'Return JSON only, without Markdown. Automatic organization may write only workspace or bot scope, never user scope. Format: {"entries":[{"scope":"bot|workspace","memory_type":"fact|preference|guidance|decision","title":"short title","content":"short standalone content","tags":["..."],"topic":"optional topic"}]}. Return {"entries":[]} when nothing is worth keeping.',
    ].filter(Boolean).join('\n\n')
    const result = await ask(bot, systemText, transcript)
    // A missing model, empty response, or failed request must leave the round
    // queued for the next attempt.
    const parsed = parseJson(result)
    if (!parsed || typeof parsed !== 'object') return { ok: false, candidates: 0 }
    const entries = Array.isArray(parsed?.entries) ? parsed.entries.slice(0, 4) : []
    let written = 0
    for (const candidate of entries) {
      const type = MEMORY_TYPES.includes(candidate?.memory_type) ? candidate.memory_type : null
      const scope = candidate?.scope === 'workspace' ? 'workspace' : 'bot'
      const title = clamp(candidate?.title, 140)
      const content = clamp(candidate?.content, 12000)
      if (!type || !title || !content || content.length < 12) continue
      const target = scope === 'workspace' ? first.workspaceId : bot.id
      if (!target) continue
      const writer = scope === 'workspace' ? memory.writeWorkspace : memory.writeBot
      const input = { title, content, memoryType: type, tags: Array.isArray(candidate.tags) ? candidate.tags : [],
        topic: candidate.topic, source: `${first.conversationId}#batch`, updatedBy: `memory-maintenance(${bot.id})` }
      if (scope === 'workspace') await writer(target, input)
      else await writer(target, { ...input, workspaceId: first.workspaceId })
      register(scope === 'workspace' ? 'workspaces' : 'bots', target)
      written += 1
    }
    return { ok: true, candidates: written }
  }

  async function compactToday(now = Date.now(), { all = false, botId = null } = {}) {
    if (compacting) return compacting
    compacting = (async () => {
      await ensureLoaded()
      // Startup discovery is asynchronous. Await it here as well so a click
      // immediately after opening the page cannot race an empty scope map.
      await primeScopes()
      const since = dayStart(now)
      const roundResult = all ? await reviewAllDailyRounds(botId) : await reviewDailyRounds(dateKey(now), botId)
      let compacted = 0
      let inspected = 0
      let failed = 0
      for (const { kind, scope } of scopes.values()) {
        if (botId && (kind !== 'bots' || scope !== botId)) continue
        const list = kind === 'workspaces' ? memory.listWorkspace : memory.listBot
        const rows = await list(scope, kind === 'bots' ? { inWorkspace: null } : {})
        // Manual organization is an explicit recovery entry point. It must
        // also find records that were created on an earlier day. The timer
        // keeps the narrower daily window to avoid repeatedly reviewing the
        // entire memory store every night.
        const today = rows.filter(row => all || Number(row.updatedAt) >= since)
        if (today.length < 2) continue
        inspected += today.length
        const bot = kind === 'bots'
          ? await store?.getBot?.(scope)
          : (await store?.listBots?.() || []).find(item => !item.archived)
        if (!bot) continue
        const data = JSON.stringify(today.map(row => ({ id: row.id, revision: row.revision, memory_type: row.memoryType,
          title: row.title, content: row.content })))
        const logic = await currentLogic(bot, kind === 'workspaces' ? scope : bot.workspaceId)
        const systemText = [
          `You are organizing ${all ? 'existing' : 'today\'s new'} long-term memory records. Only change records that are clearly redundant or directly conflicting. Preserve the entry with more complete evidence and future guidance value.`,
          logic && `The current Bot logic below is authoritative over historical memory. Do not preserve an old workflow merely because it appears in an older record. If a record conflicts with current logic or its applicability is unclear, leave it unchanged for manual review. For workspace facts, do not remove an explicit project fact solely because the Bot role changed.\n--- Current Bot logic ---\n${logic}\n--- End current Bot logic ---`,
          'Keep fact, preference, guidance, and decision as separate types when their meanings differ. Only rewrite an entry when the merged text remains independently understandable. Do not modify unrelated records.',
          'Return JSON only, without Markdown. Format: {"updates":[{"id":"kept record id","title":"optional title","content":"optional merged content","memory_type":"fact|preference|guidance|decision","remove_ids":["clearly redundant or superseded ids"]}]}. Return {"updates":[]} when there is no clear redundancy or conflict.',
        ].filter(Boolean).join('\n\n')
        const result = await ask(bot, systemText, data)
        const parsed = parseJson(result)
        if (!parsed || typeof parsed !== 'object') {
          failed += today.length
          continue
        }
        for (const update of Array.isArray(parsed?.updates) ? parsed.updates.slice(0, 8) : []) {
          const keep = today.find(row => row.id === update.id)
          if (!keep) continue
          const removeIds = Array.isArray(update.remove_ids) ? update.remove_ids.filter(id => today.some(row => row.id === id && row.id !== keep.id)) : []
          if (update.content || update.title || update.memory_type) {
            const writer = kind === 'workspaces' ? memory.writeWorkspace : memory.writeBot
            await writer(scope, { id: keep.id, expectedRevision: keep.revision,
              title: update.title || keep.title, content: update.content || keep.content,
              memoryType: MEMORY_TYPES.includes(update.memory_type) ? update.memory_type : keep.memoryType,
              tags: keep.tags, topic: keep.topic, relations: keep.relations, workspaceId: keep.workspaceId,
              updatedBy: 'memory-maintenance:daily' })
          }
          for (const id of removeIds) await (kind === 'workspaces' ? memory.deleteWorkspace : memory.deleteBot)(scope, id)
          compacted += 1 + removeIds.length
        }
      }
      return { ...roundResult, inspected, compacted, failed }
    })()
    try { return await compacting } finally { compacting = null }
  }

  async function compactBot(botId, options = {}) {
    if (!botId) return { rounds: 0, reviewed: 0, retained: 0, candidates: 0, inspected: 0, compacted: 0, failed: 0 }
    register('bots', botId)
    return compactToday(options.now ?? Date.now(), { ...options, all: options.all !== false, botId })
  }

  function schedule() {
    const now = new Date()
    const next = new Date(now)
    next.setHours(24, 5, 0, 0)
    timer = setTimeout(async function run() {
      try { await compactToday(Date.now() - DAY) } catch (error) { log('daily memory compaction failed', error) }
      schedule()
    }, Math.max(1000, next.getTime() - now.getTime()))
    timer.unref?.()
  }
  schedule()
  void ensureLoaded().then(() => primeScopes())

  return {
    observeRound,
    compactToday,
    compactBot,
    register,
    reviewDailyRounds,
    dispose() {
      if (timer) clearTimeout(timer)
      timer = null
      dailyRounds.clear()
    },
  }
}
