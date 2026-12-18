import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const SAFE_SCOPE = /^[a-zA-Z0-9._-]{1,120}$/
const SAFE_ENTRY = /^[a-zA-Z0-9_-]{1,80}$/
const MAX_CONTENT_BYTES = 128 * 1024

function assertScope(scope, label) {
  const s = String(scope || '').trim()
  if (!SAFE_SCOPE.test(s) || s === '.' || s === '..') {
    throw new Error(`无效的${label}标识：${scope}`)
  }
  return s
}

function assertEntryId(id) {
  const s = String(id || '').trim()
  if (!SAFE_ENTRY.test(s)) throw new Error(`无效的记忆条目 ID：${id}`)
  return s
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return []
  return [...new Set(tags.map((t) => String(t || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 12)
}

function firstSummaryLine(content) {
  const line = String(content || '')
    .split(/\r?\n/)
    .map((s) => s.replace(/^#+\s*/, '').trim())
    .find(Boolean) || ''
  return line.length > 90 ? line.slice(0, 90) + '…' : line
}

async function writeAtomic(file, content) {
  const tmp = `${file}.${randomUUID()}.tmp`
  await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmp, file)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

export function createMemoryStore({ dir, log = () => {} }) {
  const root = dir
  const queues = new Map()

  function serialize(key, fn) {
    const prev = queues.get(key) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    queues.set(key, next)
    const cleanup = () => { if (queues.get(key) === next) queues.delete(key) }
    next.then(cleanup, cleanup)
    return next
  }

  function bucketDir(kind, scopeId) {
    const safe = assertScope(scopeId, kind === 'workspaces' ? '工作区' : 'Bot')
    return join(root, kind, safe)
  }

  async function readIndex(folder) {
    try {
      const raw = await readFile(join(folder, 'index.json'), 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed?.entries) ? parsed.entries : []
    } catch (error) {
      if (error?.code !== 'ENOENT') log('memory index unreadable', error)
      return []
    }
  }

  async function saveIndex(folder, entries) {
    await mkdir(folder, { recursive: true })
    await writeAtomic(join(folder, 'index.json'), JSON.stringify({ version: 1, entries }, null, 2))
  }

  async function listEntries(kind, scopeId) {
    const folder = bucketDir(kind, scopeId)
    const entries = await readIndex(folder)
    return [...entries].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  }

  async function readEntry(kind, scopeId, entryId) {
    const folder = bucketDir(kind, scopeId)
    const id = assertEntryId(entryId)
    const entries = await readIndex(folder)
    const meta = entries.find((e) => e.id === id)
    if (!meta) return null
    let content = ''
    try {
      content = await readFile(join(folder, `${id}.md`), 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return { ...meta, content }
  }

  async function writeEntry(kind, scopeId, input = {}) {
    const folder = bucketDir(kind, scopeId)
    const title = String(input.title || '').trim().slice(0, 140)
    const content = String(input.content || '')
    if (!title) throw new Error('记忆标题不能为空。')
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
      throw new Error('单条记忆正文超过 128 KiB 上限，请精简或拆分条目。')
    }

    return serialize(`${kind}:${scopeId}`, async () => {
      await mkdir(folder, { recursive: true })
      const entries = await readIndex(folder)
      const now = Date.now()
      const existingId = input.id ? assertEntryId(input.id) : null
      let meta = existingId ? entries.find((e) => e.id === existingId) : null
      const id = meta ? meta.id : (existingId || `mem-${randomUUID().slice(0, 8)}`)
      const record = {
        id,
        title,
        summary: firstSummaryLine(content),
        tags: input.tags !== undefined ? normalizeTags(input.tags) : (meta?.tags || []),
        ...(kind === 'bots' ? { workspaceId: input.workspaceId !== undefined ? (input.workspaceId ? String(input.workspaceId) : null) : (meta?.workspaceId || null) } : {}),
        updatedBy: input.updatedBy ? String(input.updatedBy).slice(0, 80) : (meta?.updatedBy || 'human'),
        source: input.source ? String(input.source).slice(0, 120) : (meta?.source || null),
        createdAt: meta?.createdAt || now,
        updatedAt: now,
      }
      await writeAtomic(join(folder, `${id}.md`), content)
      const next = meta
        ? entries.map((e) => (e.id === id ? record : e))
        : [...entries, record]
      await saveIndex(folder, next)
      return { ...record, content }
    })
  }

  async function deleteEntry(kind, scopeId, entryId) {
    const folder = bucketDir(kind, scopeId)
    const id = assertEntryId(entryId)
    return serialize(`${kind}:${scopeId}`, async () => {
      const entries = await readIndex(folder)
      const next = entries.filter((e) => e.id !== id)
      if (next.length === entries.length) return false
      await unlink(join(folder, `${id}.md`)).catch(() => {})
      await saveIndex(folder, next)
      return true
    })
  }

  async function workspacePrompt(workspaceId, limit = 20) {
    if (!workspaceId) return ''
    try {
      const entries = (await listEntries('workspaces', workspaceId)).slice(0, limit)
      if (!entries.length) return ''
      const lines = ['【当前工作区公共记忆索引】（所有成员与 Bot 共享；需要全文时调用 workspace_memory_read）']
      for (const e of entries) {
        const tagText = e.tags?.length ? ` [${e.tags.join(', ')}]` : ''
        lines.push(`- ${e.id} · ${e.title}${tagText}${e.summary ? ` — ${e.summary}` : ''}`)
      }
      return lines.join('\n')
    } catch {
      return ''
    }
  }

  async function botPrompt(botId, workspaceId = null, limit = 15) {
    if (!botId) return ''
    try {
      const all = await listEntries('bots', botId)
      if (!all.length) return ''
      // Rank workspace-specific entries ahead of general entries while keeping recency order.
      const sorted = [...all].sort((a, b) => {
        const aMatch = workspaceId && a.workspaceId === workspaceId ? 0 : 1
        const bMatch = workspaceId && b.workspaceId === workspaceId ? 0 : 1
        return aMatch - bMatch || (b.updatedAt || 0) - (a.updatedAt || 0)
      }).slice(0, limit)
      const lines = ['【你的专属长期记忆索引】（跨会话沉淀，仅你可见；需要全文时调用 bot_memory_read，有长期经验可调用 bot_memory_write 沉淀）']
      for (const e of sorted) {
        const scope = e.workspaceId ? ` (ws:${e.workspaceId.slice(0, 8)})` : ''
        lines.push(`- ${e.id} · ${e.title}${scope}${e.summary ? ` — ${e.summary}` : ''}`)
      }
      return lines.join('\n')
    } catch {
      return ''
    }
  }

  return {
    listWorkspace: (workspaceId) => listEntries('workspaces', workspaceId),
    readWorkspace: (workspaceId, id) => readEntry('workspaces', workspaceId, id),
    writeWorkspace: (workspaceId, input) => writeEntry('workspaces', workspaceId, input),
    deleteWorkspace: (workspaceId, id) => deleteEntry('workspaces', workspaceId, id),

    listBot: (botId) => listEntries('bots', botId),
    readBot: (botId, id) => readEntry('bots', botId, id),
    writeBot: (botId, input) => writeEntry('bots', botId, input),
    deleteBot: (botId, id) => deleteEntry('bots', botId, id),

    workspacePrompt,
    botPrompt,
  }
}
