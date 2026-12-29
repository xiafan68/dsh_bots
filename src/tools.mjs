import { lookupFields, relationFields, taskMemoryFields, runTaskMemory, describeEntry } from './memory-document.mjs'
import { pendingAuthorization } from './realtime/goal-review.mjs'
import { planLines } from './realtime/task-plan.mjs'
import { roundFiles } from './realtime/deliverables.mjs'
import { ALIGNMENTS } from './store.mjs'

function compileDeclaration(decl) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(decl.parameters || {})) {
    const node = {}
    for (const [prop, value] of Object.entries(spec || {})) {
      if (prop === 'required') continue
      if (prop === 'type' && value === 'json') continue
      node[prop] = value
    }
    if (!node.type) node.type = 'string'
    properties[key] = node
    if (spec && spec.required) required.push(key)
  }
  return {
    name: decl.name,
    description: decl.description,
    parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
    ...(decl.output ? { output: decl.output } : {}),
    ...(decl.timeoutMs ? { timeoutMs: decl.timeoutMs } : {}),
    execute: decl.execute,
  }
}

function resolveDefineTool(ctx, log) {
  try {
    const mod = ctx.require('@deepseek-ai/dsh-tools')
    if (mod && typeof mod.defineTool === 'function') return mod.defineTool
  } catch (error) {
    log('dsh-bots: defineTool unavailable, using local compiler', error)
  }
  return compileDeclaration
}

const textOutput = (decl) => ({
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
  ...(decl.output || {}),
})

const additionalWorkspaces = { type: 'array', items: { type: 'string' },
  description: '本任务需要的附加工作区 ID 列表，仅选择任务明确需要的目录。传空数组清除。' }

export function formatTaskDetail(task, { rounds = [], roomMessages = [], maxComments = 50, compact = false } = {}) {
  const assignee = task.assignee
    ? (task.assignee.kind === 'human' ? `human:${task.assignee.name || task.assignee.id}` : `${task.assignee.kind}:${task.assignee.id}`)
    : '未指派'
  const lines = [
    `${task.id}  [${task.status}]  ${task.title}`,
    `指派 ${assignee} · 优先级 ${task.priority} · agentRequired ${task.agentRequired ? 'yes' : 'no'}${task.workspaceId ? ` · workspace ${task.workspaceId}` : ''}${task.sessionId ? ` · 会话 ${task.sessionId}` : ''}`,
  ]
  if (task.pendingDispatch?.queueId) lines.push('已排队，等待执行名额，无需重复派发。')
  if (task.previousTaskId) lines.push((task.afterTask && !task.pendingDispatch?.queueId ? '等待交回 ' : '前一项 ') + task.previousTaskId)
  if (task.plan) lines.push('本轮执行计划（进度记录，不能视作授权）', ...planLines(task))
  if (task.createdBy?.name || task.reviewer?.name) {
    lines.push([
      task.createdBy?.name ? `发起人 ${task.createdBy.name}` : '',
      task.reviewer?.name ? `验收人 ${task.reviewer.name}` : '',
    ].filter(Boolean).join(' · '))
  }
  if (task.additionalWorkspaceIds?.length) lines.push('附加工作区 ' + task.additionalWorkspaceIds.join('、'))
  if (task.worktree?.branch || task.worktree?.path) {
    lines.push(`Git Worktree：分支 ${task.worktree.branch || '未建'}（基准 ${task.worktree.baseBranch || 'HEAD'}）${task.worktree.path ? ` · 路径 ${task.worktree.path}` : ''}`)
  }
  if (task.sourceRoomId) lines.push(`来源群聊：${task.sourceRoomId}`)
  if (task.humanReview) lines.push('由用户验收，交付或受阻时请等待用户在协作台处理。')
  if (task.alignment) lines.push('协作约定：' + ALIGNMENTS[task.alignment])
  if (task.brief.trim()) lines.push(`说明：${task.brief.trim()}`)
  if (task.result) lines.push(`最新结果：${task.result}`)
  if (!compact && rounds.length) {
    lines.push('历史执行轮次：')
    for (const r of rounds) {
      const when = r.startedAt ? new Date(r.startedAt).toISOString().slice(0, 16).replace('T', ' ') : ''
      const note = String(r.result || r.note || '').replace(/\s+/g, ' ').slice(0, 260)
      lines.push(`  - ${r.id} [${r.status}] bot=${r.botId || '未知'} ${when}${note ? ` · ${note}` : ''}`)
    }
  }
  if (task.comments.length) {
    const shown = compact ? task.comments.slice(-5) : task.comments.slice(-maxComments)
    lines.push(`评论（共 ${task.comments.length} 条${shown.length < task.comments.length ? `，显示最近 ${shown.length} 条` : ''}）：`)
    for (const comment of shown) {
      const who = comment.authorName || comment.author || 'human'
      lines.push(`  - [${comment.id || ''}${comment.id ? ' ' : ''}${who}] ${comment.text}`)
    }
  }
  if (!compact && roomMessages.length) {
    lines.push('来源群聊摘录：')
    for (const m of roomMessages) {
      lines.push(`  - #${m.seq} [${m.sender?.name || '成员'}] ${m.text}`)
    }
  }
  return lines.join('\n')
}

async function waitingGoals(store,task) {
  return (await store.listTasks()).filter(t=>t.batchId===task.batchId && t.conversationId===task.conversationId &&
    t.afterTask?.id===task.id && t.afterTask.roundId===task.activeRoundId).map(t=>t.title)
}

function fmtTask(task) {
  return formatTaskDetail(task, { compact: true })
}

