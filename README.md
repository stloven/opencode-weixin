# OpenCode Weixin Bridge

把微信 ClawBot（腾讯 iLink Bot 协议）接到 OpenCode V2 的 server 插件。不需要 OpenClaw。

npm 包：`@stloven/opencode-weixin` · 仓库：[stloven/opencode-weixin](https://github.com/stloven/opencode-weixin)

- 微信单聊消息 → OpenCode 会话 → agent 回复 → 微信
- 默认每个微信用户一个专用会话；`--shared` 可接着当前 TUI 会话聊
- 白名单、去重、typing、长回复分片、断线重连、单实例长轮询
- `/wx-login`、`/wx-status`、`/wx-use`、`/wx-logout` 命令
- 图片/文件/视频双向：入站自动下载给 agent，出站用 `[[send-image:<path>]]` 等指令回传
- agent 可调用 `wechat_send_file` 工具，把项目内的 PPT、PDF、图片等文件直接发到微信
- 权限审批转发到微信（回复 1/2/3）、`question` 表单逐字段填写
- 只推送最终结果与审批/表单这类必要过程，不发送“正在思考/正在执行”等进度消息，尽量少占用微信主动推送配额

当前是 M2（媒体双向、文件发送工具、远程审批、表单、语音转写）。TUI 二维码弹窗、状态页和 push 通知接管在 M3。

## 环境要求

| 组件 | 要求 |
|---|---|
| OpenCode | V2（本机验证 2.5.1） |
| Node | >= 22（插件运行在 OpenCode 服务里） |
| 微信 | 8.0.70+，已灰度到 ClawBot 插件 |
| 依赖 | `@wechatbot/wechatbot` 2.4.x、`qrcode` |

## 安装

从源码安装（插件按**绝对路径**加载，OpenCode 的相对路径按服务进程 cwd 解析）：

```bash
git clone https://github.com/stloven/opencode-weixin.git
```

在 `opencode.json` 里写克隆目录的绝对路径：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-weixin",
      "options": {
        "sessionMode": "dedicated",
        "logLevel": "info"
      }
    }
  ]
}
```

仓库里的 `opencode.example.json` 就是上面的模板。

发布到 npm 后可以直接写包名：

```jsonc
{
  "plugins": ["@stloven/opencode-weixin"]
}
```

保存配置后 OpenCode 会热加载插件，不需要重启服务。

## 首次绑定

1. 在 TUI 里执行：

   ```
   /wx-login
   ```

   想接着当前会话聊就执行 `/wx-login --shared`。

2. 插件会：

   - 获取 iLink 登录二维码；
   - 把二维码贴到当前会话，并保存一份 PNG 到
     `~/.local/state/opencode/wechat-clawbot/login-qr.png`；
   - 轮询扫码状态。

3. 用微信扫码并确认授权。

4. 绑定成功后，**先在微信里给 ClawBot 发一条消息**，激活会话。

之后的流程：

```
微信消息 → getupdates 长轮询 → 插件 → OpenCode 会话 → agent
        ← sendmessage ← 插件 ← 最终回复
