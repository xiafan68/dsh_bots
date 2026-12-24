import { fork } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const source = join(root, 'plugins/dsh-agent-acp')
const modules = resolve(process.env.DSH_MODULES || join(root, '.data/plugin-compat/versions/0.3.0-rc.2/node_modules'))
const cli = join(modules, '@deepseek-ai/dsh/lib/bin.js')
const home = await mkdtemp(join(modules, '../acp-test-'))
const profile = join(home, 'profiles/web')
const workspace = join(home, 'scratch')
const config = join(home, 'host.json')
const trace = join(home, 'trace.txt')
const codex = process.env.TEST_CODEX === '1'
console.log('Isolated profile', home)
await mkdir(workspace)
await mkdir(profile, { recursive: true })
const json = (path, value) => writeFile(path, JSON.stringify(value))
if (codex) {
  const { localCodex } = await import('./codex.mjs')
  assert.ok(process.env.ACP_CODEX_JS, 'Set ACP_CODEX_JS to codex-acp/dist/index.js')
  await json(config, {
    ...await localCodex(home, workspace, resolve(process.env.ACP_CODEX_JS)),
    title: 'Codex ACP · 多轮会话验证', initialPrompt: '测试首次连接',
  })
} else {
  await json(config, { cwd: workspace, label: 'ACP fixture', file: process.execPath,
    args: [join(source, 'tests/fixture.mjs')], env: { TRACE: trace } })
}
const bots = process.env.DSH_BOTS_DIR
if (bots) {
  const target = join(profile, 'node_modules/@dsh-external/dsh-bots')
  await mkdir(target, { recursive: true })
  for (const name of ['package.json', 'lib', 'locale', 'src', 'cordis.patch.yml', 'icon.svg']) {
    await cp(join(bots, name), join(target, name), { recursive: true })
  }
}
await json(join(profile, 'package.json'), {
  name: 'dsh-profile-web', private: true, dependencies: {},
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@dsh-platform/agent-acp', ...(bots ? ['@dsh-external/dsh-bots'] : [])] } },
})
await writeFile(join(profile, 'cordis.yml'), '[]\n')
await writeFile(join(profile, 'cordis.patch.yml'), [
  '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(home),
  '- insert:', '    - id: acp-probe', '      name: acp-probe', '',
].join('\n'))
await cp(source, join(profile, 'node_modules/@dsh-platform/agent-acp'), {
  recursive: true, filter: path => !path.endsWith('node_modules'),
})
const probe = join(profile, 'node_modules/acp-probe')
await mkdir(probe)
await json(join(probe, 'package.json'), { name: 'acp-probe', main: 'index.mjs', type: 'module', version: '0.0.1' })
await cp(join(source, 'tests/probe.mjs'), join(probe, 'index.mjs'))

