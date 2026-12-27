// Keep DSH's durable event log separate from the conversation surface. A
// message without a source is retained as a user message for compatibility
// with older host payloads. Internal messages must carry an explicit source.
export function isUserSurfaceMessage(message) {
  const kind = message?.source?.kind
  return kind == null || kind === 'user'
}

export function appendUserSurfaceMessage(session, message) {
  if (!isUserSurfaceMessage(message)) return null
  return session.append('user/message', message, { surfaceOp: 'append' })
}

// Exact envelope produced by older skill watchers. Only inspect historical
// records, never classify live input or a message submitted from the composer.
const oldSkillHeader = '【系统事件】\n【DSH 技能目录已更新】以下变化来自技能文件监视器。它只更新技能目录，不改变当前用户目标。需要使用时调用 skill({name}) 读取最新的完整 SKILL.md。\n'
export function isStoredSkillNotice(message) {
  const { source, content } = message || {}
  if (!source || source.rpcId || content?.length !== 1 || content[0]?.type !== 'text') return false
  const watcher = source.kind === 'runtime-context' && source.form === 'system-event'
  const legacy = source.kind === 'user' && Object.keys(source).length === 1
  return (watcher || legacy) && content[0].text?.startsWith(oldSkillHeader)
}

export function restoreRealtimeInbox(session, events) {
  // DSH replays splices across session/end-seed. Starting with empty queues
  // on each mount leaves older entries permanently below the last reply.
  const queues = { 'next-step': [], 'next-turn': [] }
  for (const {type, data} of events) {
    if (type !== 'agent/inbox/spliced') continue
    const { target, start, removedCount = 0, inserted } = data
    queues[target].splice(start, removedCount, ...inserted)
  }
  // The watcher only used inject() (next-step). Cancel contiguous stale
  // entries in reverse order so real pending messages keep their positions.
  const pending = queues['next-step']
  for (let end = pending.length; end > 0;) {
    if (!isStoredSkillNotice(pending[end - 1])) { end--; continue }
    let start = end - 1
    while (start && isStoredSkillNotice(pending[start - 1])) start--
    session.append('agent/inbox/spliced', {
      target: 'next-step', start, removedCount: end - start, inserted: [], outcome: 'canceled',
    })
    pending.splice(start, end - start)
    end = start
  }
  return queues
}
