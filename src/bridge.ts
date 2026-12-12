import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

import type { Plugin } from "@opencode/plugin"

import type { ResolvedOptions } from "./config.ts"
import { FormBroker, type FormField } from "./forms.ts"
import type { Logger } from "./log.ts"
import { planOutboundMedia, saveInboundMedia } from "./media.ts"
import type { Paths } from "./paths.ts"
import { PermissionBroker } from "./permissions.ts"
import { KeyedQueue } from "./queue.ts"
import { chunkText, extractAssistantReply, type MessageLike } from "./reply.ts"
import type { Binding, SessionRecord, StateStore } from "./store.ts"
import type { DownloadedMedia, InboundMessage, InboundType, Transport } from "./transport.ts"

const EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.tool.input.started",
  "session.step.started",
] as const

/** 每个微信回合最多发送的进度条数。 */
const MAX_PROGRESS_PER_TURN = 20

/** 单条回复最多携带的出站媒体数量。 */
const MAX_MEDIA_PER_REPLY = 10

const MEDIA_LABEL: Record<"image" | "file" | "video", string> = {
  image: "图片",
  file: "文件",
  video: "视频",
}

const TYPE_LABEL: Record<InboundType, string> = {
  text: "文字",
  image: "图片",
  file: "文件",
  video: "视频",
  voice: "语音",
}

interface BridgeEventData {
  sessionID?: string
  id?: string
  requestID?: string
  action?: string
  resources?: string[]
  message?: string
  name?: string
  error?: { message?: string }
  form?: {
    id?: string
    sessionID?: string
    title?: string
    fields?: readonly FormField[]
  }
  location?: { directory?: string }
}

interface ContextMessage extends MessageLike {
  metadata?: { source?: string; wechatMessageId?: string }
}

interface PendingTurn {
  userId: string
  messageID: string
  timedOut: boolean
  progressCount: number
  progressAt: number
  resolve: () => void
  reject: (error: Error) => void
  late: () => Promise<void>
  timer: NodeJS.Timeout | null
}

export interface BridgeDeps {
  ctx: Plugin.Context
  options: ResolvedOptions
  paths: Paths
  store: StateStore
  transport: Transport
  logger: Logger
  getBinding: () => Binding | undefined
  setBinding: (binding: Binding) => Promise<void>
}

export interface BridgeStatus {
  running: boolean
  pending: number
  pendingPermissions: number
  pendingForms: number
  progress: boolean
  binding?: Binding
  transport: ReturnType<Transport["status"]>
  lastInboundAt?: number
  lastReplyAt?: number
  lastError?: string
}

export class Bridge {
  private readonly ctx: Plugin.Context
  private readonly options: ResolvedOptions
  private readonly paths: Paths
  private readonly store: StateStore
  private readonly transport: Transport
  private readonly logger: Logger
  private readonly getBinding: () => Binding | undefined
  private readonly setBinding: (binding: Binding) => Promise<void>
  private readonly permissions: PermissionBroker
  private readonly forms: FormBroker

  private readonly queues = new KeyedQueue()
  private readonly pending = new Map<string, PendingTurn>()
  private readonly sessionOwners = new Map<string, string>()
  private readonly abort = new AbortController()
  private started = false
  private stopping = false
  private lastInboundAt = 0
  private lastReplyAt = 0
  private lastError: string | undefined

  constructor(deps: BridgeDeps) {
    this.ctx = deps.ctx
    this.options = deps.options
    this.paths = deps.paths
    this.store = deps.store
    this.transport = deps.transport
    this.logger = deps.logger
    this.getBinding = deps.getBinding
    this.setBinding = deps.setBinding

    this.permissions = new PermissionBroker({
      logger: this.logger,
      resolveTarget: (sessionID) => this.resolveOwner(sessionID),
      send: (userId, text) => this.transport.sendText(userId, text),
      reply: async (input) => {
        await this.ctx.permission.reply(input)
      },
    })

    this.forms = new FormBroker({
      logger: this.logger,
      resolveTarget: (sessionID) => this.resolveOwner(sessionID),
      send: (userId, text) => this.transport.sendText(userId, text),
      reply: async (input) => {
        await this.ctx.session.form.reply(input)
      },
      cancel: async (input) => {
        await this.ctx.session.form.cancel(input)
      },
      timeoutMs: this.options.formTimeoutMs,
    })
  }

  get running(): boolean {
    return this.started
  }

