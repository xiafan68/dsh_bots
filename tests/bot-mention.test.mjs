import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

function loadClient(extra = {}) {
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let exported = null
  const proto = {
    jsx() {},
    jsxs() {},
    Fragment: 'fragment',
    createElement(tag, props, ...children) { return { tag, props, children } },
    useState(v) { return [v, () => {}] },
    useReducer(fn, v) { return [v, () => {}] },
    useCallback(f) { return f },
    useEffect() {},
    useLayoutEffect() {},
    useRef(v) { return { current: v } },
  }
  const require = (name) => {
    if (name === 'react-dom') return { createPortal: (node, target) => ({ node, target }) }
    if (name === 'react') return proto
    if (name === 'react/jsx-runtime') return { jsx: proto.jsx, jsxs: proto.jsxs, Fragment: 'fragment' }
    throw new Error('unexpected require: ' + name)
  }
  const fetchCalls = []
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { exported = def.factory(require) } } },
    document: {
      body: {},
      createElement: () => ({ set textContent(_) {}, appendChild() {} }),
      head: { appendChild() {} },
      querySelector: () => null,
      addEventListener() {},
      hidden: false,
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init })
      if (extra.fetch) return extra.fetch(url, init)
      return { ok: true, status: 200, text: async () => JSON.stringify({ sessionId: 'session-fresh', botId: null, workspaceId: 'ws-1' }) }
    },
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    Promise,
  }
  vm.runInNewContext(code, sandbox)
  return { mod: exported, fetchCalls }
}

function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

function collectNodes(tree, out = []) {
  if (Array.isArray(tree)) {
    tree.forEach((n) => collectNodes(n, out))
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  out.push(tree)
  if (tree.children) collectNodes(tree.children, out)
  return out
}

const SAMPLE_BOTS = [
  { id: 'bot-001', name: 'smith', icon: 'compass', isOrchestrator: true, archived: false, systemPrompt: '主控助理\n负责任务拆解' },
  { id: 'bot-004', name: '高级软件工程师', icon: 'wrench', isOrchestrator: false, archived: false, runtime: { kind: 'acp', agentId: 'codex', label: 'Codex CLI' }, systemPrompt: '负责架构与复杂研发' },
  { id: 'bot-009', name: '旧助手', icon: 'robot', isOrchestrator: false, archived: true, systemPrompt: '已停用' },
]

test('WorkspaceBotPicker shows reused task/private session badge and opens fresh workspace chat', async () => {
  const { mod, fetchCalls } = loadClient({
    fetch: async (url, init) => {
      if (url.endsWith('/state')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ bots: SAMPLE_BOTS, bindings: [], tasks: [], workspaces: [] }) }
      }
      return { ok: true, status: 201, text: async () => JSON.stringify({ sessionId: 'session-fresh', botId: 'bot-004', workspaceId: 'ws-gzhi' }) }
    },
  })

  mod.__publishDirectory({
    bots: SAMPLE_BOTS,
    tasks: [],
    workspaces: [{ id: 'ws-gzhi', title: 'gzhi_spec', path: 'D:/doc/gzhi_spec' }],
    bindings: [
      { sessionId: 'acp-task-blank', botId: 'bot-004', kind: 'task', taskId: 'T-0054', workspaceId: 'ws-gzhi', acp: true },
      { sessionId: 'session-priv-blank', botId: 'bot-001', kind: 'private', taskId: null, workspaceId: 'ws-default' },
    ],
  })

  // Reused blank task session must NOT return null; it renders badge + fresh-chat selector
  const taskTree = mod.__WorkspaceBotPicker({ workSessionId: 'acp-task-blank' })
  assert.ok(taskTree, 'reused blank task session should still render picker')
  const taskNodes = collectNodes(taskTree)
  const badgeBtn = taskNodes.find((n) => n.tag === 'button' && String(n.props?.className || '').includes('reused'))
  assert.ok(badgeBtn, 'should render reused task badge')
  assert.deepEqual(badgeBtn.children, ['任务 T-0054'])
  const select = taskNodes.find((n) => n.tag === 'select')
  assert.ok(select, 'should render fresh-chat select')
  assert.equal(select.props.value, '__new__')
  const optionTexts = collectNodes(select).filter((n) => n.tag === 'option').map((n) => n.children.join(''))
  assert.ok(optionTexts.includes('另开会话 / 选 Bot'))
  assert.ok(optionTexts.includes('普通 DSH 会话'))
  assert.ok(optionTexts.some((t) => t.includes('高级软件工程师')))
  assert.ok(!optionTexts.some((t) => t.includes('旧助手')), 'archived bot must be excluded')

  // Selecting a bot calls POST /workspace-chats (fresh session), NEVER PUT /workspace-chats/bot
  await select.props.onChange({ target: { value: 'bot-004' } })
  const postCall = fetchCalls.find((c) => c.url === '/dsh-bots/api/workspace-chats')
  assert.ok(postCall, 'must POST /workspace-chats to create fresh session')
  assert.equal(postCall.init.method, 'POST')
  assert.deepEqual(JSON.parse(postCall.init.body), { workspaceId: 'ws-gzhi', botId: 'bot-004' })
  assert.equal(fetchCalls.some((c) => c.url.includes('/workspace-chats/bot')), false, 'must never overwrite task binding')

  // Reused blank private session also renders badge + selector
  const privTree = mod.__WorkspaceBotPicker({ workSessionId: 'session-priv-blank' })
  const privBadge = collectNodes(privTree).find((n) => n.tag === 'button' && String(n.props?.className || '').includes('reused'))
  assert.ok(privBadge)
  assert.deepEqual(privBadge.children, ['smith · 私聊'])
})

