import { randomUUID } from 'node:crypto'
import { EVENT_TYPES } from './envelope.mjs'
import { FAST_TOOL_SCHEMAS } from './fast-tools.mjs'
import { composeFastSystemPrompt } from './prompts.mjs'

const SILENT_TOKEN = '<silent/>'
const WIRE_BOT_RE = /@\[[^\]\n]+\]\(dsh-bot:([^)\s|]+)(?:\|[^)\n]*)?\)/g

const USER_BEAT_PROTOCOL = `## 实时首拍必回与工具并行规则（最高优先级）
你拥有一组非阻塞的轻量协调工具（\`fast_task_*\`、\`fast_bot_list\`、\`fast_workspace_list\`、\`fast_memory_*\`、\`fast_room_read\`），并且你的后台 Event Loop 会自动循环执行它们。
但**本拍是用户刚刚发来的实时消息**，你必须遵守：
1. **第一时间开口回复**：无论你本拍是否调用 \`fast_*\` 工具，你**必须在本拍同时输出给用户的简短自然回复文本**（1～3 句话），绝不能只发工具调用而不输出文字让用户干等！
   - 若直接派单：直接告诉用户已开始安排，同时调用 \`fast_task_submit\`；
   - 若需要先查任务/读记忆再决定下一步：先跟用户说一句「稍等，我查一下当前任务/记录马上处理」，同时调用 \`fast_task_list\` / \`fast_memory_read\` 等工具——你的后台 Event Loop 拿到结果后会自动进入下一拍继续推进，并在有结论时主动告知用户！
2. 复杂代码读写、终端执行、跑测试等耗时工作一律通过 \`fast_task_submit\` 交给后台慢模型，不要在回复里假装已经执行完成。`

const CONTINUATION_BEAT_PROTOCOL = `## 后台 Event Loop 续步推进规则
你刚刚在后台执行了一批 \`fast_*\` 协调工具，上方是工具返回的真实结果。请决定下一步：
1. **继续推进**：如果还需要进一步调用 \`fast_*\` 工具（例如刚查完任务列表，现在需要取消旧任务、修订目标或派发新任务），直接发起相应的工具调用。
2. **是否主动向用户发消息**：
   - 如果前一拍你对用户说的是「我先查一下…」，或者本拍得出了用户需要知道的新结果/异常，请直接输出简洁自然的回复文本（系统会自动作为你的主动消息发给用户）；
   - 如果前一拍你已经向用户明确交代过（如「我已在后台启动该任务」），且本拍工具只是正常落单成功、无需额外打扰用户，请只输出 \`${SILENT_TOKEN}\` 静默收口，不要重复发意思相同的确认消息！`

const SLOW_EVENT_BEAT_PROTOCOL = `## 后台慢模型事件处理与主动汇报规则
后台慢模型刚刚传回了一条执行事件。你可以按需调用 \`fast_*\` 工具（例如把重要结论写入 \`fast_memory_write\`，或触发后续关联任务），同时以你的身份**主动向用户发一段简短自然的汇报**（2～4 句以内）：
- 若是提问（waiting_user）：清晰转达核心问题与可选项，请用户直接回复拍板；
- 若是完成（completed）：先说核心结论与已验证证据，再提一句未覆盖风险或产物文件路径，不照抄冗长日志；
- 若是受阻（failed）：说明具体卡点与可恢复的下一步建议。
（若无需向用户开口，输出 \`${SILENT_TOKEN}\`。）`

export function extractExplicitBotId(text, availableBots = []) {
  const raw = String(text || '')
  WIRE_BOT_RE.lastIndex = 0
  const m = WIRE_BOT_RE.exec(raw)
  if (m && m[1]) return m[1]
  const active = (availableBots || []).filter((b) => b && !b.archived)
  active.sort((a, b) => String(b.name || '').length - String(a.name || '').length)
  for (const bot of active) {
    for (const token of [bot.name, bot.id].filter(Boolean)) {
      const idx = raw.indexOf('@' + token)
      if (idx >= 0) return bot.id
    }
  }
  return null
}

/**
 * Level 1: 0ms deterministic shortcut for unambiguous stop/cancel commands.
 * Immediately replies AND emits a `fast_task_cancel` tool call for the background loop!
 */
