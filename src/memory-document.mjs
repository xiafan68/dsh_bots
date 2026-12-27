import { createHash } from 'node:crypto'

export const MAX_CONTENT_BYTES = 128 * 1024
export const MAX_DOCUMENT_BYTES = 192 * 1024
const HEADER = 'dsh-memory: '
const DEVICE = /^(con|aux|prn|nul|com[0-9]|lpt[0-9])(?:\.|$)/i
const HASH = /^[0-9a-f]{64}$/
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function safeId(value, scope = false) {
  const s = String(value || '').trim()
  if (!(scope ? /^[a-zA-Z0-9._-]{1,120}$/ : /^[a-zA-Z0-9_-]{1,80}$/).test(s) || s.endsWith('.') || DEVICE.test(s)) {
    throw new Error('无效的记忆标识 ' + s)
  }
  return s
}

function topicPath(value) {
  if (!value) return ''
  const parts = String(value).split('/')
  if (parts.length > 4 || parts.some(p => !/^[\p{L}\p{N}_-]{1,36}$/u.test(p) || DEVICE.test(p))) {
    throw new Error('主题目录最多四层，只支持文字、数字、下划线和短横线，用 / 分隔。')
  }
  return parts.join('/')
}

export const relationFields = {
  topic: { type: 'string', description: '主题路径，如 architecture/realtime，最多四层。' },
  relations: {
    type: 'array', items: { type: 'string' },
    description: '可核实的关系，如 FILE:src/main.js、MODULE:支付、DEPENDS_ON:缓存、TASK:T-0001、RELATED:mem-123。最多 32 条。'
  }
}
export const lookupFields = {
  query: { type: 'string', description: '可选，搜索标题、标签、正文、主题和关联实体。' },
  related_to: { type: 'string', description: '按记忆 ID 查找同一范围内直接关联或共享实体的记忆。' }
}

export const taskMemoryFields = {
  ...lookupFields, ...relationFields,
  action:{type:'string',enum:['list','read','write'],description:'默认 list，写入需提供标题和正文。'},
  id:{type:'string',description:'读取或更新的记忆 ID。'},
  title:{type:'string'}, content:{type:'string'},
  memory_type:{type:'string',enum:['fact','preference','guidance','decision'],description:'fact 是事实，preference 是偏好，guidance 是可复用经验指导，decision 是已确认决定。'},
}

export const MEMORY_TYPES = ['fact', 'preference', 'guidance', 'decision']

export function describeEntry(e) {
  return ['# '+e.title+' ('+e.id+')','类型 '+(e.memoryType || 'fact'),e.topic,e.relations?.join(' · '),e.source && '来源 '+e.source].filter(Boolean).join('\n')+'\n\n'+e.content
}

export async function runTaskMemory(memory,taskId,args,botId) {
  if (!taskId || !memory) throw new Error('当前会话未绑定任务记忆。')
  if (args.action==='write') {
    if (!args.title || typeof args.content!=='string') throw new Error('请提供记忆标题和正文。')
    const row = await memory.write('tasks',taskId,{id:args.id,title:args.title,content:args.content,
      topic:args.topic,relations:args.relations,memoryType:args.memory_type,source:taskId,updatedBy:botId})
    return '已保存任务记忆 '+row.id
  }
  if (args.action==='read') {
    const row = await memory.read('tasks',taskId,args.id,undefined,true)
    return row ? describeEntry(row) : '未找到任务记忆。'
  }
  const {entries} = await memory.search('tasks',taskId,{query:args.query,related_to:args.related_to})
  return entries.map(e=>e.id+' · '+e.title+' — '+e.summary).join('\n') || '没有匹配的任务记忆。'
}

