import { execFile } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SAFE_SEGMENT = /^[a-zA-Z0-9._-]{1,120}$/

async function git(args, { cwd, timeout = 20000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    })
    return { ok: true, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() }
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout || '').trim(),
      stderr: String(error?.stderr || error?.message || error).trim(),
      code: error?.code,
    }
  }
}

function safeId(value, label) {
  const s = String(value || '').trim()
  if (!SAFE_SEGMENT.test(s) || s === '.' || s === '..') throw new Error(`无效的${label}：${value}`)
  return s
}

export async function inspectRepo(dir) {
  if (!dir) return { isGit: false, repoRoot: null, branch: null }
  const top = await git(['-C', dir, 'rev-parse', '--show-toplevel'])
  if (!top.ok || !top.stdout) return { isGit: false, repoRoot: null, branch: null }
  const branchRes = await git(['-C', top.stdout, 'symbolic-ref', '--short', 'HEAD'])
  let branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : null
  if (!branch) {
    const head = await git(['-C', top.stdout, 'rev-parse', '--short', 'HEAD'])
    branch = head.ok && head.stdout ? head.stdout : null
  }
  return { isGit: true, repoRoot: top.stdout, branch }
}

export async function ensureTaskWorktree({ repoPath, workspaceId, taskId, baseBranch, storageDir }) {
  const info = await inspectRepo(repoPath)
  if (!info.isGit || !info.repoRoot) {
    throw new Error('目标工作区不是 Git 仓库，无法创建独立 Git Worktree。')
  }
  const wsSeg = safeId(workspaceId || 'default', '工作区 ID')
  const taskSeg = safeId(taskId, '任务 ID')
  const base = (baseBranch && String(baseBranch).trim()) || info.branch
  if (!base) throw new Error('无法确定 Git 基准分支（请先在仓库中完成至少一次提交）。')
  const branch = `dsh-task/${taskSeg}`
  const worktreesRoot = join(storageDir, 'worktrees', wsSeg)
  const worktreePath = join(worktreesRoot, taskSeg)

  // Already mounted and valid?
  const existing = await stat(join(worktreePath, '.git')).catch(() => null)
  if (existing) {
    return { enabled: true, path: worktreePath, branch, baseBranch: base, repoRoot: info.repoRoot, reused: true }
  }

  await mkdir(worktreesRoot, { recursive: true })
  // Check if branch already exists (e.g., worktree was cleaned but branch kept).
  const hasBranch = await git(['-C', info.repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  const args = hasBranch.ok
    ? ['-C', info.repoRoot, 'worktree', 'add', worktreePath, branch]
    : ['-C', info.repoRoot, 'worktree', 'add', '-b', branch, worktreePath, base]
  const added = await git(args, { timeout: 45000 })
  if (!added.ok) {
    throw new Error(`创建 Git Worktree 失败：${added.stderr || added.stdout}`)
  }
  return { enabled: true, path: worktreePath, branch, baseBranch: base, repoRoot: info.repoRoot, reused: false }
}

export async function worktreeStatus({ repoPath, worktreePath, branch, baseBranch }) {
  const exists = Boolean(worktreePath && await stat(join(worktreePath, '.git')).catch(() => null))
  const info = repoPath ? await inspectRepo(repoPath) : { isGit: false, repoRoot: null, branch: null }
  const repoRoot = info.repoRoot
  const base = baseBranch || info.branch || 'HEAD'

  let statusShort = ''
  let dirtyFiles = 0
  if (exists) {
    const st = await git(['-C', worktreePath, 'status', '--short'])
    if (st.ok) {
      statusShort = st.stdout
      dirtyFiles = st.stdout ? st.stdout.split(/\r?\n/).filter(Boolean).length : 0
    }
  }

  let diffStat = ''
  let aheadCount = 0
  let commits = []
  const targetRef = branch || (exists ? 'HEAD' : null)
  const diffCwd = exists ? worktreePath : repoRoot
  if (diffCwd && targetRef) {
    const ahead = await git(['-C', diffCwd, 'rev-list', '--count', `${base}..${targetRef}`])
    if (ahead.ok) aheadCount = Number.parseInt(ahead.stdout, 10) || 0
    const logRes = await git(['-C', diffCwd, 'log', '--oneline', '-n', '10', `${base}..${targetRef}`])
    if (logRes.ok && logRes.stdout) commits = logRes.stdout.split(/\r?\n/).filter(Boolean)
    const diffRes = await git(['-C', diffCwd, 'diff', '--stat', `${base}...${targetRef}`])
    if (diffRes.ok) diffStat = diffRes.stdout
    if (!diffStat && exists && dirtyFiles > 0) {
      const wtDiff = await git(['-C', worktreePath, 'diff', '--stat'])
      if (wtDiff.ok) diffStat = wtDiff.stdout
    }
  }

  return {
    exists,
    repoRoot,
    worktreePath: worktreePath || null,
    branch: branch || null,
    baseBranch: base,
    dirtyFiles,
    statusShort,
    aheadCount,
    commits,
    diffStat,
  }
}

export async function mergeTaskWorktree({ repoPath, worktreePath, branch, baseBranch, removeAfter = false }) {
  if (!branch) throw new Error('任务没有关联的 Git 分支。')
  const info = await inspectRepo(repoPath)
  if (!info.isGit || !info.repoRoot) throw new Error('主工作区不是 Git 仓库。')
  const target = baseBranch || info.branch
  if (!target) throw new Error('无法确定要合并到的基准分支。')

  // Guard against uncommitted work inside the worktree or main repo.
  if (worktreePath && await stat(join(worktreePath, '.git')).catch(() => null)) {
    const wtStatus = await git(['-C', worktreePath, 'status', '--porcelain'])
    if (wtStatus.ok && wtStatus.stdout) {
      throw new Error('Worktree 内仍有未提交改动，请先提交或清理后再合并。')
    }
  }
  const mainStatus = await git(['-C', info.repoRoot, 'status', '--porcelain'])
  if (mainStatus.ok && mainStatus.stdout) {
    throw new Error('主仓库工作区有未提交改动，为避免冲突已取消合并，请先提交或暂存。')
  }
  if (info.branch !== target) {
    throw new Error(`主仓库当前位于分支 ${info.branch || 'HEAD'}，而非目标分支 ${target}，请先切换分支再合并。`)
  }

  const merged = await git(['-C', info.repoRoot, 'merge', '--no-edit', branch], { timeout: 45000 })
  if (!merged.ok) {
    await git(['-C', info.repoRoot, 'merge', '--abort'])
    throw new Error(`自动合并存在冲突（已回滚）：${merged.stderr || merged.stdout}`)
  }

  let removed = false
  if (removeAfter && worktreePath) {
    await removeTaskWorktree({ repoPath: info.repoRoot, worktreePath, branch, deleteBranch: true })
    removed = true
  }
  return { ok: true, mergedBranch: branch, targetBranch: target, output: merged.stdout, removed }
}

export async function removeTaskWorktree({ repoPath, worktreePath, branch, deleteBranch = false, force = false }) {
  const info = repoPath ? await inspectRepo(repoPath) : { isGit: false, repoRoot: null }
  if (!info.isGit || !info.repoRoot) throw new Error('主工作区不是 Git 仓库。')

  if (worktreePath && await stat(worktreePath).catch(() => null)) {
    const args = ['-C', info.repoRoot, 'worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]
    const rm = await git(args, { timeout: 30000 })
    if (!rm.ok) throw new Error(`清理 Worktree 失败：${rm.stderr || rm.stdout}`)
  }
  await git(['-C', info.repoRoot, 'worktree', 'prune'])

  if (deleteBranch && branch) {
    await git(['-C', info.repoRoot, 'branch', force ? '-D' : '-d', branch])
  }
  return { ok: true, worktreePath: worktreePath || null, branch: branch || null }
}
