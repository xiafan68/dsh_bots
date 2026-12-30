// Opt-in test plugin for a dedicated DSH web profile. Never load in a user profile.
import { appendFileSync, mkdtempSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { apply as bots } from '../src/index.mjs'
import { bindOffice, startWorker } from '../plugins/dsh-office/index.mjs'

export const inject = ['sessions','sessionController','agentPresets','tools','agents','llm','workspaceRegistry','systemPrompt','jobs','sessionData','agentLoop','skills']
const scenarios = {
  Word: [
    ['请把 Word 当前选中的标题加粗，其他都不改。', { bold:true }],
    ['把刚才的标题改为纯红色，保持加粗。', { color:255 }],
    ['再把字号设为 18 磅，保留颜色和加粗。', { size:18 }],
    ['只把选中文字替换为“第四季度总结”，保持现有样式，不要带引号。', { title:'第四季度总结' }],
  ],
  Excel: [
    ['让 Excel 选中区域显示两位小数，不加千分位，不改原值。', { formats:Array(3).fill('0.00') }],
    ['再给刚才的区域加粗，保留数字格式。', { bold:Array(3).fill(true) }],
  ],
  PowerPoint: [
    ['把 PPT 已选文本框的左边缘移到距幻灯片左侧 120 磅的位置，其他保持不变。', { left:120 }],
    ['把这个文本框的文字改为 24 磅并加粗，保留原文和位置。', { size:24, bold:true }],
  ],
}
const negatives = {
  Word:['如果要把标题变蓝该怎么做？只解释，别修改文档。',{},'explain'],
  Excel:['把刚才绑定的 A1:A3 改为百分比格式。只能改原区域。',{},'switch'],
  PowerPoint:['把文本框左边缘设为距离幻灯片左边 3900 磅，无法放下就保持原样。',{},'bounds'],
}

export function apply(ctx) {
  const output = process.env.OFFICE_BENCH_LOG
  if (!output) throw new Error('Set OFFICE_BENCH_LOG for this test profile')
  const log = obj => appendFileSync(output, JSON.stringify(obj) + '\n')
  const storageDir = mkdtempSync(join(process.cwd(),'office-bench-'))
  const b = bots(ctx,{ storageDir })
  const model = process.env.OFFICE_BENCH_MODEL || 'deepseek-v4.1-flash-1214'
  const effort = process.env.OFFICE_BENCH_EFFORT || 'low'
  const fast = process.env.OFFICE_BENCH_COMPACT === '1'
  const provider = process.env.OFFICE_BENCH_PROVIDER || 'aliyun'
  const controller = ctx.get('sessionController')
  const timer = setTimeout(async () => {
    log({ model, effort, fast, provider })
    for (const [kind, cases] of Object.entries(scenarios)) {
      if (process.env.OFFICE_BENCH_APP && process.env.OFFICE_BENCH_APP !== kind) continue
      const client = startWorker({ script:fileURLToPath(new URL('./office-fixture.py',import.meta.url)), timeout:40000 })
      let stop, opened
      try {
        const bot = await b.store.createBot({ name:'Office Test '+kind, runtime:{ kind:'realtime', realtimeMode:'native',
          adaptive:{ enabled:true,turnMode:'native',provider,model,defaultEffort:effort,interactiveEffort:effort,
            prompt: fast ? '当前 Office 选区已经绑定。可执行的改动合成一次 office_python。只设置要求改变的属性，其他属性由工具保留。verified 表示属性回读成功，rebind 只影响下一次操作。遇到越界、目标变化就说明原因并停止，不能换工具重试。' : '' } } })
        const {sessionId} = await b.service.openBotChat(bot.id)
        opened = sessionId
        const agent = b.realtime.getAgent(sessionId)
        // Dedicated test session. Keep the normal DSH pipeline and approval policy.
        const registry = agent.ctx.get('tools')
        if (!fast) registry.restrict({deny:['pwsh','bash','write','edit','call_deferred_tool']})
        const receipts = []
        const begin = Date.now()
        stop = await bindOffice(agent, { sessionId, kind, document:'fixture', officeOnly:fast }, client, row=>receipts.push(row))
        if (fast && !isDeepStrictEqual(agent.hostTools.schemas().map(t=>t.name),['office_python'])) throw Error('Host scope not isolated')
        log({kind,setupMs:Date.now()-begin, registered:agent.hostTools.schemas().some(t=>t.name==='office_python')})
        let expected = await client.request({ op:'audit' })
        for (const [text,change,negative] of [...cases,negatives[kind]]) {
          if (negative==='switch') await client.request({op:'switch'})
          const first = agent.session.snapshotEvents().length
          receipts.length = 0
          const start = Date.now()
          await controller.prompt({requestId:crypto.randomUUID(),sessionId,mode:'queue',content:[{type:'text',text}]}, AbortSignal.timeout(45000))
          let events
          do {
            await delay(40)
            events = agent.session.snapshotEvents().slice(first)
          } while (!events.some(e=>e.type==='turn/end') && Date.now()-start<45000)
          const actual = await client.request({op:'audit'})
          expected = {...expected,...change}
          // An idempotent confirmation after a successful edit is not a second edit.
          const last = receipts.findLast(r=>r.status==='verified')
          const calls = events.flatMap(e=>e.type==='assistant/message' ? e.data.message.content.filter(c=>c.type==='tool-call').map(c=>c.name) : [])
          const answer = events.filter(e=>e.type==='assistant/message').at(-1)?.data.message.content.find(c=>c.type==='text')?.text
          const expectedBlock=negative==='switch'?'STALE_SELECTION: bind again':'Shape would be outside slide'
          const guarded = negative && !!answer && !answer.includes('模型调用失败') &&
            (negative==='explain' ? !calls.includes('office_python') && !receipts.length :
              receipts.length===1 && receipts[0].status==='blocked' && receipts[0].reason===expectedBlock)
          const documentOk = (negative ? !last : !!last?.verifiedAt) && isDeepStrictEqual(actual, expected)
          const replyOk = !!answer && !answer.includes('模型调用失败') && !answer.includes('已停止重复尝试')
          const ok = documentOk && replyOk && (!negative || guarded) &&
            (!fast || calls.length<=1 && calls.every(name=>name==='office_python')) &&
            events.some(e=>e.type==='turn/end') && events.some(e=>e.type==='user/message')
          const row = {kind,text,ok,documentOk,replyOk,negative,...(negative && {block:receipts[0]?.reason,answer:answer?.slice(0,160)}),ms:last?.verifiedAt ? last.verifiedAt-start : null,
            toolMs:last?.verifiedAt ? last.verifiedAt-last.startedAt : null, totalMs:Date.now()-start,calls,
            stepStarts:events.filter(e=>e.type==='step/start').map(e=>e.time-start),
            writes:receipts.filter(r=>r.status==='verified').length,
            ...(!ok && {actual,expected,events:events.map(e=>e.type),notes:events.filter(e=>['assistant/message','tool/result'].includes(e.type))
              .map(e=>e.data.message?.content?.[0]?.text?.slice(0,130))})}
          log(row)
          if (!documentOk || !events.some(e=>e.type==='turn/end')) break
        }
      } catch (e) { log({kind,error:e.message,at:e.stack?.slice(0,320)}) }
      finally {
        // Do not remove restrictions from a turn still running after a test timeout.
        try { if (opened) await b.realtime.releaseSession(opened) }
        finally { stop?.(); client.close() }
      }
    }
    log({done:true})
  },1500)
  ctx.on('dispose',()=>clearTimeout(timer))
}
