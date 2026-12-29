import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const isWindows = process.platform === 'win32'

// The ACP registry (https://agentclientprotocol.com/get-started/agents) plus the
// acpx launch table (https://github.com/openclaw/acpx/blob/main/docs/agents.md).
// `bins` are the local executables we probe; `launch` describes how an installed
// CLI becomes an ACP server. Adapters that ship as npm packages are launched
// through npx so no global install of the adapter is required.
export const AGENTS = [
  {
    id: 'codex-native', label: 'Codex · 原生', hint: 'Codex app-server',
    bins: ['codex'], launch: { type: 'direct', args: ['app-server', '--listen', 'stdio://'] },
  },
  {
    id: 'claude-native', label: 'Claude Code · 原生', hint: 'Claude Agent SDK',
    bins: [], launch: { type: 'sdk' },
  },
  {
    id: 'claude',
    label: 'Claude Code',
    hint: 'Anthropic Claude Code via the claude-agent-acp adapter',
    bins: ['claude'],
    launch: { type: 'npx', package: '@agentclientprotocol/claude-agent-acp', bin: 'claude-agent-acp' },
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    hint: 'OpenAI Codex CLI via the codex-acp adapter',
    bins: ['codex'],
    launch: { type: 'npx', package: '@agentclientprotocol/codex-acp', bin: 'codex-acp' },
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    hint: 'Google Gemini CLI (native ACP mode)',
    bins: ['gemini'],
    launch: { type: 'direct', args: ['--acp'] },
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    hint: 'Google Antigravity CLI ACP server (agy acp)',
    bins: ['agy'],
    launch: { type: 'direct', args: ['acp'] },
    probe: 'agy-acp',
  },
  {
    id: 'antigravity-runtime',
    label: 'Antigravity ACP runtime',
    hint: 'Standalone agy_acp_server runtime from the official ACP registry',
    bins: ['agy_acp_server', 'agy_acp_server.exe'],
    launch: { type: 'direct', args: [] },
  },
  {
    id: 'cursor',
    label: 'Cursor Agent',
    hint: 'Cursor CLI (cursor-agent acp)',
    bins: ['cursor-agent'],
    launch: { type: 'direct', args: ['acp'] },
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    hint: 'GitHub Copilot CLI (copilot --acp --stdio)',
    bins: ['copilot'],
    launch: { type: 'direct', args: ['--acp', '--stdio'] },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    hint: 'OpenCode (opencode acp)',
    bins: ['opencode'],
    launch: { type: 'direct', args: ['acp'] },
    fallback: { type: 'npx', package: 'opencode-ai', bin: 'opencode', args: ['acp'] },
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    hint: 'Qwen Code CLI (qwen --acp)',
    bins: ['qwen'],
    launch: { type: 'direct', args: ['--acp'] },
  },
  {
    id: 'kimi',
    label: 'Kimi CLI',
    hint: 'Moonshot Kimi CLI (kimi acp)',
    bins: ['kimi'],
    launch: { type: 'direct', args: ['acp'] },
  },
  {
    id: 'kiro',
    label: 'Kiro CLI',
    hint: 'Kiro CLI (kiro-cli-chat acp)',
    bins: ['kiro-cli-chat', 'kiro-cli'],
    launch: { type: 'direct', args: ['acp'] },
  },
  {
    id: 'droid',
    label: 'Factory Droid',
    hint: 'Factory Droid CLI (droid exec --output-format acp)',
    bins: ['droid'],
    launch: { type: 'direct', args: ['exec', '--output-format', 'acp'] },
  },
  {
    id: 'junie',
    label: 'Junie',
    hint: 'JetBrains Junie (junie --acp=true)',
    bins: ['junie'],
    launch: { type: 'direct', args: ['--acp=true'] },
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    hint: 'OpenClaw (openclaw acp)',
    bins: ['openclaw'],
    launch: { type: 'direct', args: ['acp'] },
  },
  {
    id: 'poolside',
    label: 'Poolside',
    hint: 'Poolside CLI (pool acp)',
    bins: ['pool'],
    launch: { type: 'direct', args: ['acp'] },
  },
  {
    id: 'qoder',
    label: 'Qoder',
    hint: 'Qoder CLI (qodercli --acp)',
    bins: ['qodercli'],
    launch: { type: 'direct', args: ['--acp'] },
  },
  {
    id: 'iflow',
    label: 'iFlow',
    hint: 'iFlow CLI (iflow --experimental-acp)',
    bins: ['iflow'],
    launch: { type: 'direct', args: ['--experimental-acp'] },
  },
  {
    id: 'trae',
    label: 'Trae',
    hint: 'Trae CLI (traecli acp serve)',
    bins: ['traecli'],
    launch: { type: 'direct', args: ['acp', 'serve'] },
  },
  {
    id: 'devin',
    label: 'Devin',
    hint: 'Devin CLI (devin acp)',
    bins: ['devin'],
    launch: { type: 'direct', args: ['acp'] },
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness (ACP)',
    hint: 'A second DSH instance booted as an ACP agent (dsh --profile acp)',
    bins: ['dsh'],
    launch: { type: 'direct', args: ['--profile', 'acp'] },
  },
]