```

## 命令

### TUI 命令

| 命令 | 行为 |
|---|---|
| `/wx-login [--shared]` | 扫码绑定；默认专用会话 |
| `/wx-status` | 登录、绑定目录、模式、轮询、锁、白名单、最近入站/回复与错误 |
| `/wx-log` | 查看最近 40 行插件日志（`plugin.log`） |
| `/wx-use [--shared]` | 把绑定切到当前项目目录 |
| `/wx-logout` | 停止轮询、解除绑定、清除凭据 |

### 微信命令

| 命令 | 行为 |
|---|---|
| `/new` | 新建会话，下条消息进入新会话 |
| `/stop` | 中断当前任务 |
| `/status` | 项目、模式、会话、桥接状态 |
| `/help` | 命令列表 |
| `/cancel` | 取消微信侧正在填写的表单（仅在有表单时生效） |

有权限审批待处理时，回 `1` 表示允许一次、`2` 表示总是允许、`3` 表示拒绝（也接受“允许/总是/拒绝”等词）。
有表单待填写时，`/stop`、`/status` 等命令仍可用，只有普通文本会交给表单解析，不会被当成 prompt；
`/cancel` 取消当前表单。其他文本都会作为 prompt 投递给 agent。

## 媒体

`media` 打开时（默认）：

- 入站：微信单聊里的图片、文件、视频会自动下载，保存到状态目录 `media/` 下，并以附件形式
  交给 agent（prompt 里带文件 URI 和展示名）。没有配文的媒体会把
  `我发送了图片，请查看附件。`（按类型替换）作为提示文本。超过 `mediaMaxBytes`
  的入站媒体会被拒绝保存，并提示“文件过大”，建议压缩后重发。
- 出站：agent 的回复里可以写下面三种指令（大小写不敏感）：

  ```
  [[send-image:<path>]]
  [[send-file:<path>]]
  [[send-video:<path>]]
  ```

  `<path>` 可以是绝对路径，也可以是相对于绑定项目目录的路径。路径必须（按 `realpath`
  解析后）位于绑定项目目录或状态目录 `media/` 内，指向普通文件，且大小不超过
  `mediaMaxBytes`（默认 20 MB）。合法指令会从文本中移除并单独发送媒体；被拒绝的指令
  会回一条 `⚠️ 已忽略发送指令 …：<原因>`。单次回复最多发送 10 个媒体，超出部分会跳过并提示。
- 工具：agent 也可以调用 `wechat_send_file`（参数 `path`）直接发送单个文件，路径和大小
  校验与指令一致。适合“把生成的 PPT/PDF 发给我”这类请求；文件必须先存在，若不存在就让
  agent 先生成到项目目录再发送。工具与指令可以同时使用，单次调用只发一个文件。

`media: false` 时保持 M1 行为：入站媒体只回复“暂不支持…消息”。

### 语音

微信的 `voice_item.text` 自带服务端转写时，语音会以 `【语音转写】<文本>` 投递给 agent，走正常回合。
没有转写文本时回复“请发送文字或在微信里转成文字”。不依赖 `silk-wasm`，也不保存音频文件。

## 远程审批

`remotePermission` 打开时（默认），属于微信会话的 `permission.asked` 会转发成微信卡片：

```
🔐 需要授权
操作：<action>
资源：
- <resource>
回复 1 = 允许一次
回复 2 = 总是允许
回复 3 = 拒绝
```

- 回复 `1`/`2`/`3`（或“允许/允许一次/同意”“总是/总是允许”“拒绝/不允许/否”）即调
  `permission.reply`；成功和失败都会回一条简短提示。
- 同一用户有多个待审批时按先后顺序逐个处理，卡片末尾会提示还有几个待审批。
- 终端先处理掉的请求会通过 `permission.replied` 事件清理，微信再回复不会重复生效。
- 共享（`--shared`）模式：执行结果归属按会话最后一条用户消息的 metadata 尽力匹配；审批/表单
  只转发与绑定目录相同的请求；终端和微信并发时仍建议先在终端确认，避免两边同时操作。

## 表单

`forms` 打开时（默认），agent 通过 `question`/表单发起的提问会转发到微信，逐个字段问答：

- 有选项的字段按序号回复（`1. <label>` 形式展示，支持 1 起的序号或选项 label/value）。
- 数字/整数会校验范围和整数性；布尔字段接受 `1/是/y/yes/true/允许` 或
  `0/否/n/no/false/拒绝`；多选按逗号分隔序号或选项。
- 隐藏字段和 `external` 字段不会在微信侧提问；没有任何可填字段时只提示“需要在终端完成”。
- 随时可回 `/cancel` 取消当前表单；`formTimeoutMs`（默认 15 分钟，0 表示不超时）到期后
  表单自动取消并提示“已取消（超时），请重新发起”。
- 全部字段填完后调用 `session.form.reply`，成功后回“✅ 表单…已提交”。

## 配置

`opencode.json` 的 `plugins[].options`：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用 |
| `stateDir` | `~/.local/state/opencode/wechat-clawbot` | 状态目录 |
| `storageDir` | `${stateDir}/sdk` | SDK 凭据/游标目录 |
| `sessionMode` | `dedicated` | `dedicated` 或 `shared` |
| `allowFrom` | `[]` | 额外允许的微信用户 id；绑定用户始终允许 |
| `replyChunkSize` | `3500` | 单条回复最大字符数 |
| `agent` | 无 | 新建会话使用的 agent |
| `model` | 无 | `{ "providerID": "...", "id": "..." }` |
| `typing` | `true` | 是否发送“正在输入” |
| `turnTimeoutMs` | `1800000` | 等待 agent 完成的超时；超时后仍会把迟到结果发回 |
| `media` | `true` | 入站媒体下载 + 出站媒体指令 |
| `mediaMaxBytes` | `20971520` | 单个媒体文件大小上限（入站与出站，默认 20 MB） |
| `remotePermission` | `true` | 是否把权限审批转发到微信 |
| `forms` | `true` | 是否把 `question` 表单转发到微信 |
| `formTimeoutMs` | `900000` | 微信侧表单超时（默认 15 分钟）；0 表示不超时 |
| `botAgent` | `opencode-weixin/0.2.0` | 发送给 iLink 的 UA 标识 |
| `verifyPin` | `false` | 绑定是否要求手机 PIN（当前版本不支持交互式输入） |
| `logLevel` | `info` | `debug` `info` `warn` `error` `silent` |

## 状态文件

默认在 `~/.local/state/opencode/wechat-clawbot`（目录名沿用旧版，升级不会丢绑定）：

| 文件 | 内容 |
|---|---|
| `sdk/` | 微信凭据、长轮询游标、context_token、typing ticket |
| `binding.json` | accountId、userId、绑定目录、control session、模式、白名单 |
| `sessions.json` | 微信用户 → OpenCode 会话 |
| `processed.json` | 最近 2000 条已处理消息 id（去重） |
| `bridge.lock` | 单实例长轮询锁（pid + 心跳） |
| `plugin.log` | 插件运行日志（4 MB 轮转），`/wx-log` 可查看 |
| `login-qr.png` | 最近一次登录二维码 |
| `media/` | 入站媒体缓存；启动时清理 7 天前文件（出站不写这里） |

## 设计

模块、时序、状态机和错误处理见 [docs/architecture.md](docs/architecture.md)。

核心约束：

- 插件是 OpenCode server 插件，不是 TUI 插件；TUI 关掉仍可收发。
- 一个 bot token 只能有一个长轮询者，用文件锁保证。
- `session.prompt` 返回只代表入队，插件通过 `session.execution.*` 事件等待完成。
- 微信侧只支持单聊，bot 主动消息受 24 小时窗口和频率限制。

## 开发

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
```

