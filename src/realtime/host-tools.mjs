import { randomUUID } from 'node:crypto'

// Mount a tool-capable Bot preset on this agent's own scope. The session's
// registry, argument checks, approvals and permissions still govern execution.
export async function mountHostTools(ctx, agent, service, log) {
  const presets = ctx?.get?.('agentPresets', false)
  if (!presets?.mount || !agent.ctx || agent.ctx === ctx) return null
  try {
    const recorded = presets.presetForSession?.(agent.session) ||
      ctx.get('sessionProjections', false)?.stateOf?.(agent.session, 'agentPreset') ||
      agent.session.header?.agentPreset || undefined
    // Older realtime sessions often recorded the UI's chat default, which
    // allows only web_search/web_fetch. Keep the original log intact on resume.
    const preset = await service.resolveBotPreset?.(recorded) || recorded
    const mounted = await presets.mount(agent.ctx, preset)
    const registry = agent.ctx.get('tools', false)
    const legacy = typeof registry?.wireSchemas === 'function'
    if ((!legacy && typeof registry?.getAll !== 'function') || typeof registry?.execute !== 'function') {
      log('realtime tool registry unavailable for current DSH preset')
      return null
    }
    // The board already has a coordinator. Re-exposing its underlying tools
    // would bypass per-conversation task ownership and duplicate dispatch.
    const owned = new Set([...(service.WORKER_TOOLS || []), ...(service.ORCHESTRATOR_TOOLS || []),
      'bot_create', 'bot_update', 'call_deferred_tool'])
    function schemas() {
      try {
        // Current DSH projects the selected root's definitions at each model step.
        // Only publish schema fields, never handlers or approval metadata.
        const entries = legacy ? registry.wireSchemas(agent).schemas : registry.getAll(agent)
        return entries.filter(t => !owned.has(t.name) && !t.name.startsWith('fast_'))
          .map(({ name, description, parameters }) => ({ name, description, parameters }))
      } catch (error) {
        log('realtime tool catalog unavailable', error)
        return []
      }
    }
    return {
      preset: mounted?.id || preset,
      schemas,
      async execute(call, signal, onImage) {
        signal.throwIfAborted()
        const schema = schemas().find(t => t.name === call.name)
        if (!schema) throw new Error('当前会话未提供此工具，未执行。')
        const id = randomUUID()
        const result = legacy
          ? await registry.execute({ agent, name: call.name, callId: id, arguments: call.args, signal, schema })
          : (await registry.execute({
              agent, signal, calls: [{ type: 'tool-call', id, name: call.name, arguments: JSON.stringify(call.args ?? {}) }],
            })).results?.[0]?.result
        signal.throwIfAborted()
        const content = Array.isArray(result?.content)
          ? result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
          : typeof result?.content === 'string' ? result.content : ''
        const bounded = content.length > 12000 ? content.slice(0, 12000) + '\n（结果过长，已截断）' : content
        if (!result || result.isError) throw new Error(bounded || '工具没有返回可用结果。')
        // Only registry image blocks are trusted references. Never parse an attachment from page text.
        if (call.name === 'aif_screenshot' && Array.isArray(result.content)) {
          const image = result.content.find(b => b.type === 'image' && b.attachment?.attachmentId)
          if (image && onImage) {
            onImage({type:'image', attachment:image.attachment})
            return bounded || '已附当前截图。'
          }
          if (image) return '当前通道无法传递图片，不能根据截图判断。'
        }
        return bounded || '工具没有返回文本，请勿推断操作成功。'
      },
    }
  } catch (error) {
    log('realtime session preset unavailable', error)
    return null
  }
}
