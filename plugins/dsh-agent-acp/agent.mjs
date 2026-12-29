import { agentEvents } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Turn, promptBlocks } from './turn.mjs'
import { AcpConnection, resolvePermission } from './transport.mjs'

// Use the inbox projection installed by agent-loop. Every queue mutation has
// a durable event, so native request deduplication and queue edits still work.
class Inbox {
  constructor(agent, data) { this.agent = agent; this.data = data }
  get queues() { return this.data.getState('inbox').value.queues }
  get nextTurn() { return this.queues['next-turn'] }
  get nextStep() { return this.queues['next-step'] }
  append(target, message) { this.splice(target, Infinity, 0, [message]) }
  prepend(target, message) { this.splice(target, 0, 0, [message]) }
  clear() {
    this.splice('next-step', 0, Infinity, [])
    this.splice('next-turn', 0, Infinity, [])
  }
  remove(id) { return this.edit(id, []) }
  replace(id, message) { return this.edit(id, [message]) }
  edit(id, inserted) {
    for (const target of ['next-turn', 'next-step']) {
      const index = this.queues[target].findIndex(m => m.id === id)
      if (index >= 0) {
        this.splice(target, index, 1, inserted)
        return true
      }
    }
    return false
  }
  splice(target, start, count, inserted, turn) {
    const queue = this.queues[target]
    const before = queue.slice(0, start).length
    const removed = queue.slice(before, before + Math.max(0, count))
    if (!removed.length && !inserted.length) return []
    const event = this.agent.session.append('agent/inbox/spliced', {
      target, start: before, inserted,
      ...(removed.length ? { removedCount: removed.length } : {}),
      ...(removed.length && !turn ? { outcome: 'canceled' } : {}),
    })
    for (const message of removed) {
      if (turn) this.agent.events.emit('agent/inbox/claimed', { message, turn })
      else this.agent.events.emit('agent/inbox/discarded', { message })
    }
    for (const message of event.data.inserted) this.agent.events.emit('agent/inbox/inserted', { message })
    return removed
  }
}

// ACP owns inference and tools. This driver owns the public DSH Agent
// contract, turn boundaries and native assistant stream for a text session.
export class AcpAgent {
  status = 'idle'
  revision = 0
  constructor(host, session, data, binding) {
    this.id = session.id
    this.session = session
    this.binding = binding
    this.options = data.getState('modelSelection').value.pending ?? { provider: 'acp', model: binding.label }
    this.model = {
      current: () => this.options,
      select: ({ provider, model }) => {
        if (provider !== 'acp' || model !== this.options.model) throw new Error('请使用 /acp-model 切换外部模型')
      },
    }
    this.events = agentEvents(host, this)
    this.scope = createScope(host, this)
    this.ctx = this.scope.ctx
    this.inbox = new Inbox(this, data)
    this.turn = host.agents.turnBoundaryOf(session).lastTurn
  }

  followup(message) { this.send(message, 'next-turn', true) }
  steer(message) {
    const client = this.client
    if (!client?.canSteer || this.control?.signal.aborted) return this.send(message, 'next-turn', true)
    const signal = this.control.signal
    const turn = this.turn
    this.send(message, 'next-step', false)
    this.inbox.splice('next-step', this.inbox.nextStep.length - 1, 1, [], turn)
    this.session.append('user/message', message, { surfaceOp: 'append' })
    // Claim before the RPC. A lost acknowledgement must never turn into a second send.
    this.steering = Promise.resolve(this.steering).then(async () => {
      const parts = await promptBlocks(this.ctx, client, [message], signal)
      signal.throwIfAborted()
      await this.ctx.sessions.flush(this.session)
      await client.steer(parts, message.id)
    }).catch(error => {
      if (!signal.aborted) this.events.emit('agent/error', { error, turn, step: 1 })
    })
  }
  inject(message) { this.send(message, 'next-step', false) }
  send(message, target, wakeup) {
    if (this.stopping) throw new Error('ACP agent is stopping')
    if (!message.content.length || message.content.some(b => !['text', 'image', 'file'].includes(b.type))) {
      throw new Error('请输入文本或支持的附件')
    }
    this.inbox.append(target, message)
    if (wakeup) this.wake()
  }

  cancel(cause, { keepInbox = false } = {}) {
    try { if (!keepInbox) this.inbox.clear() }
    finally { this.control?.abort(cause) }
  }

  async whenIdle() { while (this.activity) await this.activity }
  async runMaintenance(task) {
    if (this.activity) throw new Error('ACP agent busy')
    this.control = new AbortController()
    const result = Promise.resolve().then(() => task(this.control.signal))
    this.activity = result.then(() => {}, () => {}).finally(() => {
      this.armIdle()
      this.activity = this.control = undefined
      this.wake()
    })
    return result
  }

  wake() {
    if (this.activity || this.stopping || !this.inbox.nextTurn.length) return
    this.status = 'running'
    this.activity = Promise.resolve().then(() => this.ctx.agents.withInitiator(this, async () => {
      while (!this.stopping && this.inbox.nextTurn.length) {
        this.control = new AbortController()
        await this.runTurn(this.control.signal)
      }
    })).catch(error => {
      this.stopping = true
      this.events.emit('agent/error', { error, turn: this.turn, step: 1 })
    }).finally(() => {
      this.armIdle()
      this.activity = this.control = undefined
      this.status = 'idle'
      this.events.emit('agent/status', { status: this.status })
      this.wake()
    })
    this.events.emit('agent/status', { status: this.status })
  }

