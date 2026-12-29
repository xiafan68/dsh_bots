import { randomUUID } from 'node:crypto'
import { StdioRpc, childEnv } from '../../plugins/dsh-agent-acp/stdio.mjs'
import { sameDirectory } from '../workspaces.mjs'

function servers(launch) {
  return Object.fromEntries((launch.mcpServers || []).map(({ name, command, args, env }) =>
    [name, { command, args, env: Object.fromEntries(env.map(e => [e.name, e.value])) }]))
}

function text(hooks, value) {
  if (value) hooks.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
}

function tool(hooks, toolCallId, kind, title, status, detail) {
  hooks.update({ sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
    toolCallId, kind, title, status, ...(detail && { content: [{ text: String(detail).slice(0, 32000) }] }) })
}

async function allowed(hooks, kind, title, rawInput) {
  const result = await hooks.permission({ toolCall: { kind, title, rawInput },
    options: [{ kind: 'allow_once', optionId: 'once' }] })
  return result?.outcome === 'selected' && result.optionId === 'once'
}

function codexInput(parts) {
  return parts.map(p => p.type === 'image'
    ? { type: 'image', url: 'data:' + p.mimeType + ';base64,' + p.data }
    : { type: 'text', text: p.text, text_elements: [] })
}

function preview(rows) {
  return rows.filter(row => row.text?.trim()).slice(-12).map(({ role, text }) =>
    ({ role, text: text.slice(0, 1500) }))
}

function plainText(content) {
  return typeof content === 'string' ? content :
    (Array.isArray(content) ? content.filter(p => p.type === 'text').map(p => p.text).join('\n') : '')
}

// Never resume the source thread. Only a new, Host-created fork may be bound for writing.
export async function nativeHistory(launch, action, id, sdk) {
  const { cwd } = launch
  const codex = launch.native === 'codex-native'
  if (!codex && launch.native !== 'claude-native') throw new Error('请选择原生引擎。')
  if (!['list', 'preview', 'fork'].includes(action)) throw new Error('未知操作。')
  const rpc = codex ? new CodexRpc(launch) : null
  try {
    let rows
    if (rpc) {
      await rpc.initialize()
      const result = await rpc.request('thread/list', { cwd, modelProviders: [], limit: 50, sortKey: 'updated_at' })
      rows = result.data.map(t => ({ id: t.id, title: t.name || t.preview, cwd: t.cwd, updated: t.updatedAt * 1000 }))
    } else {
      sdk ??= await import('@anthropic-ai/claude-agent-sdk')
      const result = await sdk.listSessions({ dir: cwd, includeWorktrees: false, limit: 50 })
      rows = result.map(t => ({ id: t.sessionId, title: t.summary, cwd: t.cwd, updated: t.lastModified }))
    }
    const sessions = rows.filter(row => sameDirectory(cwd, row.cwd)).map(row =>
      ({ id: row.id, title: (row.title || row.id).slice(0, 140), updated: row.updated }))
    if (action === 'list') return { sessions }
    if (!sessions.some(row => row.id === id)) throw new Error('未在当前工作区找到该会话，请刷新。')
    if (action === 'fork') {
      const externalId = rpc
        ? (await rpc.request('thread/fork', { threadId: id, cwd, excludeTurns: true })).thread.id
        : (await sdk.forkSession(id, { dir: cwd })).sessionId
      if (!externalId || externalId === id) throw new Error('原生引擎未创建独立分支。')
      return { externalId }
    }
    if (rpc) {
      const { thread } = await rpc.request('thread/read', { threadId: id, includeTurns: true })
      if (thread.id !== id || !sameDirectory(cwd, thread.cwd)) throw new Error('原生会话工作区已变更。')
      return { messages: preview(thread.turns.flatMap(turn => turn.items.flatMap(item =>
        item.type === 'userMessage' ? [{ role: 'user', text: plainText(item.content) }] :
        item.type === 'agentMessage' ? [{ role: 'assistant', text: item.text }] : []))) }
    }
    const messages = await sdk.getSessionMessages(id, { dir: cwd })
    return { messages: preview(messages.filter(m => ['user', 'assistant'].includes(m.type) && !m.parent_tool_use_id)
      .map(m => ({ role: m.type, text: plainText(m.message?.content) }))) }
  } finally { rpc?.close() }
}

class CodexRpc extends StdioRpc {
  async initialize() {
    await this.request('initialize', { clientInfo: { name: 'dsh_bots', title: 'DSH Bots', version: '1' } })
    this.write({ method: 'initialized' })
  }

