import { StdioRpc } from './stdio.mjs'

export async function resolvePermission({ binding, approval, agent, request: { toolCall, options } = {}, signal }) {
  const denied = { outcome: 'cancelled' }
  if (signal?.aborted || binding?.deny) return denied
  if (binding?.autoApprove) {
    const choice = options?.find(o => o.kind === 'allow_always')
      ?? options?.find(o => o.kind === 'allow_once')
      ?? options?.find(o => /^allow/i.test(String(o.kind || '')))
    return choice ? { outcome: 'selected', optionId: choice.optionId } : denied
  }
  const once = options?.find(o => o.kind === 'allow_once')
  if (!once || !approval) return denied
  const decision = await approval.request({
    agent, toolName: 'acp_' + (toolCall?.kind || 'tool'), signal,
    reason: [binding?.label, toolCall?.title, JSON.stringify(toolCall?.rawInput)].filter(Boolean).join('\n').slice(0, 5000),
  })
  return !signal?.aborted && decision === 'allowed-once'
    ? { outcome: 'selected', optionId: once.optionId } : denied
}

export class AcpConnection extends StdioRpc {
  receive({ id, method, params, result, error }) {
    if (method && id !== undefined) {
      if (method === 'session/request_permission' && params?.sessionId === this.sessionId && this.onPermission) {
        this.touchPending()
        const ask = this.onPermission
        Promise.resolve().then(() => ask(params)).catch(() => ({ outcome: 'cancelled' })).then(outcome => {
          this.touchPending()
          if (!this.closed) this.write({ id, result: { outcome } })
        }).catch(error => this.close(error))
      } else {
        this.write(method === 'session/request_permission'
          ? { id, result: { outcome: { outcome: 'cancelled' } } }
          : { id, error: { code: -32601, message: 'Unsupported client request' } })
      }
    } else if (method === 'session/update') {
      // Ignore history replay during session/load and updates for other sessions.
      if (!this.sessionId || params.sessionId !== this.sessionId) return
      this.touchPending()
      if (params.update?.sessionUpdate === 'config_option_update') this.setOptions(params.update)
      this.onUpdate?.(params.update)
      if (params.update?.sessionUpdate === 'agent_message_chunk'
        && params.update.content?.type === 'text') this.onText?.(params.update.content.text)
    } else if (!method) super.receive({ id, result, error })
  }

  async open(cwd, existingId, launch = {}) {
    const init = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    if (init.protocolVersion !== 1) throw new Error('Unsupported ACP version')
    const caps = this.capabilities = init.agentCapabilities || {}
    const params = { cwd, mcpServers: launch.mcpServers || [] }
    if (launch.additionalDirectories?.length) {
      if (!caps.sessionCapabilities?.additionalDirectories) throw new Error('这个 Agent 不支持附加工作区。')
      params.additionalDirectories = launch.additionalDirectories
    }
    const persona = launch.persona
    this.personaMode = persona ? 'message' : 'none'
    if (existingId) {
      if (!init.agentCapabilities?.loadSession) throw new Error('该引擎不支持 session/load，已保留原会话。')
      this.setOptions(await this.request('session/load', { ...params, sessionId: existingId }))
      this.sessionId = existingId
    } else {
      let session
      const extra = caps.sessionCapabilities?.systemPrompt
        ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: persona }] } }
        : caps._meta?.antigravity?.systemPrompt?.append ? { _meta: { antigravity: { systemPrompt: { append: persona } } } } : null
      if (persona && extra) {
        try {
          session = await this.request('session/new', { ...params, ...extra })
          this.personaMode = 'system'
        } catch (error) {
          if (error.code !== -32602 && !/unsupported.*system.?prompt|system.?prompt.*(unsupported|not supported)/i.test(error.message)) throw error
        }
      }
      session ??= await this.request('session/new', params)
      const { sessionId } = session
      this.setOptions(session)
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('Missing ACP session ID')
      this.sessionId = sessionId
    }
    launch.onReady?.(this.personaMode)
    this.prefix = this.personaMode === 'message' ? '【角色设定】\n' + persona + '\n\n【当前请求】\n' : ''
    return this.sessionId
  }

  setOptions(session) {
    this.options = Array.isArray(session?.configOptions) ? [...session.configOptions] : []
    const legacy = session?.models
    if (!this.option('model') && Array.isArray(legacy?.availableModels)) {
      this.options.push({ category: 'model', type: 'select', legacy: true, currentValue: legacy.currentModelId,
        options: legacy.availableModels.map(row => ({ value: row.modelId, name: row.name })) })
    }
  }

  option(category) {
    return this.options?.find(o => o.category === category && o.type === 'select')
  }

  selections() {
    return ['model', 'thought_level'].map(category => {
      const o = this.option(category)
      const choices = o?.options.flatMap(item => item.options ?? [item]).map(item => item.value) ?? []
      return { category, current: o?.currentValue, choices }
    })
  }

  async configure(category, value) {
    const option = this.option(category)
    if (!option) throw new Error('此引擎未提供该会话选项，请使用引擎自身的配置。')
    const choices = option.options.flatMap(item => item.options ?? [item]).map(item => item.value)
    if (!value) return '当前值 ' + option.currentValue + '\n可选值 ' + choices.join('、')
    if (!choices.includes(value)) throw new Error('无效选项。可选值 ' + choices.join('、'))
    if (option.legacy && value !== option.currentValue) {
      await this.request('session/set_model', { sessionId: this.sessionId, modelId: value })
      option.currentValue = value
    }
    if (value !== option.currentValue) {
      const result = await this.request('session/set_config_option', {
        sessionId: this.sessionId, configId: option.id, value,
      })
      // A model switch can also change the available reasoning levels.
      this.setOptions(result)
      if (this.option(category)?.currentValue !== value) throw new Error('引擎未确认此选择，请重新查询。')
    }
    return '当前值 ' + value
  }

  async prompt(prompt, onText, signal, hooks = {}) {
    signal.throwIfAborted()
    const sessionId = this.sessionId
    let grace
    const cancel = () => {
      if (this.closed) return
      this.write({ method: 'session/cancel', params: { sessionId } })
      grace = setTimeout(() => this.close(new Error('ACP cancellation timeout')), 2500)
    }
    this.onPermission = hooks.permission
    this.onUpdate = update => { if (!signal.aborted) hooks.update?.(update) }
    if (this.prefix) {
      const index = prompt.findIndex(part => part.type === 'text')
      prompt = [...prompt]
      if (index < 0) prompt.unshift({ type: 'text', text: this.prefix })
      else prompt[index] = { type: 'text', text: this.prefix + prompt[index].text }
    }
    this.onText = text => { if (!signal.aborted && typeof text === 'string' && text) onText?.(text) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const maxTimeout = this.timeout ?? 60 * 60 * 1000
      const idleTimeout = this.idleTimeout ?? Math.min(maxTimeout, 20 * 60 * 1000)
      return await this.request('session/prompt', { sessionId, prompt }, maxTimeout, { idleTimeout })
    } finally {
      signal.removeEventListener('abort', cancel)
      clearTimeout(grace)
      this.onText = this.onPermission = this.onUpdate = undefined
    }
  }

}
