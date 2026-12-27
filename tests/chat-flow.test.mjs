// TDD spec for the private-chat flow.
// Red first: `chatFlow` does not exist yet in lib/client.js, so this file fails.
// The rule it pins down: opening an existing conversation never creates a new one.
import assert from 'node:assert/strict'

const body = {}
const layouts = []
const module_ = await loadClient()
const chatFlow = module_.__chatFlow
assert.equal(typeof chatFlow, 'function', 'client exposes __chatFlow for tests')

const bot = { id: 'bot-1', name: 'x', workspaceId: 'D:/w' }
const calls = []
const deps = (over) => ({
  peek: async () => { calls.push('peek'); return over.existing ?? null },
  request: async (_b, _p, reset) => { calls.push(reset ? 'request:reset' : 'request:create'); return over.fresh || 'session-new' },
  open: async (id) => { calls.push('open:' + id); return over.opened !== false },
})

// 1. 已有会话、能打开：复用，不新建
calls.length = 0
let out = await chatFlow(bot, {}, deps({ existing: 'session-old', opened: true }))
assert.equal(out.sessionId, 'session-old')
assert.equal(out.created, false)
assert.deepEqual(calls, ['peek', 'open:session-old'], '复用已有会话时不应创建新会话')

// 2. 已有会话、打不开：报错，**不能**偷偷新建（本次 bug 的核心）
calls.length = 0
await assert.rejects(
  () => chatFlow(bot, {}, deps({ existing: 'session-old', opened: false })),
  (err) => err.code === 'CANNOT_OPEN',
  '打不开已有会话时必须抛 CANNOT_OPEN',
)
assert.ok(!calls.some((c) => c.startsWith('request')), '打不开时不得创建或重置会话，实际调用：' + calls.join(','))

// 3. 从来没有会话：创建一次
calls.length = 0
out = await chatFlow(bot, {}, deps({ existing: null, fresh: 'session-new', opened: true }))
assert.equal(out.sessionId, 'session-new')
assert.equal(out.created, true)
assert.deepEqual(calls, ['peek', 'request:create', 'open:session-new'])

// 4. 显式重置：跳过 peek，只请求一次 reset
calls.length = 0
out = await chatFlow(bot, { reset: true }, deps({ existing: 'session-old', fresh: 'session-next', opened: true }))
assert.equal(out.sessionId, 'session-next')
assert.equal(out.created, true)
assert.equal(out.reset, true)
assert.deepEqual(calls, ['request:reset', 'open:session-next'], '重置不应该先 peek，也不应该创建两次')

console.log('chat-flow: 4/4 PASS')

// Markdown is tokenized locally and never inserted as an HTML string.
const {lexer} = await import('../lib/vendor/marked.esm.js')
const {imagePath,webUrl,renderTokens} = module_.__markdown
assert.equal(imagePath('artifacts/done%20now.png','D:/work'),'artifacts/done now.png')
assert.equal(imagePath('D:/work/image.webp','d:/work'),'image.webp')
for (const unsafe of ['%2E%2E/x.png','../secret.jpg','x.svg','D:/other/image.png','/etc/data.png','//other/image.png','file:///work/file.png','x.png%00.png']) {
  assert.equal(imagePath(unsafe,'D:/work'),null)
}
for (const unsafe of ['javascript:alert(1)','data:text/html,danger','file:///tmp','https://user:pw@host']) {
  assert.equal(webUrl(unsafe),null)
}
assert.equal(webUrl('https://example.org/test').host,'example.org')
const tree=renderTokens(lexer('**OK** [unsafe](javascript:alert(1))\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<img src=x onerror=alert(1)>\n\n![结果](ok.png)',{gfm:true}),{})
const tags=[]
function visit(node) {
  if (Array.isArray(node)) return node.forEach(visit)
  if (!node || typeof node!=='object') return
  tags.push(node.tag)
  assert.equal(node.props?.dangerouslySetInnerHTML,undefined)
  visit(node.children)
}
visit(tree)
assert.ok(tags.includes('strong') && tags.includes('table'))
assert.ok(!tags.includes('img') && !tags.includes('a'))
assert.ok(tags.some(t=>t?.name==='EvidenceImage'))
console.log('markdown: PASS rendering and image path checks')

