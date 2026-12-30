import { randomUUID } from 'node:crypto'
import { createToolTrace } from './tool-trace.mjs'

// Only expose stage labels and user requests. Never send model scratch text,
// tool arguments, page contents or raw tool results to the activity feed.
// Keep decisions independent of the localized activity labels.
export function toolFailure(name, output) {
  if (!name.startsWith('aif_') || typeof output !== 'string') return ''
  const status = output.match(/^(NOT_CONNECTED|BUSY|NO_SESSION|DISCONNECTED|DESKTOP_REQUIRED|INVALID_AUTHORIZATION_REQUEST|CANCELLED)\b/)
  if (status) return status[1]
  try {
    const data = JSON.parse(output)?.untrustedPageData
    if (data?.error || data?.ok === false) {
      const code = data.error || data.code
      return typeof code === 'string' && /^[A-Z_]{1,48}$/.test(code) ? code : 'ERROR'
    }
    if (data?.shown === false) return 'NOT_SHOWN'
  } catch { /* Unstructured host text stays available to the model. */ }
  return ''
}

export function toolReceipt(name, output, failed = false) {
  if (failed) return '调用失败'
  if (typeof output !== 'string') return '收到回执'
  if (output.startsWith('此操作已执行过')) return '跳过重复调用'
  if (name === 'office_python' || name === 'office_layout' || name === 'office_selection') {
    try {
      const receipt = JSON.parse(output)
      if (receipt.status === 'preview') return 'Office 排版检查完成，未写入'
      if (receipt.status === 'review') return 'Office 已修改，版面需复核'
      if (receipt.status === 'blocked') return 'Office 未执行，目标或范围无效'
      if (receipt.status === 'unchanged') return 'Office 属性已符合要求，未写入'
      if (receipt.status === 'verified' && Number.isSafeInteger(receipt.verifiedAt)) {
        return receipt.formatPreserved === false ? 'Office 内容已修改，格式需核对' : 'Office 已修改并回读核对'
      }
    } catch { /* Never display raw document data. */ }
    return 'Office 结果待核对'
  }
  if (!name.startsWith('aif_')) return '收到回执'
  const error = toolFailure(name,output)
  if (error === 'NOT_CONNECTED') return '未连接，请检查 AIF 授权'
  if (error === 'AUTHORIZATION_DENIED') return '用户未授权'
  if (error === 'CANCELLED') return '已取消'
  if (error === 'UNKNOWN_ANNOTATION') return '标注编号不存在 · UNKNOWN_ANNOTATION'
  if (error) return '未成功 · ' + error
  try {
    const receipt = JSON.parse(output)
    const data = receipt?.untrustedPageData
    if (name === 'aif_authorization') {
      if (data?.tabs && data.page) return '跨页' + (data.tabs.granted?'可用':'不可用') +
        ' · 网页' + (data.page.granted?'已授权':data.page.available?'未授权':'不可用')
      if (receipt?.status==='pending') return '等待用户确认'
    }
    if (data?.shown === true) return '标注已显示'
    if (data?.cleared === true) return '标注已清除'
    if (data?.status === 'requested') return '已请求，显示未确认'
    if (data?.status === 'tab_active') return '标签已激活'
    if (name === 'aif_manifest') {
      if (data?.treeAvailable === true) return '可读当前网页可访问性树'
      if (data?.webAccess === 'missing') return '网页未连接，点浏览器上的 AIF'
      if (data?.webAccess === 'draw') return '仅可标注，点 AIF 开启文字读取'
      if (data?.webAccess === 'text') return '可读当前网页文字'
      if (data?.webAccess === 'states') return '网页已开放状态读取'
      if (data?.webAccess === 'empty') return '网页未开放可读状态'
      if (Array.isArray(data?.tabs)) return '当前会话有 ' + data.tabs.length + ' 个标签'
    }
    if (name === 'aif_snapshot' && typeof data?.tree === 'string')
      return data.tree ? (data.clipped ? '已读取部分网页结构' : '已读取网页结构') : '当前视口没有可见节点'
  } catch { /* Plain text is also a valid tool response. */ }
  return '收到回执'
}

export function createActivity(onChange) {
  const pending = new Map()
  let queued = [], rows = [], recent = [], updatedAt = 0, loopId, jobReviewAt
  // Stage changes, narration and calls can all arrive in one millisecond.
  let order = 0
  const nextOrder = () => ++order
  const trace = createToolTrace(publish, nextOrder)
  const snapshot = () => ({updatedAt,...(queued.length && {queued}), running:[...pending.values()], recent, calls:trace.rows(),...(loopId && {loopId}),...(jobReviewAt && {waitingForJobs:true,jobReviewAt})})
  function setLoop(id,reviewAt) {
    if (loopId===id && jobReviewAt===reviewAt) return
    jobReviewAt = reviewAt
    loopId = id
    publish()
  }
  function publish() {
    updatedAt = Math.max(Date.now(), updatedAt + 1)
    onChange?.(rows, snapshot())
  }
  function note(label, title, startedAt, metadata) {
    const at = Date.now()
    recent = [{at, label, title, elapsed:startedAt == null ? undefined : Math.max(0,at-startedAt),
      order:metadata?.order ?? nextOrder(), ...metadata}, ...recent].slice(0,16)
  }
  function progress(text) {
    note('过程说明',undefined,undefined,{noteId:trace.note(text)})
    publish()
  }
  function update(next) {
    for (const item of next) {
      const prev = rows.find(r => r.id === item.id)
      if (item.kind === 'analysis' && prev?.revision !== item.revision)
        note('Slow · ' + (prev ? '更新要求' : item.automatic ? '快速处理达到上限，转入分析' : '启动后台分析'),item.title)
      if (item.tool && item.stage !== 'thinking' && (prev?.tool !== item.tool || prev?.stage === 'thinking'))
        note((item.kind === 'analysis' ? 'Slow' : '工具') + ' · 调用 ' + item.tool,item.title,undefined,{toolStart:item.tool})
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
    const order = nextOrder()
    pending.set(id,{id,label,title,startedAt,order})
    publish()
    let outcome = '失败'
    const end = () => {
      if (!pending.delete(id)) return
      const receipt = signal?.aborted ? '已中断' : outcome
      note(label + ' · ' + receipt,title,startedAt,{id,order,startedAt,receipt})
      publish()
    }
    signal?.addEventListener('abort',end,{once:true})
    try {
      signal?.throwIfAborted()
      const result = await run(id)
      outcome = describe ? describe(result) : result?.toolCalls?.length ? '已选择 ' + result.toolCalls.map(c => c.name).join('、') :
        result?.reply ? '已返回' : '无需回复'
      return result
    } finally {
      signal?.removeEventListener('abort',end)
      end()
    }
  }
  function event(label,title,startedAt,metadata) {
    note(label,title,startedAt,metadata)
    publish()
  }
  function setQueued(items) { queued=items; publish() }
  return {snapshot,update,track,event,progress,trace,setLoop,setQueued}
}
