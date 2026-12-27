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
import { evaluateMemories, evidenceText, reviewBatches } from '../src/realtime/memory-review.mjs'
import { memoryReviewContext } from '../src/realtime/prompts.mjs'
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
  assert.match(prompts[0], /只作证据/)
  assert.match(prompts[0], /与当前逻辑冲突/)
  assert.match(prompts[1], /SYSTEM=新逻辑：只按最新配置判断/)
  assert.match(prompts[1], /历史记忆/)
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
      return input.systemText.includes('记忆编辑') ? '{"entries":[]}' : '{"updates":[]}'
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
  const personal='/users/me/memories'
  const {entry}=await request(personal+'/slow')
  await request(personal+'/~archive',{id:entry.id,revision:'wrong'},'a',400)
  await request(personal+'/~archive',{id:entry.id,revision:entry.revision})
  assert.deepEqual(ids(await request(personal)),[])
  assert.deepEqual((await request(personal+'/~history',null,'b')).items,[])
  const [snapshot]=(await request(personal+'/~history')).items
  const restore={action:'restore',expected:null,key:snapshot.key}
  await request(personal+'/~resolve',restore,'b',400)
  await request(personal+'/~resolve',restore)
  assert.deepEqual(ids(await request(personal)),['slow'])
  await request(personal+'/~resolve',restore,'a',400)
})

test('真实会话按完成事件增量整理，过滤内部回执、中断、草稿，跨重启和失败重试不丢轮次', async t => {
  const {dir,store:memory} = await fixture(t)
  const bot = {id:'bot-scan'}
  const events = []
  const add = (type, data) => events.push({seq:events.length,time:Date.now(),type,data})
  const text = (value, kind='user') => ({source:{kind}, content:[{type:'text',text:value}]})
  function push(turn, reason, prompt) {
    add('turn/start',{turn})
    add('user/message',text('内部通知','dsh-bots-realtime'))
    add('user/message',text('【系统事件】\n【DSH 技能目录已更新】内部目录'))
    if (prompt) add('user/message',text(prompt))
    add('tool/result',{message:text('原始工具回执')})
    add('assistant/message',{message:text('未发送草稿'),interrupted:true})
    if (reason) add('turn/end',{turn,reason:{kind:reason}})
  }
  push(1,'completed','真实请求：今后的报告优先附上目录。')
  push(2,'aborted','中断消息')
  push(3,'completed')
  const boundary = events.length
  push(4,null,'稍后提交')
  const ranges = [], batches = []
  const options = {
    storageDir:dir, memory, store:{
      listBots:async()=>[bot], getBot:async()=>bot,
      listBindings:async()=>[{sessionId:'rt-1',botId:bot.id,realtime:true,kind:'private',workspaceId:'ws'}],
    },
    sessionFor:()=>({snapshotEvents(from){ranges.push(from);return events.slice(from)}}),
    review:async({data})=>{
      if (JSON.parse(data).candidates) return JSON.stringify({keep:[{index:1,content:'报告优先附上目录。'}]})
      batches.push(data)
      if (batches.length === 1) return '{}'
      if (batches.length > 2) return '{"entries":[]}'
      const item={basis:'explicit',evidence:[[1,'今后的报告优先附上目录']],title:'格式',content:'报告优先附上目录。',memory_type:'preference'}
      return JSON.stringify({entries:[{...item,scope:'user'},{...item,scope:'bot'}]})
    },
  }
  const first = createMemoryMaintenance(options)
  assert.equal((await first.compactBot(bot.id)).retained,1)
  first.dispose()
  const next = createMemoryMaintenance(options)
  t.after(()=>next.dispose())
  const retry = await next.compactBot(bot.id)
  assert.equal(retry.candidates,1)
  assert.equal(retry.reviewed,1)
  assert.equal((await memory.listBot(bot.id))[0].workspaceId,'ws')
  assert.match(batches[0],/真实请求/)
  assert.doesNotMatch(batches[0],/内部|中断|工具回执|草稿|稍后提交/)
  assert.equal(batches[0],batches[1])
  add('turn/end',{turn:4,reason:{kind:'completed'}})
  const [a,b] = await Promise.all([next.compactBot(bot.id),next.compactBot(bot.id)])
  assert.deepEqual([a.reviewed,b.reviewed],[1,0])
  assert.match(batches[2],/稍后提交/)
  assert.deepEqual(ranges,[0,boundary,boundary,0,events.length])
  assert.deepEqual(JSON.parse(batches[2]).rounds.map(row=>row.user),['真实请求：今后的报告优先附上目录。','稍后提交'])
  assert.equal(batches.length,3)
})

