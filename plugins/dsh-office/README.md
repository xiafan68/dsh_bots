# DSH Office 实验插件

Windows 桌面版 Microsoft Office 和 Python 3.10+，需要 pywin32。用 `py -3 -c "import win32com.client"` 验证环境。工具写入已打开的文档，保存由用户决定。默认不启用，不会自动搜索磁盘或打开文件。

## 接入 DSH

在装有 dsh-bots 的 DSH 测试配置中加入本地插件条目。路径、会话编号和文档完整路径换成实际值。使用同一 Windows 用户、同一权限级别运行 DSH 和 Office。提前打开文档并选中目标，插件在指定 Agent 挂载时绑定一次。先用文档副本。

```yaml
- insert:
    - id: dsh-office
      name: 'D:/codes/dsh_bots/plugins/dsh-office/index.mjs'
      config:
        sessionId: 'rt-替换为指定的私聊会话编号'
        kind: Word
        document: 'D:\Samples\test.docx'
        officeOnly: true
```

`document` 必须匹配 Office 报告的 FullName，含大小写和分隔符。默认用 `py -3`，也可通过 `python` 设置受信任的解释器绝对路径。专用会话建议启用 `officeOnly`，它在此 Agent 范围屏蔽继承的宿主工具，仍保留 Bot 内部能力和 DSH 的审批管线。其他会话不受影响。若当前尚未创建会话，先打开 Realtime Bot 私聊，获得编号后再加载配置。多个 Office 实例并存时，COM 返回的实例不一定是前台窗口，文档不符就拒绝绑定。

也可以由受信任的宿主插件调用 `await bindOffice(agent, {sessionId, kind, document, officeOnly:true})`，返回注销函数。切换目标前先注销，再由用户选中并重新绑定。配置方式可重载插件。路径和会话均由宿主确定，模型只提交 `office_python({code})`。

## 能做什么

| kind | 绑定对象 | 可用示例 |
| --- | --- | --- |
| Word | 正文中的非空选区，最多 4096 个字符 | `selection.Font.Bold = True; selection.Font.Size = 18`、`selection.Font.Color = 255`、`selection.Text = "新标题"` |
| Excel | 单一连续区域，最多 1000 格 | `selection.NumberFormat = "0.00"`、`selection.Font.Bold = True`、`selection.Value2 = 42` |
| PowerPoint | 当前幻灯片的一个形状 | `selection.Left = 120`、`selection.TextFrame.TextRange.Font.Size = 24` |

Worker 常驻，逐条解析 Python AST，最多六条受限属性赋值。只允许白名单属性和常量。没有 `eval`、`exec`、任意方法、文件路径或脚本执行。文字和值的替换必须单独提交，Excel 写值只允许一个无公式、未合并的单元格。替换内容后需要重新绑定。格式和位置修改可连续执行。未授权读取整篇文档，模型不能直接看到选区正文。

每次执行前比较文档、选区标识和受支持的内容及格式。变化时拒绝旧调用。写后回读已修改属性，返回 `verified`、`unchanged` 或错误。回执不代表磁盘已保存或屏幕已完成重绘。多属性写入没有事务保证，COM 失败或中断可能已经部分生效，请先核实再重新绑定。涉及多种混排格式、合并区域、修订、自动缩放和协作冲突时需要人工核对。首版没有通用撤销、全文排版、自动切换目标或任意 Python 执行。

## 批量排版

设置 `layout: true` 后改用 `office_layout`。可再设 `dedicated: true`，将专用会话的工具限制为相应的 Office 工具及必要的回复、推理强度与等待能力。Word 选中 2～80 个完整正文段落，例如传 `{"headings":[2,4],"spaceAfter":8}`。Excel 选中含表头的连续区域，例如传 `{"accent":"#184766","stripe":"#EAF3F8"}`。PowerPoint 选中 2～20 个未旋转的文本框，例如传 `{"left":72,"top":60,"gap":18}`。可加 `preview:true` 只做预检。应用后需重绑。

需要多轮微调时，宿主可在绑定时另设 `continuous: true`。仅在原选区的写入及版面检查都通过后，插件才保留本次设置供下轮使用。后续只传变化的字段，插件合并已应用的参数并跳过未变化的属性。预检不改变已应用的设置。修改选区、改动受检查的内容或格式、写入异常或版面检查未通过时，需重新绑定。连续模式只限本次会话绑定，不能撤销任意历史操作。

工具核对写入的属性，并用 Office 自身的分页、单元格显示文本和文本框边界检查常见版面问题。返回 `review` 表示已写入但需要复核，问题在 `visual.issues`，不要自动重试。只在测试样本上另做图片验收，日常使用不截图。详情见[实时工具手册](../../docs/live-plugins.md)。

## 测试

在仓库根目录运行 `node --test tests/office.test.mjs` 和 `py -3 -B tests/office_worker_test.py`。真实 DSH 测试会调用计费模型并在本机创建临时 Office 文档，需单独启动，见 [测试说明与结果](../../docs/office-realtime-bench.md)。
