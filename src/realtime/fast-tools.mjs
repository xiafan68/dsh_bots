import { lookupFields, relationFields, describeEntry, MEMORY_TYPES } from '../memory-document.mjs'
import { canLinkTask, formatTaskSession } from './task-session.mjs'
import { planLines } from './task-plan.mjs'
// Non-blocking Fast Coordinator Toolset (`FAST_TOOLS`) for Fast Runtime's Event Loop.
// Every tool here performs fast (< 10ms) in-memory/local state inspection, memory read/write,
// or asynchronous Slow Runtime task dispatch/steer/revise/cancel — NEVER blocking on long
// shell commands, file edits, or full Slow Agent turns.

const JOB = {
  name: 'fast_task_submit',
  description: '仅当用户授权且判断适合 Bot 独立执行时派发。不得派给 Bot 代建或代做用户本人的待办。复杂目标及其依赖步骤保留在一个任务中，由执行方规划并验证。多项独立工作用 fast_task_batch。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '清晰的一句话任务标题' },
      brief: { type: 'string', description: '用一两句话忠实转述用户对应的目标、明确约束与验证要求。不要猜测原因、添加需求或编造验收标准。' },
      assignee_bot_id: { type: 'string', description: '可选：指定派给哪个 Bot ID；留空则按当前实时 Bot 的默认慢执行策略（自身慢模型 / 主控编排）派发' },
      workspace_id: { type: 'string', description: '可选：指定执行工作区 ID 或路径；留空默认使用当前会话工作区' },
      use_worktree: { type: 'boolean', description: '可选：是否在独立 Git Worktree 分支中隔离执行（多任务并行改代码时推荐开启）' },
      priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: '优先级，默认 normal' },
    },
    required: ['title', 'brief'],
  },
}

