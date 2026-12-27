import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpConnection, resolvePermission } from '../transport.mjs'

const cwd = import.meta.dirname
function fixture(t, env) {
  const client = new AcpConnection({
    cwd, file: process.execPath, args: [fileURLToPath(new URL('fixture.mjs', import.meta.url))], env,
  })
  t.after(() => client.close())
  return client
}

test('a missing loadSession capability never silently resets the conversation', async t => {
  const client = fixture(t, { NO_LOAD: '1' })
  await assert.rejects(client.open(cwd, 'fixture-session'), /session\/load/)
  assert.equal(client.sessionId, undefined)
})

test('closed connection rejects pending calls instead of leaving the Agent busy', async t => {
  const client = fixture(t)
  await client.open(cwd)
  const done = client.prompt([{ type: 'text', text: 'wait' }], () => client.close(), new AbortController().signal)
  await assert.rejects(done, /disconnected/)
  assert.equal(client.pending.size, 0)
})

test('permission and file requests are denied and foreign updates are ignored', () => {
  const replies = []
  const client = Object.create(AcpConnection.prototype)
  client.write = message => replies.push(message)
  client.sessionId = 'local'
  client.onText = () => assert.fail('received foreign text')
  client.receive({ method: 'session/update', params: { sessionId: 'other',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong' } } } })
  client.receive({ id: 1, method: 'session/request_permission', params: { options: [{ kind: 'allow_always' }] } })
  client.receive({ id: 2, method: 'fs/read_text_file', params: { path: 'not-used' } })
  assert.equal(replies[0].result.outcome.outcome, 'cancelled')
  assert.equal(replies[1].error.code, -32601)
})

test('session-scoped grouped models refresh dependent choices and reject unsupported values', async () => {
  const client = Object.create(AcpConnection.prototype)
  client.sessionId = 'bound'
  const model = {
    id: 'provider-choice', type: 'select', category: 'model', currentValue: 'a',
    options: [{ group: 'local', options: [{ value: 'a' }, { value: 'b' }] }],
  }
  client.setOptions({ configOptions: [model] })
  assert.match(await client.configure('model'), /a、b/)
  let requests = 0
  client.request = async (method, params) => {
    requests++
    assert.equal(method, 'session/set_config_option')
    assert.deepEqual(params, { sessionId: 'bound', configId: 'provider-choice', value: 'b' })
    return { configOptions: [
      { ...model, currentValue: 'b' },
      { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low' }] },
    ] }
  }
  await assert.rejects(client.configure('model', 'none'), /无效选项/)
  assert.match(await client.configure('model', 'b'), /当前值 b/)
  assert.match(await client.configure('thought_level'), /当前值 low/)
  client.receive({ method: 'session/update', params: { sessionId: 'bound',
    update: { sessionUpdate: 'config_option_update', configOptions: [model] } } })
  await assert.rejects(client.configure('thought_level', 'low'), /未提供/)
  assert.equal(requests, 1)
})

test('legacy model selection is scoped to the current external id', async () => {
  const client = Object.create(AcpConnection.prototype)
  client.sessionId = 'local'
  client.setOptions({ models: { currentModelId: 'a', availableModels: [{modelId:'a'}, {modelId:'b'}] } })
  client.request = async (method, params) => {
    assert.equal(method, 'session/set_model')
    assert.deepEqual(params, {sessionId:'local', modelId:'b'})
  }
  await client.configure('model', 'b')
  assert.equal(client.selections()[0].current, 'b')
  assert.deepEqual(client.selections()[1].choices, [])
})

for (const mode of ['standard', 'agy', 'none', 'reject']) {
  test('workspace, MCP and persona negotiation: ' + mode, async () => {
    const client = Object.create(AcpConnection.prototype)
    const calls = []
    client.request = async (method, params) => {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { systemPrompt: mode === 'standard' || mode === 'reject', additionalDirectories: {} },
        _meta: mode === 'agy' ? { antigravity: { systemPrompt: { append: true } } } : {},
      } }
      assert.equal(method, 'session/new')
      calls.push(params)
      if (mode === 'reject' && params.systemPrompt) throw Object.assign(new Error('unsupported'), { code: -32602 })
      return { sessionId: 'external' }
    }
    const launch = { persona: 'review', additionalDirectories: ['extra'], mcpServers: [{name:'board'}] }
    await client.open(cwd, null, launch)
    const actual = calls.at(-1)
    assert.equal(calls.length, mode === 'reject' ? 2 : 1)
    assert.equal(actual.cwd, cwd)
    assert.deepEqual(actual.additionalDirectories, ['extra'])
    assert.deepEqual(actual.mcpServers, launch.mcpServers)
    if (mode === 'standard') assert.equal(actual.systemPrompt.content[0].text, 'review')
    if (mode === 'agy') assert.equal(actual._meta.antigravity.systemPrompt.append, 'review')
    assert.equal(client.prefix.includes('review'), ['none', 'reject'].includes(mode))
  })
}

test('unsupported extra workspaces fail before creating an external session', async () => {
  const client = Object.create(AcpConnection.prototype)
  client.request = async method => {
    assert.equal(method, 'initialize')
    return { protocolVersion: 1, agentCapabilities: {} }
  }
  await assert.rejects(client.open(cwd, null, { additionalDirectories: ['extra'] }), /不支持附加工作区/)
})

test('prompt idle timeout resets on session/update and fires on silence', async () => {
  const client = Object.create(AcpConnection.prototype)
  client.pending = new Map()
  client.seq = 0
  client.sessionId = 'local'
  client.timeout = 1000
  client.idleTimeout = 120
  client.write = () => {}
  client.close = error => {
    client.closed = true
    for (const req of client.pending.values()) {
      clearTimeout(req.timer)
      clearTimeout(req.idleTimer)
      req.reject(error)
    }
    client.pending.clear()
  }
  const done = client.prompt([{ type: 'text', text: 'hi' }], null, new AbortController().signal)
  // Keep alive past 120ms via updates at 60ms and 120ms, then go silent and expect idle timeout
  setTimeout(() => client.receive({ method: 'session/update', params: { sessionId: 'local', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } } } }), 60)
  setTimeout(() => client.receive({ method: 'session/update', params: { sessionId: 'local', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } } } }), 120)
  const started = Date.now()
  await assert.rejects(done, /session\/prompt idle timed out/)
  assert.ok(Date.now() - started >= 200, 'idle timer should have been extended by updates')
})

