# Changelog

语义化版本；每条对应 `package.json` 里的 `version`。

## 0.11.0

- 群聊改用单聊式布局，支持多人身份、同名提及、引用回复和跨群草稿。
- 群内可查看关联任务，使用 DSH 原生文件侧栏、预览和引用到群聊。
- 新增双浏览器群聊端到端测试，覆盖消息同步、文件预览和切群。

## 0.10.0 — 2026-12-21

- 实时 Bot 的私聊与工作区对话新增[单模型自适应推理](docs/realtime-adaptive.md)。默认保留 Fast + Slow，两套模式分别保存配置。
- 可设置主模型、交互强度、插话等待时间和深度复核阈值。打断时保留已显示的文字，丢弃未提交的工具调用。
- 运行面板可查看工具参数、结果和推理档位。私聊支持本人待办、任务卡片和明确验收。
- 改进实时会话的宿主工具加载、输出截断恢复和主管反馈处理。

## 0.9.0 — 2026-12-20

- 实时 Bot 支持持续现场协作。Fast 可查询任务、记录用户留言，Slow 负责判断派单、接管操作和复核交付。已保存的委派策略继续生效。
- 新增可折叠的运行状态、最近活动、语音配置与调试。支持组合通话、千问原生语音和按说话人筛选。
- 完善任务分工、依赖、交付预览和执行会话追问。私聊和群聊沿用任务版本及权限检查。
- [前台协作与后台主管](docs/realtime-supervisor.md) · [语音通话](docs/voice-call.md)

## 0.5.0 — 2026-12-13

适配 DSH 0.3.0-rc.1 的 Host 服务契约，旧版 DSH 的 bot/任务行为保持不变。

- **Web 路由鉴权**：插件 BFF 注册 `auth: 'anonymous'`，修复升级后 `/dsh-bots/api/*` 一律 401（0.3 默认 required）。
- **会话模型选择**：新建会话后先按 `agentDefaultModel.currentSelection()`（或现有 agent / `agent-default-model` 配置）调用 `sessionController.selectModel`，修复每轮报 `has no provider/model`。
- **prompt 必须带 AbortSignal**：`sessionController.prompt(request, signal)`；不再回退 `agent.followup`。
- **轮次收口**：`watchRound` 改轮询 `sessionController.state()`（running / active / queue），`stopRound` 用 `sessionController.cancel({sessionId})`。
- **工具注册**：`ctx.tools.register(ToolDefinition)` 单参 + `execute`，移除旧的 `defineTool`/双参调用。
- **会话身份兜底**：`agent.session.id || agent.sessionId || agent.id`；`agent/disposed` 与工具守卫同样兜底。
- **权限**：`grantFullAccess` 先试 `permissionPresets.setPreset({sessionId,preset})`，再回退 Session 对象 / `approval`。
- **rename**：`sessionController.rename({sessionId,title})` 优先，回退 `sessionTitle.rename`。
- 已在隔离 profile + DSH 0.3.0-rc.1 上做过端到端派单验证（agent 实际调用 `board_task_complete` 并写回结果/评论）。

## 0.4.0 — 2026-12-08

bot 不再只能是 DSH 会话，也可以把任务/对话交给电脑上装着的编程 agent（ACP 协议）。

- **外部 agent 接入（v47/v48）**：新增 `runtime: {kind:'acp', agentId|command}`；任务派发和私聊会自动改走 ACP 客户端，按 ACP v1（JSON-RPC over stdio）与 Claude Code、Codex、Gemini、Antigravity、Cursor、Copilot、OpenCode、Qwen、Kimi、Kiro、Droid、Junie 等 20 个 agent 对接。
- **自动发现**：`GET /agents` 扫描 PATH / npm 全局 / `npx` 适配器，给出「可用 / 已安装但没 ACP 子命令 / 没装」和启动命令；UI 侧栏可直接扫描并选择。
- **看板工具走 MCP**：派发任务时临时起一个 stdio MCP server（`board_task_get/comment/complete/block`、`board_inbox`），用一次性 token 回调本地 bridge，外部 agent 交回结果后自动收口到任务（`in_review` / `blocked`）。
- **执行记录**：每轮输出、工具调用、权限结果都落盘到 `<storageDir>/acp-runs/`，UI 里可以查看历史记录；支持停止运行。
- **权限与超时**：自动放行 ACP 的 allow 选项（`approval:'never'` 时直接拒绝）；聊天 20 分钟空闲回收，任务 30 分钟超时。
- **兼容**：`runtime` 缺省仍是 DSH 会话，老 bot 行为不变；`assignee_bot_id` 与 `assignee` 两种写法都接受。

## 0.3.0 — 2026-11-28

主控 bot 的上下文注入与任务收尾通知成形。

- **协作台**（v44）：看板改名为「协作台」，并可从右侧工具栏直接打开。
- **运行时上下文**（v45）：主控每轮自动拿到可用 bot 名册与 workspace 列表；把「任务负载」这类易变数字从名册里移出，保持系统提示前缀稳定、不破坏缓存。
- **workspace 注入**（v43，后续修复）：workspace 列表以稳定顺序注入，避免每次拼装都触发前缀缓存失效。
- **轮次结束通知**（v46）：`finishRound` 成为唯一收口点，任务结束/被停止都会通知主控（含任务、执行者、会话、结果、下一步）；`task.notify=silent` 仍然静默；主控自己执行的任务不再通知自己，重复通知已去除。

## 0.2.0 — 2026-11-23

任务与 workspace 打通。

- 任务可归属 workspace；派发时任务会话建在该 workspace 下。
- 主控可跳转到任务会话；任务默认获得完整的 workspace 访问权限。
- 主控提示里注入可用 workspace 清单。

## 0.1.0 — 2026-11-22

首个开源版本：bots + 共享任务板。

- Bot 管理：名称、线性图标、额外 system prompt、技能白名单（用户级名单 ∪ 项目技能）。
- 每个 bot 固定一个私聊会话；「重置」新开一个，旧会话保留。
- 任务板：5 列看板、任务详情、评论、指派、派发、排队派发、停止本轮。
- 派发管线：确保会话 → 投递 brief → 轮次租约 → 看门狗收尾 → 通知主控。
- 主控默认拥有任务管理工具，执行 bot 默认拥有会话查看工具。
- 技能白名单在工具层真正拦截。
- 左侧栏「任务板 / Bots」两个入口 + 右侧栏 Bots 列表 + 会话行 bot 徽标。
