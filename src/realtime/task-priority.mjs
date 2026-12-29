const levels = { urgent: 3, high: 2, normal: 1, low: 0 }
export const priorityRank = task => levels[task?.priority] ?? 1
export const byPriority = (a,b) => priorityRank(b) - priorityRank(a)
export const priorityLabel = task => ({urgent:'紧急', high:'高优先级', low:'低优先级'})[task.priority] || ''

export function priorityRequest(input) {
  const text = input.trim().replace(/[。！!]+$/, '')
  const first = text.match(/^(?:请)?(?:先做|先处理|优先处理|优先做)\s*(.+?)(?:[，,]\s*(?:其他|其它|其余)(?:的|任务)?(?:晚点|稍后|等会)(?:再说|再看|再提醒))?$/)
  if (first) return { target:first[1].trim(), priority:'urgent' }
  const reset = text.match(/^(?:请)?(?:把)?\s*(.+?)\s*(?:恢复(?:到)?普通优先级|取消置顶)$/)
  return reset && { target:reset[1].trim(), priority:'normal' }
}

// Only act on an existing task in this conversation. A priority change must
// neither answer a waiting question nor dispatch a new execution round.
export async function changePriority(request, { tasks, conversationId, store, replyTask, focus, signal }) {
  const say = (reply, taskIds = []) => ({ reply, taskIds, toolCalls:[] })
  const { target, priority } = request
  const pointer = /^(?:刚才)?[这那](?:个|项|条)(?:任务)?$/.test(target)
  const explicit = target.match(/^(?:任务\s*)?(T-\d{4,})$/i)?.[1]?.toUpperCase()
  const id = explicit || (pointer && (replyTask?.taskId || focus?.任务号))
  const choices = tasks.filter(t => t.conversationId === conversationId && !['done','canceled','in_review'].includes(t.status))
  const hits = choices.filter(t => id ? t.id === id : !pointer && t.title === target)
  if (!hits.length && !pointer && !explicit && priority === 'urgent' && !tasks.some(t => t.title === target)) return null
  if (hits.length > 1) return say('有同名任务，请带上任务号。' + hits.map(t=>t.id).join('、'))
  const task = hits[0]
  if (!task || (replyTask && (task.id !== replyTask.taskId || (task.taskRevision || 1) !== replyTask.revision ||
      (replyTask.questionId ? task.waitingUser?.id !== replyTask.questionId : task.activeRoundId !== replyTask.round)))) {
    return say('请指定当前对话中尚未交付的任务，例如「优先处理 T-0001」。')
  }
  signal?.throwIfAborted()
  if (task.priority !== priority) {
    try {
      const updated = await store.updateTask(task.id, { priority, expectedUpdatedAt:task.updatedAt })
      if (!updated) return say('找不到这项任务，优先级未改变。')
    } catch {
      return say('未能更新优先级，请核对最新任务状态。')
    }
  }
  const label = task.id + '「' + task.title + '」'
  if (task.afterTask && !task.pendingDispatch?.queueId) return say(label + (priority === 'urgent' ? '已标为紧急' : '已恢复普通优先级') +
    '，仍需等 ' + task.afterTask.id + ' 交回后启动。',[task.id])
  return say(label + (priority === 'urgent' ? '已标为紧急，优先展示进展。其他任务仍按原计划执行。' :
    '已恢复普通优先级。') + (task.waitingUser ? '\n仍需你确认 · ' + task.waitingUser.question : ''), [task.id])
}