  async start(): Promise<void> {
    if (this.started) return
    this.subscribeEvents()
    try {
      await this.transport.start(
        (message) => this.ingest(message),
        {
          onError: (error) => this.logger.warn("微信传输错误", error),
          onSessionExpired: () => {
            void this.notifyControl("⚠️ 微信会话已过期，请在终端运行 /wx-login 重新扫码")
          },
        },
      )
    } catch (error) {
      this.abort.abort()
      this.permissions.clear()
      this.forms.clear()
      this.started = false
      throw error
    }
    this.started = true
    this.logger.info("微信桥接已启动")
  }

  stop(): void {
    this.stopping = true
    if (!this.started) return
    this.started = false
    this.abort.abort()
    for (const [sessionID, turn] of this.pending) {
      if (turn.timer) {
        clearTimeout(turn.timer)
        turn.timer = null
      }
      turn.reject(new Error("桥接已停止"))
      this.pending.delete(sessionID)
    }
    this.permissions.clear()
    this.forms.clear()
    this.transport.stop()
    this.logger.info("微信桥接已停止")
  }

  status(): BridgeStatus {
    return {
      running: this.started,
      pending: this.pending.size,
      pendingPermissions: this.permissions.pendingCount(),
      pendingForms: this.forms.pendingCount(),
      progress: this.options.progress,
      binding: this.getBinding(),
      transport: this.transport.status(),
      lastInboundAt: this.lastInboundAt || undefined,
      lastReplyAt: this.lastReplyAt || undefined,
      lastError: this.lastError,
    }
  }

  private resolveOwner(sessionID: string): string | undefined {
    const binding = this.getBinding()
    if (binding?.mode === "shared") return binding.userId
    return this.sessionOwners.get(sessionID)
  }

  private subscribeEvents(): void {
    void (async () => {
      try {
        for await (const event of this.ctx.event.subscribe({
          types: [...EVENT_TYPES],
          signal: this.abort.signal,
        })) {
          const data = event.data as unknown as BridgeEventData
          const sessionID = data.sessionID
          const eventLocation = (event as unknown as { location?: { directory?: string } }).location
          const binding = this.getBinding()

          if (
            (event.type === "permission.asked" || event.type === "form.created") &&
            eventLocation?.directory &&
            binding &&
            eventLocation.directory !== binding.directory
          ) {
            continue
          }

          if (event.type === "permission.asked") {
            if (!this.options.remotePermission) continue
            const requestID = data.id ?? data.requestID
            if (!sessionID || !requestID) continue
            await this.permissions.asked({
              sessionID,
              requestID,
              action: data.action ?? "",
              resources: data.resources ?? [],
              message: data.message,
            })
            continue
          }

          if (event.type === "permission.replied") {
            const requestID = data.requestID ?? data.id
            if (!sessionID || !requestID) continue
            await this.permissions.replied({ sessionID, requestID })
            continue
          }

          if (event.type === "form.created") {
            if (!this.options.forms) continue
            const form = data.form
            if (!form?.id || !form.sessionID) continue
            await this.forms.created({
              formID: form.id,
              sessionID: form.sessionID,
              title: form.title ?? "",
              fields: form.fields ?? [],
            })
            continue
          }

          if (event.type === "form.replied") {
            if (!data.id) continue
            await this.forms.replied({ formID: data.id })
            continue
          }

          if (event.type === "form.cancelled") {
            if (!data.id) continue
            await this.forms.cancelled({ formID: data.id })
            continue
          }

          if (event.type === "session.tool.input.started" || event.type === "session.step.started") {
            await this.reportProgress(event.type, data)
            continue
          }

          if (!sessionID) continue
          const turn = this.pending.get(sessionID)
          if (!turn) continue

          if (
            event.type === "session.execution.succeeded" ||
            event.type === "session.execution.failed" ||
            event.type === "session.execution.interrupted"
          ) {
            if (!(await this.matchesTurn(sessionID, turn))) continue
          }

          if (event.type === "session.execution.succeeded") {
            this.settleTurn(sessionID, turn, true)
          } else if (event.type === "session.execution.failed") {
            this.settleTurn(sessionID, turn, false, data.error?.message ?? "执行失败")
          } else if (event.type === "session.execution.interrupted") {
            this.settleTurn(sessionID, turn, false, "本轮执行已中断")
          }
        }
      } catch (error) {
        if (!this.abort.signal.aborted) {
          this.logger.error("订阅 OpenCode 事件失败", error)
        }
      }
    })()
  }

