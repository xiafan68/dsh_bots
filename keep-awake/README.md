# keep-awake

方案 1：常驻电源请求，让 Windows 在息屏后不进入 Modern Standby（S0ix），从而不冻结本会话里的 DSH、Agents Anywhere connector 等后台进程。

- 只阻止**系统睡眠**（`ES_SYSTEM_REQUIRED`），不阻止显示器关闭；屏幕仍会按 5 分钟黑屏。
- 挡不住合盖、按电源键、手动「睡眠」；也挡不住 `powercfg /hibernate` 之类的主动操作。
- 进程退出（注销/被杀/关机）即释放请求。

## 用法

在 `D:\codes\dsh-bots\keep-awake` 下执行：

```powershell
# 启动（立刻生效，幂等）
powershell -NoProfile -ExecutionPolicy Bypass -File .\keepawake.ps1 -Action start

# 查看状态（pid / 启动时间 / 心跳 / 自启动是否装好）
powershell -NoProfile -ExecutionPolicy Bypass -File .\keepawake.ps1 -Action status

# 安装登录自启（计划任务；失败时退回 HKCU Run），并立刻启动
powershell -NoProfile -ExecutionPolicy Bypass -File .\keepawake.ps1 -Action install

# 停止并释放请求
powershell -NoProfile -ExecutionPolicy Bypass -File .\keepawake.ps1 -Action stop

# 卸载自启（同时停止）
powershell -NoProfile -ExecutionPolicy Bypass -File .\keepawake.ps1 -Action uninstall
```

`install` 会注册名为 `DSH Keep Awake` 的登录计划任务（当前用户、交互式、无限时长、电池供电也运行）。若当前权限不允许注册计划任务，会退回到 `HKCU\...\Run` 的 `DSH-KeepAwake` 值。

## 验证

1. `status` 显示 `RUNNING`，`started` 时间正确，日志有 `worker started pid=... flags=0x80000001`。
2. 管理员窗口执行 `powercfg /requests`，应能看到一个 `SYSTEM` 请求，进程是本脚本拉起的 `powershell.exe`（或 `pwsh.exe`）。
3. 实际验证：保持脚本运行，息屏后等 6 分钟以上，系统日志里不应再出现新的 Kernel-Power 506（进入现代待机）；`Get-WinEvent -FilterHashtable @{LogName='System'; Id=506} -MaxEvents 3` 的最新时间应早于 worker 启动时间。

## 注意

- 这是「整机不睡」：功耗和发热会上升，Windows 的空闲维护（更新、磁盘优化）会被推迟到真正空闲/重启时。台式机可接受；笔记本长期开着要注意电量。
- 如果你希望只在特定时段保活，可以在计划任务里加触发器/条件，或改成按需 `start` / `stop`。
- 状态与日志写在脚本目录的 `.state/`、`logs/` 下，已加入 `.gitignore`。
- 该脚本独立于 DSH 插件运行；插件升级/重装不会影响它，但移动本目录后需要重新 `install`。