  async connect(signal) {
    signal.throwIfAborted()
    clearTimeout(this.idleTimer)
    if (this.client && !this.client.closed) return this.client
    const launch = this.binding.prepare ? await this.binding.prepare() : this.binding
    if (signal.aborted) { launch.release?.(); signal.throwIfAborted() }
    let client
    try {
      client = this.client = launch.createClient ? launch.createClient({
        ...launch, saveNativeId: async id => {
          await this.binding.saveId(id)
          this.binding.acpId = id
        },
      }) : new AcpConnection(launch)
    }
    catch (error) { launch.release?.(); throw error }
    const abort = () => client.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const id = await client.open(this.binding.cwd, this.binding.acpId, launch)
      if (!this.binding.acpId && id) {
        await this.binding.saveId(id)
        this.binding.acpId = id
      }
      if ((this.binding.model || this.binding.effort) && !this.binding.configured) {
        if (this.binding.model) await client.configure('model', this.binding.model)
        if (this.binding.effort) await client.configure('thought_level', this.binding.effort)
        await this.binding.onConfigured?.()
        this.binding.configured = true
      }
      this.recordSelection()
      return client
    } catch (error) {
      client.close()
      throw error
    } finally { signal.removeEventListener('abort', abort) }
  }

  recordSelection() {
    const model = this.client.option('model')?.currentValue
    const reasoningEffort = this.client.option('thought_level')?.currentValue
    if (!model || (this.options.model === model && this.options.reasoningEffort === reasoningEffort)) return
    const selection = { provider: 'acp', model, ...(reasoningEffort ? { reasoningEffort } : {}) }
    this.session.append('model/selection', selection)
    this.options = selection
  }

  async configure(category, value, structured = false) {
    if (this.activity) throw new Error('当前会话正在运行，请在空闲时切换。')
    return this.runMaintenance(async signal => {
      const client = await this.connect(signal)
      const result = category && await client.configure(category, value)
      this.recordSelection()
      await this.ctx.sessions.flush(this.session)
      return structured ? client.selections() : result
    })
  }

  async runTurn(signal) {
    const turn = ++this.turn
    const session = this.session
    session.append('turn/start', { turn })
    const messages = [
      ...this.inbox.splice('next-step', 0, Infinity, [], turn),
      ...this.inbox.splice('next-turn', 0, 1, [], turn),
    ]
    const stream = new Turn(this, turn, messages)
    let reason = { kind: 'completed' }
    const lifetime = new AbortController()
    const permissionSignal = AbortSignal.any([signal, lifetime.signal])
    try {
      const client = await this.connect(signal)
      this.recordSelection()
      const prompt = await promptBlocks(this.ctx, client, messages, signal)
      const result = await client.prompt(prompt, undefined, signal, {
        messageId: messages.at(-1)?.id,
        update: event => stream.update(event),
        permission: request => this.permission(request, permissionSignal),
      })
      signal.throwIfAborted()
      if (result.stopReason === 'max_tokens') reason = { kind: 'max-tokens' }
      else if (result.stopReason !== 'end_turn') throw new Error('ACP stopped: ' + result.stopReason)
      if (!stream.output && !stream.calls.size) throw new Error('ACP 未返回消息')
    } catch (error) {
      reason = signal.aborted ? { kind: 'aborted', reason: signal.reason }
        : { kind: 'error', error: { code: 'UNKNOWN', message: String(error.message || error) } }
    } finally {
      lifetime.abort()
      await this.steering
      this.steering = undefined
    }
    const finish = reason.kind === 'error' ? { kind: 'error', failure: reason.error }
      : reason.kind === 'aborted' ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'Canceled' } }
      : { kind: reason.kind === 'completed' ? 'stop' : reason.kind }
    stream.settle(finish)
    session.append('turn/end', { turn, reason })
    await this.ctx.sessions.flush(session)
    await this.binding.onTurn?.({ turn, reason, output: stream.output })
  }

  permission(request, signal) {
    return resolvePermission({
      binding: this.binding,
      approval: this.ctx.get('approval', false),
      agent: this,
      request,
      signal,
    })
  }

  invalidate() {
    clearTimeout(this.idleTimer)
    if (this.activity) this.reconnect = true
    else this.client?.close()
  }

  armIdle() {
    clearTimeout(this.idleTimer)
    if (this.reconnect) {
      this.client?.close()
      this.reconnect = false
    }
    if (!this.stopping && this.client?.capabilities?.loadSession) {
      this.idleTimer = setTimeout(() => this.client?.close(), 20 * 60 * 1000)
      this.idleTimer.unref()
    }
  }

  async stop() {
    this.stopping = true
    clearTimeout(this.idleTimer)
    this.cancel({ kind: 'disposed' })
    await this.whenIdle()
    this.client?.close()
    await this.scope.dispose()
  }
}
