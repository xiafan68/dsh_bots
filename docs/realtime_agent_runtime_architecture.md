# 基于 DeepSeek Harness 的 Realtime Agent Runtime 架构方案

**版本：** V1.0\
**日期：** 2026-12-18\
**状态：** 架构方案草案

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
    -   对"你好""继续""停止"等明确指令，优先使用确定性规则，避免每次事件都调用模型。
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
    的一次具体执行。任务目标发生变化后，可能产生新的 Execution。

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
  `task_id`        所属任务
  `runtime_type`   执行运行时类型
  `status`         执行状态
  `sandbox_id`     关联 Sandbox，可选

Task 不应永久绑定一个 DSH Runtime
实例。执行实例可以根据资源策略被调度、恢复或迁移。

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
    -   简单问题可由 Fast 直接回答。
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
