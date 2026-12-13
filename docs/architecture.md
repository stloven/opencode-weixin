# OpenCode Weixin Bridge — 设计说明

把微信 ClawBot（iLink Bot 协议）接到 OpenCode V2 的 server 插件。不使用 OpenClaw。

## 1. 目标与非目标

目标（M1 已交付，M2 扩展）：

- 扫码绑定一个微信 bot 账号，凭据持久化。
- 微信单聊消息 → OpenCode 会话 → agent 回复 → 微信。
- `/wx-login`、`/wx-status`、`/wx-use`、`/wx-logout` 命令；微信侧 `/new`、`/stop`、`/status`。
- 默认“每个微信用户一个专用会话”，支持 `--shared` 绑定到当前 TUI 会话。
- 白名单、消息去重、长回复分片、typing、断线重连、单实例长轮询。
- M2：入站图片/文件/视频下载、出站媒体指令回传、`permission.asked` 微信 1/2/3 审批、
  `question` 表单逐字段转发。

非目标：

- 群聊（ClawBot 本身不支持）。
- 语音转写：使用微信 `voice_item.text`；没有转写时提示改发文字，不做本地 SILK 转码（M3）。
- 多 bot 账号同时在线。
- TUI 二维码弹窗、状态栏与 RPC 状态页（M3）。

已确认的决策：

1. 登录成功后不主动发欢迎语，提示用户“请先在微信给 ClawBot 发一条消息”。
2. 权限审批默认一直等待，不自动拒绝；超时后仍保持 pending，可由终端处理。
3. 微信消息用 `delivery: "queue"`，不打断正在执行的任务。

## 2. 角色与职责

| 角色 | 职责 |
|---|---|
| 微信 ClawBot / iLink | 通道、扫码、`context_token`、24h 窗口、消息频率限制 |
| `@wechatbot/wechatbot` | QR 状态机、token 与游标持久化、长轮询、媒体加解密、typing |
| 本插件 | 绑定、白名单、去重、会话映射、串行化、格式化、权限转发、文件发送工具、错误提示、单实例锁 |
| OpenCode server | 会话、上下文、模型、工具、权限引擎、事件流 |
| TUI | 展示会话、执行 `/wx-*` 命令；不是插件宿主 |

插件运行在 OpenCode 后台服务里，TUI 关闭不影响收发。

## 3. 一轮对话的时序

```
微信用户 → ClawBot/iLink → SDK 长轮询 → 插件
  1. allowFrom 校验
  2. message_id 去重
  3. userId → sessionID（无则 create）
  4. sendTyping
  5. session.prompt({ text, metadata, delivery: "queue" })
  6. 等 session.execution.succeeded | failed | interrupted
  7. session.context() 取本轮 assistant 文本
  8. 清洗、分片、bot.reply() 回微信
```

关键点：

- `session.prompt` 返回只代表入队，必须等执行事件或 `session.wait`。
- 专用模式下同一 session 同时只会有一轮微信消息在跑，用队列串行化。
- 共享模式下用 `metadata.source = "wechat"` 标记来源；执行结果归属按会话最后一条用户消息
  的 metadata 尽力匹配，避免把非微信触发的回合结果发回微信。
- 文本消息先尝试交给审批/表单 broker，再处理 `/` 命令和普通 prompt。

### M2 时序

入站媒体：

```
微信图片/文件/视频
  → transport.download(message)
  → 失败/为空：回复“⚠️ 下载<图片|文件|视频>失败，请重试。”
  → saveInboundMedia(paths, message.id, media)  // 写入 media/，0600
  → session.prompt({ text, files: [{ uri, name }], metadata.wechatMedia })
```

配文为空或以 `[` 开头的占位（如 `[image]`）时，prompt 文本替换为“我发送了<图片|文件|视频>，请查看附件。”。

出站媒体指令：

```
deliverReply
  → planOutboundMedia(text, { roots: [binding.directory, paths.mediaDir], maxBytes })
  → 逐个 transport.replyMedia(原消息, { kind, data, fileName })
  → 剩余文本 chunkText 分片，safeReply
  → warnings 逐条回微信
```

