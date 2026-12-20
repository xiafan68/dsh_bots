# 基于 DeepSeek Harness 的 Realtime Agent Runtime 架构方案

**版本：** V1.1\
**日期：** 2026-12-19\
**状态：** 架构方案草案

本次修订基于已有 Fast + Slow 实现。第 3.4、5.3、6.4、8.3 和 12.1 节描述下一轮设计，尚未实现。核心约束是让会话持续可用，让强模型负责工作中的判断，并让用户知道反馈在哪一步生效。

------------------------------------------------------------------------

## 1. 背景与目标

传统 Agent 通常采用一轮一轮的请求---响应模式：用户输入一条消息，Agent
执行推理和工具调用，完成后返回结果。这种模式适合离线任务，但在连续对话、语音交互、实时多模态场景中存在明显不足：

-   用户无法自然地连续表达、补充或改变意图。
-   Agent 执行复杂任务时，交互容易被长时间阻塞。
-   用户打断、修改目标、取消任务等操作难以即时生效。
-   任务执行状态与用户交互状态耦合，难以支持多个并行任务。
-   语音、视频、文字等连续输入不适合被简单地切分成独立请求。

本方案希望将 DeepSeek Harness（以下简称 DSH）从请求驱动的 Agent
执行框架，扩展为一个支持持续交互的 Realtime Agent Runtime。

核心目标：

1.  用户与系统之间保持长期、连续的交互连接。
2.  交互响应与复杂任务执行解耦，避免复杂任务阻塞交互。
3.  用户可以随时打断、补充信息、修改目标、暂停或取消任务。
4.  复杂推理、工具调用、Skills、Plugins、Sandbox 和多 Agent 协作继续由
    DSH 承担。
5.  任务状态通过事件异步同步，支持进度反馈、断线恢复和任务持久化。
6.  为后续语音、视频、屏幕共享等多模态实时输入预留架构能力。

## 2. 核心设计思想

### 2.1 Fast Runtime 与 Slow Runtime 分离

系统拆分为两个职责不同、异步协作的运行时：

  ----------------------------------------------------------------------------------------------------------------
  维度                    Fast Runtime                                 Slow Runtime
  ----------------------- -------------------------------------------- -------------------------------------------
  核心定位                实时交互与会话协调                           复杂任务执行

  驱动方式                Event Driven                                 Task Driven

  生命周期                Conversation 级别，长期运行                  Task / Execution 级别

  主要职责                接收输入、维护交互状态、打断控制、反馈决策   推理、规划、工具调用、Skills、Sandbox、多
                                                                       Agent

  延迟目标                尽可能低，优先保证交互响应                   由任务复杂度决定

  是否执行复杂任务        否                                           是

  是否直接面向用户        是，统一交互出口                             否，通过事件回传 Fast
  ----------------------------------------------------------------------------------------------------------------

**Fast Runtime 不应成为一个缩小版的完整 Agent。**
它不负责复杂规划和工具执行，而是负责理解交互层面的变化、协调任务，并决定何时向用户反馈。

**Slow Runtime 不直接向用户输出消息。** 它只产生结构化事件和任务产物，由
Fast Runtime 统一决定反馈时机与表达方式。

### 2.2 事件驱动与任务驱动

Fast Runtime 应采用长期运行的 Event Loop，而不是传统 Agent Loop。

-   **Agent Loop：**
    由模型决策驱动，围绕一个任务执行推理、工具调用和迭代，任务结束后退出。
-   **Event Loop：** 由外部事件驱动，围绕一个 Conversation
    持续运行，根据事件更新状态、协调任务和处理交互。

Slow Runtime 保留 DSH 原有的 Agent Loop。这样可以尽量复用现有 Harness
能力，避免为了实时交互而重写底层 Agent 执行机制。

### 2.3 异步协作

Fast 与 Slow 之间通过异步 Task Protocol / Event Bus 协作：

-   Fast 接收用户输入，判断是即时交互还是需要执行任务。
-   对复杂任务，Fast 创建或更新 Task，并提交给 Slow。
-   Slow 独立执行，不阻塞 Fast 的事件循环。
-   Slow 将任务状态、进度、阶段性结果和最终结果以事件形式发送给 Fast。
-   Fast 根据交互策略判断是否需要向用户反馈。

