# DSH 实时工具插件与批量排版

2026-12-29 · Windows 原型 · 在隔离的 DSH Web 配置中验证

2026-12-30 更新了[真实应用多轮验收](live-real.md)，包含 Capcity 原项目、原生文件对话框、项目副本和 Office。下方早期测试页数据单独保留。

## 选区内的复杂排版

在 [Office 插件配置](../plugins/dsh-office/README.md)中加上 `layout: true`，选区会绑定到 `office_layout`。常规单属性编辑继续使用默认的 `office_python`。两种模式各自只暴露一个工具。排版模式先读取结构，检查选区、颜色、坐标与整批参数，再写入并逐项核对。传 `preview: true` 时只做可行性检查，返回对象和属性数量，不写入，也不产生视觉预览。

| 应用 | 支持的批量排版 | 请求参数示例 |
| --- | --- | --- |
| Word | 选中 2～80 个完整正文段落。首段为居中标题，按从 1 开始的段号指定小标题，其余为正文。统一字号、颜色、段后距和标题与下段同页设置 | `{"titleSize":22,"headingSize":16,"bodySize":11,"headings":[2,4],"spaceAfter":8,"accent":"#184766"}` |
| Excel | 选中含表头、无合并单元格的连续区域，最多 100 行及 1000 格。深底白字表头、隔行底色和对比度检查 | `{"accent":"#184766","stripe":"#EAF3F8"}` |
| PowerPoint | 选中 2～20 个未旋转文本框。按原上下顺序对齐左边缘，设置起点和垂直净间距，拒绝越界和碰撞未选对象 | `{"left":72,"top":60,"gap":18}` |

操作会覆盖所选对象的对应格式，不能保留段内局部强调、表格原有配色等混合属性。写入不是原子事务，发生 COM 异常时只尝试还原仍与本次写入相符的标量，需核实结果并重新绑定。默认模式下成功应用排版后也应重新绑定。使用文档副本测试。当前范围不包括整本书的跨页编排、幻灯片自动设计或像素级验证。安全检查针对预先读取的属性，无法排除检查后发生的并发修改。

### 连续微调

在宿主绑定时同时设置 `layout: true` 和 `continuous: true`。例如先应用上表的 Word 参数，再预检 `{"preview":true,"spaceAfter":14}`，最后应用 `{"titleSize":26}`。第三次调用只修改大标题字号，段后距保留 8 磅。工具回执中的 `written` 记录实际写入的属性数量，`rebind` 表示是否需要重新绑定。预检不进入已应用的设置。恢复第一版时由主模型参考真实回执决定参数，插件不根据用户原话匹配操作。

已核验的设置仅在当前绑定有效。插件会比对选区快照，范围包含 Word 段落内容与受控格式、Excel 地址与公式数据及部分行级格式、PPT 对象标识、文字及几何信息。切换目标、受控属性冲突、回读或版面检查失败时，不再沿用旧绑定。对单元格混合格式、并发编辑和任何未纳入快照的属性仍需人工确认。

### 写入后的检查

工具先回读格式，再检查 Office 的版面数据。Word 检查标题跨页或与紧随段落分离，Excel 检查数字是否显示成一串井号，PowerPoint 检查文字是否溢出文本框。发现问题或无法取得版面数据时，返回 `review`、`retry:false` 和 `visual.issues`。内容已经修改，不能直接重放。检查范围不包含任意文字截断、打印机差异、复杂图形遮挡或全篇审美。生产插件不会截图或导出文档。

## 其余插件

每个入口可单独启用。配置只由本地宿主提供，模型不能改变绑定、程序路径、网页地址或窗口句柄。各自使用独立私聊时可以设 `dedicated: true`，让原生实时循环只展示专用工具和必要的回复、推理强度、等待能力。多个插件共用会话时省略 dedicated，避免权限交集为空。无会话编号时不注册。

