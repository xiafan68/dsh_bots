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

async function waitForDispatch(check) {
  for (let i=0; i<300; i++) {
    if (await check()) return
    await wait(10)
  }
  assert.fail('排队任务未按预期启动')
}

test('DSH 任务跨 Bot 和工作区共享五个名额，排队可补充、取消，旧回执不释放新名额', async t=>{
  const {store,service,bot,host,calls,prompts}=await setup(t)
  host.sessionController.state=()=>({running:true})
  const other=await store.createBot({name:'复核'})
  const tasks=await Promise.all(Array.from({length:9},(_,i)=>store.createTask({
    title:'检查'+i,workspaceId:i%2?'work':'home',assignee:i%2?bot.id:other.id,status:'todo',
  })))
  const results=await Promise.all(tasks.map(task=>service.dispatchTask(task.id,{byBotId:bot.id})))
  const active=results.filter(r=>r.roundId)
  assert.equal(active.length,5)
  assert.equal(results.filter(r=>r.ok && r.queued).length,4)
  assert.equal(calls.length,5)
  assert.equal(prompts.length,5)
  const waiting=(await store.listTasks()).filter(t=>t.pendingDispatch?.queueId)
    .sort((a,b)=>a.pendingDispatch.queueId-b.pendingDispatch.queueId)
  assert.equal(waiting.length,4)
  assert.ok(waiting.every(t=>!t.sessionId && !t.activeRoundId))
  const [first,canceled,next,last]=waiting
  assert.equal((await service.dispatchTask(first.id.toLowerCase())).queued,true)
  await store.addTaskSupplement(first.id,{text:'额外核实配置'})
  assert.equal((await service.steerTask(first.id,'额外核实配置')).mode,'recorded')
  await store.updateTask(canceled.id,{status:'canceled'})
  await service.finishRound(active[0].taskId,{expectedRoundId:active[0].roundId,silent:true})
  await waitForDispatch(()=>prompts.length===6)
  assert.match(prompts[5].content[0].text,/额外核实配置/)
  assert.equal((await store.getTask(first.id)).pendingDispatch,undefined)
  assert.equal(await service.finishRound(active[0].taskId,{expectedRoundId:active[0].roundId,silent:true}),null)
  await service.stopRound(active[1].taskId,{silent:true})
  await waitForDispatch(()=>prompts.length===7)
  assert.ok((await store.getTask(next.id)).activeRoundId)
  assert.equal((await store.getTask(canceled.id)).status,'canceled')
  assert.equal((await service.stopRound(last.id)).ok,true)
  await service.finishRound(active[2].taskId,{status:'failed',silent:true})
  assert.equal((await store.getTask(last.id)).pendingDispatch,undefined)
  assert.equal((await store.listTasks()).filter(t=>t.activeRoundId).length,4)
  assert.equal(calls.length,7)
  await service.dispose()
})

test('重载后恢复排队，启动失败继续补位，ACP 不占用 DSH 名额', async t=>{
  const {store,service,bot,host,prompts}=await setup(t)
  host.sessionController.state=()=>({running:true})
  const create=title=>store.createTask({title,workspaceId:'work',assignee:bot.id,status:'todo'})
  const external=await create('外部')
  await store.bindSession({sessionId:'external',botId:bot.id,taskId:external.id,kind:'task',acp:true})
  await store.startRound({taskId:external.id,botId:bot.id,sessionId:'external',runtimeType:'acp'})
  const running=[]
  for (let i=0;i<5;i++) running.push(await service.dispatchTask((await create('检查'+i)).id))
  assert.equal(prompts.length,5)
  const failed=await create('启动故障'), next=await create('稍后启动')
  for (const task of [failed,next]) assert.equal((await service.dispatchTask(task.id)).queued,true)
  await service.dispose()
  await store.finishRound(running[0].taskId,{status:'failed'})
  const restored=new BotsStore({dir:store.dir})
  await restored.load()
  const resumed=createService({ctx:{get:name=>host[name]},store:restored,log:()=>{}})
  const launch=host.sessionController.create
  host.sessionController.create=async req=>{
    host.sessionController.create=launch
    throw new Error('模拟启动失败')
  }
  resumed.scheduleDispatches()
  await waitForDispatch(()=>prompts.length===6)
  assert.equal((await restored.getTask(failed.id)).status,'blocked')
  assert.ok((await restored.getTask(next.id)).activeRoundId)
  assert.equal((await restored.listTasks()).filter(t=>t.activeRoundId).length,6)
  await resumed.dispose()
})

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

