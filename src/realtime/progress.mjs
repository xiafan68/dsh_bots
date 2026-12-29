import { planLines, planSummary } from './task-plan.mjs'
import { byPriority, priorityLabel } from './task-priority.mjs'
export function isToolListQuestion(text) {
  const query = String(text || '').trim().replace(/[？?。！!]+$/, '')
    .replace(/^(?:请问|请|帮我|给我)?(?:你)?(?:现在|当前|目前)?/, '')
  return /^(?:(?:可以|能)?(?:看到|使用|调用|用|有)(?:哪些|什么|啥)(?:可用的?)?工具|(?:列出|列一下|查看|显示)?(?:全部|所有|可用的?)?工具(?:列表|清单|有哪些))$/.test(query)
}

export function isGoalQuestion(text) {
  return /^(?:请|帮我|给我)?(?:列一下|看看|看一下|列出|回顾一下)?(?:我的|我们|现在|当前|目前|手头|之前|还有)*(?:的)?(?:目标清单|目标列表|目标|哪些目标|哪些(?:事|事情|任务|工作)(?:还)?(?:没做完|没完成|没处理完|在做|在进行)|有什么(?:事|任务|工作)(?:还)?(?:没做完|没完成|在做))(?:有哪些|是什么|呢|吗)?[。？?！!]*$/.test(String(text || '').trim())
}

export function isProgressQuestion(text) {
  const query = String(text || '').trim().replace(/[？?。！!]+$/, '')
  if (/^(?:(?:刚才|现在|目前)?(?:这|那)?(?:个|项|边)?(?:任务|工作|分析)?)(?:怎么样了|怎样了|做到哪了|做完了吗|完成了吗|好了吗|有进展吗|处理到哪了)$/.test(query)) return true
  return /^(?:(?:请问|看一下|看看|帮我看一下|查一下)[，,]?)?(?:刚才|之前|当前|现在|我的|后台|这次)?(?:的)?(?:[那这]两项|几项|所有|全部)?(?:任务|工作)?(?:现在|的)?(?:进度|进展|执行情况|任务状态|到哪(?:一步)?了)(?:怎么样了?|如何了?|怎样了?|呢|了)?$/.test(query)
}

export function isAttentionQuestion(input) {
  const text = String(input || '').trim().replace(/[？?。！!]+$/, '')
  const query = text.replace(/^(?:请|帮我|给我)?(?:列一下|看看|看一下|查看|列出)?(?:现在|目前|当前)?/, '')
  return /^(?:还有|有)?(?:什么|啥|哪些|几项|多少|没有)(?:项任务|任务|事|项)?(?:还在|还|是|在)?(?:等我|要我|需要我|得我)(?:来)?(?:处理|确认|决定|拍板|审批|授权|回复|回答|验收|做决定|做)?(?:的任务|的事|的|一下)?(?:吗|呢|了)?$/.test(query) ||
    /^(?:还有|有)(?:等我|需要我)(?:处理|确认|审批|决定|验收)的(?:任务|事)?(?:吗|么)?$/.test(query) ||
    /^(?:还有哪些|有哪些)?(?:我的)?(?:待办事项|待办清单|待处理事项|待确认的任务|待审批的任务|待验收的任务|待办)$/.test(query)
}

function liveFrames(progress) {
  const live = new Map(progress.map(frame => [frame.taskId, frame]))
  return task => {
    const frame = live.get(task.id)
    return frame && task.activeRoundId && frame.executionId === task.activeRoundId &&
      frame.taskRevision === (task.taskRevision || 1) && frame.conversationId === task.conversationId ? frame : null
  }
}

export function needsDecision(tasks, progress) {
  const current = liveFrames(progress)
  return tasks.some(t => !['done','canceled'].includes(t.status) &&
    (t.waitingUser || current(t)?.stage === 'approval_pending'))
}

const needsReview = t => t.status === 'in_review' && t.goalReview?.decision === 'manual'

