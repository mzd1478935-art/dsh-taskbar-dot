# dsh-taskbar-dot

![preview](docs/preview.png)

DSH 回合跑完时，在 Windows 任务栏的 DSH 图标右上角点一个小蓝点，并播一声短促提示音；你切回窗口，点自己消失。

**English** — a tiny DeepSeek Harness plugin: a small blue dot on the Windows taskbar button when a turn finishes while the app is in the background, plus one short synthesized tone. No permanent process, no token cost — explorer draws the overlay through `ITaskbarList3::SetOverlayIcon`, and a ~15 KB helper checks the foreground while the dot is lit, clearing it on focus (usually within 400 ms).

- **零 token**：不注册工具、不往 system prompt 加任何字。
- **按需运行**：完成提醒或试听时启动 helper，处理完即退出。
- **系统绘制**：图标由 explorer 画，不占我们的内存，也没有多余的置顶窗口。
- **声音现场合成**：提示音在 helper 里生成 WAV 播放，不带音频文件、不多开进程。

## 行为

| 场景 | 结果 |
| --- | --- |
| 回合完成，DSH 在后台 | 播放所选提示音并刷新蓝点 |
| 回合完成，你正在 DSH 里 | 只响一声，不点亮（结果就在眼前） |
| 你切回窗口 | 通常在 400 毫秒内清除蓝点，helper 退出 |
| 一直不回来看 | 每次后台完成都会重置计时；从最后一次后台完成起最多保留 30 分钟 |
| 非 Windows / 浏览器版 | 加载后什么都不做 |

## 设置

DSH → **插件 → dsh-taskbar-dot**，详情页里的配置卡：

- **启用**：关掉之后回合结束既不点亮也不响；
- **点的大小**：很小 6px / 小 7px / **中 8px（默认）** / 大 9px / 很大 10px；
- **提示音**：关闭 / 嗒（短促）/ 哔（单声）/ 叮咚（两音，默认）/ 啵（闷响）/ 嗯（柔和），带试听。

改动即时写进 `%LOCALAPPDATA%\DSH\taskbar-dot\settings.json`。插件先读取内置默认值，然后应用 profile 配置和本机已保存的字段。以下是 profile 的 `cordis.patch.yml` 配置示例。

```yaml
- id: taskbar-dot
  name: ./index.js
  config:
    enabled: true
    size: 3                          # 1..5
    sound: chime                     # off|tick|blip|chime|pop|soft
    windowTitle: DeepSeek Harness    # 用来找窗口的标题片段
```

## 安装

```powershell
dsh plugin --profile desktop add dsh-taskbar-dot
```

装完在插件管理里启用。PNPM 装好后**重启一次 DSH**，配置卡才会出现在插件详情页（客户端半边在启动时装配）。

手工安装：把包放进 profile 的 `node_modules`，在 `package.json` 的 `dsh.profile.bundles` 里加上 `dsh-taskbar-dot`。

## 卸载

禁用/卸载插件时宿主会顺手清掉点并结束 helper；再删 `%LOCALAPPDATA%\DSH\taskbar-dot` 就干净了。

## 已知边界

- Windows 10/11 专用；overlay 由 explorer 画，explorer 重启后要等下一个回合才会重新出现。
- 窗口定位只认可见顶层、标题包含配置片段、且进程来自 DSH 桌面程序路径的窗口；优先宿主父进程，再取面积最大的匹配窗口。
- helper 是未签名的 .NET Framework exe（约 15 KB）。不放心就自己编：`scripts/build.ps1`，用 Windows 自带的 `csc.exe`。
- helper 按内容哈希命名，部署到 `%LOCALAPPDATA%\DSH\taskbar-dot\bin`；日志默认关闭，详见下面的「日志（可选）」。

## 日志（可选）

宿主和 helper 的日志都默认关闭，只有把环境变量 `DSH_TASKBAR_DOT_LOG` 设为 `1` 才会写入文件：

- 宿主日志：`%LOCALAPPDATA%\DSH\taskbar-dot\host.log`
- helper 日志：`%LOCALAPPDATA%\DSH\taskbar-dot\taskbar-dot.log`（超过 256 KiB 时自动清掉）

变量必须在 **DSH 桌面进程自己的环境**里生效：在启动或重启 DSH 之前设置好，之后由它启动的 helper 会继承同一环境。例如在启动 DSH 的同一个终端里：

```powershell
$env:DSH_TASKBAR_DOT_LOG = "1"
```

不设置或设为其他值时，宿主和 helper 都停止写日志。关闭后会保留已有的两份日志。

## 更新记录

- **0.2.3**：日志改为按 `DSH_TASKBAR_DOT_LOG=1` 选择开启，默认不做任何日志文件读写；日志路径不变，已有日志保留。
- **0.2.2**：按内容哈希更新 helper，按进程定位 DSH 窗口，修复连续完成与关停切换，应用 profile 默认值，并在设置面板显示保存和试听错误。
- **0.2.1**：修正子代理/后台运行误点亮；点已亮时后续回合仍会响一声；30 分钟超时会撤点；关掉总开关立刻清点；瞬时 running 抖动不再计数；配置里 `enabled:false` 不再吞掉设置接口。
- **0.2.0**：五档点大小；五种短促提示音（可关闭、可试听）；配置卡移到插件详情页；声音现场合成；helper 12.8 KB。
- **0.1.0**：首版，回合完成时在任务栏图标右上角点一个固定 8px 蓝点。

MIT。
