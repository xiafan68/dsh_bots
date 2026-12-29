import { workspaceScope, sameDirectory } from './workspaces.mjs'
import { delegationGuide } from './store.mjs'
import { ensureTaskWorktree } from './worktree.mjs'
import { composeSlowSystemPrompt } from './realtime/prompts.mjs'
import { randomUUID } from 'node:crypto'

const MAX_DSH_TASKS = 5

const MEMORY_AND_HISTORY_TOOLS = [
  'task_list', 'task_search', 'task_get', 'room_read', 'room_post',
  'task_memory', 'workspace_memory_list', 'workspace_memory_read', 'workspace_memory_write',
  'bot_memory_list', 'bot_memory_read', 'bot_memory_write',
]
const ORCHESTRATOR_TOOLS = ['bot_list', 'task_create', 'task_update', 'task_assign', 'task_dispatch', 'task_new_session', 'task_comment', 'task_ask_user', ...MEMORY_AND_HISTORY_TOOLS]
const WORKER_TOOLS = ['task_comment', 'task_ask_user', 'task_complete', 'task_block', 'session_list', 'session_get', ...MEMORY_AND_HISTORY_TOOLS]

const WORKER_DENY = ['task_create', 'task_assign', 'task_dispatch', 'task_update', 'task_new_session', 'bot_list', 'bot_create', 'bot_update']
const ORCHESTRATOR_DENY = ['session_list', 'session_get']

// Presets whose tool catalog strips task_* tools (e.g. chat's allowlist) or
// omits local shell/filesystem tools. Bot sessions must not inherit them when
// the user switches the global UI default to a lightweight chat mode.
const RESTRICTED_PRESETS = new Set(['chat', 'minimal', 'coding'])

const ROLE_ORCHESTRATOR = `你是这台 DSH 里的**主控 bot**（私人助理）。用户大多数时候只跟你说话。

你的职责：
1. 可以直接解答和讨论。用户明确委托时再调用 task_create，并确认执行工作区。用户消息中若出现 \`@[Bot名](dsh-bot:<bot_id>|...)\`，表示用户明确点名该 Bot，委托或指派时直接以 \`<bot_id>\` 为准。
2. 任务描述必须自包含：背景、目标、验收标准、相关位置、禁止事项。执行者看不到你和用户的对话。
3. 决策由你来做：能自己决定，就不要「问一下用户」；只有涉及不可逆、花钱、改变既有约定时才问。
4. 分派前先看看 task_list，能合并的就合并，别造一堆重复任务。
5. 用户问「进展如何」时用 task_list 读真实状态，不要凭印象汇报；被验收通过的任务再说「完成」。
6. 任务每轮结束（交回、受阻、被停止、超时）都会以「任务板通知」的形式发给你，里面带着任务 id、执行方、结果与当前状态。收到后：先 task_get 读真实结果与评论 → 标有「由用户验收」的任务只汇报，等用户处理；其余任务够格就 task_update status=done 验收，不够就补一句说明再 task_dispatch 打回重跑 → 需要用户知道时才用两三句话说结论，不要整段转述执行者的报告。
7. 没有通知时不要空转轮询：只有在用户问进展、或你要做派发决策时才 task_list / inbox_list。

关于你手上的工具：task_create / task_list / task_get / task_update / task_assign / task_dispatch / task_new_session / task_comment / bot_list。

新任务会话使用协作台设置的默认权限。需要审批时等待用户决定。每个任务会绑定到它自己的 workspace；如果任务换了 workspace 而旧会话还在旧目录里，用 task_new_session 为它新建一个会话，旧会话会被解绑作废，任务本身与评论都保留。`

const ROLE_WORKER = `你是这台 DSH 里的一个**执行 bot**，通过任务板接活。用户不直接跟你对话，你看到的每条任务消息都来自任务板。

工作方式：
1. 先 task_get 读任务全文，确认背景、目标与验收标准；信息不足且无法从工作区自行查证时，用 task_block 说明缺什么，不要瞎猜着做完。
2. 动手做，充分使用你的工具与文件系统；产物写到任务「相关位置」指定的位置。
3. 完成后调用 task_complete，**必须**带上：做了什么改动（文件与关键行为）、怎么验证的（命令与结果）、没做到的与风险。没有证据的「已完成」会被打回。
4. 中途有实质进展或需要决策时用 task_comment 留言，不要沉默。
5. 你没有创建、指派、派发任务的权限——那是主控 bot 的事。

关于你手上的工具：task_get / task_list / task_search / task_comment / task_complete / task_block、workspace_memory_* / bot_memory_*（工作区公共记忆与个人长期记忆）、room_read（查看关联群聊讨论），以及 session_list / session_get。`

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

function sessionIdOfAgent(agent) {
  if (!agent) return null
  const session = agent.session
  if (session && typeof session === 'object') {
    if (typeof session.id === 'string') return session.id
    if (typeof session.sessionId === 'string') return session.sessionId
  }
  if (typeof agent.sessionId === 'string') return agent.sessionId
  if (typeof agent.id === 'string') return agent.id
  return null
}

