// Explicit chat controls are parsed from a single user message, never from
// model output, task text, a pasted conversation or an inferred approval.
export function personalTaskRequest(text, messageId, now = new Date()) {
  const input = text.trim()
  // Route explicit first-person requests to a restricted supervisor decision.
  // Only that decision can write a personal task. A read/query is never a write.
  if (/[\r\n]|<fast_|<invoke|^(?:不要|不用|取消|先别)|(?:不要|别|不用|不需要|暂不)(?:再|给我|帮我)?(?:创建|添加|新增|记录|建|加)|[？?]$/iu.test(input)) return null
  const command = input.replace(/\s+/g,'')
  const verb = /^(?:请|麻烦)?(?:你|让slow)?(?:帮我|给我|替我|为我)?(?:在我的(?:任务|待办)(?:里|中))?(?:添加|增加|新增|加|新建|创建|建|记录|记下|记|把.{1,100}(?:加入|加到|记到|放到))/i
  const owner = /(?:我的(?:个人)?(?:任务|待办)|个人(?:任务|待办)|本人(?:的)?(?:任务|待办)|(?:给我|帮我|替我|为我).{0,10}待办|(?:任务|待办).{0,30}(?:指派给我|负责人[是为：:]我|我自己做|我来做|我(?:下周|下星期|明天|今天)要))/
  if (!verb.test(command) || !owner.test(command)) return null
  return personalTaskSource(input,messageId,now)
}

// Date annotation only. This must never decide whether a tool is available.
export function personalTaskSource(input,messageId,now = new Date()) {
  const request = {text:input,messageId}
  if (/下周|下星期|下礼拜/.test(input) && !/下下(?:周|星期|礼拜)/.test(input)) {
    const monday = new Date(now.getFullYear(),now.getMonth(),now.getDate()+8-(now.getDay()||7))
    const date = delta => new Date(Date.UTC(monday.getFullYear(),monday.getMonth(),monday.getDate()+delta)).toISOString().slice(0,10)
    request.week = date(0) + ' 至 ' + date(6)
  }
  return request
}

export function taskSessionRequest(text) {
  const input = text.trim().replace(/[。！!]+$/u, '').replace(/^(?:请)?(?:帮我|给我|麻烦你)?/, '').trim()
    .replace(/@\[(T-\d{4,})(?: [^\]\r\n]*)?\]\(dsh-task:\1\)/giu, '$1')
    .replace(/@(T-\d{4,})/giu, '$1')
  const accept = input.match(/^(?:把|将)?\s*((?:任务\s*)?T-\d{4,}|(?:刚才|刚刚)?(?:的|这项|这个|那项|那个)?任务|这项|这个|它)\s*(?:的?状态)?\s*(?:标记(?:为|成)?(?:已)?完成|(?:改|设|设置|更新)(?:为|成)(?:已)?完成|验收通过|确认(?:已)?完成)(?:了|吧)?$/iu)
    || input.match(/^(?:验收(?:通过)?|标记(?:为)?完成|确认完成)\s*((?:任务\s*)?T-\d{4,}|刚才的任务|这项任务|这个任务|任务)$/iu)
  if (accept || /^(?:验收通过|确认完成|标记完成)(?:了|吧)?$/.test(input))
    return {action:'accept', taskId:accept?.[1].match(/T-\d+/i)?.[0].toUpperCase() || null}
  if (/^(?:查看|看看|列出|显示|列一下)?(?:任务板上?的?)?(?:待验收(?:的)?任务|待验收列表|待验收任务卡片|(?:有|还有)?哪些任务(?:等我|需要我|待)验收)[？?]?$/.test(input))
    return {action:'reviews'}
  const card = input.match(/^(?:查看|看看|显示|打开|查一下)?\s*(?:任务(?:卡片)?)?\s*(T-\d{4,})\s*(?:的)?(?:任务卡片|卡片|状态|进度|完成了吗|完成了没)?[？?]?$/iu)
  // A bare ID can answer an outstanding task-selection question.
  if (card && !/^(?:任务\s*)?T-\d{4,}$/i.test(input)) return {action:'card', taskId:card[1].toUpperCase()}
  const view = input.match(/^(?:查看|看|展示|显示|发|给我看)?(?:一下|下)?\s*(?:任务\s*)?(T-\d{4,}|刚才|刚才的任务|这项任务|这个任务)\s*(?:(round-\d+)\s*)?(?:的)?(?:执行会话|会话|任务)?(?:的)?(?:完整回复|完整回答|完整输出|回复原文|执行原文|原文|原始回复)(?:\s*第\s*(\d+)\s*页)?$/iu)
  const ask = input.match(/^(?:追问|问问|问一下)\s*(?:任务\s*)?(T-\d{4,}|刚才的任务|这项任务|这个任务)\s*[，,:：\s]\s*(\S.*)$/iu)
  const match = view || ask
  if (!match) return null
  return { action:view ? 'view' : 'ask',
    taskId:/^T-/i.test(match[1]) ? match[1].toUpperCase() : null, roundId:view?.[2]?.toLowerCase(),
    page:Number(view?.[3] || 1), question:ask?.[2] }
}

