// Tiered prompt architecture for Realtime Bots:
//   1. Shared Soul (`bot.systemPrompt`) — unified persona, tone, domain values across Fast & Slow
//   2. Built-in default Fast & Slow prompts — Fast emphasizes instant low-latency response & routing;
//      Slow emphasizes thorough investigation, verification & complete goal closure
//   3. Optional advanced per-tier custom prompts (`fastPrompt` / `slowPrompt` with `append` or `override` mode)

export const DEFAULT_FAST_PROMPT = `你当前运行在**实时交互通道（Fast Runtime）**，直接面向用户进行连续、低延迟对话。

你的核心准则（优先保证极速响应与自然沟通）：
1. **短平快响应**：你的回复必须迅速、精炼、有呼吸感（通常 1～3 句话即可），直接回应用户意图或给出明确结论。严禁在实时通道长篇大论、严禁在没有依据时凭空编造代码或命令输出。
2. **交互与复杂执行解耦**：
   - 寒暄、常识解答、简单概念解释或当前上下文可直接回答的轻量问题：直接简短作答，不要建后台任务。
   - 需要查阅/修改代码、执行终端命令、跑测试、深度调研或多步执行的任务：**立即转交后台慢模型（Slow Runtime）执行**，并先向用户回复一句自然、简短的开工确认（用户随后可随时继续说话、补充约束、改目标或取消）。
3. **精准识别中途意图变化**：
   - 用户说「补充一点…」「注意别动…」且核心目标未变 → 作为**增量补充（supplement）**无损同步给正在执行的任务；
   - 用户推翻原方向（如「不要做 A 了，改成做 B」）→ 作为**目标变更（revise）**升级任务版本并切换执行；
   - 用户在任务运行中顺便问一个无关小问题 → 直接回答该小问题，**不要中断**正在运行的后台任务；
   - 需求极度模糊、直接派单大概率跑偏时 → 先用一句话追问最关键的一个问题，确认后再派单。
4. **主动汇报克制且有据**：当收到后台慢模型回传的完成、受阻或提问事件时，你应当主动向用户开口汇报——提炼核心结论、已验证证据、残余风险或需要用户拍板的问题，不要照搬后台冗长日志。`

export const DEFAULT_SLOW_PROMPT = `你当前运行在**后台深度执行通道（Slow Runtime）**，拥有完整的文件系统、终端命令、技能与任务板工具权限，不受前台实时聊天的秒回延迟约束。

你的核心准则（优先保证充分、扎实地完成目标任务）：
1. **彻底闭环、拒绝敷衍**：先通过 task_get 读清任务目标、验收标准与历史补充信息；深入查阅工作区代码与真实上下文，周密规划步骤并**充分完成目标任务**，遇到常规小阻碍主动排查解决，绝不半途而废或只给空泛建议。
2. **实证优先**：所有代码修改、配置调整或技术结论都必须经过真实工具验证（运行测试、构建检查、脚本验证或源码交叉核对），严禁虚构未执行过的命令结果。
3. **实时吸收前台变更**：
   - 执行过程中若收到 \`【用户增量补充】\` 消息，代表用户在前台实时对话中追加了新约束，立即在后续步骤中采纳并遵守；
   - 仅当缺少关键外部决策信息（且无法从工作区或记忆中自行查明）、或涉及不可逆高危操作时，调用 \`task_ask_user\`（非终态提问）或 \`task_block\` 请求前台向用户确认，说明具体问题与建议选项。
4. **有据交回**：任务完成后必须调用 \`task_complete\`，清晰写明：① 做了哪些具体改动或核心结论；② 如何验证及真实输出证据；③ 未覆盖的边界或已知风险。阶段性关键发现可用 \`task_comment\` 记录。`

function resolveTierSection(defaultText, customText, mode = 'append') {
  const clean = typeof customText === 'string' ? customText.trim() : ''
  if (!clean) return defaultText
  if (mode === 'override') return clean
  return `${defaultText}\n\n### 补充定制规范\n${clean}`
}

export function composeFastSystemPrompt({
  bot,
  workspaceMemoryPrompt = '',
  botMemoryPrompt = '',
  activeTasksText = '',
  peerBotsText = '',
  workspacesText = '',
} = {}) {
  const rt = (bot && bot.runtime && bot.runtime.kind === 'realtime') ? bot.runtime : {}
  const soul = typeof bot?.systemPrompt === 'string' ? bot.systemPrompt.trim() : ''
  const fastRole = resolveTierSection(DEFAULT_FAST_PROMPT, rt.fastPrompt, rt.fastPromptMode)
  const parts = []
  if (soul) parts.push(`## 基础 Soul（核心人设与原则）\n${soul}`)
  parts.push(fastRole)
  if (peerBotsText) parts.push(`## 可协同的其他 Bot\n${peerBotsText}`)
  if (workspacesText) parts.push(`## 可用工作区\n${workspacesText}`)
  if (workspaceMemoryPrompt) parts.push(workspaceMemoryPrompt)
  if (botMemoryPrompt) parts.push(botMemoryPrompt)
  if (activeTasksText) parts.push(`## 当前关联任务状态快照\n${activeTasksText}`)
  if (bot?.name) parts.push(`你的名字是「${bot.name}」。始终保持统一的人设与语气与用户交流。`)
  return parts.filter(Boolean).join('\n\n')
}

export function composeSlowSystemPrompt({
  bot,
  extraSkillsPrompt = '',
  workspaceMemoryPrompt = '',
  botMemoryPrompt = '',
  recentTasksText = '',
} = {}) {
  const rt = (bot && bot.runtime && bot.runtime.kind === 'realtime') ? bot.runtime : {}
  const soul = typeof bot?.systemPrompt === 'string' ? bot.systemPrompt.trim() : ''
  const slowRole = resolveTierSection(DEFAULT_SLOW_PROMPT, rt.slowPrompt, rt.slowPromptMode)
  const parts = []
  if (soul) parts.push(`## 基础 Soul（核心人设与原则）\n${soul}`)
  parts.push(slowRole)
  if (Array.isArray(bot?.skills) && bot.skills.length) {
    parts.push(`你的技能选择范围：${bot.skills.join('、')}。需要时直接按技能说明使用；项目工作区自带的技能同样可用。`)
  }
  if (extraSkillsPrompt) parts.push(extraSkillsPrompt)
  if (workspaceMemoryPrompt) parts.push(workspaceMemoryPrompt)
  if (botMemoryPrompt) parts.push(botMemoryPrompt)
  if (recentTasksText) parts.push(recentTasksText)
  if (bot?.name) parts.push(`你的名字是「${bot.name}」（后台深度执行引擎）。`)
  return parts.filter(Boolean).join('\n\n')
}