  receive(frame) {
    const { id, method, params } = frame
    if (!method) return super.receive(frame)
    const active = this.active
    // Notifications and approvals can arrive before turn/start resolves.
    if (active && !active.turnId && params?.threadId === active.threadId && (params.turnId || params.turn?.id)) {
      active.early.push(frame)
      return
    }
    if (id !== undefined) {
      if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
        this.write({ id, error: { code: -32601, message: 'Unsupported request' } })
        return
      }
      const decide = async () => {
        if (!active || active.signal.aborted || params.threadId !== active.threadId ||
            !active.turnId || params.turnId !== active.turnId) return false
        const ok = await allowed(active.hooks, method.split('/')[1], params.command || params.reason || '文件修改', params)
        return ok && this.active === active && !active.signal.aborted
      }
      void decide().catch(() => false).then(ok => {
        if (!this.closed) this.write({ id, result: { decision: ok ? 'accept' : 'decline' } })
      })
      return
    }
    if (!active?.turnId || params?.threadId !== active.threadId) return
    if ((params.turnId || params.turn?.id) !== active.turnId) return
    active.touch()
    const { item, turn, itemId, delta } = params
    if (method === 'turn/completed') {
      this.active = null
      if (turn.status === 'completed') active.resolve({ stopReason: 'end_turn' })
      else active.reject(new Error(turn.error?.message || 'Codex: ' + turn.status))
      return
    }
    if (active.signal.aborted) return
    if (method === 'item/agentMessage/delta') {
      active.streamed.add(itemId)
      text(active.hooks, delta)
    } else if (method === 'item/completed' && item.type === 'agentMessage' && !active.streamed.has(item.id)) {
      text(active.hooks, item.text)
    } else if (['item/started', 'item/completed'].includes(method) &&
        ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
      const status = method === 'item/started' ? 'in_progress' :
        ['failed', 'declined', 'cancelled'].includes(item.status) ? 'failed' : 'completed'
      tool(active.hooks, item.id, item.type, item.command || item.tool || item.query || item.type, status,
        item.aggregatedOutput || item.error?.message || item.result?.content?.map(p => p.text).join('\n'))
    }
  }

  close(error = new Error('Codex 已断开，未重发请求。')) {
    this.active?.reject(error)
    this.active = null
    super.close(error)
  }
}

export class NativeConnection {
  capabilities = { loadSession: true, promptCapabilities: { image: true } }
  constructor(launch, sdk) {
    this.launch = launch
    this.sdk = sdk
    this.codex = launch.native === 'codex-native'
    this.values = { model: launch.model, thought_level: launch.effort }
  }

  option(category) { return { currentValue: this.values[category] } }
  selections() {
    return Object.entries(this.values).map(([category, current]) => ({ category, current, choices: [] }))
  }
  async configure(category, value) {
    if (value && value !== this.values[category]) throw new Error('请在 Bot 设置中修改原生模型或推理强度。')
    return '当前值 ' + (this.values[category] || '跟随原生引擎')
  }

  async open(cwd, existingId) {
    const launch = this.launch
    this.sessionId = existingId
    if (this.codex) {
      if (launch.additionalDirectories?.length) throw new Error('Codex 原生模式暂不支持附加工作区。')
      this.rpc = new CodexRpc({ ...launch, release: () => this.close() })
      await this.rpc.initialize()
    } else {
      this.sdk ??= await import('@anthropic-ai/claude-agent-sdk')
    }
    return existingId
  }

  async bind(id) {
    if (!id || (this.sessionId && this.sessionId !== id)) throw new Error('原生会话 ID 不匹配，已停止。')
    if (!this.sessionId) {
      await this.launch.saveNativeId(id)
      this.sessionId = id
    }
  }

  async prompt(parts, _, signal, hooks) {
    signal.throwIfAborted()
    const control = new AbortController()
    const combined = AbortSignal.any([signal, control.signal])
    let idle, grace
    const timeout = () => control.abort(new Error('原生引擎响应超时，未重发请求。'))
    const total = setTimeout(timeout, this.launch.timeout || 3600000)
    const touch = () => {
      clearTimeout(idle)
      idle = setTimeout(timeout, this.launch.idleTimeout || 1200000)
    }
    const cancel = () => {
      const a = this.rpc?.active
      if (a?.turnId) {
        void this.rpc.request('turn/interrupt', { threadId: a.threadId, turnId: a.turnId }, 2500).catch(() => {})
      } else if (this.query) {
        void this.query.interrupt().catch(() => {})
      } else this.close()
      grace = setTimeout(() => this.close(), 2500)
    }
    combined.addEventListener('abort', cancel, { once: true })
    touch()
    try {
      const result = this.codex ? await this.runCodex(parts, combined, hooks, touch) :
        await this.runClaude(parts, combined, hooks, touch)
      combined.throwIfAborted()
      return result
    } catch (error) {
      this.close()
      combined.throwIfAborted()
      throw error
    } finally {
      clearTimeout(total)
      clearTimeout(idle)
      clearTimeout(grace)
      combined.removeEventListener('abort', cancel)
    }
  }