这种模式使用户可以在 Slow 执行期间继续说话、补充信息或改变目标。

## 3. 总体架构

``` text
User / Client
     |
     | WebSocket / WebRTC
     v
Realtime Gateway
     |
     v
Fast Runtime (Event Driven)
  - Event Dispatcher
  - Conversation State Machine / Reducer
  - Interaction Policy
  - Lightweight Model (optional)
  - Response Dispatcher
     |
     | Async Task Protocol / Event Bus
     v
Slow Runtime (Task Driven)
  - Task Orchestrator
  - DSH Adapter
  - DeepSeek Harness Agent Loop
  - Skills / Plugins / Tools
  - Sandbox / Sub-Agent
     |
     v
Shared Infrastructure
  - Event Bus
  - Event Store
  - Task Registry
  - Context Manager
  - Artifact Store
```

### 3.1 Realtime Gateway

负责客户端长连接及协议接入：

-   初期采用 WebSocket，便于快速实现文字流式交互和控制事件。
-   后续语音实时交互可引入 WebRTC。
-   负责连接认证、租户识别、Conversation 路由、心跳和断线重连。
-   将客户端消息转换为内部标准事件。
-   将 Fast Runtime 的输出转换为客户端协议。

音视频媒体流应走独立媒体通道，不应将原始音视频帧直接塞入普通 Event Bus。

### 3.2 Fast Runtime

Fast Runtime 是 Conversation
级别的长期运行实例，负责交互状态和任务协调。

内部模块：

1.  **Event Dispatcher**
    -   接收并分类事件。
    -   进行优先级排序、去重和路由。
    -   维护同一 Conversation 内的事件顺序。
    -   将不同类型事件分发给状态机和策略模块。
2.  **Conversation State Machine / Reducer**
    -   根据事件更新 Conversation 状态。
    -   维护当前活动 Task、交互模式和上下文版本。
    -   通过状态变更而不是任意修改共享对象，降低并发冲突。
3.  **Interaction Policy**
    -   判断用户输入是简单对话、任务补充、目标修改还是新任务。
    -   决定是否需要提交、更新、暂停或取消 Slow Task。
    -   判断 Slow 事件是否需要反馈给用户。
    -   实施去重、频率限制和事件合并。
4.  **Lightweight Model（可选）**
    -   处理轻量语义理解、意图变化识别和简短交互表达。
    -   不负责复杂推理、规划和工具调用。
    -   对寒暄以及目标和作用域明确的控制命令，优先使用确定性规则。
5.  **Response Dispatcher**
    -   作为统一用户输出出口。
    -   管理文字、语音等输出形式。
    -   处理打断、输出队列和响应优先级。
    -   确保 Slow Runtime 不会绕过 Fast 直接向用户发送消息。

### 3.3 Slow Runtime

Slow Runtime 负责所有复杂任务执行，尽量复用 DSH 原有 Agent Loop。

内部模块：

-   **Task Orchestrator：** 管理任务创建、调度、并发、重试和生命周期。
-   **DSH Adapter：** 将外部 Task 转换为 DSH Session / 执行上下文，并将
    DSH 生命周期映射为 Runtime Events。
-   **DSH Agent Loop：** 执行模型推理、规划和工具调用。
-   **Skills / Plugins / Tools：** 提供能力扩展。
-   **Sandbox：** 执行代码、命令和隔离操作。
-   **Sub-Agent：** 支持复杂任务拆解和多 Agent 协作。

建议通过生命周期钩子接入 DSH，而不是大幅修改 Agent Loop：

``` python
on_task_started(task)
on_plan_updated(plan)
on_tool_started(tool_call)
on_tool_completed(tool_call, result)
on_artifact_created(artifact)
on_progress_updated(progress)
on_task_waiting_user(question)
on_task_completed(result)
on_task_failed(error)
```

不应把模型内部原始推理过程直接推送给 Fast
Runtime。应推送结构化执行状态、阶段性结论和可引用产物。

### 3.4 Fast Runtime、小模型和强模型如何分工

