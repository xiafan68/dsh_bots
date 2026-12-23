import { randomUUID } from 'node:crypto'

const LIMIT = 24000
const SECRET = /^(?:authorization|proxy[_-]?authorization|(?:set-)?cookie|(?:access|refresh|id|auth)?[_-]?token|password|passwd|secret|client[_-]?secret|api[_-]?key|private[_-]?key|credential[s]?)$/i

// The trace is a bounded, display-only copy. No data from here goes back to
// the model, the event log or the work broadcast.
function display(value) {
  if (value == null) return ''
  try {
    if (typeof value === 'string' && value.length <= LIMIT * 4 && /^[\s]*[\[{]/.test(value)) {
      try { value = JSON.parse(value) } catch { /* plain command output */ }
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value, (key, v) => {
      if (SECRET.test(key)) return '••••••'
      if (typeof v === 'string' && (/^data:[^,]*;base64,/i.test(v) || v.length > 512 && /^[A-Za-z0-9+/]+=*$/.test(v)))
        return '[二进制内容已省略]'
      return v
    }, 2)
    const clean = text.slice(0, LIMIT)
      .replace(/(\b(?:authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/gi, '$1••••••')
      .replace(/(\b(?:bearer\s+|(?:api[_-]?key|(?:access[_-]?)?token|password|secret)["']?\s*[:=]\s*["']?))[^\s"'&,}]+/gi, '$1••••••')
      .replace(/\bsk-[\w-]{16,}/g, '••••••')
      .replace(/data:[^,\s]*;base64,[A-Za-z0-9+/=]+/gi, '[二进制内容已省略]')
    return clean + (text.length > LIMIT ? '\n… 已截断，仅展示前 ' + LIMIT + ' 个字符' : '')
  } catch { return '内容无法显示' }
}

export function toolContent(message) {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : ''
  return blocks.flatMap(b => b?.type === 'text' ? [b.text] :
    b?.type === 'image' ? ['[图片]'] : b?.type === 'file' ? ['[文件]'] : []).join('\n')
}

export async function traceCall(trace, source, call, signal, run, failed, id) {
  if (!trace) return run()
  const finish = trace.start(source, call, undefined, id)
  try {
    const value = await run()
    finish(value, signal?.aborted ? 'stopped' : failed?.(value) ? 'error' : 'success')
    return value
  } catch (err) {
    finish(err === 'timeout' ? '等待工具返回超时' : String(err?.message ?? err), signal?.aborted ? 'stopped' : 'error')
    throw err
  }
}

export function createToolTrace(publish, nextOrder) {
  const calls = new Map()
  const notes = new Map()
  function start(source, call, taskId, id = randomUUID()) {
    const row = {id, source, taskId, name:String(call.name || 'tool').slice(0,120), startedAt:Date.now(), status:'running',
      ...(nextOrder && {order:nextOrder()})}
    if (calls.size >= 40) {
      const oldest = [...calls.values()].find(c => !['running','background'].includes(c.row.status))
      if (oldest) calls.delete(oldest.row.id)
    }
    calls.set(id, {row, args:display(call.args), result:''})
    publish()
    return (output, status = 'success') => {
      const item = calls.get(id)
      if (!item || item.row.status !== 'running') return
      item.row = {...row,status,elapsed:Math.max(0,Date.now()-row.startedAt)}
      item.result = display(output)
      publish()
    }
  }
  return {
    start,
    background(id,jobId,peek) {
      const item = calls.get(id)
      if (!item) return
      item.row = {...item.row,status:'background',jobId}
      item.peek = peek
      publish()
    },
    settled(id,status) {
      const item = calls.get(id)
      if (item?.row.status!=='background') return
      item.result = display(item.peek())
      delete item.peek
      item.row = {...item.row,status,elapsed:Date.now()-item.row.startedAt}
      publish()
    },
    // Model narration is only retrieved on demand by this session's UI.
    // Keep it separate from tool calls, including their counts and limits.
    note(text) {
      const id = randomUUID()
      if (notes.size>=16) notes.delete(notes.keys().next().value)
      notes.set(id,display(text))
      return id
    },
    rows: () => Array.from(calls.values(), c => c.row).reverse(),
    detail(id) {
      if (notes.has(id)) return {status:'success',result:notes.get(id)}
      const item = calls.get(id)
      if (!item) return null
      const {args,result,row:{status}} = item
      return {args,result:item.peek ? display(item.peek()) : result,status}
    },
    clear() { calls.clear(); notes.clear() },
  }
}