  /**
   * Best-effort attribution check: in shared mode the app server may report an
   * execution finished for a turn that did not come from WeChat. Only settle
   * when the last user message belongs to this WeChat turn.
   */
  private async matchesTurn(sessionID: string, turn: PendingTurn): Promise<boolean> {
    const binding = this.getBinding()
    if (binding?.mode !== "shared") return true

    try {
      const messages = (await this.ctx.session.context({ sessionID })) as unknown as ReadonlyArray<ContextMessage>
      const lastUser = [...messages].reverse().find((message) => message.type === "user")
      if (!lastUser) return true
      const metadata = lastUser.metadata
      if (metadata?.source !== "wechat") return false
      return metadata.wechatMessageId === turn.messageID
    } catch (error) {
      this.logger.debug("读取会话上下文失败，按本地回合处理", error)
      return true
    }
  }

  private async reportProgress(
    type: "session.tool.input.started" | "session.step.started",
    data: BridgeEventData,
  ): Promise<void> {
    if (!this.options.progress) return
    if (!data.sessionID) return
    const turn = this.pending.get(data.sessionID)
    if (!turn) return
    if (turn.progressCount >= MAX_PROGRESS_PER_TURN) return

    const now = Date.now()
    if (turn.progressAt !== 0 && now - turn.progressAt < this.options.progressIntervalMs) return

    const text =
      type === "session.step.started"
        ? "🤔 正在思考…"
        : data.name?.trim()
          ? `🔧 正在执行：${data.name.trim()}`
          : "🔧 正在执行工具…"

    turn.progressAt = now
    try {
      await this.transport.sendText(turn.userId, text)
      turn.progressCount += 1
    } catch (error) {
      this.logger.debug("发送进度消息失败", error)
    }
  }

  private settleTurn(sessionID: string, turn: PendingTurn, ok: boolean, error?: string): void {
    if (turn.timer) {
      clearTimeout(turn.timer)
      turn.timer = null
    }

    if (turn.timedOut) {
      this.pending.delete(sessionID)
      turn.resolve()
      void turn.late().catch((lateError) => {
        this.logger.warn("发送超时回合的迟到结果失败", lateError)
      })
      return
    }

    this.pending.delete(sessionID)
    if (ok) turn.resolve()
    else turn.reject(new Error(error ?? "执行失败"))
  }

  private registerTurn(
    sessionID: string,
    message: InboundMessage,
    startedAt: number,
  ): { promise: Promise<void>; cancel: () => void; turn: PendingTurn } {
    let resolveTurn!: () => void
    let rejectTurn!: (error: Error) => void
    const promise = new Promise<void>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    void promise.catch(() => {})

    const deliver = async () => {
      await this.deliverReply(message, sessionID, startedAt)
    }

    const turn: PendingTurn = {
      userId: message.userId,
      messageID: message.id,
      timedOut: false,
      progressCount: 0,
      progressAt: 0,
      resolve: resolveTurn,
      reject: rejectTurn,
      late: deliver,
      timer: null,
    }

    if (this.options.turnTimeoutMs > 0) {
      turn.timer = setTimeout(() => {
        if (turn.timedOut) return
        turn.timedOut = true
        turn.timer = null
        if (this.stopping || this.abort.signal.aborted) return
        void (async () => {
          try {
            await this.safeReply(message, "⏳ 任务仍在执行中，完成后会把结果发给你；发送 /stop 可中断。")
          } catch (error) {
            this.logger.debug("发送超时提醒失败", error)
          }
        })()
      }, this.options.turnTimeoutMs)
      turn.timer.unref?.()
    }

    this.pending.set(sessionID, turn)

    return {
      promise,
      cancel: () => {
        if (turn.timer) clearTimeout(turn.timer)
        this.pending.delete(sessionID)
      },
      turn,
    }
  }