test('filterMentionBots matches active bots by name, id, engine and role without polluting file paths', () => {
  const { mod } = loadClient()
  const { filterMentionBots } = mod.__botMention

  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, '').map((b) => b.id)), ['bot-001', 'bot-004'])
  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, '高级').map((b) => b.id)), ['bot-004'])
  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, 'bot-001').map((b) => b.id)), ['bot-001'])
  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, 'codex').map((b) => b.id)), ['bot-004'])
  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, '主控').map((b) => b.id)), ['bot-001'])
  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, '旧助手')), [])
  assert.deepEqual(plain(filterMentionBots(SAMPLE_BOTS, 'src/service.mjs')), [])
})

test('botMentionMode switches only on unlocked blank sessions and references everywhere else', () => {
  const { mod } = loadClient()
  const { botMentionMode } = mod.__botMention

  const blank = { blank: true, running: false }
  const active = { blank: false, running: false }
  const sub = { blank: true, running: false, parentId: 'parent-1' }

  assert.equal(botMentionMode(null, blank, 'leading'), 'switch')
  assert.equal(botMentionMode(null, blank, 'inline'), 'switch')
  assert.equal(botMentionMode({ kind: 'workspace', botId: 'bot-001' }, blank, 'leading'), 'switch')
  assert.equal(botMentionMode({ kind: 'workspace', botId: 'bot-001' }, blank, 'inline'), 'reference')
  assert.equal(botMentionMode({ kind: 'private', botId: 'bot-001' }, blank, 'leading'), 'reference')
  assert.equal(botMentionMode({ kind: 'task', botId: 'bot-004' }, blank, 'leading'), 'reference')
  assert.equal(botMentionMode(null, active, 'leading'), 'reference')
  assert.equal(botMentionMode(null, sub, 'leading'), 'reference')
  assert.equal(botMentionMode(null, null, 'leading'), 'reference')
})