| 入口 | 宿主配置项 | 实际支持范围 |
| --- | --- | --- |
| [dsh-editor](../plugins/dsh-editor/index.mjs) | `file` 指向单一普通 UTF-8 文件，最多 2 MB | 唯一匹配预览、精确替换和单步撤销。写前检查旧内容和文件标识，保留 BOM 与常规换行。不能管理编辑器未保存缓冲区，文件替换与外部写入仍有竞态 |
| [dsh-terminal](../plugins/dsh-terminal/index.mjs) | `commands` 以名称映射到固定的 `file`、`args`、`cwd` 和说明 | 只运行配置的程序，接入 DSH Jobs 的输出和完成事件。固定程序以宿主权限运行，需自行确保命令及工作目录可信。仅直接子进程支持终止 |
| [dsh-desktop](../plugins/dsh-desktop/index.mjs) | `pid` 和 `hwnd` 分别是进程编号与标准 Edit 控件句柄 | 单一非密码、非只读 Windows Edit 控件的唯一文本替换与回读。不会模拟全局键盘。不能控制任意桌面软件 |
| [dsh-browser-use](../plugins/dsh-browser-use/index.mjs) | `url` 和 `targets`，每项指定 `selector`、`op`、可选 `verify` 和 `identity` | 独立 Chrome 页面的 read、fill、click。点击以指定标志从不可见变为可见作为验证，未配置或标志原先可见时仅报告提交。导航后需重绑。仅预先配置允许点击的目标 |
| [dsh-aif](../plugins/dsh-aif/index.mjs) | `url` 和 `targets`，每项指定 `state`，写入另指定 `action`、`param` 或 `expected` | 在独立 Chrome 中调用兼容模式 Page AI SDK，遵守页面授权，禁止 high 风险动作，按状态值核实。安全连接页面仍使用原 DSH Browser 授权通道，不复用原浏览器登录态 |

网页插件使用 Python 3.11+、Playwright 和已安装的 Chrome。默认打开插件自己的窗口，测试用 `headless: true`。只接受 HTTPS 或回环 HTTP。桌面与 Office 插件需安装 pywin32。可用 `python` 指定受信任的解释器。文本与终端插件只依赖 Node 和 DSH 宿主。

### 安全 AIF 页面上的标注

宿主可以从 `dsh-aif` 导入 `bindItems(agent,{sessionId,dedicated:true,adapter,description},observe)`。页面通过 DSH Browser 完成授权。宿主适配器提供 `list(signal)` 返回含唯一字符串 ID 的业务记录、`locate(ids,signal)` 返回同序的 `{id,visible,rect:{x,y,w,h}}` 视口比例坐标、`guide(steps,signal)` 绘制椭圆或清除、`verify(ids,signal)` 独立检查画面。可选的 `detail(rowOrNull,signal)` 和 `scroll(pixels,signal)` 分别用于详情和受控滚动。Capcity 适配器位于 [真实场景用例](../tests/real-fixtures.mjs)，依赖受控浏览器提供坐标和像素核验，安装插件不会自动接管普通浏览器。

主模型调用 `page_items` 读取列表和选择 ID。最多读取 200 条、圈选 12 项。重复 ID、离屏坐标、选中记录变动均拒绝绘制。工具滚动后重新定位。用户自行滚动或重载页面时不保证圈选保留。无可信画面回读时不会报告绘制成功。网页的 `click` 可用 `when` 配置控件必须匹配的 CSS 状态，避免重复触发开关。

## 接入示例

在测试 profile 的补丁中添加所需条目。下例只绑定编辑器。宿主插件也可调用各模块的 `await bind(agent, config)`，结束时调用返回的注销函数。绑定失败要检查日志，不要假定其他工具也已禁用。

```yaml
- insert:
    - id: dsh-editor
      name: 'D:/codes/dsh_bots/plugins/dsh-editor/index.mjs'
      config:
        sessionId: 'rt-实际私聊编号'
        file: 'D:/Samples/draft.txt'
        dedicated: true
```

下列示例是另外三个入口各自的配置片段。替换路径和目标并另加 sessionId。AIF 的 action 和 state 必须由目标页面实际声明。页面中的授权机制仍然生效。

```yaml
# dsh-terminal
commands:
  version:
    file: 'C:/Program Files/nodejs/node.exe'
    cwd: 'D:/Samples'
    args: ['--version']
    description: '显示 Node 版本'
---
# dsh-browser-use
url: 'https://example.org/search'
targets:
  search: {selector: '#search', op: fill, identity: data-key, description: '填写搜索框'}
---
# dsh-aif
url: 'https://example.org/report'
targets:
  period: {action: setPeriod, param: period, state: period, description: '周期 7d 或 30d'}
```

从仓库运行 `npm run pack:live` 可在 `out/live-plugins` 生成六个独立 tgz。需配合本仓库支持 `hostTools.restrictTo` 的 Realtime Bot 版本使用。Python、Office 和 Chrome 需另行安装。安装包默认配置为空，按同名条目补充绑定参数即可。测试直接注册工作区源码，另行解包校验入口导入，未在日常配置安装。

