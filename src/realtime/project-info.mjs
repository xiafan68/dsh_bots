import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Only return dependency names, never scripts, registry URLs, .env contents
// or arbitrary files suggested by the model. All reads go through DSH policy.
const manifests = ['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod']

function dependencies(file, text) {
  if (file === 'package.json') {
    const pkg = JSON.parse(text)
    return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })
  }
  if (file === 'requirements.txt') return text.split(/\r?\n/).map(line => line.match(/^\s*([\w.-]+)(?=[\s[=~!<>;]|$)/)?.[1])
  if (file === 'go.mod') return [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\/[\w./-]+)\s+v\d/gm)].map(m => m[1])
  const names = []
  let section = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) section = line.trim()
    if (/^\[(?:dependencies|dev-dependencies|tool\.poetry\.dependencies)\]$/.test(section)) {
      names.push(line.match(/^\s*([\w.-]+)\s*=/)?.[1])
    }
  }
  if (file === 'pyproject.toml') {
    const list = text.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] || ''
    for (const match of list.matchAll(/["']([\w.-]+)/g)) names.push(match[1])
  }
  return names
}

export async function projectInfo(ctx, agent) {
  const cwd = agent?.session?.header?.cwd
  const files = ctx?.get?.('workspaceFiles', false)
  if (!cwd || !agent.session.id || !files?.read) return '当前会话没有可用的工作区读取能力，无法确认框架。'
  const results = []
  const signal = AbortSignal.timeout(5000)
  for (const file of manifests) {
    const path = join(cwd, file)
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 98304) continue
      const page = await files.read({ sessionId: agent.session.id, workspaceRoot: cwd }, file, {}, signal)
      if (!page?.absolutePath || resolve(page.absolutePath) !== resolve(path) || !page.eof || typeof page.text !== 'string') {
        results.push(file + ' 无法确认完整内容。')
        continue
      }
      const text = page.text
      const names = dependencies(file, text).filter(name => name && /^@?[\w./-]{1,96}$/.test(name))
      const list = names.slice(0, 80).join('、') || '未识别出依赖'
      results.push(file + ' 声明的依赖（最多列出 80 个）：' + list)
    } catch (err) {
      if (err.code !== 'ENOENT') results.push(file + ' 无法读取或解析。')
      if (signal.aborted) break
    }
  }
  return results.join('\n') || '工作区根目录没有可用的项目清单，无法据此确认框架。'
}
