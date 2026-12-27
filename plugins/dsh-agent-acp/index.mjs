import { randomUUID } from 'node:crypto'
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { AcpAgent } from './agent.mjs'

// createScope inherits these dependencies. Host plugins use agent.ctx.tools
// during agent/created, including on agents that delegate execution to ACP.
export const inject = [
  'agents', 'agentLoop', 'sessions', 'sessionData', 'workspaceRegistry', 'sessionController', 'commands',
  'tools', 'systemPrompt', 'llm', 'sessionProjections',
]

// Binding files are Host-only. Never accept launch parameters or external
// session IDs on a client request. Bot-owned bindings are persisted by their Host provider.
async function bindingFor(config, home) {
  const { cwd, file, args = [], label, env } = config
  if (!isAbsolute(cwd) || !isAbsolute(file) || !Array.isArray(args) || args.some(a => typeof a !== 'string')
    || typeof label !== 'string' || !label.trim()) throw new Error('Invalid ACP Host configuration')
  const dir = join(home, 'storages', 'dsh-agent-acp')
  await mkdir(dir, { recursive: true })
  if (config.key !== undefined && !/^[a-z0-9_-]{1,64}$/i.test(config.key)) throw new Error('Invalid ACP key')
  const path = join(dir, config.key ? 'binding-' + config.key + '.json' : 'binding.json')
  const save = async value => {
    const tmp = path + '.' + randomUUID()
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  }
  let state
  try { state = JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const fresh = !state
  if (fresh) state = { id: 'acp-' + randomUUID(), cwd, label, file, args }
  if (state.cwd !== cwd || state.label !== label || state.file !== file || JSON.stringify(args) !== JSON.stringify(state.args)) {
    throw new Error('ACP binding belongs to a different workspace or engine')
  }
  return {
    ...state, env, fresh, save: () => save(state),
    async saveId(acpId) {
      await save({ ...state, acpId })
      this.acpId = acpId
    },
  }
}

export async function apply(ctx) {
  // Refuse default-driver recovery of our sessions, even when this profile's
  // launch config is missing. This listener exists only while the bundle runs.
  ctx.on('agent/created', ({ agent }) => {
    if (/^acp-[0-9a-f-]{36}$/.test(agent.id) && !(agent instanceof AcpAgent)) {
      throw new Error('Reserved ACP session')
    }
  }, { prepend: true })
  const entries = new Map()
  let closed = false
  const registry = {
    async attach(binding) {
      const { id } = binding
      if (closed || !/^acp-[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid ACP session')
      if (entries.has(id)) throw new Error('ACP session already attached')
      const promise = attach(ctx, binding)
      entries.set(id, promise)
      try {
        await promise
        return id
      } catch (error) {
        entries.delete(id)
        throw error
      }
    },
    has(id) { return entries.has(id) },
    async busy(id) { return Boolean((await entries.get(id))?.agent.activity) },
    async release(id) {
      const pending = entries.get(id)
      if (!pending) return
      try { await (await pending).dispose() }
      finally { if (entries.get(id) === pending) entries.delete(id) }
    },
    async invalidate(id) {
      const pending = entries.get(id)
      if (pending) (await pending).agent.invalidate()
    },
  }
  ctx.effect(() => async () => {
    closed = true
    await Promise.allSettled([...entries.keys()].map(id => registry.release(id)))
  }, 'acp.sessions')
  ctx.provide('acpSessions', registry)
  // Querying options can start the engine, so even a read needs an authenticated POST.
  ctx.inject(['webServer'], scope => scope.effect(() => scope.webServer.register({
    kind: 'exact', path: '/dsh-agent-acp/options', auth: 'required',
    async handler(req, res) {
      function reply(status, value) {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify(value))
      }
      try {
        if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json' ||
            (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) {
          return reply(403, { error: '请求来源或格式无效' })
        }
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          body += chunk
          if (body.length > 8192) return reply(413, { error: '参数过长' })
        }
        const { sessionId, category, value } = JSON.parse(body)
        const entry = await entries.get(sessionId)
        if (!entry) return reply(404, { error: 'ACP 会话未就绪' })
        if (category !== undefined && (!['model', 'thought_level'].includes(category) || typeof value !== 'string')) {
          return reply(400, { error: '无效的设置' })
        }
        reply(200, await entry.agent.configure(category, value, true))
      } catch (error) { reply(409, { error: error.message }) }
    },
  }), 'acp.options'))
  const configPath = process.env.DSH_ACP_CONFIG
  if (!configPath) return
  if (!isAbsolute(configPath) || !process.env.DSH_HOME || !isAbsolute(process.env.DSH_HOME)) {
    throw new Error('Set absolute DSH_ACP_CONFIG and DSH_HOME paths')
  }
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const configs = Array.isArray(config.sessions) ? config.sessions : [config]
  for (const item of configs) {
    const binding = await bindingFor(item, process.env.DSH_HOME)
    await registry.attach({
      ...binding, title: item.title, initialPrompt: item.initialPrompt,
      autoApprove: Boolean(item.autoApprove), deny: Boolean(item.deny),
    })
  }
}

async function attach(ctx, binding) {
  const { id, cwd, fresh, workspaceId } = binding
  const workspace = workspaceId ? ctx.workspaceRegistry.get(workspaceId)
    : ctx.workspaceRegistry.list().find(w => w.path === cwd) ?? await ctx.workspaceRegistry.create(cwd)
  if (!workspace || workspace.path !== cwd) throw new Error('绑定的工作区不可用或路径已变化')
  const data = fresh ? await ctx.sessionData.create(id, { cwd }) : await ctx.sessionData.open(id, { mode: 'write' })
  let agent, detachSession, detachAgent, disposing
  const dispose = () => disposing ??= (async () => {
    try { await agent?.stop() }
    finally {
      try { await data.close() }
      finally { detachAgent?.(); detachSession?.() }
    }
  })()
  try {
    const session = ctx.sessions.prepare(data, { mode: fresh ? 'create' : 'restore' })
    if (session.header.cwd !== cwd) throw new Error('ACP session workspace mismatch')
    await data.flush()
    agent = new AcpAgent(ctx, session, data, binding)
    if (!fresh && binding.discardPending) agent.inbox.clear()
    detachSession = agent.ctx.sessions.enter(session)
    agent.ctx.sessions.announce(session)
    if (fresh) {
      session.append('session/title', { title: binding.title || binding.label, messageSeqs: [], source: { kind: 'user' } })
      session.append('model/selection', agent.options)
      await ctx.sessions.flush(session)
    }
    for (const [name, category, description] of [
      ['acp-model', 'model', '查询或切换本会话的 ACP 模型'],
      ['acp-effort', 'thought_level', '查询或切换本会话的推理强度'],
    ]) {
      agent.ctx.commands.register({
        name, description, input: { hint: '留空查看可选值' },
        async handler({ agent: target, rawInput }) {
          if (target !== agent) return { kind: 'error', text: '仅适用于绑定的 ACP 会话' }
          try { return { kind: 'success', text: await agent.configure(category, rawInput.trim()) } }
          catch (error) { return { kind: 'error', text: error.message } }
        },
      })
    }
    detachAgent = ctx.agents.enter(agent)
    await ctx.agents.announce(agent, fresh ? 'startup' : 'resume')
    if (fresh) {
      // A listener can reject startup. Only persist a binding for a usable agent.
      if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id)
      await binding.save()
    }
    // The workspace sidebar hides blank sessions until the first turn.
    // Only a new binding may send this explicitly configured first prompt.
    if (fresh && binding.initialPrompt?.trim()) {
      await ctx.sessionController.prompt({
        sessionId: id, requestId: randomUUID(), mode: 'queue',
        content: [{ type: 'text', text: binding.initialPrompt }],
      }, new AbortController().signal)
    }
    return { agent, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