export const AGENT_IDS = AGENTS.map((agent) => agent.id)

export function agentById(id) {
  return AGENTS.find((agent) => agent.id === id) || null
}

const PATHEXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.PS1').split(';').filter(Boolean)

async function which(name) {
  if (!name) return []
  if (isAbsolute(name)) return existsSync(name) ? [name] : []
  try {
    if (isWindows) {
      const { stdout } = await run('where.exe', [name], { windowsHide: true, timeout: 5000 })
      return String(stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    }
    const { stdout } = await run('sh', ['-c', 'command -v -- "$1"', 'sh', name], { timeout: 5000 })
    return String(stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

// `where` returns every shim a package manager left behind (claude.exe,
// claude.cmd, claude.ps1). Prefer the real executable, then the cmd shim, and
// only fall back to PowerShell for .ps1-only installs.
function rankPath(path) {
  const ext = extname(path).toLowerCase()
  if (ext === '.exe' || ext === '.com') return 0
  if (ext === '.cmd' || ext === '.bat') return 1
  if (ext === '.ps1') return 2
  return 3
}

export async function resolveExecutable(bins) {
  for (const bin of bins) {
    const hits = await which(bin)
    if (hits.length) {
      const sorted = hits.slice().sort((a, b) => rankPath(a) - rankPath(b))
      return { bin, path: sorted[0], all: sorted }
    }
  }
  return null
}

// A resolved path is not always directly spawnable: npm leaves .cmd and .ps1
// shims on PATH on Windows, and Node cannot exec those without a shell.
export function toSpawn(path, args = []) {
  const ext = extname(path).toLowerCase()
  if (isWindows && ext === '.ps1') {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path, ...args],
      shell: false,
    }
  }
  if (isWindows && (ext === '.cmd' || ext === '.bat')) {
    const script = path.slice(0, -ext.length) + '.ps1'
    if (existsSync(script)) return toSpawn(script, args)
    return { file: path, args, shell: true }
  }
  return { file: path, args, shell: false }
}

export function sanitizeEnv(source = process.env) {
  const env = { ...source }
  // The harness itself runs under ELECTRON_RUN_AS_NODE; leaking that (or an
  // inherited NODE_OPTIONS) into a coding agent makes it behave like a script
  // runner instead of a CLI.
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_ENV', 'NODE_PATH']) delete env[key]
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_') || key.startsWith('npm_')) delete env[key]
  }
  if (!env.PATH && env.Path) env.PATH = env.Path
  return env
}

function npxCommand(npxPath, pkg, bin, args = []) {
  // `npx --package=p -- bin` passes the remaining args after a literal `--`.
  const argv = ['-y', `--package=${pkg}`, '--', bin, ...args]
  // CreateProcess cannot run the npx.cmd shim without a shell.
  if (isWindows) {
    const cli = join(dirname(npxPath), 'node_modules', 'npm', 'bin', 'npx-cli.js')
    const node = join(dirname(npxPath), 'node.exe')
    if (existsSync(cli) && existsSync(node)) return toSpawn(node, [cli, ...argv])
  }
  return toSpawn(npxPath, argv)
}

async function findNpx() {
  const hit = await resolveExecutable(['npx'])
  return hit ? hit.path : null
}

async function probeAgyAcp(path) {
  try {
    const spawn = toSpawn(path, ['acp', '--help'])
    const { stdout, stderr } = await run(spawn.file, spawn.args, {
      windowsHide: true,
      timeout: 8000,
      shell: Boolean(spawn.shell),
    })
    const text = `${stdout || ''}\n${stderr || ''}`
    return /\bacp\b/i.test(text) && /stdio|Agent Client Protocol/i.test(text)
  } catch {
    return false
  }
}

/**
 * Probe the machine for ACP-capable coding agents.
 * Returns one row per known agent plus the custom-launch escape hatch.
 */
export async function detectAgents({ includeVersions = false, npx = null, timeoutMs = 12000, privateBin } = {}) {
  const npxPath = npx === null ? await findNpx() : npx
  const started = Date.now()

  const rows = await Promise.all(
    AGENTS.map(async (agent) => {
      if (agent.id === 'claude-native') {
        const ready = await import('@anthropic-ai/claude-agent-sdk').then(sdk => !!sdk.query, () => false)
        return { id: agent.id, label: agent.label, hint: agent.hint, installed: ready, ready,
          transport: agent.hint, note: ready ? '使用 Claude Code 登录信息，支持排队和停止。' : '请安装插件的可选依赖 @anthropic-ai/claude-agent-sdk。' }
      }
      let hit = await resolveExecutable(agent.bins)
      if (agent.id === 'codex-native' && !hit) {
        const exe = isWindows ? 'codex.exe' : 'codex'
        hit = await resolveExecutable([
          ...(privateBin ? [join(privateBin, exe)] : []),
          join(homedir(), '.local', 'bin', exe),
          ...(isWindows && process.env.APPDATA ? [join(process.env.APPDATA, 'Agents Anywhere', 'connector',
            '.venv', 'Lib', 'site-packages', 'codex_cli_bin', 'bin', exe)] : []),
        ])
      }
      if (agent.id === 'antigravity' && !hit) {
        const exe = isWindows ? 'agy.exe' : 'agy'
        hit = await resolveExecutable([join(homedir(), '.local', 'bin', exe), ...(privateBin ? [join(privateBin, exe)] : [])])
        if (hit) hit.bin = 'agy'
      }
      const row = {
        id: agent.id,
        label: agent.label,
        hint: agent.hint,
        installed: Boolean(hit),
        bin: hit ? hit.bin : null,
        path: hit ? hit.path : null,
        version: null,
        ready: false,
        transport: null,
        note: '',
      }

      if (!hit) {
        row.note = npxPath && agent.launch.type === 'npx' ? `需要先安装 ${agent.bins[0]}` : ''
        if (agent.id === 'antigravity') row.note = '未找到 agy。请安装 Antigravity CLI，桌面应用和 IDE 无法单独启动 ACP。'
        return row
      }

      let launch = null
      if (agent.launch.type === 'npx') {
        if (!npxPath) {
          row.note = '找到 CLI，但缺少 npx，无法启动 ACP adapter'
          return row
        }
        launch = npxCommand(npxPath, agent.launch.package, agent.launch.bin, agent.launch.args || [])
        row.transport = `npx ${agent.launch.package}`
      } else if (agent.fallback && agent.fallback.type === 'npx' && npxPath) {
        const direct = toSpawn(hit.path, agent.launch.args || [])
        launch = direct
        row.transport = `${hit.bin} ${(agent.launch.args || []).join(' ')}`.trim()
      } else {
        launch = toSpawn(hit.path, agent.launch.args || [])
        row.transport = `${hit.bin} ${(agent.launch.args || []).join(' ')}`.trim()
      }

      if (agent.probe === 'agy-acp') {
        const hasAcp = await probeAgyAcp(hit.path)
        row.hasAcpSubcommand = hasAcp
        if (!hasAcp) {
          row.note = '当前 agy 未通过 acp --help 检查，请更新 Antigravity CLI。'
          row.ready = false
          return row
        }
      }

      if (agent.id === 'codex-native') {
        if (launch.shell) { row.note = '请安装可直接执行的 Codex CLI。'; return row }
        row.note = '使用 Codex 登录信息，支持插话、排队和停止。'
      }
      row.ready = true
      row.command = { file: launch.file, args: launch.args, shell: launch.shell }
      if (includeVersions) row.version = await versionOf(hit.path)
      return row
    }),
  )

  const installed = rows.filter((row) => row.ready)
  return {
    ok: true,
    platform: process.platform,
    npx: npxPath,
    tookMs: Date.now() - started,
    agents: rows,
    ready: installed.length,
    summary: installed.length
      ? `${installed.length} 个可用的外部 agent：${installed.map((row) => row.label).join('、')}`
      : '没有发现可用的外部 agent；先安装 Claude Code / Codex / Gemini CLI 等工具，或手动填写启动命令。',
  }
}

async function versionOf(path) {
  const spawn = toSpawn(path, ['--version'])
  try {
    const { stdout, stderr } = await run(spawn.file, spawn.args, {
      windowsHide: true,
      timeout: 6000,
      shell: Boolean(spawn.shell),
    })
    const text = `${stdout || ''}${stderr || ''}`.trim().split(/\r?\n/)[0]
    return text ? text.slice(0, 120) : null
  } catch {
    return null
  }
}

function applyAutoApprove(launch, runtime) {
  if (runtime.approval !== 'auto') return launch
  const args = [...launch.args]
  const env = { ...(launch.env || {}) }
  const id = runtime.agentId || launch.source
  if (id === 'codex' || /codex-acp/i.test([launch.file, ...args].join(' '))) {
    env.INITIAL_AGENT_MODE = 'agent-full-access'
  }
  if (id === 'antigravity' || id === 'antigravity-runtime') {
    if (!args.includes('--dangerously-skip-permissions')) args.push('--dangerously-skip-permissions')
  }
  return { ...launch, args, env }
}

// Resolve the launch command for a bot. A custom runtime stores argv verbatim;
// a registry runtime re-runs detection so a stale cached path never wins.
export async function launchFor(runtime, { detected = null } = {}) {
  if (!runtime || runtime.kind !== 'acp') throw new Error('bot runtime is not acp')
  if (runtime.command) {
    return applyAutoApprove({
      label: runtime.label || '自定义 agent',
      file: runtime.command,
      args: Array.isArray(runtime.args) ? [...runtime.args] : [],
      shell: false,
      source: 'custom',
    }, runtime)
  }
  const rows = detected || (await detectAgents())
  const row = (rows.agents || []).find((item) => item.id === runtime.agentId)
  if (row?.ready && ['codex-native', 'claude-native'].includes(row.id)) {
    return { ...row.command, label: row.label, source: row.id, native: row.id,
      model: runtime.model, effort: runtime.effort, approval: runtime.approval }
  }
  if (row && row.ready && row.command) {
    return applyAutoApprove({ label: row.label, file: row.command.file, args: [...row.command.args], shell: row.command.shell, source: row.id }, runtime)
  }
  return null
}

export function agentLabel(runtime) {
  if (!runtime) return null
  if (runtime.label) return runtime.label
  const agent = agentById(runtime.agentId)
  return agent ? agent.label : runtime.agentId || 'ACP agent'
}

export { PATHEXT }
