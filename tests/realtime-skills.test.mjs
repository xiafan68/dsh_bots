import test from 'node:test'
import assert from 'node:assert/strict'
import { effectiveSkillItems, renderSkillPrompt, mountHostTools } from '../src/realtime/host-tools.mjs'

import { restoreRealtimeInbox } from '../src/realtime/session-visibility.mjs'

const skill = (name, source, description, path) => ({
  name,
  source,
  description,
  invocation: { modelInvocable: true },
  resourceBase: path ? { kind: 'directory', path } : undefined,
})

test('Realtime skills metadata follows native discovery and keeps project skills visible', () => {
  const rows = [
    skill('user-a', 'user-dsh', '个人技能', 'C:/Users/me/.dsh/skills/user-a'),
    skill('user-b', 'user-dsh', '未选择技能', 'C:/Users/me/.dsh/skills/user-b'),
    skill('project-a', 'project-dsh', '项目技能', 'C:/repo/.dsh/skills/project-a'),
  ]
  assert.deepEqual(effectiveSkillItems(rows, { skills: [] }).map(item => item.name), ['project-a', 'user-a', 'user-b'])
  assert.deepEqual(effectiveSkillItems(rows, { skills: ['user-a'] }).map(item => item.name), ['project-a', 'user-a'])
  const prompt = renderSkillPrompt(effectiveSkillItems(rows, { skills: [] }))
  assert.match(prompt, /^## 可用 Skills/m)
  assert.doesNotMatch(prompt, /可用 DSH Skills/)
  assert.match(prompt, /user-a/)
  assert.match(prompt, /C:\/Users\/me\/.dsh\/skills\/user-a/)
  assert.match(prompt, /完整 SKILL\.md/)
})

test('skill changes invalidate the next prompt without inserting a chat or scheduling a turn', async () => {
  const listeners = new Map()
  const ctx = {
    get: name => name === 'agentPresets' ? {mount:async()=>({id:'standard'})} : null,
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
  }
  let reads = 0
  const tools = { wireSchemas:()=>({schemas:[]}), execute:async()=>{} }
  const skills = { list:async()=>[skill('catalog-' + ++reads, 'project-dsh', '说明')] }
  const agent = {
    ctx:{get:k=>({tools,skills})[k]}, session:{header:{}},
    inject:()=>assert.fail('skill discovery must not enter the inbox'),
  }
  const host = await mountHostTools(ctx, agent, {}, e=>assert.fail(e))
  listeners.get('skills/change')()
  assert.equal(reads,0)
  assert.match(await host.skillPrompt({}), /catalog-1/)
  assert.match(await host.skillPrompt({}), /catalog-1/)
  listeners.get('skills/change')()
  listeners.get('skills/change')()
  assert.equal(reads,1)
  assert.match(await host.skillPrompt({}), /catalog-2/)
  host.dispose()
  assert.equal(listeners.size,0)
})

test('restore cancels only stale skill notifications, preserving typed input and queued work across reloads', () => {
  const events=[]
  const session={append(type,data){events.push({type,data})}}
  const text='【系统事件】\n【DSH 技能目录已更新】以下变化来自技能文件监视器。它只更新技能目录，不改变当前用户目标。需要使用时调用 skill({name}) 读取最新的完整 SKILL.md。\n新增：foo'
  const message=(id,source={kind:'user'})=>({id,role:'user',source,content:[{type:'text',text}]})
  const add=(msg,target='next-step')=>session.append('agent/inbox/spliced',{target,start:0,inserted:[msg]})
  add(message('old'))
  session.append('session/end-seed',{})
  add(message('typed',{kind:'user',rpcId:'rpc'}))
  add(message('new',{kind:'runtime-context',form:'system-event'}))
  add(message('job',{kind:'tool-jobs'}))
  add(message('queued'),'next-turn')
  add(message('claimed'))
  session.append('agent/inbox/spliced',{target:'next-step',start:0,removedCount:1,inserted:[]})
  const result=restoreRealtimeInbox(session,events.slice())
  assert.deepEqual(result['next-step'].map(m=>m.id),['job','typed'])
  assert.deepEqual(result['next-turn'].map(m=>m.id),['queued'])
  assert.deepEqual(events.slice(-2).map(e=>e.data.outcome),['canceled','canceled'])
  const count=events.length
  assert.deepEqual(restoreRealtimeInbox(session,events.slice()),result)
  assert.equal(events.length,count)
})