const catalog = Object.freeze([
  {
    name:'fast_task_comment',
    description:'仅在用户明确要给当前对话的一项任务留言时使用。系统记录用户原话，不派发、不追加执行指令、不验收。',
    parameters:{type:'object',additionalProperties:false,required:['task_id'],properties:{task_id:{type:'string'}}},
  },
  {
    name: 'fast_task_list',
    description: '快速查看任务板上的任务列表（含正在运行、等待确认、待办与近期已完成任务）。用户询问任务状态或需区分多个在办任务时调用。',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '可选状态过滤：in_progress / in_review / blocked / todo / done / canceled' },
        keyword: { type: 'string', description: '可选关键词过滤' },
        only_current_conversation: { type: 'boolean', description: '是否只看当前实时对话关联的任务，默认 false' },
        limit: { type: 'number', description: '返回条数上限，默认 15' },
      },
    },
  },
  {
    name: 'fast_task_get',
    description: '查看任务版本、执行状态和评论，在私聊附上可操作的任务卡片。用户想验收时可用它展示交付，由用户点击或输入确认完成和任务编号。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务编号，如 T-0001' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'fast_task_session',
    description: '只读查询本次私聊派发的 DSH 任务会话，返回执行方的实际回复和交付记录，最新回复在前。默认当前轮，历史轮次编号可查 fast_task_get。按页继续查看，不会重启任务。',
    parameters: { type:'object', additionalProperties:false, required:['task_id'], properties:{
      task_id:{type:'string', description:'任务编号，如 T-0001'},
      round_id:{type:'string', description:'可选，指定该版本的历史轮次，如 round-12'},
      page:{type:'integer', minimum:1},
    } },
  },
  JOB,
  {
    name: 'fast_task_batch',
    description: '一次派发多个相互独立的任务，按用户要求列全所有任务。只调用一次，不重复单独派单。',
    parameters: { type: 'object', required: ['jobs'], properties: {
      jobs: {
        type: 'array', minItems: 2,
        items: {
          type: 'object', required: ['brief'],
          properties: {
            ...JOB.parameters.properties,
            title: { type:'string', description:'可省略。仅用于显示，不添加实施细节。' },
            brief: { type:'string', description:'尽可能带上用户原话，可忠实概括，保留明确约束，不添加新要求。' },
          },
        },
      },
    } },
  },
  {
    name: 'fast_project_info',
    description: '仅用于回答项目依赖、框架、语言是什么。不能调查故障或改动项目。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'fast_task_steer',
    description: '向正在运行或等待用户回答的后台任务无损注入增量补充约束或拍板回复（不推翻原目标、不增加 Revision，后台慢模型在下一个工具步骤边界立即吸收）。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '目标任务 ID，如 T-0001' },
        note: { type: 'string', description: '需要同步给后台执行器的补充约束、上下文或对提问的明确答复' },
      },
      required: ['task_id', 'note'],
    },
  },
  {
    name: 'fast_task_revise',
    description: '当用户修改或推翻了某项在办任务的核心目标时调用：将 task_revision + 1（立即隔离旧版本迟到结果）、中止过时的旧轮次，并以新目标重新派发执行。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '目标任务 ID，如 T-0001' },
        title: { type: 'string', description: '可选：更新后的任务标题' },
        brief: { type: 'string', description: '更新后的完整目标与要求说明' },
        clear_supplements: { type: 'boolean', description: '是否清空旧版本下的历史补充约束，默认 false' },
      },
      required: ['task_id', 'brief'],
    },
  },
  {
    name: 'fast_task_cancel',
    description: '立即取消并停止某项后台任务（先完成逻辑取消屏障，再中止底层慢模型会话与后台工具进程）。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '目标任务 ID，如 T-0001' },
        reason: { type: 'string', description: '可选取消原因' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'fast_bot_list',
    description: '列出当前可用的所有 Bot（ID、名称、引擎类型、主控标记与擅长技能），用于决定将特定专业任务委派给谁。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'fast_workspace_list',
    description: '列出当前宿主已注册的工作区列表（workspace_id、名称、路径、是否默认）。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'fast_memory_list',
    description: '列出用户长期记忆（scope="user"）、当前项目公共记忆（scope="workspace"）或当前 Bot 私有长期记忆（scope="bot"）的目录索引。',
    parameters: {
      type: 'object',
      properties: {
        ...lookupFields,
        scope: { type: 'string', enum: ['user', 'workspace', 'bot'], description: 'user、workspace 或 bot' },
      },
      required: ['scope'],
    },
  },
  {
    name: 'fast_memory_read',
    description: '读取一条工作区公共记忆或 Bot 私有记忆的完整内容。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['user', 'workspace', 'bot'] },
        id: { type: 'string', description: '记忆条目 ID，如 mem-xxxx' },
      },
      required: ['scope', 'id'],
    },
  },
  {
    name: 'fast_memory_write',
    description: '仅在用户明确要求记住或保存时，将内容沉淀到用户长期记忆（user）、项目公共记忆（workspace）或 Bot 私有记忆（bot）。普通聊天和无未来复用价值的内容不要写入。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['user', 'workspace', 'bot'] },
        id: { type: 'string', description: '更新已有条目时填 ID，新增留空' },
        title: { type: 'string', description: '记忆标题' },
        ...relationFields,
        memory_type: { type: 'string', enum: MEMORY_TYPES, description: 'fact 是事实，preference 是偏好，guidance 是经验指导，decision 是已确认决定。' },
        content: { type: 'string', description: 'Markdown 内容' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
      },
      required: ['scope', 'title', 'content'],
    },
  },
  {
    name: 'fast_room_read',
    description: '读取当前关联群聊（或指定 room_id）的最近消息上下文。',
    parameters: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '可选群聊 ID，如 room-001' },
        before_seq: { type: 'number', description: '可选，只读该序号之前的历史消息' },
        limit: { type: 'number', description: '读取条数，默认 20' },
      },
    },
  },
])

