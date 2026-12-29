import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const send = body => process.stdout.write(JSON.stringify(body) + '\n')
const threadId = 'native-thread'
const turnId = 'native-turn'
const notify = (method, payload) => send({ method, params: { threadId, turnId, ...payload } })
const done = status => notify('turn/completed', { turn: { id: turnId, status } })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  const reply = result => send({ id, result })
  if (method === 'initialize') reply({})
  if (method === 'thread/start' || method === 'thread/resume') {
    assert.equal(params.config.mcp_servers.board.env.TEST, 'test')
    assert.equal(params.developerInstructions, 'persona')
    assert.equal(params.sandbox, 'workspace-write')
    if (method === 'thread/resume') assert.equal(params.threadId, threadId)
    reply({ thread: { id: threadId, turns: [{ items: [{ type: 'agentMessage', text: 'history' }] }] } })
  }
  if (method === 'turn/start') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.clientUserMessageId, 'message')
    assert.equal(params.effort, 'high')
    notify('item/agentMessage/delta', { itemId: 'a', delta: 'early' })
    reply({ turn: { id: turnId } })
    notify('item/agentMessage/delta', { turnId: 'old', delta: 'stale' })
    notify('item/agentMessage/delta', { threadId: 'other', delta: 'other' })
    notify('item/completed', { item: { type: 'agentMessage', id: 'a', text: 'early' } })
    notify('item/completed', { item: { type: 'reasoning', id: 'r', content: ['hidden'] } })
    if (params.input[0].text === 'approve') {
      send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, command: 'test' } })
    }
  }
  if (id === 'ask') {
    notify('item/completed', { item: { type: 'agentMessage', id: 'b', text: result.decision } })
    done('completed')
  }
  if (method === 'turn/steer') {
    assert.equal(params.expectedTurnId, turnId)
    assert.equal(params.clientUserMessageId, 'second')
    reply({ turnId })
    notify('item/agentMessage/delta', { itemId: 'b', delta: params.input[0].text })
    done('completed')
  }
  if (method === 'turn/interrupt') {
    assert.equal(params.turnId, turnId)
    reply({})
    notify('item/agentMessage/delta', { itemId: 'b', delta: 'late' })
    done('interrupted')
  }
}
