import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const maxBytes = 96 * 1024
const validName = name => typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(name)
  && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)

export function selectedSkills(names) {
  return Array.isArray(names) ? [...new Set(names.filter(validName))] : []
}

function metadata(text) {
  if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > maxBytes) throw new Error('请使用非空 UTF-8 Markdown 文件，最大 96 KB。')
  const header = text.trimStart().match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || ''
  const name = header.match(/^name:[ \t]*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, '')
  const desc = header.match(/^description:[ \t]*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, '')
  const description = !desc || /^[>|][-+]?$/.test(desc)
    ? header.match(/^description:[ \t]*[>|][-+]?\r?\n[ \t]+(.+)$/m)?.[1] || ''
    : desc
  return { name, description: description.slice(0, 240) }
}

// Only a library key crosses the tool boundary. Never accept a path from a model.
export function createBotSkills(directory) {
  const root = resolve(directory)
  async function checkRoot() {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const stat = await lstat(root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('专属技能库必须是普通目录')
  }

  async function load(name) {
    if (!validName(name)) throw new Error('技能名称无效')
    await checkRoot()
    const folder = join(root, name)
    const file = join(folder, 'SKILL.md')
    const dir = await lstat(folder)
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('不支持链接目录')
    const stat = await lstat(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || await realpath(file) !== join(await realpath(root), name, 'SKILL.md')) {
      throw new Error('请检查 SKILL.md 大小、大小写或链接')
    }
    const handle = await open(file, 'r')
    try {
      const actual = await handle.stat()
      if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.size > maxBytes) throw new Error('技能已变更，请刷新')
      const text = await handle.readFile('utf8')
      const info = metadata(text)
      return { name, description: info.description, text }
    } finally {
      await handle.close()
    }
  }

  async function catalog() {
    await checkRoot()
    const items = [], errors = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      try {
        const { name, description } = await load(entry.name)
        items.push({ name, description })
      } catch { errors.push(entry.name) }
    }
    return { directory: root, items, errors }
  }

  async function add(text) {
    const { name } = metadata(text)
    if (!validName(name)) throw new Error('请在 SKILL.md 顶部的 --- 区域填写 name，可用文字、数字、短横线和下划线。')
    await checkRoot()
    const folder = join(root, name)
    try { await mkdir(folder, { mode: 0o700 }) }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('该技能已存在，请直接勾选，或在技能库目录中更新文件。')
      throw error
    }
    await writeFile(join(folder, 'SKILL.md'), text, { flag: 'wx', mode: 0o600 })
    return { name }
  }

  async function list(bot) {
    const items = []
    for (const key of selectedSkills(bot?.botSkills)) {
      try {
        const { name, description } = await load(key)
        items.push({ name, description })
      } catch { /* Missing or invalid entries stay in settings, never in prompts. */ }
    }
    return items
  }

  async function prompt(bot) {
    const items = await list(bot)
    if (!items.length) return ''
    return ['本次可用的 Bot 专属技能，按需调用 bot_skill_read({name}) 获取全文。可调用 bot_skill_list 查看清单。若工具不可用请说明，勿假定已读。',
      ...items.map(item => '- ' + item.name + (item.description ? ' · ' + item.description : ''))].join('\n')
  }

  async function tool(bot, method, args = {}) {
    if (!bot || bot.archived) throw new Error('当前会话未绑定有效 Bot')
    if (method === 'bot_skill_list') return JSON.stringify(await list(bot))
    if (method !== 'bot_skill_read' || !selectedSkills(bot.botSkills).includes(args.name)) throw new Error('该 Bot 没有挂载此技能')
    try { return (await load(args.name)).text }
    catch { throw new Error('无法读取专属技能，请检查技能库') }
  }
  return { catalog, add, list, prompt, tool }
}
