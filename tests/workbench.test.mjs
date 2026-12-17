import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { createAcpRuntime } from '../src/acp/runtime.mjs'
import { workspaceScope } from '../src/workspaces.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotsStore, delegationGuide } from '../src/store.mjs'
import { createService } from '../src/service.mjs'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bots-workbench-'))
  t.after(() => rm(dir, {force:true, recursive:true}))
  const work=join(dir,'work')
  await mkdir(work)
  const store = new BotsStore({dir})
  const bot = await store.createBot({name:'开发', workspaceId:work})
  const calls = [], prompts = [], agents = new Map()
  const registry = {
    state:{defaultWorkspaceId:'home'},
    list:()=>[{id:'work',path:work}, {id:'home',path:dir}],
    resolveByPath:path=>registry.list().find(w=>w.path===path),
  }
  const host = {
    workspaceRegistry:registry,
    agents:{create:()=>assert.fail('unexpected raw session'), get:id=>agents.get(id),
      resume:async({resumeSessionId:id})=>agents.get(id)},
    sessionController:{
      create:async({workspaceId})=>{
        calls.push(workspaceId)
        const sessionId = 's'+calls.length
        agents.set(sessionId,{session:{id:sessionId}})
        return {sessionId}
      },
      prompt:async p=>prompts.push(p),
    },
  }
  const service = createService({ctx:{get:name=>host[name]},store,log:()=>{}})
  return {store,service,bot,registry,calls,prompts,host,agents,work}
}

test('任务用标题命名，私聊保留 Bot 名，只有精确匹配的旧自动标题才更新',async t=>{
  const {store,service,bot,host,agents}=await setup(t)
  const titles=new Map()
  host.sessionController.rename=async({sessionId,title})=>titles.set(sessionId,title)
  host.sessionTitle={
    get:session=>({title:titles.get(session.id)}),
    rename:(session,title)=>titles.set(session.id,title),
  }
  const dm=await service.openBotChat(bot.id)
  const task=await store.createTask({title:'对账差异分析',workspaceId:'work',assignee:bot.id,status:'todo'})
  const run=await service.newTaskSession(task.id)
  assert.equal(titles.get(dm.sessionId),bot.name)
  assert.equal(titles.get(run.sessionId),task.title)
  const agent=agents.get(run.sessionId)
  async function reopen(previous) {
    titles.set(run.sessionId,previous)
    service.detach(run.sessionId)
    await service.attach(agent)
    return titles.get(run.sessionId)
  }
  assert.equal(await reopen(bot.name+' · '+task.id),task.title)
  assert.equal(await reopen('我的自定义标题'),'我的自定义标题')
  assert.equal(await reopen(bot.name+' · T-9999'),bot.name+' · T-9999')
})

test('宿主提供会话恢复时保留 DSH 预设和技能提供者',async t=>{
  const {host,service,bot,agents}=await setup(t)
  const restored=[]
  host.sessionController.resolveAgent=async id=>{
    restored.push(id)
    return {agent:agents.get(id)}
  }
  host.agents.resume=()=>assert.fail('unexpected raw resume')
  const chat=await service.openBotChat(bot.id)
  assert.deepEqual(restored,[chat.sessionId])
})

test('技能目录按工作区和模型可调用性过滤，使用已打开的会话读取文件技能，不创建新会话',async t=>{
  const {host,service,calls,work}=await setup(t)
  const live={session:{id:'existing'}}
  host.skills={list:async({cwd,scope})=>[
    {name:'office',description:'文档',source:'bundled',path:'private'},
    {name:'manual',invocation:{modelInvocable:false}},
    ...(scope===live?[{name:'team',source:'user-agents'},{name:'session-only',source:'runtime'}]:[]),
    ...(cwd===work?[{name:'project',source:'project-dsh'}]:[]),
  ]}
  assert.equal((await service.skillCatalog()).scoped,false)
  host.agents.list=()=>[live]
  const base=await service.skillCatalog()
  assert.deepEqual(base.items.map(s=>s.name),['office','team'])
  assert.ok(!('path' in base.items[0]))
  const preview=await service.skillCatalog({workspaceId:'work'})
  assert.equal(preview.items[0].name,'project')
  assert.equal(preview.items[0].project,true)
  await assert.rejects(service.skillCatalog({workspaceId:'../other'}),/工作区不可用/)
  assert.deepEqual(calls,[])
})

