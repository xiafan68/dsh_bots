import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { NativeConnection, nativeHistory } from '../src/acp/native.mjs'
import { launchFor } from '../src/acp/agents.mjs'

const cwd = import.meta.dirname
const parts = text => [{ type: 'text', text }]
const server = { name: 'board', command: 'node', args: [], env: [{ name: 'TEST', value: 'test' }] }

test('native launch bypasses npx and preserves the old ACP choices', async () => {
  for (const id of ['codex-native', 'claude-native']) {
    const detected = { agents: [{ id, ready: true, command: id === 'codex-native' ?
      { file: 'codex', args: ['app-server', '--listen', 'stdio://'] } : undefined }] }
    const launch = await launchFor({ kind: 'acp', agentId: id, approval: 'auto', effort: 'high' }, { detected })
    assert.equal(launch.native, id)
    assert.equal(launch.env, undefined)
    assert.equal(launch.effort, 'high')
  }
})

async function codex(t, input, existingId) {
  const ids = [], output = [], ready = Promise.withResolvers()
  const client = new NativeConnection({ native: 'codex-native', cwd, persona: 'persona', effort: 'high',
    mcpServers: [server], timeout: 5000, file: process.execPath, args: [join(cwd, 'fixtures/fake-codex-native.mjs')],
    saveNativeId: id => ids.push(id) })
  t.after(() => client.close())
  await client.open(cwd, existingId)
  const controller = new AbortController()
  const result = client.prompt(parts(input), undefined, controller.signal, {
    messageId: 'message',
    update(event) { output.push(event.content.text); ready.resolve() },
    permission: async () => ({ outcome: 'selected', optionId: 'once' }),
  })
  await Promise.race([ready.promise, result])
  return { client, output, ids, result, controller }
}

test('Codex filters replay and stale deltas and steers the active turn', async t => {
  const { client, output, ids, result } = await codex(t, 'run')
  assert.equal(client.canSteer, true)
  await client.steer(parts('change'), 'second')
  assert.equal((await result).stopReason, 'end_turn')
  assert.deepEqual(ids, ['native-thread'])
  assert.deepEqual(output, ['early', 'change'])
  assert.equal(client.canSteer, false)
})

test('Codex resumes without replacing the binding and answers early approval requests', async t => {
  const { output, ids, result } = await codex(t, 'approve', 'native-thread')
  await result
  assert.deepEqual(output, ['early', 'accept'])
  assert.deepEqual(ids, [])
})

test('Codex interruption suppresses late output and never resends', async t => {
  const { output, controller, result } = await codex(t, 'wait')
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.deepEqual(output, ['early'])
})

test('Claude SDK binds once, resumes, forwards permissions and omits hidden and duplicate text', async () => {
  const ids = [], output = [], requests = []
  const sdk = { query({ options, prompt }) {
    requests.push(options)
    return { close() {}, async *[Symbol.asyncIterator]() {
      const { value } = await prompt.next()
      assert.deepEqual(value.message.content, parts('hello'))
      const session_id = options.resume || options.sessionId
      yield { type: 'system', subtype: 'init', session_id }
      assert.equal((await options.canUseTool('Bash', {}, {})).behavior, 'deny')
      yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'once' } } }
      yield { type: 'assistant', message: { content: [...parts('once'), { type: 'thinking', thinking: 'hidden' }] } }
      yield { type: 'result', subtype: 'success', session_id, result: 'once' }
    } }
  } }
  const client = new NativeConnection({ cwd, native: 'claude-native', persona: 'role', mcpServers: [server],
    saveNativeId: id => ids.push(id) }, sdk)
  await client.open(cwd)
  for (let i = 0; i < 2; i++) await client.prompt(parts('hello'), null, new AbortController().signal, {
    update: event => output.push(event.content.text), permission: () => ({ outcome: 'cancelled' }),
  })
  assert.equal(ids.length, 1)
  assert.equal(requests[0].sessionId, ids[0])
  assert.equal(requests[1].resume, ids[0])
  assert.equal(requests[1].mcpServers.board.env.TEST, 'test')
  assert.equal(requests[1].systemPrompt.append, 'role')
  assert.deepEqual(output, ['once', 'once'])
  client.close()
})

test('Claude interrupt releases the query and suppresses delayed events', async () => {
  const controller = new AbortController()
  let interrupted = 0
  const sdk = { query: () => ({
    async interrupt() { interrupted++ }, close() {},
    async *[Symbol.asyncIterator]() {
      controller.abort()
      yield { type: 'assistant', message: { content: parts('late') } }
    },
  }) }
  const client = new NativeConnection({ cwd, native: 'claude-native' }, sdk)
  await client.open(cwd)
  await assert.rejects(client.prompt(parts('stop'), null, controller.signal, { update: assert.fail }), { name: 'AbortError' })
  assert.equal(interrupted, 1)
  assert.ok(client.closed)
})

test('history is workspace-scoped, text only, and forks with a distinct native id', async () => {
  const launch = { cwd, native: 'claude-native' }
  const sdk = {
    listSessions: async () => [{ sessionId: 'one', cwd }, { sessionId: 'two', cwd: join(cwd, 'other') }],
    getSessionMessages: async () => [
      { type: 'assistant', message: { content: [...parts('answer'), { type: 'thinking', thinking: 'secret' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'internal' }] } },
    ],
    forkSession: async () => ({ sessionId: 'branch' }),
  }
  assert.equal((await nativeHistory(launch, 'list', null, sdk)).sessions.length, 1)
  await assert.rejects(nativeHistory(launch, 'fork', 'two', sdk), /工作区/)
  assert.deepEqual((await nativeHistory(launch, 'preview', 'one', sdk)).messages, [{ role: 'assistant', text: 'answer' }])
  assert.equal((await nativeHistory(launch, 'fork', 'one', sdk)).externalId, 'branch')
  sdk.forkSession = async () => ({ sessionId: 'one' })
  await assert.rejects(nativeHistory(launch, 'fork', 'one', sdk), /独立分支/)
})