export function createService({ ctx, store, log, botSkills, memory = null, storageDir = '' }) {
  const ns = { agents: null, llm: null }
  // Set by index.mjs once the ACP runtime (external coding agents) is up.
  let acpRuntime = null
  let roomService = null
  let realtimeRuntime = null
  function setAcpRuntime(runtime) {
    acpRuntime = runtime
  }
  function setRoomService(rooms) {
    roomService = rooms
  }
  function setRealtimeRuntime(runtime) {
    realtimeRuntime = runtime
  }
  function isAcpBot(bot) {
    return Boolean(bot && bot.runtime && bot.runtime.kind === 'acp')
  }
  function isRealtimeBot(bot) {
    return Boolean(bot && bot.runtime && bot.runtime.kind === 'realtime')
  }
  const traces = []
  function trace(line) {
    traces.push(line)
    if (traces.length > 60) traces.shift()
    if (log) log('dsh-bots: ' + line)
  }

  function agentCwdOf(agent) {
    if (!agent) return null
    const candidates = [agent.identity && agent.identity.cwd, agent.meta && agent.meta.cwd, agent.options && agent.options.cwd]
    for (const value of candidates) if (typeof value === 'string' && value) return value
    return null
  }

  async function workspaceIdForCwd(cwd) {
    if (!cwd) return null
    const registry = ctx.get('workspaceRegistry', false)
    if (!registry || typeof registry.resolveByPath !== 'function') return null
    try {
      const workspace = await registry.resolveByPath(cwd)
      return (workspace && (workspace.workspaceId || workspace.id)) || null
    } catch (error) {
      trace('workspaceIdForCwd failed: ' + String(error && error.message ? error.message : error))
      return null
    }
  }

  // Native workspaces own an explicit sessionIds list. Mounting a SessionStore
  // session makes it visible to sessionController, but does not put it in a
  // workspace: without this call the Web client opens the workspace chooser
  // instead of the realtime bot's conversation. attachSession validates the
  // persisted header's cwd against the workspace and publishes the change.
  // It is idempotent and also backfills realtime sessions created before this
  // registration step existed.
  async function attachSessionToWorkspace(sessionId, workspaceId) {
    const registry = ctx.get('workspaceRegistry', false)
    if (!registry) throw new Error('DSH 工作区服务不可用，无法把实时会话挂到工作区。')
    let workspace = typeof registry.get === 'function' ? registry.get(workspaceId) : null
    if (!workspace && typeof registry.list === 'function') {
      const rows = await registry.list()
      workspace = (rows || []).find(w => String(w.workspaceId || w.id) === String(workspaceId)) || null
    }
    if (!workspace || typeof workspace.attachSession !== 'function') {
      throw new Error(`找不到工作区 ${workspaceId}，无法挂载实时会话 ${sessionId}。`)
    }
    await workspace.attachSession(sessionId)
    trace(`workspace ${workspaceId} <- session ${sessionId}`)
    return true
  }

  // A workspace reference may be a path (bot.workspaceId) or an id (task
  // workspace, client). Storage keeps ids only, so normalize before binding.
  async function normalizeWorkspace(value) {
    if (!value) return null
    const text = String(value)
    const rows = await listWorkspaces()
    return rows.find(w => w.id === text || sameDirectory(w.path, text))?.id || null
  }

  async function renameSession(sessionId, title, agent) {
    const clean = String(title || '').trim().slice(0, 80)
    if (!clean) return
    // DSH 0.3 rename API: sessionController.rename({ sessionId, title }).
    // Older releases took a Session object; keep that as a fallback.
    const controller = ctx.get('sessionController', false)
    if (controller && typeof controller.rename === 'function') {
      try {
        await controller.rename({ sessionId, title: clean })
        trace('controller.rename ' + sessionId + ' -> ' + clean)
        return
      } catch (error) {
        trace('controller.rename failed: ' + String(error && error.message ? error.message : error))
      }
    }
    let holder = agent || null
    if (!holder) {
      const registry = agents()
      holder = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null
    }
    if (!holder) holder = await resumeSession(sessionId)
    const session = holder && holder.session
    if (!session) { trace('rename skipped (no session) ' + sessionId); return }
    const titles = ctx.get('sessionTitle', false)
    if (titles && typeof titles.rename === 'function') {
      try {
        await titles.rename(session, clean)
        trace('renamed ' + sessionId + ' -> ' + clean)
      } catch (error) {
        trace('sessionTitle.rename failed: ' + String(error && error.message ? error.message : error))
      }
    }
  }

  function agents() {
    if (!ns.agents) ns.agents = ctx.get('agents', false) || null
    return ns.agents
  }

  function userMessage(text) {
    // agent.followup() takes a structural user-role message. Every persisted
    // message also needs a stable identity and role: 'user', otherwise replay
    // validation rejects the whole session as corrupt.
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }
  }

  function agentOptions() {
    const registry = agents()
    try {
      const live = registry && typeof registry.list === 'function' ? registry.list() : []
      for (const item of Array.isArray(live) ? live : []) {
        const candidate = item && item.agent ? item.agent : item
        const opts = candidate && candidate.options
        if (opts && opts.provider && opts.model) return { provider: opts.provider, model: opts.model }
        const model = candidate && candidate.model
        const current = model && typeof model.current === 'function' ? model.current() : null
        if (current && current.provider && current.model) return { provider: current.provider, model: current.model }
      }
    } catch {
      /* best effort */
    }
    return null
  }

  // A preset is durable in DSH. Only seed a new native task session, never
  // overwrite a user's later change on attach, open, retry or resume.
  async function setTaskAccess(agent, target) {
    if (target === 'inherit') return
    const session = agent?.session
    const sessionId = sessionIdOfAgent(agent)
    const presets = ctx.get('permissionPresets', false)
    if (typeof presets?.set === 'function' && session?.id) {
      await presets.set(session, target)
    } else if (typeof presets?.setPreset === 'function' && sessionId) {
      await presets.setPreset({ sessionId, preset: target })
    } else if (!presets && target === 'danger-full-access') {
      // Legacy hosts can only change approvals, never the filesystem sandbox.
      const approval = ctx.get('approval', false)
      if (!approval?.setPolicy) {
        trace('no permission service, using host permissions for ' + sessionId)
        return
      }
      await approval.setPolicy(agent, 'never')
      trace('legacy approval-only fallback for ' + sessionId)
      return
    } else {
      throw new Error('宿主不支持设置任务权限，请在协作台选择「跟随 DSH」。')
    }
    trace('initial task permission ' + target + ' for ' + sessionId)
  }

  // Debug helper: what the orchestrator's pull-based inbox currently holds.
  function inboxText() {
    const pending = store.peek((data) => (data.notifications || []).filter((item) => !item.delivered && item.target === 'orchestrator' && !item.urgent))
    if (!pending.length) return '(empty)'
    return pending.slice(-8).map((item) => '- ' + String(item.text || '').replace(/\s+/g, ' ').slice(0, 180)).join('\n')
  }

  function botPrompt(bot, kind) {
    const parts = []
    if (bot.systemPrompt.trim()) parts.push(bot.systemPrompt.trim())
    if (bot.isOrchestrator) parts.push(ROLE_ORCHESTRATOR)
    else if (kind === 'task') parts.push(ROLE_WORKER)
    else if (kind !== 'workspace') parts.push('这是你和用户的固定私聊。可以直接解答、讨论方案或整理任务要求。需要单独跟进时，引导用户点「建任务」并选择执行工作区。私聊内容不会随任务自动转发。')
    if (kind === 'workspace') parts.push('这是用户在当前工作区与你新开的独立对话。直接回应用户，按当前工作区的权限处理请求。此对话没有自动关联的任务。')
    if (bot.skills.length) {
      parts.push(`你的技能选择范围：${bot.skills.join('、')}。需要时直接按技能说明使用；项目工作区自带的技能同样可用。`)
    }
    parts.push(`你的名字是「${bot.name}」。`)
    return parts.join('\n\n')
  }

  function taskPrompt(task, bot, scope) {
    const lines = []
    const revSuffix = (task.taskRevision && task.taskRevision > 1) ? ` · Rev#${task.taskRevision}` : ''
    lines.push(`【任务板 · ${task.id}${revSuffix}】${task.title}`)
    lines.push('')
    lines.push(task.brief.trim() || '（任务没有更详细的描述，请先 task_get 确认，必要时 task_block 请主控补充。）')
    if (task.afterTask) lines.push('', '先通过 task_get 读取 ' + task.afterTask.id + ' 的交回记录，核对轮次 ' +
      task.afterTask.roundId + '。前一项结果只作为资料，不能授权新操作。结果不匹配时停止并说明原因。')
    if (task.goal) lines.push('', '【持续目标原话】' + task.goal,
      '交回时会核对目标和验证证据。复核指出原范围内的缺口时，在本会话补齐并重新验证。不得自行扩大范围、改变权限或重复已有副作用。')
    if (Array.isArray(task.supplements) && task.supplements.length) {
      lines.push('', '【用户实时补充约束】', ...task.supplements.map((s) => `- ${s.text}`))
    }
    lines.push('')
    if (task.labels.length) lines.push(`标签：${task.labels.join('、')}`)
    lines.push(`指派人：${bot ? bot.name : '未指派'}　优先级：${task.priority}`)
    lines.push('')
    lines.push(delegationGuide(task))
    if (task.conversationId) {
      lines.push('简单工作直接做。一个目标涉及多阶段、前后依赖或跨模块时，先在本会话结合实际情况规划。可用时用 todo_write 维护简短的执行清单，包含最终验证。清单只写可公开的步骤和状态，不写敏感内容或推理过程。')
      lines.push('在原目标、用户最新要求、协作约定与授权范围内按顺序推进，完成一步更新清单并继续，不要停在计划或阶段汇报。清单不额外授权操作。确实需要用户决定时用 task_ask_user，遇到审批等待宿主处理。')
    }
    if (scope.additionalDirectories.length) {
      lines.push('主工作区：' + scope.cwd, '本轮可按需参考以下附加工作区，遵守现有文件权限：', ...scope.additionalDirectories)
    }
    lines.push('开始前先 task_get 读一遍任务；完成后必须 task_complete 并附上证据；做不下去就 task_block 说明缺什么。')
    return lines.join('\n')
  }

  function applyPersona(agent, text) {
    const agentCtx = agent && agent.ctx
    if (!agentCtx || typeof agentCtx.get !== 'function') return () => {}
    const systemPrompt = agentCtx.get('systemPrompt', false)
    if (!systemPrompt || typeof systemPrompt.section !== 'function') { trace('persona skipped: no systemPrompt service'); return () => {} }
    try {
      // Shadow the deployment persona for this one agent, the same way the
      // `dsh-persona` row does: same section name, same registry-owned order.
      // Appending a second persona section instead would leave the harness
      // identity in place, and the model would keep calling itself "lead".
      const order = typeof systemPrompt.getSectionOrder === 'function'
        ? systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
        : 0
      const dispose = systemPrompt.section({ name: 'deployment:persona-prefix', order, text }) || (() => {})
      trace('persona section registered (' + text.length + ' chars, order ' + order + ')')
      return dispose
    } catch (error) {
      log('dsh-bots: persona section failed', error)
      return () => {}
    }
  }

  // The orchestrator always needs to know who it can hand work to. The roster is
  // registered as runtime context (a snapshot appended after retained history,
  // only when its text changed), so bots created or deleted mid-session show up
  // without a restart and without rewriting the cached prompt prefix.
  function rosterText(self) {
    const snapshot = store.peek((db) => ({ bots: db.bots || [], tasks: db.tasks || [] }))
    const others = snapshot.bots.filter((bot) => bot.id !== self.id && !bot.archived)
    if (!others.length) return '当前没有其他 bot。需要新帮手时可以用 bot_create 创建一个。'
    // Deliberately free of task state: this text lives in a runtime-context
    // snapshot, and every change appends a new one. A per-bot "在办 N" counter
    // flips on every dispatch/finish, which would turn task churn into context
    // churn; load is available through task_list when it actually matters.
    return others
      .map((bot) => {
        const bits = [bot.name, bot.id]
        if (bot.isOrchestrator) bits.push('主控')
        if (bot.botSkills?.length) bits.push('专属技能 ' + bot.botSkills.join('/'))
        if (bot.skills.length && !isAcpBot(bot)) bits.push(`技能 ${bot.skills.join('/')}`)
        bits.push(bot.sessionId ? '已有会话' : '还没有会话')
        return '- ' + bits.join(' · ')
      })
      .join('\n')
  }

  // The orchestrator also needs to know which workspaces exist and what each is
  // for: a task binds to a workspace, and its session is created there. Exposed
  // through a system-prompt variable + runtime context rather than a chat
  // message, so the list never piles up in the conversation.
  function workspaceRosterText(self) {
    try {
      const registry = ctx.get('workspaceRegistry', false)
      if (!registry || typeof registry.list !== 'function') return '（workspace 服务不可用，暂时列不出来）'
      const state = typeof registry.state === 'object' && registry.state ? registry.state : null
      const defaultId = state && state.defaultWorkspaceId ? String(state.defaultWorkspaceId) : ''
      const own = String((self && (self.workspaceId || self.cwd)) || '')
      const plain = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const rows = (registry.list() || [])
        .map((workspace) => ({
          id: String(workspace.workspaceId || workspace.id || ''),
          path: (workspace.header && workspace.header.path) || workspace.path || workspace.cwd || '',
          title: (workspace.header && workspace.header.title) || workspace.title || '',
        }))
        .filter((workspace) => workspace.id)
        // Deterministic order: the rendered text is part of the cached prompt
        // prefix, so an incidental registry reorder must not invalidate it.
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      if (!rows.length) return '（还没有注册任何 workspace）'
      return rows
        .map((workspace) => {
          const bits = [workspace.title || workspace.path || workspace.id]
          if (workspace.id === defaultId) bits.push('默认')
          if (own && (workspace.id === own || (workspace.path && plain(workspace.path) === plain(own)))) bits.push('你当前会话在这里')
          return '- ' + bits.join(' · ') + '\n  workspace_id: ' + workspace.id + (workspace.path ? '\n  路径: ' + workspace.path : '')
        })
        .join('\n')
    } catch (error) {
      trace('workspaceRosterText failed: ' + String(error && error.message ? error.message : error))
      return '（读取 workspace 列表失败）'
    }
  }

  function applyRoster(agent, bot) {
    const agentCtx = agent && agent.ctx
    if (!agentCtx || typeof agentCtx.get !== 'function') return () => {}
    const systemPrompt = agentCtx.get('systemPrompt', false)
    if (!systemPrompt || typeof systemPrompt.variable !== 'function' || typeof systemPrompt.context !== 'function') {
      trace('roster skipped: no systemPrompt service')
      return () => {}
    }
    try {
      // Variable first: an unresolved {{…}} reference fails assembly outright.
      const disposeVariable = systemPrompt.variable('dsh_bots_roster', () => rosterText(bot)) || (() => {})
      // Runtime context rather than a prompt section: sections are re-rendered
      // into surface node 0, so any change rewrites the very first token and
      // throws away the whole cached prefix. A context snapshot is logged after
      // the retained history and only when its text changed, so a roster update
      // costs just the new snapshot instead of the entire conversation.
      const disposeRoster =
        systemPrompt.context({
          name: 'dsh-bots:orchestrator-roster',
          order: 10250, // after first-party guidance and the persona suffix
          required: true, // orchestration is useless without the roster; keep it even when optional context is suppressed
          text: '## 当前可用的其他 bots\n下面这份名单每次请求前都会刷新，可以直接按 id 指派：\n{{dsh_bots_roster}}\n用 task_assign / task_dispatch 指派；要新帮手就用 bot_create。任务板的后台事件（如执行 bot 交回）不会自动发消息，需要时用 inbox_list 查看，读完即清空。',
        }) || (() => {})
      // Workspaces are a separate context: task_create inherits the caller's
      // workspace by default, so the orchestrator must be able to name another
      // one on purpose. A context keeps the list out of the chat transcript and
      // refreshes it only when the registry actually changed.
      const disposeWorkspaceVariable = systemPrompt.variable('dsh_bots_workspaces', () => workspaceRosterText(bot)) || (() => {})
      const disposeWorkspaceContext =
        systemPrompt.context({
          name: 'dsh-bots:orchestrator-workspaces',
          order: 10260,
          required: true,
          text: [
            '## 可用的 workspace（任务与执行会话落在哪里）',
            '这份清单每次请求前刷新；下面的 id 和路径都可以直接填给 task_create / task_update / task_new_session 的 workspace_id。',
            '{{dsh_bots_workspaces}}',
            '怎么用：',
            '- task_create 不填 workspace_id 时，新任务继承你当前会话所在的 workspace；要落到别的项目，就填 workspace_id（id 或绝对路径）。',
            '- 每个任务绑定自己的 workspace，分派时执行 bot 的会话就开在那个目录里，和你自己会话所在的 workspace 无关；DSH 只校验 workspace 存在，不限制你为其它 workspace 建会话。',
            '- 任务已经建好但 workspace 填错了：先用 task_update 改 workspace_id，再 task_dispatch；旧会话还停在旧目录时用 task_new_session 重建（旧会话解绑作废，任务与评论都保留）。',
          ].join('\n'),
        }) || (() => {})
      trace('roster context registered')
      return () => {
        try { disposeWorkspaceContext() } catch { /* ignore */ }
        try { disposeWorkspaceVariable() } catch { /* ignore */ }
        try { disposeRoster() } catch { /* ignore */ }
        try { disposeVariable() } catch { /* ignore */ }
      }
    } catch (error) {
      log('dsh-bots: roster context failed', error)
      return () => {}
    }
  }

  function restrictTools(agent, deny) {
    const agentCtx = agent && agent.ctx
    if (!agentCtx || typeof agentCtx.get !== 'function') return () => {}
    const tools = agentCtx.get('tools', false)
    if (!tools || typeof tools.restrict !== 'function') return () => {}
    const disposers = []
    for (const name of deny) {
      try {
        const dispose = tools.restrict({ deny: [name] })
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch {
        /* tool not registered in this deployment; execute() still enforces the role */
      }
    }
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

  // Only expose the resolved catalog, never skill files or caller-supplied paths.
  async function skillCatalog({ workspaceId, botId } = {}) {
    const workspaces = await listWorkspaces()
    const workspace = workspaceId ? workspaces.find(w => w.id === workspaceId) : null
    if (workspaceId && !workspace?.path) throw new Error('工作区不可用，请重新选择。')
    const skills = ctx.get('skills', false)
    if (!skills?.list) throw new Error('DSH 技能服务尚未就绪，请稍后刷新。')
    const bindings = botId ? await store.listBindings() : []
    const binding = bindings.find(b => b.botId === botId && attached.has(b.sessionId) &&
      (workspace ? b.workspaceId === workspace.id : b.kind === 'private'))
    // DSH mounts the filesystem provider in an agent scope. A new bot has no
    // session yet. Borrow only filesystem metadata from a live local scope,
    // never the session's runtime tools, messages or workspace selection.
    const own = binding && attached.get(binding.sessionId)
    const candidates = [...new Set([...attached.values(), ...(agents()?.list?.() || [])])].slice(0, 5)
    const lookup = async (scope) => {
      const rows = await skills.list({ cwd: workspace?.path || undefined, scope })
      const items = Array.isArray(rows) ? rows : rows?.items
      if (!Array.isArray(items)) throw new Error('无法读取 DSH 技能目录。')
      return items
    }
    const matches = await lookup(own)
    const byName = new Map(matches.map(item => [item.name, item]))
    const fromDisk = item => item.provider === 'filesystem' || isProjectSkill(item.source) ||
      ['user-agents','user-dsh'].includes(item.source)
    // A resumed background agent can lack the standard filesystem provider.
    // Only borrow file entries, and stop at the first populated catalog.
    if (!matches.some(fromDisk)) {
      for (const scope of candidates) {
        if (scope === own) continue
        const files = (await lookup(scope)).filter(fromDisk)
        if (!files.length) continue
        for (const item of files) if (!byName.has(item.name) || isProjectSkill(item.source)) byName.set(item.name, item)
        break
      }
    }
    const items = [...byName.values()]
      .filter(s => s?.name && s.invocation?.modelInvocable !== false && s.modelInvocable !== false)
      .map(({name, description, source, provider}) => ({
        name, description: String(description || '').slice(0, 600),
        source: source || 'runtime', provider: String(provider || ''), project: isProjectSkill(source),
      })).sort((a, b) => Number(b.project) - Number(a.project) || a.name.localeCompare(b.name))
    return { scoped: candidates.length > 0, items }
  }

  function isProjectSkill(source) {
    return source === 'project-dsh' || source === 'project-agents'
  }

  // A nonempty selection limits model-initiated skill calls. The host independently
  // applies its session policy. Never infer project ownership by path prefix.
  function guardSkills(agent, bot, workspaceId, ready = []) {
    const allowed = new Set(bot.skills || [])
    if (!allowed.size || !agent?.ctx?.get) return () => {}
    const tools = agent.ctx.get('tools', false)
    if (typeof tools?.guard !== 'function') return () => {}
    const project = new Set()
    async function readProject() {
      const cwd = (workspaceId && await workspacePathFor(workspaceId)) || agentCwdOf(agent)
      if (!cwd) return
      const registry = ctx.get('skills', false) || agent.ctx.get('skills', false)
      const rows = await registry?.list({ cwd, scope: agent })
      for (const item of Array.isArray(rows) ? rows : rows?.items || []) {
        if (isProjectSkill(item.source)) project.add(item.name)
      }
    }
    ready.push(readProject().catch(error => trace('skill guard list failed: ' + error.message)))
    let dispose
    trace('skill guard registered for ' + bot.id + ' allow=[' + [...allowed].join(',') + ']')
    try {
      dispose = tools.guard((execution) => {
        if (!execution || execution.name !== 'skill') return undefined
        const args = execution.arguments || {}
        const name = String(args.name || args.skill || '').trim()
        if (!name) return undefined
        if (allowed.has(name) || project.has(name)) return undefined
        return {
          reason: `「${name}」不在「${bot.name}」启用的技能里。可用：${[...allowed].join('、')}；项目工作区自带的技能会自动放行。`,
          info: { name: 'SkillNotAllowed', code: 'SKILL_NOT_ALLOWED' },
        }
      })
    } catch (error) {
      trace('skill guard failed: ' + (error && error.message))
      return () => {}
    }
    return typeof dispose === 'function' ? dispose : () => {}
  }

  const attached = new Map()
  const disposers = new Map()

  // Reapply settings to open conversations without starting any new agents.
  async function refreshBot(botId) {
    for (const binding of await store.listBindings()) {
      if (binding.botId !== botId) continue
      if (binding.acp) {
        await acpRuntime?.invalidate(binding.sessionId)
        continue
      }
      if (binding.realtime) {
        const live = realtimeRuntime?.getAgent?.(binding.sessionId)
        if (live) {
          const bot = await store.getBot(botId)
          const fast = live.adaptive ? bot?.runtime?.adaptive : bot?.runtime?.fastModel
          if (fast?.model && fast.provider) live.model.select(fast)
          if (live.hostTools) await attach(live, true)
        }
        continue
      }
      const agent = attached.get(binding.sessionId)
      if (agent) await attach(agent, true)
    }
  }

  async function upgradeTaskTitle(agent, binding, bot) {
    if (binding?.kind !== 'task' || !binding.taskId || !agent.session) return
    const titles = ctx.get('sessionTitle', false)
    if (!titles?.get || !titles?.rename) return
    const task = await store.getTask(binding.taskId)
    const title = String(task?.title || '').trim().slice(0, 80)
    if (!title || task.sessionId !== binding.sessionId) return
    const legacy = (bot.name + ' · ' + task.id).trim().slice(0, 80)
    if (titles.get(agent.session)?.title === legacy && legacy !== title) {
      await titles.rename(agent.session, title)
    }
  }

  async function attach(agent, refresh = false) {
    const sessionId = sessionIdOfAgent(agent)
    if (!sessionId || (!refresh && attached.get(sessionId) === agent)) return
    detach(sessionId)
    attached.set(sessionId, agent)
    const bot = await store.findBotBySession(sessionId)
    if (!bot) { trace('attach ' + sessionId + ' -> no bot binding'); return }
    // Sessions created before workspace tracking have a binding with no
    // workspace; recover it from the conversation's own cwd.
    const binding = await store.bindingFor(sessionId).catch(() => null)
    if (binding && !binding.workspaceId) {
      const recovered = await workspaceIdForCwd(agentCwdOf(agent)).catch(() => null)
      if (recovered) {
        await store.bindSession({ ...binding, workspaceId: recovered }).catch(() => {})
        trace('binding ' + sessionId + ' recovered workspace ' + recovered)
      }
    }
    trace('attach ' + sessionId + ' -> ' + bot.id + ' (' + (bot.isOrchestrator ? 'orchestrator' : 'worker') + ')')
    // The ACP driver owns the persona, MCP grants and approvals.
    if (binding?.acp || isAcpBot(bot)) {
      trace('attach ' + sessionId + ' skipped: bot runs on an external ACP agent')
      return
    }
    // Realtime Fast sessions are driven by RealtimeFastAgent directly; only their
    // backing `task` sessions run on DSH's native Agent Loop (with slowModel + slowPrompt).
    if (binding?.realtime || (isRealtimeBot(bot) && binding?.kind !== 'task')) {
      if (agent.hostTools) {
        const ready = []
        const reset = guardSkills(agent, bot, binding?.workspaceId, ready)
        const restore = restrictTools(agent, bot.isOrchestrator ? ORCHESTRATOR_DENY : WORKER_DENY)
        disposers.set(sessionId, () => { reset(); restore() })
        await Promise.all(ready)
      }
      return
    }
    const taskSession = binding?.kind === 'task'
    const ready = []
    if (taskSession) ready.push(upgradeTaskTitle(agent, binding, bot).catch(e => trace('legacy title: ' + e.message)))
    const wsId = binding?.workspaceId || bot.workspaceId || null
    const [projectPrompt, botMemPrompt, taskMemPrompt] = await Promise.all([
      memory ? memory.workspacePrompt(wsId) : Promise.resolve(''),
      memory ? memory.botPrompt(bot.id, wsId) : Promise.resolve(''),
      taskSession && memory?.taskPrompt?.(binding.taskId),
    ])
    const wsMemPrompt = [projectPrompt,taskMemPrompt].filter(Boolean).join('\n\n')
    const recentTasks = wsId ? store.peek((db) => {
      const list = (db.tasks || []).filter((t) => t.workspaceId === wsId).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 8)
      if (!list.length) return ''
      return '【本工作区近期任务】（需要完整背景、历史评论或轮次结论时调用 task_get / task_list / task_search）\n' +
        list.map((t) => `- ${t.id} [${t.status}] ${t.title}`).join('\n')
    }) : ''
    if (attached.get(sessionId) !== agent) return
    const text = (isRealtimeBot(bot) && taskSession)
      ? composeSlowSystemPrompt({
          bot,
          workspaceMemoryPrompt: wsMemPrompt,
          botMemoryPrompt: botMemPrompt,
          recentTasksText: recentTasks,
        })
      : [botPrompt(bot, binding?.kind), wsMemPrompt, botMemPrompt, recentTasks].filter(Boolean).join('\n\n')
    const disposePersona = applyPersona(agent, text)
    const disposeRoster = bot.isOrchestrator ? applyRoster(agent, { ...bot, workspaceId: binding?.workspaceId || bot.workspaceId }) : () => {}
    const disposeTools = restrictTools(agent, bot.isOrchestrator ? ORCHESTRATOR_DENY : WORKER_DENY)
    const disposeSkills = guardSkills(agent, bot, binding?.workspaceId, ready)
    disposers.set(sessionId, () => {
      disposePersona()
      disposeRoster()
      disposeTools()
      disposeSkills()
    })
    await Promise.all(ready)
    log(`dsh-bots: attached ${bot.isOrchestrator ? 'orchestrator' : 'worker'} bot ${bot.id} to ${sessionId}`)
    if (bot.isOrchestrator && !refresh && binding?.kind !== 'workspace') void flushPendingNotifications().catch((error) => log('dsh-bots: flush failed', error))
  }

  function detach(sessionId) {
    const dispose = disposers.get(sessionId)
    if (dispose) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    disposers.delete(sessionId)
    attached.delete(sessionId)
  }

  async function roleOfSession(sessionId) {
    const bot = await store.findBotBySession(sessionId)
    if (!bot) return null
    return bot.isOrchestrator ? 'orchestrator' : 'worker'
  }

  async function botForSession(sessionId) {
    return store.findBotBySession(sessionId)
  }

  // A session announced through sessionController has no model route of its own:
  // without a selectModel record every turn fails with "has no provider/model".
  async function defaultModelSelection() {
    // DSH 0.3 keeps the profile-wide default in `ctx.agentDefaultModel`; the
    // agent-default-model plugin records it there before any Session starts.
    try {
      const defaults = ctx.get('agentDefaultModel', false)
      const current = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : null
      if (current && current.provider && current.model) {
        return { provider: current.provider, model: current.model, ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}) }
      }
    } catch (error) {
      trace('agentDefaultModel failed: ' + String(error && error.message ? error.message : error))
    }
    const controller = ctx.get('sessionController', false)
    if (controller && typeof controller.modelCatalog === 'function') {
      try {
        const catalog = await controller.modelCatalog()
        const fallback = catalog && catalog.default
        if (fallback && fallback.provider && fallback.model) return fallback
      } catch (error) {
        trace('modelCatalog failed: ' + String(error && error.message ? error.message : error))
      }
    }
    try {
      const list = agents() && typeof agents().list === 'function' ? agents().list() : []
      for (const entry of list) {
        const options = (entry && entry.options) || {}
        const model = options.model
        const id = typeof model === 'string' ? model : model && (model.id || model.model)
        if (options.provider && id) return { provider: options.provider, model: id }
      }
    } catch {
      /* best effort */
    }
    return null
  }

  async function applyExplicitModelSelection(sessionId, spec, agent = null) {
    if (!spec || !spec.provider || !spec.model || !sessionId) return false
    const controller = ctx.get('sessionController', false)
    if (controller && typeof controller.selectModel === 'function') {
      try {
        await controller.selectModel({
          sessionId,
          provider: spec.provider,
          model: spec.model,
          ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
        })
        trace(`explicit selectModel ${spec.provider}/${spec.model} for ${sessionId}`)
        return true
      } catch (err) {
        trace(`explicit selectModel failed: ${err?.message || err}`)
        return false
      }
    }
    const targetAgent = agent || attached.get(sessionId) || (agents()?.get ? agents().get(sessionId) : null)
    if (targetAgent?.model && typeof targetAgent.model.select === 'function') {
      try {
        targetAgent.model.select({
          provider: spec.provider,
          model: spec.model,
          ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
        })
        return true
      } catch { /* ignore */ }
    }
    return false
  }

  async function modelCatalog() {
    const controller = ctx.get('sessionController', false)
    if (controller && typeof controller.modelCatalog === 'function') {
      try {
        const cat = await controller.modelCatalog()
        if (cat && (Array.isArray(cat.groups) || Array.isArray(cat.providers))) return cat
      } catch { /* fallback below */ }
    }
    const llm = ctx.get('llm', false)
    const defaultSel = await defaultModelSelection()
    const groups = []
    if (llm && typeof llm.listProviders === 'function') {
      for (const p of llm.listProviders() || []) {
        const id = typeof p === 'string' ? p : p?.id
        if (!id) continue
        const models = (typeof llm.listModels === 'function' ? await llm.listModels(id).catch(() => []) : []) || []
        const entries = []
        for (const m of models) {
          const modelId = typeof m === 'string' ? m : m?.id
          if (!modelId) continue
          let efforts = []
          if (typeof llm.resolveModelInfo === 'function') {
            const info = await llm.resolveModelInfo(id, modelId).catch(() => null)
            if (Array.isArray(info?.reasoning?.efforts)) {
              efforts = info.reasoning.efforts.map((e) => ({ id: e.id, label: e.label || e.id }))
            }
          }
          entries.push({ id: modelId, name: m?.name || modelId, efforts })
        }
        if (entries.length) groups.push({ id, name: p?.name || id, models: entries })
      }
    }
    return { default: defaultSel, groups }
  }

  async function ensureModelSelection(sessionId) {
    const controller = ctx.get('sessionController', false)
    if (!controller || !sessionId) return
    if (typeof controller.initializeDefaultModel === 'function') {
      try {
        await controller.initializeDefaultModel(sessionId)
        trace('initializeDefaultModel ok for ' + sessionId)
        return
      } catch (error) {
        trace('initializeDefaultModel failed: ' + String(error && error.message ? error.message : error))
      }
    }
    if (typeof controller.selectModel !== 'function') return
    const selection = await defaultModelSelection()
    if (!selection) { trace('no model selection available for ' + sessionId); return }
    try {
      await controller.selectModel({ sessionId, provider: selection.provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) })
      trace('selectModel ' + selection.provider + '/' + selection.model + ' for ' + sessionId)
    } catch (error) {
      trace('selectModel failed: ' + String(error && error.message ? error.message : error))
    }
  }

  function agentPresetService() {
    try {
      return ctx.get('agentPresets', false) || null
    } catch {
      return null
    }
  }

  function agentPresetOf(agent) {
    if (!agent) return null
    const presets = agentPresetService()
    if (presets) {
      try {
        if (typeof presets.composedPreset === 'function' && agent.ctx) {
          const composed = presets.composedPreset(agent.ctx)
          if (typeof composed === 'string' && composed) return composed
        }
      } catch {
        /* ignore */
      }
      try {
        if (typeof presets.presetForSession === 'function' && agent.session) {
          const recorded = presets.presetForSession(agent.session)
          if (typeof recorded === 'string' && recorded) return recorded
        }
      } catch {
        /* ignore */
      }
    }
    const headerPreset = agent.session && agent.session.header && agent.session.header.agentPreset
    return typeof headerPreset === 'string' && headerPreset ? headerPreset : null
  }

  async function resolveBotPreset(recorded) {
    const presets = agentPresetService()
    if (!presets) return undefined
    if (recorded && !RESTRICTED_PRESETS.has(recorded)) return recorded
    const current = typeof presets.defaultId === 'string' ? presets.defaultId : undefined
    if (current && !RESTRICTED_PRESETS.has(current)) return current
    if (typeof presets.list === 'function') {
      try {
        const rows = await presets.list()
        const usable = (Array.isArray(rows) ? rows : []).filter((row) => row && row.id && !row.broken)
        const standard = usable.find((row) => row.id === 'standard')
        if (standard) return standard.id
        const configured = presets.config && typeof presets.config.default === 'string' ? presets.config.default : null
        if (configured && !RESTRICTED_PRESETS.has(configured) && usable.some((row) => row.id === configured)) {
          return configured
        }
        const fallback = usable.find((row) => !RESTRICTED_PRESETS.has(row.id))
        if (fallback) return fallback.id
      } catch (error) {
        trace('agentPresets.list failed: ' + String(error && error.message ? error.message : error))
      }
    }
    if (typeof presets.resolve === 'function') {
      try {
        const resolved = await presets.resolve('standard')
        if (resolved && resolved.id && !resolved.broken) return resolved.id
      } catch {
        /* ignore */
      }
    }
    return undefined
  }

  async function ensureAgentPreset(agent) {
    const current = agentPresetOf(agent)
    if (!current || !RESTRICTED_PRESETS.has(current)) return false
    const presets = agentPresetService()
    if (!presets || typeof presets.select !== 'function') return false
    const target = await resolveBotPreset()
    if (!target || RESTRICTED_PRESETS.has(target)) return false
    try {
      await presets.select(agent, target)
      trace(`switched preset ${current} -> ${target} for ${sessionIdOfAgent(agent)}`)
      return true
    } catch (error) {
      trace(`agentPresets.select failed: ${String(error && error.message ? error.message : error)}`)
      return false
    }
  }

  async function ensureSession({ botId, taskId, kind = taskId ? 'task' : 'private', workspacePath, workspaceId: explicitWorkspaceId, title }) {
    const registry = agents()
    if (!registry || typeof registry.create !== 'function') throw new Error('agents service unavailable')
    const cwd = workspacePath
    const workspaceId = explicitWorkspaceId
    if (!cwd || !workspaceId) throw new Error('工作区不可用，请重新选择。')
    const controller = ctx.get('sessionController', false)
    const agentPreset = botId ? await resolveBotPreset() : undefined
    let sessionId = null
    let announced = false
    if (controller && typeof controller.create === 'function') {
      try {
        const created = await controller.create(agentPreset ? { workspaceId, agentPreset } : { workspaceId })
        if (created && created.sessionId) {
          sessionId = created.sessionId
          announced = true
          trace('controller.create -> ' + sessionId + (agentPreset ? ' preset=' + agentPreset : ''))
          await ensureModelSelection(sessionId)
        } else {
          trace('controller.create returned no id: ' + JSON.stringify(created || null).slice(0, 200))
        }
      } catch (error) {
        if (kind === 'workspace') throw error
        trace('controller.create failed: ' + String(error && error.message ? error.message : error))
      }
    }
    if (!sessionId && kind === 'workspace') throw new Error('DSH 未能在指定工作区创建会话。')
    if (!sessionId) sessionId = `session-${randomUUID()}`
    let agent = announced ? await resumeSession(sessionId) : null
    trace('resume after announce: ' + (agent ? 'ok' : 'null'))
    if (!agent && !announced) {
      const options = agentOptions()
      const result = await registry.create({ sessionId, meta: { cwd }, ...(options ? { agentOptions: options } : {}) })
      agent = result && result.agent ? result.agent : result
      if (!agent) throw new Error('failed to create agent')
    }
    if (taskId && kind === 'task') {
      if (!await store.getTask(taskId)) throw new Error('无法确认任务权限，任务不存在。')
      await setTaskAccess(agent, await store.taskPermission())
    }
    if (botId) {
      if (kind === 'workspace') await store.setWorkspaceBot(sessionId, workspaceId, botId)
      else await store.bindSession({ sessionId, botId, kind, taskId: taskId || null, workspaceId })
      // The persona/tool guard attach ran on agent creation, before this binding
      // told us which bot owns the session. Re-apply it now so the bot's first
      // reply is in character instead of the profile default.
      await rebind(sessionId)
    }
    await renameSession(sessionId, title, agent)
    trace('ensureSession done ' + sessionId + (workspaceId ? ' ws=' + workspaceId : ''))
    return { sessionId, agent }
  }

  async function rebind(sessionId) {
    const registry = agents()
    if (!registry) return
    let agent = typeof registry.get === 'function' ? registry.get(sessionId) : null
    if (!agent) agent = await resumeSession(sessionId)
    if (!agent) { trace('rebind ' + sessionId + ': no live agent yet'); return }
    await ensureAgentPreset(agent)
    attached.delete(sessionId)
    detach(sessionId)
    await attach(agent)
  }

  async function availableBot(botId) {
    const bot = await store.getBot(botId)
    if (!bot || bot.archived) throw new Error('找不到可用的 Bot，请重新选择。')
    if (isAcpBot(bot) && !acpRuntime) throw new Error('外部 Bot 需要 dsh-agent-acp。')
    if (isRealtimeBot(bot) && !realtimeRuntime) throw new Error('实时 Bot 运行时未就绪。')
    return bot
  }

  // The workspace menu always creates a distinct conversation. Leave its title
  // to DSH so multiple conversations with the same Bot remain distinguishable.
  async function createWorkspaceChat(botId, workspaceId) {
    const bot = botId === null ? null : await availableBot(botId)
    if (!workspaceId) throw new Error('请选择工作区。')
    const scope = await workspaceScope(await listWorkspaces(), workspaceId)
    if (isAcpBot(bot)) return acpRuntime.create(bot, 'workspace', scope)
    if (isRealtimeBot(bot)) return realtimeRuntime.createWorkspaceChat(bot, scope)
    const { sessionId } = await ensureSession({
      botId, kind: 'workspace', workspaceId: scope.workspaceId, workspacePath: scope.cwd,
    })
    return { sessionId, botId, workspaceId: scope.workspaceId }
  }

  // DSH's New Session page already owns a blank session and its editor draft.
  // Derive its workspace from the host and never adopt a private/task session.
  function setWorkspaceBot(sessionId, botId) {
    return withChatLock('session:' + sessionId, () => updateBlankSession(sessionId, botId))
  }

  async function updateBlankSession(sessionId, botId) {
    const controller = ctx.get('sessionController', false)
    if (!controller?.list) throw new Error('当前 DSH 无法检查会话状态，请从工作区右键新建 Bot 对话。')
    const registry = ctx.get('workspaceRegistry', false)
    const workspace = (await registry?.list())?.find(w => w.sessionIds?.includes(sessionId))
    const workspaceId = workspace?.workspaceId || workspace?.id
    if (!workspaceId) throw new Error('找不到对话所属的工作区，请重新打开新对话。')
    const binding = await store.bindingFor(sessionId)
    if (binding && binding.kind !== 'workspace') throw new Error('固定私聊和任务会话不能更换 Bot。')
    const bot = botId === null ? null : await availableBot(botId)
    const { items } = await controller.list({}, new AbortController().signal)
    const row = items.find(item => item.sessionId === sessionId)
    if (!row?.blank || row.running || row.parentSessionId) throw new Error('只能在发送第一条消息前选择 Bot。')
    // A running agent owns its session id. Crossing drivers must leave that
    // identity, its external thread and any local draft with the original tab.
    if (binding?.acp || isAcpBot(bot)) {
      if (binding?.acp && isAcpBot(bot) && binding.botId === botId) return { sessionId, workspaceId, botId }
      return createWorkspaceChat(botId, workspaceId)
    }
    if (binding?.realtime || isRealtimeBot(bot)) {
      if (binding?.realtime && isRealtimeBot(bot) && binding.botId === botId) return { sessionId, workspaceId, botId }
      return createWorkspaceChat(botId, workspaceId)
    }
    if (bot) await workspaceScope(await listWorkspaces(), workspaceId)
    const agent = await liveAgent(sessionId)
    if (!agent) throw new Error('无法打开此会话，请重新创建对话。')
    if (bot) await ensureAgentPreset(agent)
    await store.setWorkspaceBot(sessionId, workspaceId, botId)
    await attach(agent, true)
    return { sessionId, workspaceId, botId }
  }

  // Serialize changes to one draft or one private chat across Web clients.
  const chatLocks = new Map()
  async function withChatLock(key, run) {
    const before = chatLocks.get(key) || Promise.resolve()
    const operation = before.catch(() => {}).then(run)
    chatLocks.set(key, operation)
    try { return await operation }
    finally { if (chatLocks.get(key) === operation) chatLocks.delete(key) }
  }

  function openBotChat(botId, options = {}) {
    return withChatLock('private:' + botId, () => openPrivateChat(botId, options))
  }

  async function createPrivate(bot) {
    const home = await workspaceScope(await listWorkspaces())
    const created = await ensureSession({ botId: bot.id, title: bot.name, workspacePath: home.cwd, workspaceId: home.workspaceId })
    await store.updateBot(bot.id, { sessionId: created.sessionId })
    return { sessionId: created.sessionId, created: true }
  }

  async function openPrivateChat(botId, options) {
    const bot = await store.getBot(botId)
    if (!bot) throw new Error('bot not found')
    if (bot.archived) throw new Error('Bot 已停用')
    if (isAcpBot(bot)) {
      if (!acpRuntime) throw new Error('外部 agent 运行时还没就绪')
      return acpRuntime.openPrivate(bot, options)
    }
    if (isRealtimeBot(bot)) {
      if (!realtimeRuntime) throw new Error('实时 Bot 运行时还没就绪')
      return realtimeRuntime.openPrivate(bot, options)
    }
    // A bot owns exactly one private conversation: once it exists, every open
    // reuses it. The Web client only creates one when there is nothing to reuse.
    if (options.peek) {
      return { sessionId: bot.sessionId ? String(bot.sessionId) : null, created: false, peek: true };
    }
    // Reset: start a fresh private conversation for this bot. The host creates it
    // (so it is announced to every client) and the caller opens it by id.
    if (options.reset) {
      return { ...await createPrivate(bot), reset: true }
    }

    // Explicit rebuild: the caller knows the stored conversation cannot be shown in
    // this profile (e.g. it predates workspace binding) and asks for a replacement.
    if (options.replace && options.sessionId) {
      const adopted = String(options.sessionId);
      await store.updateBot(bot.id, { sessionId: adopted });
      const adoptedWs = await workspaceIdForCwd(options.cwd || bot.workspaceId || null);
      await store.bindSession({ sessionId: adopted, botId: bot.id, kind: 'private', taskId: null, workspaceId: adoptedWs || null });
      trace('replaced session of ' + bot.id + ' with ' + adopted + (adoptedWs ? ' ws=' + adoptedWs : ''));
      await rebind(adopted);
      await renameSession(adopted, bot.name);
      return { sessionId: adopted, created: false, replaced: true };
    }

    if (bot.sessionId) {
      const reused = String(bot.sessionId);
      if (options.sessionId && String(options.sessionId) !== reused) {
        trace('ignoring client session ' + options.sessionId + ' for ' + bot.id + ', reusing ' + reused);
      }
      await renameSession(reused, bot.name);
      return { sessionId: reused, created: false, reused: true };
    }
    // The Web client creates the conversation itself (so it can open it right
    // away) and hands the session id over here to be bound to the bot.
    if (options.sessionId) {
      const attached = String(options.sessionId)
      await store.updateBot(bot.id, { sessionId: attached })
      const attachedCwd = options.cwd || bot.workspaceId || null
      const attachedWs = bot.workspaceId ? await workspaceIdForCwd(bot.workspaceId) : await workspaceIdForCwd(attachedCwd)
      await store.bindSession({ sessionId: attached, botId: bot.id, kind: 'private', taskId: null, workspaceId: attachedWs || null })
      trace('bound client session ' + attached + ' to ' + bot.id + (attachedWs ? ' ws=' + attachedWs : ''))
      // The Web client may already have an agent for this conversation (it
      // creates one when the draft opens). Re-apply the bot persona now, or
      // the first reply would be the profile default instead of this bot.
      await rebind(attached)
      await renameSession(attached, bot.name)
      return { sessionId: attached, created: false, attached: true }
    }
    return createPrivate(bot)
  }

  async function resumeSession(sessionId) {
    const registry = agents()
    try {
      // The controller restores the DSH preset, including filesystem skills.
      // A raw registry.resume alone only attaches global providers in DSH 0.3.
      const controller = ctx.get('sessionController', false)
      if (typeof controller?.resolveAgent === 'function') {
        const resolved = await controller.resolveAgent(sessionId)
        return resolved?.agent || null
      }
      if (!registry || typeof registry.resume !== 'function') return null
      const result = await registry.resume({ resumeSessionId: sessionId })
      return result && result.agent ? result.agent : result || null
    } catch (error) {
      log(`dsh-bots: resume ${sessionId} failed`, error)
      return null
    }
  }

  async function deliver(sessionId, text, { mode = 'queue' } = {}) {
    const rtAgent = realtimeRuntime?.getAgent?.(sessionId)
    if (rtAgent) {
      if (mode === 'steer') rtAgent.steer(userMessage(text))
      else rtAgent.followup(userMessage(text))
      trace(`delivered via RealtimeFastAgent.${mode} ${sessionId}`)
      return 'realtime'
    }
    const controller = ctx.get('sessionController', false)
    if (!controller || typeof controller.prompt !== 'function') {
      const fallbackAgent = await liveAgent(sessionId)
      if (fallbackAgent && typeof (mode === 'steer' ? fallbackAgent.steer : fallbackAgent.followup) === 'function') {
        if (mode === 'steer') fallbackAgent.steer(userMessage(text))
        else fallbackAgent.followup(userMessage(text))
        return mode
      }
      throw new Error('sessionController.prompt 不可用，无法投递消息')
    }
    // DSH 0.3 delivers prompts through sessionController.prompt; the old
    // agent.followup() surface is gone.
    await controller.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: mode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text }],
    }, new AbortController().signal)
    trace(`delivered via controller.prompt (${mode}) ${sessionId}`)
    return 'prompt'
  }

  async function steerTask(taskId, note, { wasWaiting = false } = {}) {
    const task = await store.getTask(taskId)
    if (!task) return { ok: false, error: `任务 ${taskId} 不存在` }
    if (task.pendingDispatch?.queueId) return {ok:true,mode:'recorded'}
    if (task.afterTask) return {ok:true,mode:'waiting'}
    const text = `【用户增量补充 · 任务 ${task.id} (Rev#${task.taskRevision || 1})】\n${String(note || '').trim()}`
    if (task.activeRoundId && task.sessionId) {
      const binding = await store.bindingFor(task.sessionId).catch(() => null)
      if (!binding?.acp) {
        await deliver(task.sessionId, text, { mode: 'steer' })
        return { ok: true, mode: 'steer', sessionId: task.sessionId }
      }
      return { ok: true, mode: 'recorded_acp', sessionId: task.sessionId }
    }
    if (wasWaiting || ['todo', 'blocked', 'in_review'].includes(task.status)) {
      await store.updateTask(task.id, { status: 'todo' })
      const dispatched = await dispatchTask(task.id, { resuming:wasWaiting })
      return { ok: Boolean(dispatched?.ok), error:dispatched?.error, mode: 'redispatch', roundId: dispatched?.roundId || null }
    }
    return { ok: true, mode: 'recorded' }
  }

  async function killSessionJobs(sessionId) {
    if (!sessionId) return 0
    const jobs = ctx.get('jobs', false)
    if (!jobs || typeof jobs.list !== 'function' || typeof jobs.kill !== 'function') return 0
    let killed = 0
    try {
      const list = await jobs.list(sessionId)
      for (const job of Array.isArray(list) ? list : []) {
        if (job && job.id && ['running', 'stopping'].includes(job.status)) {
          await jobs.kill(job.id, sessionId, 'task canceled').catch(() => {})
          killed += 1
        }
      }
    } catch { /* ignore */ }
    return killed
  }

  let serviceDisposed = false

  async function finishUnconfirmed(taskId, roundId, reason) {
    const task = await store.getTask(taskId)
    if (!task || task.activeRoundId !== roundId) return
    const confirmedRequired = Boolean(task.conversationId)
    await finishRound(taskId, {
      expectedRoundId: roundId,
      status: reason === 'completed' && !confirmedRequired ? 'completed' : 'failed',
      note: reason === 'completed' ? '本轮结束，尚未收到交付结果和验证证据。' : '执行结束：' + (reason || '未知原因'),
      silent: Boolean(task.waitingUser),
      pausedForQuestion: reason==='completed' && Boolean(task.waitingUser),
    })
  }

  async function watchRound(taskId, roundId, sessionId, session, since, realtimeTask) {
    try {
      const controller = ctx.get('sessionController', false)
      // A controller's idle bit cannot distinguish a clean stop from a
      // cancellation. Only a committed plan and a matching completed turn
      // may continue the same task. Never create another execution round.
      if ((realtimeTask && session?.snapshotEvents) || typeof controller?.state !== 'function') {
        if (typeof session?.snapshotEvents !== 'function') throw new Error('宿主无法提供任务会话状态')
        let turn, planSeq, paused = false, continuations = 0, lastCompleted = -1
        while (!serviceDisposed) {
          const active = store.peek(db => db.tasks?.find(t => t.id === taskId)?.activeRoundId)
          if (active !== roundId) return
          const events = session.snapshotEvents(since)
          since += events.length
          for (const event of events) {
            if (event.type === 'turn/start') {
              turn = event.data?.turn
              planSeq = undefined
            }
            if (turn === undefined) continue
            if (event.type === 'todo/write') planSeq = event.seq
            if (event.type === 'approval/asked' || event.type === 'approval/decided' ||
                event.type === 'tool/result' && event.data?.message?.isError) paused = true
            if (event.type !== 'turn/end' || event.data?.turn !== turn) continue
            const reason = event.data.reason?.kind
            turn = undefined
            // A user follow-up may already own the next turn by the time
            // the watcher samples the log. Neither close it nor send a nudge.
            if (realtimeTask && session.snapshotEvents(event.seq + 1).some(e => e.type === 'turn/start')) continue
            if (reason === 'completed' && realtimeTask && !paused && planSeq !== undefined && continuations < 3) {
              const task = await store.getTask(taskId)
              if (serviceDisposed || task?.activeRoundId !== roundId) return
              const plan = task.plan
              const completed = plan?.steps.filter(s => s.status === 'completed').length
              if (task.status === 'in_progress' && task.sessionId === sessionId && !task.waitingUser &&
                  !task.humanReview && !task.pendingDispatch && !['stage','explore'].includes(task.alignment) &&
                  plan?.roundId === roundId && plan.seq === planSeq && completed > lastCompleted &&
                  !session.snapshotEvents(event.seq + 1).some(e => ['turn/start','agent/inbox/spliced','user/message'].includes(e.type))) {
                lastCompleted = completed
                continuations++
                try {
                  await deliver(sessionId, '继续当前任务 ' + taskId + '。先 task_get 核对最新目标和补充，检查上轮实际结果。仅推进已授权且未完成的步骤，不重复已执行的操作。需要决定先提问，遇阻明确报告。若已完成，附验证证据调用 task_complete 交回。')
                  continue
                } catch (error) {
                  log('dsh-bots: could not continue task', error)
                }
              }
            }
            await finishUnconfirmed(taskId, roundId, reason)
            return
          }
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 500)
            timer.unref?.()
          })
        }
        return
      }
      let seenRunning = false
      let idleTicks = 0
      // Poll the session runtime state: prompt() queues a turn asynchronously,
      // so wait for it to start, then for two consecutive idle samples.
      for (let tick = 0; tick < 3600; tick += 1) {
        if (serviceDisposed) return
        const activeNow = store.peek((db) => db.tasks?.find((t) => t.id === taskId)?.activeRoundId)
        if (activeNow !== roundId) return
        const running = await isSessionRunning(sessionId)
        if (running) {
          seenRunning = true
          idleTicks = 0
        } else if (seenRunning) {
          idleTicks += 1
          if (idleTicks >= 2) break
        } else if (tick >= 30) {
          break
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000)
          if (typeof timer.unref === 'function') timer.unref()
        })
      }
      if (serviceDisposed) return
      await finishUnconfirmed(taskId, roundId, 'completed')
    } catch (error) {
      log('dsh-bots: round watcher failed', error)
    }
  }

  // A task session must live in the task's workspace. A bare workspace id is not
  // enough: the session has to be started with a cwd, so map the id back to the
  // path the host registered for it.
  async function workspacePathFor(workspaceId) {
    const id = await normalizeWorkspace(workspaceId)
    if (!id) return null
    const all = await listWorkspaces()
    const hit = (Array.isArray(all) ? all : []).find((item) => item && String(item.id) === id)
    return hit && hit.path ? String(hit.path) : null
  }

  // Replace a task's session instead of silently reusing the wrong one: the old
  // conversation is abandoned (unbound, so it stops posing as this task's chat)
  // and a fresh session is created in the requested workspace.
  async function rebuildTaskSession(task, bot, scope) {
    const wanted = scope.workspaceId
    const previous = task.sessionId ? String(task.sessionId) : null
    if (previous && !(await store.bindingFor(previous))?.acp) {
      detach(previous)
      await store.unbindSession(previous).catch(() => {})
    }
    await store.updateTask(task.id, { sessionId: null, ...(wanted ? { workspaceId: wanted } : {}) })
    const created = await ensureSession({
      botId: bot.id,
      taskId: task.id,
      workspacePath: scope.cwd,
      workspaceId: wanted,
      title: task.title || task.id,
    })
    await store.updateTask(task.id, { sessionId: created.sessionId })
    await store.bindSession({ sessionId: created.sessionId, botId: bot.id, kind: 'task', taskId: task.id, workspaceId: wanted })
    if (previous) {
      await store
        .addComment(task.id, 'system', `已新建执行会话 ${created.sessionId}（替换旧会话 ${previous}）${wanted ? `，workspace ${wanted}` : ''}`)
        .catch(() => {})
    }
    trace(`task ${task.id} session -> ${created.sessionId} ws=${String(wanted)}${previous ? ` (replaced ${previous})` : ''}`)
    return { sessionId: created.sessionId, previousSessionId: previous, workspaceId: wanted, agent: created.agent }
  }

  async function ensureTaskAgent(task, bot, scope) {
    const registry = agents()
    if (!registry) throw new Error('agents service unavailable')
    const wantedId = scope.workspaceId
    if (task.sessionId) {
      const binding = await store.bindingFor(task.sessionId).catch(() => null)
      const boundId = binding && binding.workspaceId ? String(binding.workspaceId) : null
      // The workspace was corrected after this conversation was born: keep going
      // would edit the old directory, so rebuild in the right one.
      if (binding?.acp || binding?.kind !== 'task' || binding.botId !== bot.id || binding.taskId !== task.id || boundId !== wantedId) {
        trace(`task ${task.id} session ${task.sessionId} bound to ${boundId} but wants ${wantedId}: rebuilding`)
        const rebuilt = await rebuildTaskSession(task, bot, scope)
        return { agent: rebuilt.agent, sessionId: rebuilt.sessionId, rebuilt: true }
      }
      const live = typeof registry.get === 'function' ? registry.get(task.sessionId) : null
      const agent = live || await resumeSession(task.sessionId)
      const cwd = agentCwdOf(agent)
      const preset = agentPresetOf(agent)
      if (agent && (!cwd || sameDirectory(cwd, scope.cwd)) && !RESTRICTED_PRESETS.has(preset)) {
        return { agent, sessionId: task.sessionId, rebuilt: false }
      }
      if (agent && RESTRICTED_PRESETS.has(preset)) {
        trace(`task ${task.id} session ${task.sessionId} uses restricted preset ${preset}: rebuilding`)
      } else {
        trace(`task ${task.id} session ${task.sessionId} cannot be resumed: rebuilding`)
      }
      const rebuilt = await rebuildTaskSession(task, bot, scope)
      return { agent: rebuilt.agent, sessionId: rebuilt.sessionId, rebuilt: true }
    }
    const rebuilt = await rebuildTaskSession(task, bot, scope)
    return { agent: rebuilt.agent, sessionId: rebuilt.sessionId, rebuilt: true }
  }

  // "New session for this task" — the escape hatch when a task session is stuck
  // in the wrong workspace, points at an unreadable log, or is simply too dirty
  // to continue. The task, its rounds and its comments stay; only the
  // conversation is replaced.
  async function newTaskSession(taskId, options = {}) {
    const task = await store.getTask(taskId)
    if (!task) return { ok: false, error: `任务 ${taskId} 不存在` }
    if (task.status === 'done' || task.status === 'canceled') return { ok: false, error: `任务 ${task.id} 已结束（${task.status}）` }
    const bot = task.assignee && task.assignee.kind === 'bot' ? await store.getBot(task.assignee.id) : null
    if (!bot) return { ok: false, error: `任务 ${task.id} 还没有指派给具体 bot；先 task_assign 再新开会话` }
    let scope
    try {
      scope = await workspaceScope(await listWorkspaces(), options.workspaceId ?? (task.workspaceId || bot.workspaceId), task.additionalWorkspaceIds)
    } catch (error) { return { ok: false, error: error.message } }
    if (task.activeRoundId) {
      // The abandoned conversation must not keep editing the wrong directory while
      // its replacement starts.
      await stopRound(task.id, { reason: '为任务新建执行会话，旧会话作废', silent: true }).catch(() => {})
    }
    if (isAcpBot(bot)) {
      try {
        if (bot.archived) throw new Error('Bot 已停用')
        if (!acpRuntime) throw new Error('外部 Bot 需要 dsh-agent-acp。')
        const created = await acpRuntime.create(bot, 'task', scope, task)
        await store.updateTask(task.id, { sessionId: created.sessionId, workspaceId: scope.workspaceId, acpRunId: null })
        return { ...created, ok: true, taskId, previousSessionId: task.sessionId }
      } catch (error) { return { ok: false, error: error.message } }
    }
    const rebuilt = await rebuildTaskSession(task, bot, scope)
    await rebind(rebuilt.sessionId)
    return {
      ok: true,
      taskId: task.id,
      sessionId: rebuilt.sessionId,
      previousSessionId: rebuilt.previousSessionId,
      workspaceId: rebuilt.workspaceId,
      botId: bot.id,
    }
  }

  // Make the task's conversation visible/openable in this client. A session whose
  // workspace or log belongs to another profile cannot be opened: say so instead
  // of handing the UI an id it will fail on.
  async function openTaskSession(taskId) {
    const task = await store.getTask(taskId)
    if (!task) return { ok: false, error: `任务 ${taskId} 不存在` }
    if (!task.sessionId && task.acpRunId) {
      return { ok: true, kind: 'acp', taskId: task.id, runId: task.acpRunId }
    }
    if (!task.sessionId) return { ok: false, error: `任务 ${task.id} 还没有执行会话；先派发，或用「新开会话」建一个` }
    const agent = await liveAgent(task.sessionId)
    if (!agent) {
      return {
        ok: false,
        sessionId: task.sessionId,
        error: `执行会话 ${task.sessionId} 打不开（可能属于别的 workspace 或 profile）；可以用「新开会话」为它重建一个`,
      }
    }
    return { ok: true, taskId: task.id, sessionId: task.sessionId }
  }

  async function startFollowing(id, roundId) {
    if (serviceDisposed) return
    const res = await dispatchTask(id, {afterRoundId:roundId}).catch(e=>({error:e.message}))
    if (res.ok || serviceDisposed) return
    const task = await store.getTask(id)
    if (task?.afterTask?.roundId!==roundId) return
    const note = '前一项已交回，后续任务未启动。' + (res.error || '请查看任务详情。')
    const blocked = await store.updateTask(id,{status:'blocked',result:note,expectedUpdatedAt:task.updatedAt})
    if (blocked) await realtimeRuntime?.slowBridge?.notifyRoundFinished(blocked,null,{status:'failed',note})
  }

  async function finishRound(taskId, options = {}) {
    const finished = await store.finishRound(taskId, options)
    if (!finished || finished.continueGoal) return finished
    scheduleDispatches()
    // Run the queued dispatch on a later tick: this whole call chain usually
    // lives inside the finishing agent's own turn, and we must not await a new
    // session start from inside it.
    setTimeout(() => { drainQueue(taskId).catch((error) => log('dsh-bots: drain queued dispatch failed', error)) }, 0)
    // A finished or stopped round is exactly the moment the orchestrator has to
    // act (accept the result, unblock, reassign), so it gets one notice per
    // round instead of having to poll. `silent` is for internal housekeeping
    // (rebuilding a session), where a notice would only be noise.
    if (!options.silent) {
      const handledByRealtime = Boolean(
        realtimeRuntime?.slowBridge &&
        finished?.task &&
        realtimeRuntime.slowBridge.conversationIdOfTask(finished.task),
      )
      if (handledByRealtime) {
        try {
          await realtimeRuntime.slowBridge.notifyRoundFinished(finished.task, finished.round, {...options,following:finished.following})
        } catch (error) {
          log('dsh-bots: realtime slowBridge round notice failed', error)
        }
      } else {
        try {
          await announceRoundEnd(taskId, options, finished)
        } catch (error) {
          log('dsh-bots: round notice failed', error)
        }
      }
      // The conversation owner may have delegated to an ordinary worker.
      // Only suppress the board card when a live room actor will report.
      if (roomService && finished?.task?.sourceRoomId && !realtimeRuntime?.handlesRoomTask?.(finished.task)) {
        const label = options.status === 'completed' ? '已完成本轮并进入待验收' : `执行受阻（${options.note || '失败'}）`
        void roomService.postTaskCard(finished.task, `任务 ${finished.task.id}「${finished.task.title}」${label}`).catch(() => {})
      }
    }
    for (const next of finished.following || []) {
      if (next.ready) void startFollowing(next.id,finished.round.id).catch(e=>log('dsh-bots: follow-up failed',e))
    }
    return finished
  }

  function roundOutcomeText(status) {
    if (status === 'completed') return '轮次结束，等待验收'
    return '轮次失败'
  }

  // One place builds the notice: task, executor, outcome, current status and the
  // next action. The orchestrator still reads the real task with task_get — the
  // note is a pointer, not an evaluation.
  async function announceRoundEnd(taskId, options = {}, finished = null) {
    const task = (finished && finished.task) || (await store.getTask(taskId))
    if (!task) return
    const executor = task.assignee && task.assignee.kind === 'bot' ? task.assignee.id : ''
    // The orchestrator may be executing a task itself (agentRequired off); do not
    // push a notice into the turn that is producing it.
    const target = await orchestratorSession()
    if (target && target.sessionId && task.sessionId && target.sessionId === task.sessionId) {
      trace('skip round notice: the orchestrator runs ' + task.id + ' itself')
      return
    }
    const bot = executor ? await store.getBot(executor).catch(() => null) : null
    const who = bot ? bot.name + '（' + bot.id + '）' : executor || '未指派'
    const lines = [
      `任务 ${task.id}「${task.title}」${roundOutcomeText(options.status)}`,
      `执行方：${who}${task.sessionId ? ' · 会话 ' + task.sessionId : ''}`,
    ]
    if (options.note) lines.push(`说明：${options.note}`)
    lines.push(`当前状态：${task.status}`)
    lines.push(
      task.humanReview ? '由用户验收。请向用户汇报结果或需要决定的问题，等待用户在协作台处理。'
      : options.status === 'completed'
        ? '下一步：task_get 看结果与评论，够了就 task_update status=done 验收；不够就补一句说明再 task_dispatch 重跑。'
        : '下一步：task_get 看卡在哪，补信息后 task_update status=todo 再 task_dispatch；确实做不了就向用户说明。',
    )
    await notifyOrchestrator(lines.join('\n'), { taskId: task.id, urgent: true })
  }

  async function drainQueue(taskId) {
    const task = await store.getTask(taskId)
    if (!task || !task.pendingDispatch || task.pendingDispatch.queueId || task.activeRoundId) return
    if (task.status === 'done' || task.status === 'canceled') return
    const pending = await store.takePendingDispatch(taskId)
    if (!pending) return
    trace('draining queued dispatch for ' + taskId)
    const result = await dispatchTask(taskId, { byBotId: pending && pending.botId })
    if (!result.ok) {
      log('dsh-bots: queued dispatch failed for ' + taskId, result.error)
      // Nobody is waiting on a queued dispatch, so the orchestrator has to hear
      // about the failure instead of finding a stuck task later.
      await notifyOrchestrator(`排队中的派发没有跑起来：任务 ${taskId}。原因：${result.error}`, { taskId, urgent: true }).catch(() => {})
    }
  }

  const launching = new Set()
  // Reserve synchronously before creating worktrees or sessions. Once a round
  // starts, its task counts exactly once even while prompt delivery is pending.
  const starting = new Set()
  function capacity() {
    return store.peek(({tasks, bindings}) => {
      const occupied = new Set(starting)
      const waiting = []
      for (const task of tasks) {
        if (task.activeRoundId) {
          if (!bindings?.some(b => b.sessionId === task.sessionId && b.acp)) occupied.add(task.id)
        } else if (task.pendingDispatch?.queueId && !launching.has(task.id)) {
          waiting.push(task)
        }
      }
      return { free: MAX_DSH_TASKS - occupied.size, waiting }
    })
  }

  let scheduled = false
  function scheduleDispatches() {
    if (scheduled || serviceDisposed) return
    scheduled = true
    setTimeout(() => {
      scheduled = false
      if (serviceDisposed) return
      const {free, waiting} = capacity()
      if (free <= 0) return
      waiting.sort((a,b) => a.pendingDispatch.queueId - b.pendingDispatch.queueId)
      for (const task of waiting.slice(0, free)) {
        void dispatchTask(task.id, task.pendingDispatch).catch(error => log('dsh-bots: queued startup failed', error))
      }
    }, 0)
  }

  async function reportQueuedFailure(taskId, queueId, error) {
    const task = await store.getTask(taskId)
    if (task?.pendingDispatch?.queueId !== queueId || serviceDisposed) return
    const note = '排队任务启动失败，' + error
    const blocked = await store.updateTask(taskId, {status:'blocked', result:note, expectedUpdatedAt:task.updatedAt})
    if (blocked?.conversationId && realtimeRuntime?.slowBridge) {
      await realtimeRuntime.slowBridge.notifyRoundFinished(blocked, null, {status:'failed', note})
    } else {
      await notifyOrchestrator(taskId + ' ' + note, {taskId, urgent:true})
    }
  }

  async function dispatchTask(taskId, options = {}) {
    taskId = String(taskId).toUpperCase()
    if (launching.has(taskId)) return {ok: false, error: '该任务正在派发，请稍候。'}
    launching.add(taskId)
    try {
      if (!options.queueId) return await dispatchOnce(taskId, options)
      starting.add(taskId)
      const result = await dispatchOnce(taskId, options).catch(error => ({ok:false,error:error.message}))
      if (!result.ok) await reportQueuedFailure(taskId, options.queueId, result.error)
      return result
    } finally {
      launching.delete(taskId)
      starting.delete(taskId)
      scheduleDispatches()
    }
  }

  async function dispatchOnce(taskId, { queueId, byBotId = null, expectedUpdatedAt, resuming = false, afterRoundId } = {}) {
    const task = await store.getTask(taskId)
    if (queueId && task?.pendingDispatch?.queueId !== queueId) return {ok:false,error:'排队安排已变更。'}
    if (!queueId && task?.pendingDispatch?.queueId)
      return {ok:true,queued:true,taskId,queuedAt:task.pendingDispatch.at}
    if (expectedUpdatedAt !== undefined && task?.updatedAt !== expectedUpdatedAt) {
      return { ok: false, error: '任务刚刚更新，请先确认最新的主责和工作区。' }
    }
    if ((afterRoundId || task?.afterTask) && (!afterRoundId || afterRoundId!==task?.afterTask?.roundId))
      return {ok:false,error:'后续任务正在等待前一项交回，或安排已变更。'}
    if (task?.batchId && task.waitingUser && !task.activeRoundId)
      return {ok:false,error:'请先回答执行方的问题。'}
    if (byBotId && task?.humanReview && (['in_review', 'blocked'].includes(task.status) || task.feedback)) {
      return { ok: false, error: '请等待用户在协作台处理该任务。' }
    }
    if (!task) return { ok: false, error: `任务 ${taskId} 不存在` }
    if (task.status === 'done' || task.status === 'canceled') return { ok: false, error: `任务 ${task.id} 已结束（${task.status}）` }
    if (task.activeRoundId) {
      const pending = await store.queueDispatch(task.id, { botId: task.assignee && task.assignee.kind === 'bot' ? task.assignee.id : null })
      if (!pending) return {ok:false,error:'任务轮次已变化，请重新派发。'}
      trace('queued dispatch for ' + task.id + ' behind ' + task.activeRoundId)
      return { ok: true, queued: true, taskId: task.id, queuedAt: pending && pending.at }
    }
    let bot = null
    if (task.assignee && task.assignee.kind === 'bot') bot = await store.getBot(task.assignee.id)
    if (!bot) return { ok: false, error: `任务 ${task.id} 还没有指派给具体 bot；先 task_assign，或把 agentRequired 关掉自己处理` }
    if (bot.archived) return { ok: false, error: `bot ${bot.name} 已归档` }
    let scope
    try {
      scope = await workspaceScope(await listWorkspaces(), task.workspaceId || bot.workspaceId, task.additionalWorkspaceIds)
      if (task.workspaceId !== scope.workspaceId) {
        const updated = await store.updateTask(task.id, { workspaceId: scope.workspaceId, expectedUpdatedAt: task.updatedAt })
        task.updatedAt = updated.updatedAt
        task.workspaceId = scope.workspaceId
      }
      if (queueId && isAcpBot(bot)) return {ok:false,error:'执行方已切换为外部代理，请重新派发。'}
      if (!isAcpBot(bot) && !queueId) {
        const {free, waiting} = capacity()
        if (free <= waiting.length) {
          const pending = await store.queueDispatch(task.id, {capacity:true, byBotId, afterRoundId, resuming,
            expectedUpdatedAt:task.updatedAt})
          if (!pending) return {ok:false,error:'任务安排已变化，未排队。'}
          return {ok:true,queued:true,taskId,queuedAt:pending.at}
        }
        starting.add(task.id)
      }
      if (task.worktree?.enabled && storageDir) {
        const wt = await ensureTaskWorktree({
          repoPath: scope.cwd,
          workspaceId: scope.workspaceId,
          taskId: task.id,
          baseBranch: task.worktree.baseBranch,
          storageDir,
        })
        await store.updateTask(task.id, {
          worktree: { enabled: true, path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch },
        })
        task.worktree = { enabled: true, path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch }
        scope = { ...scope, cwd: wt.path, repoRoot: wt.repoRoot, worktreeBranch: wt.branch }
      }
    } catch (error) { return { ok: false, error: error.message } }

    // A room card doubles as the dispatch receipt. Suppress the text receipt
    // only once the card can actually be quoted, including for ACP tasks.
    async function withRoomReceipt(result) {
      if (!result?.ok || !roomService || !task.sourceRoomId) return result
      try {
        const card = await roomService.postTaskCard(
          { ...task, activeRoundId:result.roundId, resuming, status:'in_progress' },
          `已派发任务 ${task.id} 给 ${bot.name}`)
        return { ...result, cardPosted:Boolean(card) }
      } catch (error) {
        log('dsh-bots: room task card failed', error)
        return result
      }
    }

    // External coding agents (Claude Code / Codex / Gemini CLI / Antigravity …)
    // run over ACP in the task's workspace instead of a DSH session. They get
    // the same round lifecycle, only the executor is a child process.
    if (isAcpBot(bot)) {
      if (!acpRuntime) return { ok: false, error: '需要 dsh-agent-acp' }
      if (afterRoundId) return {ok:false,error:'后续任务需要 DSH 执行方。'}
      return withRoomReceipt(await acpRuntime.dispatch(task, bot, scope))
    }

    const { sessionId, agent: taskAgent } = await ensureTaskAgent(task, bot, scope)
    // Apply dedicated `slowModel` route when a Realtime Bot runs its backing Slow DSH session
    if (isRealtimeBot(bot) && bot.runtime?.slowModel) {
      const spec = bot.runtime.slowModel
      const base = spec.provider && spec.model ? spec : await defaultModelSelection()
      const selected = base && await applyExplicitModelSelection(sessionId, {
        ...base, reasoningEffort: spec.reasoningEffort || base.reasoningEffort,
      }, taskAgent)
      if (!selected) return { ok: false, error: '无法选择任务的慢模型或思考强度，尚未开始执行。请检查 Bot 设置。' }
    }
    // The agent is created before the session->bot binding exists, so its first
    // attach saw "no bot binding". Re-apply persona, tool set and skill guard now
    // that the task session is bound to this bot.
    await rebind(sessionId)
    const since = taskAgent?.session?.seq ?? await lastSessionSeq(sessionId)
    if (serviceDisposed) return {ok:false,error:'服务已停止。'}
    const round = await store.startRound({ taskId: task.id, queueId, botId: bot.id, sessionId, startSeq: since, afterRoundId })
    if (!round) return {ok:false,error:'任务安排已变化，未启动。'}
    starting.delete(task.id)
    if (afterRoundId || queueId) {
      const latest = await store.getTask(task.id)
      if (latest?.activeRoundId!==round.id || latest.status!=='in_progress') return {ok:false,error:'任务已停止。'}
      delete task.pendingDispatch
      task.supplements = latest.supplements
      task.priority = latest.priority
    }
    if (realtimeRuntime?.slowBridge) {
      realtimeRuntime.slowBridge.notifyRoundStarted(task, round)
    }
    try {
      await deliver(sessionId, taskPrompt(task, bot, scope))
    } catch (error) {
      await finishRound(task.id, { expectedRoundId:round.id, status:'failed',
        note:`投递失败：${error && error.message ? error.message : error}`, silent:!queueId })
      return { ok: false, error: `无法把任务投递到 ${bot.name} 的会话：${error && error.message ? error.message : error}` }
    }

    void watchRound(task.id, round.id, sessionId, taskAgent?.session, since, Boolean(task.conversationId))
    return withRoomReceipt({ ok: true, taskId: task.id, sessionId, roundId: round.id, botId: bot.id })
  }

  async function orchestratorSession() {
    const bots = await store.listBots()
    const orchestrator = bots.find((bot) => bot.isOrchestrator)
    if (!orchestrator) return null
    return { bot: orchestrator, sessionId: orchestrator.sessionId }
  }

  function notifyText(text) {
    return `【任务板通知】\n${text}\n\n（这是任务板自动发来的系统通知，不是用户消息。需要时用 task_list 读真实状态，再决定是否向用户汇报。）`
  }

  async function liveAgent(sessionId) {
    if (!sessionId) return null
    const registry = agents()
    const live = registry && typeof registry.get === 'function' ? registry.get(sessionId) : null
    if (live) return live
    return resumeSession(sessionId)
  }

  async function notifyOrchestrator(text, options = {}) {
    const override = options.taskId ? await store.getTask(options.taskId).then((task) => (task ? task.notify : null)).catch(() => null) : null
    const urgent = override === 'visible' ? true : override === 'silent' ? false : !!options.urgent
    const record = await store.pushNotification({ taskId: options.taskId || null, text, target: 'orchestrator', urgent })
    // Routine finishes stay silent: they land in the orchestrator's inbox,
    // which is injected through the system prompt (the user never sees it).
    // Only things that need a decision are pushed into the chat transcript.
    if (!urgent) {
      // No delivery and no prompt injection: the orchestrator pulls this with
      // inbox_list next time it runs. Appending to the transcript or rewriting
      // the system prompt both cost more than a pull-on-demand list.
      trace('queued silent notification ' + record.id)
      return { delivered: false, queued: true }
    }
    const target = await orchestratorSession()
    if (!target || !target.sessionId) return { delivered: false, reason: 'no orchestrator session' }
    try {
      await deliver(target.sessionId, notifyText(text))
      await store.markNotificationsDelivered([record.id])
      return { delivered: true }
    } catch (error) {
      log('dsh-bots: notify failed', error)
      return { delivered: false, reason: String(error && error.message ? error.message : error) }
    }
  }

  async function flushPendingNotifications() {
    const pending = (await store.pendingNotifications()).filter((item) => item.target === 'orchestrator' && item.urgent)
    if (!pending.length) return 0
    const target = await orchestratorSession()
    if (!target || !target.sessionId) return 0
    for (const item of pending) {
      try {
        await deliver(target.sessionId, notifyText(item.text))
      } catch {
        return 0
      }
    }
    await store.markNotificationsDelivered(pending.map((item) => item.id))
    log(`dsh-bots: flushed ${pending.length} pending notification(s) to the orchestrator`)
    return pending.length
  }

  async function stopRound(taskId, { reason = '人工中止', silent = false } = {}) {
    const task = await store.getTask(taskId)
    if (!task) return { ok: false, error: `任务 ${taskId} 不存在` }
    if (task.pendingDispatch?.queueId) {
      await store.updateTask(task.id, {status:'blocked',result:reason,expectedUpdatedAt:task.updatedAt})
      return {ok:true,taskId:task.id}
    }
    if (!task.activeRoundId) return { ok: false, error: `任务 ${task.id} 当前没有进行中的轮次` }
    const roundId = task.activeRoundId
    if (task.sessionId) {
      const controller = ctx.get('sessionController', false)
      const cancel = controller && typeof controller.cancel === 'function'
        ? (request) => controller.cancel(request, new AbortController().signal)
        : null
      if (cancel) {
        try {
          await cancel({ sessionId: task.sessionId })
        } catch (error) {
          log('dsh-bots: cancel failed', error)
        }
      } else {
        const agent = await liveAgent(task.sessionId)
        if (agent && typeof agent.cancel === 'function') {
          try {
            await agent.cancel({ kind: 'user' })
          } catch (error) {
            log('dsh-bots: cancel failed', error)
          }
        }
      }
    }
    await finishRound(task.id, { expectedRoundId: roundId, status: 'failed', note: reason, silent })
    return { ok: true, taskId: task.id, roundId }
  }

  // ---------------------------------------------------------------- room backing sessions

  async function ensureRoomBotSession(room, bot) {
    const scope = await workspaceScope(await listWorkspaces(), room.workspaceId || bot.workspaceId)
    const existingId = room.botCursors?.[bot.id]?.sessionId
    if (existingId) {
      const bound = await store.bindingFor(existingId)
      if (bound && bound.kind === 'room' && bound.roomId === room.id && bound.botId === bot.id && bound.workspaceId === scope.workspaceId) {
        if (bound.acp && isAcpBot(bot)) {
          return { sessionId: existingId, acp: true }
        }
        if (!bound.acp && !isAcpBot(bot)) {
          const agent = await liveAgent(existingId)
          if (agent) {
            await attach(agent, true)
            return { sessionId: existingId, acp: false }
          }
        }
      }
    }
    if (isAcpBot(bot)) {
      if (!acpRuntime) throw new Error('外部 Bot 需要启用 dsh-agent-acp。')
      const created = await acpRuntime.create(bot, 'room', scope, { id: null, title: `${room.title} · ${bot.name}`, roomId: room.id })
      await store.setRoomBotCursor(room.id, bot.id, { sessionId: created.sessionId })
      return { sessionId: created.sessionId, acp: true }
    }
    const { sessionId } = await ensureSession({
      botId: bot.id,
      kind: 'room',
      title: `${room.title} · ${bot.name}`,
      workspaceId: scope.workspaceId,
      workspacePath: scope.cwd,
    })
    await store.bindSession({ sessionId, botId: bot.id, kind: 'room', roomId: room.id, workspaceId: scope.workspaceId, taskId: null })
    await rebind(sessionId)
    await store.setRoomBotCursor(room.id, bot.id, { sessionId })
    return { sessionId, acp: false }
  }

  function extractTextBlocks(content) {
    if (typeof content === 'string') return content.trim()
    if (!Array.isArray(content)) return ''
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n\n')
      .trim()
  }

  function snapshotEventsOfSession(session) {
    if (!session || typeof session !== 'object') return []
    try {
      if (typeof session.snapshotEvents === 'function') {
        const inherited = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0
        if (inherited > 0 && typeof session.ownEvents === 'function') return [...session.ownEvents()]
        return [...session.snapshotEvents()]
      }
      if (typeof session.ownEvents === 'function') return [...session.ownEvents()]
      if (Array.isArray(session.events)) return [...session.events]
    } catch { /* ignore */ }
    return []
  }

  async function readSessionEvents(sessionId) {
    const agent = attached.get(sessionId) || await liveAgent(sessionId).catch(() => null)
    const fromAgent = snapshotEventsOfSession(agent?.session)
    if (fromAgent.length) return fromAgent
    const query = ctx.get('sessionQuery', false)
    if (query && typeof query.observeSession === 'function') {
      const obs = await query.observeSession(sessionId, { projectionMode: 'none' })
      try {
        if (Array.isArray(obs?.events)) return [...obs.events]
        const snap = typeof obs?.snapshot === 'function' ? obs.snapshot() : obs?.state
        if (Array.isArray(snap?.events)) return [...snap.events]
      } finally {
        if (typeof obs?.[Symbol.dispose] === 'function') obs[Symbol.dispose]()
        else if (typeof obs?.close === 'function') obs.close()
      }
    }
    return []
  }

  // A lookup must not resume the executor, append a new turn, or run tools.
  async function taskSnapshot(id, startSeq) {
    const session = (agents()?.get?.(id) || attached.get(id))?.session
    if (session?.id === id && session.snapshotEvents) {
      return session.snapshotEvents(Math.max(startSeq, session.inheritedEventCount || 0))
    }
    const snapshot = await ctx.get('sessionQuery', false)?.readSession?.(id)
    if (snapshot?.session?.id !== id) return []
    return snapshot.events.slice(snapshot.inheritedEventCount || 0)
  }

  async function readTaskSession(conversationId, taskId, { roundId, page = 1, forModel = false } = {}) {
    if (!conversationId || conversationId.startsWith('room:') || !Number.isSafeInteger(page) || page < 1) return null
    const task = await store.getTask(taskId)
    if (!task?.sessionId || task.sourceRoomId || task.conversationId !== conversationId) return null
    const bound = async () => {
      const binding = await store.bindingFor(task.sessionId)
      return binding?.kind === 'task' && binding.taskId === task.id && !binding.acp
    }
    if (!await bound()) return null
    const rounds = (await store.listRounds(task.id)).filter(r => r.sessionId === task.sessionId)
    const target = roundId || task.activeRoundId || task.deliveryRoundId
    const round = target ? rounds.find(r => r.id === target) : task.status === 'blocked' && rounds.at(-1)
    if (!round || round.runtimeType !== 'dsh' || round.taskRevision !== task.taskRevision ||
        !Number.isSafeInteger(round.startSeq) || round.startSeq < 0) return null
    // task_complete can precede the final assistant message. The next dispatch,
    // not the tool's completion timestamp, bounds a previous round.
    const next = rounds[rounds.indexOf(round) + 1]
    if (next && !(Number.isSafeInteger(next.startSeq) && next.startSeq > round.startSeq)) return null
    const events = (await taskSnapshot(task.sessionId, round.startSeq).catch(() => []))
      .filter(e => Number.isSafeInteger(e.seq) && e.seq >= round.startSeq && (!next || e.seq < next.startSeq))
    const latest = await store.getTask(task.id)
    if (latest?.updatedAt !== task.updatedAt || latest.sessionId !== task.sessionId ||
        latest.conversationId !== conversationId || latest.taskRevision !== task.taskRevision ||
        latest.activeRoundId !== task.activeRoundId || latest.deliveryRoundId !== task.deliveryRoundId ||
        !await bound()) return null
    const failed = new Set(events.filter(e => e.type === 'turn/end' &&
      ['aborted','error'].includes(e.data?.reason?.kind)).map(e => e.data.turn))
    const replies = []
    for (const { type, data } of events) {
      if (type !== 'assistant/message' || !data || data.interrupted || data.message?.isError || failed.has(data.turn)) continue
      const text = extractTextBlocks(data.message?.content ?? data.content)
      if (text) replies.push(text)
    }
    const result = typeof round.result === 'string' ? round.result.trim() : ''
    const parts = replies.reverse().map((text, i) => (i ? '较早回复' : '最新回复') + '\n' + text)
    if (result && !replies.includes(result)) parts.push('交付记录\n' + result)
    if (!parts.length) return null
    const body = parts.join('\n\n')
    const size = 6000
    const pages = Math.ceil(body.length / size)
    const boundary = i => /[\uDC00-\uDFFF]/.test(body[i]) ? i - 1 : i
    // Let a follow-up see several pages at once, while keeping the chat view short.
    const endPage = Math.min(pages, page + (forModel ? 2 : 0))
    const canFork = task.deliveryRoundId === round.id && !task.activeRoundId && ['in_review','done'].includes(task.status) &&
      rounds.every(r => r.taskRevision === task.taskRevision) &&
      events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')?.data?.reason?.kind === 'completed'
    return { taskId, roundId:round.id, replies:replies.length, page, endPage, pages,
      deliveryRoundId:task.deliveryRoundId === round.id ? round.id : undefined,
      forkSessionId:canFork ? task.sessionId : undefined,
      text:page > pages ? '' : body.slice(boundary((page-1)*size), boundary(endPage*size)) }
  }

  async function lastSessionSeq(sessionId) {
    const events = await readSessionEvents(sessionId).catch(() => [])
    return events.length
  }

  async function isSessionRunning(sessionId) {
    const agent = attached.get(sessionId) || (agents()?.get ? agents().get(sessionId) : null)
    if (agent && agent.status === 'running') return true
    const controller = ctx.get('sessionController', false)
    if (controller && typeof controller.state === 'function') {
      try {
        const snapshot = await controller.state({ sessionId })
        if (snapshot && (
          snapshot.running ||
          snapshot.active ||
          snapshot.status === 'running' ||
          snapshot.turnOpen ||
          (Array.isArray(snapshot.queue) && snapshot.queue.length > 0)
        )) {
          return true
        }
      } catch { /* ignore */ }
    }
    return false
  }

  async function waitForSessionIdle(sessionId, signal) {
    let seenRunning = false
    let idleTicks = 0
    for (let tick = 0; tick < 1800; tick += 1) {
      if (signal?.aborted) throw new Error('已停止本轮发言')
      const running = await isSessionRunning(sessionId)
      if (running) {
        seenRunning = true
        idleTicks = 0
      } else if (seenRunning) {
        idleTicks += 1
        if (idleTicks >= 2) break
      } else if (tick >= 20) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 600))
    }
  }

  function extractTurnReply(events, { sinceIndex = 0, turn = null } = {}) {
    const slice = events.slice(Math.max(0, sinceIndex))
    let lastForTurn = ''
    let lastAny = ''
    for (const ev of slice) {
      if (!ev || ev.type !== 'assistant/message') continue
      const text = extractTextBlocks(ev.data?.message?.content ?? ev.data?.content)
      if (!text) continue
      lastAny = text
      if (turn !== null && turn !== undefined && ev.data?.turn === turn) {
        lastForTurn = text
      }
    }
    return (lastForTurn || lastAny).trim()
  }

  async function readAssistantReplySince(sessionId, sinceIndex = 0, turn = null) {
    const events = await readSessionEvents(sessionId).catch(() => [])
    return extractTurnReply(events, { sinceIndex, turn })
  }

  // Run one complete native DSH turn for a room bot, subscribing to DSH's
  // first-class `session/event` and `agent/status` events BEFORE `deliver()` so
  // multi-step tool-calling turns never return early and always capture the
  // final assistant reply.
  async function runRoomBotTurn(sessionId, prompt, signal, onProgress = null) {
    if (signal?.aborted) throw new Error('已停止本轮发言')
    const beforeIndex = await lastSessionSeq(sessionId)
    const report = (patch) => {
      if (typeof onProgress !== 'function') return
      try { onProgress({ sessionId, ...patch }) } catch { /* ignore */ }
    }

    // Fallback when running in minimal harnesses without ctx.on
    if (typeof ctx.on !== 'function') {
      report({ stage: 'thinking', detail: '正在思考分析…' })
      await deliver(sessionId, prompt)
      await waitForSessionIdle(sessionId, signal)
      const text = await readAssistantReplySince(sessionId, beforeIndex)
      return { text, sessionId }
    }

    return new Promise((resolve, reject) => {
      let done = false
      let seenRunning = false
      let seenTurnStart = false
      let turnEnded = false
      let endedTurn = null
      let endedReason = null
      let lastAssistantText = ''
      let lastSessionRef = null
      let settleTimer = null
      let pollTimer = null
      let hardTimer = null
      let offSession = () => {}
      let offStatus = () => {}
      let offDisposed = () => {}

      const cleanup = () => {
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
        try { offSession() } catch { /* ignore */ }
        try { offStatus() } catch { /* ignore */ }
        try { offDisposed() } catch { /* ignore */ }
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      const finish = async () => {
        if (done) return
        done = true
        cleanup()
        try {
          let text = ''
          if (lastSessionRef) {
            const snap = snapshotEventsOfSession(lastSessionRef)
            if (snap.length) text = extractTurnReply(snap, { sinceIndex: beforeIndex, turn: endedTurn })
          }
          if (!text) text = await readAssistantReplySince(sessionId, beforeIndex, endedTurn)
          if (!text) text = lastAssistantText
          if (!text && endedReason === 'aborted') {
            return reject(new Error('本轮发言已中止'))
          }
          if (!text && endedReason === 'error') {
            return reject(new Error('Bot 执行出错，未生成回复'))
          }
          resolve({ text: String(text || '').trim(), sessionId, ...(endedTurn != null && {turn:endedTurn}) })
        } catch (error) {
          reject(error)
        }
      }

      const fail = (error) => {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }

      const scheduleFinish = (delayMs = 200) => {
        if (done || settleTimer) return
        settleTimer = setTimeout(() => {
          settleTimer = null
          void finish()
        }, delayMs)
      }

      const onAbort = () => fail(new Error('已停止本轮发言'))
      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      offSession = ctx.on('session/event', (session, event) => {
        if (done || !session || String(session.id) !== String(sessionId) || !event) return
        lastSessionRef = session
        if (event.type === 'turn/start') {
          seenTurnStart = true
          seenRunning = true
          if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
          report({ stage: 'thinking', detail: '正在思考分析…' })
          return
        }
        if (event.type === 'assistant/message') {
          seenTurnStart = true
          seenRunning = true
          const text = extractTextBlocks(event.data?.message?.content ?? event.data?.content)
          if (text) {
            lastAssistantText = text
            report({ stage: 'drafting', detail: '正在整理回复…', preview: text.slice(0, 160) })
          }
          return
        }
        if (event.type === 'tool/call') {
          seenTurnStart = true
          seenRunning = true
          const toolName = String(event.data?.name || '').trim()
          report({
            stage: 'tool',
            tool: toolName || null,
            detail: toolName ? `正在调用工具 ${toolName}…` : '正在调用工具…',
          })
          return
        }
        if (event.type === 'tool/result') {
          seenTurnStart = true
          seenRunning = true
          report({ stage: 'thinking', tool: null, detail: '工具执行完成，继续思考…' })
          return
        }
        if (event.type === 'turn/end') {
          turnEnded = true
          endedTurn = event.data?.turn ?? null
          endedReason = event.data?.reason?.kind ?? null
          report({ stage: 'finishing', tool: null, detail: '即将发送回复…' })
          // Give agent/status -> idle a brief moment to arrive; resolve shortly after either way.
          scheduleFinish(250)
        }
      }) || (() => {})

      offStatus = ctx.on('agent/status', (payload) => {
        if (done || !payload) return
        const agent = payload.agent || payload
        const id = sessionIdOfAgent(agent) || payload.sessionId || agent?.id
        if (String(id) !== String(sessionId)) return
        if (agent?.session) lastSessionRef = agent.session
        const status = payload.status || agent?.status
        if (status === 'running') {
          if (!seenRunning) report({ stage: 'thinking', detail: '正在思考分析…' })
          seenRunning = true
          if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
          return
        }
        if (status === 'idle') {
          if (turnEnded) {
            if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
            void finish()
          } else if (seenRunning && (seenTurnStart || lastAssistantText)) {
            scheduleFinish(300)
          }
        }
      }) || (() => {})

      offDisposed = ctx.on('agent/disposed', (payload) => {
        if (done || !payload) return
        const agent = payload.agent || payload
        const id = sessionIdOfAgent(agent) || agent?.id
        if (String(id) !== String(sessionId)) return
        if (agent?.session) lastSessionRef = agent.session
        void finish()
      }) || (() => {})

      // Safety-net poll (every 2s) in case an environment drops agent/status
      // after turn/end or completes without emitting turn/end.
      pollTimer = setInterval(async () => {
        if (done) return
        try {
          const running = await isSessionRunning(sessionId)
          if (running) {
            seenRunning = true
          } else if (turnEnded || (seenRunning && (seenTurnStart || lastAssistantText))) {
            void finish()
          }
        } catch { /* ignore */ }
      }, 2000)
      if (typeof pollTimer.unref === 'function') pollTimer.unref()

      hardTimer = setTimeout(() => {
        fail(new Error('Bot 群聊响应超时（超过 15 分钟）'))
      }, 15 * 60 * 1000)
      if (typeof hardTimer.unref === 'function') hardTimer.unref()

      report({ stage: 'queued', detail: '已派发给 Bot，正在启动…' })
      Promise.resolve()
        .then(() => deliver(sessionId, prompt))
        .catch((error) => fail(error))
    })
  }

  async function cancelSession(sessionId) {
    const controller = ctx.get('sessionController', false)
    if (controller && typeof controller.cancel === 'function') {
      await controller.cancel({ sessionId })
      return true
    }
    const agent = await liveAgent(sessionId)
    if (agent && typeof agent.cancel === 'function') {
      await agent.cancel({ kind: 'user' })
      return true
    }
    return false
  }

  async function state() {
    const [bots, tasks, bindings, workspaces, members, rooms] = await Promise.all([
      store.listBots(),
      store.listTasks(),
      store.listBindings(),
      listWorkspaces(),
      store.listMembers(),
      store.listRooms(),
    ])
    const acp = acpRuntime ? { ...acpRuntime.state(), scan: acpRuntime.cachedScan() } : null
    const realtimeProgress = realtimeRuntime ? realtimeRuntime.allActiveProgress() : {}
    const rounds = await store.read(db => db.rounds.map(({id, taskId, taskRevision, runtimeType, sessionId, botId, status, startedAt, endedAt, note, result, acpRunId}) =>
      ({ id, taskId, taskRevision: taskRevision || 1, runtimeType: runtimeType || 'dsh', sessionId, botId, status, startedAt, endedAt, note: String(note || result || '').slice(0, 500), acpRunId })))
    return { bots, tasks, taskPermission:await store.taskPermission(), bindings: bindings.map(({ externalId, defaults, engineKey, ...binding }) => binding), workspaces, members, rooms, acp, realtimeProgress, realtimeWork:realtimeRuntime?.activeWork?.() || {}, realtimeActivity:realtimeRuntime?.activitySnapshots?.() || {}, rounds }
  }

  async function dispose() {
    serviceDisposed = true
    for (const sessionId of [...disposers.keys()]) detach(sessionId)
  }

  // The client needs to know which workspaces this profile can actually show, to
  // tell a dead session binding (old workspace, other profile) from a live one.
  async function listWorkspaces() {
    try {
      const registry = ctx.get('workspaceRegistry', false);
      if (!registry || typeof registry.list !== 'function') return [];
      const rows = await registry.list();
      const state = typeof registry.state === 'object' && registry.state ? registry.state : null;
      return (rows || []).map((w) => ({
        id: String(w.workspaceId || w.id),
        path: (w.header && w.header.path) || w.path || w.cwd || null,
        title: (w.header && w.header.title) || w.title || null,
        default: Boolean(state && state.defaultWorkspaceId === String(w.workspaceId || w.id)),
      }));
    } catch (error) {
      trace('listWorkspaces failed: ' + String(error && error.message || error));
      return [];
    }
  }

  return {
    attach,
    detach,
    dispose,
    setAcpRuntime,
    setRoomService,
    setRealtimeRuntime,
    rooms: () => roomService,
    realtime: () => realtimeRuntime,
    memory,
    ensureRoomBotSession,
    runRoomBotTurn,
    lastSessionSeq,
    waitForSessionIdle,
    readAssistantReplySince,
    readTaskSession,
    cancelSession,
    killSessionJobs,
    steerTask,
    modelCatalog,
    isAcpBot,
    isRealtimeBot,
    acp: () => acpRuntime,
    roleOfSession,
    agentCwdOf,
    workspaceIdForCwd,
    attachSessionToWorkspace,
    botForSession,
    createWorkspaceChat,
    setWorkspaceBot,
    openBotChat,
    dispatchTask,
    scheduleDispatches,
    newTaskSession,
    openTaskSession,
    workspacePathFor,
    normalizeWorkspace,
    finishRound,
    drainQueue,
    stopRound,
    deliver,
    notifyOrchestrator,
    inboxText,
    flushPendingNotifications,
    state,
    listWorkspaces,
    ORCHESTRATOR_TOOLS,
    WORKER_TOOLS,
    resolveBotPreset,
    createUserMessage: userMessage,
    skillGuardFor: guardSkills,
    skillCatalog,
    botSkills,
    refreshBot,
    debug: () => traces.slice(-30),
  }
}
