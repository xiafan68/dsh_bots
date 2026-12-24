import { MEMORY_TYPES } from '../memory-document.mjs'

const DAY = 24 * 60 * 60 * 1000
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

/**
 * Memory maintenance deliberately runs outside the interactive event loop.
 * It only writes conservative, model-reviewed candidates and never exposes a
 * generated maintenance reply to the user conversation.
 */
export function createMemoryMaintenance({ memory, store, service, review = null, log = () => {} } = {}) {
  const scopes = new Map()
  const dailyRounds = new Map()
  let timer = null

  function register(kind, scope) {
    if (kind && scope) scopes.set(`${kind}:${scope}`, { kind, scope })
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

  async function observeRound({ bot, conversationId, workspaceId = null, session = null, turn = null,
    userText = '', assistantText = '', room = false } = {}) {
    if (!memory || !bot || !conversationId) return
    register('bots', bot.id)
    if (workspaceId) register('workspaces', workspaceId)
    const day = dateKey()
    if (!userText && session?.snapshotEvents) {
      const events = session.snapshotEvents()
      const current = turn == null ? events : events.filter(event => event.data?.turn === turn)
      userText = current.filter(event => event.type === 'user/message').map(event => {
        const content = event.data?.content
        return typeof content === 'string' ? content : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : ''
      }).filter(Boolean).join('\n')
    }
    const items = dailyRounds.get(day) || []
    const key = `${conversationId}:${turn ?? Date.now()}`
    if (!items.some(item => item.key === key)) items.push({ key, bot, conversationId, workspaceId, turn, userText, assistantText, room })
    dailyRounds.set(day, items)
  }

  async function reviewDailyRounds(day = dateKey()) {
    const items = dailyRounds.get(day) || []
    if (!items.length) return
    const groups = new Map()
    for (const item of items) {
      const key = `${item.bot.id}:${item.workspaceId || ''}`
      const group = groups.get(key) || []
      group.push(item)
      groups.set(key, group)
    }
    for (const group of groups.values()) await reviewGroup(group)
    dailyRounds.delete(day)
  }

  async function reviewGroup(items) {
    const first = items[0]
    const transcript = items.map((item, index) => [
      `## 轮次 ${index + 1}`,
      item.userText && `用户：${clamp(item.userText, 3500)}`,
      item.assistantText && `助手：${clamp(item.assistantText, 3500)}`,
    ].filter(Boolean).join('\n')).join('\n\n')
    if (!transcript) return
    const result = await ask(first.bot, `你是每日长期记忆整理器。只从下面这批当天已结束对话中提炼未来有指导意义的长期记忆候选。
不要记录寒暄、一次性任务细节、临时状态、未经验证的猜测、敏感信息或仅仅重复对话的话。可以记录可核实且相对稳定的 fact，也可以记录经过验证、以后能指导决策或操作的 guidance。宁缺毋滥。只返回 JSON，不要 Markdown。
自动整理只允许写入 workspace 或 bot 范围，不要生成 user 范围记忆。格式：{"entries":[{"scope":"bot|workspace","memory_type":"fact|preference|guidance|decision","title":"短标题","content":"独立可理解的简短正文","tags":["..."],"topic":"可选主题"}]}
如果没有值得记录的内容，返回 {"entries":[]}。`, transcript)
    const parsed = parseJson(result)
    const entries = Array.isArray(parsed?.entries) ? parsed.entries.slice(0, 4) : []
    for (const candidate of entries) {
      const type = MEMORY_TYPES.includes(candidate?.memory_type) ? candidate.memory_type : null
      const scope = candidate?.scope === 'workspace' ? 'workspace' : 'bot'
      const title = clamp(candidate?.title, 140)
      const content = clamp(candidate?.content, 12000)
      if (!type || !title || !content || content.length < 12) continue
      const target = scope === 'workspace' ? first.workspaceId : first.bot.id
      if (!target) continue
      const writer = scope === 'workspace' ? memory.writeWorkspace : memory.writeBot
      const input = { title, content, memoryType: type, tags: Array.isArray(candidate.tags) ? candidate.tags : [],
        topic: candidate.topic, source: `${first.conversationId}#batch`, updatedBy: `memory-maintenance(${first.bot.id})` }
      if (scope === 'workspace') await writer(target, input)
      else await writer(target, { ...input, workspaceId: first.workspaceId })
      register(scope === 'workspace' ? 'workspaces' : 'bots', target)
    }
  }

  async function compactToday(now = Date.now()) {
    const since = dayStart(now)
    await reviewDailyRounds(dateKey(now))
    for (const { kind, scope } of scopes.values()) {
      const list = kind === 'workspaces' ? memory.listWorkspace : memory.listBot
      const rows = await list(scope, kind === 'bots' ? { inWorkspace: null } : {})
      const today = rows.filter(row => Number(row.updatedAt) >= since)
      if (today.length < 2) continue
      const bot = kind === 'bots'
        ? await store?.getBot?.(scope)
        : (await store?.listBots?.() || []).find(item => !item.archived)
      if (!bot) continue
      const data = JSON.stringify(today.map(row => ({ id: row.id, revision: row.revision, memory_type: row.memoryType,
        title: row.title, content: row.content })))
      const result = await ask(bot, `你负责整理今天新增的长期记忆。只处理明显重复或直接冲突的条目，保留信息更完整且可验证的一条。不要为了压缩而丢失有用信息，也不要改写无关条目。只返回 JSON，不要 Markdown。
格式：{"updates":[{"id":"保留条目ID","title":"可选新标题","content":"可选合并正文","memory_type":"fact|guidance","remove_ids":["明确重复或被替代的ID"]}]}
没有明确重复或冲突时返回 {"updates":[]}。`, data)
      const parsed = parseJson(result)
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
      }
    }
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
  void primeScopes()

  return {
    observeRound,
    compactToday,
    register,
    reviewDailyRounds,
    dispose() {
      if (timer) clearTimeout(timer)
      timer = null
      dailyRounds.clear()
    },
  }
}
