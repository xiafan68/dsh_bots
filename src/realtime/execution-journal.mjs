import {createHash, randomUUID} from 'node:crypto'
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

// Persist references, never request text, tool arguments, or raw tool output.
// A failed write before dispatch must not turn into an untracked side effect.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// A successful read of the exact file makes it possible for the model to
// decide on a fresh edit. Never infer this from an unrelated tool call.
function fileKey(target) {
  const path = target.args?.file_path ?? target.args?.path
  return typeof path==='string' && path ? digest(path) : undefined
}
export function fingerprint(target) {
  const canonical = value => Array.isArray(value) ? value.map(canonical) :
    value && typeof value==='object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value
  return digest([target.name,canonical(target.args)])
}

export function executionJournal(env) {
  const {sessionId,workspaceId,toolEnv,session} = env
  const root = toolEnv.store?.dir
  const dir = root && join(root,'realtime-executions')
  const file = dir && join(dir,digest([workspaceId,sessionId])+'.json')
  const entries = new Map()
  let broken = false
  function save() {
    if (!file) return
    if (broken) throw Error('执行记录损坏，无法安全恢复。')
    mkdirSync(dir,{recursive:true,mode:0o700})
    const tmp = file+'.'+randomUUID()
    writeFileSync(tmp,JSON.stringify([...entries.values()]),{mode:0o600,flush:true})
    renameSync(tmp,file)
  }
  function update(row,patch) {
    if (!entries.has(row.key)) return
    Object.assign(row,patch)
    try { save() } catch (err) { env.log('execution checkpoint failed',err) }
  }
  function begin(job,batch,call,target) {
    const row = {key:randomUUID(),goal:job.goal,sourceIds:job.sources.map(m=>m.id),
      batch:batch.id,callId:call.id,from:session.seq,name:target.name,signature:fingerprint(target),
      file:['edit','write','str_replace_editor'].includes(target.name)?fileKey(target):undefined}
    entries.set(row.key,row)
    try { save() } catch (err) { entries.delete(row.key); throw err }
    return row
  }
  function forget(rows) {
    let dirty = false
    for (const row of rows) if (entries.delete(row.key)) dirty=true
    if (dirty) try { save() } catch (err) { env.log('execution checkpoint removal failed',err) }
  }
  function verifiedRead(target,uncertain) {
    if (target.name!=='read' || !uncertain.size) return
    const file=fileKey(target)
    if (!file) return
    const verified=[...uncertain.values()].filter(row=>row.file===file)
    for (const row of verified) uncertain.delete(row.signature)
    forget(verified)
  }
  function revise(messages) {
    if (!messages.length) return
    for (const row of entries.values()) {
      row.sourceIds = [...new Set([...row.sourceIds,...messages.map(m=>m.id)])]
    }
    if (entries.size) try { save() } catch (err) { env.log('execution revision failed',err) }
  }
  function restore() {
    if (!file) return []
    try {
      const rows = JSON.parse(readFileSync(file,'utf8'))
      if (!Array.isArray(rows)) throw Error('Invalid execution journal')
      if (!rows.length) return []
      const events = session.snapshotEvents(0)
      const requests = new Map()
      for (const event of events) {
        const m = event.data?.message ?? event.data
        if (event.type==='user/message' && m?.source?.kind==='user') requests.set(m.id,m)
      }
      return rows.map(row=>{
        entries.set(row.key,row)
        const sources = row.sourceIds.map(id=>requests.get(id))
        const recent = events.slice(row.from)
        const registered = recent.find(e=>e.type==='job/registered' && e.data.owner===sessionId &&
          [e.data.toolCall?.callId,e.data.toolCall?.rootCallId].includes(row.callId))
        row.id ??= registered?.data.jobId
        const terminal = row.id && recent.find(e=>e.type==='job/settled' && e.data.owner===sessionId && e.data.jobId===row.id)
        const receipt = recent.find(e=>e.type==='tool/result' && e.data.message?.source?.callId===row.callId)
        return {row,sources,terminal:terminal?.data,receipt:receipt?.data.message}
      })
    } catch (err) {
      if (err.code!=='ENOENT') {
        broken=true
        env.log('execution journal unreadable',err)
        env.activity.event('执行记录无法读取，未自动恢复')
      }
      return []
    }
  }
  return {begin,update,restore,forget,revise,verifiedRead,clear:()=>forget([...entries.values()])}
}
