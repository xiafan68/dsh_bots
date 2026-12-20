import { isAbsolute, resolve, relative, sep } from 'node:path'

export function previewRequest(text) {
  // Require a task reference or an explicit reference to a recent delivery.
  // A general request to open a document may be about something else.
  const input=text.trim().replace(/[。！!？?\s]+$/u,'')
  const match=input.match(/^(?:请)?(?:帮我|给我)?(?:再|重新)?(?:打开|预览|查看|展示|显示|发|给我看|看)(?:一下|下)?\s*(?:任务\s*)?(T-\d{4,}|刚才|刚刚|刚|上次|上一份|这份|那份|最近|最新)\s*(?:的)?(?:任务)?(?:交付|生成|输出|创建|做|写)?(?:的)?\s*(?:这份|那份|这个|那个)?\s*(?:Word\s*)?(?:文件|文档|附件|报告|产物|表格|演示文稿)$/iu)
  if (!match) return null
  return {taskId:/^T-/i.test(match[1]) ? match[1].toUpperCase() : null}
}

export function lastDelivery(session, requireLatestTask = false) {
  const recent=session.snapshotEvents?.(Math.max(0,session.seq-256)) || []
  const last=recent.findLast(({type,data})=>type==='assistant/message' && !data?.interrupted &&
    (data?.dshBotsDeliveryRoundId || data?.dshBotsVoice==='delivery' || data?.message?.source?.model==='delivery') && data.dshBotsTaskIds?.length)
  const ids=last?.data.dshBotsTaskIds
  if (requireLatestTask && last && recent.some(e=>e.seq > last.seq && e.type==='assistant/message' &&
      !e.data?.interrupted && e.data?.dshBotsTaskIds?.some(id=>id!==ids[0]))) return null
  return ids?.length===1 && /^T-\d+$/.test(ids[0]) ? {id:ids[0], roundId:last.data.dshBotsDeliveryRoundId} : null
}

export function lastDeliveryId(session) {
  return lastDelivery(session)?.id || null
}

// Only use DSH events from the executor's current round. A path printed in a
// chat message, command output, or the text archive is never a file grant.
export function roundFiles(session, round) {
  if (!session?.snapshotEvents || session.id !== round?.sessionId ||
      !Number.isSafeInteger(round?.startSeq) || round.startSeq < 0) return []
  const cwd = session.header?.cwd
  const calls = new Map(), presented = new Map(), produced = new Map()
  function add(target, path, description) {
    if (typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path)) return
    if (!isAbsolute(path) && !cwd) return
    const full = resolve(cwd || '', path)
    target.set(full, { path: full, ...(typeof description === 'string' && description ? { description: description.slice(0, 240) } : {}) })
  }
  for (const event of session.snapshotEvents(round.startSeq)) {
    const data = event.data || {}
    if (event.seq < round.startSeq) continue
    if (event.type === 'deliverables/presented' && Array.isArray(data.files)) {
      for (const file of data.files) add(presented, file?.path, file?.description)
    } else if (event.type === 'tool/call' && data.callId && ['write','edit','str_replace_editor'].includes(data.name)) {
      let args
      try { args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments } catch { continue }
      if (!args) continue
      if (data.name === 'str_replace_editor' && !['create','insert','str_replace'].includes(args.command)) continue
      calls.set(data.callId, data.name === 'str_replace_editor' ? args.path : args.file_path)
    } else if (event.type === 'tool/result' && data.message && !data.message.isError) {
      const id = data.message.source?.callId
      const path = calls.get(id)
      calls.delete(id)
      if (path) add(produced, data.meta?.path ?? path)
    }
  }
  return [...(presented.size ? presented : produced).values()]
}

// Match DSH's native present semantics. A regular file may be outside cwd
// when it comes from this chat's committed task delivery. Plain paths never
// grant that exception. DSH still validates the file in the receiving session.
export async function previewFiles(ctx, session, files, delivery) {
  const recorded = delivery?.conversationId===session.id && delivery.deliveryRoundId &&
    delivery.status!=='canceled' && !session.id.startsWith('room:') ?
    new Set(delivery.deliverables?.map(f=>f.path)) : null
  const root = session.header?.cwd
  const host = ctx?.get?.('workspaceFiles', false)
  if (!root || !host?.stat) return []
  const signal = AbortSignal.timeout(3000)
  const scope = { sessionId: session.id, workspaceRoot: root }
  const allowed = await Promise.all(files.slice(0, 16).map(async file => {
    try {
      if (!isAbsolute(file.path) || /[\0\r\n]/.test(file.path)) return null
      const local = relative(root, file.path)
      if (!local) return null
      if ((isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) && !recorded?.has(file.path)) return null
      const info = await host.stat(scope, file.path, signal)
      if (!info?.absolutePath || !isAbsolute(info.absolutePath) || relative(file.path, info.absolutePath)) return null
      return file
    } catch { return null }
  }))
  return allowed.filter(Boolean)
}