### 同一会话组合多个插件

宿主在接收消息前绑定整组工具，成功后只设置一次允许列表。下例使用已安装的独立包。配置中的文件路径和网页地址均由宿主提供。多个插件共享会话上下文，各自管理目标和生命周期，模型负责选择工具和传递数据。

```js
import {bindGroup} from '@dsh-external/dsh-editor/kit'
import * as editor from '@dsh-external/dsh-editor'
import * as browser from '@dsh-external/dsh-browser-use'

const dispose = await bindGroup(agent, agent.session.id, [
  [editor, {file}],
  [browser, {url, targets: {
    ticket: {selector:'#ticket', identity:'data-key', op:'read', description:'读取工单号'},
    search: {selector:'#search', identity:'data-key', op:'fill', description:'填写搜索框'}
  }}]
])
// 会话关闭时调用 dispose()
```

默认只接受原 DOM 节点。配置 `identity` 后，原节点脱离页面时，插件可在原文档和原 URL 下重新定位。要求选择器唯一，指定的 `id` 或 `data-*` 值非空且未变，标签、类型、名称、角色和 aria-label 一致。控件重建会在回执中标记 `rebound`。不会重放点击或输入。属性匹配依赖页面提供稳定标识，不能防御故意伪造同一标识的站点。

## 多轮 DSH 回放

2026-12-30 在独立 DSH Web 配置中，使用 aliyun / deepseek-v4.1-flash-1214 发出 85 条消息，其中 2 条是同一轮内的插话。共 83 轮，80 轮通过操作或状态验收，77 轮同时正常完成回复。[逐轮记录与汇总](live-dialog-results.json)保留中途版本、失败、复测和实际工具顺序。这些样本用于找问题，不能据此估计线上成功率。

| 回放 | 初始推理强度 | 操作或状态验收 | 同时完成回复 |
| --- | --- | ---: | ---: |
| 第一组，分别启动 Office 与其他工具 | low | 34/34 | 33/34 |
| 第二组，完整回放 | low | 35/35 | 34/35 |
| 第三组，浏览器与文本编辑 | medium | 4/7 | 4/7 |
| 第四组，加入有限重试后复测 | medium | 7/7 | 6/7 |

通过状态验收的 55 个写入轮次中，消息到最后一个必要效果回读的中位数为 1.32 秒。Office 的 24 轮全部通过，包括每个应用两次四轮连续微调。两次插话分别在首条消息后 154 和 160 毫秒发出，均在同一轮只写入了修正值。读工单、写文件、再填网页的四次耗时为 7.63、6.56、4.32 和 7.55 秒。这里不含应用启动、屏幕绘制或测试导图。

六个未通过的轮次均在跨插件对话中。三次已更新目标但模型回复失败，其中首次由回看记录发现并修正原判定。另一次模型失败发生在写入之前，连带后续两个依赖此文件状态的轮次未通过。第四组的写入结果均正确，但撤销后模型回复失败。没有证据表明提高推理强度可以稳定消除错误。故障注入测试覆盖重试、插话和禁止重放，真实回放没有强制注入网络故障。

运行 `./scripts/bench-office.ps1 -Profile <独立测试配置名> -App dialog`。也可用 `dialog-layout`、`dialog-tools`、`dialog-mixed` 或 `interrupt` 单独运行。每个场景只创建一次会话、绑定一次工具。常规消息在上一轮结束后发送，插话用 DSH 的 `steer` 在原轮次未结束时发送。测试使用随机工单号、状态值和修正值，并独立检查文件、控件、页面事件、终端执行次数或 Office 属性。

测试用例中的预期操作仅用于事后验收。运行时不根据这些预期切换工具或代替模型作答。专用会话不走任务板文本快捷入口，保留原有显式停止和排队语义。没有写入的预检、查询和追问单独统计，不按 0 毫秒计入写入耗时。模型出现错误时即使工具已成功执行，整轮也记作失败。

专用会话允许一次有限的模型请求重试。只有提供方的普通重试策略允许、本轮没有提交工具或发出阶段回复、模型尚未产生内容，且等待不超过提供方上限及 2 秒时，才会对部分连接或服务端错误重试。用户插话、取消、半截工具参数以及已提交的动作都会阻止重试。已完成的操作有回执，即使后续模型回复失败也不自动重放。