`planOutboundMedia` 会先 `realpath` 再按路径分隔符做前缀匹配，越界、缺失、非普通文件、
超过 `mediaMaxBytes` 的指令会被移除并生成一条中文告警。

出站文件工具：

```
agent 调用 wechat_send_file({ path })
  → sessionID 对应的微信 userId（shared 模式取绑定用户）
  → resolveOutboundFile：realpath + 根目录 + 普通文件 + mediaMaxBytes
  → transport.sendMedia({ kind, data, fileName })
  → 返回“已发送文件到微信：<name>”
```

工具只对微信归属会话生效；路径与大小校验和 `[[send-file:...]]` 共用同一套逻辑，
适合“把生成的 PPT/PDF 发给我”这类请求。

审批（1/2/3）：

```
permission.asked
  → resolveTarget(sessionID)（无归属不转发）
  → PermissionBroker.asked：按 userId FIFO 入队，发送“🔐 需要授权”卡片
微信文本 1/2/3（或允许/总是/拒绝等同义词）
  → PermissionBroker.tryAnswer → ctx.permission.reply({ decision })
  → “✅ 已允许（一次）/ 已总是允许 / 已拒绝”
permission.replied → PermissionBroker.replied 清理本地 pending
```

表单逐字段：

```
form.created → FormBroker.created
  → 过滤 hidden/external 字段；无可填字段只提示“需要在终端完成”
  → 逐字段发送“📋 标题（第 i/n 项）/ 请选择或请输入 / 选项列表 / 回复 /cancel 取消”
用户文本 → 解析校验 → 下一字段
  → 全部完成：session.form.reply({ answer }) → “✅ 表单…已提交”
/cancel 或 formTimeoutMs 到期 → session.form.cancel → 提示已取消/已超时
```

推送条数与过程消息：

```
微信主动推送有配额（用户发一条消息后可推送 10 条，用户再发一条重置）。
  → 不发送“正在思考/正在执行”等进度消息
  → 只在两种时机推送：最终结果；审批/表单等产生最终结果所必需的过程
  → 保活只依赖 typing（独立接口，不占消息条数）
```

这样每个回合的推送基本等于“一问一答”，除审批/表单外不会额外消耗配额。

## 4. 登录时序

```
/wx-login（TUI，某个 session）
  → 拿单实例锁
  → SDK login({ callbacks })
  → onQrUrl: 渲染二维码文本 + PNG，session.synthetic 贴回控制会话
  → 用户扫码确认
  → 保存凭据（SDK storage）
  → 写 binding.json（accountId/userId/directory/controlSessionID/mode/allowFrom）
  → 启动轮询
  → 提示“请在微信给 ClawBot 发一条消息”
```

`/wx-status` 随时可查：是否登录、绑定目录、模式、轮询状态、allowFrom。
`/wx-use` 把绑定切到当前目录（抢锁、重写 binding）。
`/wx-logout` 停止轮询、删除绑定和凭据。

## 5. 状态与存储

默认状态目录：`~/.local/state/opencode/wechat-clawbot`（可用 `stateDir` 覆盖）。

| 文件 | 内容 |
|---|---|
| `sdk/` | SDK 凭据、长轮询游标、context_token、typing ticket |
| `binding.json` | 当前绑定：accountId、userId、directory、controlSessionID、mode、allowFrom |
| `sessions.json` | `wechatUserId → { sessionID, mode, updatedAt }` |
| `processed.json` | 最近处理的微信 message id（去重环） |
| `bridge.lock` | pid + 心跳，保证只有一个进程长轮询 |
| `login-qr.png` | 最近一次登录二维码，便于在终端外扫码 |
| `media/` | 入站媒体缓存；启动时清理 7 天前文件（出站不写这里） |

写入采用“临时文件 + rename”，避免半写。

## 6. 模块与契约

