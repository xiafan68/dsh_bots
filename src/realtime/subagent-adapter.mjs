import { randomUUID } from 'node:crypto'

const PREFIX = 'rt-think-'

// Native children can inherit the parent's sandbox, but not its local tool
// restrictions. Install a host-level denial before admitting any such child.
export function createThinkingAdapter({ ctx, log = () => {} }) {
  let guarded = false
  function mount(scope) {
    const tools = scope.get('tools', false)
    if (typeof tools?.guard !== 'function') return
    const remove = tools.guard(exec => {
      if (exec.agent?.id?.startsWith(PREFIX)) return '此子会话只用于分析。需要工具操作时，请返回主会话创建任务。'
    })
    guarded = true
    scope.effect(() => () => {
      guarded = false
      remove?.()
    }, 'dsh-bots: thinking guard')
  }

  async function run({ conversationId, signal, route, prompt, history = '', taskFork = false }) {
    const parent = ctx.get('agents', false)?.get?.(conversationId)
    const subagents = ctx.get('subagents', false)
    if (!guarded || !parent || !subagents?.startActivation) return null
    const fork = subagents.getProvider?.('fork')
    const inherit = fork?.inheritsParentContext === true &&
      parent.session.snapshotEvents?.().some(event => event.type === 'turn/end')
    if (taskFork) {
      // A question about a task may only use its own idle executor and model.
      // Never simulate a worker answer in a fresh child without its history.
      if (!inherit || parent.session.id !== conversationId || parent.status !== 'idle' ||
          parent.session.inheritedEventCount > 0) return null
      route = parent.model?.current?.() || parent.options
      if (!route?.provider || !route?.model) return null
    }
    if (!inherit && !subagents.getProvider?.('spawn')) return null
    signal.throwIfAborted()
    const childId = PREFIX + randomUUID()
    const receipt = await subagents.startActivation({
      childId, provider: inherit ? 'fork' : 'spawn', delivery: 'caller', signal, label: taskFork ? '追问执行记录' : '深度思考',
      request: {
        parent, maxDepth: 1, ...(inherit ? {} : { agentPreset: 'standard' }),
        ...(parent.session.header.cwd ? { cwd: parent.session.header.cwd } : {}),
        agentOptions: {
          provider: route.provider, model: route.model,
          ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
        },
        prompt: [{ type: 'text', text: inherit || !history ? prompt : history + '\n\n' + prompt }],
      },
    })
    const interrupt = () => {
      Promise.resolve().then(() => receipt.dispose()).catch(error => log('thinking child stop failed', error))
    }
    signal.addEventListener('abort', interrupt, { once: true })
    if (signal.aborted) interrupt()
    try {
      const result = await receipt.result
      signal.throwIfAborted()
      const reply = result.output?.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
      if (result.stopReason !== 'completed' || !reply) {
        throw new Error('thinking child ended without an answer: ' + result.stopReason)
      }
      return { reply, shouldSpeak: true, routeInfo: route, childSessionId: receipt.childId }
    } finally {
      signal.removeEventListener('abort', interrupt)
    }
  }
  return { mount, run }
}