export const TASK_SESSION = catalog.find(t=>t.name==='fast_task_session')
export const PERSONAL_TASK = {
  name:'fast_task_personal',
  description:'在当前工作区创建一条由用户本人负责的待办。标题写用户要做的事，时间和原始要求由系统保存。不执行、不派给 Bot。',
  parameters:{type:'object',additionalProperties:false,required:['title'],properties:{title:{type:'string',minLength:1,maxLength:100}}},
}
export const ADAPTIVE_PERSONAL_TASK = {
  ...PERSONAL_TASK,
  description:'用户明确要求为本人创建一条待办时调用。负责人固定为本人，不启动执行。需要文档时先完成文档，再把真实路径和回执编号写入 brief。原始要求由系统另行保留。',
  parameters:{...PERSONAL_TASK.parameters,properties:{...PERSONAL_TASK.parameters.properties,
    brief:{type:'string',minLength:1,maxLength:12000,description:'待办详情和经核实的文档路径、回执、要点，不得编造。'},
  }},
}
export const isTaskWrite = name => /^fast_task_(personal|submit|batch|steer|cancel|revise)$/.test(name)
export const SLOW_TASK_SCHEMAS = Object.freeze(catalog.filter(t => isTaskWrite(t.name)))
export const FAST_TOOL_SCHEMAS = Object.freeze(catalog.filter(t => !isTaskWrite(t.name) && t.name !== 'fast_task_session'))

export async function executeFastTool(name, rawArgs, env) {
  if (isTaskWrite(name) || name === 'fast_task_session') return '当前工具仅限后台主管使用。'
  return executeTool(name,rawArgs,env)
}

export async function executeSlowTool(name, rawArgs, env) {
  if (!isTaskWrite(name) && name !== 'fast_task_session') return '无效的任务操作。'
  return executeTool(name,rawArgs,env)
}

