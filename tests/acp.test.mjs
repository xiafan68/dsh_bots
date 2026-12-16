// ACP integration tests: a fake ACP agent stands in for Claude Code / Codex /
// Gemini CLI, and a stub board is used to observe round lifecycle callbacks.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { AcpClient } from '../src/acp/client.mjs'
import { createAcpRuntime } from '../src/acp/runtime.mjs'
import { createBoardBridge } from '../src/acp/bridge.mjs'
import { detectAgents } from '../src/acp/agents.mjs'

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`acp: PASS ${name}`)
  } catch (error) {
    fail += 1
    console.log(`acp: FAIL ${name}`)
    console.log('  ' + (error && error.message ? error.message : error))
  }
}

const dir = await mkdtemp(join(tmpdir(), 'dsh-bots-acp-'))
const task = { id: 'T-0001', title: '假任务', brief: '写点东西', status: 'todo', workspaceId: null }
const bot = {
  id: 'bot-1',
  name: '外部 bot',
  systemPrompt: '你是外部 agent',
  runtime: { kind: 'acp', command: process.execPath, args: [FAKE], label: 'fake-acp' },
}
const finished = []
const store = {
  tasks: new Map([[task.id, { ...task }]]),
  async getTask(id) {
    return this.tasks.get(id) || null
  },
  async updateTask(id, patch) {
    const current = this.tasks.get(id)
    if (!current) return null
    const next = { ...current, ...patch }
    this.tasks.set(id, next)
    return next
  },
  async getBot() {
    return bot
  },
  async addComment() {
    return { id: 'c1' }
  },
  async pendingNotifications() {
    return []
  },
}
const service = {
  listWorkspaces: async () => [{id:'home', path:dir, default:true}],
  async finishRound(taskId, info) {
    finished.push({ taskId, ...info })
    const current = store.tasks.get(taskId)
    if (current) store.tasks.set(taskId, { ...current, status: info.status === 'failed' ? 'blocked' : 'in_review', activeRoundId: null })
    return current
  },
  async workspacePathFor() {
    return null
  },
}

const runtime = createAcpRuntime({ store, service, storageDir: dir })
await runtime.start()

try {
  await check('ACP client 完成握手并自动允许 permission', async () => {
    const client = new AcpClient({ file: process.execPath, args: [FAKE], cwd: dir, label: 'fake' })
    const updates = []
    const permissions = []
    client.on('update', (params) => updates.push(params.update.sessionUpdate))
    client.on('permission', (info) => permissions.push(info))
    try {
      await client.start()
      assert.equal(client.agentInfo.name, 'fake-acp')
      assert.equal(client.agentCapabilities.sessionCapabilities.systemPrompt, true)
      const session = await client.newSession({
        cwd: dir,
        mcpServers: [{ name: 'board', command: process.execPath, args: ['x'], env: [] }],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'persona' }] },
      })
      assert.ok(session.sessionId)
      const response = await client.prompt(session.sessionId, [{ type: 'text', text: '你好' }], { timeoutMs: 20000 })
      assert.equal(response.stopReason, 'end_turn')
      assert.ok(updates.includes('agent_message_chunk'))
      assert.ok(updates.includes('tool_call'))
      assert.ok(updates.includes('tool_call_update'))
      assert.equal(permissions.length, 1)
    } finally {
      await client.stop()
    }
  })

  await check('runtime 任务回合：文本、工具、系统提示与 mcp 注入，结束交回任务板', async () => {
    store.tasks.set(task.id, { ...task, activeRoundId: 'r-1', status: 'in_progress' })
    const started = await runtime.startTaskRun({ task: store.tasks.get(task.id), bot, roundId: 'r-1' })
    assert.equal(started.ok, true)
    const runId = started.run.id
    let run = runtime.getRun(runId)
    for (let i = 0; i < 200 && run && (run.status === 'starting' || run.status === 'running' || run.status === 'queued'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      run = runtime.getRun(runId)
    }
    assert.equal(run.status, 'completed', `run status ${run.status} error=${run.error}`)
    assert.match(run.output, /完成：/)
    assert.ok(run.events.some((event) => event.type === 'tool' && event.toolCallId === 'tc-1'))
    assert.ok(run.events.some((event) => event.type === 'status'))
    assert.equal(finished.length, 1)
    assert.equal(finished[0].status, 'completed')
    assert.equal(store.tasks.get(task.id).status, 'in_review')
  })

  await check('runtime 任务失败会标记 blocked 并通知', async () => {
    finished.length = 0
    store.tasks.set(task.id, { ...task, brief: 'EXPLODE', activeRoundId: 'r-2', status: 'in_progress' })
    const started = await runtime.startTaskRun({ task: store.tasks.get(task.id), bot, roundId: 'r-2' })
    const runId = started.run.id
    let run = runtime.getRun(runId)
    for (let i = 0; i < 200 && run && (run.status === 'starting' || run.status === 'running'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      run = runtime.getRun(runId)
    }
    assert.equal(run.status, 'failed')
    assert.equal(finished.length, 1)
    assert.equal(finished[0].status, 'failed')
    assert.equal(store.tasks.get(task.id).status, 'blocked')
  })

  await check('bridge 凭 token 把 board_task_complete 落到任务板', async () => {
    finished.length = 0
    const bridge = createBoardBridge({ store, service, log: () => {} })
    await bridge.start()
    try {
      const token = bridge.issue({ runId: 'run-x', botId: bot.id, taskId: task.id, label: 'fake bot' })
      const response = await fetch(`${bridge.url()}/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-bots-token': token },
        body: JSON.stringify({ name: 'board_task_complete', args: { task_id: task.id, summary: '做完了', evidence: 'npm test' } }),
      })
      const data = await response.json()
      assert.equal(response.status, 200)
      assert.match(data.text, /已交回/)
      assert.equal(finished.length, 1)
      assert.equal(finished[0].status, 'completed')
      const denied = await fetch(`${bridge.url()}/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-bots-token': 'bogus' },
        body: JSON.stringify({ name: 'board_task_get', args: { task_id: task.id } }),
      })
      assert.equal(denied.status, 401)
    } finally {
      await bridge.close()
    }
  })

  await check('探测结果结构稳定（不依赖本机装了哪些 CLI）', async () => {
    const data = await detectAgents({ includeVersions: false })
    assert.equal(data.ok, true)
    assert.equal(data.agents.length, 20)
    for (const row of data.agents) {
      assert.equal(typeof row.installed, 'boolean')
      assert.equal(typeof row.ready, 'boolean')
      if (row.ready) assert.ok(row.command && row.command.file)
    }
    assert.match(data.summary, /ACP agent|没有发现/)
  })
} finally {
  await runtime.dispose()
  await rm(dir, { recursive: true, force: true })
  console.log(`acp: ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}