// Non-blocking Fast Coordinator Toolset (`FAST_TOOLS`) for Fast Runtime's Event Loop.
// Every tool here performs fast (< 10ms) in-memory/local state inspection, memory read/write,
// or asynchronous Slow Runtime task dispatch/steer/revise/cancel — NEVER blocking on long
// shell commands, file edits, or full Slow Agent turns.

export const FAST_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'fast_task_list',
    description: '快速查看任务板上的任务列表（含正在运行、等待确认、待办与近期已完成任务）。在决定合并、取消、修改或新建任务前可随时调用。',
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
    description: '读取指定任务的完整详情，包括当前 Revision 版本、执行状态、用户补充约束、等待确认的问题、评论摘要及产物引用。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务编号，如 T-0001' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'fast_task_submit',
    description: '创建并异步派发一个需要后台慢模型（Slow Runtime）深度执行的任务（查改代码、运行命令、跑测试、深度调研等）。立即返回任务号，不阻塞当前对话。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '清晰的一句话任务标题' },
        brief: { type: 'string', description: '自包含的任务详细说明（包含背景、目标、验收标准、相关约束；后台执行方看不到前台闲聊）' },
        assignee_bot_id: { type: 'string', description: '可选：指定派给哪个 Bot ID；留空则按当前实时 Bot 的默认慢执行策略（自身慢模型 / 主控编排）派发' },
        workspace_id: { type: 'string', description: '可选：指定执行工作区 ID 或路径；留空默认使用当前会话工作区' },
        use_worktree: { type: 'boolean', description: '可选：是否在独立 Git Worktree 分支中隔离执行（多任务并行改代码时推荐开启）' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: '优先级，默认 normal' },
      },
      required: ['title', 'brief'],
    },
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
    description: '列出当前工作区公共记忆（scope="workspace"）或当前 Bot 私有长期记忆（scope="bot"）的目录索引。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['workspace', 'bot'], description: 'workspace 或 bot' },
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
        scope: { type: 'string', enum: ['workspace', 'bot'] },
        id: { type: 'string', description: '记忆条目 ID，如 mem-xxxx' },
      },
      required: ['scope', 'id'],
    },
  },
  {
    name: 'fast_memory_write',
    description: '将用户交代的偏好、架构共识或任务重要结论沉淀到工作区公共记忆（workspace）或个人长期记忆（bot）。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['workspace', 'bot'] },
        id: { type: 'string', description: '更新已有条目时填 ID，新增留空' },
        title: { type: 'string', description: '记忆标题' },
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
        limit: { type: 'number', description: '读取条数，默认 20' },
      },
    },
  },
])

