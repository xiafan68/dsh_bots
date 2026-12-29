import { normalizeFastBudget } from './realtime/fast-budget.mjs'
import { normalizeAdaptive } from './realtime/adaptive-config.mjs'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { extraIds } from './workspaces.mjs'
import { selectedSkills } from './bot-skills.mjs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const TASK_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked', 'canceled']
export const ALIGNMENTS = {
  decision: '关键决定前确认，其他步骤自行推进',
  stage: '阶段性汇报，等我确认方向后再进入下一阶段',
  exception: '仅遇到异常或需要授权时提醒我',
  delivery: '按已确认的目标推进，交付时请我验收',
  explore: '先独立探索不同方案，汇报证据与分歧，不自行实施',
}

export function delegationGuide(task) {
  const alignment = ALIGNMENTS[task.alignment] || ALIGNMENTS.decision
  return ['协作约定：' + alignment + '。需要用户决定时，说明问题、选项和建议，按任务板协议报告受阻。此约定不替代权限审批。',
    task.feedback && '用户本轮补充：' + task.feedback].filter(Boolean).join('\n')
}

export const TASK_PERMISSIONS = ['danger-full-access', 'workspace-write', 'inherit']
const PRIORITIES = ['low', 'normal', 'high', 'urgent']

const DEFAULT_DB = () => ({
  version: 1,
  seq: { task: 0, bot: 0, round: 0, comment: 0, room: 0 },
  members: [],
  bots: [],
  tasks: [],
  rounds: [],
  rooms: [],
  bindings: [],
  notifications: [],
  settings: { defaultWorkspaceId: null, taskPermission: 'danger-full-access' },
})

function roomIdOf(n) {
  return `room-${String(n).padStart(3, '0')}`
}

export function normalizeActor(value) {
  if (!value) return null
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s) return null
    return { kind: 'human', id: s, name: s === 'human' || s === 'me' ? '我' : s }
  }
  if (typeof value === 'object') {
    const kind = value.kind === 'bot' ? 'bot' : value.kind === 'system' ? 'system' : 'human'
    const id = String(value.id || (kind === 'human' ? 'local' : '')).trim()
    if (!id) return null
    const name = String(value.name || (id === 'local' || id === 'me' ? '我' : id)).trim().slice(0, 80)
    return { kind, id, name }
  }
  return null
}

