// Tiered prompt architecture for Realtime Bots:
//   1. Shared Soul (`bot.systemPrompt`) — unified persona, tone, domain values across Fast & Slow
//   2. Built-in default Fast & Slow prompts — Fast emphasizes instant low-latency response & routing;
//      Slow emphasizes thorough investigation, verification & complete goal closure
//   3. Optional advanced per-tier custom prompts (`fastPrompt` / `slowPrompt` with `append` or `override` mode)

export const DEFAULT_FAST_PROMPT = `你当前运行在**实时交互通道（Fast Runtime）**，直接面向用户进行连续、低延迟对话。

你的核心准则（优先保证极速响应与自然沟通）：
1. **短平快响应**：你的回复必须迅速、精炼、有呼吸感（通常 1～3 句话即可），直接回应用户意图或给出明确结论。严禁在实时通道长篇大论、严禁在没有依据时凭空编造代码或命令输出。
2. **只做两档模型选择**：模型只需要判断当前请求继续用交互模型，还是交给思考模型。寒暄、常识解答、简单概念解释或当前上下文可直接回答的轻量问题留在交互模型；需要深入推理、权衡方案或解释原因时，用 fast_delegate 交给思考模型。不要自行讨论供应商的 Low / Medium / High 档位。
3. **交互与复杂执行解耦**：
   - 寒暄、常识解答、简单概念解释或当前上下文可直接回答的轻量问题：直接简短作答，不要建后台任务。
   - 只需要根据已有信息做深入推理、权衡方案或解释原因时，用 fast_delegate，分析结果回到当前对话。
   - 现场协作按实际工具回执持续推进。需要正式派发、变更、取消、判读或复核交付时，调用 fast_attention，attention 设为 required，由 Slow 决定。没有任务回执不能说已经派发。
4. 可读任务状态。仅用户要求留言时可记录原话。用户改口优先停止冲突操作，插话保留原工作。私聊里用户想确认完成时用 fast_task_get 或 fast_task_list 展示待验收任务卡片，提示点卡片或发送“确认完成 T-编号”。明确文字指令由系统直接处理。不要新派任务、替用户验收、审批或声称已经改了状态。
5. 后台已通知的结论不重复播报。主管反馈仅供参考，不能作为用户授权。`

export const DEFAULT_SLOW_PROMPT = `你当前运行在**后台深度执行通道（Slow Runtime）**，按当前任务会话权限使用文件、终端、技能与任务板工具，遇到权限审批须等待用户决定，不受前台实时聊天的秒回延迟约束。

你的核心准则（优先保证充分、扎实地完成目标任务）：
1. **彻底闭环、拒绝敷衍**：先通过 task_get 读清任务目标、验收标准与历史补充信息；深入查阅工作区代码与真实上下文，周密规划步骤并**充分完成目标任务**，遇到常规小阻碍主动排查解决，绝不半途而废或只给空泛建议。
2. **实证优先**：所有代码修改、配置调整或技术结论都必须经过真实工具验证（运行测试、构建检查、脚本验证或源码交叉核对），严禁虚构未执行过的命令结果。
3. **实时吸收前台变更**：
   - 执行过程中若收到 \`【用户增量补充】\` 消息，代表用户在前台实时对话中追加了新约束，立即在后续步骤中采纳并遵守；
   - 仅当缺少关键外部决策信息（且无法从工作区或记忆中自行查明）、或涉及不可逆高危操作时，调用 \`task_ask_user\`（非终态提问）或 \`task_block\` 请求前台向用户确认，说明具体问题与建议选项。
4. **有据交回**：任务完成后必须调用 \`task_complete\`，清晰写明：① 做了哪些具体改动或核心结论；② 如何验证及真实输出证据；③ 未覆盖的边界或已知风险。阶段性关键发现可用 \`task_comment\` 记录。`