```
src/index.ts        Plugin.define + setup 编排
src/config.ts       PluginOptions 解析与默认值
src/paths.ts        状态目录、文件路径
src/store.ts        JSON 文件读写、binding、session map、去重
src/lock.ts         单实例锁 + 心跳
src/transport.ts    Transport 接口 + WechatSdkTransport 实现（含登录/凭据）
src/tools.ts        wechat_send_file 工具：把项目内文件发到当前微信会话
src/bridge.ts       入站消息 → prompt → 等完成 → 回复；媒体/审批/表单编排
src/media.ts        入站媒体落盘、出站媒体指令解析、过期媒体清理
src/permissions.ts  permission.asked → 微信 1/2/3 → permission.reply
src/forms.ts        question 表单逐字段转发 → session.form.reply/cancel
src/reply.ts        提取 assistant 文本、清洗、分片
src/commands.ts     /wx-* 命令
src/log.ts          统一日志前缀
test/               fake transport + 单元测试
```

Transport 接口（便于单测，不直接依赖 iLink）：

```ts
export interface InboundMessage {
  id: string
  userId: string
  text: string
  type: "text" | "image" | "voice" | "file" | "video"
  raw: unknown
}

export interface DownloadedMedia {
  data: Buffer
  type: "image" | "file" | "video" | "voice"
  fileName?: string
  format?: string
}

export interface OutboundMediaContent {
  kind: "image" | "file" | "video"
  data: Buffer
  fileName?: string
  caption?: string
}

export interface Transport {
  hasCredentials(): Promise<boolean>
  ensureCredentials(): Promise<boolean>
  login(onEvent: (event: LoginEvent) => void): Promise<Credentials>
  start(onMessage: (message: InboundMessage) => Promise<void>, hooks?: TransportHooks): Promise<void>
  stop(): void
  clearCredentials(): Promise<void>
  sendText(userId: string, text: string): Promise<void>
  reply(msg: InboundMessage, text: string): Promise<void>
  sendTyping(userId: string): Promise<void>
  download(msg: InboundMessage): Promise<DownloadedMedia | null>
  replyMedia(msg: InboundMessage, content: OutboundMediaContent): Promise<void>
  sendMedia(userId: string, content: OutboundMediaContent): Promise<void>
  status(): TransportStatus
}
```

`ensureCredentials` 在插件热加载后从 SDK storage 恢复凭据；`clearCredentials` 删除凭据、
游标和 context token。`start` 的 `hooks` 提供 `onError` / `onSessionExpired`，用于把长轮询
异常和登录失效上报给 runtime；`stop(): void` 同步停止轮询（不等待异步清理）。

`toSendContent` 负责 `OutboundMediaContent → SendContent` 的纯映射（image/video 带 caption，
file 默认 `file.bin` 文件名），便于单测。

## 7. 命令

| 来源 | 命令 | 行为 |
|---|---|---|
| TUI | `/wx-login [--shared]` | 扫码绑定；默认 dedicated，`--shared` 绑定当前会话 |
| TUI | `/wx-status` | 登录/绑定/轮询/白名单状态 |
| TUI | `/wx-use` | 把绑定切到当前目录 |
| TUI | `/wx-logout` | 停止并清除绑定 |
| 微信 | `/new` | 新建会话，下条消息进入新会话 |
| 微信 | `/stop` | `session.interrupt` |
| 微信 | `/status` | 目录、会话、运行状态 |
| 微信 | `/help` | 命令列表 |
| 微信 | `/cancel` | 取消微信侧正在填写的表单（无表单时忽略） |
| 微信 | 其他 | 作为 prompt 投递 |

## 8. 错误与边界