export function normalizeWorktree(value) {
  if (!value || typeof value !== 'object') return null
  const enabled = Boolean(value.enabled)
  const path = typeof value.path === 'string' && value.path.trim() ? value.path.trim() : null
  const branch = typeof value.branch === 'string' && value.branch.trim() ? value.branch.trim() : null
  const baseBranch = typeof value.baseBranch === 'string' && value.baseBranch.trim() ? value.baseBranch.trim() : null
  if (!enabled && !path && !branch) return null
  return { enabled, path, branch, baseBranch }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function nextSeq(db, key) {
  db.seq[key] = (db.seq[key] || 0) + 1
  return db.seq[key]
}

function taskIdOf(n) {
  return `T-${String(n).padStart(4, '0')}`
}

function botIdOf(n) {
  return `bot-${String(n).padStart(3, '0')}`
}

function roundIdOf(n) {
  return `round-${n}`
}

function appendTask(db, input) {
  const now = Date.now()
  const n = nextSeq(db, 'task')
  const createdBy = normalizeActor(input.createdBy)
  const reviewer = input.reviewer !== undefined
    ? normalizeActor(input.reviewer)
    : (createdBy && createdBy.kind === 'human' ? createdBy : null)
  const watchers = [...new Set([
    ...(Array.isArray(input.watchers) ? input.watchers.map(String).filter(Boolean) : []),
    ...(createdBy?.kind === 'human' ? [createdBy.id] : []),
    ...(reviewer?.kind === 'human' ? [reviewer.id] : []),
  ])]
  const task = {
    id: taskIdOf(n),
    title: String(input.title || '').trim() || '未命名任务',
    brief: String(input.brief || ''),
    humanReview: input.humanReview === true,
    alignment: Object.hasOwn(ALIGNMENTS, input.alignment) ? input.alignment : 'decision',
    // A reference for navigation only. Never attach a bot persona to this session.
    sourceSessionId: typeof input.sourceSessionId === 'string' ? input.sourceSessionId.trim().slice(0, 256) || null : null,
    sourceRoomId: typeof input.sourceRoomId === 'string' ? input.sourceRoomId.trim().slice(0, 128) || null : null,
    sourceMessageIds: Array.isArray(input.sourceMessageIds) ? input.sourceMessageIds.map(String).filter(Boolean).slice(0, 50) : [],
    createdBy,
    reviewer,
    watchers,
    worktree: normalizeWorktree(input.worktree),
    status: TASK_STATUSES.includes(input.status) ? input.status : 'backlog',
    assignee: normalizeAssignee(input.assignee),
    agentRequired: input.agentRequired !== false,
    priority: PRIORITIES.includes(input.priority) ? input.priority : 'normal',
    // How the orchestrator learns about this task's round ending:
    // null = follow the global default (silent on hand-off, visible on trouble).
    notify: ['silent', 'visible'].includes(input.notify) ? input.notify : null,
    additionalWorkspaceIds: extraIds(input.additionalWorkspaceIds ?? [], input.workspaceId),
    labels: Array.isArray(input.labels) ? input.labels.map(String) : [],
    workspaceId: input.workspaceId || null,
    conversationId: typeof input.conversationId === 'string' ? input.conversationId.trim().slice(0, 256) || null : null,
    ...(input.afterTask && {afterTask:clone(input.afterTask), previousTaskId:input.afterTask.id}),
    ...(input.goal && input.conversationId && !input.sourceRoomId && !input.batchId &&
      typeof input.goal === 'string' ? { goal:input.goal.slice(0,4000) } : {}),
    ...(typeof input.batchId === 'string' && input.batchId && input.conversationId
      ? { batchId: input.batchId.slice(0, 64) } : {}),
    taskRevision: Number.isInteger(input.taskRevision) && input.taskRevision >= 1 ? input.taskRevision : 1,
    contextVersion: Number.isInteger(input.contextVersion) && input.contextVersion >= 1 ? input.contextVersion : 1,
    supplements: Array.isArray(input.supplements) ? clone(input.supplements) : [],
    artifactRefs: Array.isArray(input.artifactRefs) ? clone(input.artifactRefs) : [],
    waitingUser: input.waitingUser && typeof input.waitingUser === 'object' ? clone(input.waitingUser) : null,
    sessionId: input.sessionId || null,
    activeRoundId: null,
    acpRunId: null,
    result: null,
    comments: [],
    createdAt: now,
    updatedAt: now,
  }
  db.tasks.push(task)
  return task
}

// A follow-up belongs to one execution, never to whatever runs on the
// same card later. Close all affected waits in the same board transaction.
function settleFollowing(db, task, roundId, canFollow = false) {
  const following = []
  // Planned cards are appended in dependency order. An unstarted item
  // has no round yet, so a failed branch can be closed in the same pass.
  const blocked = new Set()
  for (const next of db.tasks) {
    const ref = next.afterTask
    if (!ref || next.status !== 'todo') continue
    const direct = ref.id===task.id && ref.roundId===(roundId || null)
    if (!direct && !blocked.has(ref.id)) continue
    const ready = Boolean(direct && canFollow && task.taskRevision === ref.revision)
    if (!ready) {
      blocked.add(next.id)
      delete next.afterTask
      if (next.pendingDispatch?.queueId) delete next.pendingDispatch
      next.status = 'blocked'
      next.result = task.id + ' 未按原计划交回可用结果，后续任务尚未启动，请确认是否继续。'
      next.updatedAt = Math.max(Date.now(), next.updatedAt + 1)
    }
    following.push({id:next.id,ready})
  }
  return following
}

/**
 * Tiny domain store: one JSON document, atomic replace, serialized writes.
 * Everything the tools and the BFF need lives behind this object.
 */
export class BotsStore {
  constructor({ dir, log }) {
    this.dir = dir
    this.file = join(dir, 'db.json')
    this.log = log || (() => {})
    this.db = null
    this.loading = null
    this.queue = Promise.resolve()
    this.listeners = new Set()
  }

  onChange(listener) {
    if (typeof listener !== 'function') return () => {}
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  notifyChange(info) {
    for (const listener of [...this.listeners]) {
      try { listener(info) } catch { /* ignore */ }
    }
  }

  async fileStamp() {
    try {
      const info = await stat(this.file)
      return `${info.mtimeMs}:${info.size}`
    } catch {
      return 'missing'
    }
  }

  // Two hosts (the desktop app and a CLI instance) can point at the same
  // storage directory, so the in-memory copy is only trusted while the file on
  // disk is unchanged. Reloading on mtime/size change keeps the second host
  // from silently serving — and then overwriting with — a stale snapshot.
  async load() {
    if (this.loading) return this.loading
    const stamp = await this.fileStamp()
    if (this.db && this.stamp === stamp) return this.db
    this.loading = (async () => {
      await mkdir(this.dir, { recursive: true })
      try {
        const raw = await readFile(this.file, 'utf8')
        const parsed = JSON.parse(raw)
        this.db = { ...DEFAULT_DB(), ...parsed, seq: { ...DEFAULT_DB().seq, ...(parsed.seq || {}) }, settings: { ...DEFAULT_DB().settings, ...(parsed.settings || {}) } }
        for (const key of ['members', 'bots', 'tasks', 'rounds', 'rooms', 'bindings', 'notifications']) {
          if (!Array.isArray(this.db[key])) this.db[key] = []
        }
        for (const bot of this.db.bots) {
          const adaptive = bot?.runtime?.adaptive
          if (bot?.runtime?.kind === 'realtime' && adaptive?.turnMode === 'coding') {
            adaptive.turnMode = 'native'
            delete adaptive.codingLazy
          }
        }
      } catch (error) {
        if (error && error.code !== 'ENOENT') this.log('bots store: unreadable db, starting fresh', error)
        if (!this.db) this.db = DEFAULT_DB()
      }
      this.stamp = stamp
      this.loading = null
      return this.db
    })()
    return this.loading
  }

  async persist(db) {
    const tmp = this.file + '.' + randomUUID() + '.tmp'
    await writeFile(tmp, JSON.stringify(db, null, 2), { flag: 'wx', mode: 0o600 })
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(tmp, this.file)
          break
        } catch (error) {
          // Windows readers can transiently hold a handle without FILE_SHARE_DELETE.
          if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
          await delay(15 * 2 ** attempt)
        }
      }
    } finally { await unlink(tmp).catch(() => {}) }
    this.stamp = await this.fileStamp()
  }

  async read(fn) {
    await this.queue
    await this.load()
    return fn(this.db)
  }

  // Synchronous peek for prompt-time callbacks (system-prompt variables run on
  // every assembly and cannot await). The in-memory db is authoritative once
  // load() has completed, which happens before the first bot session exists.
  peek(fn) {
    return fn(this.db || DEFAULT_DB())
  }

  async write(fn, { refreshTaskControls = false } = {}) {
    const run = async () => {
      const db = structuredClone(await this.load())
      const result = fn(db)
      await this.persist(db)
      this.db = db
      this.notifyChange({ at: Date.now(), refreshTaskControls })
      return result
    }
    const operation = this.queue.then(run)
    this.queue = operation.catch(() => {})
    return operation
  }

  async taskPermission() {
    return this.read(({settings}) => TASK_PERMISSIONS.includes(settings.taskPermission) ? settings.taskPermission : 'inherit')
  }

  async setTaskPermission(preset) {
    if (!TASK_PERMISSIONS.includes(preset)) throw new Error('不支持的任务权限。')
    return this.write(db => (db.settings.taskPermission = preset), { refreshTaskControls:true })
  }

  // ---------------------------------------------------------------- members

  async listMembers() {
    return this.read((db) => clone(db.members).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0)))
  }

  async touchMember(input) {
    const actor = normalizeActor(input)
    if (!actor || actor.kind !== 'human') return null
    const existing = this.peek((db) => db.members.find((m) => m.id === actor.id))
    const now = Date.now()
    if (existing && existing.name === actor.name && now - (existing.lastSeenAt || 0) < 60_000) {
      return clone(existing)
    }
    return this.write((db) => {
      const hit = db.members.find((m) => m.id === actor.id)
      if (hit) {
        hit.name = actor.name
        hit.lastSeenAt = now
        return clone(hit)
      }
      const member = { id: actor.id, name: actor.name, createdAt: now, lastSeenAt: now }
      db.members.push(member)
      return clone(member)
    })
  }

  // ---------------------------------------------------------------- bots

  async listBots() {
    return this.read((db) => clone(db.bots).sort((a, b) => Number(a.isOrchestrator ? 0 : 1) - Number(b.isOrchestrator ? 0 : 1) || a.createdAt - b.createdAt))
  }

  async getBot(id) {
    return this.read((db) => {
      const bot = db.bots.find((item) => item.id === id)
      return bot ? clone(bot) : null
    })
  }

  async findBotBySession(sessionId) {
    if (!sessionId) return null
    return this.read((db) => {
      const direct = db.bots.find((item) => item.sessionId === sessionId)
      if (direct) return clone(direct)
      const binding = db.bindings.find((item) => item.sessionId === sessionId && item.botId)
      if (!binding) return null
      const bound = db.bots.find((item) => item.id === binding.botId)
      return bound ? clone(bound) : null
    })
  }

  async createBot(input) {
    return this.write((db) => {
      const now = Date.now()
      const bot = {
        id: botIdOf(nextSeq(db, 'bot')),
        name: String(input.name || '').trim() || '未命名 Bot',
        icon: String(input.icon || 'bot'),
        systemPrompt: String(input.systemPrompt || ''),
        botSkills: selectedSkills(input.botSkills),
        skills: Array.isArray(input.skills) ? input.skills.map(String) : [],
        isOrchestrator: Boolean(input.isOrchestrator),
        chatWorkspaceId: input.chatWorkspaceId || null,
        workspaceId: input.workspaceId || null,
        conversationId: typeof input.conversationId === 'string' ? input.conversationId.trim().slice(0, 256) || null : null,
        taskRevision: Number.isInteger(input.taskRevision) && input.taskRevision >= 1 ? input.taskRevision : 1,
        contextVersion: Number.isInteger(input.contextVersion) && input.contextVersion >= 1 ? input.contextVersion : 1,
        supplements: Array.isArray(input.supplements) ? clone(input.supplements) : [],
        artifactRefs: Array.isArray(input.artifactRefs) ? clone(input.artifactRefs) : [],
        waitingUser: input.waitingUser && typeof input.waitingUser === 'object' ? clone(input.waitingUser) : null,
        sessionId: input.sessionId || null,
        runtime: normalizeRuntime(input.runtime),
        archived: false,
        createdAt: now,
        updatedAt: now,
      }
      if (bot.isOrchestrator) {
        for (const other of db.bots) other.isOrchestrator = false
      }
      db.bots.push(bot)
      return clone(bot)
    })
  }

  async updateBot(id, patch) {
    return this.write((db) => {
      const bot = db.bots.find((item) => item.id === id)
      if (!bot) return null
      if (patch.isOrchestrator === true) {
        for (const other of db.bots) other.isOrchestrator = other.id === id
      }
      for (const key of ['name', 'icon', 'systemPrompt', 'sessionId', 'workspaceId']) {
        if (patch[key] !== undefined) bot[key] = patch[key]
      }
      if (patch.botSkills !== undefined) bot.botSkills = selectedSkills(patch.botSkills)
      if (patch.chatWorkspaceId !== undefined) bot.chatWorkspaceId = patch.chatWorkspaceId || null
      if (patch.skills !== undefined) bot.skills = Array.isArray(patch.skills) ? patch.skills.map(String) : []
      if (patch.runtime !== undefined) {
        const next = normalizeRuntime(patch.runtime)
        // The live Fast agent reads settings on every beat. Changing its budget
        // or handoff mode must not detach an existing private conversation.
        const sameRealtime = next?.kind === 'realtime' && bot.runtime?.kind === 'realtime'
        if (!sameRealtime && JSON.stringify(next) !== JSON.stringify(bot.runtime)) bot.sessionId = null
        bot.runtime = next
      }
      if (patch.isOrchestrator !== undefined) bot.isOrchestrator = Boolean(patch.isOrchestrator)
      if (patch.archived !== undefined) bot.archived = Boolean(patch.archived)
      bot.updatedAt = Date.now()
      return clone(bot)
    })
  }

  async deleteBot(id) {
    return this.write((db) => {
      const index = db.bots.findIndex((item) => item.id === id)
      if (index < 0) return false
      db.bots.splice(index, 1)
      db.bindings = db.bindings.filter((item) => item.acp || item.botId !== id)
      for (const task of db.tasks) {
        if (task.assignee && task.assignee.kind === 'bot' && task.assignee.id === id) task.assignee = null
      }
      return true
    })
  }

  // ---------------------------------------------------------------- tasks

  async listTasks() {
    return this.read((db) => clone(db.tasks).sort((a, b) => b.updatedAt - a.updatedAt))
  }

  async getTask(id) {
    return this.read((db) => {
      const task = db.tasks.find((item) => item.id === id || item.id === String(id).toUpperCase())
      return task ? clone(task) : null
    })
  }

  async createPersonalTask({request,title,sourceSessionId,workspaceId}, current) {
    const original = (request.week ? '下周（' + request.week + '）\n' : '') + request.text
    const brief = request.details && request.details!==request.text
      ? request.details + '\n\n用户原话：\n' + original : original
    return this.write(db => {
      if (!current?.()) return null
      const existing = db.tasks.find(t=>t.sourceSessionId===sourceSessionId && t.workspaceId===workspaceId &&
        t.assignee?.kind==='human' && t.assignee.id==='me' && t.status==='todo' &&
        (!request.multiple || t.title===title) &&
        (t.brief===brief || (t.personalRequestText ?? t.brief)===original ||
          request.messageId && t.sourceMessageIds?.includes(request.messageId)))
      if (existing) return {task:clone(existing),created:false}
      const task = appendTask(db,{title,brief,workspaceId,sourceSessionId,
        sourceMessageIds:request.messageId ? [request.messageId] : [],
        status:'todo',assignee:'me',createdBy:{kind:'human',id:'local',name:'我'},humanReview:true})
      if (brief!==original) task.personalRequestText = original
      return {task:clone(task),created:true}
    })
  }

  async createTask(input, { current } = {}) {
    return this.write((db) => {
      if (current && !current()) return null
      if (input.afterTask) {
        const ref = input.afterTask
        const parent = db.tasks.find(t=>t.id===ref.id)
        if (!parent || !input.conversationId || input.sourceRoomId || parent.sourceRoomId ||
            parent.conversationId!==input.conversationId || parent.createdBy?.id!==input.createdBy?.id ||
            !ref.roundId || parent.activeRoundId!==ref.roundId || parent.taskRevision!==ref.revision ||
            parent.status!=='in_progress' || parent.workspaceId!==input.workspaceId)
          throw new Error('前一项任务已变化或工作区不一致，未安排后续任务。')
        const same = db.tasks.find(t=>t.afterTask?.roundId===ref.roundId && t.brief===input.brief && t.status==='todo')
        if (same) return clone(same)
      }
      const task = appendTask(db,input)
      return clone(task)
    }, {refreshTaskControls:Boolean(input.afterTask)})
  }

  // Insert all cards in one transaction before starting any worker. Slots
  // refer only to earlier cards in this plan, never an arbitrary task ID.
  async createTaskPlan({plan, conversationId, workspaceId, bot, current}) {
    return this.write(db=>{
      if (!current() || !conversationId || conversationId.startsWith('room:')) throw new Error('对话已变化。')
      const batchId = randomUUID()
      const tasks = []
      for (const job of plan) {
        const owner = db.bots.find(b=>b.id===job.assignee_bot_id && !b.archived)
        if (!owner || owner.runtime?.kind==='acp') throw new Error('执行方已停用或不支持接续。')
        const parent = tasks[job.after-1]
        if (job.after && !parent) throw new Error('前置任务无效。')
        tasks.push(appendTask(db,{
          title:job.brief.split('\n共同要求：')[0].slice(0,56), brief:job.brief,
          assignee:{kind:'bot',id:owner.id}, createdBy:{kind:'bot',id:bot.id,name:bot.name},
          workspaceId, conversationId, sourceSessionId:conversationId, batchId, status:'todo',
          afterTask:parent && {id:parent.id,revision:parent.taskRevision,roundId:null},
        }))
      }
      return clone(tasks)
    },{refreshTaskControls:true})
  }

  async updateTask(id, patch) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === id)
      if (!task) return null
      if (patch.expectedUpdatedAt !== undefined && patch.expectedUpdatedAt !== task.updatedAt) {
        throw new Error('任务刚刚更新，请重新打开后再修改。')
      }
      if (patch.additionalWorkspaceIds !== undefined || patch.workspaceId !== undefined) {
        task.additionalWorkspaceIds = extraIds(patch.additionalWorkspaceIds ?? task.additionalWorkspaceIds ?? [],
          patch.workspaceId === undefined ? task.workspaceId : patch.workspaceId)
      }
      if (task.afterTask && (['title','brief','workspaceId','conversationId','taskRevision','sourceRoomId','worktree','additionalWorkspaceIds'].some(
          key=>patch[key]!==undefined && patch[key]!==task[key]) ||
          (patch.assignee!==undefined && patch.assignee?.id!==task.assignee?.id)))
        throw new Error('正在等待前一项交回，请用补充要求调整，或取消后重新安排。')
      const changedGoal = ['title','brief','workspaceId','taskRevision','conversationId'].some(key =>
        patch[key] !== undefined && patch[key] !== task[key])
      if (task.pendingDispatch?.queueId && (changedGoal || (patch.status && patch.status !== 'todo') ||
          (patch.assignee !== undefined && normalizeAssignee(patch.assignee)?.id !== task.assignee?.id))) {
        delete task.pendingDispatch
      }
      if (changedGoal || ['canceled','blocked'].includes(patch.status) || patch.activeRoundId === null)
        settleFollowing(db, task, task.activeRoundId || task.deliveryRoundId)
      if (task.goal && changedGoal) {
        delete task.goal
        delete task.goalReview
      }
      if (task.plan && ['title','brief','taskRevision','contextVersion','sessionId','workspaceId','activeRoundId'].some(key =>
        patch[key] !== undefined && patch[key] !== task[key])) delete task.plan
      if (Object.hasOwn(ALIGNMENTS, patch.alignment)) task.alignment = patch.alignment
      for (const key of ['title', 'brief', 'workspaceId', 'sessionId', 'result', 'acpRunId', 'conversationId', 'waitingUser']) {
        if (patch[key] !== undefined) task[key] = patch[key]
      }
      if (patch.artifactRefs !== undefined && Array.isArray(patch.artifactRefs)) {
        task.artifactRefs = clone(patch.artifactRefs)
      }
      if (patch.supplements !== undefined && Array.isArray(patch.supplements)) {
        task.supplements = clone(patch.supplements)
      }
      if (patch.taskRevision !== undefined && Number.isInteger(patch.taskRevision) && patch.taskRevision >= 1) {
        task.taskRevision = patch.taskRevision
      }
      if (patch.contextVersion !== undefined && Number.isInteger(patch.contextVersion) && patch.contextVersion >= 1) {
        task.contextVersion = patch.contextVersion
      }
      if (patch.status !== undefined) {
        if (!TASK_STATUSES.includes(patch.status)) throw new Error(`unknown status: ${patch.status}`)
        if (task.afterTask && patch.status!=='todo') {
          if (!['blocked','canceled'].includes(patch.status)) throw new Error('正在等待前一项交回。')
          delete task.afterTask
        }
        task.status = patch.status
      }
      if (patch.priority !== undefined) {
        if (!PRIORITIES.includes(patch.priority)) throw new Error(`unknown priority: ${patch.priority}`)
        task.priority = patch.priority
      }
      if (patch.notify !== undefined) task.notify = ['silent', 'visible'].includes(patch.notify) ? patch.notify : null
      if (patch.assignee !== undefined) task.assignee = normalizeAssignee(patch.assignee)
      if (patch.reviewer !== undefined) {
        task.reviewer = normalizeActor(patch.reviewer)
        if (task.reviewer?.kind === 'human') {
          const set = new Set(Array.isArray(task.watchers) ? task.watchers : [])
          set.add(task.reviewer.id)
          task.watchers = [...set]
        }
      }
      if (patch.watchers !== undefined) task.watchers = [...new Set((Array.isArray(patch.watchers) ? patch.watchers : []).map(String).filter(Boolean))]
      if (patch.sourceRoomId !== undefined) task.sourceRoomId = typeof patch.sourceRoomId === 'string' && patch.sourceRoomId.trim() ? patch.sourceRoomId.trim() : null
      if (patch.worktree !== undefined) task.worktree = normalizeWorktree(patch.worktree)
      if (patch.agentRequired !== undefined) task.agentRequired = Boolean(patch.agentRequired)
      if (patch.labels !== undefined) task.labels = Array.isArray(patch.labels) ? patch.labels.map(String) : []
      if (patch.activeRoundId !== undefined) task.activeRoundId = patch.activeRoundId
      task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
      return clone(task)
    }, { refreshTaskControls:patch.priority !== undefined || patch.status === 'canceled' || patch.status === 'blocked' })
  }

  async addComment(id, author, text, actorInfo, {current,expectedUpdatedAt} = {}) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === id)
      if (!task || (current && !current()) || (expectedUpdatedAt!=null && task.updatedAt!==expectedUpdatedAt)) return null
      const actor = actorInfo ? normalizeActor(actorInfo) : null
      const comment = {
        id: `c${nextSeq(db, 'comment')}`,
        author: String(author || (actor?.kind === 'human' ? 'human' : actor?.id) || 'human'),
        ...(actor ? { authorId: actor.id, authorName: actor.name, authorKind: actor.kind } : {}),
        text: String(text || ''),
        at: Date.now(),
      }
      if (actor?.kind === 'human') {
        const set = new Set(Array.isArray(task.watchers) ? task.watchers : [])
        set.add(actor.id)
        task.watchers = [...set]
      }
      task.comments.push(comment)
      task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
      return clone(comment)
    })
  }

  async askTaskQuestion(id, { question, options, roundId, revision, author }) {
    return this.write(db => {
      const task = db.tasks.find(t => t.id === id)
      if (!task || !roundId || task.activeRoundId !== roundId || task.status !== 'in_progress' ||
          (task.taskRevision || 1) !== revision) return null
      const previous = task.waitingUser
      if (previous?.roundId === roundId && previous.question === question &&
          JSON.stringify(previous.options) === JSON.stringify(options)) return { duplicate:true }
      const at = Math.max(Date.now(), task.updatedAt + 1)
      task.waitingUser = { id:randomUUID(), question, options:[...options], roundId, taskRevision:revision, at }
      task.comments.push({ id:'c' + nextSeq(db,'comment'), author:author || 'worker', at,
        text:'【请求用户确认】' + question + (options.length ? '\n可选项：' + options.join(' / ') : '') })
      task.updatedAt = at
      return clone(task.waitingUser)
    })
  }

  // The step list is a projection, not a user edit. Updating it must not
  // invalidate an open approval, choice or editor's expectedUpdatedAt.
  async recordTaskPlan(id, { roundId, sessionId, revision, contextVersion, seq, steps }) {
    return this.write(db => {
      const task = db.tasks.find(t => t.id === id)
      const round = db.rounds.find(r => r.id === roundId)
      if (!round || seq < round.startSeq || round.taskRevision !== revision ||
          !task || task.status !== 'in_progress' || task.waitingUser || task.activeRoundId !== roundId ||
          task.sessionId !== sessionId || task.taskRevision !== revision || task.contextVersion !== contextVersion ||
          (task.plan && task.plan.seq >= seq)) return null
      if (steps.length) task.plan = { roundId, seq, steps: clone(steps) }
      else delete task.plan
      return clone(task)
    }, { refreshTaskControls:true })
  }

  async addTaskSupplement(id, { text, actor, expectedUpdatedAt } = {}) {
    const clean = String(text || '').trim()
    if (!clean) return null
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === id)
      if (!task) return null
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== task.updatedAt) {
        throw new Error('任务刚刚更新，请查看最新进度后再补充。')
      }
      const now = Math.max(Date.now(), task.updatedAt + 1)
      const revision = task.taskRevision || 1
      delete task.plan
      task.contextVersion = (task.contextVersion || 1) + 1
      if (!Array.isArray(task.supplements)) task.supplements = []
      const supplement = {
        id: `sup-${task.contextVersion}`,
        text: clean,
        revision,
        contextVersion: task.contextVersion,
        at: now,
      }
      task.supplements.push(supplement)
      const wasWaiting = Boolean(task.waitingUser)
      if (task.waitingUser) task.waitingUser = null
      if (wasWaiting && task.status === 'blocked') task.status = 'todo'
      const normActor = actor ? normalizeActor(actor) : null
      task.comments.push({
        id: `c${nextSeq(db, 'comment')}`,
        author: normActor?.kind === 'bot' ? normActor.id : 'human',
        ...(normActor ? { authorId: normActor.id, authorName: normActor.name, authorKind: normActor.kind } : {}),
        text: `${wasWaiting ? '【回答补充】' : '【增量补充】'}${clean}`,
        at: now,
      })
      task.updatedAt = now
      return { task: clone(task), supplement: clone(supplement), wasWaiting }
    }, {refreshTaskControls:true})
  }

  async reviseTask(id, { title, brief, note, clearSupplements = false, actor, expectedUpdatedAt } = {}) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === id)
      if (!task || (expectedUpdatedAt !== undefined && task.updatedAt !== expectedUpdatedAt)) return null
      const now = Math.max(Date.now(), task.updatedAt + 1)
      if (task.afterTask) throw new Error('正在等待前一项交回，请用补充要求调整。')
      const previousRevision = task.taskRevision || 1
      const previousRoundId = task.activeRoundId || null
      settleFollowing(db,task,previousRoundId || task.deliveryRoundId)
      task.taskRevision = previousRevision + 1
      if (task.pendingDispatch?.queueId) delete task.pendingDispatch
      delete task.goal
      delete task.goalReview
      delete task.plan
      task.contextVersion = (task.contextVersion || 1) + 1
      if (typeof title === 'string' && title.trim()) task.title = title.trim()
      if (typeof brief === 'string' && brief.trim()) task.brief = brief.trim()
      if (typeof note === 'string' && note.trim()) task.feedback = note.trim()
      if (clearSupplements) task.supplements = []
      task.waitingUser = null
      task.result = null
      task.deliverables = []
      task.deliveryRoundId = null
      const normActor = actor ? normalizeActor(actor) : null
      const summary = String(note || brief || title || '更新任务目标').trim()
      task.comments.push({
        id: `c${nextSeq(db, 'comment')}`,
        author: normActor?.kind === 'bot' ? normActor.id : 'human',
        ...(normActor ? { authorId: normActor.id, authorName: normActor.name, authorKind: normActor.kind } : {}),
        text: `【目标变更 · Rev ${task.taskRevision}】${summary}`,
        at: now,
      })
      task.updatedAt = now
      return { task: clone(task), previousRevision, previousRoundId }
    })
  }

  // ---------------------------------------------------------------- rounds

  async startRound({ taskId, queueId, botId, sessionId, startSeq, runtimeType = 'dsh', afterRoundId }) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === taskId)
      if (!task) return null
      if (['canceled','done'].includes(task.status)) return null
      if (queueId !== task.pendingDispatch?.queueId || task.activeRoundId) return null
      if (afterRoundId || task.afterTask) {
        const ref = task.afterTask
        const parent = db.tasks.find(t=>t.id===ref?.id)
        if (!afterRoundId || !ref || ref.roundId!==afterRoundId || task.status!=='todo' || task.assignee?.id!==botId ||
            !parent || parent.deliveryRoundId!==afterRoundId || parent.taskRevision!==ref.revision ||
            parent.conversationId!==task.conversationId || parent.workspaceId!==task.workspaceId ||
            !['in_review','done'].includes(parent.status) || parent.goalReview?.decision==='manual')
          return null
        delete task.afterTask
      }
      if (queueId) delete task.pendingDispatch
      const round = {
        id: roundIdOf(nextSeq(db, 'round')),
        ...(Number.isSafeInteger(startSeq) ? { startSeq } : {}),
        taskId,
        taskRevision: task.taskRevision || 1,
        runtimeType: runtimeType === 'acp' ? 'acp' : 'dsh',
        botId,
        sessionId,
        status: 'running',
        startedAt: Date.now(),
        endedAt: null,
        note: '',
      }
      db.rounds.push(round)
      if (task.batchId) for (const next of db.tasks) {
        const ref = next.afterTask
        if (next.batchId===task.batchId && ref?.id===task.id && ref.revision===task.taskRevision && !ref.roundId)
          ref.roundId = round.id
      }
      delete task.goalReview
      delete task.plan
      task.result = null
      task.deliverables = []
      task.deliveryRoundId = null
      task.waitingUser = null
      // The dispatcher holds a snapshot of the answer for this round.
      task.feedback = ''
      task.sessionId = sessionId
      const binding = db.bindings.find(entry => entry.sessionId === sessionId)
      if (binding?.acp) binding.dispatched = true
      task.acpRunId = null
      task.activeRoundId = round.id
      task.status = 'in_progress'
      task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
      return clone(round)
    }, {refreshTaskControls:Boolean(afterRoundId)})
  }

  // Same-task retries wait for their own round. Capacity waiters share a
  // persistent FIFO and keep their identity until startRound commits.
  async queueDispatch(taskId, info = {}) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === taskId)
      if (!task) return null
      if (info.capacity) {
        if (task.activeRoundId || task.updatedAt !== info.expectedUpdatedAt) return null
        task.pendingDispatch = { at: Date.now(), queueId: nextSeq(db,'dispatch'),
          byBotId:info.byBotId, afterRoundId:info.afterRoundId, resuming:info.resuming }
        task.status = 'todo'
      } else {
        if (!task.activeRoundId) return null
        task.pendingDispatch = { at: Date.now(), botId: info.botId || null }
      }
      task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
      return task.pendingDispatch
    })
  }

  async takePendingDispatch(taskId) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === taskId)
      if (!task || !task.pendingDispatch || task.pendingDispatch.queueId) return null
      const pending = task.pendingDispatch
      delete task.pendingDispatch
      return pending
    })
  }

  // Reviews may take seconds. Commit the verdict and any follow-up against
  // exactly the same task snapshot, including user feedback and other reports.
  async finishRound(taskId, { status = 'completed', note = '', result = null, expectedRoundId, expectedRevision,
      expectedUpdatedAt, goalReview, allowFollowup = false, pausedForQuestion = false, commentAuthor, deliverables = [] } = {}) {
    return this.write((db) => {
      const task = db.tasks.find((item) => item.id === taskId)
      if (!task) return null
      if (expectedRoundId && task.activeRoundId !== expectedRoundId) return null
      if (expectedRevision !== undefined && (task.taskRevision || 1) !== expectedRevision) return null
      if (expectedUpdatedAt !== undefined && task.updatedAt !== expectedUpdatedAt) return null
      const round = db.rounds.find((item) => item.id === task.activeRoundId)
      // If the user removed the last consumer during review, it cannot
      // demand additional work from the producer.
      const hasConsumer = task.batchId && round && db.tasks.some(next=>next.batchId===task.batchId &&
        next.afterTask?.id===task.id && next.afterTask.roundId===round.id)
      if (!task.goal && !hasConsumer && task.batchId) {
        goalReview = null
        delete task.goalReview
      }
      const canFollow = allowFollowup && status==='completed' && result && task.status==='in_progress' &&
        !task.waitingUser && !task.pendingDispatch && !task.humanReview && !['stage','explore'].includes(task.alignment) &&
        (!(task.goal || hasConsumer) || goalReview?.decision==='met')
      if (goalReview) {
        if (!round || task.waitingUser || task.status !== 'in_progress' || status !== 'completed') return null
        task.goalReview = clone(goalReview)
        if (goalReview.decision === 'more') {
          const at = Math.max(Date.now(), task.updatedAt + 1)
          task.updatedAt = at
          task.comments.push({id:'c' + nextSeq(db,'comment'), author:task.createdBy.id, at,
            text:'目标复核 · ' + goalReview.reason + '\n\n上次验证 · ' + goalReview.proof})
          return { task:clone(task), continueGoal:true }
        }
      }
      if (round) {
        round.status = status
        round.endedAt = Date.now()
        round.note = note
        round.result = result
        if (status === 'completed') round.deliverables = clone(deliverables)
        round.acpRunId = round.sessionId ? null : task.acpRunId || null
      }
      task.activeRoundId = null
      delete task.plan
      if (status === 'completed') {
        task.status = 'in_review'
        task.waitingUser = null
        task.deliveryRoundId = round?.id || null
        task.deliverables = clone(deliverables)
        if (result) task.result = result
        if (result && commentAuthor) task.comments.push({
          id: 'c' + nextSeq(db, 'comment'), author: commentAuthor, text: result, at: Date.now(),
        })
      } else if (status === 'failed') {
        task.status = 'blocked'
      }
      task.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
      // A normal turn ending with an unanswered question pauses the plan.
      // Only the same plan and revision may bind to the answer's next round.
      if (pausedForQuestion && status==='failed' && task.batchId && round && task.waitingUser?.roundId===round.id) {
        for (const next of db.tasks) {
          const ref = next.afterTask
          if (next.batchId===task.batchId && ref?.id===task.id && ref.roundId===round.id &&
              ref.revision===task.taskRevision) ref.roundId = null
        }
      }
      const following = settleFollowing(db, task, round?.id, canFollow)
      return { task: clone(task), round: round ? clone(round) : null, following }
    }, {refreshTaskControls:true})
  }

  // A human decision only applies to the revision they actually saw.
  async reviewTask(id, { action, text, expectedUpdatedAt, actor }) {
    return this.write((db) => {
      const task = db.tasks.find(item => item.id === id)
      if (!task || task.activeRoundId || task.updatedAt !== expectedUpdatedAt) return null
      const note = typeof text === 'string' ? text.trim().slice(0, 4000) : ''
      const accept = action === 'accept'
      if (accept ? task.status !== 'in_review' :
          action !== 'reply' || !note || !['in_review', 'blocked'].includes(task.status)) return null
      const now = Math.max(Date.now(), task.updatedAt + 1)
      const reviewer = actor ? normalizeActor(actor) : null
      const comment = {
        id: 'c' + nextSeq(db, 'comment'), author: 'human', at: now,
        ...(reviewer ? { authorId: reviewer.id, authorName: reviewer.name, authorKind: reviewer.kind } : {}),
        text: accept ? '已验收本次交付' : (task.status === 'blocked' ? '决定：' : '修改要求：') + note,
      }
      task.comments.push(comment)
      task.status = accept ? 'done' : 'todo'
      task.feedback = accept ? '' : note
      task.updatedAt = now
      return clone(task)
    })
  }

  async listRounds(taskId) {
    return this.read((db) => clone(db.rounds.filter((item) => item.taskId === taskId)))
  }

  // ---------------------------------------------------------------- bindings

  async setWorkspaceBot(sessionId, workspaceId, botId) {
    return this.write(db => {
      const existing = db.bindings.find(item => item.sessionId === sessionId)
      if ((existing && existing.kind !== 'workspace') || db.bots.some(b => b.sessionId === sessionId) ||
          db.tasks.some(t => t.sessionId === sessionId)) {
        throw new Error('固定私聊和任务会话不能更换 Bot。')
      }
      if (botId !== null && !db.bots.some(b => b.id === botId && !b.archived && b.runtime?.kind !== 'acp' && b.runtime?.kind !== 'realtime')) {
        throw new Error('请选择可用的 DSH 原生 Bot。')
      }
      db.bindings = db.bindings.filter(item => item.sessionId !== sessionId)
      if (botId !== null) db.bindings.push({ sessionId, workspaceId, botId, kind: 'workspace', taskId: null })
    })
  }

  async bindSession(binding) {
    return this.write((db) => {
      const existing = db.bindings.find((item) => item.sessionId === binding.sessionId)
      if (existing) {
        Object.assign(existing, binding)
        return clone(existing)
      }
      const record = { kind: 'task', taskId: null, botId: null, workspaceId: null, ...binding }
      db.bindings.push(record)
      return clone(record)
    })
  }

  async listBindings() {
    return this.read((db) => clone(db.bindings))
  }

  async bindingFor(sessionId) {
    return this.read((db) => {
      const hit = db.bindings.find((item) => item.sessionId === sessionId)
      return hit ? clone(hit) : null
    })
  }

  // A task can be moved to a new session (wrong workspace, unreadable log). The
  // abandoned session must stop looking like a bot conversation in the UI.
  async unbindSession(sessionId) {
    return this.write((db) => {
      const before = db.bindings.length
      db.bindings = db.bindings.filter((item) => item.sessionId !== sessionId)
      return db.bindings.length !== before
    })
  }

  // ---------------------------------------------------------------- rooms

  async listRooms() {
    return this.read((db) => clone(db.rooms).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)))
  }

  async getRoom(id) {
    return this.read((db) => {
      const room = db.rooms.find((item) => item.id === id)
      return room ? clone(room) : null
    })
  }

  async createRoom(input) {
    return this.write((db) => {
      const now = Date.now()
      const createdBy = normalizeActor(input.createdBy)
      const memberIds = [...new Set([
        ...(Array.isArray(input.memberIds) ? input.memberIds.map(String).filter(Boolean) : []),
        ...(createdBy?.kind === 'human' ? [createdBy.id] : []),
      ])]
      const botIds = [...new Set((Array.isArray(input.botIds) ? input.botIds : []).map(String).filter(Boolean))]
      const room = {
        id: roomIdOf(nextSeq(db, 'room')),
        title: String(input.title || '').trim() || '未命名群聊',
        workspaceId: input.workspaceId || null,
        memberIds,
        botIds,
        dispatchMode: input.dispatchMode === 'parallel' ? 'parallel' : 'sequential',
        maxHops: Number.isInteger(input.maxHops) ? Math.max(0, Math.min(5, input.maxHops)) : 3,
        taskId: typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null,
        botCursors: {},
        summary: String(input.summary || '').trim(),
        lastSeq: 0,
        lastMessagePreview: '',
        createdBy,
        createdAt: now,
        updatedAt: now,
      }
      db.rooms.push(room)
      return clone(room)
    })
  }

  async updateRoom(id, patch) {
    return this.write((db) => {
      const room = db.rooms.find((item) => item.id === id)
      if (!room) return null
      if (patch.title !== undefined) room.title = String(patch.title || '').trim() || room.title
      if (patch.workspaceId !== undefined) room.workspaceId = patch.workspaceId || null
      if (patch.memberIds !== undefined) room.memberIds = [...new Set((Array.isArray(patch.memberIds) ? patch.memberIds : []).map(String).filter(Boolean))]
      // Additive updates must not discard another member who just spoke.
      if (patch.addMemberId && db.members.some(m => m.id === patch.addMemberId) && !room.memberIds.includes(patch.addMemberId)) {
        room.memberIds.push(patch.addMemberId)
      }
      if (patch.botIds !== undefined) room.botIds = [...new Set((Array.isArray(patch.botIds) ? patch.botIds : []).map(String).filter(Boolean))]
      if (patch.dispatchMode === 'sequential' || patch.dispatchMode === 'parallel') room.dispatchMode = patch.dispatchMode
      if (patch.maxHops !== undefined && Number.isInteger(Number(patch.maxHops))) {
        room.maxHops = Math.max(0, Math.min(5, Number(patch.maxHops)))
      }
      if (patch.summary !== undefined) room.summary = String(patch.summary || '').trim()
      if (patch.taskId !== undefined) room.taskId = typeof patch.taskId === 'string' && patch.taskId.trim() ? patch.taskId.trim() : null
      room.updatedAt = Math.max(Date.now(), (room.updatedAt || 0) + 1)
      return clone(room)
    })
  }

  async deleteRoom(id) {
    return this.write((db) => {
      const idx = db.rooms.findIndex((item) => item.id === id)
      if (idx < 0) return false
      db.rooms.splice(idx, 1)
      return true
    })
  }

  async setRoomBotCursor(roomId, botId, patch) {
    return this.write((db) => {
      const room = db.rooms.find((item) => item.id === roomId)
      if (!room) return null
      if (!room.botCursors || typeof room.botCursors !== 'object') room.botCursors = {}
      const prev = room.botCursors[botId] || { sessionId: null, lastSyncedSeq: 0, status: 'idle' }
      room.botCursors[botId] = { ...prev, ...patch }
      return clone(room.botCursors[botId])
    })
  }

  async recordRoomActivity(roomId, { seq, preview, memberId } = {}) {
    return this.write((db) => {
      const room = db.rooms.find((item) => item.id === roomId)
      if (!room) return null
      if (typeof seq === 'number' && seq > (room.lastSeq || 0)) room.lastSeq = seq
      if (typeof preview === 'string') room.lastMessagePreview = preview.slice(0, 140)
      if (memberId && !room.memberIds.includes(memberId)) room.memberIds.push(memberId)
      room.updatedAt = Math.max(Date.now(), (room.updatedAt || 0) + 1)
      return clone(room)
    })
  }

  // ---------------------------------------------------------------- notifications

  async pushNotification(entry) {
    return this.write((db) => {
      const record = { id: `n${Date.now()}-${db.notifications.length}`, at: Date.now(), delivered: false, ...entry }
      db.notifications.push(record)
      if (db.notifications.length > 200) db.notifications.splice(0, db.notifications.length - 200)
      return clone(record)
    })
  }

  async pendingNotifications() {
    return this.read((db) => clone(db.notifications.filter((item) => !item.delivered)))
  }

  async markNotificationsDelivered(ids) {
    return this.write((db) => {
      const set = new Set(ids)
      for (const item of db.notifications) if (set.has(item.id)) item.delivered = true
      return true
    })
  }
}

