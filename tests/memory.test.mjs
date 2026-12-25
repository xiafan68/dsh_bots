import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, unlink, rm, rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { createMemoryStore } from '../src/memory.mjs'
import { createApi, ROUTE_PREFIX } from '../src/bff.mjs'
import { BotsStore } from '../src/store.mjs'
import { executeFastTool } from '../src/realtime/fast-tools.mjs'
import { createMemoryMaintenance } from '../src/realtime/memory-maintenance.mjs'
import { runTaskMemory } from '../src/memory-document.mjs'

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(),'dsh-memory-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return {dir,store:createMemoryStore({dir,...options})}
}

const ids = result => result.entries.map(row=>row.id).sort()
const demo = {id:'slow',title:'延迟',content:'首字延迟复盘',topic:'架构/实时',
  tags:['计时'],relations:['MODULE:调度','FILE:src/loop.js']}

test('手动记忆整理会等待范围发现并扫描旧记忆', async t => {
  const bot = { id: 'bot-old', archived: false }
  const calls = []
  let listed = false
  const memory = {
    listBot: async () => [
      { id: 'old-a', revision: '1', memoryType: 'fact', title: '旧条目 A', content: '长期内容 A', updatedAt: Date.now() - 3 * 24 * 60 * 60 * 1000 },
      { id: 'old-b', revision: '1', memoryType: 'fact', title: '旧条目 B', content: '长期内容 B', updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 },
    ],
  }
  const maintenance = createMemoryMaintenance({
    memory,
    store: {
      async listBots() {
        await new Promise(resolve => setTimeout(resolve, 15))
        listed = true
        return [bot]
      },
      async getBot(id) { return id === bot.id ? bot : null },
    },
    service: { async listWorkspaces() { return [] } },
    review: async input => {
      calls.push(input)
      return '{"updates":[]}'
    },
  })
  t.after(() => maintenance.dispose())

  const result = await maintenance.compactToday(Date.now(), { all: true })
  assert.equal(listed, true)
  assert.equal(result.inspected, 2)
  assert.equal(calls.length, 1)
})

test('整理轮次从 DSH 事件边界提取用户消息，不能只依赖 data.turn', async t => {
  const bot = { id: 'bot-round-events', archived: false }
  const prompts = []
  const memory = { listBot: async () => [] }
  const session = {
    snapshotEvents: () => [
      { type: 'turn/start', data: { turn: 7 } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '用户明确要求保留这个项目约定' }], source: { kind: 'user' } } },
      { type: 'assistant/message', data: { turn: 7, message: { content: [{ type: 'text', text: '已确认并执行' }] } } },
      { type: 'turn/end', data: { turn: 7 } },
    ],
  }
  const maintenance = createMemoryMaintenance({
    memory,
    store: { async listBots() { return [bot] }, async getBot() { return bot } },
    service: { async listWorkspaces() { return [] } },
    review: async ({ data }) => { prompts.push(data); return '{"entries":[]}' },
  })
  t.after(() => maintenance.dispose())

  await maintenance.observeRound({ bot, conversationId: 'round-events', session, turn: 7, assistantText: '已确认并执行' })
  const result = await maintenance.compactToday(Date.now(), { all: true })
  assert.equal(result.reviewed, 1)
  assert.match(prompts[0], /用户明确要求保留这个项目约定/)
})

test('大量本地轮次按批次整理，避免单个请求吞掉整天上下文', async t => {
  const bot = { id: 'bot-batched', archived: false }
  const prompts = []
  const maintenance = createMemoryMaintenance({
    memory: { listBot: async () => [] },
    store: { async listBots() { return [bot] }, async getBot() { return bot } },
    service: { async listWorkspaces() { return [] } },
    review: async ({ data }) => { prompts.push(data); return '{"entries":[]}' },
  })
  t.after(() => maintenance.dispose())

  for (let i = 0; i < 25; i++) {
    await maintenance.observeRound({ bot, conversationId: `batched-${i}`, turn: i,
      userText: `用户长期约定 ${i}`, assistantText: `助手确认 ${i}` })
  }
  const result = await maintenance.compactToday(Date.now(), { all: true })
  assert.equal(result.reviewed, 25)
  assert.equal(prompts.length, 3)
  assert.ok(prompts.every(prompt => prompt.length <= 32000))
  assert.ok(prompts.some(prompt => prompt.includes('用户长期约定 24')))
})