## 单轮基准与早期联动测试

通过独立 DSH Web 测试配置的 `sessionController.prompt` 发消息，使用原生 Agent Loop 和真实的 aliyun / deepseek-v4.1-flash-1214 模型，初始强度 low。一次完整回放中 11 条消息全部完成。随后开启 Office 专用工具限制并单独复测三项。下表取各场景最近一次结果，[逐项记录](live-plugins-results.json)保留调用、回答和独立验收详情。单次样本只用于功能和延迟诊断。

| 场景 | 发消息到结果核验 | 最后一次工具耗时 | 发消息到对话结束 | 独立验收 |
| --- | ---: | ---: | ---: | --- |
| Word 五段简报 | 3327 ms | 746 ms | 4376 ms | 层级、颜色、段距、内容和选区外段落，整页渲染 |
| Excel 四行报表 | 1229 ms | 323 ms | 2084 ms | 12 格、数字格式、隔行色、选区外公式和表格窗口图 |
| PPT 三框对齐 | 1741 ms | 680 ms | 2608 ms | 文字、尺寸、位置、未选框和整页导出 |
| 文本替换 | 814 ms | 12 ms | 3017 ms | 逐字检查 CRLF 及其余内容 |
| 终端检查 | 969 ms | 121 ms | 1770 ms | 测试程序仅执行一次，报告 3 项通过 |
| 桌面文本框 | 1409 ms | 6 ms | 2261 ms | 隐藏的原生 Edit 控件已更新，另一控件未变 |
| 浏览器填表 | 845 ms | 53 ms | 1991 ms | 本地无头 Chrome 收到一次输入事件 |
| AIF 切换周期 | 1054 ms | 16 ms | 2763 ms | 真实 Page AI SDK，周期 30d → 7d，事件一次 |
| 联动 1 · 刷新 | 788 ms | 76 ms | 1366 ms | 只刷新一次，重建两个节点，文件未变 |
| 联动 2 · 跨应用更新 | 3705 ms | 49 ms | 4756 ms | 工单号由测试页随机生成。文件于 2655 ms 写入，搜索框内容一致，两个控件均已重新定位 |
| 联动 3 · 只撤销文件 | 669 ms | 15 ms | 1399 ms | 文件逐字恢复，网页无额外输入事件 |

计时从 DSH 接收调用前开始，到工具完成回读为止。终端计到测试子进程记录结果。没有模拟鼠标点击，也没有测显示器首帧。Excel 和 Word 使用临时文档，网页和 AIF 在本地测试页运行。模型回复与结果都要通过验收，另查实际工具回执与保留内容。首次准备耗时单列为 `setupMs`。Office 的 `appliedMs` 是属性写入并回读的时间，`ms` 还计入版面检查，导图和独立验收另计 `auditMs`。

完整回放中 Word 先查询了项目信息，约 5.08 秒才完成版面检查。新增专用模式后重新测量三项，检查阶段仍然开启。联动第二步在较早一轮中耗时 8.00 秒，包含两次未执行的工具调用和一次预览。精简专用提示后，本轮仅执行读网页、修改文件、填写网页三次操作。这些差异也受模型与网络波动影响。调试中曾发生网页已刷新但模型回复失败的情况，因此会话结束状态和目标更新分开核验。

## 复测

```powershell
./scripts/bench-office.ps1 -Profile <独立测试配置名> -App live
# 可选单独复测 -App layout、-App plugins 或 -App mixed
node --test tests/live-plugins.test.mjs tests/office.test.mjs tests/realtime.test.mjs
py -3 -B tests/office_worker_test.py
py -3 -B tests/browser_targets_test.py
```

测试会产生模型请求。独立配置不要重复装载 Bots 和本组插件。每次看到 measurements.jsonl 写入 done 后关闭测试宿主。AIF 测试默认读取相邻仓库 `../aif/packages/page-ai-sdk/src/index.js`，可设置 `DSH_PAGE_AI_SDK` 指向本地 SDK。渲染测试另需 Pillow，使用 Word 的 EMF、Excel 测试窗口的表格区域和 PPT 导出图。测量使用独立临时目标。若要覆盖外部 Coding Harness 联合用例，将 `DSH_CODING_HARNESS` 设为含 dist 和 tests 的插件源码目录，并使用支持 TypeScript 的 Node 运行测试。本机 Node 22 使用 `node --experimental-transform-types --test`。