test('长会话按实际正文分窗，连续边界仅衔接两轮，间隔过长不带入，覆盖每个新轮次一次',()=>{
  const items = Array.from({length:50},(_,i)=>({conversationId:'a',key:'a:'+i,userText:'消息'+i,at:i*1000}))
  const batches = [...reviewBatches(items)]
  assert.deepEqual(batches.map(b=>[b.batch.length,b.overlap]),[[48,0],[4,2]])
  assert.deepEqual(batches.flatMap(b=>b.batch.slice(b.overlap)),items)
  for (const item of items.slice(48)) item.at += 3600000
  assert.equal([...reviewBatches(items)][1].overlap,0)
  for (const item of items) item.userText='很长'.repeat(750)
  for(const {batch} of reviewBatches(items)) assert.ok(JSON.stringify(batch).length<=12000)
})

test('提炼只读用户证据，去除外部引用、代码、口令、语音碎片，保留长文本末尾的更正',async t=>{
  const text=evidenceText('> 引用原文\n```log\n工具日志\n```\npassword=topsecret\n'+'内容'.repeat(1500)+'最后改为按月汇总')
  assert.doesNotMatch(text,/引用原文|工具日志|topsecret/)
  assert.ok(text.length<=1500)
  assert.match(text,/最后改为按月汇总$/)
  const bot={id:'demo',runtime:{realtimeMode:'native',adaptive:{prompt:'按照项目规则'},slowPrompt:'旧提示'}}
  assert.match(memoryReviewContext(bot),/按照项目规则/)
  assert.doesNotMatch(memoryReviewContext(bot),/旧提示|fast_delegate/)
  const turns=[],add=(type,data)=>turns.push({type,data,time:Date.now(),seq:turns.length})
  add('turn/start',{turn:1})
  add('user/message',{source:{kind:'user',rpcId:'dxbv1:sample'},content:'语音误触'})
  add('user/message',{source:{kind:'user'},content:'> 外部资料\n请先核对'})
  add('assistant/message',{message:{content:'助手自行推断'}})
  add('turn/end',{turn:1,reason:{kind:'completed'}})
  const prompts=[]
  const maintenance=createMemoryMaintenance({
    memory:{},store:{getBot:async()=>bot,listBindings:async()=>[{realtime:true,kind:'private',sessionId:'a',botId:bot.id}]},
    sessionFor:()=>({snapshotEvents:from=>turns.slice(from)}),
    review:async({data})=>{prompts.push(data);return '{"entries":[]}'},
  })
  t.after(()=>maintenance.dispose())
  await maintenance.compactBot(bot.id)
  await maintenance.compactBot(bot.id)
  assert.equal(prompts.length,1)
  assert.deepEqual(JSON.parse(prompts[0]).rounds,[{round:1,session:1,user:'请先核对'}])
})

test('错误轮号、编造引文、同一轮重试、仅旧证据和越权范围都不能生成可写候选',async()=>{
  const items=['对比甲时列单位','对比乙时列单位','对比乙时列单位'].map((userText,i)=>({userText,key:'a:'+i}))
  const entry={title:'单位',basis:'pattern',memory_type:'preference',scope:'bot',content:'对比时列单位。'}
  let calls=0
  const entries=await evaluateMemories({items,overlap:1,previous:[],ask:async()=>{
    calls++
    return JSON.stringify({entries:[
      {...entry,evidence:[[1,'对比甲'],[4,'对比乙']]},
      {...entry,evidence:[[1,'对比甲'],[2,'从今往后']]},
      {...entry,evidence:[[2,'对比乙'],[2,'列单位']]},
      {...entry,evidence:[[2,'对比乙'],[3,'列单位']]},
      {...entry,evidence:[[1,'对比甲']],basis:'explicit'},
      {...entry,evidence:[[2,'列单位']],basis:'explicit',scope:'user'},
      {...entry,evidence:[[2,'列单位']],basis:'explicit',scope:'workspace',memory_type:'fact'},
    ]})
  }})
  assert.equal(calls,1)
  assert.deepEqual(entries,[])
})