test('技能留空时不限制，选定技能后允许当前任务项目技能，恢复默认后移除限制',async t=>{
  const {host,service,store,bot,agents,work}=await setup(t)
  const task=await store.createTask({title:'检查',workspaceId:'work',assignee:bot.id,status:'todo'})
  const run=await service.newTaskSession(task.id)
  const agent=agents.get(run.sessionId)
  let guard
  agent.ctx={get:name=>name==='tools'?{guard(fn){guard=fn;return ()=>{guard=undefined}}}:null}
  host.skills={list:({cwd,scope})=>{
    assert.equal(cwd,work)
    assert.equal(scope,agent)
    return [{name:'local',source:'project-agents'},{name:'other',source:'user-dsh'}]
  }}
  await store.updateBot(bot.id,{skills:['office']})
  await service.refreshBot(bot.id)
  const trySkill=name=>guard({name:'skill',arguments:{name}})
  assert.equal(trySkill('local'),undefined)
  assert.equal(trySkill('office'),undefined)
  assert.equal(trySkill('other').info.code,'SKILL_NOT_ALLOWED')
  await store.updateBot(bot.id,{skills:[]})
  await service.refreshBot(bot.id)
  assert.equal(guard,undefined)
})

test('私聊并发打开、跨工作区复用、显式重置与缺失默认工作区',async t=>{
  const {store,service,bot,registry,calls,work} = await setup(t)
  const open=()=>service.openBotChat(bot.id,{cwd:work})
  const [a,b] = await Promise.all([open(),open()])
  assert.equal(a.sessionId,b.sessionId)
  assert.deepEqual(calls,['home'])
  assert.equal((await store.bindingFor(a.sessionId)).workspaceId,'home')
  assert.equal((await store.getBot(bot.id)).workspaceId,work)
  registry.state.defaultWorkspaceId='work'
  assert.equal((await open()).sessionId,a.sessionId)
  const c=await service.openBotChat(bot.id,{reset:true})
  assert.notEqual(c.sessionId,a.sessionId)
  assert.deepEqual(calls,['home','work'])
  registry.state.defaultWorkspaceId=null
  await assert.rejects(service.openBotChat(bot.id,{reset:true}),/默认工作区/)
  assert.equal((await open()).sessionId,c.sessionId)
})

test('工作区新对话每次独立，跨区不复用、不接管私聊、不授予任务权限',async t=>{
  const {store,service,bot,registry,calls,host,agents,prompts}=await setup(t)
  const policies=[]
  host.approval={setPolicy:(agent,value)=>policies.push(value)}
  const dm=await service.openBotChat(bot.id)
  const a=await service.createWorkspaceChat(bot.id,'work')
  const b=await service.createWorkspaceChat(bot.id,'work')
  const c=await service.createWorkspaceChat(bot.id,'home')
  assert.equal(new Set([dm,a,b,c].map(chat=>chat.sessionId)).size,4)
  assert.deepEqual(calls,['home','work','work','home'])
  assert.equal((await service.openBotChat(bot.id)).sessionId,dm.sessionId)
  assert.equal((await store.bindingFor(dm.sessionId)).kind,'private')
  assert.deepEqual(await store.bindingFor(a.sessionId),{...a,kind:'workspace',taskId:null})
  assert.equal((await service.botForSession(c.sessionId)).id,bot.id)
  assert.deepEqual(await store.listTasks(),[])
  assert.deepEqual(prompts,[])
  service.detach(a.sessionId)
  await service.attach(agents.get(a.sessionId))
  assert.deepEqual(policies,[])
  registry.state.defaultWorkspaceId=null
  await assert.rejects(service.createWorkspaceChat(bot.id,''),/请选择工作区/)
  await assert.rejects(service.createWorkspaceChat(bot.id,'deleted'),/不可用/)
  await assert.rejects(service.createWorkspaceChat('deleted','work'),/找不到/)
  const external=await store.createBot({name:'外部',runtime:{kind:'acp',agentId:'codex'}})
  await assert.rejects(service.createWorkspaceChat(external.id,'work'),/原生 Bot/)
  await store.updateBot(external.id,{runtime:null,archived:true})
  await assert.rejects(service.createWorkspaceChat(external.id,'work'),/找不到/)
  assert.equal(calls.length,4)
  host.sessionController.create=async()=>{throw new Error('宿主拒绝创建')}
  await assert.rejects(service.createWorkspaceChat(bot.id,'work'),/宿主拒绝创建/)
})