Fast Runtime 是常驻程序。它管理会话、调度和输出，随时可以运行。小模型是它按需调用的语义路由器，默认使用低思考强度。强模型负责需要新判断的内容，包括不调用工具的复杂问答。模型选择与执行方式分开配置，一次强模型推理也可以是轻量的异步 Execution，无需创建持久化 DSH Task。

| 用户输入 | 谁决定或回答 | Fast 可以输出什么 |
|---|---|---|
| “你好”、明确的状态查询 | 规则或小模型选择已注册响应 | 寒暄、带时间的状态快照 |
| “先盯一下并发问题” | 小模型定位候选任务，执行中的强模型调整计划 | 反馈回执、后续调整摘要 |
| “为什么这里会死锁？” | 强模型基于证据回答，必要时异步调查 | 已有发现的引用、强模型原答 |
| “把这里修好并跑测试” | 强模型规划，由受控执行器操作 | 启动回执、进度、结果和证据 |

**用程序限制权限和输出。** 低思考强度只影响成本与延迟。建议首版采用以下边界。

1. 小模型单次返回结构化提案，仅允许选择寒暄模板、读取已有快照、澄清、投递反馈或委派。字段限定为动作枚举、候选目标 ID、原文片段位置和已存在的事实引用。禁止自由填写最终答案、命令或工具参数。校验通过前不将模型 token 流式发给用户。
2. Runtime 校验会话归属、目标版本、能力和参数。状态数字和回执由程序从事实生成。没有匹配模板或需要新结论时，默认交给强模型。小模型没有文件、Shell、网络、记忆写入等业务工具权限，也没有自主续跑入口。现有 Fast 多跳工具链应迁出到受控 Execution。
3. 每条输入最多一次轻量路由，超时或格式错误时保留原文，转强模型只读判定或澄清。模型不可用时仍允许明确控制和状态查询，禁止降级为猜测性的写操作。为交互预留并发额度，后台推理排队不占用控制通道。
4. 强模型生成可直接展示的答案与证据，Fast 校验版本后负责发布。长答可流式转发，过期时停止展示。小模型无需再改写技术结论。短问答若很快返回，直接显示答案，较慢时再显示受理状态。

这能限制小模型可执行的动作和可发布的内容，仍可能发生语义误路由。模板覆盖越窄，强模型调用越多。用误答率、漏委派率、首条有效回复延迟和每轮成本共同评估。

## 4. 事件模型与通道设计

### 4.1 Fast Runtime 的事件通道

逻辑上建议划分为三个优先级通道：

  --------------------------------------------------------------------------------------------------------
  通道                            优先级 典型事件                           处理要求
  ---------------- --------------------- ---------------------------------- ------------------------------
  Interactive                       最高 用户输入、停止、打断、修改目标     不得被后台进度阻塞

  Execution                         普通 Task                               可靠、有序、可去重
                                         状态、进度、阶段性结果、最终结果   

  Background                        较低 心跳、统计、普通状态同步           可合并、降频或丢弃非关键更新
  --------------------------------------------------------------------------------------------------------

同一 Conversation 内的状态修改应串行、有序；不同 Conversation
之间可以并行。慢任务的高频进度事件可以合并，但用户停止、取消和目标修改事件不能被丢弃。

### 4.2 Slow 到 Fast 的事件类型

  事件                         含义                 Fast 的典型处理
  ---------------------------- -------------------- --------------------------
  `task.started`               任务开始             通常只确认一次
  `task.progress`              执行进度             合并或静默处理
  `task.intermediate_result`   阶段性结果           判断是否值得反馈
  `task.waiting_user`          需要用户决策或补充   立即通知用户
  `task.completed`             任务完成             交付最终结果
  `task.failed`                任务失败             及时告知并给出可恢复路径

普通工具调用不必逐次通知用户。Fast
应根据事件的重要性和用户当前交互状态决定反馈，而不是简单地把每个 Slow
事件都转发给用户。

### 4.3 统一事件结构

建议内部事件使用统一 Envelope：

``` json
{
  "event_id": "event_001",
  "event_type": "task.progress",
  "conversation_id": "conv_001",
  "task_id": "task_001",
  "task_revision": 2,
  "execution_id": "exec_001",
  "sequence": 12,
  "timestamp": 1797600000,
  "payload": {
    "stage": "research",
    "status": "running",
    "message": "正在分析权限关系",
    "artifact_ref": null
  }
}
```