test('复核只看证据邻文，拒绝后不写，故障可重试，来源与类型只能来自原提案',async t=>{
  const bot={id:'bot'}, written=[],calls=[]
  let verdict=null
  const maintenance=createMemoryMaintenance({
    store:{getBot:async()=>bot}, memory:{writeBot:async(id,row)=>written.push(row)},
    review:async({data})=>{
      const payload=JSON.parse(data)
      calls.push(payload)
      if (payload.candidates) return verdict
      return JSON.stringify({entries:[{title:'周报',content:'周报列风险。',memory_type:'preference',scope:'bot',
        basis:'explicit',evidence:[[1,'今后周报列风险']]}]})
    },
  })
  t.after(()=>maintenance.dispose())
  for(const [i,userText] of ['今后周报列风险','继续','另一件事'].entries())
    await maintenance.observeRound({conversationId:'a',bot,turn:i+1,userText,assistantText:'已收到'+i})
  assert.equal((await maintenance.compactBot(bot.id)).retained,3)
  assert.equal(written.length,0)
  assert.doesNotMatch(JSON.stringify(calls[0]),/已收到/)
  assert.match(JSON.stringify(calls[1]),/已收到0/)
  assert.doesNotMatch(JSON.stringify(calls[1]),/另一件事|已收到2/)
  verdict=JSON.stringify({keep:[{index:1,scope:'workspace',memory_type:'decision',content:'每周报告列出风险。'}]})
  assert.equal((await maintenance.compactBot(bot.id)).reviewed,3)
  assert.deepEqual(written.map(row=>[row.content,row.source,row.memoryType]),[['每周报告列出风险。','a:1','preference']])
  verdict='{"keep":[]}'
  await maintenance.observeRound({conversationId:'a',bot,turn:4,userText:'今后周报列风险'})
  assert.equal((await maintenance.compactBot(bot.id)).candidates,0)
  assert.equal(written.length,1)
})

test('只在同一工作区比较完整记忆，保留手写条目，未变化时不重复调用模型', async t => {
  const {dir,store:memory}=await fixture(t)
  const bot={id:'helper'}
  const write=(id,workspaceId,updatedBy)=>memory.writeBot(bot.id,{id,title:id,workspaceId,updatedBy,content:'完整正文'.repeat(40)})
  await write('manual','ws','human')
  await write('auto','ws','memory-maintenance(helper)')
  await write('other','another','human')
  const calls=[]
  const runner=createMemoryMaintenance({storageDir:dir,memory,store:{getBot:async()=>bot,listBots:async()=>[bot]},
    review:async({data})=>{
      calls.push(JSON.parse(data))
      return '{"updates":[{"id":"manual","remove_ids":["auto","other"]}]}'
    }})
  t.after(()=>runner.dispose())
  assert.equal((await runner.compactBot(bot.id)).compacted,1)
  assert.equal(calls[0].length,2)
  assert.equal(calls[0][0].content,'完整正文'.repeat(40))
  assert.deepEqual((await memory.listBot(bot.id)).map(r=>r.id).sort(),['manual','other'])
  assert.deepEqual((await memory.history('bots',bot.id)).items.map(x=>x.entry.id),['auto'])
  await runner.compactBot(bot.id)
  assert.equal(calls.length,1)
})

