# Antigravity 额度续跑

在 Windows 的 Antigravity 桌面端自动轮换已授权的账号，并确认长任务是否在**同一个会话**里继续。v2 安装包内附 `agy-auth` 作为账号后端，安装、额度读取和切换都无需 Cockpit Tools。

切号是接力的第一步。插件会在切号前记录正在运行的会话，新账号载入后逐个检查是否出现新的模型输出。识别到原回合因额度错误中断，且会话已经空闲时，会尝试发送一次续跑消息。有输出才报告续跑结果，无法确认时保留相应状态。

## 安装

支持 Windows x64 / ARM64、Node.js 24+、PowerShell 7 和 Antigravity 桌面版。插件的本地接口及会话格式以 Antigravity 2.36.0 为基准。发行包内附并校验 `agy-auth` 0.5.3，安装时无需另装账号管理器。

1. 从 [GitHub Releases](https://github.com/FuJincheng-01/agy-quota-handoff/releases/latest) 下载并解压 ZIP，运行：

   ```powershell
   pwsh -NoProfile -File ./Install.ps1
   ```

2. 使用 Antigravity 自带的 Google 登录流程，依次登录你准备轮换的个人账号。每次确认桌面端登录完成后，使用不同的别名将账号加入本机账号池：

   ```powershell
   $auth = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-quota-handoff\backend\agy-auth.exe'
   & $auth add --target=desktop --alias primary
   # 在 Antigravity 中登录第二个账号后执行
   & $auth add --target=desktop --alias backup
   & $auth usage --all
   ```

   确认两个账号都能读取目标额度组。若后端提示找不到用于额度查询的 `agy`，安装 [官方 Antigravity CLI](https://antigravity.google/docs/cli/overview) 后重新执行额度检查。账号后端在本机保存加密的登录快照。 [agy-auth 存储与使用说明](https://github.com/fikrilal/agy-auth/blob/v0.5.3/docs/user-guide.md)

3. 将已安装插件的 `sidecars/handoff/settings.json` 中 `enabled` 改成 `true`。插件默认暂停，便于先核对账号池。保持一个自动切号程序运行，以免多个程序同时切换同一桌面端。

从 1.x 升级时，先在 Antigravity 的「自定义 → 已安装」中停用旧版，将旧插件目录移出 `%USERPROFILE%\.gemini\config\plugins\`，再运行 v2 安装脚本。 [Antigravity 本地插件与 Sidecar 文档](https://antigravity.google/docs/sidecars/)

## 调度默认值

| 项目 | 默认值 |
| --- | --- |
| 额度组 | Gemini，包含 Neon。Claude/GPT 组填 `3p` |
| 检查间隔 | 30 秒 |
| 触发 | 五小时额度 ≤ 15%，或周额度 ≤ 5% |
| 候选门槛 | 五小时额度 ≥ 30%，周额度 ≥ 10%，且额度快照有效 |
| 顺序 | 优先选择最久没有轮到的合格账号，切换间隔至少 10 分钟 |

切号会重新打开 Antigravity。桌面版会尝试恢复活跃会话，重新打开时执行中的工具调用可能中断。插件的续跑提示会要求先检查仍在运行的命令和已有结果。额度可能在两次检查间从阈值以上降至零。可用时长取决于各账号的额度和重置时间。 [Antigravity 自动恢复说明](https://antigravity.google/docs/changelog?version=2.35.1)

## 查看结果

在 `%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-quota-handoff\handoff\` 中查看 `logs/sidecar.log` 和 `data/state.json`：

| 状态 | 含义 |
| --- | --- |
| `monitoring` | 正在监测当前账号额度 |
| `waiting_for_enrollment` | 尚未找到已授权账号 |
| `waiting_for_account_quota` | 暂时没有合格的备用账号 |
| `switch_verified` | 桌面端已确认新账号 |
| `continued` / `resumed` | 原会话出现了可验证的新模型输出 |
| `switch_unverified` | 无法确认目标账号，自动调度已暂停 |

发生 `switch_unverified` 后，先在桌面端和 `agy-auth usage --all` 核对账号状态。确认正常后，停用插件、将 `data/state.json` 移走作为备份，再启用插件。状态文件包含本地会话 ID 和用于核验的账号标识，请留在本机。日志不记录凭据或对话内容。

## 测试与许可证

```powershell
node --disable-warning=ExperimentalWarning --test
```

已验证 Windows 安装包、后端 CLI 契约和隔离环境中的切号与同会话验收。需要两个真实已授权账号的低额度接力仍待实机验证。

本项目采用 MIT 许可证。发行包内附的 [agy-auth v0.5.3](https://github.com/fikrilal/agy-auth/tree/v0.5.3) 同样采用 MIT 许可证，随附其原始许可文件。账号后端通过独立进程运行，插件通过其命令行接口取得账号标识和额度。
