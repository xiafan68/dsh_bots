// Minimal ACP agent used by tests/acp.test.mjs. Speaks newline-delimited
// JSON-RPC over stdio, the same framing a real agent (claude-agent-acp, codex-acp,
// gemini --acp) uses.
import { createInterface } from 'node:readline'

const mode = process.argv[2] || 'standard'
const sessions = new Map()
let nextSession = 1
const out = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const respond = (id, result) => out({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => out({ jsonrpc: '2.0', id, error: { code, message } })
const notify = (method, params) => out({ jsonrpc: '2.0', method, params })

const notes = []
let pendingPermission = null

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return
  }
  void handle(message)
})

async function handle(message) {
  const { id, method, params } = message
  if (id !== undefined && method === undefined) {
    // Response to our session/request_permission.
    if (pendingPermission) {
      const resolve = pendingPermission
      pendingPermission = null
      resolve(params && params.outcome ? params.outcome.optionId : null)
    }
    return
  }

  if (method === 'initialize') {
    process.stderr.write('fake-acp: initialize\n')
    respond(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { systemPrompt: ['standard','reject'].includes(mode), additionalDirectories: mode === 'single' ? false : {} },
        ...(mode === 'agy' ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
      },
      agentInfo: { name: 'fake-acp', version: '0.0.1' },
      authMethods: [],
    })
    return
  }

  if (method === 'session/new') {
    if (mode === 'reject' && params.systemPrompt) return fail(id, -32602, 'systemPrompt unsupported')
    const sessionId = `sess-${nextSession++}`
    sessions.set(sessionId, { cwd: params.cwd, processCwd: process.cwd(), additionalDirectories: params.additionalDirectories, gotMcp: Boolean(params && params.mcpServers && params.mcpServers.length), gotSystemPrompt: Boolean(params && params.systemPrompt), system: params.systemPrompt, meta: params._meta })
    respond(id, { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } })
    return
  }

  if (method === 'session/prompt') {
    const session = sessions.get(params.sessionId) || {}
    const prompt = (params.prompt || [])
      .filter((block) => block && block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (prompt.includes('CHECK_DELIVERY')) {
      notify('session/update', { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ session, prompt }) },
      } })
      respond(id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('EXPLODE')) {
      fail(id, -32000, 'fake agent exploded on purpose')
      return
    }
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking about it' } },
    })
    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'board_task_get', kind: 'other', status: 'in_progress' },
    })
    notify('session/update', {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `${session.cwd || '?'} mcp=${session.gotMcp} persona=${session.gotSystemPrompt}` } }],
      },
    })

    const optionId = await new Promise((resolve) => {
      pendingPermission = resolve
      out({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'board_task_get', kind: 'other', status: 'completed' },
          options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'never', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
    })

    notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `完成：${prompt}（permission=${optionId}）` } },
    })
    respond(id, { stopReason: 'end_turn' })
    return
  }

  if (method === 'session/cancel') {
    // Nothing to unwind for a one-shot turn.
    return
  }

  if (id !== undefined) fail(id, -32601, `unknown method ${method}`)
}

process.on('SIGTERM', () => process.exit(0))
process.stdin.on('end', () => process.exit(0))