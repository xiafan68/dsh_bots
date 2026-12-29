import { createBotSkills } from './bot-skills.mjs'
import { createMemoryStore } from './memory.mjs'
import { createRoomService } from './rooms.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BotsStore } from './store.mjs'
import { createService } from './service.mjs'
import { createApi } from './bff.mjs'
import { registerTools } from './tools.mjs'
import { createAcpRuntime } from './acp/runtime.mjs'
import { createRealtimeRuntime } from './realtime/runtime.mjs'

export const name = '@dsh-external/dsh-bots'
export const inject = []
export const SERVICE_NAME = 'bots'

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-external',
    validate(value) {
      const input = value && typeof value === 'object' ? value : {}
      const output = {
        storageDir: typeof input.storageDir === 'string' ? input.storageDir : '',
        debug: input.debug === undefined ? false : Boolean(input.debug),
      }
      return { value: output }
    },
  },
}

function pickAgent(payload) {
  if (!payload) return null
  if (payload.agent) return payload.agent
  if (payload.session && payload.ctx) return payload
  return payload
}

export function apply(ctx, config = {}) {
  const debug = Boolean(config && config.debug)
  const log = (...args) => {
    if (debug) {
      try {
        console.debug('[dsh-bots]', ...args)
      } catch {
        /* ignore */
      }
    }
  }
  const warn = (...args) => {
    try {
      console.warn('[dsh-bots]', ...args)
    } catch {
      /* ignore */
    }
  }

  const root = process.env.DSH_HOME || join(homedir(), '.dsh')
  const storageDir = (config && config.storageDir) || join(root, 'storages', 'dsh-bots')
  const store = new BotsStore({ dir: storageDir, log })
  void store.load().catch((error) => log('store load failed', error))

  const botSkills = createBotSkills(join(storageDir, 'skills'))
  const memory = createMemoryStore({ dir: join(storageDir, 'memory'), log })
  const service = createService({ ctx, store, log, botSkills, memory, storageDir })
  let emitEvent = () => {}
  const rooms = createRoomService({
    store,
    service,
    memory,
    storageDir,
    emit: (event, data) => emitEvent(event, data),
    log,
  })
  service.setRoomService(rooms)
  const realtime = createRealtimeRuntime({
    ctx,
    store,
    service,
    memory,
    storageDir,
    emit: (event, data) => emitEvent(event, data),
    log,
    warn,
  })
  service.setRealtimeRuntime(realtime)
  // Wait for the host's persistence API and workspace registry before restore.
  let restoring
  for (const storage of ['sessionData', 'sessionPersistence']) {
    ctx.inject(['sessions', storage, 'workspaceRegistry', 'agents'], () => {
      restoring ??= realtime.restore().then(service.scheduleDispatches).catch(error => {
        restoring = null
        warn('dsh-bots: realtime restore failed', error)
      })
    })
  }
  const api = createApi({ ctx, store, service, memory, rooms, realtime, log })
  emitEvent = api.emit

  // External coding agents (Claude Code, Codex, Gemini CLI, Antigravity, …) run
  // as ACP child processes; the runtime also hosts the loopback board bridge
  // their MCP server talks to.
  const acp = createAcpRuntime({ store, service, log, storageDir })
  service.setAcpRuntime(acp)
  void acp.start().catch((error) => log('dsh-bots: acp bridge failed', error))

  ctx.inject(['acpSessions'], scope => {
    const registry = scope.get('acpSessions')
    scope.effect(() => {
      void acp.mount(registry).catch(error => log('ACP 恢复失败', error))
      return () => acp.unmount(registry)
    }, 'dsh-bots: native ACP sessions')
  })

  let disposeTools = () => {}

  ctx.effect(() => () => {
    disposeTools()
    api.dispose?.()
    service.dispose()
    void realtime.dispose().catch((error) => log('dsh-bots: realtime dispose failed', error))
    void acp.dispose().catch((error) => log('dsh-bots: acp dispose failed', error))
  }, 'dsh-bots: cleanup')

  ctx.on('agent/created', (payload) => {
    const agent = pickAgent(payload)
    void service.attach(agent).catch((error) => log('attach failed', error))
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = pickAgent(payload)
    const session = agent && agent.session
    const sessionId = session && typeof session === 'object' ? session.id : agent && (agent.sessionId || agent.id)
    if (sessionId) service.detach(sessionId)
  })

  const mountBff = (scope) => {
    const webServer = scope.webServer || (scope.get && scope.get('webServer', false))
    if (!webServer || typeof webServer.register !== 'function') {
      log('webServer unavailable; BFF not mounted')
      return
    }
    scope.effect(() => api.registerWebServer(webServer), 'dsh-bots: bff')
  }
  ctx.inject(['webServer'], mountBff)

  const mountTools = (scope) => {
    realtime.mountThinkingGuard(scope)
    disposeTools = registerTools({ ctx: scope, store, service, log })
    scope.effect(() => disposeTools, 'dsh-bots: tools')
  }
  ctx.inject(['tools'], mountTools)

  // Re-attach agents that already exist when the plugin is (re)loaded.
  const agents = ctx.get && ctx.get('agents', false)
  if (agents && typeof agents.list === 'function') {
    Promise.resolve()
      .then(() => agents.list())
      .then((list) => {
        for (const agent of Array.isArray(list) ? list : []) {
          void service.attach(agent).catch((error) => log('attach existing failed', error))
        }
      })
      .catch((error) => log('agents.list failed', error))
  }

  const expose = () => {
    try {
      if (ctx.reflect && typeof ctx.reflect.provide === 'function') ctx.reflect.provide(SERVICE_NAME, service)
      else if (typeof ctx.provide === 'function') ctx.provide(SERVICE_NAME, service)
    } catch (error) {
      log('provide failed', error)
    }
  }
  expose()

  return { name: SERVICE_NAME, store, service, api, memory, rooms, realtime }
}