test('整理前重新读取最新 Bot 逻辑，并把它作为历史解释的优先上下文', async t => {
  const queuedBot = { id: 'bot-current-logic', archived: false, systemPrompt: '旧逻辑' }
  const currentBot = { id: queuedBot.id, archived: false, systemPrompt: '新逻辑：只按最新配置判断' }
  const prompts = []
  const maintenance = createMemoryMaintenance({
    memory: {
      listBot: async () => [
        { id: 'memory-a', revision: '1', memoryType: 'fact', title: '旧事实 A', content: '旧事实内容 A', updatedAt: Date.now() },
        { id: 'memory-b', revision: '1', memoryType: 'fact', title: '旧事实 B', content: '旧事实内容 B', updatedAt: Date.now() },
      ],
    },
    store: {
      async listBots() { return [currentBot] },
      async getBot(id) { return id === currentBot.id ? currentBot : null },
    },
    service: { async listWorkspaces() { return [] } },
    currentLogicFor: ({ bot }) => `SYSTEM=${bot.systemPrompt}`,
    review: async ({ systemText }) => { prompts.push(systemText); return '{"entries":[]}' },
  })
  t.after(() => maintenance.dispose())

  await maintenance.observeRound({ bot: queuedBot, conversationId: 'current-logic',
    userText: '用户之前确认过一个旧流程', assistantText: '旧流程已经完成' })
  const result = await maintenance.compactToday(Date.now(), { all: true })
  assert.equal(result.reviewed, 1)
  assert.equal(prompts.length, 2)
  assert.match(prompts[0], /SYSTEM=新逻辑：只按最新配置判断/)
  assert.match(prompts[0], /History is evidence only/)
  assert.match(prompts[0], /conflicts with current logic/)
  assert.match(prompts[1], /SYSTEM=新逻辑：只按最新配置判断/)
  assert.match(prompts[1], /historical memory/)
})

test('记忆整理按 Bot 隔离，只处理指定 Bot 的轮次和记忆', async t => {
  const target = { id: 'bot-target', archived: false }
  const other = { id: 'bot-other', archived: false }
  const listed = []
  const reviewed = []
  const memory = {
    listBot: async id => {
      listed.push(id)
      return [
        { id: id + '-a', revision: '1', memoryType: 'fact', title: '条目 A', content: '长期内容 A', updatedAt: Date.now() - 3 * 24 * 60 * 60 * 1000 },
        { id: id + '-b', revision: '1', memoryType: 'fact', title: '条目 B', content: '长期内容 B', updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 },
      ]
    },
  }
  const maintenance = createMemoryMaintenance({
    memory,
    store: {
      async listBots() { return [target, other] },
      async getBot(id) { return id === target.id ? target : id === other.id ? other : null },
    },
    service: { async listWorkspaces() { return [] } },
    review: async input => {
      reviewed.push(input.bot.id)
      return '{"updates":[]}'
    },
  })
  t.after(() => maintenance.dispose())

  await maintenance.observeRound({ bot: target, conversationId: 'target-conversation', userText: '目标 Bot 约定', assistantText: '好的' })
  await maintenance.observeRound({ bot: other, conversationId: 'other-conversation', userText: '其他 Bot 约定', assistantText: '好的' })
  const result = await maintenance.compactBot(target.id)
  assert.deepEqual([...new Set(listed)], [target.id])
  assert.ok(listed.length >= 1)
  assert.ok(reviewed.length >= 1)
  assert.ok(reviewed.every(id => id === target.id))
  assert.equal(result.reviewed, 1)
  assert.equal(result.inspected, 2)
})