关键字段：

-   `event_id`：事件唯一标识，用于幂等处理。
-   `conversation_id`：所属会话。
-   `task_id`：所属任务。
-   `task_revision`：任务目标版本。
-   `execution_id`：具体执行实例。
-   `sequence`：同一执行内的事件序号。
-   `timestamp`：事件产生时间。
-   `payload`：事件类型对应的结构化数据。

事件中只传递状态、进度和产物引用，不直接携带完整报告、文件、图片或大型代码内容。大内容写入
Artifact Store，通过 `artifact_ref` 获取。

## 5. Conversation、Task 与 Execution 建模

这三个概念必须解耦，不能把一个 Conversation 简单映射为一个 DSH
Session，也不能让 Task 永久绑定某个 Runtime 实例。

### 5.1 概念定义

-   **Conversation：** 持续的用户交互上下文。一个 Conversation 对应一个
    Fast Runtime 逻辑实例。
-   **Task：** 一项相对独立的工作。一个 Conversation 可以同时存在多个
    Task。
-   **Execution：** Task
    的一次具体执行，也可以是会话内独立的短推理或工具操作。任务目标发生变化后，可能产生新的 Execution。

``` text
Conversation
  |
  +-- Fast Runtime
  |
  +-- Task A
  |     +-- Execution 1
  |     +-- Execution 2
  |
  +-- Task B
  |     +-- Execution 3
  |
  +-- Task C
        +-- Execution 4
```

### 5.2 核心字段建议

**Conversation**

  字段                 含义
  -------------------- ------------------
  `conversation_id`    会话 ID
  `user_id`            用户 ID
  `status`             会话状态
  `context_version`    会话上下文版本
  `current_task_ids`   当前活动任务集合

**Task**

  字段                     含义
  ------------------------ -----------------
  `task_id`                任务 ID
  `conversation_id`        所属会话
  `task_revision`          任务目标版本
  `status`                 任务状态
  `current_execution_id`   当前执行实例
  `context_version`        任务上下文版本
  `parent_task_id`         父任务 ID，可选

**Execution**

  字段             含义
  ---------------- --------------------
  `execution_id`   执行实例 ID
  `task_id`        所属任务，可选
  `runtime_type`   执行运行时类型
  `status`         执行状态
  `sandbox_id`     关联 Sandbox，可选

Task 不应永久绑定一个 DSH Runtime
实例。执行实例可以根据资源策略被调度、恢复或迁移。

### 5.3 按能力管理异步 Execution

当前 EventBus 已按会话和优先级驱动事件，但 `drainMailbox` 会等待 handler 返回，Fast 的 handler 又会等待模型和整批工具。P0 可以插到排队事件之前，无法自动抢占正在等待的调用。

下一步保留串行状态更新。handler 注册执行、提交调度请求后返回。执行器在队列外等待模型或工具，通过 `execution.completed / failed / cancelled` 回传结果。同步密集计算需移到独立线程或进程。保留工具依赖顺序，仅并行无冲突的操作。每步启动前重新检查控制状态。

统一登记 `execution_id`、`conversation_id`、可选的 `parent_execution_id`、状态、最新进度和能力。DSH 适配器映射已有 Task / Round，不维护第二份任务真相。

| 执行类型 | 可用控制 | 生效边界 |
|---|---|---|
| 单次工具 | 查询，按工具能力取消 | 已发出的操作通常不能改参，重试前核对副作用 |
| 单次模型推理 | 查询，按提供方能力中止 | 新要求可使旧输出失效，必要时重推 |
| 自管 Agent Loop | Inbox、调整计划、暂停、恢复、取消 | 推理前后、每次工具启动前、提交最终结果前检查指令 |
| DSH Task | 适配 steer、停止 Round、修订后重派 | 以宿主实际回执为准，缺少钩子时不承诺逐工具拦截 |

`userEpoch` 只控制当前回答的展示和续写。新话题不能丢弃后台工作结果。任务结果按目标版本和执行 ID 校验，父执行取消时停止派生工作并向可取消的子执行传播请求。

## 6. 用户输入变化与任务控制

用户在任务执行期间继续输入，不能简单地将每条新消息都当作一个新请求。需要判断其与当前
Task 的关系。