const {documentPath,roomGenui,mountRoomSurface}=module_.__markdown
const {roomMedia}=module_.__room
const fence='\x60\x60\x60dsh-ui\n{"items":[]}\n\x60\x60\x60'
const [code]=renderTokens(lexer(fence,{gfm:true}),{room:true})
assert.equal(code.props['data-language'],'dsh-ui')
assert.equal(code.children[0].props['data-code-block-content'],'')
assert.equal(code.children[0].children[0].children[0],'{"items":[]}')
const message={id:'msg-4',seq:4,roomId:'room-7',sender:{kind:'bot',id:'bot-2'},text:fence,backingSessionId:'s1'}
const view={isConnected:true}
let surface,disposed=0
const surfaceEvents=[]
const detach=mountRoomSurface(view,message,(original,action)=>surfaceEvents.push([original.id,action]))
const uninstall=roomGenui.registerSidechatSurfaceAdapter({mount(opts){surface=opts;return ()=>disposed++}})
assert.equal(surface.threadId,'room:room-7:bot-2')
assert.equal(surface.text,fence)
assert.equal(surface.eventSeq,4)
await surface.sendPrompt('action')
detach()
await surface.sendPrompt('late')
uninstall()
assert.equal(disposed,1)
assert.deepEqual(surfaceEvents,[['msg-4','action']])
assert.equal(roomMedia({},message).sessionId,'s1')
assert.equal(roomMedia({},{...message,backingSessionId:'room:virtual'}).sessionId,null)
assert.equal(roomMedia({},{...message,sender:{kind:'human'}}).sessionId,null)
assert.equal(documentPath('D:/work/report.pdf','D:/work'),'report.pdf')
for(const path of ['../oops.docx','C:/repo/a.pdf','javascript:report.pdf','data:x.md','a.exe','share/%2E%2E/out.zip'])
  assert.equal(documentPath(path,'D:/work'),null)
console.log('room: PASS GenUI lifecycle, session and attachment paths')

const children = module_.__executionChildren({
  a:{id:'a',origin:'subagent',parentId:'main'},
  b:{id:'b',origin:'subagent',parentId:'a'},
  c:{id:'c',origin:'side',parentId:'main'},
  d:{id:'d',origin:'subagent',parentId:'other'},
  loop:{id:'loop',origin:'subagent',parentId:'loop'},
},'main')
assert.equal(children.map(c=>c.id).join(','),'a,b')

// The composer in a populated conversation is a fixed containing block.
const taskDialog = module_.__NewTaskDialog({bots:[], workspaces:[], source:'s1', onClose() {}})
const portal = taskDialog.tag({...taskDialog.props, children:taskDialog.children})
assert.equal(portal.target, body, '新建任务必须挂在页面根部，不能跟随底部输入栏定位')
assert.equal(portal.node.tag, 'dialog')
const events = []
portal.node.props.ref.current = {
  showModal() { events.push('open') },
  querySelector() { return {focus(){ events.push('focus') }} },
  close() { events.push('close') },
}
const unmount = layouts.pop()()
assert.deepEqual(events, ['open','focus'])
unmount()
assert.deepEqual(events, ['open','focus','close'])
console.log('task-dialog: PASS portal, modal and focus')

async function loadClient() {
  const fs = await import('node:fs')
  const vm = await import('node:vm')
  const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let exported = null
  const proto = { jsx() {}, jsxs() {}, Fragment: 'fragment', createElement(tag,props,...children) { return {tag,props,children} }, useState(v) { return [v, () => {}] }, useCallback(f) { return f }, useEffect() {}, useLayoutEffect(fn) { layouts.push(fn) }, useRef(v) { return { current: v } } }
  const require = (name) => {
    if (name === 'react-dom') return {createPortal: (node, target) => ({node,target})}
    if (name === 'react') return proto
    if (name === 'react/jsx-runtime') return { jsx: proto.jsx, jsxs: proto.jsxs, Fragment: 'fragment' }
    throw new Error('unexpected require: ' + name)
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { exported = def.factory(require) } } },
    document: { body, createElement: () => ({ set textContent(v) {}, appendChild() {} }), head: { appendChild() {} }, querySelector: () => null, addEventListener() {} },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    console, URL, setTimeout, clearTimeout, setInterval, clearInterval,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox)
  return exported
}