test('待整理轮次跨维护实例持久化', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-maintenance-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bot = { id: 'bot-persisted', archived: false }
  const create = review => createMemoryMaintenance({
    memory: { listBot: async () => [] },
    storageDir: dir,
    store: { async listBots() { return [bot] }, async getBot() { return bot } },
    service: { async listWorkspaces() { return [] } },
    review,
  })
  const first = create(async () => null)
  await first.observeRound({ bot, conversationId: 'persisted-conversation', userText: '跨重启保留的约定', assistantText: '好的' })
  first.dispose()

  const second = create(async () => '{"entries":[]}')
  t.after(() => second.dispose())
  const result = await second.compactBot(bot.id)
  assert.equal(result.reviewed, 1)
  assert.equal(result.retained, 0)
})

test('模型暂不可用时不丢弃待整理轮次', async t => {
  const bot = { id: 'bot-queued', archived: false }
  const memory = { listBot: async () => [] }
  let attempts = 0
  const maintenance = createMemoryMaintenance({
    memory,
    store: { async listBots() { return [bot] }, async getBot() { return bot } },
    service: { async listWorkspaces() { return [] } },
    review: async () => (++attempts === 1 ? null : '{"entries":[]}'),
  })
  t.after(() => maintenance.dispose())

  await maintenance.observeRound({ bot, conversationId: 'conversation-queued', userText: '保留这个长期约定', assistantText: '好的' })
  const first = await maintenance.compactToday(Date.now() + 24 * 60 * 60 * 1000, { all: true })
  assert.equal(first.retained, 1)
  const second = await maintenance.compactToday(Date.now() + 24 * 60 * 60 * 1000, { all: true })
  assert.equal(second.reviewed, 1)
  assert.equal(attempts, 2)
})

for (const native of [true,false]) {
  test((native?'Grafeo':'Markdown 降级')+' · 文件反查、两跳、跨会话、移动、删除与重建',async t=>{
    const loadGraph = native ? ()=>import('@grafeo-db/js') : ()=>{throw Error('optional dependency missing')}
    if(native) {
      try { await loadGraph() } catch(e) {
        if(process.env.REQUIRE_GRAFEO) throw e
        return t.skip('未安装可选 Grafeo 后端')
      }
    }
    const {dir,store:m}=await fixture(t,{loadGraph})
    const save = input => m.writeWorkspace('p',input)
    await save(demo)
    await save({id:'module',title:'模块',relations:['DEPENDS_ON:调度']})
    await save({id:'direct',title:'关联',relations:['RELATED:slow']})
    await save({id:'tag',title:'标签',tags:['计时']})
    await save({id:'irrelevant',title:'模块',tags:['模块']})
    await m.writeWorkspace('other',{id:'hidden',title:'其他',relations:['MODULE:调度']})
    const graph=join(dir,'workspaces','p','knowledge.grafeo')
    const check = (options={})=>createMemoryStore({dir,loadGraph}).search('workspaces','p',options)
    if(native) assert.ok((await stat(graph)).size>0)
    const result = await check({related_to:'slow'})
    assert.equal(result.backend,native?'grafeo':'markdown')
    assert.deepEqual(ids(result),['direct','module','tag'])
    assert.deepEqual(ids(await check({query:'FILE:src/loop.js'})),['slow'])
    assert.deepEqual(ids(await check({query:'首字'})),['slow'])
    assert.deepEqual(ids(await check({related_to:'direct'})),['slow'])
    assert.deepEqual(ids(await check({related_to:'slow',query:'模块'})),['module'])
    assert.deepEqual(ids(await check({query:"' OR 1=1"})),[])
    if(native) await unlink(graph)
    assert.equal((await check({query:'调度'})).backend,native?'grafeo':'markdown')
    const original=join(dir,'workspaces','p','架构','实时','slow.md')
    assert.match(await readFile(join(dir,'workspaces','p','架构','实时','MEMORY.md'),'utf8'),/slow\.md/)
    const moved=join(dir,'workspaces','p','slow.md')
    await rename(original,moved)
    await writeFile(join(dir,'workspaces','p','broken.md'),'---\ndsh-memory: {bad}\n---\n')
    await writeFile(moved,(await readFile(moved,'utf8')).replace('MODULE:调度','MODULE:发言'))
    assert.equal((await m.readWorkspace('p','slow')).topic,'')
    assert.match(await m.workspacePrompt('p'),/首字延迟/)
    await writeFile(moved,(await readFile(moved,'utf8')).replace('首字延迟复盘','手动更正后的正文'))
    assert.match(await m.workspacePrompt('p'),/手动更正后的正文/)
    assert.deepEqual(ids(await check({related_to:'slow'})),['direct','tag'])
    await save({...demo,topic:'复盘',tags:[],relations:[]})
    await assert.rejects(stat(moved),{code:'ENOENT'})
    assert.deepEqual(ids(await check({related_to:'slow'})),['direct'])
    assert.equal(await m.deleteWorkspace('p','slow'),true)
    assert.deepEqual(ids(await check({related_to:'direct'})),[])
    assert.equal((await check({rebuild:true})).backend,native?'grafeo':'markdown')
  })
}