test('在新会话原地选择、更换和取消 Bot，恢复时保留角色，已有对话和任务禁止改绑',async t=>{
  const {store,service,bot,registry,calls,host,agents}=await setup(t)
  const reviewer=await store.createBot({name:'审查',systemPrompt:'检查代码质量',skills:['review']})
  const workspace=registry.list()[0]
  const sessionId='draft'
  workspace.sessionIds=[sessionId]
  registry.list=()=>[workspace]
  const row={sessionId,blank:true,running:false}
  host.sessionController.list=async()=>({items:[row]})
  let persona,guard
  const services={
    systemPrompt:{section({text}){assert.equal(persona,undefined);persona=text;return ()=>{persona=undefined}}},
    tools:{guard(fn){guard=fn;return ()=>{guard=undefined}}},
  }
  const agent={session:{id:sessionId},ctx:{get:name=>services[name]}}
  agents.set(sessionId,agent)
  const choose=id=>service.setWorkspaceBot(sessionId,id)
  await service.attach(agent)
  await choose(bot.id)
  assert.match(persona,/开发/)
  assert.doesNotMatch(persona,/固定私聊|用户不直接跟你对话/)
  await choose(reviewer.id)
  assert.match(persona,/检查代码质量/)
  assert.equal(guard({name:'skill',arguments:{name:'other'}}).info.code,'SKILL_NOT_ALLOWED')
  assert.equal((await store.bindingFor(sessionId)).workspaceId,'work')
  assert.equal((await store.getBot(reviewer.id)).sessionId,null)
  service.detach(sessionId)
  await service.attach(agent)
  assert.match(persona,/检查代码质量/)
  row.blank=false
  await assert.rejects(choose(null),/第一条消息/)
  row.blank=true
  row.running=true
  await assert.rejects(choose(bot.id),/第一条消息/)
  row.running=false
  assert.equal((await service.botForSession(sessionId)).id,reviewer.id)
  await choose(null)
  assert.equal(persona,undefined)
  assert.equal(guard,undefined)
  assert.equal(await store.bindingFor(sessionId),null)
  for (const kind of ['private','task']) {
    await store.bindSession({sessionId,botId:bot.id,kind})
    await assert.rejects(choose(reviewer.id),/不能更换/)
    await assert.rejects(choose(null),/不能更换/)
    assert.equal((await store.bindingFor(sessionId)).kind,kind)
  }
  await assert.rejects(service.setWorkspaceBot('missing',bot.id),/所属的工作区/)
  assert.deepEqual(calls,[])
})