test('停用 Bot 后保留历史，但禁止新私聊和任务派发', async t => {
  const {store,service,bot}=await setup(t)
  await store.updateBot(bot.id,{archived:true})
  await assert.rejects(service.openBotChat(bot.id),/已停用/)
  const task=await store.createTask({title:'停用测试',assignee:bot.id,workspaceId:'work'})
  const result=await service.dispatchTask(task.id)
  assert.equal(result.ok,false)
  assert.match(result.error,/已停用|归档/)
  await store.updateBot(bot.id,{archived:false})
  assert.equal((await service.openBotChat(bot.id)).created,true)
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
  await assert.rejects(service.createWorkspaceChat(external.id,'work'),/dsh-agent-acp/)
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
  await store.updateBot(bot.id,{runtime:{kind:'acp',command:process.execPath,args:[agent,mode],model:'worker',effort:'high'}})
  acp=createAcpRuntime({store,service,storageDir:store.dir})
  service.setAcpRuntime(acp)
  const entries=new Map()
  const driver={
    has:id=>entries.has(id), busy:async()=>false, release:async id=>entries.delete(id), invalidate:async()=>{},
    async attach(entry) {
      if(entry.fresh) await entry.save()
      entries.set(entry.id,entry)
      setupData.agents.set(entry.id,{session:{id:entry.id}})
    },
  }
  await acp.mount(driver)
  return {...setupData,acp,entries,driver}
}

test('外部私聊按工作区复用，重置和工作区对话独立，重启恢复绑定',async t=>{
  const {acp,bot,store,service,work,entries,driver}=await external(t)
  const home=await service.openBotChat(bot.id)
  assert.equal(entries.get(home.sessionId).cwd,store.dir)
  const next=await service.openBotChat(bot.id,{workspaceId:'work'})
  assert.equal(entries.get(next.sessionId).cwd,work)
  assert.notEqual(home.sessionId,next.sessionId)
  assert.equal((await service.openBotChat(bot.id)).sessionId,next.sessionId)
  await assert.rejects(service.openBotChat(bot.id,{workspaceId:'missing'}),/不可用/)
  const fresh=await service.openBotChat(bot.id,{reset:true})
  const workspace=await service.createWorkspaceChat(bot.id,'work')
  assert.equal(new Set([home,next,fresh,workspace].map(x=>x.sessionId)).size,4)
  const binding=entries.get(fresh.sessionId)
  await binding.saveId('thread')
  await binding.onConfigured()
  await acp.unmount(driver)
  await acp.mount(driver)
  assert.equal(entries.get(fresh.sessionId).acpId,'thread')
  assert.equal(entries.get(fresh.sessionId).configured,true)
  assert.equal((await service.openBotChat(bot.id)).sessionId,fresh.sessionId)
})

test('ACP 任务继承模型和目录设置，旧轮次无法交回当前任务',async t=>{
  const {store,service,bot,work,entries,prompts}=await external(t)
  const task=await store.createTask({title:'任务',workspaceId:'work',additionalWorkspaceIds:['home'],assignee:bot.id})
  const created=await service.newTaskSession(task.id)
  const run=await service.dispatchTask(task.id)
  assert.equal(run.sessionId,created.sessionId)
  const entry=entries.get(run.sessionId)
  assert.equal(entry.model,'worker')
  assert.equal(entry.effort,'high')
  const launch=await entry.prepare()
  assert.equal(launch.cwd,work)
  assert.deepEqual(launch.additionalDirectories,[store.dir])
  assert.equal(prompts[0].sessionId,run.sessionId)
  await entry.onTurn({reason:{kind:'completed'},output:'OK'})
  assert.equal((await store.getTask(task.id)).status,'in_review')
  const next=await service.dispatchTask(task.id)
  assert.notEqual(next.sessionId,run.sessionId)
  await entry.onTurn({reason:{kind:'completed'},output:'stale'})
  assert.equal((await store.getTask(task.id)).activeRoundId,next.roundId)
  await entries.get(next.sessionId).onTurn({reason:{kind:'error',error:{message:'failed'}},output:''})
  assert.equal((await store.getTask(task.id)).status,'blocked')
  launch.release()
})

test('恢复中断的 ACP 轮次时标为受阻，不重复投递',async t=>{
  const {store,service,bot,driver,acp,prompts}=await external(t)
  const task=await store.createTask({title:'恢复',workspaceId:'home',assignee:bot.id})
  const launched=await service.dispatchTask(task.id)
  assert.ok(launched.ok)
  await acp.unmount(driver)
  await acp.mount(driver)
  assert.equal((await store.getTask(task.id)).status,'blocked')
  assert.equal(prompts.length,1)
})

test('空白工作区对话可切换外部 Bot、原生 Bot 和普通 DSH，不改写外部线程',async t=>{
  const {store,service,registry,host,bot,entries}=await external(t)
  const other=await store.createBot({name:'另一个引擎',runtime:{kind:'acp',command:process.execPath}})
  const native=await store.createBot({name:'原生'})
  const start=await service.createWorkspaceChat(bot.id,'work')
  const workspace=registry.list()[0]
  workspace.sessionIds=[start.sessionId]
  registry.list=()=>[workspace]
  const row={sessionId:start.sessionId,blank:true,running:false}
  host.sessionController.list=async()=>({items:[row]})
  const choose=id=>service.setWorkspaceBot(start.sessionId,id)
  await entries.get(start.sessionId).saveId('original-thread')
  assert.equal((await choose(bot.id)).sessionId,start.sessionId)
  const alternate=await choose(other.id)
  const ordinary=await choose(native.id)
  const plain=await choose(null)
  assert.equal(new Set([start,alternate,ordinary,plain].map(item=>item.sessionId)).size,4)
  assert.equal((await store.bindingFor(alternate.sessionId)).botId,other.id)
  assert.equal((await store.bindingFor(ordinary.sessionId)).botId,native.id)
  assert.equal(await store.bindingFor(plain.sessionId),null)
  assert.equal((await store.bindingFor(start.sessionId)).externalId,'original-thread')
  row.blank=false
  await assert.rejects(choose(null),/第一条消息/)
  row.blank=true
  await store.bindSession({sessionId:start.sessionId,kind:'task'})
  await assert.rejects(choose(other.id),/不能更换/)
})

test('默认 preset 为 chat 时，Bot 会话自动使用 standard，已有 chat 任务会话派发时自动重建，空白页选 Bot 自动切回 standard',async t=>{
  const {store,service,bot,registry,host,agents}=await setup(t)
  const createRequests=[]
  const sessionPresets=new Map()
  const selected=[]
  let defaultId='chat'
  host.agentPresets={
    get defaultId(){ return defaultId },
    config:{default:'standard'},
    list:async()=>[{id:'standard',order:1},{id:'chat',order:2},{id:'ptc',order:3}],
    composedPreset:ctx=>ctx && ctx.preset,
    presetForSession:session=>sessionPresets.get(session.id) ?? null,
    select:async(agent,preset)=>{
      selected.push({sessionId:agent.session.id,preset})
      sessionPresets.set(agent.session.id,preset)
      if(agent.ctx) agent.ctx.preset=preset
      return preset
    },
  }
  host.sessionController.create=async req=>{
    createRequests.push(req)
    const sessionId='p'+createRequests.length
    const preset=req.agentPreset || defaultId
    sessionPresets.set(sessionId,preset)
    agents.set(sessionId,{session:{id:sessionId,header:{agentPreset:preset}},ctx:{preset,get:()=>null}})
    return {sessionId,agentPreset:preset}
  }

  // 1. Default is chat: private chat, workspace bot chat and task dispatch all request standard; plain chat does not override.
  await service.openBotChat(bot.id)
  await service.createWorkspaceChat(bot.id,'work')
  await service.createWorkspaceChat(null,'work')
  const task=await store.createTask({title:'核对规范',workspaceId:'work',assignee:bot.id,status:'todo'})
  const first=await service.dispatchTask(task.id)
  assert.equal(first.ok,true)
  assert.deepEqual(createRequests,[
    {workspaceId:'home',agentPreset:'standard'},
    {workspaceId:'work',agentPreset:'standard'},
    {workspaceId:'work'},
    {workspaceId:'work',agentPreset:'standard'},
  ])

  // 2. Existing task session stuck on chat is automatically rebuilt on next dispatch.
  await store.finishRound(task.id,{status:'completed'})
  sessionPresets.set(first.sessionId,'chat')
  agents.get(first.sessionId).ctx.preset='chat'
  const second=await service.dispatchTask(task.id)
  assert.equal(second.ok,true)
  assert.notEqual(second.sessionId,first.sessionId)
  assert.equal(createRequests.at(-1).agentPreset,'standard')

  // 3. Full-capability user default (ptc) is preserved rather than forced to standard.
  defaultId='ptc'
  await service.createWorkspaceChat(bot.id,'work')
  assert.deepEqual(createRequests.at(-1),{workspaceId:'work',agentPreset:'ptc'})

  // 4. Selecting a native Bot on a blank chat-preset draft switches the draft to standard before attach.
  defaultId='chat'
  const workspace=registry.list()[0]
  const draftId='draft-chat'
  workspace.sessionIds=[draftId]
  registry.list=()=>[workspace]
  host.sessionController.list=async()=>({items:[{sessionId:draftId,blank:true,running:false}]})
  const order=[]
  const draftCtx={
    preset:'chat',
    get:name=>name==='systemPrompt'?{section(){order.push('attach:'+draftCtx.preset);return ()=>{}}}:null,
  }
  const draftAgent={session:{id:draftId,header:{agentPreset:'chat'}},ctx:draftCtx}
  sessionPresets.set(draftId,'chat')
  agents.set(draftId,draftAgent)
  await service.setWorkspaceBot(draftId,bot.id)
  assert.deepEqual(selected,[{sessionId:draftId,preset:'standard'}])
  assert.deepEqual(order,['attach:standard'])
})

test('新建内置任务会话只设置一次默认权限，重开、恢复、派发均保留手动修改',async t=>{
  const {store,service,bot,host,agents}=await setup(t)
  const writes=[]
  host.permissionPresets={async set(session,preset){writes.push([session.id,preset]);session.permission=preset}}
  const task=await store.createTask({title:'导出',workspaceId:'work',assignee:bot.id,status:'todo',conversationId:'rt-chat'})
  const first=await service.newTaskSession(task.id)
  assert.deepEqual(writes,[[first.sessionId,'danger-full-access']])
  const agent=agents.get(first.sessionId)
  agent.session.permission='read-only'
  await store.setTaskPermission('workspace-write')
  assert.equal((await service.state()).taskPermission,'workspace-write')
  service.detach(first.sessionId)
  await service.attach(agent)
  assert.equal((await service.openTaskSession(task.id)).ok,true)
  assert.equal((await service.dispatchTask(task.id)).sessionId,first.sessionId)
  assert.equal(agent.session.permission,'read-only')
  assert.equal(writes.length,1)
  const other=await store.createTask({title:'核实',workspaceId:'work',assignee:bot.id,status:'todo'})
  host.permissionPresets={async setPreset({sessionId,preset}){writes.push([sessionId,preset])}}
  const second=await service.newTaskSession(other.id)
  assert.deepEqual(writes[1],[second.sessionId,'workspace-write'])
  await store.setTaskPermission('inherit')
  const third=await service.newTaskSession(other.id)
  assert.notEqual(third.sessionId,second.sessionId)
  assert.equal(writes.length,2)
  await assert.rejects(store.setTaskPermission('other'),/不支持/)
  assert.equal(await store.taskPermission(),'inherit')
})

test('权限预设设置失败时停止派发，不降级成免审批',async t=>{
  const {store,service,bot,host,prompts}=await setup(t)
  await store.setTaskPermission('workspace-write')
  host.permissionPresets={async set(){throw new Error('拒绝变更权限')}}
  host.approval={setPolicy(){assert.fail('不可覆盖审批策略')}}
  const task=await store.createTask({title:'检查',workspaceId:'work',assignee:bot.id,status:'todo'})
  const result=await service.dispatchTask(task.id).catch(error=>({ok:false,error:error.message}))
  assert.equal(result.ok,false)
  assert.match(result.error,/拒绝变更权限/)
  assert.equal(prompts.length,0)
})