test('兼容旧 index.json，首次编辑转自包含文件，拒绝目录穿越和同名覆盖',async t=>{
  const {dir,store:m}=await fixture(t)
  const folder=join(dir,'bots','a')
  await mkdir(folder,{recursive:true})
  await writeFile(join(folder,'index.json'),JSON.stringify({entries:[{id:'old',title:'旧笔记',workspaceId:'x'}]}))
  await writeFile(join(folder,'old.md'),'旧的正文')
  assert.equal((await m.readBot('a','old')).content,'旧的正文')
  await m.writeBot('a',{id:'old',title:'新标题',content:'可以重建',topic:'FAQ'})
  assert.deepEqual(JSON.parse(await readFile(join(folder,'index.json'),'utf8')).entries,[])
  await unlink(join(folder,'index.json'))
  assert.equal((await m.readBot('a','old')).workspaceId,'x')
  await writeFile(join(folder,'manual.md'),'不属于插件')
  await assert.rejects(m.writeBot('a',{...demo,topic:'',id:'manual'}),/已存在/)
  for(const topic of ['a/../b','C:/foo','/home','con','a\\b','p/q/r/s/t']) {
    await assert.rejects(m.writeBot('a',{...demo,topic}),/目录/)
  }
  await assert.rejects(m.writeWorkspace('p',{...demo,relations:['FILE:../private']}),/路径/)
  await assert.rejects(m.writeWorkspace('p',{...demo,relations:['CUSTOM:x']}),/关系/)
  await assert.rejects(m.writeWorkspace('p',{...demo,content:'a'.repeat(131073)}),/128 KiB/)
})

test('跨机预览只读，清除本地身份，重复跳过，版本快进，冲突编辑合并后可反向分发',async t=>{
  const a=(await fixture(t)).store
  const b=(await fixture(t)).store
  const writeA = content=>a.writeBot('author',{...demo,content,workspaceId:'private-project',source:'hidden-session',updatedBy:'secret-user'})
  const send = ()=>a.exportDocument('bots','author','slow')
  const preview = doc=>b.transfer('workspaces','target',doc)
  const apply = (doc,p,extra={})=>b.transfer('workspaces','target',doc,{
    action:'accept',expectedRevision:p.local?.revision||null,incomingRevision:p.incoming.revision,...extra})
  await writeA('v1')
  const doc=await send()
  assert.doesNotMatch(doc,/hidden-session|private-project|secret-user/)
  const first=await preview(doc)
  assert.equal(first.status,'new')
  assert.equal(await b.readWorkspace('target','slow'),null)
  await apply(doc,first)
  const dup=await preview(doc)
  assert.equal(dup.status,'same')
  assert.equal((await apply(doc,dup)).entry.updatedAt,dup.local.updatedAt)
  await writeA('v2')
  const next=await send()
  const update=await preview(next)
  assert.equal(update.status,'update')
  await apply(next,update)
  assert.equal((await preview(doc)).status,'older')
  await writeA('v3a')
  const remote=await send()
  const stale=await preview(remote)
  await b.writeWorkspace('target',{...demo,content:'v3b'})
  await assert.rejects(apply(remote,stale),/发生变化/)
  const conflict=await preview(remote)
  assert.equal(conflict.status,'conflict')
  await assert.rejects(apply(remote,conflict),/冲突/)
  assert.equal((await b.readWorkspace('target','slow')).content,'v3b')
  const merged=await apply(remote,conflict,{action:'merge',merged:{...demo,content:'v3a + v3b'}})
  assert.equal(merged.status,'merged')
  assert.equal((await preview(remote)).status,'older')
  const back=await b.exportDocument('workspaces','target','slow')
  assert.equal((await a.transfer('bots','author',back)).status,'update')
  await assert.rejects(preview(doc.replace('架构/实时','../etc')),/目录/)
})

