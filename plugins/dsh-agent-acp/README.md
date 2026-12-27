# DSH ACP 会话驱动

适配 DSH Web Host（`>=0.3.0-rc.2 <0.4.0-0`）和 Node 24。通过 ACP stdio 将外部引擎接入 DSH 原生对话、工作区、会话日志、队列和审批。普通 DSH 会话仍由 ReactLoopAgent 执行。

## 与 dsh_bots 配合

在可信的单用户 DSH Web profile 中安装 `@dsh-platform/agent-acp` 0.2.3 与 `@dsh-external/dsh-bots` 0.6.1。使用 Bots 时无需设置 DSH_ACP_CONFIG。确认已登录的 `/dsh-bots/api/state` 返回 `acp.ready = true`。

1. 在本机装好外部 CLI，先完成该引擎的登录。进入「Bots → 新建或编辑 → 本机外部 agent」，选择引擎和私聊工作区。
2. 默认模型和推理强度可以留空。先在私聊中点「ACP 模型」，查看引擎当前提供的选项。要给后续任务指定默认值，在 Bot 配置保存对应 ID。
3. 从 Bot 私聊、工作区菜单或任务详情进入原生会话。私聊复用到重置或配置变更为止，工作区对话相互独立，任务按轮次保留执行会话。中断的工作需要人工确认后再派发。

Bots 通过 Host 服务 `acpSessions.attach` 提供工作区、启动参数、角色、专属技能、MCP 授权与完成回调，并将本地会话 ID 与外部会话 ID 的对应关系保存在自身数据库。驱动按需启动进程。每个 Bot 会话单独协商能力和选择模型。任务板工具只允许对应的活跃轮次交回任务。修改 Bot 引擎、角色或技能后，旧会话保留历史，需新开上下文。

## 在外部会话中选模型

可使用输入框右侧的「ACP 模型」按钮，也可在输入框执行下列命令。命令由 DSH 的会话级命令注册表处理，执行结果保留在会话记录中，命令不作为对话发给模型。

| 命令 | 作用 |
| --- | --- |
| `/acp-model` | 查看当前模型和可用 ID |
| `/acp-model <ID>` | 在当前 ACP 会话中切换模型 |
| `/acp-effort` | 查看该模型提供的推理强度 |
| `/acp-effort high` | 在支持 high 的模型上选择高推理强度 |

引擎通过 session/new 或 session/load 返回 configOptions。驱动识别 model 和 thought_level 两个类别，对 session/set_config_option 的响应重新读取整个选项列表。请先切换模型再选推理强度。只在空闲时切换。重启后的实际选项以引擎恢复结果为准。旧版或未提供这些选项的引擎沿用自身配置。

若引擎仅提供旧式 models 列表，使用 session/set_model。模型列表与账号权限由外部引擎决定。切换不会覆盖 DSH 全局模型。没有可选项时界面显示「跟随引擎」。

## 在本仓库运行验证

使用 Node 24.22.3 和完整的 @deepseek-ai/dsh@0.3.0-rc.2 依赖树。Host 测试默认复用 .data/plugin-compat/versions/0.3.0-rc.2/node_modules，也可设置 DSH_MODULES 指向可写测试目录中的 node_modules。测试在其父目录新建隔离的 acp-test-* 目录。可选 Web 测试使用 admin 的 Playwright 和本机 Chrome。

```powershell
node --test plugins/dsh-agent-acp/tests/*.test.mjs
$env:TEST_UI = '1'
# 同时验证 Bot 私聊、任务、重启恢复、审批与模型默认值
$env:DSH_BOTS_DIR = (Resolve-Path ../dsh_bots).Path
node plugins/dsh-agent-acp/tests/host.mjs

# 可选，使用已安装的 @agentclientprotocol/codex-acp 及其配套 Codex
$env:ACP_CODEX_JS = 'D:\test\node_modules\@agentclientprotocol\codex-acp\dist\index.js'
$env:TEST_CODEX = '1'
node plugins/dsh-agent-acp/tests/host.mjs
```

默认测试使用可控 ACP 子进程，检查去重、队列、取消与重启。Codex 测试使用单独的 CODEX_HOME、空工作区、只读模式、临时回环 Responses 服务和固定的模拟回答，验证协议与 UI，无法验证线上账号的模型权限和实际推理质量。成功时 Web 截图在测试目录的 native.png。目录还包含会话和临时凭据，请勿公开分享整个目录。

## 独立使用驱动

仅在可信的单用户测试 Host 上启用。按 tests/host.mjs 将本目录作为 @dsh-platform/agent-acp 载入 Web profile 的 bundles，并设置绝对路径 DSH_HOME 和 DSH_ACP_CONFIG。后者指向 Host 管理的 JSON 文件，例如下列配置。

```json
{
  "cwd": "D:/scratch/acp",
  "file": "D:/tools/node.exe",
  "args": ["D:/tools/node_modules/@agentclientprotocol/codex-acp/dist/index.js"],
  "label": "Codex ACP",
  "title": "Codex 测试",
  "env": { "INITIAL_AGENT_MODE": "read-only" },
  "initialPrompt": "请只回复连接成功"
}
```

initialPrompt 可选。首次创建绑定时会把它作为真实消息发送给引擎，可能产生费用。没有首轮消息的会话会被 DSH 侧栏隐藏，此时可由受信任的 Host 调用 sessionController.prompt 启动。已有绑定重启时不会重复发送首条消息。引擎使用指定工作目录，进程继承最小环境和显式 env，仍可能通过用户主目录读取其自身配置。请勿将密钥放入 args 或版本库。

## 实现边界

- 通过 sessionData、sessions 和 agents 的公开生命周期接口发布 AcpAgent，共用 DSH 的工作区、收件箱投影、会话日志和流式事件。插件不替换全局 AgentFactory。
- 独立配置的绑定存放在 DSH_HOME/storages/dsh-agent-acp/binding.json。多配置可传入 sessions 数组，每项提供唯一 key。重启时先注册对应的 Agent，首次操作时按外部 ID 执行 session/load。忽略加载期间回放的历史。恢复失败时保留原记录并报错。插件卸载后不能保证默认驱动不会尝试恢复保留的会话，请使用独立 profile 和 DSH_HOME。
- 支持流式文本、思考、工具事件与结果，以及按引擎能力提供的图片和文件输入。中途引导消息排入下一轮。引擎支持 session/load 时，空闲 20 分钟后释放进程。引擎无法恢复时保留历史并提示用户新开会话。
- ACP 授权请求支持三种策略：默认「逐次确认」走 DSH 一次性审批；启用「全部拒绝」（`deny`）时全部返回取消；启用「自动放行」（`autoApprove`）时直接批准引擎提供的允许选项（优先 `allow_always`，否则 `allow_once`）且不弹窗。客户端不提供文件读写和终端 RPC。外部进程仍受其自身启动模式和沙箱约束，DSH 权限预设不能限制它自行执行的操作。
- 不读取或迁移其他工具独立创建的历史。对多用户远端部署，需要另行验证访问控制、工作区隔离和凭据归属。
