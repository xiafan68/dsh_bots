// Explicit chat controls are parsed from a single user message, never from
// model output, task text, a pasted conversation or an inferred approval.
export function taskSessionRequest(text) {
  const input = text.trim().replace(/[。！!]+$/u, '').replace(/^(?:请)?(?:帮我|给我)?/, '').trim()
  const accept = input.match(/^(?:把|将)?\s*(?:任务\s*)?(T-\d{4,}|刚才的任务|刚才那个任务|这项任务|这个任务)\s*(?:标记(?:为|成)?(?:已)?完成|验收通过|确认完成)$/iu)
    || input.match(/^(?:验收(?:通过)?|标记完成)\s*(?:任务\s*)?(T-\d{4,}|刚才的任务|这项任务|这个任务)$/iu)
  const view = input.match(/^(?:查看|看|展示|显示|发|给我看)?(?:一下|下)?\s*(?:任务\s*)?(T-\d{4,}|刚才|刚才的任务|这项任务|这个任务)\s*(?:(round-\d+)\s*)?(?:的)?(?:执行会话|会话|任务)?(?:的)?(?:完整回复|完整回答|完整输出|回复原文|执行原文|原文|原始回复)(?:\s*第\s*(\d+)\s*页)?$/iu)
  const ask = input.match(/^(?:追问|问问|问一下)\s*(?:任务\s*)?(T-\d{4,}|刚才的任务|这项任务|这个任务)\s*[，,:：\s]\s*(\S.*)$/iu)
  const match = accept || view || ask
  if (!match) return null
  return { action:accept ? 'accept' : view ? 'view' : 'ask',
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

export async function acceptDelivery(store, conversationId, id, { signal, explicit, deliveryRoundId }) {
  const task = await store.getTask(id)
  if (!task || task.conversationId !== conversationId || task.sourceRoomId || conversationId.startsWith('room:'))
    return '当前对话找不到这项任务。'
  if (task.status === 'done') return id + ' 已经是完成状态。'
  if (task.status !== 'in_review' || task.activeRoundId || task.waitingUser || !task.deliveryRoundId)
    return id + ' 还没有可验收的交付，未标记完成。'
  if (!explicit && deliveryRoundId !== task.deliveryRoundId)
    return '无法确认你指的是哪次交付，请核对后用任务编号标记完成。'
  if (task.humanReview || task.goalReview?.decision === 'manual')
    return id + ' 需要人工复核，请在任务详情中验收。'
  signal.throwIfAborted()
  const accepted = await store.reviewTask(id, { action:'accept', expectedUpdatedAt:task.updatedAt, actor:'me' })
  return accepted ? id + ' 已标记完成。' : id + ' 已更新，请核对最新交付后再验收。'
}
