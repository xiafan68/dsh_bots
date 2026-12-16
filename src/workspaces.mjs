import { stat } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'

export function sameDirectory(a, b) {
  return typeof a === 'string' && typeof b === 'string' && isAbsolute(a) && isAbsolute(b) && relative(a, b) === ''
}

export function extraIds(ids, primary) {
  if (!Array.isArray(ids)) throw new Error('附加工作区需要提供工作区 ID 列表。')
  if (ids.some(id => typeof id !== 'string' || !id.trim())) throw new Error('附加工作区无效，请重新选择。')
  return [...new Set(ids.filter(id => id !== primary))]
}

// A legacy bot may refer to its workspace by absolute path. Only accept
// exact registry roots, never arbitrary paths or a guessed process cwd.
export async function workspaceScope(rows, primary, extras = []) {
  async function resolve(id, label) {
    const row = id ? rows.find(w => w.id === id || sameDirectory(w.path, id)) : rows.find(w => w.default)
    if (!row?.id || !row.path || !isAbsolute(row.path)) {
      throw new Error(id ? label + '不可用，请重新选择工作区。' : '默认工作区不可用，请在 DSH 设置默认工作区或手动选择。')
    }
    const info = await stat(row.path).catch(() => null)
    if (!info?.isDirectory()) throw new Error(label + '目录不存在或无法访问，请重新选择。' + row.path)
    return row
  }

  const main = await resolve(primary, '主工作区')
  const additionalDirectories = []
  for (const id of extraIds(extras, main.id)) {
    const row = await resolve(id, '附加工作区')
    if ([main.path, ...additionalDirectories].every(path => relative(path, row.path) !== '')) {
      additionalDirectories.push(row.path)
    }
  }
  return { workspaceId: main.id, cwd: main.path, additionalDirectories }
}