const generated={id:'weekly',title:'周报',content:'周报用 PDF。',memoryType:'preference',updatedBy:'memory-maintenance(b)',evidenceAt:1}
function adjustment(t,memory,action,content,overrides={}) {
  const bot={id:'b'}
  const runner=createMemoryMaintenance({memory,store:{getBot:async()=>bot},review:async({data})=>{
    const input=JSON.parse(data)
    if (Array.isArray(input)) return '{"updates":[]}'
    if (input.candidates) return JSON.stringify({keep:[{index:1,action,target:1,content,...overrides.review}]})
    return JSON.stringify({entries:[{action,target:1,basis:'explicit',scope:'bot',memory_type:'preference',
      title:'周报',content,evidence:[[1,content]],...overrides.entry}]})
  }})
  t.after(()=>runner.dispose())
  return async()=>{
    await runner.observeRound({bot,conversationId:'session',turn:2,userText:content,workspaceId:overrides.workspaceId||null})
    return runner.compactBot(bot.id)
  }
}

test('明确更正留旧版，用原 ID 更新，恢复时先备份，不覆盖上一次查看后发生的修改',async t=>{
  const {store:m,dir}=await fixture(t)
  await m.writeBot('b',generated)
  const run=adjustment(t,m,'replace','以后周报改用 HTML。')
  assert.equal((await run()).updated,1)
  assert.match(await m.botPrompt('b'),/HTML/)
  assert.doesNotMatch(await m.botPrompt('b'),/PDF/)
  assert.deepEqual(ids(await m.search('bots','b',{query:'PDF'})),[])
  const reopened=createMemoryStore({dir})
  const [old]=(await reopened.history('bots','b')).items
  assert.equal(old.entry.content,generated.content)
  assert.equal(old.reason,'replace')
  await m.writeBot('b',{...generated,content:'周报用表格。',updatedBy:'human'})
  await assert.rejects(m.resolve('bots','b',{...old,action:'restore'},'管理者'),/刷新/)
  const [fresh]=(await m.history('bots','b')).items
  await m.resolve('bots','b',{...fresh,action:'restore'},'管理者')
  assert.equal((await m.readBot('b','weekly')).content,generated.content)
  assert.equal((await m.history('bots','b')).items[0].entry.content,'周报用表格。')
})

test('废止退出索引并可恢复，模型省略目标编号时保留原轮次',async t=>{
  const {store:m}=await fixture(t)
  await m.writeBot('b',generated)
  const content='以后取消周报格式要求。'
  assert.equal((await adjustment(t,m,'retire',content,{entry:{target:null}})()).retained,1)
  assert.equal((await adjustment(t,m,'retire',content)()).retired,1)
  assert.equal(await m.botPrompt('b'),'')
  assert.equal(await m.readBot('b','weekly'),null)
  const [item]=(await m.history('bots','b')).items
  assert.equal(item.reason,'retire')
  await m.resolve('bots','b',{...item,action:'restore'},'管理者')
  assert.match(await m.botPrompt('b'),/PDF/)
})

test('模糊冲突待确认，保留手写和更新证据，显式采纳和忽略分别生效',async t=>{
  for (const [action,fields] of [['conflict',{}],['replace',{updatedBy:'管理员'}],['merge',{evidenceAt:Date.now()+60000}]]) {
    const {store:m}=await fixture(t)
    await m.writeBot('b',{...generated,...fields})
    const run=adjustment(t,m,action,'周报改成网页。')
    assert.equal((await run()).pending,1)
    await run()
    const {items}=await m.history('bots','b')
    assert.equal(items.length,1)
    assert.doesNotMatch(await m.botPrompt('b'),/网页/)
    const accept=action==='conflict'
    await m.resolve('bots','b',{...items[0],action:accept?'accept':'dismiss'},'管理者')
    assert.equal((await m.readBot('b','weekly')).content,accept?'周报改成网页。':generated.content)
    assert.equal((await m.history('bots','b')).items.length,accept?1:0)
  }
})