  async runCodex(parts, signal, hooks, touch) {
    const { rpc, launch } = this
    if (!this.loaded) {
      const params = { cwd: launch.cwd, model: launch.model, developerInstructions: launch.persona || undefined,
        approvalPolicy: 'on-request', sandbox: 'workspace-write', config: { mcp_servers: servers(launch) } }
      const result = this.sessionId
        ? await rpc.request('thread/resume', { ...params, threadId: this.sessionId, excludeTurns: true })
        : await rpc.request('thread/start', params)
      await this.bind(result.thread.id)
      this.loaded = true
      launch.onReady?.('system')
    }
    signal.throwIfAborted()
    const threadId = this.sessionId
    const active = rpc.active = { ...Promise.withResolvers(), threadId, signal, hooks, touch, early: [], streamed: new Set() }
    // Set up rejection handling before writing. Never retry an ambiguous send.
    void rpc.request('turn/start', { threadId, input: codexInput(parts), model: launch.model,
      effort: launch.effort, clientUserMessageId: hooks.messageId }).then(({ turn }) => {
      if (rpc.active !== active) return
      if (!turn?.id) throw new Error('Codex 未返回轮次 ID。')
      active.turnId = turn.id
      for (const frame of active.early.splice(0)) rpc.receive(frame)
    }).catch(error => rpc.close(error))
    return active.promise
  }

  get canSteer() { return !!this.rpc?.active?.turnId && !this.rpc.active.signal.aborted }
  async steer(parts, messageId) {
    const a = this.rpc?.active
    if (!this.canSteer) throw new Error('Codex 轮次已结束，未发送插话。')
    await this.rpc.request('turn/steer', { threadId: a.threadId, expectedTurnId: a.turnId,
      clientUserMessageId: messageId, input: codexInput(parts) })
  }

  async runClaude(parts, signal, hooks, touch) {
    const { launch, sdk } = this
    const sessionId = this.sessionId || randomUUID()
    const options = {
      cwd: launch.cwd, additionalDirectories: launch.additionalDirectories, model: launch.model,
      effort: launch.effort, env: childEnv(), includePartialMessages: true, settingSources: ['user'],
      ...(this.sessionId ? { resume: sessionId } : { sessionId }),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: launch.persona || '' },
      mcpServers: servers(launch), permissionMode: 'default',
      canUseTool: async (name, input, context) => {
        const ok = !signal.aborted && await allowed(hooks, name, name, input).catch(() => false)
        return ok && !signal.aborted && !context.signal?.aborted
          ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'DSH 未授权' }
      },
    }
    const content = parts.map(p => p.type === 'image'
      ? { type: 'image', source: { type: 'base64', media_type: p.mimeType, data: p.data } } : p)
    async function* prompt() {
      yield { type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content } }
    }
    const query = this.query = sdk.query({ prompt: prompt(), options })
    let streamed = false, output = false
    try {
      for await (const msg of query) {
        touch()
        signal.throwIfAborted()
        if (msg.parent_tool_use_id) continue
        if (msg.type === 'system' && msg.subtype === 'init') {
          if (msg.session_id !== sessionId) throw new Error('Claude Code 返回了其他会话。')
          await this.bind(msg.session_id)
          launch.onReady?.('system')
        } else if (msg.type === 'stream_event' && msg.event?.delta?.type === 'text_delta') {
          text(hooks, msg.event.delta.text)
          output = streamed = true
        } else if (msg.type === 'assistant' || msg.type === 'user') {
          for (const part of msg.message?.content || []) {
            if (part.type === 'text' && msg.type === 'assistant' && !streamed) {
              text(hooks, part.text)
              output = true
            } else if (part.type === 'tool_use') tool(hooks, part.id, part.name, part.name, 'in_progress')
            else if (part.type === 'tool_result') tool(hooks, part.tool_use_id, undefined, undefined,
              part.is_error ? 'failed' : 'completed', typeof part.content === 'string' ? part.content :
                part.content?.map(p => p.text).join('\n'))
          }
          if (msg.type === 'assistant') streamed = false
        } else if (msg.type === 'result') {
          if (msg.is_error || msg.subtype !== 'success') throw new Error(msg.errors?.join('\n') || msg.result || msg.subtype)
          await this.bind(msg.session_id)
          if (!output) text(hooks, msg.result)
          return { stopReason: 'end_turn' }
        }
      }
      throw new Error('Claude Code 未返回完成事件。')
    } finally {
      query.close()
      this.query = null
    }
  }

  get closed() { return this.disposed || this.rpc?.closed }
  close() {
    if (this.disposed) return
    this.disposed = true
    this.rpc?.close()
    this.query?.close()
    this.launch.release?.()
  }
}