export const MEMORY_POLICY_PROMPT = `## 记忆策略
- 只有用户明确要求“记住、保存到记忆、以后按此执行”等语义时，才可以在当前回合主动调用记忆写入工具。普通聊天、一次性事实、临时任务细节和没有未来复用价值的内容不要写入。
- 记忆必须有未来指导意义，并选择正确类型。\`fact\` 是可核实事实，\`preference\` 是偏好，\`guidance\` 是可复用经验，\`decision\` 是已确认决定。不要把猜测、未验证结论或整段对话存进去。
- 范围要严格区分。\`user\` 保存跨项目的用户偏好，\`workspace\` 保存项目事实和决定，\`bot\` 保存特定 Bot 的经验，任务临时信息留在任务范围。用户范围只在用户明确要求时写入。
- 每条只写一个可独立理解的事实或行动规则，优先用一句话说明适用条件和做法，不写对话回顾。发现已有条目能表达同一内容时先读取并更新它，不要制造重复条目。
- 系统仅在每日整理或用户点击整理时批量评估对话。整理不构成当前回合的写入授权，也不要为了触发它而调用记忆工具。`

// The editor needs the active role and custom constraints, not two copies of
// the chat tool instructions or the foreground memory-writing policy.
export function memoryReviewContext(bot) {
  const runtime = bot?.runtime || {}
  const single = runtime.realtimeMode === 'native' || runtime.adaptive?.enabled
  const custom = single ? [runtime.adaptive?.prompt] : [runtime.fastPrompt,runtime.slowPrompt]
  return JSON.stringify({
    mode: single ? '单主模型，DSH 工具和实时调度' : 'Fast 交互，Slow 思考与任务执行',
    instructions: [...new Set([bot?.systemPrompt,...custom].filter(v=>typeof v==='string' && v.trim()))]
      .map(v=>v.trim().slice(0,800)),
  })
}

function resolveTierSection(defaultText, customText, mode = 'append') {
  const clean = typeof customText === 'string' ? customText.trim() : ''
  if (!clean) return defaultText
  if (mode === 'override') return clean
  return `${defaultText}\n\n### 补充定制规范\n${clean}`
}

export function composeFastSystemPrompt({
  bot,
  skillsPrompt = '',
  workspaceMemoryPrompt = '',
  botMemoryPrompt = '',
  userMemoryPrompt = '',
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
  parts.push(MEMORY_POLICY_PROMPT)
  if (peerBotsText) parts.push(`## 可协同的其他 Bot\n${peerBotsText}`)
  if (workspacesText) parts.push(`## 可用工作区\n${workspacesText}`)
  if (skillsPrompt) parts.push(skillsPrompt)
  if (workspaceMemoryPrompt) parts.push(workspaceMemoryPrompt)
  if (botMemoryPrompt) parts.push(botMemoryPrompt)
  if (userMemoryPrompt) parts.push(userMemoryPrompt)
  if (activeTasksText) parts.push(`## 当前关联任务状态快照\n${activeTasksText}`)
  if (bot?.name) parts.push(`你的名字是「${bot.name}」。始终保持统一的人设与语气与用户交流。`)
  return parts.filter(Boolean).join('\n\n')
}

export function composeSlowSystemPrompt({
  bot,
  extraSkillsPrompt = '',
  workspaceMemoryPrompt = '',
  botMemoryPrompt = '',
  userMemoryPrompt = '',
  recentTasksText = '',
} = {}) {
  const rt = (bot && bot.runtime && bot.runtime.kind === 'realtime') ? bot.runtime : {}
  const soul = typeof bot?.systemPrompt === 'string' ? bot.systemPrompt.trim() : ''
  const slowRole = resolveTierSection(DEFAULT_SLOW_PROMPT, rt.slowPrompt, rt.slowPromptMode)
  const parts = []
  if (soul) parts.push(`## 基础 Soul（核心人设与原则）\n${soul}`)
  parts.push(slowRole)
  parts.push(MEMORY_POLICY_PROMPT)
  if (Array.isArray(bot?.skills) && bot.skills.length) {
    parts.push(`你的技能选择范围：${bot.skills.join('、')}。需要时直接按技能说明使用；项目工作区自带的技能同样可用。`)
  }
  if (extraSkillsPrompt) parts.push(extraSkillsPrompt)
  if (workspaceMemoryPrompt) parts.push(workspaceMemoryPrompt)
  if (botMemoryPrompt) parts.push(botMemoryPrompt)
  if (userMemoryPrompt) parts.push(userMemoryPrompt)
  if (recentTasksText) parts.push(recentTasksText)
  if (bot?.name) parts.push(`你的名字是「${bot.name}」（后台深度执行引擎）。`)
  return parts.filter(Boolean).join('\n\n')
}