export function matchDeterministicRule(userText, activeTasks = []) {
  const text = String(userText || '').trim()
  if (!text) return null

  const running = activeTasks.filter((t) => t.status === 'in_progress' || t.waitingUser)
  const cancelMatch = text.match(/^(?:停止|停一下|停掉|取消|中止|别做了|stop|cancel)(?:\s*(?:任务)?\s*(T-\d{4,}))?[。！!.\s]*$/i)
  if (!cancelMatch) return null

  const explicitId = cancelMatch[1] ? cancelMatch[1].toUpperCase() : null
  if (explicitId) {
    const hit = activeTasks.find((t) => t.id.toUpperCase() === explicitId && !['done', 'canceled'].includes(t.status))
    if (hit) {
      return {
        reply: `好，我立即停止并取消任务 ${hit.id}「${hit.title}」。`,
        toolCalls: [{ id: `fc-${randomUUID().slice(0, 8)}`, name: 'fast_task_cancel', args: { task_id: hit.id, reason: '用户指令取消' } }],
      }
    }
    return { reply: `没有找到正在进行的任务 ${explicitId}。`, toolCalls: [] }
  }
  if (running.length === 1) {
    const only = running[0]
    return {
      reply: `好，我立即停止后台任务 ${only.id}「${only.title}」。`,
      toolCalls: [{ id: `fc-${randomUUID().slice(0, 8)}`, name: 'fast_task_cancel', args: { task_id: only.id, reason: '用户指令取消' } }],
    }
  }
  if (running.length > 1) {
    const list = running.map((t) => `${t.id}（${t.title}）`).join('、')
    return {
      reply: `当前有 ${running.length} 个后台任务在运行：${list}。请告诉我需要停止哪一个？`,
      toolCalls: [],
    }
  }
  return { reply: '当前没有正在运行的后台任务。', toolCalls: [] }
}

export function synthesizeInstantToolAck(toolCalls = []) {
  if (!toolCalls.length) return '收到。'
  const first = toolCalls[0]
  const a = first.args || {}
  switch (first.name) {
    case 'fast_task_submit':
      return `收到，我马上在后台安排「${a.title || '这项任务'}」，有进展随时同步你。`
    case 'fast_task_steer':
      return `好，我这就把补充要求同步给后台任务 ${a.task_id || ''}。`
    case 'fast_task_revise':
      return `明白，我立即将任务 ${a.task_id || ''} 切换为新目标重新推进。`
    case 'fast_task_cancel':
      return `好，正在停止后台任务 ${a.task_id || ''}。`
    case 'fast_memory_write':
      return `记下了，我顺手把「${a.title || '这条约定'}」存进记忆里。`
    case 'fast_task_list':
    case 'fast_task_get':
    case 'fast_bot_list':
    case 'fast_memory_list':
    case 'fast_memory_read':
      return '稍等，我快速查一下当前任务与上下文记录，马上给你结果。'
    default:
      return '收到，我正在后台处理，马上跟进。'
  }
}

/**
 * Offline / unit-test heuristic fallback (when no `ctx.llm` or `llmStream` is mounted):
 * translates user intent into `{ reply, toolCalls }` so the exact same Fast Tool
 * & Event Loop machinery runs in offline environments!
 */
export function heuristicFallbackBeat(userText, activeTasks = [], availableBots = []) {
  const text = String(userText || '').trim()
  const running = activeTasks.filter((t) => t.status === 'in_progress' || t.waitingUser)
  const waiting = activeTasks.find((t) => Boolean(t.waitingUser))
  const mkCall = (name, args) => ({ id: `fc-${randomUUID().slice(0, 8)}`, name, args })

  if (waiting && !/^(顺便|另外|新建|再帮我)/.test(text)) {
    return {
      reply: `收到，我把你的决定同步给任务 ${waiting.id} 继续推进。`,
      toolCalls: [mkCall('fast_task_steer', { task_id: waiting.id, note: text })],
    }
  }

  if (running.length >= 1) {
    const target = running[0]
    if (/^(改为|改成|不要.*了|换个方向|重新|推翻|别做.*改做)/.test(text)) {
      return {
        reply: `明白，已将任务 ${target.id} 的目标更新为新方向，旧方向的执行已中止。`,
        toolCalls: [mkCall('fast_task_revise', { task_id: target.id, title: text.slice(0, 48), brief: text })],
      }
    }
    if (/^(补充|顺便注意|注意|加上|重点|另外记得|约束|限定)/.test(text)) {
      return {
        reply: `好，已将这条补充要求实时同步给正在执行的任务 ${target.id}。`,
        toolCalls: [mkCall('fast_task_steer', { task_id: target.id, note: text })],
      }
    }
  }

  const mentionedBotId = extractExplicitBotId(text, availableBots)
  const looksLikeTask = mentionedBotId || /(排查|分析|修复|实现|编写|重构|测试|检查|统计|扫描|优化|构建|部署|查看.*文件|改一下|帮我做|调研)/.test(text)
  if (looksLikeTask && text.length >= 6) {
    const cleanTitle = text.replace(WIRE_BOT_RE, '').replace(/\s+/g, ' ').trim().slice(0, 48) || '后台执行任务'
    return {
      reply: `收到，我已在后台启动「${cleanTitle}」，执行期间你可以随时继续说话、补充要求或调整目标。`,
      toolCalls: [mkCall('fast_task_submit', { title: cleanTitle, brief: text, ...(mentionedBotId ? { assignee_bot_id: mentionedBotId } : {}) })],
    }
  }

  return {
    reply: '收到，我在。有什么需要直接讨论或交给我后台去做的任务，随时告诉我。',
    toolCalls: [],
  }
}