test('私聊转委托，派发隔离、对齐要求、返工复用、换主责分开会话',async t=>{
  const {store,service,bot,calls,prompts} = await setup(t)
  const dm=await service.openBotChat(bot.id)
  const task=await store.createTask({title:'对比选项',alignment:'explore',sourceSessionId:dm.sessionId,
    workspaceId:'work',assignee:bot.id,status:'todo',humanReview:true})
  assert.equal(task.sessionId,null)
  const [a,b]=await Promise.all([service.dispatchTask(task.id),service.dispatchTask(task.id)])
  assert.equal(a.ok,true)
  assert.equal(b.ok,false)
  assert.notEqual(a.sessionId,dm.sessionId)
  assert.deepEqual(calls,['home','work'])
  assert.match(prompts[0].content[0].text,/不自行实施/)
  const done=await store.finishRound(task.id,{result:'**选择 A**'})
  assert.equal((await service.dispatchTask(task.id,{byBotId:bot.id})).ok,false)
  const reply=await store.reviewTask(task.id,{action:'reply',text:'再比较 B',expectedUpdatedAt:done.task.updatedAt})
  assert.equal(reply.status,'todo')
  assert.equal(prompts.length,1)
  assert.equal((await service.dispatchTask(task.id)).sessionId,a.sessionId)
  assert.match(prompts[1].content[0].text,/再比较 B/)
  assert.equal((await store.getTask(task.id)).feedback,'')
  await store.finishRound(task.id,{status:'failed',note:'需要决定'})
  const other=await store.createBot({name:'审核'})
  await store.updateTask(task.id,{assignee:other.id})
  const next=await service.dispatchTask(task.id)
  assert.notEqual(next.sessionId,a.sessionId)
  assert.deepEqual(calls,['home','work','work'])
  assert.equal((await store.bindingFor(dm.sessionId)).kind,'private')
  const {rounds}=await service.state()
  assert.equal(rounds.length,3)
  assert.equal(rounds[0].note,'**选择 A**')
})

test('决定和验收只写入所见版本，重复提交、空答复、过期编辑都不会覆盖新内容',async t=>{
  const {store} = await setup(t)
  const task=await store.createTask({title:'验收',status:'blocked',alignment:'unknown'})
  assert.match(delegationGuide(task),/关键决定/)
  const review=(action,text,version=task.updatedAt)=>store.reviewTask(task.id,{action,text,expectedUpdatedAt:version})
  assert.equal(await review('accept'),null)
  assert.equal(await review('reply','  '),null)
  assert.equal((await review('reply','按 A 推进')).status,'todo')
  const latest=await store.updateTask(task.id,{status:'in_review',result:'完成'})
  await assert.rejects(store.updateTask(task.id,{title:'过期',expectedUpdatedAt:task.updatedAt}),/刚刚更新/)
  assert.equal(await review('accept'),null)
  assert.equal((await review('accept','',latest.updatedAt)).status,'done')
  assert.equal(await review('accept','',latest.updatedAt),null)
  assert.equal((await store.getTask(task.id)).comments.length,2)
})

test('主工作区失效、附加目录失效或默认工作区缺失时禁止派发，不回退进程目录', async t => {
  const {service, store, bot, calls, registry, work} = await setup(t)
  const task = await store.createTask({title:'目录保护', workspaceId:'deleted', assignee:bot.id})
  assert.equal((await service.dispatchTask(task.id)).ok,false)
  assert.equal((await service.newTaskSession(task.id)).ok,false)
  assert.equal((await store.getTask(task.id)).activeRoundId,null)
  await store.updateTask(task.id,{workspaceId:'work',additionalWorkspaceIds:['invalid']})
  assert.match((await service.dispatchTask(task.id)).error,/附加工作区/)
  assert.deepEqual(calls,[])
  await assert.rejects(workspaceScope(registry.list(), tmpdir()),/主工作区/)
  await assert.rejects(workspaceScope(registry.list(), null),/默认工作区/)
  await rm(work,{recursive:true})
  await assert.rejects(workspaceScope(registry.list(), 'work'),/无法访问/)
})