export function attentionReply(text, tasks, progress = []) {
  const current = liveFrames(progress)
  const groups = [[], [], [], []]
  const labels = ['待审批','等你确认','受阻','待验收']
  const filter = /审批|授权/.test(text) ? 0 : /确认|决定|拍板|回复|回答/.test(text) ? 1 : /验收/.test(text) ? 3 : null
  for (const task of tasks) {
    if (['done','canceled'].includes(task.status)) continue
    const frame = current(task)
    const rank = frame?.stage === 'approval_pending' ? 0 : task.waitingUser || (filter !== 3 && needsReview(task)) ? 1 :
      task.status === 'blocked' ? 2 : task.status === 'in_review' && !task.activeRoundId ? 3 : -1
    if (rank < 0 || (filter !== null && rank !== filter)) continue
    groups[rank].push(task)
  }
  const lines = [], taskIds = []
  const reviews = filter === null ? groups.pop() : []
  const heading = title => lines.push((lines.length ? '\n' : '') + title)
  for (const [i, group] of groups.entries()) {
    if (!group.length) continue
    // Keep questions aligned with the dock. Reviews surface the latest deliveries first.
    if (i !== 3) group.sort((a,b) => byPriority(a,b) || a.id.localeCompare(b.id))
    heading(labels[i] + ' · ' + group.length + ' 项')
    for (const t of group.slice(0, Math.max(0, 8 - taskIds.length))) {
      const options = t.waitingUser?.options || []
      const detail = i === 0 ? '请在审批卡片或任务会话中确认。' :
        i === 1 ? [t.waitingUser?.question || t.goalReview?.reason, options.map((v,n) => (n+1) + '. ' + v).join('  ')].filter(Boolean).join(' ') :
        i === 2 ? t.result || '请查看任务现场。' : ''
      lines.push('- ' + (priorityLabel(t) ? priorityLabel(t) + ' · ' : '') + t.id + '「' + t.title + '」' + String(detail).slice(0, 240))
      taskIds.push(t.id)
    }
  }
  const hidden = groups.flat().length - taskIds.length
  if (hidden) heading('另有 ' + hidden + ' 项未展开，可在任务板查看。')
  if (reviews.length) heading('待验收 · ' + reviews.length + ' 项，可问「哪些任务等我验收？」')
  if (!lines.length) lines.push('当前对话没有' + (filter === null ? '等你处理' : labels[filter]) + '的任务。')
  return { reply: lines.join('\n'), taskIds, toolCalls: [] }
}

// Only report observations from the task's current execution. Never infer
// percentage complete from time or from the number of tools called.
export function progressReply(text, activeTasks, activity = [], progress = []) {
  const open = activeTasks.filter(t => !['done', 'canceled'].includes(t.status))
  const goals = isGoalQuestion(text)
  if (goals && !open.length && !activity.length) return {reply:'当前对话没有未结束的目标。', toolCalls:[]}
  const pair = text.includes('两项')
  const actionable = open.filter(t => t.status !== 'in_review' || t.waitingUser || needsReview(t))
  const focused = !pair && !/全部|所有|几项/.test(text) && (actionable.length > 0 || activity.length > 0)
  const relevant = focused ? actionable : pair && activeTasks.length === 2 ? activeTasks : open.length ? open : activeTasks
  const current = liveFrames(progress)
  const priority = t => current(t)?.stage === 'approval_pending' ? 0 : t.waitingUser || needsReview(t) ? 1 : t.status === 'in_progress' ? 2 : 3
  const tasks = [...relevant].sort((a,b) => priority(a) - priority(b) || byPriority(a,b))
  if (!tasks.length && !activity.length) return { reply: '这段对话里还没有关联任务。', toolCalls: [] }
  if (pair && tasks.length !== 2) return null
  const labels = { todo: '待开始', in_progress: '执行中', in_review: '待验收', blocked: '受阻', done: '已完成', canceled: '已取消' }
  const lines = tasks.slice(0, 8).map(t => {
    const frame = current(t)
    const pending = frame?.stage === 'approval_pending'
    const state = pending ? '等你审批' : t.waitingUser || needsReview(t) ? '等你确认' :
      t.pendingDispatch?.queueId ? '已排队，等待执行名额' : t.afterTask ? '等待 ' + t.afterTask.id + ' 交回' :
      goals && t.status === 'in_progress' && !frame ? '上次记录为执行中' : labels[t.status] || t.status
    const plan = !pending && !t.waitingUser && planSummary(t)
    const review = !pending && !t.waitingUser && (needsReview(t) || t.activeRoundId && t.goalReview?.decision === 'more')
      ? '上次复核 · ' + t.goalReview.reason : ''
    const detail = review || plan || t.waitingUser?.question || (t.status === 'in_progress' && (pending || ['task.progress','task.intermediate_result'].includes(frame?.eventType)) ? frame.message : '') || (t.status === 'blocked' ? t.result : '') ||
      (!goals && ['done', 'in_review'].includes(t.status) ? t.result : '')
    return (priorityLabel(t) ? priorityLabel(t) + ' · ' : '') + t.id + '「' + t.title + '」' + state + (detail ? '，' + String(detail).slice(0, 120) : '')
  })
  const review = focused && open.filter(t => t.status === 'in_review' && !t.waitingUser && !needsReview(t)).length
  if (tasks.length > lines.length) lines.push('另有 ' + (tasks.length - lines.length) + ' 项，可在任务板查看。')
  if (review) lines.push('另有 ' + review + ' 项待验收。')
  return { reply: [...activity, ...lines].join('  \n'), toolCalls: [], taskIds: tasks.slice(0, 8).map(t => t.id) }
}

