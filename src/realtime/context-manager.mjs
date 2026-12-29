import { planSummary } from './task-plan.mjs'
import { byPriority, priorityLabel } from './task-priority.mjs'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function safeId(value, fallback = 'item') {
  const clean = String(value || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80)
  return clean || fallback
}

/**
 * Context Manager & Artifact Store (Proposal §7 & §4.3):
 * - Separates Conversation Context, Interaction Context, Task Context, and Shared Artifacts
 *   so Fast and Slow never mutate shared in-memory objects directly.
 * - Uses CAS (`expectedVersion`) on Conversation/Interaction updates to prevent concurrent clobbering.
 * - Persists large Slow execution outputs (> `inlineLimit` chars) into Artifact Store on disk,
 *   returning lightweight `artifact_ref` objects carried in events.
 */
export function createContextManager({ store, storageDir = '', inlineLimit = 1600 } = {}) {
  const artifactsRoot = storageDir ? join(storageDir, 'artifacts') : ''
  const conversations = new Map() // conversationId -> frozen ConversationContext

  function ensureConversation(conversationId, init = {}) {
    let current = conversations.get(conversationId)
    if (!current) {
      current = Object.freeze({
        conversationId,
        kind: init.kind === 'room' ? 'room' : 'session',
        botId: init.botId || null,
        roomId: init.roomId || null,
        workspaceId: init.workspaceId || null,
        version: 1,
        activeTaskIds: Object.freeze([]),
        recentTurns: Object.freeze([]), // [{ role: 'user'|'assistant', text, at }]
        interaction: Object.freeze({
          streaming: false,
          interruptedAt: null,
          lastUserInputAt: null,
          pendingProactiveCount: 0,
        }),
        updatedAt: Date.now(),
      })
      conversations.set(conversationId, current)
    }
    return current
  }

  function getConversationSnapshot(conversationId) {
    return conversations.get(conversationId) || null
  }

  function updateConversation(conversationId, updater, { expectedVersion } = {}) {
    const prev = ensureConversation(conversationId)
    if (expectedVersion !== undefined && prev.version !== expectedVersion) {
      const err = new Error(`Conversation context version conflict: expected ${expectedVersion}, actual ${prev.version}`)
      err.code = 'CONTEXT_VERSION_CONFLICT'
      throw err
    }
    const draft = {
      ...prev,
      activeTaskIds: [...prev.activeTaskIds],
      recentTurns: [...prev.recentTurns],
      interaction: { ...prev.interaction },
    }
    const patch = typeof updater === 'function' ? updater(draft) : updater
    const merged = patch && typeof patch === 'object' ? { ...draft, ...patch } : draft
    const next = Object.freeze({
      ...merged,
      conversationId,
      version: prev.version + 1,
      activeTaskIds: Object.freeze([...new Set((merged.activeTaskIds || []).map(String).filter(Boolean))]),
      recentTurns: Object.freeze((merged.recentTurns || []).slice(-24).map((t) => Object.freeze({ ...t }))),
      interaction: Object.freeze({ ...draft.interaction, ...(merged.interaction || {}) }),
      updatedAt: Date.now(),
    })
    conversations.set(conversationId, next)
    return next
  }

  function recordTurnMessage(conversationId, role, text, route = null, at = Date.now()) {
    const clean = String(text || '').trim()
    if (!clean) return ensureConversation(conversationId)
    return updateConversation(conversationId, (draft) => {
      const source = role === 'assistant' ? Object.freeze({
        kind: 'model', provider: route?.provider || 'realtime', model: route?.model || 'coordinator',
      }) : null
      draft.recentTurns.push({ role, text: clean.slice(0, 1200), at, ...(source ? { source } : {}) })
      if (role === 'user') draft.interaction.lastUserInputAt = at
      return draft
    })
  }

  function trackConversationTask(conversationId, taskId) {
    if (!taskId) return ensureConversation(conversationId)
    return updateConversation(conversationId, (draft) => {
      if (!draft.activeTaskIds.includes(taskId)) draft.activeTaskIds.push(taskId)
      return draft
    })
  }

  async function activeTasksForConversation(conversationId, { includeRecentDone = true } = {}) {
    if (!store) return []
    const all = await store.listTasks()
    const conv = conversations.get(conversationId)
    const tracked = new Set(conv?.activeTaskIds || [])
    return all.filter((t) => {
      const match =
        t.conversationId === conversationId ||
        t.sourceSessionId === conversationId ||
        (conv?.roomId && t.sourceRoomId === conv.roomId) ||
        tracked.has(t.id)
      if (!match) return false
      if (includeRecentDone) return true
      return !['done', 'canceled'].includes(t.status)
    })
  }

  async function formatActiveTasksSnapshot(conversationId, currentTasks) {
    const tasks = currentTasks || await activeTasksForConversation(conversationId, { includeRecentDone: true })
    if (!tasks.length) return '（当前对话暂无关联任务）'
    // A burst of completed tasks must not push an unanswered question out of Fast's context.
    const rank = t => t.waitingUser ? 0 : t.status === 'in_progress' ? 1 :
      ['done','canceled'].includes(t.status) ? 3 : 2
    return tasks.slice().sort((a,b) => rank(a) - rank(b) || byPriority(a,b)).slice(0, 8).map((t) => {
      const bits = [
        `${t.id} [${t.status}] Rev#${t.taskRevision || 1}`,
        `标题：${t.title}`,
      ]
      if (t.pendingDispatch?.queueId) bits.push('已排队，等待执行名额，无需重复派发')
      else if (t.afterTask) bits.push('等待交回：' + t.afterTask.id + '，补充要求不提前启动')
      if (t.goal) bits.push('持续目标：' + t.goal.slice(0,240))
      if (t.goalReview) bits.push('上次复核：' + t.goalReview.reason)
      const plan = planSummary(t)
      if (plan) bits.push(plan)
      if (t.batchId) {
        const peers = tasks.filter(other => other.id !== t.id && other.batchId === t.batchId &&
          other.conversationId === t.conversationId)
        if (peers.length) bits.push('同一请求：' + peers.slice(0, 8).map(other => other.id).join('、'))
      }
      if (priorityLabel(t)) bits.push('优先级：' + priorityLabel(t))
      if (t.assignee?.id) bits.push(`执行方：${t.assignee.id}`)
      if (t.deliverables?.length && t.conversationId === conversationId && !conversationId.startsWith('room:')) {
        bits.push('交付文件：' + t.deliverables.slice(0, 8).map(f => f.path).join('、'))
      }
      if (t.waitingUser?.question) {
        bits.push('等待用户决策：' + t.waitingUser.question)
        if (t.waitingUser.options?.length) bits.push('可选方案：' + t.waitingUser.options.join(' / '))
      }
      if (Array.isArray(t.supplements) && t.supplements.length) {
        bits.push(`已补充约束(${t.supplements.length})：${t.supplements.slice(-2).map((s) => s.text).join('；')}`)
      }
      return '- ' + bits.join(' · ')
    }).join('\n')
  }

  // ---------------------------------------------------------------- Artifact Store

  async function putArtifact({ taskId, title = '执行产物', content = '', ext = 'md', mimeType = 'text/markdown', roundId = null, taskRevision = 1 }) {
    const text = String(content || '')
    const id = `art-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
    const safeTask = safeId(taskId || 'general', 'general')
    const fileName = `${id}.${safeId(ext, 'md')}`
    let filePath = null
    if (artifactsRoot) {
      const dir = join(artifactsRoot, safeTask)
      await mkdir(dir, { recursive: true })
      filePath = join(dir, fileName)
      await writeFile(filePath, text, 'utf8')
      const metaFile = join(dir, `${id}.meta.json`)
      await writeFile(metaFile, JSON.stringify({
        id, taskId: safeTask, title, fileName, filePath, mimeType, size: Buffer.byteLength(text, 'utf8'),
        roundId, taskRevision, createdAt: Date.now(),
      }, null, 2), 'utf8')
    }
    const ref = {
      id,
      taskId: safeTask,
      uri: `artifact://${safeTask}/${id}`,
      title,
      mimeType,
      path: filePath,
      size: Buffer.byteLength(text, 'utf8'),
      preview: text.slice(0, 360),
      roundId,
      taskRevision,
      at: Date.now(),
    }
    if (store && taskId) {
      const task = await store.getTask(taskId)
      if (task) {
        const list = Array.isArray(task.artifactRefs) ? [...task.artifactRefs, ref] : [ref]
        await store.updateTask(task.id, { artifactRefs: list }).catch(() => {})
      }
    }
    return ref
  }

  async function readArtifact(taskId, artifactId) {
    if (!artifactsRoot) return null
    const dir = join(artifactsRoot, safeId(taskId, 'general'))
    const metaFile = join(dir, `${safeId(artifactId)}.meta.json`)
    try {
      const meta = JSON.parse(await readFile(metaFile, 'utf8'))
      const content = await readFile(join(dir, meta.fileName), 'utf8')
      return { ...meta, content }
    } catch {
      return null
    }
  }

  async function externalizeIfLarge({ taskId, title, text, roundId = null, taskRevision = 1 }) {
    const raw = String(text || '').trim()
    if (raw.length <= inlineLimit || !artifactsRoot) {
      return { inlineText: raw, artifactRef: null }
    }
    const ref = await putArtifact({ taskId, title, content: raw, ext: 'md', roundId, taskRevision })
    const summary = raw.slice(0, Math.min(800, inlineLimit)) + '\n\n（执行记录已截短，全文保存在任务中。）'
    return { inlineText: summary, artifactRef: ref }
  }

  return {
    ensureConversation,
    getConversationSnapshot,
    forgetConversation: id => conversations.delete(id),
    updateConversation,
    recordTurnMessage,
    trackConversationTask,
    activeTasksForConversation,
    formatActiveTasksSnapshot,
    putArtifact,
    readArtifact,
    externalizeIfLarge,
  }
}