test('createBotMentionSource supports switching on blank sessions and chip serialization on active/private sessions', async () => {
  const { mod } = loadClient()
  const { createBotMentionSource, botReferenceRule } = mod.__botMention
  const byId = Object.fromEntries(SAMPLE_BOTS.map((b) => [b.id, b]))
  const switched = []
  const opened = []

  const summaries = {
    's-blank': { blank: true, running: false },
    's-orch': { blank: false, running: false },
  }
  const bindings = {
    's-orch': { sessionId: 's-orch', botId: 'bot-001', kind: 'private' },
  }

  const source = createBotMentionSource({
    getBots: () => SAMPLE_BOTS.filter((b) => !b.archived),
    getBot: (id) => byId[id] || null,
    getBinding: (sid) => bindings[sid] || null,
    getSummary: (sid) => summaries[sid] || null,
    ensureLoaded: () => Promise.resolve(),
    switchBot: async (sid, botId) => { switched.push({ sid, botId }) },
    openBot: (botId) => { opened.push(botId) },
  })

  // Skips quoted/drilled file-reference queries
  assert.deepEqual(plain(await source.candidates({ sessionId: 's-blank' }, { query: '', quoted: true, drilled: false, position: 'leading' })), [])
  assert.deepEqual(plain(await source.candidates({ sessionId: 's-blank' }, { query: 'src/', quoted: false, drilled: true, position: 'inline' })), [])

  // Blank new session: offers switch candidates under section "Bots"
  const blankItems = await source.candidates({ sessionId: 's-blank' }, { query: '高级', quoted: false, drilled: false, position: 'leading' })
  assert.equal(blankItems.length, 1)
  assert.equal(blankItems[0].section, 'Bots')
  assert.equal(blankItems[0].label, '高级软件工程师')
  assert.equal(blankItems[0].name, 'bot-004')
  assert.ok(blankItems[0].description.startsWith('切换 · '))
  assert.equal(typeof blankItems[0].icon, 'function')

  const switchOutcome = source.onPick({
    candidate: blankItems[0],
    session: { sessionId: 's-blank' },
    position: 'leading',
    via: 'menu',
    action: 'pick',
  })
  assert.deepEqual(plain(switchOutcome), { text: '' })
  assert.deepEqual(switched, [{ sid: 's-blank', botId: 'bot-004' }])

  // Orchestrator private chat: inserts a Bot reference chip & serializes with ID + engine
  const refItems = await source.candidates({ sessionId: 's-orch' }, { query: '高级', quoted: false, drilled: false, position: 'inline' })
  assert.equal(refItems.length, 1)
  assert.ok(!refItems[0].description.startsWith('切换'))

  const refOutcome = source.onPick({
    candidate: refItems[0],
    session: { sessionId: 's-orch' },
    position: 'inline',
    via: 'menu',
    action: 'pick',
  })
  assert.deepEqual(plain(refOutcome), {
    insert: {
      source: 'dsh-bots',
      ref: 'dsh-bot:bot-004',
      label: '高级软件工程师',
      clipboardText: '@高级软件工程师',
    },
  })

  assert.equal(source.codec.clipboardText('dsh-bot:bot-004'), '@高级软件工程师')
  const wire = await source.codec.serialize('dsh-bot:bot-004', new AbortController().signal)
  assert.equal(wire, '@[高级软件工程师](dsh-bot:bot-004|Codex CLI)')

  // Clicking the reference opens the Bot panel
  assert.equal(source.openReference({ sessionId: 's-orch' }, { ref: 'dsh-bot:bot-004' }), true)
  assert.deepEqual(opened, ['bot-004'])

  // UserText rule parses serialized wire tokens cleanly for message rendering
  const msg = `请 ${wire} 和 @[smith](dsh-bot:bot-001|主控 · DSH) 一起看`
  const first = botReferenceRule.match(msg, 0)
  assert.ok(first)
  assert.equal(first.id, 'dsh-bot')
  assert.deepEqual(plain(first.data), { label: '高级软件工程师', botId: 'bot-004', meta: 'Codex CLI' })
  const second = botReferenceRule.match(msg, first.end)
  assert.ok(second)
  assert.deepEqual(plain(second.data), { label: 'smith', botId: 'bot-001', meta: '主控 · DSH' })
  assert.equal(botReferenceRule.match('hello world @nobody', 0), undefined)
})
