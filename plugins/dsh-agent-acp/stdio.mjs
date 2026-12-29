import { spawn } from 'node:child_process'

// Only a trusted Host configuration can choose the command. No shell, file
// access, or terminal capability on the RPC link; permission grants follow
// the Host binding policy (ask, deny, or autoApprove).
export function childEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|comspec|home|userprofile|localappdata|appdata|temp|tmp|lang|shell)$/i.test(key)))
}

export class StdioRpc {
  constructor({ file, args = [], cwd, env = {}, release, timeout, idleTimeout }) {
    this.release = release
    this.timeout = timeout
    this.idleTimeout = idleTimeout
    const inherited = childEnv()
    const child = this.child = spawn(file, args, {
      cwd, env: { ...inherited, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    this.pending = new Map()
    this.seq = 0
    let buffer = ''
    child.on('error', error => this.close(error))
    child.on('close', code => this.close(new Error('Agent exited (' + code + ')')))
    child.stdin.on('error', error => this.close(error))
    child.stdout.setEncoding('utf8').on('data', chunk => {
      try {
        buffer += chunk
        if (buffer.length > 8 * 1024 * 1024) throw new Error('RPC frame too large')
        let i
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i).trim()
          buffer = buffer.slice(i + 1)
          if (line && !this.closed) this.receive(JSON.parse(line))
        }
      } catch (error) { this.close(error) }
    })
  }

  write(body) {
    if (this.closed) throw new Error('Agent disconnected')
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  }

  touchPending() {
    if (!this.pending) return
    for (const req of this.pending.values()) req.touch?.()
  }

  receive({ id, error, result }) {
    const req = this.pending.get(id)
    if (!req) return
    this.pending.delete(id)
    clearTimeout(req.timer)
    clearTimeout(req.idleTimer)
    if (error) req.reject(Object.assign(new Error(error.message || 'RPC request failed'), { code: error.code }))
    else req.resolve(result)
  }

  request(method, params, timeout = 60000, { idleTimeout } = {}) {
    const id = ++this.seq
    const { promise, resolve, reject } = Promise.withResolvers()
    this.write({ method, id, params })
    const entry = { resolve, reject, timer: null, idleTimer: null, idleTimeout }
    if (timeout > 0 && Number.isFinite(timeout)) {
      entry.timer = setTimeout(() => this.close(new Error(method + ' timed out')), timeout)
    }
    entry.touch = () => {
      if (!entry.idleTimeout || !Number.isFinite(entry.idleTimeout) || entry.idleTimeout <= 0) return
      clearTimeout(entry.idleTimer)
      entry.idleTimer = setTimeout(() => this.close(new Error(method + ' idle timed out')), entry.idleTimeout)
    }
    entry.touch()
    this.pending.set(id, entry)
    return promise
  }

  close(error = new Error('Agent disconnected')) {
    if (this.closed) return
    this.closed = true
    this.release?.()
    for (const req of this.pending.values()) {
      clearTimeout(req.timer)
      clearTimeout(req.idleTimer)
      req.reject(error)
    }
    this.pending.clear()
    this.child.stdin.end()
    const child = this.child
    if (child.pid && child.exitCode === null) {
      const timer = setTimeout(() => child.kill(), 1500)
      timer.unref()
      child.once('close', () => clearTimeout(timer))
    }
  }
}