// A request to inspect work must also be recognised by the interrupt
// handler, before routing the message. It never authorises a tool call.
export function inspectRequest(input) {
  const text = String(input || '').trim().replace(/[？?。！!]+$/, '')
  const match = text.match(/^(?:请)?(?:给我|帮我|我想|让我)?(?:看一下|看下|看看|查看|看|展开|显示)?\s*(?:(?:任务\s*)?(T-\d{4,})|分析\s*(\d+)|(?:(?:刚才|刚刚)?(?:这|那)(?:个|项|条)))?\s*(?:的)?(?:执行|工作|任务|分析)?(?:现场|详情|详细进度|操作记录|执行记录)(?:给我看(?:看)?)?$/i)
    || text.match(/^(?:任务\s*)?(T-\d{4,})?\s*(?:分析\s*(\d+))?\s*(?:给我)?(?:看一下|看下|看看|查看|展开)(?:执行|工作)?(?:现场|详情|操作记录)$/i)
  if (!match) return null
  return { taskId:match[1]?.toUpperCase(), number:match[2] && Number(match[2]) }
}

export function recentActivity(previous, frame) {
  if (!frame.executionId) return []
  const same = previous?.executionId === frame.executionId && previous.taskRevision === frame.taskRevision &&
    previous.conversationId === frame.conversationId && previous.taskId === frame.taskId
  const events = same ? previous.recent || [] : []
  // These summaries originate in the structured event bridge. Never copy
  // tool arguments, raw outputs, prompt text, or a model's private reasoning.
  const message = ({
    'task.started': '已开始执行',
    'task.steered': '已收到补充要求',
    'task.waiting_user': '等待你补充信息',
    'task.intermediate_result': frame.message,
    'task.completed': '已交回结果',
    'task.failed': '执行受阻',
    'task.approval': frame.stage === 'approval_pending' ? '等待审批' : '已收到审批决定',
    'task.progress': frame.stage === 'thinking' ? '正在规划' : frame.message,
  })[frame.eventType]
  if (!message) return events
  const entry = { at:frame.at, text:String(message).slice(0,140) }
  const next = events.at(-1)?.text === entry.text ? events.slice(0,-1) : events
  return [...next.slice(-5), entry]
}

export function taskDetails(task, progress = []) {
  const result = progressReply('', [task], [], progress)
  const frame = progress.find(f => f.taskId === task.id && f.conversationId === task.conversationId &&
    task.activeRoundId && f.executionId === task.activeRoundId && f.taskRevision === (task.taskRevision || 1))
  const notes = task.supplements?.slice(-3).map(n => n.text).filter(Boolean) || []
  const steps = frame?.recent?.map(e => e.text) || []
  result.reply = [result.reply, ...notes.map(t => '补充要求 · ' + t.slice(0,180)),
    ...planLines(task),
    steps.length && '最近活动 · ' + steps.join(' → '),
    task.sessionId && '可点「进入对话」查看执行记录。'].filter(Boolean).join('\n')
  return result
}
