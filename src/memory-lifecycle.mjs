import { readFile, readdir, lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, record, safeId } from './memory-document.mjs'

const idlePeriod = 90 * 86400000
const version = row => row ? digest([row.id,row.revision,row.workspaceId,row.updatedAt,row.updatedBy]) : null
const changed = () => new Error('记忆已发生变化，请刷新后再确认。')
const auto = row => row.updatedBy.startsWith('memory-maintenance(') && !row.tags.length && !row.relations.length
const linked = (rows,row) => rows.some(r=>r.relations.includes('RELATED:'+row.id))
const snapshotKey = (entry,reason,suggestion) => digest([version(entry),reason,suggestion?.action,
  suggestion?.otherVersion || suggestion?.fields?.content])

// Keep snapshots and suggestions outside the Markdown tree. All mutations run
// inside the same scope queue as an ordinary write, including the revision check.
export function memoryLifecycle({dir,withBucket,save,erase,directory,writeAtomic,log}) {
  const location = (kind,scope,create=false) => directory(dir,['lifecycle',kind,safeId(scope,true)],create)
  const usageFile = (folder,row) => join(folder,'use-'+row.revision)
  async function touch(kind,scope,row) {
    if (row.memoryType!=='guidance' || !auto(row)) return
    await writeAtomic(usageFile(await location(kind,scope,true),row),String(Date.now()))
  }

  async function snapshot(kind,scope,entry,reason,suggestion=null) {
    const folder = await location(kind,scope,true)
    const key = snapshotKey(entry,reason,suggestion)
    await writeAtomic(join(folder,key+'.json'),JSON.stringify({at:Date.now(),reason,entry,suggestion}))
  }

  async function load(folder,key,rows) {
    if (!folder || !/^[a-f0-9]{64}$/.test(key)) throw changed()
    const file = join(folder,key+'.json')
    const info = await lstat(file)
    if (!info.isFile() || info.nlink!==1) throw changed()
    const {at,reason,entry:raw,suggestion} = JSON.parse(await readFile(file,'utf8'))
    const entry = record(raw)
    if (key!==snapshotKey(entry,reason,suggestion)) throw changed()
    const current = rows.find(r=>r.id===entry.id) || null
    const other = suggestion?.action==='compare' ? rows.find(r=>r.id===suggestion.otherId) : null
    const stale = suggestion && (version(current)!==version(entry) ||
      (suggestion.action==='compare' && version(other)!==suggestion.otherVersion))
    return {key,at,reason,entry,suggestion,current,other,expected:version(current),stale:!!stale}
  }

  function history(kind,scope,now=Date.now()) {
    return withBucket(kind,scope,async (_,rows)=>{
      const folder = await location(kind,scope)
      const items = [], idle = []
      for (const name of folder ? await readdir(folder) : []) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
        try { items.push(await load(folder,name.slice(0,-5),rows)) }
        catch (error) { log('unreadable memory snapshot',name,error) }
      }
      for (const row of rows) {
        if (row.memoryType!=='guidance' || !auto(row) || !row.updatedAt || now-row.updatedAt<idlePeriod) continue
        let last = row.updatedAt
        if (folder) {
          try {
            const file = usageFile(folder,row)
            if ((await lstat(file)).isFile()) last = Math.max(last,Number(await readFile(file,'utf8')))
          } catch (error) { if (error.code!=='ENOENT') continue }
        }
        if (now-last>=idlePeriod) idle.push({entry:row,last})
      }
      return {items:items.sort((a,b)=>b.at-a.at),idle}
    })
  }

  function archive(kind,scope,id,revision) {
    return withBucket(kind,scope,async (folder,rows)=>{
      const row = rows.find(r=>r.id===id)
      if (!row || row.revision!==revision) throw changed()
      await snapshot(kind,scope,row,'manual')
      await erase(folder,rows,row)
      return row
    })
  }

  function resolve(kind,scope,{key,expected,action},updatedBy) {
    return withBucket(kind,scope,async (folder,rows)=>{
      const dir = await location(kind,scope)
      const item = await load(dir,key,rows)
      const {current,entry,suggestion,stale} = item
      if (expected!==item.expected) throw changed()
      const file = join(dir,key+'.json')
      if (action==='dismiss' && suggestion) {
        await unlink(file)
        return {id:entry.id}
      }
      if (suggestion?.action==='compare') {
        if (stale || !item.other || !['keepFirst','keepSecond'].includes(action)) throw changed()
        const removed = action==='keepFirst' ? item.other : current
        await snapshot(kind,scope,removed,'confirmed')
        await erase(folder,rows,removed)
        await unlink(file)
        return {id:removed.id,deleted:true}
      }
      if (stale || action!==(suggestion?'accept':'restore') ||
          (current && current.workspaceId!==entry.workspaceId)) throw changed()
      if (current) await snapshot(kind,scope,current,suggestion?'confirmed':'restore')
      const deleted = suggestion?.action==='retire'
      if (deleted) await erase(folder,rows,current)
      else await save(folder,rows,kind,{...entry,...(suggestion && {title:suggestion.fields.title,
        content:suggestion.fields.content,source:suggestion.fields.source}),updatedBy,
        expectedRevision:current?.revision || null},entry)
      await unlink(file)
      return {id:entry.id,deleted}
    },true)
  }

  function reconcile(kind,scope,{target,action,fields,duplicates=[],other,evidenceAt=0}) {
    return withBucket(kind,scope,async (folder,rows)=>{
      function find(ref) {
        const row = rows.find(r=>r.id===ref.id)
        if (!row || version(row)!==version(ref)) throw changed()
        return row
      }
      const old = find(target)
      if (action==='compare') {
        const second = find(other)
        if (old===second || old.workspaceId!==second.workspaceId || old.memoryType!==second.memoryType) return {}
        const [a,b] = [old,second].sort((a,b)=>a.id.localeCompare(b.id))
        await snapshot(kind,scope,a,'conflict',{action,otherId:b.id,otherVersion:version(b)})
        return {pending:1}
      }
      if (!['merge','replace','retire','conflict','duplicate'].includes(action)) throw changed()
      if (duplicates.length && action!=='merge' && action!=='duplicate') throw changed()
      const redundant = [...new Set(duplicates.map(find))].filter(row=>row!==old && auto(row) &&
        !linked(rows,row) && row.workspaceId===old.workspaceId && row.memoryType===old.memoryType)
      const canEdit = auto(old) && !linked(rows,old)
      if (duplicates.length && (redundant.length!==duplicates.length || (action==='merge' && !canEdit))) return {}
      const next = fields && {title:fields.title,content:fields.content,source:fields.source || old.source,evidenceAt}
      // Historical replay must not roll back a later decision. Old files
      // without an evidence timestamp use their write time conservatively.
      if (!duplicates.length && (action==='conflict' || !canEdit || old.content!==old.summary ||
          !(evidenceAt>(old.evidenceAt || old.updatedAt)))) {
        await snapshot(kind,scope,old,'conflict',{action,fields:next})
        return {pending:1}
      }
      if (action==='retire') {
        await snapshot(kind,scope,old,'retire')
        await erase(folder,rows,old)
        return {retired:1}
      }
      let entry = old
      if (action!=='duplicate') {
        await snapshot(kind,scope,old,action)
        entry = await save(folder,rows,kind,{...next,id:old.id,updatedBy:old.updatedBy,expectedRevision:old.revision})
        rows = rows.map(r=>r===old?entry:r)
      }
      for (const row of redundant) {
        await snapshot(kind,scope,row,action==='merge'?'merged':'duplicate')
        await erase(folder,rows,row)
        rows = rows.filter(r=>r!==row)
      }
      return {entry,compacted:redundant.length,updated:entry!==old?1:0}
    })
  }
  return {touch,history,archive,resolve,reconcile}
}