export function formatTaskSession(data) {
  if (!data) return '当前对话没有可读取的本轮回复。'
  if (!data.text) return '这轮记录只有 ' + data.pages + ' 页。'
  const range = data.endPage > data.page ? data.page + '–' + data.endPage : data.page
  const more = data.endPage < data.pages ? '\n\n继续查看可说“查看 ' + data.taskId + ' ' + data.roundId + ' 的原文 第' + (data.endPage+1) + '页”。' : ''
  return data.taskId + ' · ' + data.roundId + ' · 第 ' + range + '/' + data.pages + ' 页\n\n' +
    (data.replies ? '' : '未取得会话原文，以下仅为交付记录。\n') + data.text + more
}

// The board is shared, but a task tied to another chat must stay there.
export function canLinkTask(task, conversationId) {
  if (!task || !conversationId || conversationId.startsWith('room:') || task.sourceRoomId) return false
  const owner = task.conversationId || task.sourceSessionId
  return !owner || owner === conversationId
}

// Bind each card to the version read by the query, including legacy board
// deliveries that predate deliveryRoundId. Never derive links from model text.
export function taskRefs(tasks, conversationId) {
  return Object.fromEntries(tasks.filter(t => canLinkTask(t, conversationId)).map(t => [t.id, {
    sessionId:conversationId, updatedAt:t.updatedAt, roundId:t.deliveryRoundId || null,
    review:t.status === 'in_review' && !t.activeRoundId && !t.waitingUser && !t.pendingDispatch,
  }]))
}

function latestTaskCard(session, id) {
  const events = session.snapshotEvents?.(Math.max(0,session.seq-256)) || []
  const last = events.findLast(e => e.type === 'assistant/message' && !e.data?.interrupted &&
    e.data?.dshBotsTaskIds?.length && (!id || e.data.dshBotsTaskIds.includes(id)))?.data
  if (!last || !id && last.dshBotsTaskIds.length !== 1) return null
  const key = id || last.dshBotsTaskIds[0]
  const ref = last.dshBotsTaskRefs?.[key]
  if (ref && ref.sessionId !== session.id) return null
  return {id:key, ref, roundId:ref?.roundId || last.dshBotsDeliveryRoundId}
}

export async function reviewFromChat(store, session, request, signal) {
  const recent = request.action === 'accept' && latestTaskCard(session, request.taskId)
  const id = request.taskId || recent?.id
  const sessionId = session.id
  let reply, shown
  if (!id) {
    const tasks = (await store.listTasks()).filter(t => canLinkTask(t, sessionId) &&
      t.status === 'in_review' && !t.activeRoundId && !t.pendingDispatch && !t.waitingUser)
    shown = tasks.slice(0, 12)
    reply = !tasks.length ? '没有可验收的任务。' :
      (request.action === 'accept' ? '请指定要验收的任务，暂未修改。' : '') +
      '有 ' + tasks.length + ' 项待验收' + (tasks.length > shown.length ? '，先列出最近 12 项' : '') +
      '。可以点卡片，或回复“确认完成 ' + shown[0].id + '”。'
  } else {
    if (request.action === 'accept') {
      reply = await acceptDelivery(store, sessionId, id, {
        signal, explicit:!!request.taskId, deliveryRoundId:recent?.roundId, ref:recent?.ref,
      })
    }
    const task = await store.getTask(id)
    if (!canLinkTask(task,sessionId)) return {reply:'当前对话找不到这项任务。'}
    shown = [task]
    const status = {backlog:'未安排',todo:'待办',in_progress:'执行中',in_review:'待验收',blocked:'受阻',done:'已完成',canceled:'已取消'}
    reply ||= id + '「' + task.title + '」' + (task.waitingUser ? '等你确认' : status[task.status]) + '。'
  }
  return {reply, taskIds:shown.map(t => t.id), taskRefs:taskRefs(shown,sessionId)}
}

export async function acceptDelivery(store, conversationId, id, { signal, explicit, deliveryRoundId, ref }) {
  const task = await store.getTask(id)
  if (!canLinkTask(task,conversationId))
    return '当前对话找不到这项任务。'
  if (task.status === 'done') return id + ' 已经是完成状态。'
  if (task.status !== 'in_review' || task.activeRoundId || task.waitingUser || task.pendingDispatch)
    return id + ' 还没有可验收的交付，未标记完成。'
  const stale = ref && (ref.sessionId !== conversationId || !ref.review || ref.updatedAt !== task.updatedAt ||
    ref.roundId !== (task.deliveryRoundId || null))
  if (stale || deliveryRoundId && deliveryRoundId !== task.deliveryRoundId)
    return id + ' 已更新，请核对下方最新交付后再验收。'
  if (!ref && !deliveryRoundId && (task.humanReview || task.goalReview?.decision === 'manual'))
    return id + ' 需要人工复核，请先核对下方任务卡片。'
  if (!ref && (!explicit && !deliveryRoundId || !task.deliveryRoundId))
    return '无法确认你指的是哪次交付，请核对下方任务卡片后再验收。'
  signal.throwIfAborted()
  const accepted = await store.reviewTask(id, { action:'accept', expectedUpdatedAt:task.updatedAt, actor:'me' })
  return accepted ? id + ' 已标记完成。' : id + ' 已更新，请核对最新交付后再验收。'
}