/**
 * Filter `<silent/>` from streaming deltas so background silent ticks emit zero visible text.
 */
function createSilentAwareStreamer(onTextDelta) {
  let buf = ''
  let passthrough = false
  let fullVisible = ''

  const flush = (s) => {
    if (!s) return
    fullVisible += s
    onTextDelta?.(s)
  }

  return {
    push(delta) {
      const piece = String(delta || '')
      if (!piece) return
      if (passthrough) {
        flush(piece)
        return
      }
      buf += piece
      const trimmed = buf.trimStart()
      if (!trimmed) return
      if (SILENT_TOKEN.startsWith(trimmed)) {
        return
      }
      if (trimmed.startsWith(SILENT_TOKEN)) {
        const rest = trimmed.slice(SILENT_TOKEN.length).trimStart()
        buf = ''
        passthrough = true
        if (rest) flush(rest)
        return
      }
      passthrough = true
      flush(buf)
      buf = ''
    },
    finalize() {
      const trimmed = buf.trim()
      if (!passthrough && trimmed && trimmed !== SILENT_TOKEN) {
        flush(buf)
      }
      buf = ''
      const clean = fullVisible.replace(/<silent\s*\/>/gi, '').trim()
      return {
        silent: clean.length === 0,
        text: clean,
      }
    },
  }
}

function safeParseJsonArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

