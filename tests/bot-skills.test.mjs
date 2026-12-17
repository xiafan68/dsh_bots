import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, link, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBotSkills } from '../src/bot-skills.mjs'
import { createBoardBridge } from '../src/acp/bridge.mjs'
import { createAcpRuntime } from '../src/acp/runtime.mjs'
import { BotsStore } from '../src/store.mjs'
import { createService } from '../src/service.mjs'
import { registerTools } from '../src/tools.mjs'

const fake = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const skill = '---\nname: review\ndescription: 核对发布清单\n---\n内部测试规程'
async function setup(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-library-'))
  t.after(() => rm(dir, { recursive:true, force:true, maxRetries:5 }))
  const library = createBotSkills(join(dir, 'skills'))
  await library.add(skill)
  const store = new BotsStore({ dir })
  const bot = await store.createBot({ name: '助手', systemPrompt: '先确认再交付', botSkills: ['review', 'review', '../bad'],
    runtime: mode ? { kind: 'acp', command: process.execPath, args: [fake, mode] } : null })
  return { dir, library, store, bot }
}

test('技能库只读合法目录，拒绝重复导入、路径穿越、硬链接和超限文件', async t => {
  const { dir, library, bot } = await setup(t)
  assert.deepEqual(bot.botSkills, ['review'])
  await assert.rejects(library.add(skill), /已存在/)
  await assert.rejects(library.add(skill.replace('review','../x')), /name/)
  await assert.rejects(library.add('a'.repeat(100000)), /96 KB/)
  await assert.rejects(library.tool(bot, 'bot_skill_read', { name:'../review' }))
  const folder = join(dir, 'skills', 'linked')
  await mkdir(folder)
  await writeFile(join(dir, 'outside'), 'secret')
  await link(join(dir, 'outside'), join(folder, 'SKILL.md'))
  const catalog = await library.catalog()
  assert.deepEqual(catalog.errors, ['linked'])
  assert.deepEqual(catalog.items, [{ name: 'review', description: '核对发布清单' }])
  assert.equal(await library.tool(bot, 'bot_skill_read',{ name:'review' }), skill)
  assert.doesNotMatch(await library.prompt(bot), /内部测试规程/)
})

test('DSH 私聊按绑定提供专属技能，切换 Bot 和撤销后不可读取', async t => {
  const { store, bot, library } = await setup(t)
  const tools = new Map()
  const ctx = { get: name => name === 'tools' ? { register: tool => tools.set(tool.name, tool) } : null }
  const log = () => {}
  const service = createService({ ctx, store, log, botSkills: library })
  registerTools({ ctx, service, store, log })
  await store.bindSession({ sessionId: 's1', botId: bot.id, kind:'private' })
  let system
  const agent = { session:{ id:'s1' }, ctx:{ get: name => name === 'systemPrompt' ? { section: s => { system = s.text } } : null } }
  await service.attach(agent)
  assert.match(system, /核对发布清单/)
  const read = id => tools.get('bot_skill_read').execute({ name:'review' }, {agent:{session:{id}}})
  assert.equal(await read('s1'), skill)
  assert.doesNotMatch(await read('other'), /内部测试规程/)
  await store.updateBot(bot.id, { botSkills:[] })
  await service.refreshBot(bot.id)
  assert.doesNotMatch(system, /核对发布清单/)
  assert.doesNotMatch(await read('s1'), /内部测试规程/)
  await service.dispose()
})

test('ACP 令牌仅允许启动时与当前挂载的交集，拒绝跨 Bot 读取和撤销后的请求', async t => {
  const { store, bot, library } = await setup(t, 'standard')
  const bridge = createBoardBridge({ store, service: { botSkills:library } })
  await bridge.start()
  t.after(() => bridge.close())
  const token = bridge.issue({ botId:bot.id, botSkills:['review'] })
  const query = async (name, args) => {
    const response = await fetch(bridge.url() + '/tool', { method:'POST',
      headers:{'x-dsh-bots-token':token}, body:JSON.stringify({name,args}) })
    return response.json()
  }
  const other = await store.createBot({ name:'other' })
  const read = () => query('bot_skill_read', {name:'review',botId:other.id})
  assert.equal((await read()).text, skill)
  await library.add(skill.replace('review','other'))
  await store.updateBot(bot.id, { botSkills:['other'] })
  assert.equal((await read()).isError,true)
  assert.equal((await query('bot_skill_list')).text,'[]')
  bridge.revoke(token)
  assert.match((await read()).error,/token/)
})

test('ACP 驱动获得角色、技能索引和可撤销 MCP 授权，旧会话不能加载新设定', async t => {
  const {store, bot, library, dir} = await setup(t,'standard')
  const acp = createAcpRuntime({store, service:{botSkills:library,listWorkspaces:async()=>[{id:'home',path:dir,default:true}]}, storageDir:dir})
  t.after(()=>acp.dispose())
  let binding
  await acp.mount({attach:async entry=>{binding=entry; await entry.save()},release:async()=>{},has:()=>true})
  await acp.openPrivate(bot,{})
  const launch=await binding.prepare()
  assert.ok(launch.persona.includes(bot.systemPrompt))
  assert.match(launch.persona,/review/)
  assert.doesNotMatch(launch.persona,/内部测试规程/)
  const [server]=launch.mcpServers
  const env=Object.fromEntries(server.env.map(e=>[e.name,e.value]))
  const read=()=>fetch(env.DSH_BOTS_BRIDGE_URL+'/tool',{method:'POST',headers:{'x-dsh-bots-token':env.DSH_BOTS_BRIDGE_TOKEN},body:JSON.stringify({name:'bot_skill_read',args:{name:'review'}})})
  assert.match(await (await read()).text(),/内部测试规程/)
  launch.release()
  assert.equal((await read()).status,401)
  await store.updateBot(bot.id,{systemPrompt:'新的角色约定'})
  await assert.rejects(binding.prepare(),/已变更/)
})
