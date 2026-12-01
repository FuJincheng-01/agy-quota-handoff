# Antigravity 额度续跑

Windows 上的 Antigravity 桌面插件。它在额度偏低时通过已打开的 Cockpit Tools 轮换本机已登录的账号，并在桌面端恢复后检查原会话是否产生新的模型输出。

Cockpit Tools 已内置按阈值自动切号。如果只需要切号，可以直接使用它的内置功能。使用本插件调度时，在 Cockpit Tools 里关闭 Antigravity 内置自动切号。插件检测到内置切号开启时会暂停自己的调度。 [Cockpit Tools 发布记录](https://github.com/jlcodes99/cockpit-tools/releases)

## 安装

使用 Windows、Node.js 24+、PowerShell 7 和 Antigravity 桌面版。首版针对 Antigravity **2.36.0** 和 Cockpit Tools **1.5.0** 开发，依赖这两个版本的本地接口和会话格式。先打开过 Antigravity，并在 Cockpit Tools 中启用插件联动的 WebSocket 服务、准备至少两个可用账号。

从 [GitHub Releases](https://github.com/FuJincheng-01/agy-quota-handoff/releases) 下载并解压发行包。在解压目录运行：

```powershell
pwsh -NoProfile -File ./Install.ps1
```

安装程序会把插件放入 `%USERPROFILE%\.gemini\config\plugins\agy-quota-handoff`，并启用它的后台进程。在 Antigravity 的「自定义 → 已安装」中可管理插件。将插件目录内 `sidecars/handoff/settings.json` 的 `enabled` 改为 `false` 也可暂停监测。 [Antigravity 插件与 Sidecar 文档](https://antigravity.google/docs/sidecars/)

## 默认调度与续跑

| 条件 | 默认值 |
| --- | --- |
| 额度组 | Gemini，包含 Neon。使用 Claude/GPT 可将 `group` 改为 `3p` |
| 检查间隔 | 30 秒 |
| 切换条件 | 五小时额度 ≤ 15%，或周额度 ≤ 5% |
| 候选条件 | 五小时额度 ≥ 30%，周额度 ≥ 10%，额度数据有效且近期确认 |
| 排序 | 最久未轮到的合格账号优先，成功发起切换后至少冷却 10 分钟 |

切号会重新打开 Antigravity。桌面版会尝试恢复此前正在运行的会话，插件随后核对桌面端账号和原会话中的新模型输出。若原会话已空闲，并出现可识别的额度失败，插件会尝试向该会话发一次续跑消息。续跑消息提醒代理检查仍在运行的命令与已完成的步骤。额度可能在两次检查间降到零，重启也可能中止进程中的工具调用。可用额度仍取决于各账号的配额和恢复时间。 [Antigravity 自动恢复说明](https://antigravity.google/docs/changelog?version=2.35.1)

## 查看结果

后台日志与状态位于 `%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-quota-handoff\handoff\` 的 `logs/sidecar.log` 和 `data/state.json`。日志默认不记录账号凭据或对话内容。状态文件包含用于跨重启核对的本地账号标识和会话 ID，请留在本机。

- `monitoring` 表示后台在监测额度。
- `paused_cockpit_auto_switch_on` 表示 Cockpit Tools 的内置切号已开启。
- `waiting_for_account_quota` 表示暂时没有满足要求的候选账号。
- `switch_verified` 表示桌面端已确认使用新账号。
- `continued` 或 `resumed` 表示在原会话观察到了新模型输出。其余会话结果表示输出尚未确认或检测到新的用户回合。

## 测试

```powershell
node --disable-warning=ExperimentalWarning --test
```

首版实机检查验证了 Sidecar 启动、桌面端额度、Cockpit Tools 账号与额度接口，以及原会话的进度数据格式。隔离环境模拟了低额度触发、Cockpit 切号、新账号确认和原会话的新输出。真实低额度下的切号与续跑仍待验证。

本项目采用 MIT 许可证。接口参考 [Cockpit Tools v1.5.0](https://github.com/jlcodes99/cockpit-tools/tree/v1.5.0) 和 [Antigravity Sidecar 文档](https://antigravity.google/docs/sidecars/)。