export function normalizeAssignee(value) {
  if (!value) return null
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (text === 'human' || text === 'me') return { kind: 'human', id: 'me' }
    return { kind: 'bot', id: text }
  }
  if (typeof value === 'object' && value.kind) {
    if (value.kind === 'bot' && value.id) return { kind: 'bot', id: String(value.id) }
    if (value.kind === 'human') {
      const out = { kind: 'human', id: String(value.id || 'me') }
      if (typeof value.name === 'string' && value.name.trim()) out.name = value.name.trim().slice(0, 80)
      return out
    }
    return null
  }
  return null
}

export const STATUSES = TASK_STATUSES

function normalizeModelSpec(value, allowMaxTokens = false) {
  if (!value || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim()
    ? value.reasoningEffort.trim()
    : undefined
  const rawMax = allowMaxTokens && value.maxTokens !== undefined && value.maxTokens !== null && value.maxTokens !== ''
    ? Number(value.maxTokens)
    : NaN
  const maxTokens = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : undefined
  if (!provider && !model && !reasoningEffort && !maxTokens) return null
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  }
}

// A bot runs in one of three host engines:
//   1. DSH native session (runtime === null)
//   2. External coding agent over ACP (runtime.kind === 'acp')
//   3. Realtime Bot, with two private-chat implementations selected by
//      runtime.realtimeMode: dual Fast+Slow or native DSH Agent Loop.
export function normalizeRuntime(value) {
  if (!value || typeof value !== 'object') return null
  if (value.kind === 'realtime') {
    const realtimeMode = value.realtimeMode === 'native' ? 'native' : 'dual'
    const adaptive = value.adaptive || realtimeMode === 'native'
      ? normalizeAdaptive({
          ...(value.adaptive || {}),
          ...(realtimeMode === 'native' ? { enabled: true, turnMode: 'native' } : {}),
        })
      : undefined
    return {
      kind: 'realtime',
      realtimeMode,
      ...(adaptive && { adaptive }),
      fastBudget: normalizeFastBudget(value.fastBudget),
      slowExecution: value.slowExecution === 'subagent' ? 'subagent' : 'local',
      fastModel: normalizeModelSpec(value.fastModel, true),
      slowModel: normalizeModelSpec(value.slowModel, false),
      fastPrompt: typeof value.fastPrompt === 'string' ? value.fastPrompt.trim() : '',
      fastPromptMode: value.fastPromptMode === 'override' ? 'override' : 'append',
      slowPrompt: typeof value.slowPrompt === 'string' ? value.slowPrompt.trim() : '',
      slowPromptMode: value.slowPromptMode === 'override' ? 'override' : 'append',
      slowTarget: typeof value.slowTarget === 'string' && value.slowTarget.trim() ? value.slowTarget.trim() : 'self',
      feedbackPolicy: value.feedbackPolicy === 'milestone' ? 'milestone' : 'quiet',
    }
  }
  if (value.kind !== 'acp') return null
  const runtime = { kind: 'acp', agentId: null, command: null, args: [], label: '', approval: 'ask' }
  if (typeof value.agentId === 'string' && value.agentId.trim()) runtime.agentId = value.agentId.trim()
  if (typeof value.command === 'string' && value.command.trim()) runtime.command = value.command.trim()
  if (Array.isArray(value.args)) runtime.args = value.args.map(String).filter(Boolean)
  if (!runtime.agentId && !runtime.command) return null
  if (typeof value.label === 'string' && value.label.trim()) runtime.label = value.label.trim().slice(0, 80)
  if (value.approval === 'never' || value.approval === 'auto') runtime.approval = value.approval
  if (typeof value.model === 'string' && value.model.trim()) runtime.model = value.model.trim()
  if (typeof value.effort === 'string' && value.effort.trim()) runtime.effort = value.effort.trim()
  return runtime
}
export const PRIORITY_LIST = PRIORITIES
