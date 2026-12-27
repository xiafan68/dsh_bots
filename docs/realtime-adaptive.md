# Realtime Bot · DSH 原生 Loop

**Realtime Bot 就是 DSH 为这段对话挂载的 Agent。** Bots 实现 DSH 的 Agent 接口，决定何时开始下一步、插话或等待。每一步复用 DSH 的会话、模型请求和工具执行能力。整个对话只有一个主循环。

[打开交互图解](realtime-agent.html) · [启用原生模式](realtime-reference.md#启用原生模式) · [配置与运行规则](realtime-reference.md) · [插话和工具执行](#插话和工具执行) · [调度参数](#调度参数) · [消息投递](#消息投递)

## DSH 原生 Loop 的职责划分

```mermaid
flowchart TD
    subgraph Bots["Realtime Bot · 注册到 DSH 的自定义 Agent"]
        A["收件箱与事件队列"] --> B["实时调度器"]
        B -->|继续推理| C["原生步骤适配器"]
    end
    UI["DSH 聊天界面"] -->|消息或插话| A
    C -->|准备请求| S["DSH Session 与 Hooks"]
    S -->|历史和可见工具| C
    H["可选 Coding Harness"] -. 压缩与工具按需加载 .-> S
    C -->|通过 DSH 发起请求| M["主模型"]
    M -->|流式正文或工具调用| B
    B -->|提交宿主工具| T["DSH 权限检查与工具执行"]
    T -->|回执或后台完成事件| A
    B -->|提交可见回复| UI
```

创建或恢复会话时，[runtime.mjs](../src/realtime/runtime.mjs) 取得或恢复 DSH Session，创建 [Realtime Agent](../src/realtime/fast-agent.mjs)，挂载工具并向 DSH 注册。聊天界面直接向这个 Agent 发送消息。

挂载后，[调度器](../src/realtime/adaptive-loop.mjs) 推进一轮工作（Turn）。每一步（Step）由[适配器](../src/realtime/native-step.mjs)重新读取 DSH 上下文，包含一次逻辑推理及其整批工具调用。

[步骤钩子和会话历史](realtime-reference.md#步骤钩子和会话历史) · [上下文压缩和工具加载](realtime-reference.md#上下文压缩和工具加载) · [插件兼容范围](realtime-reference.md#插件兼容范围)

## 原生 Loop 的执行顺序

以「检查前后端端口」为例。两次推理共用一个 Turn，工具回执把两步连起来。

```mermaid
sequenceDiagram
    actor U as 用户
    participant B as Realtime Bot
    participant D as DSH 宿主
    participant M as 主模型
    U->>B: 检查前后端端口
    B->>D: 开启 Turn
    rect rgb(235, 243, 255)
        Note over B,M: Step 1 · 查配置
        B->>D: 组装提示和工具，运行 agent/pre-step
        D-->>B: 放行，开启 Step，运行 agent/request
        B->>D: 使用会话历史和可见工具发起请求
        D->>M: 流式推理
        M-->>B: 请求读取两份配置
        B->>D: 提交工具调用，沿用会话权限和审批
        D-->>B: 两份回执，前端 8080，后端 8081
    end
    rect rgb(231, 249, 243)
        Note over B,M: Step 2 · 核对并答复
        B->>D: 关闭上一步，再次准备上下文
        D->>M: 带上回执重新推理
        M-->>B: 端口不一致，建议核对代理配置
        B-->>U: 提交完整回复
        B->>D: 收尾 agent/turn-stopping
        D-->>B: 无追加输入，结束 Turn
    end
```

| 如果中途发生… | 接下来走哪一步 |
| --- | --- |
| 模型直接给出答案 | 跳过工具，提交回复并收尾 |
| 工具转入后台 | 先拿编号。只剩等待时暂停推理，完成、插话或等待到期再继续 |
| 用户补充要求 | 立即冻结旧输出和未提交的调用，在同一轮带上新要求继续 |
| 收尾插件追加输入 | 回到步骤准备。明确等待用户回答时优先停下 |

> 工具名、参数、结果和可用的截图引用会进入 DSH 会话日志，已配置的 Hooks 可以读取。切换模式不会清除历史。

## 插话和工具执行

```mermaid
flowchart TD
    U["普通插话立即入队"] --> F["冻结旧输出和未提交的调用"]
    F -->|正在推理| L["提前结束就接手，默认最多等 500 毫秒"]
    L -->|超时仅取消本次请求| D["暂存已收到的正文草稿"]
    L -->|提前返回| D
    F -->|正在执行工具| T["收集已有回执，可转后台的保留编号"]
    F -->|正在等后台结果| W["结束等待，保留后台工作"]
    D --> R["在同一 Turn 合并原目标、回执和新要求"]
    T --> R
    W --> R
    R --> N["重新准备 Step，由主模型决定下一步"]
```

用户插话后，Bot 在同一轮重新请求模型。已收到的正文只作为临时草稿，聊天框不会显示它。连续插话沿用首次截止时间。选择「排队」会等到当前步骤结束，只有「停止本轮」才取消整轮。

[查看插话、工具回执和后台等待规则](realtime-reference.md#插话和后台任务)

## 调度参数

默认情况下，推理被打断后最多再等 500 毫秒。可转后台的工具在前台最多等 10 秒。等待后台结果时，默认 5 分钟复核一次，单次最长 10 分钟。到期后主模型可以决定继续等待。

[查看全部调度参数](realtime-reference.md#调度参数) · [何时追加模型请求](realtime-reference.md#追加请求和暂停条件)

## 消息投递

每次模型请求结束后，运行时再决定把正文放在哪里。模型可能先生成一段计划，随后才选择工具，因此普通最终回答会整段显示。

| 模型输出 | 聊天框 | 后续动作 |
| --- | --- | --- |
| 只有最终正文 | 显示完整回答 | 结束 |
| 正文附带工具调用，或申请进入深入复核 | 聊天框不显示，正文保留在「运行状态」中 | 等待工具结果或继续复核 |
| `reply_user({message})` | 只发这条阶段反馈 | 再执行同批工具。单独发反馈时允许自动续推一次 |
| `reply_user({message, waitForUser:true})` | 发出问题 | 停下等待用户回答，跳过同批全部操作 |

阶段反馈适合重要发现、风险或对插话的及时回应。同一次工作中，内容完全相同的阶段反馈和最终回答只显示一次。一次请求只允许一条阶段反馈，消息为空、超过 1200 字符或参数无效时会停止同批操作。