### 6.1 三类输入

1.  **补充信息**
    -   例如："补充一点，重点关注开源版。"
    -   更新当前 Task 的上下文或约束。
    -   是否需要重新规划由 Slow Runtime 判断。
2.  **修改目标**
    -   例如："不要分析权限模型了，改成分析部署架构。"
    -   更新 Task Revision。
    -   必要时创建新的 Execution。
    -   允许复用此前仍然有效的工具结果和 Artifact。
3.  **独立问题**
    -   例如任务执行期间用户问："顺便解释一下 Redis Streams 是什么？"
    -   已有快照可直接回答的状态问题由 Fast 处理，涉及新判断时委派强模型。
    -   复杂问题可创建独立 Task。
    -   不应默认中断当前 Task。

### 6.2 Task Revision 与 Execution ID 分离

二者含义不同：

-   `task_revision` 表示用户当前认可的任务目标版本。
-   `execution_id` 表示一次具体执行。
-   `sequence` 表示某次执行内的事件顺序。

用户修改目标后，不一定要完全重启任务。系统可以复用旧执行中仍然有效的中间产物，但必须校验其与新
Revision 的相关性。

旧 Revision 的迟到结果不能直接污染新目标下的最终回答。Fast
在接受事件时应检查 Revision 和 Execution 是否仍有效。

### 6.3 取消与打断

取消至少分为四个层次：

1.  **逻辑取消：** 立即将任务标记为不再接受结果。
2.  **执行取消：** 通知 Agent Loop 尽快停止。
3.  **工具取消：** 尽可能终止正在运行的工具调用。
4.  **资源回收：** 释放 Sandbox、容器和 Runtime 资源。

工具调用不一定能够立即停止，因此必须先完成逻辑取消，防止迟到结果继续更新用户当前看到的状态，再尽可能完成执行取消和资源回收。

### 6.4 如何识别反馈并决定干预方式

先判断消息指向哪项工作，再判断用户改变了什么。查询、闲聊和独立请求无需分级。反馈的语义与紧急程度是两个独立维度，不能让模型只返回一个 Level 数字。

| 用户原话 | 语义 | 最迟何时处理 |
|---|---|---|
| “补充一下，生产库是 PostgreSQL” | supplement，保留计划 | 下一次推理或最终提交前 |
| “先查连接池，其他的放后面” | steer，重排计划 | 下一次工具启动前，丢弃未执行的旧计划 |
| “先别写文件，继续分析” | 限制写权限，保留目标 | 立即拦截可控的新写入，允许只读工作 |
| “改成分析部署架构” | revise，变更交付目标 | 确认目标后递增 revision，隔离旧结果 |

**路由顺序**

现有 `interaction-policy.mjs` 将“停一下”纳入取消匹配，离线回退也可能产生工具调用。迁移时应先收窄这两条路径。以下为目标行为。

1. 有明确绑定的控制按钮可直接执行。文本命令须完整匹配且目标唯一。区分停止播报、暂停执行和取消任务。“停一下”不默认永久取消。“不要停止测试”或引用“停止”不能触发关键词取消。
2. 自然语言由小模型结合原文、回复指向、待答问题和活动任务快照提议目标与语义。Runtime 结合当前执行步骤、即将发生的副作用和执行器能力确定干预时机。例如同一句“只看后端”，在只读分析时可重排计划，在准备写前端文件时应先拦住该写入。
3. 目标不唯一时请用户选择。目标明确但是否要改交付物不清楚时，保留原文给强模型判断或追问。疑似禁止某项副作用时，先临时挂起可定位的相关新操作，避免在等待判断时继续提交。不能靠模型自报置信度自动取消或放宽权限。
4. 需要严格保护的写入，在受控执行器收到相关用户输入时即暂缓提交，直到路由完成或明确放行。权限校验与启动动作在同一控制边界内完成。无法拦截的在途操作要单独报告。普通文本在识别前存在延迟，应始终提供绕过模型的暂停按钮。

## 7. Context Manager

