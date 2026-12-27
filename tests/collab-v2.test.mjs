import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { BotsStore } from '../src/store.mjs'
import { createMemoryStore } from '../src/memory.mjs'
import { inspectRepo, ensureTaskWorktree, worktreeStatus, mergeTaskWorktree, removeTaskWorktree } from '../src/worktree.mjs'
import { createRoomService, extractMentionedBotIds, roomWindow } from '../src/rooms.mjs'
import { createService } from '../src/service.mjs'
import { createApi, ROUTE_PREFIX } from '../src/bff.mjs'
import { registerTools } from '../src/tools.mjs'
import { createBoardBridge } from '../src/acp/bridge.mjs'

const execFileAsync = promisify(execFile)

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return String(stdout || '').trim()
}

async function makeTempDir(prefix = 'dsh-bots-v2-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function waitFor(predicate, { timeout = 3000, step = 15 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, step))
  }
  throw new Error('waitFor timed out')
}

// ---------------------------------------------------------------------------
// Phase 1: Real-time SSE, Human Identity & Responsibility Separation
// ---------------------------------------------------------------------------
test('Phase 1: 成员身份识别、任务分工字段与实时 SSE 推送', async () => {
  const dir = await makeTempDir('dsh-v2-p1-')
  let server
  let api
  try {
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const service = {
      async state() {
        return {
          bots: await store.listBots(),
          tasks: await store.listTasks(),
          members: await store.listMembers(),
          rooms: await store.listRooms(),
          workspaces: [],
          bindings: [],
          acpRuns: [],
        }
      },
      async workspacePathFor() { return null },
      debug() { return [] },
    }
    api = createApi({ ctx: {}, store, service, memory, log: () => {} })
    server = http.createServer((req, res) => api.handler(req, res))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}${ROUTE_PREFIX}`

    // Connect SSE client and verify hello + debounced state + custom room.message event
    const events = []
    const sseReq = http.get(`${base}/events`, {
      headers: {
        'x-dsh-user-id': 'alice',
        'x-dsh-user-name': encodeURIComponent('爱丽丝'),
      },
    })
    const sseRes = await new Promise((resolve, reject) => {
      sseReq.once('response', resolve)
      sseReq.once('error', reject)
    })
    let buf = ''
    sseRes.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let sep
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        if (!block.trim() || block.startsWith(':')) continue
        const ev = { event: 'message', data: null }
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) ev.event = line.slice(6).trim()
          if (line.startsWith('data:')) {
            try { ev.data = JSON.parse(line.slice(5).trim()) } catch { ev.data = line.slice(5).trim() }
          }
        }
        events.push(ev)
      }
    })

    await waitFor(() => events.some((e) => e.event === 'hello'))
    const hello = events.find((e) => e.event === 'hello')
    assert.equal(hello.data.me.id, 'alice')
    assert.equal(hello.data.me.name, '爱丽丝')
    assert.equal(hello.data.me.source, 'gateway')

    // Create task as Bob (via local member headers), assigning reviewer to Alice
    const createRes = await fetch(`${base}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-bots-member-id': 'bob',
        'x-dsh-bots-member-name': encodeURIComponent('鲍勃'),
      },
      body: JSON.stringify({
        title: '多人协同验收测试',
        brief: '验证发起人、验收人和评论署名',
        reviewer: { kind: 'human', id: 'alice', name: '爱丽丝' },
      }),
    })
    assert.equal(createRes.status, 200)
    const { task } = await createRes.json()
    assert.equal(task.createdBy.id, 'bob')
    assert.equal(task.createdBy.name, '鲍勃')
    assert.equal(task.reviewer.id, 'alice')
    assert.equal(task.reviewer.name, '爱丽丝')

    // Comment as Alice -> comment carries authorId & authorName
    const commentRes = await fetch(`${base}/tasks/${task.id}/comment`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-user-id': 'alice',
        'x-dsh-user-name': encodeURIComponent('爱丽丝'),
      },
      body: JSON.stringify({ author: 'human', text: '我来验收这个改动' }),
    })
    assert.equal(commentRes.status, 200)
    const { comment } = await commentRes.json()
    assert.equal(comment.authorId, 'alice')
    assert.equal(comment.authorName, '爱丽丝')

    // SSE should have received debounced `state` event
    await waitFor(() => events.some((e) => e.event === 'state'))

    // Do not lose a priority update behind a normal state event in the same batch.
    await store.updateTask(task.id, { priority:'urgent' })
    await waitFor(() => events.some(e => e.event === 'state' && e.data?.refreshTaskControls))

    // Custom emit works over SSE
    api.emit('room.message', { roomId: 'room-0001', message: { id: 'm1', text: 'hi' } })
    await waitFor(() => events.some((e) => e.event === 'room.message' && e.data?.roomId === 'room-0001'))

    // Members list recorded both actors
    const membersRes = await fetch(`${base}/members`)
    const membersData = await membersRes.json()
    assert.ok(membersData.members.some((m) => m.id === 'bob' && m.name === '鲍勃'))
    assert.ok(membersData.members.some((m) => m.id === 'alice' && m.name === '爱丽丝'))

    sseReq.destroy()
  } finally {
    api?.dispose()
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase 2: 3-Tier Memory (Workspace + Bot) & Full Task History Tools (Native + ACP)
// ---------------------------------------------------------------------------
test('Phase 2: 三层记忆读写隔离与原生/ACP 完整任务历史工具', async () => {
  const dir = await makeTempDir('dsh-v2-p2-')
  let bridge
  try {
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })

    // 1. Workspace public memory & Bot private memory CRUD + traversal protection
    const wsEntry = await memory.writeWorkspace('ws-app', {
      id: 'architecture',
      title: '架构约定',
      content: '全部 HTTP 接口必须返回 JSON，数据库迁移放在 migrations/ 目录。',
      tags: ['architecture', 'backend'],
      updatedBy: '爱丽丝',
    })
    assert.equal(wsEntry.id, 'architecture')
    assert.equal((await memory.listWorkspace('ws-app')).length, 1)
    const readWs = await memory.readWorkspace('ws-app', 'architecture')
    assert.match(readWs.content, /migrations\//)

    await memory.writeBot('bot-a', { id: 'style', title: '我的代码习惯', content: '优先写表驱动单测。', tags: ['test'] })
    await memory.writeBot('bot-b', { id: 'secret', title: 'B 的经验', content: '只属于 B 的笔记。' })
    assert.equal((await memory.listBot('bot-a')).length, 1)
    assert.equal(await memory.readBot('bot-a', 'secret'), null)

    await assert.rejects(() => memory.writeWorkspace('../escape', { title: 'x', content: 'y' }), /无效/)
    await assert.rejects(() => memory.writeBot('bot-a', { id: '../escape', title: 'x', content: 'y' }), /无效/)

    const wsPrompt = await memory.workspacePrompt('ws-app')
    assert.match(wsPrompt, /工作区公共记忆索引/)
    assert.match(wsPrompt, /architecture/)
    const botPrompt = await memory.botPrompt('bot-a')
    assert.match(botPrompt, /你的专属长期记忆索引/)
    assert.match(botPrompt, /style/)

    // 2. Seed tasks with > 10 comments, rounds, worktree metadata, and source room messages
    const botA = await store.createBot({ name: '后端 Bot', systemPrompt: '后端专家' })
    const t1 = await store.createTask({
      title: '重构鉴权中间件',
      brief: '将 JWT 校验移至网关层',
      workspaceId: 'ws-app',
      assignee: { kind: 'bot', id: botA.id },
      worktree: { enabled: true, branch: 'dsh-task/T-0001', baseBranch: 'main', path: '/tmp/wt/T-0001' },
    })
    for (let i = 1; i <= 12; i += 1) {
      await store.addComment(t1.id, 'human', `历史讨论第 ${i} 条：确认 token 刷新逻辑`, { id: 'alice', name: '爱丽丝' })
    }
    const r1 = await store.startRound({ taskId: t1.id, botId: botA.id, sessionId: 'sess-old' })
    await store.finishRound(t1.id, { status: 'completed', result: '已完成中间件盘点并输出方案', expectedRoundId: r1.id })

    const t2 = await store.createTask({
      title: '修复订单导出超时',
      brief: '超过 10 万行时改用流式 CSV 导出',
      workspaceId: 'ws-app',
    })

    const rooms = createRoomService({
      store,
      memory,
      storageDir: dir,
      service: { async workspaceInfo() { return null }, async workspacePathFor() { return null } },
      runTurn: async () => ({ text: '' }),
    })
    const room = await store.createRoom({ title: '鉴权方案评审', workspaceId: 'ws-app', botIds: [botA.id] })
    const m1 = await rooms.appendMessage(room.id, { sender: { kind: 'human', id: 'alice', name: '爱丽丝' }, text: '鉴权必须支持无感续期' })
    await store.updateTask(t1.id, { sourceRoomId: room.id, sourceMessageIds: [m1.id] })

    // 3. Test Native DSH tools (src/tools.mjs) as a worker bot
    const registered = new Map()
    const fakeCtx = {
      get(name) {
        if (name === 'tools') {
          return {
            register(def) {
              registered.set(def.name, def)
              return () => registered.delete(def.name)
            },
          }
        }
        return null
      },
    }
    await store.bindSession({ sessionId: 'sess-worker', botId: botA.id, kind: 'task', taskId: t2.id, workspaceId: 'ws-app' })
    const fakeService = {
      memory,
      rooms: () => rooms,
      async roleOfSession(sessionId) { return sessionId === 'sess-worker' ? 'worker' : 'orchestrator' },
      async botForSession(sessionId) { return sessionId === 'sess-worker' ? botA : null },
    }
    registerTools({ ctx: fakeCtx, store, service: fakeService, log: () => {} })

    const execCtx = { agent: { sessionId: 'sess-worker' } }
    // Worker can list & search tasks across workspace
    const searchRes = await registered.get('task_search').execute({ query: 'token 刷新' }, execCtx)
    assert.match(searchRes, new RegExp(t1.id))

    // Worker can read FULL history of another task (all 12 comments, rounds, worktree, source room excerpt)
    const detail = await registered.get('task_get').execute({ task_id: t1.id, comment_limit: 50 }, execCtx)
    assert.match(detail, /历史讨论第 1 条/)
    assert.match(detail, /历史讨论第 12 条/)
    assert.match(detail, /已完成中间件盘点并输出方案/)
    assert.match(detail, /dsh-task\/T-0001/)
    assert.match(detail, /鉴权必须支持无感续期/)

    // Worker can read/write workspace & own bot memory
    const wsRead = await registered.get('workspace_memory_read').execute({ id: 'architecture' }, execCtx)
    assert.match(wsRead, /migrations\//)
    await registered.get('bot_memory_write').execute({ id: 'jwt-note', title: 'JWT 踩坑', content: '注意时钟偏差 30s。' }, execCtx)
    const botList = await registered.get('bot_memory_list').execute({}, execCtx)
    assert.match(botList, /jwt-note/)

    // Worker can read room messages
    const roomRead = await registered.get('room_read').execute({ room_id: room.id }, execCtx)
    assert.match(roomRead, /无感续期/)

    // 4. Test ACP Bridge (src/acp/bridge.mjs) symmetric read/memory/room tools + cross-task write guard
    bridge = createBoardBridge({ store, service: fakeService, log: () => {} })
    const bridgeUrl = await bridge.start()
    const token = bridge.issue({
      runId: 'acp-run-1',
      botId: botA.id,
      taskId: t2.id,
      workspaceId: 'ws-app',
      label: botA.name,
    })
    async function callBridge(name, args = {}) {
      const res = await fetch(`${bridgeUrl}/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-bots-token': token },
        body: JSON.stringify({ name, args }),
      })
      return res.json()
    }

    // ACP bot on t2 CAN read t1 full history & search & read/write memory
    const acpGet = await callBridge('board_task_get', { task_id: t1.id })
    assert.ok(!acpGet.isError)
    assert.match(acpGet.text, /历史讨论第 12 条/)
    assert.match(acpGet.text, /无感续期/)

    const acpSearch = await callBridge('board_task_search', { query: '流式 CSV' })
    assert.match(acpSearch.text, new RegExp(t2.id))

    const acpMem = await callBridge('workspace_memory_read', { id: 'architecture' })
    assert.match(acpMem.text, /migrations\//)

    const acpBotMem = await callBridge('bot_memory_read', { id: 'jwt-note' })
    assert.match(acpBotMem.text, /时钟偏差 30s/)
    await registered.get('workspace_memory_write').execute({
      id:'auth',title:'验证',content:'回归测试',topic:'测试/登录',relations:['MODULE:认证'],
    },execCtx)
    const created = await callBridge('workspace_memory_write',{
      id:'client',title:'客户端',content:'登录',relations:['DEPENDS_ON:认证'],
    })
    assert.match(created.text,/client/)
    assert.match((await callBridge('workspace_memory_list',{related_to:'auth'})).text,/client/)
    assert.match(await registered.get('workspace_memory_list').execute({related_to:'client'},execCtx),/auth/)
    await registered.get('task_memory').execute({action:'write',id:'review',title:'验收',content:'验证通过'},execCtx)
    assert.match((await callBridge('task_memory',{action:'read',id:'review'})).text,/验证通过/)

    // ACP bot on t2 CANNOT comment/complete/block t1 (write isolation preserved)
    const acpForbidden = await callBridge('board_task_comment', { task_id: t1.id, text: '越权评论' })
    assert.equal(acpForbidden.isError, true)
    assert.match(acpForbidden.text, /只属于任务/)
  } finally {
    await bridge?.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase 3: Pure Git Worktree Concurrency Isolation
// ---------------------------------------------------------------------------
test('Phase 3: 纯 Git Worktree 创建、状态查询、干净合并、冲突回滚与清理', async () => {
  const dir = await makeTempDir('dsh-v2-p3-')
  const repoDir = join(dir, 'repo')
  const storageDir = join(dir, 'storage')
  try {
    await execFileAsync('git', ['init', '-b', 'main', repoDir], { windowsHide: true })
    await git(repoDir, 'config', 'user.email', 'test@dsh.local')
    await git(repoDir, 'config', 'user.name', 'DSH Test')
    await writeFile(join(repoDir, 'README.md'), 'hello\n', 'utf8')
    await git(repoDir, 'add', 'README.md')
    await git(repoDir, 'commit', '-m', 'init')

    const info = await inspectRepo(repoDir)
    assert.equal(info.isGit, true)
    assert.equal(info.branch, 'main')

    // Task 1 worktree: create, edit & commit, inspect status, merge & clean
    const wt1 = await ensureTaskWorktree({ repoPath: repoDir, workspaceId: 'ws-1', taskId: 'T-0001', storageDir })
    assert.equal(wt1.reused, false)
    assert.equal(wt1.branch, 'dsh-task/T-0001')

    // Reusing existing worktree returns reused: true
    const wt1Again = await ensureTaskWorktree({ repoPath: repoDir, workspaceId: 'ws-1', taskId: 'T-0001', storageDir })
    assert.equal(wt1Again.reused, true)
    assert.equal(wt1Again.path, wt1.path)

    // Uncommitted change blocks merge safely
    await writeFile(join(wt1.path, 'feature.txt'), 'feat 1\n', 'utf8')
    const stDirty = await worktreeStatus({ repoPath: repoDir, worktreePath: wt1.path, branch: wt1.branch, baseBranch: 'main' })
    assert.equal(stDirty.dirtyFiles, 1)
    await assert.rejects(
      () => mergeTaskWorktree({ repoPath: repoDir, worktreePath: wt1.path, branch: wt1.branch, baseBranch: 'main' }),
      /未提交改动/,
    )

    // Commit in worktree -> aheadCount = 1 -> merge & remove cleanly
    await git(wt1.path, 'add', 'feature.txt')
    await git(wt1.path, 'commit', '-m', 'add feature 1')
    const stClean = await worktreeStatus({ repoPath: repoDir, worktreePath: wt1.path, branch: wt1.branch, baseBranch: 'main' })
    assert.equal(stClean.dirtyFiles, 0)
    assert.equal(stClean.aheadCount, 1)
    assert.match(stClean.diffStat, /feature\.txt/)

    const merged = await mergeTaskWorktree({ repoPath: repoDir, worktreePath: wt1.path, branch: wt1.branch, baseBranch: 'main', removeAfter: true })
    assert.equal(merged.ok, true)
    assert.equal(merged.removed, true)
    assert.equal((await readFile(join(repoDir, 'feature.txt'), 'utf8')).trim(), 'feat 1')

    // Task 2 worktree: conflicting edit -> merge aborts cleanly leaving main unharmed
    const wt2 = await ensureTaskWorktree({ repoPath: repoDir, workspaceId: 'ws-1', taskId: 'T-0002', storageDir })
    await writeFile(join(wt2.path, 'README.md'), 'from task 2\n', 'utf8')
    await git(wt2.path, 'add', 'README.md')
    await git(wt2.path, 'commit', '-m', 'task 2 readme')

    await writeFile(join(repoDir, 'README.md'), 'from main\n', 'utf8')
    await git(repoDir, 'add', 'README.md')
    await git(repoDir, 'commit', '-m', 'main readme')

    await assert.rejects(
      () => mergeTaskWorktree({ repoPath: repoDir, worktreePath: wt2.path, branch: wt2.branch, baseBranch: 'main' }),
      /冲突（已回滚）/,
    )
    // Main repo should be clean after abort
    assert.equal(await git(repoDir, 'status', '--porcelain'), '')

    // Remove worktree + branch
    const removed = await removeTaskWorktree({ repoPath: repoDir, worktreePath: wt2.path, branch: wt2.branch, deleteBranch: true, force: true })
    assert.equal(removed.ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase 4: Group Chat Rooms (Dual-layer JSONL + Delta Sync + Sequential/Parallel + maxHops + Task/Memory Loop)
// ---------------------------------------------------------------------------
test('Phase 4: 群聊双层架构、@Bot 顺序/并行调度、接力熔断与任务/记忆闭环', async () => {
  const dir = await makeTempDir('dsh-v2-p4-')
  try {
    const store = new BotsStore({ dir })
    const memory = createMemoryStore({ dir: join(dir, 'memory') })
    const botA = await store.createBot({ name: '架构师', icon: 'compass', systemPrompt: '负责架构评审' })
    const botB = await store.createBot({ name: '开发', icon: 'hammer', systemPrompt: '负责落地实现' })

    // Unit check mention parser (wire + plain + dedup + order)
    assert.deepEqual(
      extractMentionedBotIds(`请 @[开发](dsh-bot:${botB.id}|dsh) 和 @架构师 一起看`, [], [botA, botB]),
      [botB.id, botA.id],
    )

    const emitted = []
    const calls = []
    let turnBehavior = async ({ room, bot, messages, hop }) => {
      calls.push({ roomId: room.id, botId: bot.id, deltaSeqs: messages.map((m) => m.seq), hop })
      return { sessionId: `sess-${room.id}-${bot.id}`, text: `${bot.name} 已收到 ${messages.length} 条增量消息。` }
    }

    const rooms = createRoomService({
      store,
      memory,
      storageDir: dir,
      emit: (event, data) => emitted.push({ event, data }),
      service: {
        async listWorkspaces() { return [{ id: 'ws-app', title: '主项目', path: '/repo/app' }] },
        async cancelSession() { return true },
      },
      runTurn: (ctx) => turnBehavior(ctx),
    })

    const room = await store.createRoom({
      title: '支付改造群',
      workspaceId: 'ws-app',
      botIds: [botA.id, botB.id],
      dispatchMode: 'sequential',
      maxHops: 2,
    })

    // 1. Human message without @Bot does NOT trigger any Bot
    const plain = await rooms.postUserMessage(room.id, {
      sender: { kind: 'human', id: 'alice', name: '爱丽丝' },
      text: '大家下午好，我们先对齐一下需求边界',
    })
    assert.deepEqual(plain.triggeredBotIds, [])
    assert.equal(calls.length, 0)

    // 2. @BotA @BotB in sequential mode:
    //    BotA sees seq #1, #2 -> replies (#3)
    //    BotB sees seq #1, #2, #3 (including BotA's reply!) -> replies (#4)
    const seqPost = await rooms.postUserMessage(room.id, {
      sender: { kind: 'human', id: 'bob', name: '鲍勃' },
      text: `请 @[架构师](dsh-bot:${botA.id}|dsh) 和 @[开发](dsh-bot:${botB.id}|dsh) 评估一下方案`,
    })
    assert.deepEqual(seqPost.triggeredBotIds, [botA.id, botB.id])
    await waitFor(async () => (await rooms.listMessages(room.id)).length === 4)

    assert.deepEqual(calls[0].deltaSeqs, [1, 2])
    assert.deepEqual(calls[1].deltaSeqs, [1, 2, 3])
    const msgs4 = await rooms.listMessages(room.id)
    assert.equal(msgs4[2].sender.id, botA.id)
    assert.equal(msgs4[2].backingSessionId, `sess-${room.id}-${botA.id}`)
    assert.equal(msgs4[3].sender.id, botB.id)

    // 3. Subsequent @BotA only receives NEW delta (seq #4 and #5), NOT #1..#3!
    await rooms.postUserMessage(room.id, {
      sender: { kind: 'human', id: 'alice', name: '爱丽丝' },
      text: '@架构师 补充一下容灾方案',
    })
    await waitFor(async () => (await rooms.listMessages(room.id)).length === 6)
    assert.deepEqual(calls[2].deltaSeqs, [4, 5])

    // 4. Bot-to-bot @ relay with maxHops = 2 circuit breaker (no infinite ping-pong, no self-loop)
    calls.length = 0
    turnBehavior = async ({ room: r, bot, messages, hop }) => {
      calls.push({ botId: bot.id, hop, deltaSeqs: messages.map((m) => m.seq) })
      const other = bot.id === botA.id ? botB : botA
      // Try mentioning both self and other — self must be ignored, relay stops at maxHops (2)
      return {
        sessionId: `sess-${r.id}-${bot.id}`,
        text: `hop=${hop} 请 @[${bot.name}](dsh-bot:${bot.id}|dsh) @[${other.name}](dsh-bot:${other.id}|dsh) 继续`,
      }
    }
    await rooms.postUserMessage(room.id, {
      sender: { kind: 'human', id: 'alice', name: '爱丽丝' },
      text: '@架构师 开始接力测试',
    })
    await waitFor(async () => {
      const list = await rooms.listMessages(room.id)
      return list.some((m) => m.sender.kind === 'system' && m.text.includes('接力上限'))
    })
    // hop 1 (A) -> hop 2 (B) -> hits maxHops=2 limit and stops before hop 3 (A)
    assert.deepEqual(calls.map((c) => [c.botId, c.hop]), [
      [botA.id, 1],
      [botB.id, 2],
    ])

    // 5. Parallel mode dispatches both bots concurrently
    await store.updateRoom(room.id, { dispatchMode: 'parallel' })
    const active = new Set()
    let maxConcurrent = 0
    turnBehavior = async ({ room: r, bot }) => {
      active.add(bot.id)
      maxConcurrent = Math.max(maxConcurrent, active.size)
      await new Promise((res) => setTimeout(res, 40))
      active.delete(bot.id)
      return { sessionId: `sess-${r.id}-${bot.id}`, text: `并行回复来自 ${bot.name}` }
    }
    const beforeCount = (await rooms.listMessages(room.id)).length
    await rooms.postUserMessage(room.id, {
      sender: { kind: 'human', id: 'alice', name: '爱丽丝' },
      text: '@架构师 @开发 各自独立给出意见',
    })
    await waitFor(async () => (await rooms.listMessages(room.id)).length >= beforeCount + 3)
    assert.equal(maxConcurrent, 2)

    // 6. Reset bot clears backing session and rewinds cursor (keeps recent 10 msgs warmup window)
    const resetRes = await rooms.resetBot(room.id, botA.id)
    assert.equal(resetRes.ok, true)
    const afterReset = await store.getRoom(room.id)
    assert.equal(afterReset.botCursors[botA.id].sessionId, null)
    assert.equal(afterReset.botCursors[botA.id].lastSyncedSeq, resetRes.rewindSeq)

    // 7. Room -> Task conversion + TaskCard backflow + Task -> Room reuse + Message -> Workspace Memory
    const allMsgs = await rooms.listMessages(room.id)
    const targetMsg = allMsgs.find((m) => m.sender.id === botA.id)
    const createdTask = await rooms.createTaskFromMessages(room.id, {
      messageIds: [targetMsg.id],
      title: '落地支付熔断改造',
      assignee: { kind: 'bot', id: botB.id },
      actor: { kind: 'human', id: 'alice', name: '爱丽丝' },
    })
    assert.equal(createdTask.sourceRoomId, room.id)
    assert.deepEqual(createdTask.sourceMessageIds, [targetMsg.id])

    // Task status card was posted back to the room
    const withCard = await rooms.listMessages(room.id)
    assert.ok(withCard.some((m) => m.taskCard && m.taskCard.taskId === createdTask.id))

    // createRoomFromTask on a task with sourceRoomId reuses that room instead of duplicating
    const reuseRoom = await rooms.createRoomFromTask(createdTask.id, { kind: 'human', id: 'bob', name: '鲍勃' })
    assert.equal(reuseRoom.created, false)
    assert.equal(reuseRoom.room.id, room.id)

    // Standalone task -> createRoomFromTask creates a dedicated linked room
    const standalone = await store.createTask({ title: '排查内存泄漏', workspaceId: 'ws-app', assignee: { kind: 'bot', id: botB.id } })
    const spawned = await rooms.createRoomFromTask(standalone.id, { kind: 'human', id: 'bob', name: '鲍勃' })
    assert.equal(spawned.created, true)
    assert.equal(spawned.room.taskId, standalone.id)
    assert.equal((await store.getTask(standalone.id)).sourceRoomId, spawned.room.id)

    // Promote room message -> Workspace public memory
    const mem = await rooms.saveMessageToWorkspaceMemory(room.id, targetMsg.id, {
      title: '支付改造群结论',
      actor: { kind: 'human', id: 'alice', name: '爱丽丝' },
    })
    assert.equal(mem.title, '支付改造群结论')
    const savedMem = await memory.readWorkspace('ws-app', mem.id)
    assert.match(savedMem.content, new RegExp(room.title))

    // SSE events were emitted for room messages & status transitions
    assert.ok(emitted.some((e) => e.event === 'room.message'))
    assert.ok(emitted.some((e) => e.event === 'room.status'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Regression: Native DSH multi-step tool-calling room turn (session/event + agent/status + snapshotEvents)
// ---------------------------------------------------------------------------
test('Phase 4 回归: 原生 DSH 多步工具调用群聊轮次等待 turn/end 并提取 snapshotEvents 最终回复', async () => {
  const dir = await makeTempDir('dsh-v2-native-turn-')
  try {
    const store = new BotsStore({ dir })
    const listeners = new Map()
    const emitHost = (name, ...args) => {
      for (const fn of listeners.get(name) || []) fn(...args)
    }

    const sessionId = 'session-native-room-1'
    const logEvents = []
    // DSH 0.3 session exposes snapshotEvents(), NOT a plain `.events` array
    const session = {
      id: sessionId,
      snapshotEvents: () => Object.freeze([...logEvents]),
    }
    const agent = { id: sessionId, session, status: 'idle', ctx: { get: () => null } }

    const fakeCtx = {
      on(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name).add(fn)
        return () => listeners.get(name)?.delete(fn)
      },
      get(name) {
        if (name === 'agents') return { get: (id) => (id === sessionId ? agent : null), list: () => [agent] }
        if (name === 'sessionController') {
          return {
            // Simulate a controller.state() shape that does NOT return `{ running: true }`
            async state() { return {} },
            async prompt({ sessionId: sid }) {
              assert.equal(sid, sessionId)
              setTimeout(() => {
                agent.status = 'running'
                emitHost('agent/status', { agent, status: 'running' })
                const e1 = { type: 'turn/start', data: { turn: 1 } }
                logEvents.push(e1)
                emitHost('session/event', session, e1)
              }, 20)
              setTimeout(() => {
                const e2 = { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '我先查一下任务列表…' }] } } }
                logEvents.push(e2)
                emitHost('session/event', session, e2)
                const e3 = { type: 'tool/call', data: { name: 'task_list', callId: 'c1' } }
                logEvents.push(e3)
                emitHost('session/event', session, e3)
              }, 50)
              setTimeout(() => {
                const e4 = { type: 'tool/result', data: { message: { callId: 'c1' } } }
                logEvents.push(e4)
                emitHost('session/event', session, e4)
                const e5 = {
                  type: 'assistant/message',
                  data: {
                    turn: 1,
                    message: {
                      content: [{ type: 'text', text: '目前还有 T-0052 未完成。' }],
                    },
                  },
                }
                logEvents.push(e5)
                emitHost('session/event', session, e5)
                const e6 = { type: 'turn/end', data: { turn: 1, reason: { kind: 'finished' } } }
                logEvents.push(e6)
                emitHost('session/event', session, e6)
                agent.status = 'idle'
                emitHost('agent/status', { agent, status: 'idle' })
              }, 110)
            },
          }
        }
        return null
      },
    }

    const service = createService({ ctx: fakeCtx, store, log: () => {}, storageDir: dir })
    const progress = []
    const result = await service.runRoomBotTurn(sessionId, '还有什么任务没有完成', undefined, (p) => progress.push(p))
    assert.equal(result.sessionId, sessionId)
    assert.equal(result.text, '目前还有 T-0052 未完成。')
    assert.ok(progress.some((p) => p.stage === 'thinking'))
    assert.ok(progress.some((p) => p.stage === 'tool' && p.tool === 'task_list' && p.detail.includes('task_list')))
    assert.ok(progress.some((p) => p.stage === 'drafting' && p.preview.includes('T-0052')))
    assert.ok(progress.some((p) => p.stage === 'finishing'))
    // Ensure listeners were cleaned up
    assert.equal(listeners.get('session/event')?.size || 0, 0)
    assert.equal(listeners.get('agent/status')?.size || 0, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('群聊历史预算保留触发和引用，代码、引用及界面数据不点名', () => {
  const list = Array.from({length:50},(_,i)=>({id:String(i+1),seq:i+1,text:'内容',sender:{kind:'human'}}))
  const window = () => roomWindow(list,15,list.at(-1),list[0])
  assert.deepEqual(window().map(m=>m.seq),[1,...list.slice(-29).map(m=>m.seq)])
  list[48].text='文'.repeat(10000)
  assert.ok(window().find(m=>m.seq===49).text.length<8192)
  assert.equal(window()[0],list[0])
  assert.equal(window().at(-1),list[49])
  const bots=[{name:'A',id:'a'},{name:'B',id:'b'}]
  for (const value of ['> @A hi','`@A hi`','```dsh-ui\n{"text":"@A example @[B](dsh-bot:b)"}\n```','    @B hi','~~~js\n@A hi\n~~~']) {
    assert.deepEqual(extractMentionedBotIds(value,[],bots),[],value)
  }
  assert.deepEqual(extractMentionedBotIds('@A 看 @[B](dsh-bot:b)',[],bots,true),['b'])
})

test('群聊同轮接力去重，组件事件只回原作者，详情和历史按成员分页',async t=>{
  const dir=await makeTempDir()
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=new BotsStore({dir})
  const a=await store.createBot({name:'A'}), b=await store.createBot({name:'B'})
  const room=await store.createRoom({title:'测试',botIds:[a.id,b.id]})
  const calls=[]
  const rooms=createRoomService({store,service:{},storageDir:dir,runTurn:async({bot,onProgress,quoted})=>{
    calls.push([bot.id,quoted?.id])
    onProgress({tool:'read',stage:'tool'})
    return {turn:7,sessionId:'s-'+bot.id,text:bot.id===a.id && !quoted ?
      '```dsh-ui\n{"items":[]}\n```\n\n@[B](dsh-bot:'+b.id+')':'@A example'}
  }})
  const sender={kind:'human',id:'me',name:'我'}
  const send=async(text,params={})=>{
    const request=await rooms.postUserMessage(room.id,{sender,text,...params})
    await request.dispatchPromise
    return request
  }
  await send('@A @B 评审')
  const first=(await rooms.listMessages(room.id))[1]
  assert.deepEqual(first.tools,['read'])
  assert.equal(first.turn,7)
  const action=await send('[genui-action] select {"label":"@B hi"}',{replyTo:first.id,action:true})
  assert.deepEqual(action.triggeredBotIds,[a.id])
  assert.deepEqual(calls,[[a.id,undefined],[b.id,undefined],[a.id,first.id]])
  assert.deepEqual((await rooms.listMessages(room.id,{botId:a.id,beforeSeq:5})).map(m=>m.seq),[1,2,4])
  await store.updateRoom(room.id,{botIds:[b.id]})
  await assert.rejects(send('[genui-action] select {}',{replyTo:first.id,action:true}),/已不在本群/)
})

test('真人同名不串人，群内提及不唤醒同名 Bot，添加成员不覆盖并发发言者', async t=>{
  const dir=await makeTempDir()
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=new BotsStore({dir})
  const a={id:'a',name:'林',kind:'human'}, b={...a,id:'b'}, c={...a,id:'c'}
  for(const user of [a,b,c])await store.touchMember(user)
  const bot=await store.createBot({name:'林'})
  const room=await store.createRoom({title:'同名',createdBy:a,botIds:[bot.id]})
  const calls=[]
  const rooms=createRoomService({store,service:{},storageDir:dir,runTurn:async({bot})=>{
    calls.push(bot.id)
    return {text:'收到',sessionId:'session-1'}
  }})
  await Promise.all([store.updateRoom(room.id,{addMemberId:b.id}),rooms.postUserMessage(room.id,{sender:c,text:'在这里'})])
  assert.deepEqual((await store.getRoom(room.id)).memberIds.sort(),['a','b','c'])
  const msg=await rooms.postUserMessage(room.id,{sender:a,
    text:'@[林](dsh-member:b) @[林](dsh-member:b) `@[林](dsh-member:c)` @[其他](dsh-member:unknown)'})
  await msg.dispatchPromise
  assert.deepEqual(msg.message.mentions,[{kind:'human',id:'b'}])
  const quote=await rooms.postUserMessage(room.id,{sender:b,text:'好',replyTo:msg.message.id})
  await quote.dispatchPromise
  assert.deepEqual(calls,[])
  assert.equal(quote.message.sender.id,b.id)
  const botTurn=await rooms.postUserMessage(room.id,{sender:a,text:'@[林](dsh-bot:'+bot.id+') 帮忙看看'})
  await botTurn.dispatchPromise
  assert.deepEqual(calls,[bot.id])
})