export function registerTools({ ctx, store, service, log = () => {} }) {
  const defineTool = resolveDefineTool(ctx, log)
  const registry = ctx.get('tools', false) || ctx.tools
  if (!registry || typeof registry.register !== 'function') {
    log('dsh-bots: tools service unavailable; model tools skipped')
    return () => {}
  }

  const disposers = []

  async function roleOf(exec) {
    const agent = exec && exec.agent
    const sessionId = agent && agent.session && typeof agent.session === 'object'
      ? agent.session.id
      : agent && (agent.sessionId || agent.id)
    if (!sessionId) return { role: 'orchestrator', sessionId: null }
    const role = await service.roleOfSession(sessionId)
    const bot = await service.botForSession(sessionId)
    return { role: role || 'orchestrator', sessionId, bot }
  }

  function register(decl, options = {}) {
    const compiled = compileDeclaration(decl)
    // DSH 0.3 ToolDefinition: JSON-Schema `parameters` plus a mandatory
    // `output` definition; registration takes the definition only.
    const definition = {
      name: compiled.name,
      description: compiled.description,
      parameters: compiled.parameters,
      output: textOutput(decl),
      timeoutMs: decl.timeoutMs || 20000,
      async execute(args, exec) {
        const { role, sessionId, bot } = await roleOf(exec)
        if (decl.roles && !decl.roles.includes(role)) {
          return `权限不足：${decl.name} 只对${decl.roles.includes('orchestrator') ? '主控 bot' : '执行 bot'}开放（当前会话 ${sessionId || '未知'} 的角色是 ${role}）。`
        }
        try {
          // An executor may see several task IDs in the board snapshot.
          // Only its owning session can report a result or request a decision.
          if (['task_complete', 'task_block', 'task_ask_user'].includes(decl.name)) {
            const binding = sessionId && await store.bindingFor(sessionId)
            if (binding?.kind === 'task' && binding.taskId !== args?.task_id) {
              return '任务号不匹配。本会话只能更新 ' + binding.taskId + '，请核对后重试。'
            }
            const task = await store.getTask(args?.task_id)
            if (task?.conversationId && (task.sessionId !== sessionId || !task.activeRoundId)) {
              return '任务已换会话或本轮已结束，未更新任务。'
            }
          }
          return await decl.run({ args: args || {}, role, sessionId, bot, store, service, exec })
        } catch (error) {
          return `失败：${error && error.message ? error.message : error}`
        }
      },
    }
    try {
      const dispose = registry.register(definition)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log(`dsh-bots: failed to register tool ${decl.name}`, error)
    }
  }

  // ------------------------------------------------------------ orchestrator

  register({
    name: 'bot_list',
    description: '列出这台机器上配置的所有 bot（名字、id、是否主控、已启用的技能、是否有私聊会话）。分派任务前先用它确认目标 bot。',
    roles: ['orchestrator'],
    parameters: {},
    async run({ store }) {
      const bots = await store.listBots()
      if (!bots.length) return '还没有任何 bot。让用户先在侧栏 Bots 面板里创建。'
      return bots
        .map((bot) => `${bot.id}  ${bot.name}${bot.isOrchestrator ? '  [主控]' : ''}${bot.sessionId ? '  [有会话]' : ''}  专属技能：${bot.botSkills?.join('、') || '无'}  原生技能：${bot.runtime?.kind === 'acp' ? '跟随引擎' : bot.skills.join('、') || '跟随 DSH'}`)
        .join('\n')
    },
  })

  register({
    name: 'bot_create',
    description: '创建一个 bot。只有用户明确要求时使用；创建后可以用 bot 的会话做事。',
    roles: ['orchestrator'],
    parameters: {
      name: { type: 'string', required: true, description: 'bot 的名字，例如「前端工程师」' },
      system_prompt: { type: 'string', description: '这个 bot 的额外人格与工作规范（会追加在系统提示里）' },
      skills: { type: 'string', description: '可选的用户级技能筛选，逗号分隔；留空跟随 DSH 自动发现，项目工作区自带技能始终可用' },
      is_orchestrator: { type: 'boolean', description: '是否设为主控 bot（全局最多一个）' },
    },
    async run({ args, store }) {
      const bot = await store.createBot({
        name: args.name,
        systemPrompt: args.system_prompt || '',
        skills: String(args.skills || '').split(',').map((item) => item.trim()).filter(Boolean),
        isOrchestrator: Boolean(args.is_orchestrator),
      })
      return `已创建 ${bot.id}「${bot.name}」。用户可以在侧栏 Bots 面板里点它开私聊。`
    },
  })

  register({
    name: 'task_create',
    description:
      '在任务板上创建任务。任务描述必须自包含：执行者看不到你和用户的对话。写完读一遍，问自己「一个没参与过对话的人能只靠这段文字做完吗」。只花几十秒的事不要建任务。',
    roles: ['orchestrator'],
    parameters: {
      title: { type: 'string', required: true, description: '一句话说清要做什么，例如「修复登录页在 Safari 下按钮错位」' },
      brief: {
        type: 'string',
        description: '任务全文，建议五段：背景（为什么做）/ 目标（做完是什么样）/ 验收标准（怎么算完成）/ 相关位置（文件、命令、链接）/ 禁止事项（不要动什么）',
      },
      assignee_bot_id: { type: 'string', description: '指派给哪个 bot 的 id；留空表示等人或稍后分派' },
      agent_required: { type: 'boolean', description: '是否要求 agent 执行（默认 true）；false 表示人可以自己干' },
      priority: { type: 'string', description: 'low / normal / high / urgent，默认 normal' },
      labels: { type: 'string', description: '标签，逗号分隔' },
      alignment: { type: 'string', enum: Object.keys(ALIGNMENTS), description: '对齐方式：decision 关键决定、stage 分阶段、exception 异常、delivery 交付验收、explore 仅探索' },
      status: { type: 'string', description: 'backlog / todo，默认 todo（todo 表示可以派了）' },
      notify: { type: 'string', description: '任务结束时怎么通知主控：silent（只进收件箱）/ visible（发可见通知）；留空按默认' },
      additional_workspace_ids: additionalWorkspaces,
      workspace_id: { type: 'string', description: '任务绑定的 workspace（id 或绝对路径）；留空继承你当前会话所在的 workspace。可选的 id 见系统提示里的「可用的 workspace」清单。执行 bot 的会话会开在这个 workspace 里' },
    },
    async run({ args, store, exec, service }) {
      let assignee = null
      if (args.assignee_bot_id) {
        const bot = await store.getBot(args.assignee_bot_id)
        if (!bot) return `没有找到 bot ${args.assignee_bot_id}，先用 bot_list 看看。`
        assignee = { kind: 'bot', id: bot.id }
      }
      // A task inherits the caller's workspace so its session lands in the same
      // project instead of the profile default directory; an explicit
      // workspace_id wins so the board can retarget a task after the fact.
      const workspaceId = args.workspace_id
        ? await service.normalizeWorkspace(String(args.workspace_id))
        : await service.workspaceIdForCwd(service.agentCwdOf(exec?.agent))
      if (args.workspace_id && !workspaceId) return '指定工作区不存在，请重新选择。'
      const task = await store.createTask({
        additionalWorkspaceIds: args.additional_workspace_ids,
        title: args.title,
        brief: args.brief || '',
        assignee,
        alignment: args.alignment,
        humanReview: !!args.alignment,
        agentRequired: args.agent_required,
        priority: args.priority,
        labels: String(args.labels || '').split(',').map((item) => item.trim()).filter(Boolean),
        status: args.status || 'todo',
        workspaceId,
      })
      return `已创建 ${task.id}「${task.title}」${assignee ? `，指派给 ${assignee.id}` : '，暂未指派'}${workspaceId ? `，workspace ${workspaceId}` : ''}。`
    },
  })

  register({
    name: 'task_list',
    description: '读任务板（包含历史与在办任务）。可按状态、工作区、指派人或关键词过滤。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      status: { type: 'string', description: 'backlog / todo / in_progress / in_review / done / blocked / canceled；留空返回全部' },
      workspace_id: { type: 'string', description: '只看指定 workspace 的任务（id 或路径）' },
      assignee_bot_id: { type: 'string', description: '只看某个 bot 的任务' },
      keyword: { type: 'string', description: '按标题、说明、评论或结果关键词筛选' },
      limit: { type: 'number', description: '最多返回多少条，默认 30' },
    },
    async run({ args, store, service }) {
      let tasks = await store.listTasks()
      if (args.status) tasks = tasks.filter((task) => task.status === args.status)
      if (args.workspace_id) {
        const wsId = await service.normalizeWorkspace(String(args.workspace_id)) || String(args.workspace_id)
        tasks = tasks.filter((task) => task.workspaceId === wsId)
      }
      if (args.assignee_bot_id) tasks = tasks.filter((task) => task.assignee && task.assignee.id === args.assignee_bot_id)
      if (args.keyword && String(args.keyword).trim()) {
        const q = String(args.keyword).trim().toLowerCase()
        tasks = tasks.filter((t) =>
          String(t.id || '').toLowerCase().includes(q) ||
          String(t.title || '').toLowerCase().includes(q) ||
          String(t.brief || '').toLowerCase().includes(q) ||
          String(t.result || '').toLowerCase().includes(q) ||
          (t.comments || []).some((c) => String(c.text || '').toLowerCase().includes(q)),
        )
      }
      const limit = Number(args.limit) > 0 ? Math.min(Number(args.limit), 80) : 30
      if (!tasks.length) return '没有匹配的任务。'
      const shown = tasks.slice(0, limit)
      const counts = tasks.reduce((acc, task) => ((acc[task.status] = (acc[task.status] || 0) + 1), acc), {})
      const summary = Object.entries(counts).map(([status, count]) => `${status}:${count}`).join('  ')
      return `${summary}\n\n${shown.map(fmtTask).join('\n\n')}${tasks.length > shown.length ? `\n\n（仅显示前 ${shown.length} 条，共 ${tasks.length} 条）` : ''}`
    },
  })

  register({
    name: 'task_search',
    description: '在任务板全部历史与在办任务中按关键词检索（覆盖标题、说明、评论和交付结论），便于查找相关历史上下文。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      query: { type: 'string', required: true, description: '搜索关键词' },
      workspace_id: { type: 'string', description: '可选：限定工作区 ID 或路径' },
      limit: { type: 'number', description: '最多返回几条，默认 15' },
    },
    async run({ args, store, service }) {
      const q = String(args.query || '').trim().toLowerCase()
      if (!q) return '请提供搜索关键词。'
      let tasks = await store.listTasks()
      if (args.workspace_id) {
        const wsId = await service.normalizeWorkspace(String(args.workspace_id)) || String(args.workspace_id)
        tasks = tasks.filter((t) => t.workspaceId === wsId)
      }
      const hits = tasks.filter((t) =>
        String(t.id || '').toLowerCase().includes(q) ||
        String(t.title || '').toLowerCase().includes(q) ||
        String(t.brief || '').toLowerCase().includes(q) ||
        String(t.result || '').toLowerCase().includes(q) ||
        (t.labels || []).some((l) => String(l).toLowerCase().includes(q)) ||
        (t.comments || []).some((c) => String(c.text || '').toLowerCase().includes(q)),
      )
      const cap = Math.max(1, Math.min(30, Number(args.limit) || 15))
      if (!hits.length) return `没有找到包含「${args.query}」的任务。`
      return `找到 ${hits.length} 条相关任务：\n\n` + hits.slice(0, cap).map(fmtTask).join('\n\n')
    },
  })

  register({
    name: 'task_get',
    description: '读一条任务的完整上下文与历史，包括全部说明、历史评论、历次执行轮次、Git 分支信息与关联群聊摘录。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id，例如 T-0003' },
      comment_limit: { type: 'number', description: '最多返回多少条评论，默认 50' },
      include_rounds: { type: 'boolean', description: '是否包含历史执行轮次，默认 true' },
      include_source_room: { type: 'boolean', description: '是否包含关联群聊摘录，默认 true' },
    },
    async run({ args, store, service }) {
      const task = await store.getTask(args.task_id)
      if (!task) return `没有任务 ${args.task_id}。`
      const rounds = args.include_rounds === false ? [] : await store.listRounds(task.id)
      let roomMessages = []
      if (args.include_source_room !== false && task.sourceRoomId && service.rooms?.()) {
        const all = await service.rooms().listMessages(task.sourceRoomId, { limit: 60 }).catch(() => [])
        roomMessages = task.sourceMessageIds?.length
          ? all.filter((m) => task.sourceMessageIds.includes(m.id))
          : all.slice(-12)
      }
      const maxComments = Math.max(1, Math.min(200, Number(args.comment_limit) || 50))
      const detail = formatTaskDetail(task, { rounds, roomMessages, maxComments })
      if (!task.activeRoundId || !task.batchId || task.sourceRoomId) return detail
      const next = await waitingGoals(store,task)
      return next.length ? detail + '\n后续用途（只供核对交付，不扩大本项范围）\n' + next.join('\n') : detail
    },
  })

  register({
    name: 'task_update',
    description: '改任务：验收通过设为 done、打回设回 todo、补说明、调优先级。把任务设为 done 等于你确认验收标准已经满足。',
    roles: ['orchestrator'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id' },
      status: { type: 'string', description: 'backlog / todo / in_progress / in_review / done / blocked / canceled' },
      title: { type: 'string', description: '新标题' },
      brief: { type: 'string', description: '新的任务全文' },
      priority: { type: 'string', description: 'low / normal / high / urgent' },
      notify: { type: 'string', description: 'silent / visible；留空恢复默认' },
      result: { type: 'string', description: '验收结论或最终结果' },
      additional_workspace_ids: additionalWorkspaces,
      workspace_id: { type: 'string', description: '把任务改绑到另一个 workspace（id 或绝对路径）；留空不动。改了之后执行会话仍开在旧目录，派发时会自动重建，也可以直接 task_new_session' },
    },
    async run({ args, store, service }) {
      const before = await store.getTask(args.task_id)
      if (!before) return `没有任务 ${args.task_id}。`
      if (before.humanReview && args.status && args.status !== before.status &&
          (args.status === 'done' || ['in_review', 'blocked'].includes(before.status))) {
        return '由用户验收，请等待用户在协作台处理。'
      }
      let workspaceId
      if (args.workspace_id) {
        workspaceId = await service.normalizeWorkspace(String(args.workspace_id))
        if (!workspaceId) return `没法把 workspace「${args.workspace_id}」解析成已知工作区；用 workspace 的 id 或绝对路径。`
      }
      const task = await store.updateTask(args.task_id, {
        expectedUpdatedAt: before.updatedAt,
        status: args.status,
        title: args.title,
        brief: args.brief,
        priority: args.priority,
        notify: args.notify,
        result: args.result,
        additionalWorkspaceIds: args.additional_workspace_ids,
        ...(workspaceId ? { workspaceId } : {}),
      })
      if (!task) return `没有任务 ${args.task_id}。`
      const moved = workspaceId && before.workspaceId !== workspaceId
      const stale = moved && task.sessionId
      return `已更新 ${task.id}：状态 ${task.status}${moved ? `，workspace → ${workspaceId}` : ''}。${stale ? ` 执行会话 ${task.sessionId} 还在旧 workspace；下次派发会自动重建，或现在用 task_new_session 立即重建。` : ''}`
    },
  })

  register({
    name: 'inbox_list',
    description: '读任务板的后台事件（执行 bot 交回、轮次结束等）。这些事件不会主动发消息，读完即标记为已读。返回最近的待处理条目。',
    roles: ['orchestrator'],
    parameters: {
      limit: { type: 'number', description: '最多返回几条，默认 10' },
    },
    async run({ args, store }) {
      const pending = (await store.pendingNotifications()).filter((item) => item.target === 'orchestrator' && !item.urgent)
      if (!pending.length) return '收件箱是空的：最近没有新的后台事件。'
      const limit = Math.max(1, Math.min(30, Number(args.limit) || 10))
      const items = pending.slice(-limit)
      await store.markNotificationsDelivered(items.map((item) => item.id))
      return ['共 ' + pending.length + ' 条待读，下面是最近 ' + items.length + ' 条（已标记为已读）：']
        .concat(items.map((item) => '- ' + item.text.replace(/\n+/g, ' ')))
        .join('\n')
    },
  })

  register({
    name: 'task_assign',
    description: '把任务指派给某个 bot 或留空。指派前用 bot_list 确认它存在且能力合适。',
    roles: ['orchestrator'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id' },
      bot_id: { type: 'string', description: '目标 bot id；传空字符串表示取消指派' },
      agent_required: { type: 'boolean', description: '是否要求 agent 执行' },
    },
    async run({ args, store }) {
      const assignee = args.bot_id ? { kind: 'bot', id: String(args.bot_id) } : null
      if (assignee) {
        const bot = await store.getBot(assignee.id)
        if (!bot) return `没有找到 bot ${assignee.id}。`
      }
      const task = await store.updateTask(args.task_id, { assignee, ...(args.agent_required === undefined ? {} : { agentRequired: args.agent_required }) })
      if (!task) return `没有任务 ${args.task_id}。`
      return `已把 ${task.id} 指派给 ${assignee ? assignee.id : '（空）'}。`
    },
  })

  register({
    name: 'task_dispatch',
    description: '把任务正式派给当前指派的 bot：给它建（或复用）一个会话，把任务全文发进去，任务进入处理中。派之前确认任务说明足够自包含。',
    roles: ['orchestrator'],
    parameters: { task_id: { type: 'string', required: true, description: '任务 id' } },
    async run({ args, service, bot }) {
      const result = await service.dispatchTask(args.task_id, { byBotId: bot ? bot.id : null })
      if (!result.ok) return result.error
      if (result.queued) return `任务 ${result.taskId} 已排队，稍后自动启动，无需重复派发。`
      return `已派发 ${result.taskId}（轮次 ${result.roundId}），会话 ${result.sessionId}。它完成后会用 task_complete 交回，你会收到通知。`
    },
  })

  register({
    name: 'task_new_session',
    description:
      '给任务换一个新的执行会话：绑错了 workspace、旧会话打不开、或旧会话已经脏到没法继续时用。旧会话会被解绑作废（正在跑的轮次会被停止），任务、评论与历史都保留；新会话开在任务的 workspace 里。换完用 task_dispatch 重新派发。',
    roles: ['orchestrator'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id' },
      workspace_id: { type: 'string', description: '顺便把任务改绑到哪个 workspace（id 或绝对路径）；留空用任务当前的 workspace' },
      reason: { type: 'string', description: '为什么要换会话（会记进任务评论，方便事后追）' },
    },
    async run({ args, service, bot, store }) {
      const result = await service.newTaskSession(args.task_id, { workspaceId: args.workspace_id ? String(args.workspace_id) : undefined })
      if (!result.ok) return result.error
      if (args.reason) {
        await store.addComment(result.taskId, bot ? bot.id : 'orchestrator', `换会话：${String(args.reason).trim()}`).catch(() => {})
      }
      return `已为 ${result.taskId} 新建执行会话 ${result.sessionId}${result.workspaceId ? `（workspace ${result.workspaceId}）` : ''}${result.previousSessionId ? `，旧会话 ${result.previousSessionId} 已解绑` : ''}。用 task_dispatch 重新派发。`
    },
  })

  register({
    name: 'task_comment',
    description: '在任务下留一条评论。给执行者补充上下文、记录你的判断、或说明打回原因。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id' },
      text: { type: 'string', required: true, description: '支持 Markdown。结论放在前面，可用表格和代码块。截图请用相对任务工作区的路径，例如 ![验收截图](artifacts/check.png)' },
    },
    async run({ args, role, bot, store, service }) {
      const author = bot ? bot.id : role === 'worker' ? 'worker' : 'human'
      const comment = await store.addComment(args.task_id, author, args.text)
      if (!comment) return `没有任务 ${args.task_id}。`
      const rt = typeof service.realtime === 'function' ? service.realtime() : null
      if (rt?.slowBridge) {
        const task = await store.getTask(args.task_id)
        if (task) void rt.slowBridge.notifyTaskIntermediate(task, args.text).catch(() => {})
      }
      return `已记录评论到 ${args.task_id}。`
    },
  })

  register({
    name: 'task_ask_user',
    description: '在后台执行任务期间向用户提出关键确认问题（非终态提问，不会将轮次判为失败）。前台实时 Bot 会立即主动向用户转达问题，用户回复后会通过补充消息同步给你。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id，如 T-0001' },
      question: { type: 'string', required: true, description: '需要用户拍板的具体问题' },
      options: { type: 'string', description: '可选：建议的选项，用逗号或斜杠分隔，例如「方案A：保留旧接口, 方案B：直接废弃」' },
    },
    async run({ args, bot, store, service }) {
      const task = await store.getTask(args.task_id)
      if (!task) return `没有任务 ${args.task_id}。`
      const opts = Array.isArray(args.options)
        ? args.options.map((s) => String(s).trim()).filter(Boolean)
        : args.options
          ? String(args.options).split(/[,，/]/).map((s) => s.trim()).filter(Boolean)
          : []
      const rt = typeof service.realtime === 'function' ? service.realtime() : null
      if (rt?.slowBridge && rt.slowBridge.conversationIdOfTask(task)) {
        await rt.slowBridge.notifyTaskWaitingUser(task, { question: args.question, options: opts, author:bot?.id })
        return `已通过实时通道向用户发起提问（${task.id}）。若后续步骤强依赖该答案，你可先暂停等待前台通过【用户增量补充】送达决定。`
      }
      await store.addComment(task.id, bot ? bot.id : 'worker', `【请求用户确认】${args.question}${opts.length ? `\n可选项：${opts.join(' / ')}` : ''}`)
      await service.notifyOrchestrator(`任务 ${task.id}「${task.title}」请求用户确认：${args.question}`, { urgent: true, taskId: task.id })
      return `已将问题记录到 ${task.id} 并通知主控。`
    },
  })

  // ------------------------------------------------------------ worker

  register({
    name: 'task_complete',
    description:
      '交回任务。需要向用户交付文件时，请先调用 present 声明最终文件，再交回。必须写清做了什么、怎么验证的、有什么没做到。没有证据的「已完成」会被打回。请查看返回值。若暂未交回，按原范围补齐缺口再交回。交回成功后进入待验收。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id' },
      summary: { type: 'string', required: true, description: '做了什么：改了哪些文件、关键行为如何变化' },
      evidence: { type: 'string', description: '怎么验证的：命令、输出、对比结果。支持 Markdown，截图例 ![验收截图](artifacts/check.png)' },
      gaps: { type: 'string', description: '没做到的、已知风险、需要主控决策的点' },
    },
    async run({ args, bot, store, service, exec }) {
      const task = await store.getTask(args.task_id)
      if (!task) return `没有任务 ${args.task_id}。`
      if (!task.activeRoundId) return `任务 ${task.id} 当前没有进行中的轮次，不需要交回。`
      const lines = [`【${bot ? bot.name : '执行 bot'} 交回】`, args.summary.trim()]
      if (args.evidence) lines.push(`验证：${args.evidence.trim()}`)
      if (args.gaps) lines.push(`未完成/风险：${args.gaps.trim()}`)
      const result = lines.join('\n\n')
      if (task.conversationId && (!args.summary.trim() || !args.evidence?.trim())) {
        return '未交回，请补充实际完成的内容和验证证据后重试。'
      }
      const round = (await store.listRounds(task.id)).find(r => r.id === task.activeRoundId)
      const deliverables = roundFiles(exec?.agent?.session, round)
      const nextGoals = task.batchId && !task.sourceRoomId ? await waitingGoals(store,task) : []
      const review = task.goal || nextGoals.length
      const rt = review && service.realtime?.()
      if (review && task.waitingUser) return '正在等待用户决定，未交回。请等待答复。'
      let goalReview
      if (review) {
        goalReview = await rt?.policy?.checkGoal?.({
          task, summary:args.summary, evidence:args.evidence, gaps:args.gaps, signal:exec?.signal,
          nextGoals:nextGoals.length ? nextGoals : undefined,
        }) ?? {decision:'manual', reason:'目标复核暂不可用，请确认交付结果。'}
      }
      if (exec?.signal?.aborted) return '本次交回已取消。'
      const finished = await service.finishRound(task.id, {
        deliverables,
        status: 'completed', note: args.summary.slice(0, 200), result,
        allowFollowup: !pendingAuthorization(result) && (!args.gaps?.trim() || /^(?:无|没有|无风险|无未完成项|none|n\/a)[。.]?$/i.test(args.gaps.trim())),
        expectedRoundId: task.activeRoundId, expectedRevision: task.taskRevision || 1,
        commentAuthor: bot?.id || 'worker',
        ...(goalReview && {goalReview, expectedUpdatedAt:task.updatedAt}),
      })
      if (finished?.continueGoal) {
        void rt.slowBridge.notifyTaskIntermediate(finished.task, '正在补充验证 · ' + goalReview.reason,
          {roundId:task.activeRoundId,stage:'review'}).catch(()=>{})
        return '暂未交回。请核对原目标与最新约束，只补齐已授权范围内的缺口，取得新证据再交回。不得重复已完成的操作。若需决定请用 task_ask_user。复核意见仅供参考：' + JSON.stringify(goalReview.reason)
      }
      return finished ? '已交回 ' + task.id + '，等待验收。' : '任务版本或轮次已变化，未交回。'
    },
  })

  register({
    name: 'task_block',
    description: '卡住了：说明缺什么信息、需要谁做决定，任务进入受阻状态并通知主控。不要用它代替「我再试试」。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      task_id: { type: 'string', required: true, description: '任务 id' },
      reason: { type: 'string', required: true, description: '具体卡在哪、需要什么才能继续' },
    },
    async run({ args, bot, store, service }) {
      const task = await store.getTask(args.task_id)
      if (!task) return `没有任务 ${args.task_id}。`
      await store.addComment(task.id, bot ? bot.id : 'worker', `【受阻】${args.reason}`)
      if (task.activeRoundId) {
        // finishRound announces the failure; a second notice here would be noise.
        await service.finishRound(task.id, { status: 'failed', note: args.reason, expectedRoundId: task.activeRoundId })
      } else {
        await service.notifyOrchestrator(`任务 ${task.id}「${task.title}」受阻：${args.reason}`, { urgent: true, taskId: task.id })
      }
      if (!task.activeRoundId) await store.updateTask(task.id, { status: 'blocked' })
      return `已把 ${task.id} 标记为受阻并通知主控。`
    },
  })

  register({
    name: 'session_list',
    description: '列出与任务板相关的会话（bot 私聊、任务轮次），用于了解协作中的其他工作。只返回元数据，不返回对话内容。',
    roles: ['worker', 'orchestrator'],
    parameters: { limit: { type: 'number', description: '最多返回多少条，默认 20' } },
    async run({ args, store }) {
      const [bindings, tasks, bots] = await Promise.all([store.listBindings(), store.listTasks(), store.listBots()])
      const botName = new Map(bots.map((bot) => [bot.id, bot.name]))
      const taskTitle = new Map(tasks.map((task) => [task.id, task.title]))
      const rows = bindings.map((binding) => {
        const owner = binding.botId ? botName.get(binding.botId) || binding.botId : '未绑定'
        const task = binding.taskId ? `${binding.taskId} ${taskTitle.get(binding.taskId) || ''}` : binding.kind === 'workspace' ? '工作区对话' : '私聊'
        return `${binding.sessionId}  ${binding.kind}  ${owner}  ${task}`
      })
      if (!rows.length) return '还没有登记任何会话。'
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 20
      return rows.slice(0, limit).join('\n')
    },
  })

  register({
    name: 'session_get',
    description: '查一个会话属于哪个 bot、对应哪条任务、任务当前状态。用于确认「这个会话是谁在干什么」。不返回对话内容。',
    roles: ['worker', 'orchestrator'],
    parameters: { session_id: { type: 'string', required: true, description: '会话 id' } },
    async run({ args, store }) {
      const bindings = await store.listBindings()
      const binding = bindings.find((item) => item.sessionId === args.session_id)
      if (!binding) {
        const bot = await store.findBotBySession(args.session_id)
        if (!bot) return `没有登记过会话 ${args.session_id}。`
        return `${args.session_id} 是 bot ${bot.id}「${bot.name}」的会话。`
      }
      const bot = binding.botId ? await store.getBot(binding.botId) : null
      const task = binding.taskId ? await store.getTask(binding.taskId) : null
      return [
        `会话 ${binding.sessionId}`,
        `类型：${binding.kind}`,
        `bot：${bot ? `${bot.id}「${bot.name}」` : '无'}`,
        `任务：${task ? `${task.id}「${task.title}」 状态 ${task.status}` : '无'}`,
      ].join('\n')
    },
  })

  async function resolveCurrentWorkspaceId({ args, sessionId, bot, store, service }) {
    const binding = sessionId ? await store.bindingFor(sessionId) : null
    const home = binding?.workspaceId || bot?.workspaceId
    if (args.workspace_id) {
      const norm = await service.normalizeWorkspace(String(args.workspace_id))
      if (!norm || (home && home !== norm)) throw new Error('请在对应工作区操作记忆。')
      return norm
    }
    if (home) return home
    const list = await service.listWorkspaces()
    return list.find((w) => w.default)?.id || list[0]?.id || null
  }

  register({
    name:'task_memory', description:'查询、读取或写入当前绑定任务的经验笔记，不能访问其他任务。',
    roles:['orchestrator','worker'], parameters:taskMemoryFields,
    async run({sessionId,store,service,args,bot}) {
      const binding = bot && sessionId && await store.bindingFor(sessionId)
      return runTaskMemory(service.memory,binding?.taskId,args,bot?.id)
    },
  })

  register({
    name: 'workspace_memory_list',
    description: '列出当前工作区的公共记忆目录（所有人类成员与 Bot 共享的项目共识、约定与决策）。',
    roles: ['orchestrator', 'worker'],
    parameters: { ...lookupFields, workspace_id: { type: 'string', description: '可选：当前工作区 ID 或路径' } },
    async run(ctxArg) {
      if (!ctxArg.service.memory) return '记忆服务未启用。'
      const wsId = await resolveCurrentWorkspaceId(ctxArg)
      if (!wsId) return '无法确定当前工作区。'
      const entries = await ctxArg.service.memory.listWorkspace(wsId,ctxArg.args)
      if (!entries.length) return `工作区 ${wsId} 暂无公共记忆。`
      return entries.map((e) => `- ${e.id} · ${e.title}${e.tags?.length ? ` [${e.tags.join(', ')}]` : ''} — ${e.summary || ''}（更新者：${e.updatedBy}）`).join('\n')
    },
  })

  register({
    name: 'workspace_memory_read',
    description: '读取指定工作区公共记忆条目的完整正文。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      id: { type: 'string', required: true, description: '记忆条目 ID，例如 mem-xxxxxxxx' },
      workspace_id: { type: 'string', description: '可选：工作区 ID，默认当前工作区' },
    },
    async run(ctxArg) {
      if (!ctxArg.service.memory) return '记忆服务未启用。'
      const wsId = await resolveCurrentWorkspaceId(ctxArg)
      if (!wsId) return '无法确定当前工作区。'
      const entry = await ctxArg.service.memory.readWorkspace(wsId, ctxArg.args.id, true)
      if (!entry) return `工作区 ${wsId} 下没有记忆条目 ${ctxArg.args.id}。`
      return describeEntry(entry)
    },
  })

  register({
    name: 'workspace_memory_write',
    description: '新增或更新一条工作区公共记忆（沉淀项目级架构决策、接口约定、环境说明，供全体成员与 Bot 共享）。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      id: { type: 'string', description: '可选：更新已有条目时填其 ID，新建留空' },
      title: { type: 'string', required: true, description: '记忆标题' },
      ...relationFields,
      content: { type: 'string', required: true, description: 'Markdown 格式正文' },
      tags: { type: 'array', items: { type: 'string' }, description: '可选标签列表' },
      workspace_id: { type: 'string', description: '可选：工作区 ID，默认当前工作区' },
    },
    async run(ctxArg) {
      if (!ctxArg.service.memory) return '记忆服务未启用。'
      const wsId = await resolveCurrentWorkspaceId(ctxArg)
      if (!wsId) return '无法确定当前工作区。'
      const binding = ctxArg.sessionId ? await ctxArg.store.bindingFor(ctxArg.sessionId) : null
      const saved = await ctxArg.service.memory.writeWorkspace(wsId, {
        id: ctxArg.args.id,
        title: ctxArg.args.title,
        content: ctxArg.args.content,
        tags: ctxArg.args.tags, topic:ctxArg.args.topic, relations:ctxArg.args.relations,
        updatedBy: ctxArg.bot ? `${ctxArg.bot.name}(${ctxArg.bot.id})` : 'agent',
        source: binding?.taskId || binding?.roomId || ctxArg.sessionId || null,
      })
      return `已写入工作区公共记忆 ${saved.id}「${saved.title}」。`
    },
  })

  register({
    name: 'bot_memory_list',
    description: '列出你自己的私有长期记忆目录（跨会话沉淀的个人经验、工作习惯与踩坑记录）。',
    roles: ['orchestrator', 'worker'],
    parameters: lookupFields,
    async run({ args, bot, service, sessionId, store }) {
      if (!service.memory) return '记忆服务未启用。'
      if (!bot) return '当前会话未绑定 Bot，无私有记忆。'
      const inWorkspace = (await store.bindingFor(sessionId))?.workspaceId || bot.workspaceId || null
      const entries = await service.memory.listBot(bot.id,{...args,inWorkspace})
      if (!entries.length) return '你还没有私有记忆。'
      return entries.map((e) => `- ${e.id} · ${e.title}${e.workspaceId ? ` (ws:${e.workspaceId})` : ''} — ${e.summary || ''}`).join('\n')
    },
  })

  register({
    name: 'bot_memory_read',
    description: '读取你自己某条私有长期记忆的完整正文。',
    roles: ['orchestrator', 'worker'],
    parameters: { id: { type: 'string', required: true, description: '记忆条目 ID' } },
    async run({ args, bot, service, sessionId, store }) {
      if (!service.memory) return '记忆服务未启用。'
      if (!bot) return '当前会话未绑定 Bot。'
      const inWorkspace = (await store.bindingFor(sessionId))?.workspaceId || bot.workspaceId || null
      const entry = await service.memory.readBot(bot.id, args.id,inWorkspace, true)
      if (!entry) return `没有找到私有记忆 ${args.id}。`
      return describeEntry(entry)
    },
  })

  register({
    name: 'bot_memory_write',
    description: '新增或更新你自己的私有长期记忆（记录个人可复用的经验、排查技巧、用户偏好）。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      id: { type: 'string', description: '可选：更新已有条目时填其 ID' },
      title: { type: 'string', required: true, description: '记忆标题' },
      ...relationFields,
      content: { type: 'string', required: true, description: 'Markdown 格式正文' },
      workspace_id: { type: 'string', description: '可选：当前工作区 ID，默认限定当前项目' },
    },
    async run({ args, bot, sessionId, store, service }) {
      if (!service.memory) return '记忆服务未启用。'
      if (!bot) return '当前会话未绑定 Bot。'
      const binding = sessionId ? await store.bindingFor(sessionId) : null
      const inWorkspace = binding?.workspaceId || bot.workspaceId || null
      if (args.workspace_id && args.workspace_id !== inWorkspace) return '请在对应工作区操作记忆。'
      const saved = await service.memory.writeBot(bot.id, {
        id: args.id,
        title: args.title,
        content: args.content,
        workspaceId: inWorkspace, inWorkspace, topic:args.topic, relations:args.relations,
        updatedBy: `${bot.name}(${bot.id})`,
        source: binding?.taskId || binding?.roomId || sessionId || null,
      })
      return `已写入私有记忆 ${saved.id}「${saved.title}」。`
    },
  })

  register({
    name: 'room_read',
    description: '读取指定群聊（或当前任务关联来源群聊）的最近讨论消息。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      room_id: { type: 'string', description: '群聊 ID，例如 room-001；留空时尝试读取当前会话/任务关联的群聊' },
      before_seq: { type: 'number', description: '可选，只读该序号之前的历史消息' },
      limit: { type: 'number', description: '最多返回几条消息，默认 30' },
    },
    async run({ args, sessionId, store, service }) {
      const rooms = service.rooms?.()
      if (!rooms) return '群聊服务未启用。'
      let roomId = args.room_id ? String(args.room_id).trim() : ''
      if (!roomId && sessionId) {
        const binding = await store.bindingFor(sessionId)
        if (binding?.roomId) roomId = binding.roomId
        else if (binding?.taskId) {
          const task = await store.getTask(binding.taskId)
          if (task?.sourceRoomId) roomId = task.sourceRoomId
        }
      }
      if (!roomId) return '请提供 room_id，当前会话没有关联群聊。'
      const room = await store.getRoom(roomId)
      if (!room) return `群聊 ${roomId} 不存在。`
      const msgs = await rooms.listMessages(roomId, { beforeSeq:args.before_seq ?? null, limit: Number(args.limit) || 30 })
      if (!msgs.length) return `群聊「${room.title}」暂无消息。`
      return `【群聊 · ${room.title} (${room.id})】\n` +
        msgs.map((m) => `#${m.seq} [${m.sender?.name || '成员'}] ${m.text}`).join('\n')
    },
  })

  register({
    name: 'room_post',
    description: '以当前 Bot 自己的身份主动向关联群聊发送一条消息（汇报关键进展、提问或 @同群其他 Bot 接力）。',
    roles: ['orchestrator', 'worker'],
    parameters: {
      text: { type: 'string', required: true, description: '要在群里主动说的话（面向多人阅读，简洁清晰）' },
      room_id: { type: 'string', description: '群聊 ID，例如 room-001；留空时自动发送到当前会话或任务关联的来源群聊' },
    },
    async run({ args, bot, sessionId, store, service }) {
      const rooms = service.rooms?.()
      if (!rooms || typeof rooms.postProactiveBotMessage !== 'function') return '群聊服务未启用。'
      if (!bot) return '当前会话未绑定具体 Bot，无法以 Bot 身份主动发群消息。'
      let roomId = args.room_id ? String(args.room_id).trim() : ''
      let backingSessionId = sessionId || null
      if (!roomId && sessionId) {
        const binding = await store.bindingFor(sessionId)
        if (binding?.roomId) roomId = binding.roomId
        else if (binding?.taskId) {
          const task = await store.getTask(binding.taskId)
          if (task?.sourceRoomId) roomId = task.sourceRoomId
        }
      }
      if (!roomId) return '请提供 room_id，当前任务或会话没有关联群聊。'
      const msg = await rooms.postProactiveBotMessage(roomId, {
        bot,
        text: args.text,
        backingSessionId,
      })
      if (!msg) return `群聊 ${roomId} 不存在或消息为空。`
      return `已在群聊 ${roomId} 主动发送消息（#${msg.seq}）。`
    },
  })

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
}