Fast 和 Slow 不应共享任意可变的内存对象。建议由 Context Manager
管理不同层级的上下文：

  ------------------------------------------------------------------------------------------
  上下文                  内容                                       生命周期
  ----------------------- ------------------------------------------ -----------------------
  Conversation Context    对话历史、用户偏好、长期会话信息           Conversation

  Interaction Context     当前交互状态、打断状态、输出状态           Conversation / 实时

  Task Context            任务目标、约束、用户补充信息               Task

  Execution Context       当前执行的临时变量、工具结果和执行状态     Execution

  Shared Artifact         可供其他任务复用的报告、文件和结构化结果   按产物策略保留
  ------------------------------------------------------------------------------------------

建议使用 Context Version、Snapshot 和增量更新机制：

-   读取上下文时记录版本号。
-   更新时携带期望版本，避免并发覆盖。
-   重要任务节点创建 Snapshot，支持恢复和重放。
-   大型内容保存在 Artifact Store，不在事件和上下文对象中反复复制。

## 8. Fast 与 Slow 的 Task Protocol

### 8.1 Fast 到 Slow

  命令            含义
  --------------- --------------------
  `task.submit`   提交新任务
  `task.update`   更新任务信息或目标
  `task.pause`    暂停任务
  `task.resume`   恢复任务
  `task.cancel`   取消任务

### 8.2 Slow 到 Fast

  事件                         含义
  ---------------------------- --------------------
  `task.started`               任务已启动
  `task.progress`              任务进度更新
  `task.intermediate_result`   阶段性结果
  `task.waiting_user`          等待用户输入或决策
  `task.completed`             任务成功完成
  `task.failed`                任务执行失败

协议需要具备以下语义：

-   命令有唯一 ID，支持幂等提交。
-   Task Revision 明确表达用户目标版本。
-   Execution ID 隔离不同执行实例。
-   事件有序号，支持检测乱序和缺失。
-   取消命令优先级高于普通更新。
-   事件内容与产物内容分离。

### 8.3 模型交接与反馈回执

同一任务由一个执行上下文持有当前计划。委派时传递用户原文、相关历史引用、已确认的目标和约束、工作区、任务版本和最近进度。保留用户原话，避免小模型摘要成为强模型唯一输入。追问优先复用同一任务的证据和上下文，独立问题另开执行，不重置原计划。

每条反馈携带 `instruction_id`、目标、`task_revision`、递增的 `instruction_seq`、原文、语义和要求生效的边界。按 ID 去重。自管 Loop 在检查点消费 Inbox，记录连续应用到的序号。若推理期间收到影响计划的反馈，保留已有证据，重新规划后再发工具。提交结论前若仍有未处理的相关反馈，延后发布并触发复核。

| 回执 | 可向用户承诺的内容 |
|---|---|
| accepted | 已记录反馈 |
| delivered | 目标接口已接收，尚未确认应用 |
| applied | 执行器确认在指定步骤应用，附指令序号和调整内容 |
| rejected / unsupported / failed | 说明未应用的原因和当前仍在进行的操作 |

当前 `service.steerTask` 的 `recorded` 和 `recorded_acp` 只对应 accepted，`steer` 最多对应 delivered。重新派发成功也不能证明模型采用了反馈。没有应用回执时保留未确认状态，完成事件需结合最新约束复核。停止请求与确认停止同样分开记录。

例如用户要求“分析并修复并发问题”，强模型开始调查。用户随后说“先别改代码，继续分析”。Runtime 先限制受控写入，将原话送入原执行上下文。强模型保留调查结果，撤回未执行的改动计划，回传已应用的指令序号、当前步骤和证据。Fast 据此展示“已切换为只读分析”。若宿主只能投递消息，则显示“已转达只读要求，尚未确认停止写入”，并提供停止当前轮次的操作。

## 9. 关键时序

### 9.1 新任务执行

``` mermaid
sequenceDiagram
    participant U as User
    participant G as Gateway
    participant F as Fast Runtime
    participant B as Event Bus
    participant S as Slow Runtime
    participant D as DSH Agent Loop

    U->>G: 用户输入
    G->>F: user.message
    F->>F: 更新 Conversation 状态
    F->>U: 快速确认/交互反馈
    F->>B: task.submit
    B->>S: 分发任务
    S->>D: 启动 DSH 执行
    D-->>S: 生命周期事件
    S->>B: task.progress
    B->>F: task.progress
    F->>F: Interaction Policy 判断
    D-->>S: 最终结果
    S->>B: task.completed
    B->>F: task.completed
    F->>U: 交付结果
```

