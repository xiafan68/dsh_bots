import { randomUUID } from 'node:crypto'
import { AssistantStreamAccumulator, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'

export async function promptBlocks(ctx, client, messages, signal) {
  const blocks = []
  const caps = client.capabilities.promptCapabilities || {}
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'text') {
        blocks.push({ type: 'text', text: part.text })
        continue
      }
      const attachments = ctx.get('attachments', false)
      const ref = part.attachment
      if (!attachments) throw new Error('此 Host 未启用附件服务')
      if (part.type === 'image') {
        if (!caps.image) throw new Error('当前 ACP 引擎不支持图片')
        const { data } = await attachments.readImage(ref)
        blocks.push({ type: 'image', mimeType: ref.mediaType, data: Buffer.from(data).toString('base64') })
      } else if (part.type === 'file') {
        if (ref.bytes > 8 * 1024 * 1024) throw new Error('ACP 单个文件上限为 8 MiB')
        const parts = []
        for await (const chunk of attachments.readFileStream(ref, signal)) parts.push(chunk)
        const data = Buffer.concat(parts)
        const uri = 'attachment:///' + encodeURIComponent(ref.name)
        if (caps.embeddedContext) {
          blocks.push({ type: 'resource', resource: { uri, blob: data.toString('base64'), mimeType: 'application/octet-stream' } })
        } else {
          if (data.includes(0) || data.length > 256 * 1024) throw new Error('引擎不支持嵌入文件，仅可附加小型文本')
          blocks.push({ type: 'text', text: '附件 ' + ref.name + '\n' + new TextDecoder('utf-8', { fatal: true }).decode(data) })
        }
      } else throw new Error('不支持的 ACP 输入类型')
    }
  }
  return blocks
}

// ACP can interleave updates for several calls. Commit one native tool batch
// before starting the next assistant step, without re-executing external tools.
export class Turn {
  output = ''
  calls = new Map()
  step = 0
  constructor(agent, turn, messages) {
    this.agent = agent
    this.session = agent.session
    this.turn = turn
    this.begin(messages)
  }

  begin(messages = []) {
    this.pos = { turn: this.turn, step: ++this.step }
    this.session.append('step/start', this.pos)
    for (const message of messages) this.session.append('user/message', message, { surfaceOp: 'append' })
    this.stream = new AssistantStreamAccumulator()
    this.attemptId = randomUUID()
    this.index = 0
    this.blocks = []
    this.emit({ type: 'start', ...this.pos })
  }

  emit(frame) {
    this.agent.events.emit('agent/assistant-stream', {
      frame: { attemptId: this.attemptId, revision: ++this.agent.revision, ...frame },
    })
  }

  push(chunk) {
    this.emit({ type: 'chunk', index: this.index++, ...this.stream.push({ time: Date.now(), chunk }) })
  }

  closeBlock() {
    if (!this.openBlock) return
    this.push({ type: 'block-end', index: this.blocks.length - 1, block: this.openBlock })
    this.openBlock = undefined
  }

  delta(type, text) {
    if (!text || typeof text !== 'string') return
    if (this.calls.size && [...this.calls.values()].every(call => call.done)) {
      this.settle({ kind: 'tool-calls' })
      this.begin()
    }
    if (type === 'text') this.output += text
    if (this.openBlock?.type !== type) {
      this.closeBlock()
      this.openBlock = { type, text: '' }
      this.push({ type: 'block-start', index: this.blocks.length, blockType: type })
      this.blocks.push(this.openBlock)
    }
    this.openBlock.text += text
    this.push({ type: type + '-delta', index: this.blocks.length - 1, text })
  }

  update(update) {
    const kind = update?.sessionUpdate
    if (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk') {
      for (const block of [update.content].flat()) {
        if (block?.type === 'text') this.delta(kind === 'agent_message_chunk' ? 'text' : 'reasoning', block.text)
      }
    }
    if (!['tool_call', 'tool_call_update'].includes(kind) || !update.toolCallId) return
    const call = this.calls.get(update.toolCallId) ?? { id: randomUUID() }
    this.calls.set(update.toolCallId, call)
    if (update.title) call.title = String(update.title).slice(0, 500)
    if (update.kind) call.kind = String(update.kind)
    if (update.status) call.status = update.status
    call.done = ['completed', 'failed', 'cancelled'].includes(call.status)
    if (Array.isArray(update.content)) {
      call.detail = update.content.map(item => item?.type === 'diff'
        ? 'diff ' + item.path : item?.content?.text || item?.text || '').join('\n').slice(0, 32000)
    }
  }

  settle(reason) {
    this.closeBlock()
    for (const call of this.calls.values()) {
      const block = { type: 'tool-call', id: call.id, name: 'acp_' + (call.kind || 'tool').replace(/\W/g, '_'),
        arguments: JSON.stringify({ title: call.title || call.kind || 'ACP' }) }
      call.block = block
      this.push({ type: 'block-start', index: this.blocks.length, blockType: block.type })
      this.push({ type: 'block-end', index: this.blocks.length, block })
      this.blocks.push(block)
    }
    this.push({ type: 'finish', reason })
    const record = { ...this.pos, stream: this.stream.snapshot() }
    const event = this.blocks.length ? this.session.append('assistant/message', {
      ...record, message: createAssistantMessage({ content: this.blocks, source: { provider: 'acp', model: this.agent.options.model } }),
    }, { surfaceOp: 'append' }) : this.session.append('assistant/attempt', record)
    this.emit({ type: 'end', index: this.index, outcome: { kind: 'committed', eventType: event.type, seq: event.seq } })
    for (const { block } of this.calls.values()) {
      const { id: callId, name, arguments: args } = block
      this.session.append('tool/call', { ...this.pos, callId, name, arguments: args })
    }
    for (const call of this.calls.values()) {
      const text = call.detail || call.status || 'ACP 未返回工具结果'
      const message = createToolResultMessage({
        callId: call.id, content: [{ type: 'text', text }], isError: call.status !== 'completed',
      })
      this.session.append('tool/result', { ...this.pos, message }, { surfaceOp: 'append' })
    }
    this.calls.clear()
    this.session.append('step/end', this.pos)
  }
}
