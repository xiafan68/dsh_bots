# DSH 选区助手

在本机 WPS 或 Microsoft Office 里选中内容，按 **Ctrl + Alt + 空格** 唤起浮条。核对上方的应用、文档名和范围，再输入指令，按回车发送。快捷键被占用时可以点击浮标。选区只在本机核对，送给模型的是指令、工具定义和操作回执。不要在指令里包含不想交给模型的数据。文档由你自行保存。

- 点左侧圆标折叠或展开，拖动圆标调整位置。右键打开菜单，也可点省略号或上方的文档名。默认选择 WPS 文字。
- 文字模式支持加粗、字号、颜色、用指定新文字替换或删除普通正文选区。不会把原文自动发给模型做润色。删除不支持跨表格、域、内嵌对象、修订状态及最后的文末标记。
- 表格支持数字格式、字体和单格值。演示支持整个文本框的位置、尺寸、文字和字号。批量排版要在菜单中显式开启，支持多段简报、连续表格或多个文本框。
- 处理中可以继续发送更正。点击停止按钮或按 Esc 停止当前任务，已完成的修改保留。空闲时 Esc 收起。右键菜单可退出。
- 如果选区变动、文档只读、跨进程映射失败或存在歧义，先核对文档。多开同一套件可能只返回先启动的进程。请在目标应用激活正确的文档，并核对浮条上显示的文件名。确认不了目标时不要发送。
- 使用独立的 DSH 本机会话，默认使用 aliyun / deepseek-v4.1-flash-1214，low。切换文档或批量排版模式会重新建立上下文。普通 DSH 聊天不自动获得选区权限。

## 启动和验证

Windows 开发机需要本地 DSH、Python 3、pywin32 和可用的模型提供方配置。运行 `scripts/install-office-float.ps1 -Launch` 创建桌面快捷方式。Qt 依赖安装在 DSH 用户目录的 `office-float/ui-runtime`，不修改项目或系统 Python 依赖。入口指向本仓库，移动仓库后需要重建快捷方式。正常会话位于 `~/.dsh/office-float/sessions`。退出浮窗会关闭自己的 DSH 伴随进程。

```powershell
./scripts/office-float.ps1 -TestRun
$env:DSH_FLOAT_TEST_APPS='flow'
./scripts/office-float.ps1 -TestRun
$env:DSH_FLOAT_TEST_APPS='1,2,4,5'
./scripts/office-float.ps1 -TestRun
Remove-Item Env:DSH_FLOAT_TEST_APPS
```

测试在真实应用中新建临时文档，通过 Qt 输入控件发送给 DSH 并检查 COM 对象。最后关闭本次创建的临时文档，不保存。测试可能短暂切换前台窗口。每次独立输出到 `tmp/float-<编号>`，不复用日常会话。