### 9.2 用户中途修改目标

``` mermaid
sequenceDiagram
    participant U as User
    participant F as Fast Runtime
    participant B as Event Bus
    participant S as Slow Runtime

    U->>F: 修改任务目标
    F->>F: task_revision + 1
    F->>F: 将旧执行结果标记为待校验
    F->>B: task.update (new revision)
    B->>S: 更新任务
    S->>S: 判断继续执行、重新规划或新建 Execution
    S->>B: 新 Revision 的执行事件
    B->>F: task.progress / task.completed
    F->>F: 校验 revision 与 execution
    F->>U: 反馈有效进展或结果
```

## 10. 可靠性与一致性设计

  风险                   处理方式
  ---------------------- -------------------------------------
  事件重复               `event_id` 幂等消费
  事件乱序               `sequence` 检测和排序
  事件丢失               Event Store、重放和补偿
  旧任务结果污染新目标   Revision / Execution 隔离
  Fast 被慢任务阻塞      事件循环与任务执行完全分离
  进度事件过频           合并、采样、降频
  Context 并发覆盖       Context Version、Snapshot、增量更新
  工具无法立即停止       逻辑取消与实际取消分离
  服务重启导致任务丢失   持久化 Task / Execution 状态
  多 Agent 重复回复      Fast 作为唯一用户输出出口

建议将重要状态变更先持久化，再进行异步分发，或采用 Outbox
等可靠事件发布模式，避免数据库状态与消息队列状态不一致。

## 11. 技术选型建议

以下是初始建议，最终应结合现有 DSH 技术栈、团队经验和部署环境验证。

  ------------------------------------------------------------------------------------------
  层次                    初步选型                说明
  ----------------------- ----------------------- ------------------------------------------
  实时连接                WebSocket               MVP 首选；语音阶段引入 WebRTC

  Gateway                 Go                      适合高并发连接和网络 I/O

  Event Bus               NATS JetStream / Redis  前者适合事件流和持久化消费，后者便于复用
                          Streams                 Redis 基础设施

  状态存储                PostgreSQL              Conversation、Task、Execution 等持久化状态

  热状态                  Redis                   在线状态、短期缓存和轻量协调

  Artifact Store          S3 兼容对象存储         报告、文件、图片和大型执行产物

  Fast Model              低延迟轻量模型          可选，用于语义识别和简短反馈

  Slow Model              DeepSeek / 多模型路由   复杂推理与任务执行

  Agent 执行              DeepSeek Harness        尽量复用现有 Agent Loop

  Sandbox                 远程容器 / 动态调度     隔离执行并支持资源回收
  ------------------------------------------------------------------------------------------

### 11.1 媒体流与业务事件分离

文字消息、任务控制和状态事件适合走 Gateway 与 Event
Bus。音频、视频和屏幕帧具有高吞吐、低延迟和时序要求，应使用独立媒体通道或媒体基础设施。

媒体通道只传输媒体数据及必要的时间戳、流标识和引用；普通事件通道传输开始、结束、识别结果、控制信号和媒体引用。

## 12. MVP 实施路线

### 阶段一：异步 Runtime

目标：先实现非阻塞的实时交互与异步任务执行。

范围：

-   Realtime Gateway（WebSocket）。
-   Fast Event Loop。
-   Interaction Policy。
-   Slow Task Orchestrator。
-   DSH Adapter。
-   DSH 任务异步执行。
-   Task 状态和进度事件回传。
-   最终结果统一由 Fast 输出。

验收重点：Slow 执行期间，Fast 仍能接收用户消息并及时响应。

### 阶段二：持续交互

范围：

-   Conversation State Machine。
-   连续输入与增量上下文。
-   Task Revision。
-   Task Update / Cancel / Pause / Resume。
-   一个 Conversation 多 Task 并发。
-   Context Manager。
-   旧 Revision 结果隔离。

验收重点：用户能够在任务执行过程中修改目标，系统不会将旧结果误当作新目标的结果。

### 阶段三：可靠性与资源管理

范围：

