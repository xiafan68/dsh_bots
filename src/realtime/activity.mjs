import { randomUUID } from 'node:crypto'

// Only expose stage labels and user requests. Never send model scratch text,
// tool arguments, page contents or raw tool results to the activity feed.
export function toolReceipt(name, output, failed = false) {
  if (failed) return '调用失败'
  if (typeof output !== 'string') return '收到回执'
  if (output.startsWith('此操作已执行过')) return '跳过重复调用'
  if (!name.startsWith('aif_')) return '收到回执'
  if (/^NOT_CONNECTED\b/.test(output)) return '未连接，请检查 AIF 授权'
  if (/^(BUSY|NO_SESSION|DISCONNECTED)$/.test(output)) return output
  try {
    const data = JSON.parse(output)?.untrustedPageData
    if (data?.error) return '未成功 · ' + (/^[A-Z_]{1,48}$/.test(data.error) ? data.error : '请检查页面')
    if (data?.status === 'requested') return '已请求，显示未确认'
    if (data?.status === 'tab_active') return '标签已激活'
    if (name === 'aif_manifest') {
      if (data?.webAccess === 'missing') return '网页未连接，点浏览器上的 AIF'
      if (data?.webAccess === 'draw') return '仅可标注，点 AIF 开启文字读取'
      if (data?.webAccess === 'text') return '可读当前网页文字'
      if (data?.webAccess === 'states') return '网页已开放状态读取'
      if (data?.webAccess === 'empty') return '网页未开放可读状态'
      if (Array.isArray(data?.tabs)) return '已授权 ' + data.tabs.length + ' 个标签'
    }
  } catch { /* Plain text is also a valid tool response. */ }
  return '收到回执'
}

export function createActivity(onChange) {
  const pending = new Map()
  let rows = [], recent = [], updatedAt = 0
  const snapshot = () => ({updatedAt, running:[...pending.values()], recent})
  function publish() {
    updatedAt = Math.max(Date.now(), updatedAt + 1)
    onChange?.(rows, snapshot())
  }
  function note(label, title, startedAt) {
    const at = Date.now()
    recent = [{at, label, title, elapsed:startedAt == null ? undefined : Math.max(0,at-startedAt)}, ...recent].slice(0,16)
  }
  function update(next) {
    for (const item of next) {
      const prev = rows.find(r => r.id === item.id)
      if (item.kind === 'analysis' && prev?.revision !== item.revision)
        note('Slow · ' + (prev ? '更新要求' : item.automatic ? '快速处理达到上限，转入分析' : '启动后台分析'),item.title)
      if (item.tool && item.stage !== 'thinking' && (prev?.tool !== item.tool || prev?.stage === 'thinking'))
        note((item.kind === 'analysis' ? 'Slow' : '工具') + ' · 调用 ' + item.tool,item.title)
    }
    for (const item of rows) {
      if (next.some(r => r.id === item.id)) continue
      if (item.kind === 'analysis') note('Slow · ' + (item.outcome || '已停止'),item.title,item.startedAt)
      else if (item.stage === 'thinking') note('Fast · 整理回执结束 · ' + item.tool,item.title,item.startedAt)
      else if (!item.tools?.includes(item.tool)) note(item.tool + ' · 已停止等待',item.title,item.startedAt)
    }
    rows = next
    publish()
  }
  async function track(label, request, signal, run, describe) {
    const id = randomUUID(), startedAt = Date.now()
    const title = String(request || '').replace(/\s+/g,' ').slice(0,80)
    pending.set(id,{id,label,title,startedAt})
    publish()
    let outcome = '失败'
    const end = () => {
      if (!pending.delete(id)) return
      note(label + ' · ' + (signal?.aborted ? '已中断' : outcome),title,startedAt)
      publish()
    }
    signal?.addEventListener('abort',end,{once:true})
    try {
      signal?.throwIfAborted()
      const result = await run()
      outcome = describe ? describe(result) : result?.toolCalls?.length ? '已选择 ' + result.toolCalls.map(c => c.name).join('、') :
        result?.reply ? '已返回' : '无需回复'
      return result
    } finally {
      signal?.removeEventListener('abort',end)
      end()
    }
  }
  function event(label,title,startedAt) {
    note(label,title,startedAt)
    publish()
  }
  return {snapshot,update,track,event}
}