| 情况 | 处理 |
|---|---|
| 无凭据 | 不轮询，提示 `/wx-login` |
| 凭据失效 / token 过期 | SDK 长轮询断线会自行续传；`autoRelogin: false`，凭据失效不会自动重登，需重新 `/wx-login` |
| `ret=-2` 发送被拒 | 提示“请再发一条消息激活会话”，不重试轰炸 |
| 超过 24h | 同上，说明窗口限制 |
| 重复消息 | `processed.json` 去重 |
| 超长回复 | 按 3500 字符分片，优先换行边界 |
| agent 失败/中断 | 回一条简短错误说明 |
| 服务重启 | 读游标续传；未完成回合标记为中断 |
| 多进程抢 bot | 文件锁；非持有者只提供命令和状态 |
| 语音 | 有微信转写时按文本投递；没有转写时提示“请发送文字或先转成文字” |
| 媒体下载失败 | 回复“⚠️ 下载<类型>失败，请重试。”，不投递 prompt |
| 出站媒体越界/超大/缺失 | 指令从文本移除，回一条“⚠️ 已忽略发送指令 …：<原因>” |
| 审批回复失败 | 回“⚠️ 授权回复失败：<原因>”，并清掉该 pending，避免卡住后续审批 |
| 回复发送失败 | 先重试一次，再用 `sendText`；最终失败写 `plugin.log` 并在控制会话提示 |
| 插件热重载 | 运行时在 `globalThis` 复用并延迟 15 秒回收，避免打断进行中的微信回合 |
| 表单超时 | 取消表单并提示“已取消（超时），请重新发起”；`formTimeoutMs=0` 不超时 |
| 权限待审批 | 默认一直等；微信回 1/2/3 或终端先回复都生效 |

## 9. 阶段与验收

M1（已完成）：

1. 骨架、配置、状态存储、锁、日志。
2. Transport 封装 + fake transport 单测。
3. `/wx-login` + `/wx-status`，真实扫码拿到二维码。
4. 文本入站 → prompt → 回复闭环。
5. `/new` `/stop` `/status`、去重、分片、typing、重连。

M1 验收：

- `npm run typecheck` 通过。
- 单测覆盖：去重、session 映射、分片、队列串行、命令解析。
- 真实环境：插件加载无报错；扫码后微信发一条消息能收到 agent 回复。

M2（已完成）：媒体双向、`wechat_send_file` 文件发送工具、远程权限审批、`question` 表单转发、共享会话完善。

M2 验收：

- `npm run typecheck` 通过。
- 单测覆盖：媒体落盘/魔数嗅探/指令解析/越界与超大拒绝（入站出站）、审批 1/2/3 与 FIFO、
  表单逐字段与超时取消、超时后队列继续阻塞与恢复、`stop` 清理 pending、共享模式执行结果归属、
  transport 媒体映射、文件发送工具、bridge 入站媒体与审批/表单集成。
- 真实环境：微信发图片能在会话里看到附件；agent 输出 `[[send-image:...]]` 能收到图片；
  权限请求能收到卡片且回复 1/2/3 生效；表单能逐字段填完或被 `/cancel` 取消。

M3：TUI 二维码弹窗、RPC 状态页、push hook 接管通知。（语音转写已在 M2 完成）

## 10. 已知限制

- ClawBot 仅单聊；bot 主动消息受 24h 窗口和频率限制。
- 共享模式下终端与微信共用上下文；执行结果归属按会话最后一条 user 消息 metadata 尽力匹配，
  并非严格隔离。终端与微信并发时仍建议先在终端确认。
- 共享模式下审批/表单只转发与绑定目录相同的请求；终端先回复后，微信侧的卡片仍可能显示，
  再回复会得到失败提示。专用模式下多用户的 pending 各自排队，互不串台。
- 审批队列按微信 userId FIFO，只支持文本 1/2/3；复杂授权仍需回终端。
- 表单只处理既有字段类型；`external` 字段和隐藏字段不上微信，多字段表单是逐条问答而不是
  一次性收集。表单超时提示“已取消（超时），请重新发起”，`formTimeoutMs=0` 不超时。
- 入站媒体和出站媒体都受 `mediaMaxBytes`（默认 20 MB）限制；入站超限回复“文件过大”，
  出站超限的指令会被忽略并告警。出站单次最多发送 10 个媒体，其余跳过并提示。
- `session.wait` 标记为 experimental，事件订阅是主路径。
- 验证码（`need_verifycode`）场景暂无交互式输入，M1 只给出明确错误提示。