-   Event Store 与事件重放。
-   断线恢复。
-   Task / Execution 持久化。
-   Runtime 调度与恢复。
-   Sandbox 动态分配和回收。
-   租户与用户级资源隔离。
-   失败重试和超时治理。

验收重点：服务重启或客户端断线后，任务状态可恢复，事件不会导致重复交付或状态污染。

### 阶段四：实时多模态

范围：

-   ASR / TTS。
-   WebRTC。
-   音视频时间同步。
-   用户语音打断检测。
-   实时屏幕或摄像头输入。
-   多模态上下文管理。

验收重点：用户可以连续说话、打断系统、共享屏幕，并与后台任务自然协作。

### 12.1 已有 Fast + Slow 版本的增量实施与验收

1. 先将工具和耗时推理移出会话 handler，接入 Execution 登记与完成事件。用阻塞 60 秒的模拟工具验证状态查询、暂停和新对话均能在工具释放前处理，迟到结果只归属原执行。
2. 收窄 Fast 输出协议和工具权限，接入强模型单次推理与 DSH 委派。测试小模型试图直接输出技术答案、越权调用工具、超时、重复委派时，均不会绕过校验或重复启动工作。
3. 增加反馈 Inbox、回执和 DSH 能力映射。覆盖多任务指代、否定句、写入前插话、推理中改方向、宿主仅记录、取消失败和旧版本迟到。分别测量接收、投递、应用延迟，不能用首条确认代替生效时间。
4. 按需要增加自管 Agent Loop。先验证宿主缺少哪些检查点，再决定哪些工作值得由本地 Loop 承担。

## 13. 关键架构决策与边界

1.  Fast Runtime 是 Conversation 级的 Event Driven Runtime，不是完整
    Agent。
2.  Slow Runtime 是 Task 级的 Task Driven Runtime，继续复用 DSH Agent
    Loop。
3.  Fast 是唯一面向用户的输出出口，Slow 只产生结构化事件和产物。
4.  Conversation、Task、Execution 必须独立建模。
5.  Task Revision 与 Execution ID 必须分离。
6.  任务取消先进行逻辑取消，再尽力停止实际执行和回收资源。
7.  Fast 与 Slow 不共享任意可变内存对象，通过 Context Manager
    和版本机制协作。
8.  大型内容放在 Artifact Store，事件只携带引用。
9.  媒体流与普通业务事件分离。
10. MVP
    优先实现文字交互下的异步任务闭环，不应一开始就引入完整实时多模态复杂度。

## 14. 后续需要进一步细化的问题

建议后续围绕以下主题进入详细设计：

-   Fast Runtime 的状态机、Actor 模型和并发隔离方式。
-   Event Dispatcher 的优先级调度、背压和事件合并机制。
-   Task Orchestrator 的调度模型与任务生命周期。
-   DSH Adapter 的具体接入点，以及 Agent Loop 生命周期钩子如何实现。
-   Task Update 对正在执行的 Agent Loop 如何生效。
-   工具调用取消、超时和 Sandbox 回收的具体协议。
-   Event Store、Outbox、幂等消费和事件重放的实现细节。
-   Conversation Context 与 DSH Session / Memory 的映射关系。
-   多租户资源配额、并发限制和调度策略。

------------------------------------------------------------------------

## 附录：建议的 MVP 核心对象关系

``` text
User
 |
 +-- Conversation
       |
       +-- Fast Runtime
       |     +-- Event Dispatcher
       |     +-- State Machine
       |     +-- Interaction Policy
       |     +-- Response Dispatcher
       |
       +-- Task 1
       |     +-- Execution 1
       |     +-- Execution 2
       |
       +-- Task 2
             +-- Execution 3

Task / Execution 状态与事件
       |
       +-- Event Bus
       +-- Event Store
       +-- Context Manager
       +-- Artifact Store

Execution
       |
       +-- DSH Adapter
             +-- DSH Agent Loop
             +-- Skills / Plugins / Tools
             +-- Sandbox / Sub-Agent
```

**方案核心：以 Conversation 为交互边界，以 Task 为工作边界，以 Execution
为运行边界；Fast 负责实时交互和协调，Slow
负责复杂执行，双方通过可靠的异步事件协议协作。**