  async ingest(message: InboundMessage): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) return
    const binding = this.getBinding()
    if (!binding) {
      this.logger.debug("忽略消息：尚未绑定微信")
      return
    }

    const allowed = new Set([binding.userId, ...binding.allowFrom, ...this.options.allowFrom].filter(Boolean))
    if (!allowed.has(message.userId)) {
      this.logger.warn(`忽略非白名单用户：${message.userId}`)
      return
    }

    if (await this.store.hasProcessed(message.id)) {
      this.logger.debug(`忽略重复消息 ${message.id}`)
      return
    }
    await this.store.markProcessed(message.id)
    this.lastInboundAt = Date.now()
    this.logger.info(`收到微信 ${message.type} 消息 id=${message.id} user=${shortUserId(message.userId)}`)

    if (message.type === "text") {
      const text = message.text.trim()
      if (!text) {
        this.logger.warn(`忽略空文本消息 id=${message.id}`)
        await this.safeReply(message, "⚠️ 收到空文本消息，请重新发送。")
        return
      }

      if (this.options.remotePermission && (await this.permissions.tryAnswer(message.userId, text))) {
        this.logger.info(`消息 id=${message.id} 作为审批回复处理`)
        return
      }
      if (this.options.forms && (await this.forms.tryAnswer(message.userId, text))) {
        this.logger.info(`消息 id=${message.id} 作为表单回答处理`)
        return
      }

      if (text.startsWith("/") && (await this.handleBridgeCommand(message, text))) {
        this.logger.info(`消息 id=${message.id} 作为命令处理`)
        return
      }

      void this.queues
        .run(message.userId, () => this.runTurn(message, text))
        .catch((error) => this.logger.error("处理微信消息失败", error))
      return
    }

    if (message.type === "image" || message.type === "file" || message.type === "video") {
      if (this.options.media) {
        void this.queues
          .run(message.userId, () => this.runMediaTurn(message))
          .catch((error) => this.logger.error("处理微信媒体消息失败", error))
        return
      }
      await this.safeReply(message, `暂不支持${TYPE_LABEL[message.type]}消息，请发送文字。`)
      return
    }

    if (message.type === "voice") {
      const transcript = voiceTranscript(message)
      if (!transcript) {
        await this.safeReply(
          message,
          "🎤 这条语音没有转写文本（微信客户端未提供）。请发送文字，或在微信里把语音转成文字后再发。",
        )
        return
      }
      this.logger.info(`语音消息 id=${message.id} 使用微信转写 ${transcript.length} 字`)
      const text = `【语音转写】${transcript}`
      void this.queues
        .run(message.userId, () => this.runTurn(message, text))
        .catch((error) => this.logger.error("处理微信语音消息失败", error))
      return
    }

    await this.safeReply(message, `暂不支持${TYPE_LABEL[message.type]}消息，请发送文字。`)
  }

  private async runTurn(message: InboundMessage, text: string): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) return
    const sessionID = await this.ensureSession(message.userId)
    await this.safeTyping(message.userId)

    const startedAt = Date.now()
    await this.executeTurn(message, sessionID, startedAt, () =>
      this.ctx.session.prompt({
        sessionID,
        text,
        delivery: "queue",
        metadata: {
          source: "wechat",
          wechatUserId: message.userId,
          wechatMessageId: message.id,
          wechatType: message.type,
        },
      }),
    )
  }

  private async runMediaTurn(message: InboundMessage): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) return
    const type = message.type as "image" | "file" | "video"
    const label = MEDIA_LABEL[type]

    let media: DownloadedMedia | null = null
    try {
      media = await this.transport.download(message)
    } catch (error) {
      this.logger.debug("下载微信媒体失败", error)
      media = null
    }
    if (!media) {
      await this.safeReply(message, `⚠️ 下载${label}失败，请重试。`)
      return
    }

    if (media.data.length > this.options.mediaMaxBytes) {
      const mb = Math.max(1, Math.ceil(this.options.mediaMaxBytes / 1024 / 1024))
      await this.safeReply(message, `⚠️ 文件过大（超过 ${mb} MB），请压缩后再发。`)
      return
    }

    let saved
    try {
      saved = await saveInboundMedia(this.paths, message.id, media)
    } catch (error) {
      this.logger.warn("保存微信媒体失败", error)
      await this.safeReply(message, `⚠️ 下载${label}失败，请重试。`)
      return
    }

    const sessionID = await this.ensureSession(message.userId)
    await this.safeTyping(message.userId)

    const raw = message.text.trim()
    const text = raw === "" || raw.startsWith("[") ? `我发送了${label}，请查看附件。` : raw
    const startedAt = Date.now()
    await this.executeTurn(message, sessionID, startedAt, () =>
      this.ctx.session.prompt({
        sessionID,
        text,
        delivery: "queue",
        files: [{ uri: pathToFileURL(saved.path).href, name: saved.name }],
        metadata: {
          source: "wechat",
          wechatUserId: message.userId,
          wechatMessageId: message.id,
          wechatType: message.type,
          wechatMedia: saved.path,
        },
      }),
    )
  }

  private async executeTurn(
    message: InboundMessage,
    sessionID: string,
    startedAt: number,
    start: () => Promise<unknown>,
  ): Promise<void> {
    if (this.stopping || this.abort.signal.aborted) return
    const { promise, cancel, turn } = this.registerTurn(sessionID, message, startedAt)
    this.logger.info(`投递微信消息 id=${message.id} 到会话 ${sessionID}`)

    try {
      await start()
      await promise
      if (!turn.timedOut) {
        await this.deliverReply(message, sessionID, startedAt)
      }
      this.logger.debug(`微信回合完成 id=${message.id} session=${sessionID}`)
    } catch (error) {
      if (this.stopping || this.abort.signal.aborted) return
      cancel()
      const reason = error instanceof Error ? error.message : String(error)
      this.logger.warn(`回合失败 id=${message.id} session=${sessionID}`, reason)
      await this.safeReply(message, `⚠️ 处理失败：${reason}`)
    }
  }

  private async deliverReply(
    message: InboundMessage,
    sessionID: string,
    startedAt: number,
  ): Promise<void> {
    let messages: ReadonlyArray<MessageLike> = []
    for (let attempt = 0; attempt < 5; attempt += 1) {
      messages = (await this.ctx.session.context({ sessionID })) as unknown as ReadonlyArray<MessageLike>
      if (hasAssistantText(messages, startedAt)) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }

    const reply = extractAssistantReply(messages, startedAt)
    const binding = this.getBinding()
    const roots = binding ? [binding.directory, this.paths.mediaDir] : [this.paths.mediaDir]
    const plan = await planOutboundMedia(reply.text, {
      roots,
      maxBytes: this.options.mediaMaxBytes,
    })
    this.logger.info(
      `回复消息 id=${message.id}：文本 ${plan.text.length} 字符，媒体 ${plan.media.length} 个，告警 ${plan.warnings.length} 条`,
    )

    const mediaToSend = plan.media.slice(0, MAX_MEDIA_PER_REPLY)
    const skippedMedia = plan.media.length - mediaToSend.length

    for (const item of mediaToSend) {
      try {
        const data = await fs.readFile(item.path)
        await this.transport.replyMedia(message, {
          kind: item.kind,
          data,
          fileName: path.basename(item.path),
          caption: "",
        })
      } catch (error) {
        this.logger.warn(`发送媒体失败：${item.path}`, error)
      }
    }

    const chunks = chunkText(plan.text, this.options.replyChunkSize)
    for (const chunk of chunks) {
      await this.safeReply(message, chunk)
    }

    for (const warning of plan.warnings) {
      await this.safeReply(message, warning)
    }

    if (skippedMedia > 0) {
      await this.safeReply(message, `⚠️ 单次最多发送 ${MAX_MEDIA_PER_REPLY} 个媒体，已跳过其余 ${skippedMedia} 个。`)
    }
  }

  private async ensureSession(userId: string): Promise<string> {
    const binding = this.getBinding()
    if (!binding) throw new Error("尚未绑定微信")

    if (binding.mode === "shared" && binding.controlSessionID) {
      this.sessionOwners.set(binding.controlSessionID, binding.userId)
      return binding.controlSessionID
    }

    const existing = await this.store.getSession(userId)
    if (existing) {
      try {
        await this.ctx.session.get({ sessionID: existing.sessionID })
        this.sessionOwners.set(existing.sessionID, userId)
        return existing.sessionID
      } catch {
        this.logger.warn(`会话 ${existing.sessionID} 不存在，重新创建`)
      }
    }

    const session = await this.ctx.session.create({
      title: `微信 · ${shortUserId(userId)}`,
      location:
        binding.directory !== this.ctx.location.directory ? { directory: binding.directory } : undefined,
      agent: this.options.agent,
      model: this.options.model,
    })

    const record: SessionRecord = {
      sessionID: session.id,
      mode: binding.mode,
      updatedAt: new Date().toISOString(),
    }
    await this.store.setSession(userId, record)
    this.sessionOwners.set(session.id, userId)
    this.logger.info(`为 ${userId} 创建会话 ${session.id}`)

    if (binding.mode === "shared") {
      await this.setBinding({ ...binding, controlSessionID: session.id, updatedAt: new Date().toISOString() })
    }
    return session.id
  }

  private async handleBridgeCommand(message: InboundMessage, text: string): Promise<boolean> {
    const command = text.split(/\s+/)[0]?.toLowerCase()
    const binding = this.getBinding()
    if (!binding) return false

    if (command === "/help") {
      await this.safeReply(
        message,
        [
          "可用命令：",
          "/new 新建会话",
          "/stop 中断当前任务",
          "/status 查看状态",
          "/help 显示帮助",
        ].join("\n"),
      )
      return true
    }

    if (command === "/new") {
      const session = await this.ctx.session.create({
        title: `微信 · ${shortUserId(message.userId)}`,
        location:
          binding.directory !== this.ctx.location.directory
            ? { directory: binding.directory }
            : undefined,
        agent: this.options.agent,
        model: this.options.model,
      })
      await this.store.setSession(message.userId, {
        sessionID: session.id,
        mode: binding.mode,
        updatedAt: new Date().toISOString(),
      })
      this.sessionOwners.set(session.id, message.userId)
      if (binding.mode === "shared") {
        await this.setBinding({ ...binding, controlSessionID: session.id, updatedAt: new Date().toISOString() })
      }
      await this.safeReply(message, `✅ 已新建会话 ${session.id}`)
      return true
    }

    if (command === "/stop") {
      const sessionID = await this.ensureSession(message.userId)
      await this.ctx.session.interrupt({ sessionID, resume: false })
      await this.safeReply(message, "⏹ 已请求中断当前任务")
      return true
    }

    if (command === "/status") {
      const sessionID = await this.ensureSession(message.userId)
      const status = this.status()
      const lines = [
        `项目：${status.binding?.directory ?? "未绑定"}`,
        `模式：${status.binding?.mode ?? "-"}`,
        `会话：${sessionID}`,
        `桥接：${status.running ? "运行中" : "已停止"}`,
        `待完成回合：${status.pending}`,
        `微信账号：${status.transport.accountId ?? "-"}`,
      ]
      await this.safeReply(message, lines.join("\n"))
      return true
    }

    return false
  }

  private async safeTyping(userId: string): Promise<void> {
    if (!this.options.typing) return
    try {
      await this.transport.sendTyping(userId)
    } catch (error) {
      this.logger.debug("发送 typing 失败", error)
    }
  }

  private async safeReply(message: InboundMessage, text: string): Promise<void> {
    let lastFailure: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.transport.reply(message, text)
        this.lastReplyAt = Date.now()
        return
      } catch (error) {
        lastFailure = error
        this.logger.warn(`回复微信失败（第 ${attempt + 1} 次），将重试`, error)
        await new Promise((resolve) => setTimeout(resolve, 800))
      }
    }

    try {
      await this.transport.sendText(message.userId, text)
      this.lastReplyAt = Date.now()
      return
    } catch (fallbackError) {
      lastFailure = fallbackError
    }

    const reason = lastFailure instanceof Error ? lastFailure.message : String(lastFailure)
    this.lastError = `${new Date().toISOString()} 回复失败 id=${message.id}: ${reason}`
    this.logger.error("回复微信最终失败", lastFailure)
    void this.notifyControl(`⚠️ 微信回复失败（消息 id=${message.id}）：${reason}`)
  }

  async notifyControl(text: string): Promise<void> {
    const sessionID = this.getBinding()?.controlSessionID
    if (!sessionID) return
    try {
      await this.ctx.session.synthetic({ sessionID, text, description: text, resume: false })
    } catch (error) {
      this.logger.debug("发送控制会话通知失败", error)
    }
  }
}

export function shortUserId(userId: string): string {
  const at = userId.indexOf("@")
  const base = at > 0 ? userId.slice(0, at) : userId
  return base.slice(0, 8)
}

/** WeChat occasionally ships a server-side transcript with a voice item. */
export function voiceTranscript(message: InboundMessage): string {
  const voice = message.raw?.voices?.[0]
  const fromItem = voice?.text?.trim()
  if (fromItem && fromItem !== "[voice]") return fromItem

  const fallback = message.text.trim()
  if (fallback && !fallback.startsWith("[")) return fallback
  return ""
}

function hasAssistantText(messages: ReadonlyArray<MessageLike>, after: number): boolean {
  return messages.some(
    (message) =>
      message.type === "assistant" &&
      (message.time?.created ?? 0) >= after &&
      (message.content ?? []).some((part) => part.type === "text" && Boolean(part.text?.trim())),
  )
}