test('resolvePermission autoApprove selects allow option without prompting DSH approval', async () => {
  const approval = { request() { throw new Error('approval service should not be called in autoApprove/deny mode') } }
  const signal = new AbortController().signal
  assert.deepEqual(
    await resolvePermission({
      binding: { label: 'Codex', autoApprove: true }, approval, signal,
      request: { options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }] },
    }),
    { outcome: 'selected', optionId: 'always' },
  )
  assert.deepEqual(
    await resolvePermission({
      binding: { label: 'Codex', autoApprove: true }, approval, signal,
      request: { options: [{ optionId: 'once', kind: 'allow_once' }] },
    }),
    { outcome: 'selected', optionId: 'once' },
  )
  assert.deepEqual(
    await resolvePermission({
      binding: { label: 'Codex', autoApprove: true }, approval, signal,
      request: { options: [{ optionId: 'reject', kind: 'reject_once' }] },
    }),
    { outcome: 'cancelled' },
  )
  assert.deepEqual(
    await resolvePermission({
      binding: { label: 'Codex', autoApprove: true, deny: true }, approval, signal,
      request: { options: [{ optionId: 'always', kind: 'allow_always' }] },
    }),
    { outcome: 'cancelled' },
  )
  // Ask mode still calls approval.request
  let asked = 0
  assert.deepEqual(
    await resolvePermission({
      binding: { label: 'Codex' },
      approval: { async request() { asked++; return 'allowed-once' } },
      signal,
      request: { toolCall: { kind: 'execute', title: 'ls' }, options: [{ optionId: 'once', kind: 'allow_once' }] },
    }),
    { outcome: 'selected', optionId: 'once' },
  )
  assert.equal(asked, 1)
})