function relationsOf(values = []) {
  if (!Array.isArray(values) || values.length > 32) throw new Error('每条记忆最多 32 条关系。')
  return [...new Set(values.map(raw => {
    const pair = /^(FILE|MODULE|ENTITY|DEPENDS_ON|TASK|RELATED):(.{1,180})$/u.exec(String(raw).trim())
    if (!pair || !pair[2].trim() || /[\x00-\x1f]/.test(pair[2])) throw new Error('无效的关系，请填写 FILE:路径、MODULE:名称、ENTITY:名称、DEPENDS_ON:模块、TASK:编号 或 RELATED:记忆ID。')
    let name = pair[2].trim()
    if (pair[1] === 'RELATED') name = safeId(name)
    if (pair[1] === 'FILE') {
      name = name.replaceAll('\\','/')
      if (/^(?:\/|[a-z]:)|(^|\/)\.\.(\/|$)/i.test(name)) throw new Error('文件关系请使用项目相对路径。')
    }
    return pair[1] + ':' + name
  }))].sort()
}

// Portable fields are an allowlist. Identity, task/session provenance and local
// workspace bindings never come from an imported file.
export function documentFields(input) {
  const title = String(input.title || '').trim().replace(/[\r\n]+/g, ' ')
  const content = String(input.content ?? '').replace(/\r\n/g, '\n')
  if (!title || title.length > 140) throw new Error('标题需要 1 到 140 个字符。')
  if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw new Error('单条记忆正文超过 128 KiB 上限，请精简或拆分条目。')
  const tags = [...new Set((Array.isArray(input.tags) ? input.tags : []).map(t => String(t).trim().replace(/[\r\n]+/g,' ').slice(0,40)).filter(Boolean))].slice(0,12)
  const memoryType = MEMORY_TYPES.includes(input.memoryType) ? input.memoryType : 'fact'
  return { id: safeId(input.id), title, topic: topicPath(input.topic), tags, relations: relationsOf(input.relations), content, memoryType }
}

export function record(input) {
  const fields = documentFields(input)
  const revision = digest(fields)
  const history = Array.isArray(input.history) ? input.history.filter(v => typeof v === 'string' && HASH.test(v) && v !== revision) : []
  const summary = fields.content.split('\n').map(s => s.replace(/^#+\s*/, '').trim()).find(Boolean) || ''
  return { ...fields, summary: summary.slice(0,90) + (summary.length > 90 ? '…' : ''),
    revision, history: [...new Set(history)].slice(0,32),
    workspaceId: input.workspaceId ? safeId(input.workspaceId, true) : null,
    createdAt: Number(input.createdAt) || 0, updatedAt: Number(input.updatedAt) || 0,
    evidenceAt: Number(input.evidenceAt) || 0,
    source: input.source ? String(input.source).slice(0,120) : null,
    updatedBy: String(input.updatedBy || 'human').slice(0,80) }
}

export function encodeDocument(entry, portable = false) {
  const { content, ...fields } = documentFields(entry)
  const meta = { version: 2, ...fields, history: entry.history }
  if (!portable) Object.assign(meta, {
    workspaceId: entry.workspaceId, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    source: entry.source, updatedBy: entry.updatedBy, evidenceAt:entry.evidenceAt
  })
  return '---\n' + HEADER + JSON.stringify(meta) + '\n---\n' + content
}

export function parseDocument(raw, portable = false) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_DOCUMENT_BYTES) throw new Error('需要 192 KiB 以内的 Markdown 记忆文件。')
  const text = raw.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n')
  const start = '---\n' + HEADER
  const end = text.indexOf('\n---\n', start.length)
  if (!text.startsWith(start) || end < 0) throw new Error('缺少 dsh-memory 文档头。')
  const meta = JSON.parse(text.slice(start.length,end))
  if (meta?.version !== 2) throw new Error('不支持此记忆文件版本。')
  const item = record({ ...meta, content: text.slice(end+5) })
  return portable ? { ...documentFields(item), revision: item.revision, history: item.history } : item
}

export function compareVersions(local, incoming) {
  if (!local) return 'new'
  if (local.revision === incoming.revision) return 'same'
  if (local.history.includes(incoming.revision)) return 'older'
  if (incoming.history.includes(local.revision)) return 'update'
  return 'conflict'
}