export async function executeFastTool(name, rawArgs, env) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const {
    conversationId,
    roomId = null,
    bot,
    workspaceId = null,
    store,
    service,
    memory,
    contextManager,
    coordinator, // { submitSlowTask, steerSlowTask, reviseSlowTask, cancelSlowTask }
  } = env

  try {
    switch (name) {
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
          const who = t.assignee?.id ? `指派:${t.assignee.id}` : '未指派'
          const wait = t.waitingUser?.question ? ` · 等待用户确认:${t.waitingUser.question}` : ''
          return `${t.id} [${t.status}] Rev#${t.taskRevision || 1} ${t.title} (${who}${t.conversationId === conversationId ? ' · 本对话' : ''}${wait})`
        }).join('\n')
      }

      case 'fast_task_get': {
        const task = await store.getTask(args.task_id)
        if (!task) return `未找到任务 ${args.task_id}。`
        const rounds = await store.listRounds(task.id)
        const lines = [
          `${task.id} [${task.status}] Rev#${task.taskRevision || 1} · ${task.title}`,
          `指派：${task.assignee?.id || '未指派'} · 工作区：${task.workspaceId || '默认'} · 执行会话：${task.sessionId || '尚未创建'}`,
        ]
        if (task.waitingUser?.question) {
          lines.push(`等待用户决策：${task.waitingUser.question}${task.waitingUser.options?.length ? `（选项：${task.waitingUser.options.join(' / ')}）` : ''}`)
        }
        if (task.brief) lines.push(`说明：\n${task.brief}`)
        if (task.supplements?.length) {
          lines.push('增量补充约束：\n' + task.supplements.map((s) => `- [Rev#${s.revision}] ${s.text}`).join('\n'))
        }
        if (task.result) lines.push(`最新交付结果：\n${String(task.result).slice(0, 1200)}`)
        if (task.artifactRefs?.length) {
          lines.push('产物引用：\n' + task.artifactRefs.map((a) => `- ${a.uri} (${a.title})${a.path ? ` -> ${a.path}` : ''}`).join('\n'))
        }
        if (rounds.length) {
          lines.push('最近轮次：\n' + rounds.slice(-4).map((r) => `- ${r.id} [Rev#${r.taskRevision || 1} · ${r.status}] ${r.note || ''}`).join('\n'))
        }
        if (task.comments?.length) {
          lines.push('最近评论：\n' + task.comments.slice(-5).map((c) => `- [${c.authorName || c.author}] ${String(c.text).slice(0, 240)}`).join('\n'))
        }
        return lines.join('\n')
      }

      case 'fast_task_submit': {
        const res = await coordinator.submitSlowTask({
          conversationId,
          roomId,
          bot,
          workspaceId: args.workspace_id || workspaceId,
          title: args.title,
          brief: args.brief,
          assigneeBotId: args.assignee_bot_id || null,
          useWorktree: Boolean(args.use_worktree),
          priority: args.priority || 'normal',
        })
        if (!res.ok) return `派发失败：${res.error}`
        contextManager?.trackConversationTask(conversationId, res.task.id)
        return `已创建并异步启动后台任务 ${res.task.id}「${res.task.title}」（Rev#1，执行方：${res.assigneeId || '默认'}，轮次：${res.roundId || '排队中'}，会话：${res.sessionId || '待分配'}）。`
      }

      case 'fast_task_steer': {
        const res = await coordinator.steerSlowTask({
          conversationId,
          bot,
          taskId: args.task_id,
          note: args.note,
        })
        if (!res.ok) return `补充同步失败：${res.error}`
        return `已将补充信息同步至任务 ${res.taskId}（Rev#${res.taskRevision}，投递模式：${res.deliveryMode}）。`
      }

      case 'fast_task_revise': {
        const res = await coordinator.reviseSlowTask({
          conversationId,
          bot,
          taskId: args.task_id,
          title: args.title,
          brief: args.brief,
          clearSupplements: Boolean(args.clear_supplements),
        })
        if (!res.ok) return `目标修订失败：${res.error}`
        return `已将任务 ${res.taskId} 升级至 Rev#${res.taskRevision}，旧执行已隔离中止，新轮次 ${res.roundId || ''} 已启动。`
      }

      case 'fast_task_cancel': {
        const res = await coordinator.cancelSlowTask({
          conversationId,
          bot,
          taskId: args.task_id,
          reason: args.reason || '用户请求取消',
        })
        if (!res.ok) return `取消失败：${res.error}`
        return `已取消并停止任务 ${res.taskId}。`
      }

      case 'fast_bot_list': {
        const bots = (await store.listBots()).filter((b) => !b.archived)
        if (!bots.length) return '当前没有配置任何 Bot。'
        return bots.map((b) => {
          const kind = b.runtime?.kind === 'acp'
            ? `外部ACP(${b.runtime.label || b.runtime.agentId || 'cli'})`
            : b.runtime?.kind === 'realtime'
              ? '实时双模Bot'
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
        if (args.scope === 'workspace') {
          if (!workspaceId) return '当前会话未绑定具体工作区，无法读取工作区记忆。'
          const list = await memory.listWorkspace(workspaceId)
          return list.length
            ? list.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n')
            : '当前工作区暂无公共记忆。'
        }
        if (!bot?.id) return '未绑定 Bot。'
        const list = await memory.listBot(bot.id)
        return list.length
          ? list.map((e) => `- ${e.id} · ${e.title} — ${e.summary || ''}`).join('\n')
          : '你暂无私有长期记忆。'
      }

      case 'fast_memory_read': {
        if (!memory) return '记忆服务未启用。'
        const entry = args.scope === 'workspace'
          ? (workspaceId ? await memory.readWorkspace(workspaceId, args.id) : null)
          : (bot?.id ? await memory.readBot(bot.id, args.id) : null)
        if (!entry) return `未找到记忆条目 ${args.id}。`
        return `# ${entry.title} (${entry.id})\n\n${entry.content}`
      }

      case 'fast_memory_write': {
        if (!memory) return '记忆服务未启用。'
        if (args.scope === 'workspace') {
          if (!workspaceId) return '当前会话未绑定工作区，无法写入工作区记忆。'
          const saved = await memory.writeWorkspace(workspaceId, {
            id: args.id,
            title: args.title,
            content: args.content,
            tags: args.tags,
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
          workspaceId,
          updatedBy: `${bot.name}(${bot.id})`,
          source: conversationId,
        })
        return `已写入个人长期记忆 ${saved.id}「${saved.title}」。`
      }

      case 'fast_room_read': {
        const rooms = service?.rooms?.()
        const targetRoom = args.room_id || roomId
        if (!rooms || !targetRoom) return '当前上下文无关联群聊。'
        const msgs = await rooms.listMessages(targetRoom, { limit: Number(args.limit) || 20 })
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