let host, url
async function start() {
  url = undefined
  host = fork(cli, ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', process.env.TEST_PORT || '0'], {
    cwd: home, execArgv: [], windowsHide: true, silent: true,
    env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_ACP_CONFIG: config,
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', DEEPSEEK_API_KEY: 'acp-test-placeholder', COREPACK_DEFAULT_TO_LATEST: '0' },
  })
  for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => {
    const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/)
    if (match) url = match[0]
    else if (process.env.VERBOSE || /error|failed|exception/i.test(chunk)) process.stderr.write(chunk)
  })
  const [hello] = await once(host, 'message', { signal: AbortSignal.timeout(60000) })
  assert.ok(hello.ready)
  for (let i = 0; i < 80; i++) {
    const state = await rpc('inspect')
    if (!state.waiting && state.attached) return state
    await delay(100)
  }
  throw new Error('Driver not attached')
}
async function stop() {
  if (!host || host.exitCode !== null) return
  const exit = once(host, 'exit')
  host.kill()
  await exit
}
async function rpc(command, text, requestId) {
  const pending = once(host, 'message', { signal: AbortSignal.timeout(45000) })
  host.send({ command, text, requestId })
  const [result] = await pending
  if (result.error) throw new Error(result.error)
  return result
}
const answers = state => state.history.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text)
try {
  let state = await start()
  const id = state.sessionId
  assert.equal(state.same, true)
  assert.equal(state.driver, 'AcpAgent')
  const req = randomUUID()
  if (!codex) await rpc('send', 'first')
  const second = codex ? '测试同一线程的第二轮' : 'second'
  await rpc('send', second, req)
  await rpc('send', second, req)
  state = await rpc('idle')
  if (state.history.at(-1)?.data.reason?.kind !== 'completed') console.error(state.history.at(-1))
  const expected = ['first', 'second'].map(text => codex ? 'Codex ACP local response' : 'ACP reply for ' + text)
  assert.equal(answers(state).length, 2)
  assert.ok(answers(state)[0].endsWith(expected[0]))
  assert.ok(answers(state)[1].endsWith(expected[1]))
  assert.equal(state.blank, false)
  assert.ok(state.listed && state.attached)
  assert.ok(state.frames.filter(f => f.chunk?.type === 'text-delta').length >= 2)
  console.log('PASS native controller, queue, duplicate request, streamed replies, workspace listing')
  const ordinary = await rpc('ordinary')
  assert.notEqual(ordinary.sessionId, id)
  assert.equal(ordinary.driver, 'ReactLoopAgent')
  assert.equal(ordinary.leaked, false)
  console.log('PASS stock ReactLoopAgent and ACP Agent coexist')
  let selected
  if (codex) {
    const models = await rpc('command', '/acp-model')
    assert.equal(models.result?.kind, 'success', JSON.stringify(models))
    const next = models.result.text.split('可选值 ')[1].split('、').find(value => value !== models.selected.model)
    assert.ok(next)
    const change = await rpc('command', '/acp-model ' + next)
    assert.equal(change.result.kind, 'success', change.result.text)
    assert.equal(change.selected.model, next)
    const effort = await rpc('command', '/acp-effort high')
    assert.equal(effort.result.kind, 'success', effort.result.text)
    assert.equal(effort.selected.reasoningEffort, 'high')
    selected = effort.selected
    console.log('PASS scoped model switch', models.selected.model, '->', next, 'effort high')
    await rpc('send', '验证切换模型后的下一轮')
    state = await rpc('idle')
    assert.equal(answers(state).length, 3)
  }
  if (!codex) {
    await rpc('send', 'wait')
    for (let i = 0; i < 50; i++) {
      if ((await rpc('inspect')).frames.filter(f => f.chunk?.type === 'text-delta').length >= 5) break
      await delay(50)
    }
    await rpc('cancel')
    state = await rpc('idle')
    assert.equal(state.history.at(-1).data.reason.kind, 'aborted')
    console.log('PASS cancellation')
  }
  let checkBots
  if (bots) {
    const { testBots } = await import('./bots.mjs')
    checkBots = await testBots({ url, source, workspace, rpc, selected, home, config, blankId: ordinary.sessionId })
  }
  const previous = answers(state)
  const externalId = async () => JSON.parse(await readFile(join(home, 'storages/dsh-agent-acp/binding.json'))).acpId
  const thread = await externalId()
  assert.ok(thread)
  await stop()
  state = await start()
  assert.equal(state.sessionId, id)
  assert.equal(state.driver, 'AcpAgent')
  assert.deepEqual(answers(state), previous)
  if (codex) {
    const restored = await rpc('command', '/acp-model')
    assert.equal(restored.result?.kind, 'success', JSON.stringify(restored))
    assert.deepEqual(restored.selected, selected)
    console.log('PASS Codex reports the same model and effort after session/load')
  }
  await rpc('send', codex ? '测试重启后继续对话' : 'after restart')
  state = await rpc('idle')
  assert.equal(answers(state).length, previous.length + 1)
  assert.ok(answers(state).at(-1).endsWith(codex ? expected[0] : 'ACP reply for after restart'))
  assert.equal(await externalId(), thread)
  if (!codex) {
    const calls = (await readFile(trace, 'utf8')).trim().split('\n')
    assert.deepEqual(calls, ['initialize', 'session/new', 'session/prompt', 'session/prompt', 'session/prompt',
      'session/cancel', 'initialize', 'session/load', 'session/prompt'])
  }
  console.log('PASS host restart, same native session, ACP session/load, no duplicate history')
  if (checkBots) await checkBots(url)
  if (process.env.TEST_UI) {
    for (let i = 0; !url && i < 100; i++) await delay(100)
    const { testUi } = await import('./ui.mjs')
    await testUi({ url, home, root, codex, rpc })
    assert.equal(answers(await rpc('idle')).length, previous.length + 2)
  }
} finally { await stop() }