test('实时 Bot 按工作区限制目录、正文、写入和关系查找，任务工具仅访问本任务',async t=>{
  const {store:memory}=await fixture(t)
  const env={memory,bot:{id:'robot',name:'Alice'},workspaceId:'a',conversationId:'private'}
  const call=(name,input)=>executeFastTool('fast_memory_'+name,{scope:'bot',...input},env)
  await call('write',demo)
  await memory.writeBot('robot',{...demo,id:'public',title:'通用记录'})
  assert.match(await call('list',{query:'FILE:src/loop.js'}),/slow/)
  env.workspaceId='b'
  assert.doesNotMatch(await memory.botPrompt('robot','b'),/slow/)
  assert.doesNotMatch(await call('list',{related_to:'public'}),/slow/)
  assert.doesNotMatch(await call('read',{id:'slow'}),/首字延迟/)
  assert.match(await call('write',demo),/不可用/)
  assert.equal((await memory.readBot('robot','slow')).workspaceId,'a')
  await runTaskMemory(memory,'T-1',{...demo,action:'write'},'robot')
  assert.match(await memory.taskPrompt('T-1'),/首字延迟/)
  assert.doesNotMatch(await runTaskMemory(memory,'T-2',{action:'list'},'robot'),/slow/)
  await assert.rejects(runTaskMemory(memory,null,{action:'read',id:'slow'},'robot'),/未绑定/)
})

test('HTTP 四个范围、当前用户隔离、导入预览和版本检查',async t=>{
  const {dir,store:memory}=await fixture(t)
  const store=new BotsStore({dir})
  const task=await store.createTask({title:'真实任务'})
  const api=createApi({ctx:{},store,service:{},memory,log:()=>{}})
  const server=http.createServer(api.handler)
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{
    api.dispose()
    await new Promise(resolve=>server.close(resolve))
  })
  const base='http://127.0.0.1:'+server.address().port+ROUTE_PREFIX
  async function request(path,body,actor='a',status=200){
    const res=await fetch(base+path,{method:body?'POST':'GET',body:body&&JSON.stringify(body),headers:{'x-dsh-user-id':actor}})
    const result=await res.json()
    assert.equal(res.status,status,JSON.stringify(result))
    return result
  }
  for(const prefix of ['/users/me','/tasks/'+task.id,'/bots/b','/workspaces/a']){
    await request(prefix+'/memories',demo,'a',201)
    assert.deepEqual(ids(await request(prefix+'/memories?query=src%2Floop.js')),['slow'])
    assert.equal((await request(prefix+'/memories/slow')).entry.content,demo.content)
  }
  assert.deepEqual(ids(await request('/users/me/memories',null,'b')),[])
  await request('/users/b/memories',null,'a',403)
  await request('/tasks/missing/memories',null,'a',404)
  const {document}=await request('/workspaces/a/memories/slow/export')
  const path='/workspaces/b/memories'
  const {incoming}=await request(path+'/~preview',{document})
  assert.deepEqual(ids(await request(path)),[])
  const data={document,action:'accept',expectedRevision:null,incomingRevision:incoming.revision}
  await request(path+'/~import',data)
  await request(path+'/~import',data,'a',400)
  assert.deepEqual(ids(await request(path+'?rebuild=1',{})),['slow'])
  await request(path,{...demo,expectedRevision:'stale'},'a',400)
})