test('DSH 执行会话的主目录保持唯一，附加目录随任务提示传递', async t => {
  const {service,store,bot,calls,prompts,work}=await setup(t)
  const task=await store.createTask({title:'联调',assignee:bot.id,workspaceId:'home',additionalWorkspaceIds:['home','work','work']})
  assert.deepEqual(task.additionalWorkspaceIds,['work'])
  assert.ok((await service.dispatchTask(task.id)).ok)
  assert.deepEqual(calls,['home'])
  assert.ok(prompts[0].content[0].text.includes(work))
  assert.deepEqual((await store.updateTask(task.id,{workspaceId:'work'})).additionalWorkspaceIds,[])
})

async function external(t, mode='standard') {
  let acp
  t.after(async()=>acp?.dispose())
  const setupData=await setup(t)
  const {store,bot,service}=setupData
  const agent=fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs',import.meta.url))
  await store.updateBot(bot.id,{runtime:{kind:'acp',command:process.execPath,args:[agent,mode]}})
  acp=createAcpRuntime({store,service,storageDir:store.dir})
  service.setAcpRuntime(acp)
  async function finished(id) {
    for(let i=0;i<250;i++) {
      const run=acp.getRun(id)
      if (run?.endedAt) return run
      await wait(20)
    }
    assert.fail('ACP did not finish')
  }
  return {...setupData,acp,finished}
}

test('外部私聊跟随默认工作区，切换后隔离上下文，不改变任务目录，拒绝旧窗口发送',async t=>{
  const {acp,bot,store,service,work,finished,registry}=await external(t)
  const home=await service.openBotChat(bot.id)
  assert.equal(home.cwd,store.dir)
  const prior=await acp.sendChat(bot.id,'CHECK_DELIVERY',home)
  assert.equal(JSON.parse((await finished(prior.id)).output).session.cwd,store.dir)
  const next=await service.openBotChat(bot.id,{workspaceId:'work'})
  assert.equal(next.cwd,work)
  assert.equal(next.lastRunId,null)
  assert.equal((await store.getBot(bot.id)).chatWorkspaceId,'work')
  assert.equal((await service.openBotChat(bot.id)).cwd,work)
  await assert.rejects(acp.sendChat(bot.id,'stale',home),/已变化/)
  await assert.rejects(service.openBotChat(bot.id,{workspaceId:'missing'}),/不可用/)
  assert.equal((await acp.openChat(bot.id)).cwd,work)
  await service.openBotChat(bot.id,{workspaceId:''})
  assert.equal((await store.getBot(bot.id)).workspaceId,work)
  registry.state.defaultWorkspaceId='work'
  assert.equal((await acp.openChat(bot.id)).cwd,work)
  registry.state.defaultWorkspaceId=null
  await assert.rejects(acp.sendChat(bot.id,'no default'),/默认工作区/)
})

test('ACP 主目录同时用于子进程和 session/new，附加目录只传给当前任务',async t=>{
  const {store,service,bot,work,finished,acp}=await external(t)
  const task=await store.createTask({title:'CHECK_DELIVERY',workspaceId:'home',additionalWorkspaceIds:['work'],assignee:bot.id})
  const run=await service.dispatchTask(task.id)
  const done=await finished(run.runId)
  const {session,prompt}=JSON.parse(done.output)
  assert.equal(session.processCwd,store.dir)
  assert.equal(session.cwd,store.dir)
  assert.deepEqual(session.additionalDirectories,[work])
  assert.ok(prompt.includes(work))
  const chat=await acp.sendChat(bot.id,'CHECK_DELIVERY')
  assert.equal(JSON.parse((await finished(chat.id)).output).session.additionalDirectories,undefined)
})

test('引擎不支持附加工作区时中止并标记受阻，不按缺省目录继续',async t=>{
  const {store,bot,service,finished}=await external(t,'single')
  const task=await store.createTask({title:'CHECK_DELIVERY',workspaceId:'work',additionalWorkspaceIds:['home'],assignee:bot.id})
  const run=await service.dispatchTask(task.id)
  const final=await finished(run.runId)
  assert.equal(final.status,'failed')
  assert.match(final.error,/不支持附加工作区/)
  assert.equal((await store.getTask(task.id)).status,'blocked')
})
