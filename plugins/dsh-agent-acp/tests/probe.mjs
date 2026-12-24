import { randomUUID } from 'node:crypto'

export const inject = ['agents', 'sessionController', 'workspaceRegistry', 'commands']
export function apply(ctx) {
  process.once('disconnect', () => process.exit())
  // Desktop plugins such as Timeline access this scoped service on creation.
  ctx.on('agent/created', ({ agent }) => {
    if (agent.binding?.prepare && typeof agent.ctx.tools?.restrict !== 'function') {
      throw new Error('Missing scoped ACP tool registry')
    }
    if (agent.binding?.label === 'reject-startup') throw new Error('test startup rejection')
  }, { global: true })
  const frames = []
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (agent.id.startsWith('acp-')) frames.push(frame)
  })
  ctx.on('agent/error', ({ error }) => console.error('Driver error', error))
  process.on('message', async ({ command, text, requestId = randomUUID() }) => {
    try {
      const driver = [...ctx.agents.list()].find(a => a.id.startsWith('acp-') && !a.binding.prepare)
      if (!driver) return process.send({ waiting: true })
      const sessionId = driver.id
      const signal = new AbortController().signal
      if (command === 'bot') {
        const target = ctx.agents.get(text)
        if (!target) return process.send({ waiting: true })
        await target.whenIdle()
        return process.send({ driver: target.constructor.name, tools: target.session.snapshotEvents().filter(e => e.type === 'tool/result').length, history: target.session.snapshotEvents().filter(e => e.type === 'turn/end') })
      }
      if (command === 'ordinary') {
        const workspace = ctx.workspaceRegistry.list().find(w => w.sessionIds.includes(sessionId))
        const ordinary = await ctx.sessionController.create({ workspaceId: workspace.id })
        const { agent } = await ctx.sessionController.resolveAgent(ordinary.sessionId)
        return process.send({ driver: agent.constructor.name, sessionId: agent.id,
          leaked: !!ctx.commands.find(agent, 'acp-model') })
      }
      if (command === 'command') {
        const execution = await ctx.commands.execute(driver, text, [], signal)
        return process.send({ result: execution?.result, selected: driver.model.current() })
      }
      if (command === 'send') {
        await ctx.sessionController.prompt({ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
      }
      if (command === 'cancel') await ctx.sessionController.cancel({ sessionId }, signal)
      if (command === 'idle') await driver.whenIdle()
      const { agent } = await ctx.sessionController.resolveAgent(sessionId)
      const { items } = await ctx.sessionController.list({}, signal)
      const row = items.find(i => i.sessionId === sessionId)
      const history = agent.session.snapshotEvents().filter(e => ['user/message', 'assistant/message', 'turn/end'].includes(e.type))
      process.send({
        sessionId, same: agent === driver, driver: agent.constructor.name, frames, history,
        listed: !!row, blank: row?.blank, status: driver.status,
        attached: ctx.workspaceRegistry.list().some(w => w.sessionIds.includes(sessionId)),
      })
    } catch (error) { process.send({ error: error.stack }) }
  })
  process.send({ ready: true })
}
