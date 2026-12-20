import { priorityRank } from './task-priority.mjs'
import { needsDecision } from './progress.mjs'
import { EVENT_TYPES } from './envelope.mjs'

export function askingAboutOptions(text) {
  return /^(?:顺便问|插一句|题外话|岔开一下|先别选|先不选|先等等|先别决定|等一下|先解释|有什么区别)|[？?]$|有什么区别|哪个更|各自的优缺点|为什么/.test(text.trim())
}

function clip(value, limit) {
  const text = String(value || '').trim()
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function deliverySummary(task, payload) {
  // Read the original record before clipping. Evidence and gaps may come
  // after hundreds of lines that were moved to the task's artifact store.
  const raw = String(task?.result || payload.summary || payload.message || '').replace(/^【[^\n]+交回】\s*/, '')
  const [body, gaps] = raw.split('\n\n未完成/风险：')
  const [summary, evidence] = body.split('\n\n验证：')
  return [clip(summary, 360), evidence && '验证 · ' + clip(evidence, 180),
    gaps && '仍需注意 · ' + clip(gaps, 200),
    task?.goalReview && '目标复核 · ' + task.goalReview.reason,
    payload.artifact_ref && '完整记录可在任务中查看。'].filter(Boolean).join('  \n')
}

// These notifications carry decisions and evidence. They must not wait
// on a provider, be rewritten as instructions, or trigger another tool.
export function createTaskNotices(listProgress = () => []) {
  const recent = new Map()
  return function taskNotice(bot, event, task, related = []) {
    const p = event.payload
    const id = event.task_id
    const label = id + '「' + (task?.title || p.title || '后台任务') + '」'
    let summary, reply, token
    switch (event.event_type) {
      case EVENT_TYPES.TASK_APPROVAL:
        summary = '任务授权'
        reply = p.message
        token = p.requestId && p.requestId + ':' + p.stage
        break
      case EVENT_TYPES.TASK_WAITING_USER:
        summary = id + ' 等你确认'
        reply = [label + ' 需要你确认', p.question, ...(p.options || []).map((option,i) => (i+1) + '. ' + option)].join('\n')
        token = p.questionId
        break
      case EVENT_TYPES.TASK_COMPLETED:
        summary = id + ' 的交付记录'
        reply = label + (task?.status === 'done' ? '已验收。' :
          task?.goalReview?.decision === 'manual' ? '已交回阶段结果，需你确认。' : '已经完成，待验收。') + '  \n' + deliverySummary(task,p)
        if (task?.priority === 'urgent') {
          const waiting = related.filter(t => t.id !== id && t.conversationId === event.conversation_id &&
            !['done','canceled'].includes(t.status) && t.waitingUser)
          if (waiting.length) reply += '\n还有 ' + waiting.length + ' 项等你确认，可问「我的待办」。'
        }
        token = 'completed'
        break
      case EVENT_TYPES.TASK_FAILED:
        if (task?.waitingUser) return null
        summary = id + ' 执行受阻'
        reply = label + ' 暂时无法继续。\n' + clip(p.error || p.message || '请在任务会话中查看原因。',400)
        token = 'failed'
        break
      case EVENT_TYPES.TASK_INTERMEDIATE:
        if (bot?.runtime?.feedbackPolicy !== 'milestone' || task?.waitingUser || !p.message?.trim()) return null
        // The live scene already received this frame. Do not bury a pending
        // decision under progress updates from a different task.
        if (needsDecision(related, listProgress(event.conversation_id))) return null
        if (related.some(t => t.conversationId === event.conversation_id && t.id !== id &&
            t.status === 'in_progress' && t.activeRoundId && priorityRank(t) > 1 && priorityRank(t) > priorityRank(task))) return null
        summary = id + ' 的阶段进展'
        reply = label + ' 有新进展。\n' + clip(p.message,400)
        token = p.message.trim().replace(/\s+/g,' ')
        break
      default:
        return null
    }
    for (const next of p.following || []) {
      reply += '\n' + next.id + (next.ready ? ' 将接着执行。' : ' 尚未启动，需你确认后续安排。')
    }
    const key = [event.conversation_id,id,event.task_revision,event.execution_id,event.event_type].join('/')
    if (token && event.execution_id) {
      if (recent.get(key) === token) return null
      recent.set(key,token)
      if (recent.size > 512) recent.delete(recent.keys().next().value)
    }
    const voiceKind = event.event_type === EVENT_TYPES.TASK_INTERMEDIATE ? 'progress' :
      event.event_type === EVENT_TYPES.TASK_COMPLETED ? 'delivery' :
      event.event_type === EVENT_TYPES.TASK_APPROVAL && p.stage !== 'approval_pending' ? 'resolved' : 'decision'
    return { reply:reply.trim(), summary, voiceKind, detail:p.summary || p.error || reply,
      toolCalls:[], routeInfo:{ provider:'runtime',model:'task-notice' } }
  }
}
