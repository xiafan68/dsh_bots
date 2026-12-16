import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { sanitizeEnv } from './agents.mjs'

const PROTOCOL_VERSION = 1

/**
 * Minimal ACP client: JSON-RPC 2.0 over a child process' stdio (newline
 * delimited), with streaming session/update notifications and permission
 * handling. Deliberately dependency-free so it can run inside the plugin's
 * runtime without touching DSH internals.
 */
export class AcpClient extends EventEmitter {
  constructor({ file, args = [], cwd, env, log, label = 'acp' } = {}) {
    super()
    this.file = file
    this.args = args
    this.cwd = cwd
    this.env = sanitizeEnv(env || process.env)
    this.log = log || (() => {})
    this.label = label
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.sessions = new Map()
    this.stderr = []
    this.closed = false
    this.agentInfo = null
    this.agentCapabilities = null
    this.protocolVersion = null
    this.exitInfo = null
  }

  async start({ timeoutMs = 90000 } = {}) {
    if (this.child) return this
    const child = spawn(this.file, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    })
    this.child = child
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.trim()) this.#onLine(line)
        index = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = String(chunk)
      this.stderr.push(text)
      if (this.stderr.length > 64) this.stderr.splice(0, this.stderr.length - 64)
      this.emit('stderr', text)
    })
    child.on('error', (error) => {
      this.exitInfo = { error: String(error && error.message ? error.message : error) }
      this.#failAll(new Error(`ACP agent failed to start: ${this.exitInfo.error}`))
    })
    child.on('exit', (code, signal) => {
      this.closed = true
      this.exitInfo = { code, signal }
      this.emit('exit', this.exitInfo)
      this.#failAll(new Error(`ACP agent exited (code=${code}, signal=${signal || 'none'})`))
    })
    child.stdin.on('error', () => {})

    const init = await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'dsh-bots', title: 'DSH Bots', version: '0.4.0' },
      },
      { timeoutMs },
    )
    this.protocolVersion = init && init.protocolVersion
    this.agentInfo = (init && init.agentInfo) || null
    this.agentCapabilities = (init && init.agentCapabilities) || {}
    this.emit('initialized', init)
    return this
  }

  get stderrTail() {
    return this.stderr.join('').slice(-4000)
  }

  #send(message) {
    if (!this.child || this.closed) throw new Error('ACP agent is not running')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  #onLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.log('acp: ignoring non-JSON stdout line', line.slice(0, 200))
      return
    }
    if (message.id !== undefined && message.method === undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) {
        const error = new Error(message.error.message || 'ACP request failed')
        error.code = message.error.code
        error.data = message.error.data
        entry.reject(error)
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (message.method && message.id !== undefined) {
      this.#onRequest(message)
      return
    }
    if (message.method === 'session/update') {
      this.emit('update', message.params || {})
    }
  }

  #onRequest(message) {
    const respond = (result) => this.#send({ jsonrpc: '2.0', id: message.id, result })
    const respondError = (code, text) =>
      this.#send({ jsonrpc: '2.0', id: message.id, error: { code, message: text } })

    if (message.method === 'session/request_permission') {
      this.#handlePermission(message.params || {}).then(respond, (error) =>
        respondError(-32603, String(error && error.message ? error.message : error)),
      )
      return
    }
    if (message.method === 'fs/read_text_file') {
      const path = message.params && message.params.path
      readFile(path, 'utf8').then(
        (content) => respond({ content }),
        (error) => respondError(-32000, String(error.message || error)),
      )
      return
    }
    if (message.method === 'fs/write_text_file') {
      const { path, content } = message.params || {}
      writeFile(path, String(content ?? ''), 'utf8').then(
        () => respond({}),
        (error) => respondError(-32000, String(error.message || error)),
      )
      return
    }
    if (message.method === 'terminal/create' || message.method.startsWith('terminal/')) {
      respondError(-32601, `terminal capability is not supported by dsh-bots (${message.method})`)
      return
    }
    respondError(-32601, `unsupported client method: ${message.method}`)
  }

  async #handlePermission(params) {
    const toolCall = params.toolCall || {}
    const options = Array.isArray(params.options) ? params.options : []
    this.emit('permission', { sessionId: params.sessionId, toolCall, options })
    const allow = (kind) => options.find((option) => option.kind === kind)
    const chosen = allow('allow_always') || allow('allow_once') || options.find((o) => /allow|approve/i.test(o.kind || ''))
    const denied = chosen ? null : (allow('reject_once') || options[0])
    const option = chosen || denied
    if (!option) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId: option.optionId } }
  }

  request(method, params, { timeoutMs = 60000 } = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      if (timer.unref) timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.#send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, params })
  }

  #failAll(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  async newSession({ cwd, mcpServers = [], additionalDirectories = [], systemPrompt, _meta } = {}) {
    const params = { cwd, mcpServers }
    if (_meta) params._meta = _meta
    if (systemPrompt) params.systemPrompt = systemPrompt
    if (additionalDirectories.length) params.additionalDirectories = additionalDirectories
    const result = await this.request('session/new', params, { timeoutMs: 60000 })
    if (result && result.sessionId) this.sessions.set(result.sessionId, { modes: result.modes || null })
    return result
  }

  async prompt(sessionId, blocks, { timeoutMs = 600000 } = {}) {
    return this.request('session/prompt', { sessionId, prompt: blocks }, { timeoutMs })
  }

  cancel(sessionId) {
    try {
      this.notify('session/cancel', { sessionId })
    } catch {
      // process already gone
    }
  }

  async setMode(sessionId, modeId) {
    return this.request('session/set_mode', { sessionId, modeId }, { timeoutMs: 15000 })
  }

  async stop({ graceMs = 2500 } = {}) {
    const child = this.child
    if (!child || this.closed) return
    try {
      this.child.stdin.end()
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        resolve()
      }, graceMs)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}