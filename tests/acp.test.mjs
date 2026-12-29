import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createAcpRuntime } from '../src/acp/runtime.mjs'
import { createBoardBridge } from '../src/acp/bridge.mjs'
import { detectAgents, launchFor } from '../src/acp/agents.mjs'
import { normalizeRuntime } from '../src/store.mjs'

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
  await check('缺少驱动时拒绝创建会话', async () => {
    await assert.rejects(runtime.openPrivate(bot, {}), /dsh-agent-acp/)
  })

  await check('bridge 凭 token 把 board_task_complete 落到任务板', async () => {
    finished.length = 0
    const bridge = createBoardBridge({ store, service, log: () => {} })
    await bridge.start()
    try {
      await store.updateTask(task.id, {sessionId:'run-x',activeRoundId:'current'})
      const stale = await bridge.handleTool('board_task_block', {reason:'过期'}, {taskId:task.id,roundId:'prior',runId:'run-x'})
      assert.ok(stale.isError)
      assert.equal(finished.length, 0)
      const token = bridge.issue({ runId: 'run-x', roundId:'current', botId: bot.id, taskId: task.id, label: 'fake bot' })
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
    for (const id of ['codex', 'claude', 'codex-native', 'claude-native']) {
      assert.equal(data.agents.filter(row => row.id === id).length, 1)
    }
    for (const row of data.agents) {
      assert.equal(typeof row.installed, 'boolean')
      assert.equal(typeof row.ready, 'boolean')
      if (row.ready && row.id !== 'claude-native') assert.ok(row.command && row.command.file)
    }
    assert.match(data.summary, /外部 agent|没有发现/)
  })

  await check('approval=auto 透传引擎免确认启动参数且保留 normalizeRuntime 校验', async () => {
    assert.equal(normalizeRuntime({ kind: 'acp', agentId: 'codex', approval: 'auto' }).approval, 'auto')
    assert.equal(normalizeRuntime({ kind: 'acp', agentId: 'codex', approval: 'never' }).approval, 'never')
    assert.equal(normalizeRuntime({ kind: 'acp', agentId: 'codex', approval: 'other' }).approval, 'ask')
    const detected = {
      agents: [
        { id: 'codex', label: 'Codex CLI', ready: true, command: { file: 'node', args: ['npx-cli.js', 'codex-acp'], shell: false } },
        { id: 'antigravity', label: 'Antigravity', ready: true, command: { file: 'agy', args: ['acp'], shell: false } },
      ],
    }
    const codexAuto = await launchFor({ kind: 'acp', agentId: 'codex', approval: 'auto' }, { detected })
    assert.equal(codexAuto.env.INITIAL_AGENT_MODE, 'agent-full-access')
    const codexAsk = await launchFor({ kind: 'acp', agentId: 'codex', approval: 'ask' }, { detected })
    assert.equal(codexAsk.env, undefined)
    const agyAuto = await launchFor({ kind: 'acp', agentId: 'antigravity', approval: 'auto' }, { detected })
    assert.deepEqual(agyAuto.args, ['acp', '--dangerously-skip-permissions'])
    // Ensure cached command args were not mutated
    assert.deepEqual(detected.agents[1].command.args, ['acp'])
  })
} finally {
  await runtime.dispose()
  await rm(dir, { recursive: true, force: true })
  console.log(`acp: ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}
