import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotsStore, delegationGuide } from '../src/store.mjs'
import { createService } from '../src/service.mjs'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bots-workbench-'))
  t.after(() => rm(dir, {force:true, recursive:true}))
  const store = new BotsStore({dir})
  const bot = await store.createBot({name:'开发', workspaceId:'/work'})
  const calls = [], prompts = [], agents = new Map()
  const registry = {
    state:{defaultWorkspaceId:'home'},
    list:()=>[{id:'work',path:'/work'}, {id:'home',path:'/home'}],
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
  return {store,service,bot,registry,calls,prompts}
}

test('私聊并发打开、跨工作区复用、显式重置与缺失默认工作区',async t=>{
  const {store,service,bot,registry,calls} = await setup(t)
  const open=()=>service.openBotChat(bot.id,{cwd:'/work'})
  const [a,b] = await Promise.all([open(),open()])
  assert.equal(a.sessionId,b.sessionId)
  assert.deepEqual(calls,['home'])
  assert.equal((await store.bindingFor(a.sessionId)).workspaceId,'home')
  assert.equal((await store.getBot(bot.id)).workspaceId,'/work')
  registry.state.defaultWorkspaceId='work'
  assert.equal((await open()).sessionId,a.sessionId)
  const c=await service.openBotChat(bot.id,{reset:true})
  assert.notEqual(c.sessionId,a.sessionId)
  assert.deepEqual(calls,['home','work'])
  registry.state.defaultWorkspaceId=null
  await assert.rejects(service.openBotChat(bot.id,{reset:true}),/默认工作区/)
  assert.equal((await open()).sessionId,c.sessionId)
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