async function executeTool(name, rawArgs, env) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const {
    conversationId,
    roomId = null,
    bot,
    workspaceId = null,
    userId = 'local',
    store,
    service,
    memory,
    contextManager,
    coordinator, // { submitSlowTask, steerSlowTask, reviseSlowTask, cancelSlowTask }
  } = env

  try {
    switch (name) {
      case 'fast_project_info':
        if (roomId || !env.projectInfo) return '当前对话无法读取项目清单，未创建任务。'
        return await env.projectInfo()
      case 'fast_task_list': {
        let tasks = await store.listTasks()
        if (args.only_current_conversation) {
          tasks = tasks.filter((t) =>
            t.conversationId === conversationId ||
            t.sourceSessionId === conversationId ||
            (roomId && t.sourceRoomId === roomId),
          )
        }
        if (args.status) tasks = tasks.filter((t) => t.status === args.status)
        if (args.keyword && String(args.keyword).trim()) {
          const q = String(args.keyword).trim().toLowerCase()
          tasks = tasks.filter((t) =>
            String(t.id || '').toLowerCase().includes(q) ||
            String(t.title || '').toLowerCase().includes(q) ||
            String(t.brief || '').toLowerCase().includes(q),
          )
        }
        const limit = Math.max(1, Math.min(40, Number(args.limit) || 15))
        if (!tasks.length) return '当前没有匹配的任务。'
        return tasks.slice(0, limit).map((t) => {
          if (t.conversationId === conversationId || canLinkTask(t,conversationId)) env.onTask?.(t.id, false, t)
          const who = t.assignee?.id ? `指派:${t.assignee.id}` : '未指派'
          const wait = t.waitingUser?.question ? ` · 等待用户确认:${t.waitingUser.question}` : ''
          return `${t.id} [${t.status}] Rev#${t.taskRevision || 1} ${t.title} (${who}${t.conversationId === conversationId ? ' · 本对话' : ''}${wait})`
        }).join('\n')
      }

      case 'fast_task_comment': {
        const text = env.userFeedback?.trim()
        const id = args.task_id
        if (!text || typeof id !== 'string' || !/^T-\d+$/.test(id) ||
            (!env.adaptive && (!/(?:留言|评论|备注|反馈)/.test(text) || /(?:查看|看看|读|显示|列出|有没有|什么).{0,12}(?:留言|评论|备注|反馈)/.test(text) ||
            /(?:不用|不要|别|禁止|无需).{0,8}(?:留言|评论|备注|反馈)/.test(text))) ||
            (text.match(/T-\d+/gi) || []).some(value => value.toUpperCase() !== id)) return '没有明确的留言要求，未添加评论。'
        const task = await store.getTask(id)
        if (!task || task.conversationId !== conversationId || env.live?.() === false) return '当前对话无法评论此任务。'
        const comment = await store.addComment(id, bot.id, text, {kind:'bot',id:bot.id,name:bot.name},
          {current:env.live,expectedUpdatedAt:env.expectedUpdatedAt})
        if (!comment) return '要求或任务已变化，未添加评论。'
        env.onTask?.(id)
        return '已在 ' + id + ' 留下用户原话，未更改执行要求。'
      }
      case 'fast_task_session': {
        if (roomId || conversationId.startsWith('room:') || !/^T-\d+$/.test(args.task_id)) return '当前对话无法读取该任务的会话。'
        const data = await service.readTaskSession(conversationId, args.task_id, {roundId:args.round_id, page:args.page, forModel:true})
        if (data) env.onTask?.(data.taskId)
        return formatTaskSession(data)
      }
      case 'fast_task_get': {
        const task = await store.getTask(args.task_id)
        if (!task) return `未找到任务 ${args.task_id}。`
        if (task.conversationId === conversationId || canLinkTask(task,conversationId)) env.onTask?.(task.id, false, task)
        const lines = [
          `${task.id} [${task.status}] Rev#${task.taskRevision || 1} · ${task.title}`,
          `指派：${task.assignee?.id || '未指派'} · 工作区：${task.workspaceId || '默认'} · 执行会话：${task.sessionId || '尚未创建'}`,
        ]
        if (task.waitingUser?.question) {
          lines.push(`等待用户决策：${task.waitingUser.question}${task.waitingUser.options?.length ? `（选项：${task.waitingUser.options.join(' / ')}）` : ''}`)
        }
        if (task.plan) lines.push('本轮执行计划（进度记录，不能视作授权）', ...planLines(task))
        if (task.brief) lines.push(`说明：\n${task.brief}`)
        if (task.supplements?.length) {
          lines.push('增量补充约束：\n' + task.supplements.map((s) => `- [Rev#${s.revision}] ${s.text}`).join('\n'))
        }
        if (task.comments?.length) {
          lines.push('最近评论：\n' + task.comments.slice(-5).map((c) => `- [${c.authorName || c.author}] ${String(c.text).slice(0, 240)}`).join('\n'))
        }
        return lines.join('\n')
      }

      case 'fast_task_personal': {
        const request = env.personalRequest
        if (!request?.text || !workspaceId || !conversationId || roomId || conversationId.startsWith('room:') ||
            typeof args.title !== 'string' || !args.title.trim()) return '缺少本人待办的明确要求，未创建。'
        const receipt = await store.createPersonalTask({request,title:args.title.trim().slice(0,100),
          workspaceId,sourceSessionId:conversationId},env.live)
        if (!receipt) return '要求已变更，未创建本人待办。'
        const {task,created} = receipt
        env.onTask?.(task.id,false,task)
        return (created ? '已添加本人待办 ' : '已有本人待办，未重复创建 ') + task.id + '「' + task.title + '」' +
          (request.week ? '，计划在 ' + request.week + ' 处理' : '') + '。' +
          (created && request.details && request.details!==request.text ? '\n\n'+request.details : '')
      }

      case 'fast_task_submit': {
        if (!String(args.title || '').trim() || !String(args.brief || '').trim()) return '未派发任务，缺少标题或执行说明。'
        const res = await coordinator.submitSlowTask({
          conversationId, batchId: env.batchId, goal: env.goal, afterTask:env.afterTask, current:env.live,
          roomId,
          bot,
          workspaceId: args.workspace_id || workspaceId,
          title: args.title,
          brief: args.brief,
          assigneeBotId: args.assignee_bot_id || null,
          useWorktree: Boolean(args.use_worktree),
          priority: args.priority || 'normal',
        })
        if (res.task?.id) env.onTask?.(res.task.id, res.ok && roomId && res.cardPosted)
        if (!res.ok) return (res.task?.id || '') + '「' + args.title + '」派发失败，' + res.error
        if (res.queued) return res.task.id + '「' + res.task.title + '」已排队，有空位后自动启动。'
        if (res.task.afterTask) return res.task.id + '「' + res.task.title + '」已排在 ' + res.task.afterTask.id + ' 之后，尚未开始。'
        return '已启动 ' + res.task.id + '「' + res.task.title + '」'
      }

      case 'fast_task_steer': {
        const res = await coordinator.steerSlowTask({
          expectedUpdatedAt: env.expectedUpdatedAt,
          conversationId,
          bot,
          taskId: args.task_id,
          note: args.note,
        })
        if (!res.ok) return `补充同步失败：${res.error}`
        env.onTask?.(res.taskId || args.task_id, env.decision && ['steer','redispatch'].includes(res.deliveryMode))
        if (res.deliveryMode === 'waiting') return '已保存到 ' + res.taskId + '，仍按原顺序等待前一项交回。'
        return ['recorded','recorded_acp'].includes(res.deliveryMode)
          ? '已记到 ' + res.taskId + '，执行方下一轮会看到。'
          : '已把补充要求发给 ' + res.taskId + '。'
      }

      case 'fast_task_revise': {
        const res = await coordinator.reviseSlowTask({
          expectedUpdatedAt:env.expectedUpdatedAt,
          conversationId,
          bot,
          taskId: args.task_id,
          title: args.title,
          brief: args.brief,
          clearSupplements: Boolean(args.clear_supplements),
        })
        if (!res.ok) return `目标修订失败：${res.error}`
        env.onTask?.(res.taskId || args.task_id)
        if (res.queued) return `任务 ${res.taskId} 已升级至 Rev#${res.taskRevision}，新轮次已排队。`
        return `已将任务 ${res.taskId} 升级至 Rev#${res.taskRevision}，旧执行已隔离中止，新轮次 ${res.roundId || ''} 已启动。`
      }

      case 'fast_task_cancel': {
        const res = await coordinator.cancelSlowTask({
          expectedUpdatedAt: env.expectedUpdatedAt,
          conversationId,
          bot,
          taskId: args.task_id,
          reason: args.reason || '用户请求取消',
        })
        if (!res.ok) return `取消失败：${res.error}`
        env.onTask?.(res.taskId || args.task_id)
        return `已取消并停止任务 ${res.taskId}。`
      }

      case 'fast_bot_list': {
        const bots = (await store.listBots()).filter((b) => !b.archived)
        if (!bots.length) return '当前没有配置任何 Bot。'
        return bots.map((b) => {
          const kind = b.runtime?.kind === 'acp'
            ? `外部ACP(${b.runtime.label || b.runtime.agentId || 'cli'})`
            : b.runtime?.kind === 'realtime'
              ? (b.runtime.realtimeMode === 'native' ? 'Realtime Bot · DSH Loop' : 'Realtime Bot · Fast + Slow')
              : 'DSH原生Bot'
          return `- ${b.id}「${b.name}」 [${kind}]${b.isOrchestrator ? ' [主控]' : ''}${b.id === bot?.id ? ' [你自己]' : ''}${b.botSkills?.length ? ` · 专属技能:${b.botSkills.join('/')}` : ''}`
        }).join('\n')
      }

      case 'fast_workspace_list': {
        const list = typeof service?.listWorkspaces === 'function' ? await service.listWorkspaces() : []
        if (!list.length) return '暂无已注册工作区。'
        return list.map((w) => `- ${w.id} · ${w.title || w.path}${w.default ? ' [默认]' : ''}${w.id === workspaceId ? ' [当前会话]' : ''} (${w.path || ''})`).join('\n')
      }

      case 'fast_memory_list': {
        if (!memory) return '记忆服务未启用。'
        if (args.scope === 'user') {
          const list = await memory.listUser(userId,{query:args.query,related_to:args.related_to})
          return list.length
            ? list.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n')
            : '当前用户暂无长期记忆。'
        }
        if (args.scope === 'workspace') {
          if (!workspaceId) return '当前会话未绑定具体工作区，无法读取工作区记忆。'
          const list = await memory.listWorkspace(workspaceId,{query:args.query,related_to:args.related_to})
          return list.length
            ? list.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n')
            : '当前工作区暂无公共记忆。'
        }
        if (!bot?.id) return '未绑定 Bot。'
        const list = await memory.listBot(bot.id,{query:args.query,related_to:args.related_to,inWorkspace:workspaceId})
        return list.length
          ? list.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n')
          : '你暂无私有长期记忆。'
      }

      case 'fast_memory_read': {
        if (!memory) return '记忆服务未启用。'
        const entry = args.scope === 'user'
          ? await memory.readUser(userId, args.id, true)
          : args.scope === 'workspace'
          ? (workspaceId ? await memory.readWorkspace(workspaceId, args.id, true) : null)
          : (bot?.id ? await memory.readBot(bot.id, args.id, workspaceId, true) : null)
        if (!entry) return `未找到记忆条目 ${args.id}。`
        return describeEntry(entry)
      }

      case 'fast_memory_write': {
        if (!memory) return '记忆服务未启用。'
        if (args.scope === 'user') {
          const saved = await memory.writeUser(userId, {
            id: args.id, title: args.title, content: args.content,
            tags: args.tags, topic: args.topic, relations: args.relations, memoryType: args.memory_type,
            updatedBy: bot ? `${bot.name}(${bot.id})` : 'realtime-fast', source: conversationId,
          })
          return `已写入用户长期记忆 ${saved.id}「${saved.title}」。`
        }
        if (args.scope === 'workspace') {
          if (!workspaceId) return '当前会话未绑定工作区，无法写入工作区记忆。'
          const saved = await memory.writeWorkspace(workspaceId, {
            id: args.id,
            title: args.title,
            content: args.content,
            tags: args.tags, topic:args.topic, relations:args.relations, memoryType: args.memory_type,
            updatedBy: bot ? `${bot.name}(${bot.id})` : 'realtime-fast',
            source: conversationId,
          })
          return `已写入工作区公共记忆 ${saved.id}「${saved.title}」。`
        }
        if (!bot?.id) return '未绑定 Bot。'
        const saved = await memory.writeBot(bot.id, {
          id: args.id,
          title: args.title,
          content: args.content,
          workspaceId, inWorkspace:workspaceId, tags:args.tags, topic:args.topic, relations:args.relations, memoryType: args.memory_type,
          updatedBy: `${bot.name}(${bot.id})`,
          source: conversationId,
        })
        return `已写入个人长期记忆 ${saved.id}「${saved.title}」。`
      }

      case 'fast_room_read': {
        const rooms = service?.rooms?.()
        const targetRoom = args.room_id || roomId
        if (!rooms || !targetRoom) return '当前上下文无关联群聊。'
        const msgs = await rooms.listMessages(targetRoom, { beforeSeq:args.before_seq ?? null, limit: Number(args.limit) || 20 })
        if (!msgs.length) return '群聊暂无消息。'
        return msgs.map((m) => `#${m.seq} [${m.sender?.name || '成员'}] ${m.text}`).join('\n')
      }

      default:
        return `未知的 Fast 工具：${name}`
    }
  } catch (error) {
    return `工具 ${name} 执行异常：${error?.message || error}`
  }
}
