import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export function startWorker({ python, script, timeout = 20000, userSite = false } = {}) {
  const child = spawn(python || 'py', [...(python ? [] : ['-3']), ...(userSite ? ['-E','-P'] : ['-I']), '-B', '-X', 'utf8', '-u', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let pending, closed = false
  function close(error = new Error('Python worker stopped. Verify pending edits before rebinding.')) {
    if (closed) return
    closed = true
    child.stdin.end()
    pending?.reject(error)
    pending = null
    const timer = setTimeout(() => child.kill(), 2000)
    timer.unref()
    child.once('exit', () => clearTimeout(timer))
  }
  child.on('error', close)
  child.stdin.on('error', close)
  child.once('exit', () => close())
  createInterface({ input: child.stdout }).on('line', line => {
    const request = pending
    if (!request) return close()
    pending = null
    try {
      const data = JSON.parse(line)
      if (data.error) request.reject(new Error('Worker: ' + data.error + '。请核实目标，不自动重试。'))
      else request.resolve(data.result)
    } catch (err) { request.reject(err); close() }
  })
  function request(data, signal) {
    signal?.throwIfAborted()
    if (closed || pending) throw new Error('Worker unavailable or busy')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => close(new Error('Worker timeout: check for partial changes')), timeout)
      const abort = () => close(new Error('Worker interrupted: check for partial changes'))
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      pending = { resolve: v => { cleanup(); resolve(v) }, reject: e => { cleanup(); reject(e) } }
      signal?.addEventListener('abort', abort, { once: true })
      child.stdin.write(JSON.stringify(data) + '\n')
    })
  }
  return { request, close }
}
