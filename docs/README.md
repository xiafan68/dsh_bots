# dsh-bots 文档

这个插件是「Bot + 共享任务看板」：人可以直接和 bot 私聊派活，也可以把活变成任务；主控 bot 负责分派，并在完成后汇总。下面按「你想知道什么」来索引。

| 页面 | 讲什么 | 适合谁读 |
| --- | --- | --- |
| [记忆提炼与评测](memory-review.md) | 会话切分、证据复核、历史回放结果和复测步骤 | 想了解哪些内容会被记住或改进提示词的人 |
| [Bots 优化方案](optimization/README.md) | 六个优化方向的现状、目标、边界和验收场景 | 规划、实现或验证 Realtime Bot 与 Coding Harness 改进的人 |
| [DSH 0.3.0 系列 Agent Loop 图解](dsh-agent-loop.html) | 按 0.3.0-rc.5 源码演示模型切换、工具调用、请求重试和消息退回，附插件扩展示例 | 想理解 DSH 默认循环或编写插件的人 |
| [Realtime Bot 运行图解](realtime-agent.html) | 用一次端口检查演示 Realtime Bot 与 DSH Agent 如何配合，可在浏览器切换插话、等待和停止场景 | 想看懂聊天与后台工作如何协同的人 |
| [Realtime Bot 核心方案](realtime-core-design.md) | 用周报任务说明如何边聊边运行工具、操作浏览器和编辑文档，以及插话后如何继续 | 设计或实现实时交互的人 |
| [Office 实时编辑实测](office-realtime-bench.md) | DSH 发送消息到 Word、Excel、PowerPoint 实际更新的耗时、正确性与复测方式 | 接入 Office 或评估响应速度的人 |
| [DSH 选区助手](office-float.md) | 用桌面浮条操作 WPS 和 Microsoft Office，包含安装、快捷键和多轮测试 | 想直接编辑当前选区的人 |
| [实时工具插件与批量排版](live-plugins.md) | 六个插件的配置、选区排版、功能边界和真实 DSH 回放 | 接入浏览器、AIF、编辑器、终端和桌面工具的人 |
| [真实应用多轮实测](live-real.md) | Capcity 圈选、跨工具改口、系统文件对话框、源码回归、Office 及失败明细 | 验收实时反馈与正确性的人 |
| [AIF 页面跟随方案](realtime-aif-design.md) | DSH Browser 如何取得已授权的页面选区、跟踪变化并拦截过期操作 | 接入 AIF、浏览器插件或业务页面的人 |
| [DSH 原生 Loop](realtime-adaptive.md) | 整体流程、两步推理时序和打断后的恢复路径 | 想了解 Bot 与 DSH 如何配合的人 |
| [原生模式配置与运行规则](realtime-reference.md) | 模型选择、调度参数、后台等待、工具审批和插件接口 | 想调整配置或核对执行细节的人 |
| [requirements.md](requirements.md) | 需求文档（草案 v0.2）：要解决什么问题、边界在哪、参考了哪个实现 | 想知道「为什么长这样」的人 |
| [implementation-notes.md](implementation-notes.md) | 实现笔记 v1：这一版怎么搭的、踩过哪些坑、下一轮从哪接 | 接手维护代码的人 |
| [verification.md](verification.md) | 端到端验证记录：真实宿主 + 独立 CLI 实例 + headless Chrome 的实测过程与截图 | 想确认「真的能跑」的人 |
| [interaction-shift.md](interaction-shift.md) | 交互形态变迁分析：从「人给每个任务建会话指派」到「跟主控 bot 说 → 主控记任务并分派」 | 关心产品形态与适用边界的人 |
| [model-assumptions.md](model-assumptions.md) | 模型假设分析：这套「主控 Bot + 任务板」协议对模型能力的要求 | 想换模型、或评估能不能跑起来的人 |

## 读的顺序

第一次接触这个插件，建议 `requirements.md` → `interaction-shift.md` → `implementation-notes.md`。
只想知道能不能用，直接看 `verification.md`。

## 不在本目录的文档

- 仓库根 [README.md](../README.md)：功能清单、安装方式、已知边界、数据位置。
