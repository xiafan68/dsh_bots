// Run against an isolated local DSH web profile with dsh-bots installed.
// DSH_UI_URL is its startup URL. Install playwright-core in the test environment.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const { chromium } = createRequire(import.meta.url)(process.env.DSH_PLAYWRIGHT_PATH || 'playwright-core')
const url = process.env.DSH_UI_URL
assert.ok(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Set DSH_UI_URL to a local test profile')
const browser = await chromium.launch({ executablePath: process.env.DSH_CHROMIUM })
const errors = []
const name = '协作测试 ' + randomUUID().slice(0, 8)
const button = (p, label) => p.getByRole('button', { name: label, exact: true }).first()
const main = p => p.locator('.dxb-room-main')
const box = p => p.locator('.dxb-room-composer textarea')
const feed = p => p.locator('.dxb-room-feed')
const message = (p, text) => feed(p).locator('.dxb-room-msg').filter({ hasText: text })
async function start() {
  const p = await browser.newPage({ viewport: { width: 1380, height: 820 } })
  p.setDefaultTimeout(10000)
  p.on('pageerror', e => errors.push(e.message))
  await p.goto(url)
  await p.getByText('群聊', { exact: true }).first().waitFor()
  const intro = p.getByText('继续', { exact: true }).first()
  if (await intro.isVisible()) await intro.click()
  const welcome = p.getByText('开始使用', { exact: true }).first()
  await welcome.waitFor({ timeout: 1800 }).catch(() => {})
  if (await welcome.isVisible()) {
    await p.keyboard.press('Escape')
    if (await welcome.isVisible()) await welcome.locator('..').locator('button').first().click()
  }
  await p.getByText('群聊', { exact: true }).first().click()
  await p.locator('.dxb-rooms-layout').waitFor()
  return p
}
async function create(p, title) {
  await p.getByRole('button', { name: /新建群聊/ }).first().click()
  await p.getByPlaceholder(/例如：订单/).fill(title)
  await button(p, '创建群聊').click()
  await p.locator('.dxb-room-title').filter({ hasText: title }).waitFor()
}
async function select(p, title) {
  if (await p.locator('.dxb-room-title').filter({ hasText: title }).count()) return
  await p.locator('.dxb-room-title').click()
  await p.locator('.dxb-room-list button').filter({ hasText: title }).first().click()
}
async function send(p, text) {
  if (text) await box(p).fill(text)
  const posted = p.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/messages'))
  await box(p).press('Enter')
  const res = await posted
  assert.equal(res.status(), 201)
  const data = await res.json()
  assert.deepEqual(data.triggeredBotIds, [])
  return data.message
}
async function nickname(p, value) {
  await button(p, /群成员/).click()
  const saved = p.waitForResponse(r => r.url().endsWith('/members/me'))
  await button(p, '修改昵称').click()
  await p.getByLabel('群聊昵称').fill(value)
  await button(p, '保存昵称').click()
  assert.equal((await saved).status(), 200)
  await button(p, '返回群聊').click()
}
let file
try {
  const a = await start()
  await create(a, name)
  const b = await start()
  await select(b, name)
  await nickname(a, '林')
  await nickname(b, '林')
  const [one, two] = await Promise.all([send(a, '我负责方案'), send(b, '我负责验证')])
  assert.notEqual(one.sender.id, two.sender.id)
  assert.equal(one.sender.name, two.sender.name)
  for (const p of [a,b]) {
    await feed(p).locator('.dxb-room-msg').nth(1).waitFor()
    assert.equal(await feed(p).locator('.mine').count(), 1)
    assert.equal(await feed(p).locator('.peer').count(), 1)
  }
  await message(b,'我负责方案').getByText('回复', {exact:true}).click()
  const reply = await send(b,'引用了你的方案')
  assert.equal(reply.replyTo,one.id)
  await message(a,'引用了你的方案').locator('.dxb-room-quote').waitFor()
  await box(a).fill('@林')
  const choice = a.locator('.dxb-mention-opt').filter({hasText:'林'})
  await choice.first().waitFor()
  assert.equal(await choice.count(), 1)
  await choice.first().click()
  await box(a).press('End')
  await box(a).pressSequentially('review')
  const mention = await send(a)
  assert.deepEqual(mention.mentions,[{kind:'human',id:two.sender.id}])
  await message(b,'review').getByText('提到了你').waitFor()
  await nickname(b,'小林')
  assert.equal((await send(b,'我改名了')).sender.id,two.sender.id)
  console.log('PASS distinct users, SSE, concurrent posts, reply, mention, rename')
  await box(a).fill('草稿')
  await box(a).press('Shift+Enter')
  assert.equal(await box(a).inputValue(),'草稿\n')
  await create(a,'其他讨论 '+name.slice(-8))
  await select(a,name)
  await message(a,'我改名了').waitFor()
  assert.equal(await box(a).inputValue(),'草稿\n')
  await send(a,'群聊保持在原处')
  await message(b,'群聊保持在原处').waitFor()
  const row=message(a,'群聊保持在原处')
  await row.getByText('更多',{exact:true}).click()
  a.once('dialog', dialog => dialog.accept('验证关联任务'))
  await row.getByText('从消息创建任务',{exact:true}).click()
  await button(a,'关联任务 (1)').click()
  await a.locator('.dxb-room-tasks h2').filter({hasText:'验证关联任务'}).waitFor()
  await button(a,'返回群聊').click()
  await a.locator('.dxb-room-tasks').waitFor({state:'hidden'})
  await row.waitFor()
  console.log('PASS create and inspect linked task without leaving group')
  const root = await a.evaluate(async()=> (await (await fetch('/dsh-bots/api/state')).json()).workspaces.find(w=>w.default).path)
  const leaf='room-'+randomUUID().slice(0,8)+'.md'
  const target=join(root,leaf)
  await writeFile(target,'# NativePreviewCheck\n\n正文验证',{flag:'wx'})
  file=target
  await send(a,'请看 [报告]('+leaf+')')
  await box(a).fill('保留这条草稿')
  await a.getByLabel('预览 '+leaf).click()
  await a.getByText('NativePreviewCheck',{exact:true}).first().waitFor()
  assert.equal(await box(a).inputValue(),'保留这条草稿')
  await button(a,'引用到群聊').click()
  assert.ok((await box(a).inputValue()).includes(leaf))
  await button(a,'工作区文件').click()
  await a.locator('[data-files-page]').waitFor()
  await button(a,'返回群聊').click()
  await a.locator('.dxb-rooms-layout:not(.docked)').waitFor()
  assert.ok((await box(a).inputValue()).includes(leaf))
  assert.equal(await message(a,'请看').count(),1)
  console.log('PASS DSH preview, quote into draft, file navigator, return and room switching')
  await b.setViewportSize({width:520,height:760})
  await button(b,/群成员/).click()
  await b.locator('.dxb-room-members').waitFor()
  await b.keyboard.press('Escape')
  await b.locator('.dxb-room-members').waitFor({state:'hidden'})
  assert.ok(await main(b).evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  assert.deepEqual(errors,[])
  console.log('PASS narrow layout, keyboard dismiss, no browser errors')
} finally {
  await browser.close()
  if (file) await unlink(file)
}