test('跨范围、审核目标不一致和被引用的条目不能被自动覆盖',async t=>{
  const {store:m}=await fixture(t)
  await m.writeBot('b',generated)
  for (const opts of [{workspaceId:'ws'},{review:{target:2}},{entry:{memory_type:'guidance'}}]) {
    const result=await adjustment(t,m,'replace','改用网页。',opts)()
    assert.equal(result.updated+result.pending+result.candidates,0)
  }
  await m.writeBot('b',{title:'引用',content:'链接',relations:['RELATED:weekly']})
  const old=await m.readBot('b','weekly')
  const fields={title:'周报',content:'周报用网页。'}
  assert.equal((await m.reconcile('bots','b',{target:old,fields,action:'replace',evidenceAt:2})).pending,1)
  await m.writeBot('b',{...generated,content:'已修改。'})
  const [stale]=(await m.history('bots','b')).items
  assert.equal(stale.stale,true)
  await assert.rejects(m.resolve('bots','b',{...stale,action:'accept'},'人'),/刷新/)
  await assert.rejects(m.reconcile('bots','b',{target:old,fields,action:'replace',evidenceAt:3}),/刷新/)
})

test('互补的短记忆合并后两份原文都可恢复，未变更不再请求',async t=>{
  const {store:m}=await fixture(t)
  await m.writeBot('b',generated)
  await m.writeBot('b',{...generated,id:'risks',content:'周报首页列风险。'})
  await m.writeBot('b',{...generated,id:'other',content:'故障复盘用表格。'})
  let calls=0
  const runner=createMemoryMaintenance({memory:m,store:{getBot:async()=>({id:'b'})},review:async()=>{
    calls++
    return JSON.stringify({updates:[{id:'weekly',remove_ids:['risks'],content:'周报用 PDF，首页列风险。'}]})
  }})
  t.after(()=>runner.dispose())
  assert.equal((await runner.compactBot('b')).compacted,1)
  assert.equal((await m.readBot('b','weekly')).content,'周报用 PDF，首页列风险。')
  assert.equal((await m.history('bots','b')).items.length,2)
  await runner.compactBot('b')
  assert.equal(calls,1)
})

test('仅工具读取自动经验才延后复查，扫描、索引、管理页和长期偏好不参与计时',async t=>{
  const {store:m,dir}=await fixture(t)
  const {updatedAt}=await m.writeBot('b',{...generated,memoryType:'guidance'})
  await m.writeBot('b',{...generated,id:'pref'})
  const now=updatedAt+90*86400000
  const idle=async()=>(await m.history('bots','b',now)).idle.map(r=>r.entry.id)
  await m.botPrompt('b')
  await m.readBot('b','weekly')
  await m.search('bots','b',{query:'PDF',rebuild:true})
  await readFile(join(dir,'bots','b','weekly.md'))
  assert.deepEqual(await idle(),['weekly'])
  assert.equal(await m.readBot('b','missing',null,true),null)
  assert.deepEqual(await idle(),['weekly'])
  await m.readBot('b','weekly',null,true)
  assert.deepEqual(await idle(),[])
  assert.equal((await m.listBot('b')).length,2)
})

test('两条已有记忆冲突时只提示，冲突优先于同一批的合并请求，选择后归档另一条',async t=>{
  const {store:m}=await fixture(t)
  await m.writeBot('b',generated)
  await m.writeBot('b',{...generated,id:'other',content:'周报只用 HTML。'})
  const runner=createMemoryMaintenance({memory:m,store:{getBot:async()=>({id:'b'})},review:async()=>
    JSON.stringify({conflicts:[['other','weekly']],updates:[{id:'weekly',remove_ids:['other']}]})})
  t.after(()=>runner.dispose())
  const result=await runner.compactBot('b')
  assert.equal(result.pending,1)
  assert.equal(result.compacted,0)
  assert.equal((await m.listBot('b')).length,2)
  const [item]=(await m.history('bots','b')).items
  assert.equal(item.suggestion.action,'compare')
  await m.resolve('bots','b',{...item,action:'keepFirst'},'管理者')
  assert.deepEqual((await m.listBot('b')).map(r=>r.id),[item.entry.id])
  assert.equal((await m.history('bots','b')).items[0].entry.id,item.other.id)
})
