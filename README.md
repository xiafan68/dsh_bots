# dsh-bots

Bots + 共享任务看板，作为 DSH 插件安装在侧栏。人可以直接和 bot 私聊派活，也可以把活变成任务；主控 bot 负责把任务分派给具体 bot，并在完成后汇总汇报。

## 文档

- [文档索引](docs/README.md) —— 一页看全，按「你想知道什么」索引
- [需求文档](docs/requirements.md) —— 要解决什么问题、边界在哪
- [实现笔记](docs/implementation-notes.md) —— 面向维护者：怎么搭的、踩过哪些坑
- [端到端验证记录](docs/verification.md) —— 真实宿主 + headless Chrome 的实测过程
- [交互形态变迁分析](docs/interaction-shift.md) —— 从「人建会话指派」到「主控 Bot + 任务板」
- [模型假设分析](docs/model-assumptions.md) —— 这套协议对模型能力的要求

## 现在能做什么

- **工作区 Bot 对话（v54）**。在「新会话」页选好工作区后点「选择 Bot」，或右键工作区选「新建 Bot 对话」。同一个原生 Bot 可以有多段独立对话，固定私聊照常保留。[操作说明和 API](docs/workbench.md#在工作区指定-bot)
- 侧栏「**协作台**」按工作区、主责和关键词筛选同一批任务。「等我处理」收拢受阻和待验收的任务。可切回看板，或从工作区右键打开本区任务。
- 侧栏「**Bots**」按人看职责和在办任务。原生 Bot 首次私聊和重置私聊使用 DSH 默认工作区，已有绑定继续复用。外部 ACP 仍使用自己的对话窗口。
- 在对话里点「建任务」可记录来源。从固定私聊发起时须另选执行工作区，对话内容不自动复制。会话内点 Bot 或任务标识可打开右侧协作台。
- 新版用法和验证步骤见 [协作台与交付验收](docs/workbench.md)。
- Bot 管理：名字、线性图标（12 个内置）、额外 system prompt、用户级技能白名单、主控标记。全局最多一个主控。
- **旧会话的边界**：如果某个 bot 的历史会话属于当前实例里不存在的工作区，点「私聊」会打开一个空的中转视图（DSH 找不到归属工作区时的默认态），不会自动新建——数据一致性优先，删掉该 bot 的会话或重建即可。
- **私聊复用**（v30）：一个 bot 只有一个私聊会话。点「私聊」先问宿主有没有，有就直接打开，没有才新建；重复点击不会再产生新会话。
- **回归用例**：`npm test`（决策表 4 条 + 存储层 3 条 + 主控提示 3 条 + 轮次通知 5 条）、`npm run test:api`（真实宿主 8 条）、`npm run test:matrix`（场景矩阵 25 条检查）。
- **任务指派 workspace（v43）**：新建与任务详情里都能选 workspace；任务会话就建在该 workspace 下，执行 bot 改的是那个项目，而不是宿主默认目录。任务卡片上直接显示所属 workspace。
- **执行会话可见、可跳转（v43）**：任务详情里有「执行会话」一行，显示会话 id，并提供「打开会话」直接跳到那段对话；点不开（会话属于别的 workspace/profile、日志不可读）时给出原因，而不是静默失败。
- **任务默认完全权限（v43）**：任务会话创建时按 `danger-full-access` 预设放行（沙箱不拦文件写入、审批不再打断），执行 bot 不会因为卡在「请求批准」而停住；宿主没有该预设时退回 `approval: never`。
- **主控可换会话（v43）**：主控有 `task_new_session`（任务详情里是「新开会话」）。workspace 改错了、旧会话打不开、或会话已经脏了，就换一个新的执行会话——旧会话解绑作废，任务、轮次与评论都保留；改完 workspace 再派发时也会自动重建会话，不会继续用旧目录。
- **主控知道有哪些 workspace（v43）**：主控的系统提示里多了一段「可用的 workspace」，每次请求前刷新——标题、id、路径、默认工作区、以及哪个是它自己会话所在；`task_create` / `task_update` / `task_new_session` 可以直接按 id 或路径指定。清单通过 `systemPrompt.context` 注入（运行时快照），只在内容真的变了才追加一条，不会重写 system 节点 0，也不会在对话里堆消息。跨 workspace 建执行会话不受 DSH 限制（只校验目标 workspace 存在），这一点也写进了主控提示。
- **协作台（v44）**：侧栏原来的「任务板」改名为「协作台」，并把重复的「Bots」入口去掉了——bot 列表就是台面上的「Bots」页签。右侧工具栏也注册了「协作台」：聊天时顺手就能开板、点「+ 任务」记录一条，不用离开对话。
- **每轮结束都通知主控（v46）**：无论执行 bot 是交回、受阻、被「停止本轮」中止，还是看门狗判定超时，主控都会收到一条「任务板通知」——任务号与标题、执行方、会话 id、结果、原因、当前状态，以及下一步（验收 or 打回重跑）。主控自己执行的任务不会通知自己；换会话等内部收尾用 `silent` 跳过，避免噪音。任务级「结束通知：静默」仍然只落库。
- 私聊以 Bot 名命名，任务执行会话默认使用任务标题。侧栏会话行末显示 Bot 自己的图标，运行和未读状态沿用 DSH 的原生提示。
- **私聊固定一个对话（v35）**：每个 bot 的私聊由宿主创建并记录，点多少次都回到同一个会话；卡片的「重置」（右侧栏是「↺」）会新开一个私有对话，旧对话仍留在会话列表里。宿主创建的会话会广播给界面，因此不会再出现「点私聊弹回选择工作区」。
- 私聊：点「私聊」为该 bot 创建（或复用）一个固定会话，并直接打开；主控首次打开时补发积压通知。
- 排队派发（v28）：任务已有一轮在跑时再点派发不会被拒，返回 202「已排队」，本轮结束后自动接着跑下一轮。
- **停止本轮**：任务在 `in_progress` 时，任务详情里有「停止本轮」，取消该轮并把任务打回 `blocked`，不必等看门狗。
- 任务看板五列：等你（待验收 + 受阻）、处理中、等待认领、已完成、待立项。窄窗口横向滚动，宽屏等分。
- 任务全文按「背景 / 目标 / 验收标准 / 相关位置 / 禁止事项」写，派发时原样投给执行 bot 的会话。
- 角色工具集（按会话 → bot 绑定判定，工具内部二次校验）：
  - 主控：`bot_list / bot_create / task_create / task_list / task_get / task_update / task_assign / task_dispatch / task_new_session / task_comment / task_complete / task_block / session_list / session_get`
  - 执行 bot：`task_get / task_comment / task_complete / task_block / session_list / session_get`
- 完成闭环：执行 bot 调 `task_complete`（强制写证据）→ 任务进入待验收 → 主控立刻收到一条「任务板通知」（v46；任务级选「静默」则只落库，等主控用 `inbox_list` 拉）→ 主控 `task_get` 看证据，验收 `status=done` 或补说明后 `task_dispatch` 打回重跑。受阻、被停止、看门狗超时同样会通知。
- 在「Bots → 新建 / 编辑 → 专属技能」导入并挂载 SKILL.md，DSH 和 ACP Bot 都能按需读取。展开「DSH 原生技能」可搜索或限制宿主技能，默认继承。详见[技能与引擎配置](docs/workbench.md#在-bot-配置里找技能)。
- 右侧栏协作台（v44，接替 v18/v19 的 Bots 标签页）：会话右侧栏里一页完整的协作台（任务 + Bots 两个页签），点行即开私聊、点「+ 任务」即建任务；不再需要从面板头部顶出侧栏。
- **主控的 bot 名单**：主控 bot 每次请求前都会在系统提示末尾拿到「当前可用的其他 bots」（名字 · id · 主控标记 · 在办/空闲 · 技能 · 是否已有会话）。名单走 system-prompt 变量，每一步重新求值，新建/删除 bot 不需要重启或新会话。

## 外部 agent（ACP，v47）

除了 DSH 自己的 bot 会话，现在每个 bot 还可以选择「本机外部 agent」作为执行引擎：Claude Code、Codex CLI、Gemini CLI、Antigravity、Cursor、Copilot CLI、OpenCode、Qwen Code、Kimi CLI、Kiro、Factory Droid、Junie、OpenClaw、Poolside、Qoder、iFlow、Trae、Devin 等。对接的是标准协议 **ACP（Agent Client Protocol，agentclientprotocol.com）**：agent 作为 stdio JSON-RPC 子进程启动，消息格式与 Zed / acpx 等客户端一致，不依赖各家的私有 API。

- **能力探测**：打开 bot 编辑框时后端扫一遍 PATH（`GET /dsh-bots/api/agents`，含 npx、`where.exe`），列出每个 agent 是否安装、是否可用、启动方式；Claude Code / Codex 通过官方 npm adapter（`@agentclientprotocol/claude-agent-acp`、`@agentclientprotocol/codex-acp`）用 `npx -y` 拉起，其余直接调用各自 CLI 的 ACP 子命令（如 `gemini --acp`、`agy acp`、`opencode acp`）。扫不到也可以手填启动命令 + 参数。
- **任务板接入**：任务派发时，插件起一个本机回环 bridge，并把内置的 `board-mcp.mjs`（stdio MCP server）作为 `mcpServers` 传给 `session/new`。外部 agent 因此拿到 `board_task_get / board_task_comment / board_task_complete / board_task_block / board_inbox` 五个工具——和 DSH bot 用的是同一套交回语义（完成/受阻都会走 `finishRound` + 通知主控）。
- **私聊**：点外部 agent bot 的「私聊」打开 ACP 对话弹窗，消息逐条投递，正文、思考、工具调用、权限请求、状态实时滚动显示；支持「停止」与「重置会话」（结束进程、清空上下文）。
- **执行记录**：任务详情里「执行会话」一行会显示为「外部 agent · 名字」，可打开执行记录，看到这次跑的完整事件流、最终输出、错误与 cwd。
- **权限策略**：目前对 ACP 的 `session/request_permission` 一律按 allow 处理（等价于 DSH 任务的 `danger-full-access`），权限请求会作为一条事件出现在记录里；需要人工审批的细粒度策略留待后续。
- **冷却与隔离**：私聊的 ACP 进程按 bot 复用，空闲 20 分钟自动退出；任务执行 30 分钟超时；每次任务执行落盘到 `$DSH_HOME/storages/dsh-bots/acp-runs/<runId>.json` 方便复盘。任务以 DSH 工作区为项目，支持附加目录。外部 Bot 私聊默认跟随 DSH，可在顶部切换工作区。目录失效会阻止执行。详见[工作区与项目](docs/workbench.md#工作区与项目)。
- **角色设定与技能**。私聊和任务都优先通过 ACP 的 `systemPrompt` 追加角色设定。Antigravity 声明原生扩展后使用 `_meta.antigravity.systemPrompt.append`。其他不支持或明确拒绝的引擎随消息接收设定。专属技能通过 `bot_skill_list` 和 `bot_skill_read` 提供。外部引擎自己的技能由引擎管理。
- **回归用例**：`node tests/acp.test.mjs`（假 ACP agent + 假任务板，覆盖握手、prompt、工具事件、权限、失败/受阻、bridge token 与探测结构）。

## 安装

```powershell
plugin_manager install_bundle target=D:\codes\dsh-bots
```

改动 Host 代码后，`install_bundle` 对已安装包会返回 `already-installed`；用 `remove_bundle` + `install_bundle` 触发重新加载（会立即生效，`GET /dsh-bots/api/state` 的 `build` 字段可用于确认）。

### DSH 版本兼容

0.5.0 起同时兼容 DSH 0.2.x 与 0.3.0-rc.1。工作区 Bot 对话在 DSH 0.3.0-rc.2 上验证，依赖宿主提供新会话选项槽、工作区菜单和会话控制器。升级 Host 后若侧栏接口 401 或派单报 `has no provider/model`，先确认装的是 ≥ 0.5.0。`build` 字段当前为 `v54-workspace-chats`。

## 数据

`$DSH_HOME/storages/dsh-bots/db.json`（原子写）。删除它等于清空 bot、任务、绑定与通知。

## 已验证（真实宿主 + 独立 CLI 实例，2026-11-21）

1. 建 bot（主控 / 执行）→ 私聊建会话（带模型路由）→ 会话被持久化。
2. 建任务 + 指派 + 派发 → 执行 bot 在自己会话里收到任务全文，回评论、调 `task_complete` 交回 → 任务进「等你」。
3. 交回后主控私聊里**不会**出现通知消息（任务详情里选「可见」除外）；主控需要时用 `inbox_list` 读收件箱，读完即清空。受阻、轮次异常仍会收到「【任务板通知】…」。
4. 执行 bot 调用 `session_list` 能列出自己的任务会话与主控私聊会话。
5. 浏览器侧（headless Chrome + CDP，独立 `bottest` profile）：侧栏入口、看板、Bots 卡片、私聊、发消息、面板内建任务、派发全流程跑通。细节与截图见 [docs/verification.md](docs/verification.md)。
6. 离线桩测试 `tmp\test-service.mjs` 覆盖派发管线（无需宿主）。

## 已知边界（v1）

- 快速入口有两处（v44）：左侧「协作台」行（完整看板）与会话右侧栏的「协作台」页签（不离开当前对话）；右侧栏只在有会话时存在。
- 会话行上的 bot 图标：已接（`sidebar.session.row.trailing`，v15），只对已有绑定的会话显示。
- 选择限制后，`skill` 调用只允许所选技能和 DSH 在当前执行工作区识别的项目技能。原生会话的权限和能力开关仍然有效。
- 派发优先使用任务工作区，未归类时沿用 Bot 与宿主的工作区回退规则。
- 未做排队：一个任务同时只有一轮；轮次进行中再次派发返回 409。
- 宿主代码改动需要重启应用（Client 改刷新页面即可）。
- 桌面实例与 CLI 实例可以指向同一个数据目录：store 按文件 mtime/size 自动重载，写入前也会先加载最新版本，避免两个宿主互相覆盖（v14 起）。
