import { randomUUID } from 'node:crypto'
import { rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { digest } from './memory-document.mjs'

const fold = text => text.normalize('NFKC').toLowerCase()

function links(entry) {
  const refs = entry.relations.map(r => {
    const colon = r.indexOf(':')
    const type = r.slice(0,colon)
    const key = r.slice(colon+1)
    return [type, type === 'RELATED' ? key : fold((type === 'DEPENDS_ON' ? 'MODULE' : type) + ':' + key)]
  })
  for (const tag of entry.tags) refs.push(['TAG',fold('tag:' + tag)])
  return refs
}

// The snapshot is disposable. Build outside the live path and publish only
// after a complete save. The store serializes operations per directory.
async function publish(GrafeoDB, file, entries, signature) {
  const temp = file + '.' + randomUUID() + '.grafeo'
  const db = GrafeoDB.create()
  try {
    const nodes = new Map()
    const entities = new Map()
    db.createNode(['Snapshot'], {signature})
    for (const row of entries) nodes.set(row.id, db.createNode(['Memory'], {uid: row.id}).id)
    for (const row of entries) {
      for (const [type,key] of links(row)) {
        if (type === 'RELATED') {
          if (nodes.has(key) && key !== row.id) db.createEdge(nodes.get(row.id), nodes.get(key), type, {})
        } else {
          if (!entities.has(key)) entities.set(key, db.createNode(['Entity'], {key}).id)
          db.createEdge(nodes.get(row.id), entities.get(key), type, {})
        }
      }
    }
    db.save(temp)
    await rename(temp,file)
  } finally {
    db.close()
    await unlink(temp).catch(() => {})
  }
}

function fallback(entries, id, term) {
  const shared = new Set()
  const ids = new Set()
  for (const entry of entries) if (entry.id === id) {
    for (const [type,key] of links(entry)) {
      if (type === 'RELATED') ids.add(key)
      else shared.add(key)
    }
  }
  for (const row of entries) for (const [type,key] of links(row)) {
    if (type === 'RELATED' ? key === id : shared.has(key) || (term && key.includes(term))) ids.add(row.id)
  }
  return ids
}

async function query(db, sql, params = {}) {
  return (await db.executeCypher(sql,params)).toArray()
}

export async function memoryGraph(folder, rows, { related_to: id, query: text, rebuild = false } = {}, loadGraph) {
  const term = fold(String(text || '').trim())
  if (!rows.length && !rebuild) return { backend: 'empty', ids: new Set() }
  const file = join(folder,'knowledge.grafeo')
  const signature = digest(['v1',...rows.map(e => e.revision).sort()])
  let db
  try {
    const { GrafeoDB } = await loadGraph()
    if (!rebuild) {
      try {
        db = GrafeoDB.openReadOnly(file)
        const [meta] = await query(db,'MATCH (s:Snapshot) RETURN s.signature AS signature')
        rebuild = meta?.signature !== signature
      } catch { rebuild = true }
    }
    if (rebuild) {
      db?.close()
      db = null
      await publish(GrafeoDB,file,rows,signature)
      if (id || term) db = GrafeoDB.openReadOnly(file)
    }
    const ids = new Set()
    if (id) {
      for (const path of ['-[:RELATED]-','-[]->(e:Entity)<-[]-']) {
        const result = await query(db,'MATCH (a:Memory)' + path + '(b:Memory) WHERE a.uid = $id RETURN DISTINCT b.uid AS uid',{id})
        for (const row of result) ids.add(row.uid)
      }
    }
    if (term) {
      const result = await query(db,'MATCH (m:Memory)-[]->(e:Entity) WHERE e.key CONTAINS $term RETURN DISTINCT m.uid AS uid',{term})
      for (const row of result) ids.add(row.uid)
    }
    return { backend:'grafeo', ids }
  } catch (error) {
    return { backend:'markdown', ids:fallback(rows,id,term), error }
  } finally { db?.close() }
}
