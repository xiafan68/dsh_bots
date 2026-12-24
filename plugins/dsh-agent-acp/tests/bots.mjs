import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function testBots({ url, source, workspace, rpc, selected, home, config, blankId }) {
  async function login() {
    const response = await fetch(url, { redirect: 'manual' })
    assert.equal(response.status, 303)
    return response.headers.getSetCookie().map(s => s.split(';')[0]).join('; ')
  }
  let cookie = await login()
  assert.equal((await fetch(new URL('/dsh-bots/api/state', url))).status, 401)
  async function api(path, data, method = data ? 'POST' : 'GET') {
    const response = await fetch(new URL('/dsh-bots/api' + path, url), {
      headers: { cookie, 'content-type': 'application/json', origin: new URL(url).origin },
      method, body: JSON.stringify(data),
    })
    const body = await response.text()
    assert.ok(response.ok, path + ' ' + response.status + ' ' + body.slice(0, 300))
    return JSON.parse(body)
  }
  const state = await api('/state')
  assert.ok(state.acp?.ready, 'ACP driver not mounted')
  const workspaceId = state.workspaces.find(w => w.path === workspace).id
  const { bot } = await api('/bots', { name: '集成测试员', chatWorkspaceId: workspaceId, systemPrompt: '按要求执行',
    runtime: { kind: 'acp', command: process.execPath, args: [join(source, 'tests/fixture.mjs')] } })
  const { bot: rejected } = await api('/bots', { name: '启动回滚测试', runtime: {
    kind: 'acp', command: process.execPath, label: 'reject-startup',
  } })
  await assert.rejects(api('/workspace-chats', { botId: rejected.id, workspaceId }), /test startup rejection/)
  assert.ok(!(await api('/state')).bindings.some(b => b.botId === rejected.id))
  const { bot: worker } = await api('/bots', { name: '原生助手', skills: ['review'] })
  const choose = botId => api('/workspace-chats/bot', { sessionId: blankId, botId }, 'PUT')
  assert.equal((await choose(worker.id)).sessionId, blankId)
  assert.equal((await choose(null)).botId, null)
  const external = await choose(bot.id)
  assert.notEqual(external.sessionId, blankId)
  assert.match(external.sessionId, /^acp-/)
  const {bot: alternate} = await api('/bots',{ name:'备用助手',runtime:{kind:'acp',label:'备用',command:process.execPath,args:[join(source,'tests/fixture.mjs')]} })
  const switchBot = (sessionId,botId) => api('/workspace-chats/bot',{sessionId,botId},'PUT')
  const other = await switchBot(external.sessionId,alternate.id)
  const native = await switchBot(other.sessionId,worker.id)
  const plain = await switchBot(external.sessionId,null)
  assert.equal(new Set([blankId,external.sessionId,other.sessionId,native.sessionId,plain.sessionId]).size,5)
  const bindings = (await api('/state')).bindings
  assert.equal(bindings.find(b=>b.sessionId===external.sessionId).botId,bot.id)
  assert.equal(bindings.find(b=>b.sessionId===other.sessionId).botId,alternate.id)
  assert.equal(bindings.find(b=>b.sessionId===native.sessionId).botId,worker.id)
  assert.ok(!bindings.find(b=>b.sessionId===plain.sessionId))
  console.log('PASS new-session Bot picker: native, clear, ACP, another ACP, native and no bot')
  const chat = '/bots/' + bot.id + '/chat'
  const first = await api(chat, {})
  assert.match(first.sessionId, /^acp-/)
  assert.equal((await api(chat, {})).sessionId, first.sessionId)
  const second = await api(chat, { reset: true })
  const third = await api('/workspace-chats', { botId: bot.id, workspaceId })
  assert.equal(new Set([first.sessionId, second.sessionId, third.sessionId]).size, 3)
  const { task } = await api('/tasks', { title: '检查工作区', workspaceId, assigneeBotId: bot.id })
  const base = '/tasks/' + task.id
  const dispatch = await api(base + '/dispatch', {})
  assert.match(dispatch.sessionId, /^acp-/)
  for (let i = 0; i < 80; i++) {
    const row = (await api('/state')).tasks.find(t => t.id === task.id)
    if (row.activeRoundId) { await delay(100); continue }
    assert.equal(row.status, 'in_review', JSON.stringify(row).slice(-600))
    assert.equal(row.sessionId, dispatch.sessionId)
    break
  }
  assert.equal((await api(base + '/open-session', {})).sessionId, dispatch.sessionId)
  assert.equal((await rpc('bot', dispatch.sessionId)).history[0].data.reason.kind, 'completed')
  assert.equal((await api('/state')).tasks.find(t => t.id === task.id).status, 'in_review')
  console.log('PASS Bots private chat, reset, workspace, dispatch, native turn and review')
  const { task: pending } = await api('/tasks', { title: 'wait-for-stop', workspaceId, assigneeBotId: bot.id })
  const waiting = '/tasks/' + pending.id
  const launched = await api(waiting + '/dispatch', {})
  await delay(1000)
  await api(waiting + '/stop', {})
  assert.equal((await rpc('bot', launched.sessionId)).history.at(-1).data.reason.kind, 'aborted')
  assert.equal((await api('/state')).tasks.find(t => t.id === pending.id).status, 'blocked')
  console.log('PASS Bots stop through DSH controller')
  if (selected) {
    const { env, args } = JSON.parse(await readFile(config, 'utf8'))
    assert.equal(env.CODEX_HOME, join(home, 'isolated-codex'))
    const wrapper = join(home, 'codex-bot.mjs')
    await writeFile(wrapper, 'Object.assign(process.env,' + JSON.stringify(env) + ')\nawait import(' + JSON.stringify(pathToFileURL(args[0]).href) + ')')
    const { bot: codex } = await api('/bots', { name: 'Codex 验证', chatWorkspaceId: workspaceId,
      runtime: { kind: 'acp', command: process.execPath, args: [wrapper], model: selected.model, effort: selected.reasoningEffort } })
    const { sessionId } = await api('/bots/' + codex.id + '/chat', {})
    const res = await fetch(new URL('/dsh-agent-acp/options',url), {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: new URL(url).origin },
      body: JSON.stringify({ sessionId }),
    })
    const data = await res.json()
    assert.ok(res.ok, data.error)
    assert.deepEqual(data.map(row => row.current), [selected.model, selected.reasoningEffort])
    console.log('PASS Bots defaults applied to real Codex ACP session')
  }
  return async nextUrl => {
    url = nextUrl
    cookie = await login()
    assert.equal((await api(chat, {})).sessionId, second.sessionId)
    assert.equal((await rpc('bot', dispatch.sessionId)).driver, 'AcpAgent')
    assert.equal((await rpc('bot', dispatch.sessionId)).history.length, 1)
    assert.equal((await rpc('bot', dispatch.sessionId)).tools, 1)
    console.log('PASS Bots restored bindings and task history without replay')
  }
}
