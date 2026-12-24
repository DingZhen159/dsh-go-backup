# dsh-go备份（dsh-go Backup）

给 DeepSeek Harness 手机 App（dsh-go）用的本地备份插件，在 App 的原生界面里提供：

- **新版本提醒**：每 6 小时检查一次官方更新清单（`dl.chimneys.ai/update.json`），发现新版本先自动全部备份一份；装完新版本后也会提醒。
- **定时备份**：可选关闭 / 每天 / 每 3 天 / 每周，到点自动全部备份。
- **手动备份**：全部备份，或勾选要备份的内容（对话记录、工作区、附件、设置与插件）。
- **查看与恢复备份**：面板里列出最近的备份包、大小和选中状态；点选后点「恢复备份」，会先自动把当前数据另存一份，再把备份包解回原位置，重启引擎生效。
- **发送前确认窗**：升级后第一次发消息时弹原生确认窗提醒先备份（需在插件详情里授权「发送前检查消息」）。

备份文件存到手机 `下载/DSH-Go/backups/`，全量备份 `dsh-go备份-全量-…` 保留最近 5 份，自选备份 `dsh-go备份-自选-…` 单独保留最近 3 份，互不挤占。
凭据、登录态和令牌不会放进备份包。

「设置与插件」还会带上 `dsh-go/ui.json`、`dsh-go/ask.json`、`dsh-go/exam-helper` 和 `.agent-presets`。

## 运行环境

| 项 | 要求 |
| --- | --- |
| DSH | `>=0.2.1-rc.2 <0.3.0-0` 或 `>=0.3.0-alpha.1 <0.4.0-0`（当前 0.3.0-rc.2） |
| dsh-go | 带 dsh-go 桥接（`/etc/dsh-app/runtime.json` 存在）的版本；原生面板、状态条、发送前钩子需要桥接支持 v1.5 |
| 系统 | Android，proot 内的 Ubuntu（`/sdcard` 挂载可用）；需要 `tar`、`gzip` |
| 数据 | 能读 `$DSH_HOME/dsh-app/diagnostics.md`（App 写的版本快照） |

本插件使用的能力：`hooks`（回前台刷新）、`before-send`（发送前确认，默认关，需手动授权）、`composer.strip`、`panels`。
只在 dsh-go 手机原生界面显示；网页版/桌面端没有原生面板。

## 安装

从 Release 下载 `local-backup-guard-<版本>.tgz`，然后：

```sh
dsh plugin --profile web add local-backup-guard-0.5.0.tgz
```

也可以直接装仓库目录：

```sh
dsh plugin --profile web add /path/to/dsh-go-backup-plugin
```

装完重启引擎生效。插件面板在 对话详情页 › 插件 › dsh-go备份。

## 常见问题

**面板不显示 / 状态条不出现**
确认引擎已重启、`dsh plugin --profile web list` 里有 `local-backup-guard`；确认 App 是带原生桥接的版本，且当前主机是本机引擎（远程/Relay 只有工具卡）。

**一直没有“发现新版本”**
插件读 `https://dl.chimneys.ai/update.json` 和 `diagnostics.md` 里的 App 版本，每 6 小时查一次，回前台也会查；面板里点「检查新版本」可立即查。线上版本没比当前新就不会提醒。网络不通时状态会停在“上次检查”的时间。

**自动备份后，自选备份不见了**
不会。全量和自选分开计数：全量保留最近 5 份，自选保留最近 3 份；自动/定时备份只做全量。手动勾全部内容再点「备份所选」会按全量处理。

**备份失败**
看 toast 的错误文字。常见原因：`/sdcard/Download/DSH-Go` 写不进去、存储空间不足、`tar` 不可用。失败时会记一次尝试时间，15 分钟后才会重试自动备份。备份包不含 `.credentials.yaml`、`.workbuddy-auth*.json` 等凭据。

**发送前确认窗不弹**
要在「插件 › dsh-go备份 › 详情」里打开「发送前检查消息」；只会在检测到新版本安装后的第一次发消息时弹一次。

**卸载**
`dsh plugin --profile web remove local-backup-guard`。已生成的备份在 `下载/DSH-Go/backups/`，卸载不会删。

**恢复备份会怎样**
面板「最近备份」里点一条选中，再点「恢复备份」确认。恢复前会先自动全量备份当前数据，恢复完成后重启引擎生效；备份包只允许还原 `root/.dsh` 与 `root/workspace` 下的路径。
