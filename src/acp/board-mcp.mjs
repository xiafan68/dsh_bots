#!/usr/bin/env node
// MCP stdio bridge: exposes the dsh-bots task board to an external coding agent
// (Claude Code, Codex, Gemini CLI, Antigravity, ...) as ordinary MCP tools.
//
// It is intentionally tiny: all state lives in the DSH process, reached over a
// loopback HTTP bridge with a per-run bearer token. Stdout is reserved for
// JSON-RPC only; diagnostics go to stderr.
import { lookupFields, relationFields, taskMemoryFields } from '../memory-document.mjs'

const BRIDGE_URL = process.env.DSH_BOTS_BRIDGE_URL || ''
const BRIDGE_TOKEN = process.env.DSH_BOTS_BRIDGE_TOKEN || ''
const SERVER_NAME = 'dsh-bots-board'
const SERVER_VERSION = '0.4.0'

const TOOLS = [
  {
    name: 'bot_skill_list',
    description: '列出当前 Bot 挂载的专属技能及用途。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bot_skill_read',
    description: '读取当前 Bot 已挂载的专属技能全文。',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'board_task_list',
    description: '列出任务板的在办与历史任务，可按状态、工作区或关键词过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '可选状态过滤' },
        workspace_id: { type: 'string', description: '可选工作区 ID' },
        keyword: { type: 'string', description: '可选关键词' },
        limit: { type: 'number', description: '最多返回条数，默认 30' },
      },
    },
  },
  {
    name: 'board_task_search',
    description: '在任务板全部历史任务中按关键词检索（覆盖标题、说明、评论和交付结论）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        workspace_id: { type: 'string', description: '可选工作区 ID' },
        limit: { type: 'number', description: '最多返回条数，默认 15' },
      },
      required: ['query'],
    },
  },
  {
    name: 'board_task_get',
    description: '读取任务板上任意任务的完整上下文与历史：标题、说明、评论、历次执行轮次、Git 分支与关联群聊摘录。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id，例如 T-0003' },
        comment_limit: { type: 'number', description: '最多返回评论条数，默认 50' },
      },
      required: ['task_id'],
    },
  },
  {
    name:'task_memory',
    description:'查询、读取或写入当前任务的经验笔记。',
    inputSchema:{type:'object',properties:taskMemoryFields},
  },
  {
    name: 'workspace_memory_list',
    description: '列出当前工作区的公共记忆目录（团队成员与 Bot 共享）。',
    inputSchema: { type: 'object', properties: lookupFields },
  },
  {
    name: 'workspace_memory_read',
    description: '读取当前工作区指定公共记忆条目的完整正文。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '记忆条目 ID' } },
      required: ['id'],
    },
  },
  {
    name: 'workspace_memory_write',
    description: '新增或更新当前工作区的公共记忆（沉淀架构约定、决策、环境说明）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '可选：更新已有条目 ID' },
        title: { type: 'string', description: '记忆标题' },
        ...relationFields,
        content: { type: 'string', description: 'Markdown 正文' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'bot_memory_list',
    description: '列出你自己的私有长期记忆目录。',
    inputSchema: { type: 'object', properties: lookupFields },
  },
  {
    name: 'bot_memory_read',
    description: '读取你自己某条私有长期记忆的完整正文。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '记忆条目 ID' } },
      required: ['id'],
    },
  },
  {
    name: 'bot_memory_write',
    description: '新增或更新你自己的私有长期记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '可选：更新已有条目 ID' },
        title: { type: 'string', description: '记忆标题' },
        ...relationFields,
        content: { type: 'string', description: 'Markdown 正文' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'board_room_read',
    description: '读取指定群聊或当前关联群聊的讨论记录。',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '群聊 ID，留空则读当前关联群聊' },
        before_seq: { type: 'number', description: '可选，只读该序号之前的历史消息' },
        limit: { type: 'number', description: '最多返回条数，默认 30' },
      },
    },
  },
  {
    name: 'board_task_comment',
    description: '在任务下留一条评论。给主控补充上下文、记录判断、说明打回原因。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id' },
        text: { type: 'string', description: '评论内容' },
      },
      required: ['task_id', 'text'],
    },
  },
  {
    name: 'board_task_complete',
    description: '交回任务。必须写清做了什么、怎么验证的、有什么没做到。调用后任务进入待验收。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id' },
        summary: { type: 'string', description: '做了什么：改了哪些文件、关键行为如何变化' },
        evidence: { type: 'string', description: '怎么验证的：命令、输出、截图路径、对比结果' },
        gaps: { type: 'string', description: '没做到的、已知风险、需要主控决策的点' },
      },
      required: ['task_id', 'summary'],
    },
  },
  {
    name: 'board_task_block',
    description: '卡住了：说明缺什么信息、需要谁做决定，任务进入受阻状态并通知主控。不要用它代替「我再试试」。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id' },
        reason: { type: 'string', description: '具体卡在哪、需要什么才能继续' },
      },
      required: ['task_id', 'reason'],
    },
  },
  {
    name: 'board_inbox',
    description: '读取任务板的后台事件（主控留的评论、打回原因等）。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最多返回几条，默认 10' } },
      required: [],
    },
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function callBridge(name, args) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) throw new Error('board bridge is not configured')
  const response = await fetch(`${BRIDGE_URL}/tool`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-bots-token': BRIDGE_TOKEN },
    body: JSON.stringify({ name, args: args || {} }),
    signal: AbortSignal.timeout(30000),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || `bridge HTTP ${response.status}`)
  return payload
}

async function handleCall(params) {
  const name = params && params.name
  const args = (params && params.arguments) || {}
  if (!TOOLS.some((tool) => tool.name === name)) {
    return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
  }
  try {
    const result = await callBridge(name, args)
    return { content: [{ type: 'text', text: String(result.text || '') }], isError: Boolean(result.isError) }
  } catch (error) {
    return { content: [{ type: 'text', text: String(error && error.message ? error.message : error) }], isError: true }
  }
}

async function dispatch(message) {
  const method = message.method
  const id = message.id

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (message.params && message.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    })
    return
  }
  if (method === 'notifications/initialized' || method === 'initialized') return
  if (method === 'ping') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'tools/list') {
    void callBridge('internal_tools_listed', {}).catch(() => {})
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }
  if (method === 'tools/call') {
    const result = await handleCall(message.params || {})
    send({ jsonrpc: '2.0', id, result })
    return
  }
  if (method === 'resources/list') {
    send({ jsonrpc: '2.0', id, result: { resources: [] } })
    return
  }
  if (method === 'prompts/list') {
    send({ jsonrpc: '2.0', id, result: { prompts: [] } })
    return
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).replace(/\r$/, '')
    buffer = buffer.slice(index + 1)
    if (line.trim()) {
      try {
        dispatch(JSON.parse(line)).catch((error) => {
          process.stderr.write(`board-mcp: ${error && error.stack ? error.stack : error}\n`)
        })
      } catch (error) {
        process.stderr.write(`board-mcp: bad message: ${String(error)}\n`)
      }
    }
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))