export function createInteractionPolicy({ ctx, store, contextManager, memory = null, log = () => {}, llmStream = null }) {
  async function resolveFastModelRoute(bot, sessionModelSelection = null) {
    const configured = bot?.runtime?.kind === 'realtime' ? bot.runtime.fastModel : null
    if (configured?.provider && configured?.model) {
      return {
        provider: configured.provider,
        model: configured.model,
        reasoningEffort: configured.reasoningEffort,
        maxTokens: configured.maxTokens || 512,
      }
    }
    if (sessionModelSelection?.provider && sessionModelSelection?.model) {
      return {
        provider: sessionModelSelection.provider,
        model: sessionModelSelection.model,
        reasoningEffort: configured?.reasoningEffort || sessionModelSelection.reasoningEffort,
        maxTokens: configured?.maxTokens || 512,
      }
    }
    try {
      const defaults = ctx?.get?.('agentDefaultModel', false)
      const cur = defaults?.currentSelection?.()
      if (cur?.provider && cur?.model) {
        return {
          provider: cur.provider,
          model: cur.model,
          reasoningEffort: configured?.reasoningEffort,
          maxTokens: configured?.maxTokens || 512,
        }
      }
    } catch { /* ignore */ }
    try {
      const llm = ctx?.get?.('llm', false)
      const providers = llm?.listProviders?.() || []
      for (const p of providers) {
        const providerId = typeof p === 'string' ? p : p?.id
        if (!providerId) continue
        const models = await llm.listModels?.(providerId)
        if (Array.isArray(models) && models.length) {
          return {
            provider: providerId,
            model: models[0].id || models[0],
            maxTokens: configured?.maxTokens || 512,
          }
        }
      }
    } catch { /* ignore */ }
    return null
  }

  /**
   * Invoke Fast LLM with `FAST_TOOL_SCHEMAS`, streaming visible text deltas live
   * while simultaneously collecting any tool calls requested by the model.
   */
  async function streamFastLlm({
    bot,
    systemText,
    messages,
    tools = FAST_TOOL_SCHEMAS,
    sessionModelSelection,
    signal,
    onVisibleDelta,
  }) {
    const streamFn = llmStream || (ctx?.get?.('llm', false)?.stream
      ? (opts) => ctx.get('llm', false).stream(opts)
      : null)
    const route = await resolveFastModelRoute(bot, sessionModelSelection)
    if (!streamFn) return null
    if (!route && !llmStream) return null

    const effectiveRoute = route || { provider: 'mock', model: 'fast-default', maxTokens: 512 }
    const reqMessages = [
      ...(systemText ? [{ role: 'system', content: [{ type: 'text', text: systemText }] }] : []),
      ...messages,
    ]

    let usage = undefined
    const streamer = createSilentAwareStreamer(onVisibleDelta)
    const partialToolCalls = new Map() // index or id -> { id, name, rawArgs }
    const finalizedToolCalls = []
    const seenToolIds = new Set()

    const iterable = await streamFn({
      provider: effectiveRoute.provider,
      model: effectiveRoute.model,
      ...(effectiveRoute.reasoningEffort ? { reasoningEffort: effectiveRoute.reasoningEffort } : {}),
      ...(effectiveRoute.maxTokens ? { maxTokens: effectiveRoute.maxTokens } : {}),
      ...(tools?.length ? { tools } : {}),
      messages: reqMessages,
      signal,
    })

    for await (const chunk of iterable) {
      if (signal?.aborted) break
      if (!chunk || typeof chunk !== 'object') continue

      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        streamer.push(chunk.text)
      } else if (chunk.type === 'delta' && typeof chunk.delta === 'string') {
        streamer.push(chunk.delta)
      } else if (chunk.type === 'tool-call-delta') {
        const key = chunk.index !== undefined ? `idx:${chunk.index}` : `id:${chunk.id || partialToolCalls.size}`
        const prev = partialToolCalls.get(key) || { id: chunk.id || `tc-${randomUUID().slice(0, 8)}`, name: '', rawArgs: '' }
        if (chunk.id) prev.id = chunk.id
        if (chunk.name) prev.name = chunk.name
        if (typeof chunk.argumentsDelta === 'string') prev.rawArgs += chunk.argumentsDelta
        partialToolCalls.set(key, prev)
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
        const b = chunk.block
        const id = b.id || `tc-${randomUUID().slice(0, 8)}`
        if (!seenToolIds.has(id)) {
          seenToolIds.add(id)
          finalizedToolCalls.push({
            id,
            name: b.name,
            args: safeParseJsonArgs(b.arguments),
            rawArguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments || {}),
          })
        }
      } else if (chunk.type === 'tool-call' && chunk.name) {
        // Convenience chunk supported for lightweight mock streams in tests
        const id = chunk.id || `tc-${randomUUID().slice(0, 8)}`
        if (!seenToolIds.has(id)) {
          seenToolIds.add(id)
          finalizedToolCalls.push({
            id,
            name: chunk.name,
            args: safeParseJsonArgs(chunk.args ?? chunk.arguments),
            rawArguments: typeof chunk.arguments === 'string' ? chunk.arguments : JSON.stringify(chunk.args || chunk.arguments || {}),
          })
        }
      } else if (chunk.type === 'usage' && chunk.usage) {
        usage = chunk.usage
      }
    }

    for (const entry of partialToolCalls.values()) {
      if (entry.name && !seenToolIds.has(entry.id)) {
        seenToolIds.add(entry.id)
        finalizedToolCalls.push({
          id: entry.id,
          name: entry.name,
          args: safeParseJsonArgs(entry.rawArgs),
          rawArguments: entry.rawArgs || '{}',
        })
      }
    }

    const { silent, text } = streamer.finalize()
    return {
      route: effectiveRoute,
      usage,
      silent,
      text,
      toolCalls: finalizedToolCalls,
    }
  }

  async function buildBaseSystemPrompt({ conversationId, bot, workspaceId, peerBotsText = '', workspacesText = '' }) {
    const [wsMemPrompt, botMemPrompt, activeTasksText] = await Promise.all([
      memory && workspaceId ? memory.workspacePrompt(workspaceId).catch(() => '') : Promise.resolve(''),
      memory && bot?.id ? memory.botPrompt(bot.id, workspaceId).catch(() => '') : Promise.resolve(''),
      contextManager.formatActiveTasksSnapshot(conversationId),
    ])
    return composeFastSystemPrompt({
      bot,
      workspaceMemoryPrompt: wsMemPrompt,
      botMemoryPrompt: botMemPrompt,
      activeTasksText,
      peerBotsText,
      workspacesText,
    })
  }

  function buildHistoryMessages(conversationId, extraToolFacts = []) {
    const convSnap = contextManager.getConversationSnapshot(conversationId)
    const turns = (convSnap?.recentTurns || []).slice(-10).map((t) => ({
      role: t.role === 'assistant' ? 'assistant' : 'user',
      content: [{ type: 'text', text: t.text }],
    }))
    if (extraToolFacts.length) {
      const factsText = extraToolFacts.map((f) => `- [${f.name}] 输入 ${JSON.stringify(f.args)} => 结果：${f.output}`).join('\n')
      turns.push({
        role: 'user',
        content: [{ type: 'text', text: `【后台 Event Loop 最新工具执行记录】\n${factsText}` }],
      })
    }
    return turns
  }

  /**
   * Beat 1 (P0 User Message):
   * MUST deliver an immediate user-facing reply (< 1s) so the UI turn closes
   * right away, while returning any `toolCalls` to spin in background `P1` ticks!
   */
  async function runUserBeat({
    conversationId,
    bot,
    userText,
    workspaceId = null,
    peerBotsText = '',
    workspacesText = '',
    recentToolFacts = [],
    sessionModelSelection = null,
    signal,
    onTextDelta,
  }) {
    const activeTasks = await contextManager.activeTasksForConversation(conversationId, { includeRecentDone: true })
    const allBots = store ? await store.listBots() : []

    // 1. 0ms deterministic shortcut for explicit stop/cancel
    const deterministic = matchDeterministicRule(userText, activeTasks)
    if (deterministic) {
      onTextDelta?.(deterministic.reply)
      return {
        reply: deterministic.reply,
        toolCalls: deterministic.toolCalls,
        routeInfo: { provider: 'deterministic', model: 'rule-engine' },
      }
    }

    // 2. Fast Model with FAST_TOOL_SCHEMAS
    const baseSystem = await buildBaseSystemPrompt({ conversationId, bot, workspaceId, peerBotsText, workspacesText })
    const systemText = `${baseSystem}\n\n${USER_BEAT_PROTOCOL}`
    const history = buildHistoryMessages(conversationId, recentToolFacts)

    try {
      const llmRes = await streamFastLlm({
        bot,
        systemText,
        messages: [...history, { role: 'user', content: [{ type: 'text', text: userText }] }],
        tools: FAST_TOOL_SCHEMAS,
        sessionModelSelection,
        signal,
        onVisibleDelta: onTextDelta,
      })

      if (llmRes) {
        const mentionedBotId = extractExplicitBotId(userText, allBots)
        for (const tc of llmRes.toolCalls) {
          if (tc.name === 'fast_task_submit' && !tc.args?.assignee_bot_id && mentionedBotId) {
            tc.args = { ...tc.args, assignee_bot_id: mentionedBotId }
          }
        }
        let reply = llmRes.text
        // Guarantee Beat-1 ALWAYS speaks back immediately even if model only emitted tool calls!
        if (!reply && llmRes.toolCalls.length > 0) {
          reply = synthesizeInstantToolAck(llmRes.toolCalls)
          onTextDelta?.(reply)
        } else if (!reply) {
          reply = '收到。'
          onTextDelta?.(reply)
        }
        return {
          reply,
          toolCalls: llmRes.toolCalls,
          routeInfo: llmRes.route,
          usage: llmRes.usage,
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      log('realtime runUserBeat fallback due to error', err)
    }

    // 3. Offline heuristic fallback (still produces real FAST_TOOLS calls!)
    const fb = heuristicFallbackBeat(userText, activeTasks, allBots)
    onTextDelta?.(fb.reply)
    return {
      reply: fb.reply,
      toolCalls: fb.toolCalls,
      routeInfo: { provider: 'fallback', model: 'heuristic' },
    }
  }

  /**
   * Background P1 Continuation Beat (`fast.continuation`):
   * Advances multi-step Fast Tool chains autonomously. Speaks proactively ONLY
   * if the model produces non-`<silent/>` user-facing text.
   */
  async function runContinuationBeat({
    conversationId,
    bot,
    workspaceId = null,
    peerBotsText = '',
    workspacesText = '',
    stepRecords = [], // [{ name, args, output }]
    triggerUserText = '',
    beat1Reply = '',
    sessionModelSelection = null,
    signal,
    onTextDelta,
  }) {
    const baseSystem = await buildBaseSystemPrompt({ conversationId, bot, workspaceId, peerBotsText, workspacesText })
    const systemText = `${baseSystem}\n\n${CONTINUATION_BEAT_PROTOCOL}`
    const history = buildHistoryMessages(conversationId)

    const traceLines = stepRecords.map((r, idx) => `#${idx + 1} 工具 ${r.name}(${JSON.stringify(r.args)}) 返回：\n${r.output}`).join('\n\n')
    const continuationPrompt = [
      triggerUserText ? `触发本轮后台处理的原用户消息：「${triggerUserText}」` : '',
      beat1Reply ? `你在首拍已经向用户先行回复过：「${beat1Reply}」` : '',
      `刚刚后台 Event Loop 执行工具得到的结果如下：\n${traceLines}`,
      `请决定是否继续调用工具推进，或主动向用户补充结论（无需打扰用户则只输出 ${SILENT_TOKEN}）。`,
    ].filter(Boolean).join('\n\n')

    try {
      const llmRes = await streamFastLlm({
        bot,
        systemText,
        messages: [...history, { role: 'user', content: [{ type: 'text', text: continuationPrompt }] }],
        tools: FAST_TOOL_SCHEMAS,
        sessionModelSelection,
        signal,
        onVisibleDelta: onTextDelta,
      })
      if (llmRes) {
        return {
          shouldSpeak: !llmRes.silent && Boolean(llmRes.text),
          reply: llmRes.text,
          toolCalls: llmRes.toolCalls,
          routeInfo: llmRes.route,
          usage: llmRes.usage,
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      log('realtime runContinuationBeat error', err)
    }

    // Offline fallback: single-step heuristic actions already sent their ack in Beat 1, so stay silent
    return {
      shouldSpeak: false,
      reply: '',
      toolCalls: [],
      routeInfo: { provider: 'fallback', model: 'silent' },
    }
  }

  function shouldProactivelySpeak(bot, envelope) {
    const policy = bot?.runtime?.kind === 'realtime' ? bot.runtime.feedbackPolicy : 'quiet'
    switch (envelope.event_type) {
      case EVENT_TYPES.TASK_WAITING_USER:
      case EVENT_TYPES.TASK_COMPLETED:
      case EVENT_TYPES.TASK_FAILED:
        return true
      case EVENT_TYPES.TASK_INTERMEDIATE:
        return policy === 'milestone'
      default:
        return false
    }
  }

  function buildEventNotice(envelope, task) {
    const title = task?.title || envelope.payload?.title || envelope.task_id || '后台任务'
    const id = envelope.task_id || task?.id || ''
    const label = id ? `${id}「${title}」` : `「${title}」`
    switch (envelope.event_type) {
      case EVENT_TYPES.TASK_WAITING_USER:
        return {
          summary: `任务 ${label} 需要你的确认`,
          detail: `【后台任务提问 · ${label} (Rev ${envelope.task_revision})】\n问题：${envelope.payload?.question || '请确认下一步方向'}\n${
            Array.isArray(envelope.payload?.options) && envelope.payload.options.length
              ? '可选项：' + envelope.payload.options.join(' / ')
              : ''
          }`.trim(),
        }
      case EVENT_TYPES.TASK_COMPLETED:
        return {
          summary: `任务 ${label} 已完成交付`,
          detail: `【后台任务完成 · ${label} (Rev ${envelope.task_revision})】\n执行摘要与证据：\n${envelope.payload?.summary || envelope.payload?.message || task?.result || '已完成'}${
            envelope.payload?.artifact_ref?.uri
              ? `\n完整产物引用：${envelope.payload.artifact_ref.uri}${envelope.payload.artifact_ref.path ? ` (${envelope.payload.artifact_ref.path})` : ''}`
              : ''
          }`,
        }
      case EVENT_TYPES.TASK_FAILED:
        return {
          summary: `任务 ${label} 执行受阻`,
          detail: `【后台任务受阻 · ${label} (Rev ${envelope.task_revision})】\n原因：${envelope.payload?.error || envelope.payload?.message || '未知错误'}`,
        }
      case EVENT_TYPES.TASK_INTERMEDIATE:
      default:
        return {
          summary: `任务 ${label} 阶段性进展`,
          detail: `【后台任务阶段结论 · ${label} (Rev ${envelope.task_revision})】\n${envelope.payload?.message || envelope.payload?.summary || ''}`,
        }
    }
  }

  function fallbackProactiveText(envelope, task) {
    const title = task?.title || envelope.payload?.title || envelope.task_id || '后台任务'
    const id = envelope.task_id || task?.id || ''
    const label = id ? `${id}「${title}」` : `「${title}」`
    const artifactHint = envelope.payload?.artifact_ref?.path
      ? `\n完整产物文件：\`${envelope.payload.artifact_ref.path}\``
      : ''
    switch (envelope.event_type) {
      case EVENT_TYPES.TASK_WAITING_USER: {
        const opts = Array.isArray(envelope.payload?.options) && envelope.payload.options.length
          ? `\n可选方向：${envelope.payload.options.map((o, i) => `${i + 1}. ${o}`).join('；')}`
          : ''
        return `后台任务 ${label} 需要你拍板一个问题：${envelope.payload?.question || '请确认下一步方案'}${opts}`
      }
      case EVENT_TYPES.TASK_COMPLETED:
        return `后台任务 ${label} 已经完成了。核心结果：${String(envelope.payload?.summary || envelope.payload?.message || task?.result || '已交回待验收').slice(0, 500)}${artifactHint}`
      case EVENT_TYPES.TASK_FAILED:
        return `后台任务 ${label} 当前遇到阻碍停下来了：${envelope.payload?.error || envelope.payload?.message || '执行异常'}。你可以直接告诉我补充信息或调整方案，我让它继续。`
      default:
        return `同步一下 ${label} 的阶段进展：${String(envelope.payload?.message || envelope.payload?.summary || '').slice(0, 400)}${artifactHint}`
    }
  }

  /**
   * Slow Event Beat (P1 `task.waiting_user / completed / failed / intermediate_result`):
   * Can both proactively speak to the user AND invoke `FAST_TOOLS` (e.g., saving key
   * takeaways to memory or kicking off a dependent task)!
   */
  async function runSlowEventBeat({
    conversationId,
    bot,
    envelope,
    task,
    workspaceId = null,
    peerBotsText = '',
    workspacesText = '',
    sessionModelSelection = null,
    signal,
    onNotice,
    onTextDelta,
  }) {
    if (!shouldProactivelySpeak(bot, envelope)) {
      return { shouldSpeak: false, toolCalls: [] }
    }
    const notice = buildEventNotice(envelope, task)
    onNotice?.(notice)

    const baseSystem = await buildBaseSystemPrompt({ conversationId, bot, workspaceId, peerBotsText, workspacesText })
    const systemText = `${baseSystem}\n\n${SLOW_EVENT_BEAT_PROTOCOL}`
    const history = buildHistoryMessages(conversationId)

    try {
      const llmRes = await streamFastLlm({
        bot,
        systemText,
        messages: [...history, { role: 'user', content: [{ type: 'text', text: notice.detail }] }],
        tools: FAST_TOOL_SCHEMAS,
        sessionModelSelection,
        signal,
        onVisibleDelta: onTextDelta,
      })
      if (llmRes) {
        if (!llmRes.silent && llmRes.text) {
          return {
            shouldSpeak: true,
            notice,
            reply: llmRes.text,
            toolCalls: llmRes.toolCalls,
            routeInfo: llmRes.route,
            usage: llmRes.usage,
          }
        }
        if (llmRes.silent) {
          return {
            shouldSpeak: false,
            notice,
            reply: '',
            toolCalls: llmRes.toolCalls,
            routeInfo: llmRes.route,
            usage: llmRes.usage,
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      log('realtime runSlowEventBeat fallback', err)
    }

    const fallback = fallbackProactiveText(envelope, task)
    onTextDelta?.(fallback)
    return {
      shouldSpeak: true,
      notice,
      reply: fallback,
      toolCalls: [],
      routeInfo: { provider: 'fallback', model: 'template' },
    }
  }

  return {
    resolveFastModelRoute,
    runUserBeat,
    runContinuationBeat,
    runSlowEventBeat,
    shouldProactivelySpeak,
    buildEventNotice,
  }
}
