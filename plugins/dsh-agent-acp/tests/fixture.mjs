import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const send = body => console.log(JSON.stringify({ jsonrpc: '2.0', ...body }))
let waiting, permissionPrompt
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (process.env.TRACE && method) appendFileSync(process.env.TRACE, method + '\n')
  const reply = result => send({ id, result })
  const delta = text => send({ method: 'session/update', params: {
    sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  } })
  switch (method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: !process.env.NO_LOAD } })
      break
    case 'session/new': reply({ sessionId: 'fixture-session' }); break
    case 'session/load':
      if (params.sessionId !== 'fixture-session') throw new Error('Wrong session')
      delta('DUPLICATE_HISTORY')
      reply({})
      break
    case 'session/prompt': {
      const text = params.prompt.at(-1).text
      if (text.includes('test-approval')) {
        permissionPrompt = { reply, delta }
        send({ id: 'approval', method: 'session/request_permission', params: { sessionId: params.sessionId,
          toolCall: { toolCallId: 'fake-read', title: '测试审批（模拟读取）', kind: 'read' },
          options: [{ optionId: 'always', kind: 'allow_always', name: 'always' }, { optionId: 'once', kind: 'allow_once', name: 'once' }] } })
        break
      }
      if (text.includes('wait-for-stop')) {
        waiting = id
        delta('等待取消')
        break
      }
      if (text.includes('【任务板')) {
        const update = fields => send({ method: 'session/update', params: { sessionId: params.sessionId, update: fields } })
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '核对任务内容' } })
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: '检查清单', status: 'in_progress' })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{type:'content', content:{type:'text',text:'检查通过'}}] })
        delta('已经检查工作区。')
        reply({ stopReason: 'end_turn' })
        break
      }
      delta('ACP reply ')
      if (text === 'wait') { waiting = id; break }
      await new Promise(resolve => setTimeout(resolve, 450))
      delta('for ' + text)
      reply({ stopReason: 'end_turn' })
      break
    }
    case undefined:
      if (id === 'approval') {
        permissionPrompt.delta('模拟审批结果 ' + (result?.outcome?.optionId || 'denied'))
        permissionPrompt.reply({ stopReason: 'end_turn' })
      }
      break
    case 'session/cancel': send({ id: waiting, result: { stopReason: 'cancelled' } }); break
  }
}
