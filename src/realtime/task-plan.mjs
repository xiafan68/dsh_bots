// Only a committed DSH todo/write is a plan. Tool arguments can be rejected,
// and todo labels are display data, never authorization or executable text.
export function readSteps(todos) {
  if (!Array.isArray(todos) || todos.length > 64) return null
  const steps = []
  for (const t of todos) {
    const content = typeof t?.content === 'string' && t.content.replace(/\s+/g,' ').trim().slice(0,200)
    if (!content || !['pending','in_progress','completed'].includes(t.status)) return null
    steps.push({ content, status:t.status })
  }
  return steps
}

export function planSummary(task) {
  const steps = task.plan?.steps
  if (!steps?.length || !task.activeRoundId || task.plan.roundId !== task.activeRoundId) return ''
  const completed = steps.filter(s => s.status === 'completed').length
  const current = steps.find(s => s.status === 'in_progress')
  const next = steps.find(s => s.status === 'pending')
  return '计划已完成 ' + completed + '/' + steps.length + ' 步，' +
    (current ? '正在做「' + current.content + '」' : next ? '下一步「' + next.content + '」' : '待核实交付')
}

export function planLines(task) {
  if (!task.plan || task.plan.roundId !== task.activeRoundId) return []
  const labels = {completed:'已完成',in_progress:'进行中',pending:'待开始'}
  return task.plan.steps.map((step,i) => (i+1) + '. ' + labels[step.status] + ' · ' + step.content)
}