测试包含：

- 回复提取与分片、去重、会话映射、锁、队列串行；
- 媒体保存、出站指令解析与路径越界拦截、SDK SendContent 映射；
- 权限审批 FIFO 与 1/2/3 解析、表单逐字段问答/取消/超时；
- 入站图片→prompt 附件、出站媒体、`wechat_send_file` 工具、审批/表单事件、不推送过程性消息；
- 用本地假 iLink 服务跑通“登录 → 收消息 → 回复”全链路。

查看插件是否加载：

```bash
# 把 <repo> 换成仓库目录的 URL 编码路径
opencode api get '/api/plugin?location%5Bdirectory%5D=<repo>'
```

查看命令是否注册：

```bash
opencode api get '/api/command?location%5Bdirectory%5D=<repo>'
```

## 发布

固定发布流程见 [RELEASE.md](RELEASE.md)。发布前必须执行：

```bash
npm run release:verify
npm pack --dry-run
```

`release:verify` 会执行类型检查和测试；敏感信息检查需按本机发布清单人工完成。
`npm publish` 会通过 `prepublishOnly` 自动执行 `release:verify`。

## 故障排查

### git commit 后 session 列表突然变空

OpenCode 的项目标识会跟 git 仓库绑定。提交后项目标识可能从“路径项目”切到“仓库项目”，而位置缓存还指向旧项目，于是 session 列表按新项目过滤为空。会话数据没有丢：

```bash
opencode api post /api/location/reload
opencode session list
```

reload 后旧 session 会重新出现。也可以直接用 ID 打开：

```bash
opencode --session ses_xxx
```

### `/wx-status` 显示轮询停止，但 `锁持有者` 有 pid

这是插件热重载留下的旧实例：旧实例还在长轮询并持有锁，但命令被新实例接管，新实例看不到旧实例的 `bridge`。状态里的 `锁持有者` 是准确的。执行一次：

```bash
opencode service restart
```

重启后只保留一个运行时，`/wx-status` 和 `/wx-logout` 会一致。session 数据不会丢。

### 登录显示“是”，但一开始显示“否”

插件热重载后 SDK 需要一个新实例重新加载已保存的凭据。当前实现会在 `init` 里调用 `ensureCredentials()` 读取本地凭据；如果仍显示“否”，先重启服务再试。

## 安全

- 凭据和状态文件权限为 `0600`，状态目录 `0700`。
- 默认只允许绑定用户；其他人发消息直接丢弃。
- 不要把 `stateDir` 放进 Git 仓库。
- 微信侧不提供群聊能力；不要用第三方魔改客户端。
- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 issue 里贴凭据。

## 路线图

- M1（完成）：扫码登录、文本双向、专用/共享会话、命令、去重、分片、typing、重连、单实例锁。
- M2（完成）：图片/文件/视频双向、`permission.asked` → 微信 1/2/3 远程审批、`question` 表单转发、共享会话完善、语音转写。
- M3：TUI 二维码弹窗/状态栏、RPC 状态页、`push` 通知接管。

## 贡献

欢迎 issue 和 PR。提交前请确保：

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
```

请勿提交 `~/.local/state/opencode/wechat-clawbot/` 下的任何凭据、日志或媒体文件；`opencode.json` 属于本机配置，已在 `.gitignore` 中忽略。

## 许可

[MIT](LICENSE)
