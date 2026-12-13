import fs from "node:fs/promises"

import QRCode from "qrcode"

import type { Plugin } from "@opencode/plugin"

import { Bridge } from "./bridge.ts"
import type { ResolvedOptions, SessionMode } from "./config.ts"
import { FileLock, isProcessAlive, readLockInfo } from "./lock.ts"
import type { Logger } from "./log.ts"
import { pruneMedia } from "./media.ts"
import { ensureStateDirs, type Paths } from "./paths.ts"
import type { Binding, StateStore } from "./store.ts"
import { WechatSdkTransport, type Credentials, type LoginEvent, type OutboundMediaContent, type Transport } from "./transport.ts"

export interface RuntimeDeps {
  ctx: Plugin.Context
  options: ResolvedOptions
  paths: Paths
  store: StateStore
  logger: Logger
}

export class Runtime {
  private readonly ctx: Plugin.Context
  private readonly options: ResolvedOptions
  private readonly paths: Paths
  private readonly store: StateStore
  readonly logger: Logger
  private readonly transport: Transport

  private bridge?: Bridge
  private lock?: FileLock
  private binding?: Binding
  private loginInFlight = false
  private loginCancelled = false
  private loginGeneration = 0
  private disposed = false

  constructor(deps: RuntimeDeps) {
    this.ctx = deps.ctx
    this.options = deps.options
    this.paths = deps.paths
    this.store = deps.store
    this.logger = deps.logger
    this.transport = new WechatSdkTransport({
      storageDir: deps.paths.storageDir,
      botAgent: deps.options.botAgent,
      logLevel: deps.options.logLevel,
      verifyPin: deps.options.verifyPin,
      logger: deps.logger.child("transport"),
    })
  }

  async init(): Promise<void> {
    await ensureStateDirs(this.paths)
    try {
      const removed = await pruneMedia(this.paths, 7 * 24 * 3600 * 1000)
      if (removed > 0) this.logger.debug(`已清理 ${removed} 个过期媒体文件`)
    } catch (error) {
      this.logger.debug("清理过期媒体文件失败", error)
    }
    this.binding = await this.store.readBinding()
    this.logger.info(
      `插件加载：mode=${this.binding?.mode ?? "未绑定"} directory=${this.binding?.directory ?? "-"} log=${this.paths.pluginLog}`,
    )

    if (!this.options.enabled) {
      this.logger.info("插件已禁用")
      return
    }

    if (!this.binding) {
      this.logger.info("尚未绑定微信，运行 /wx-login 扫码")
      return
    }

    if (!(await this.transport.ensureCredentials())) {
      this.logger.warn("绑定记录存在，但微信凭据不可用；请运行 /wx-login")
      return
    }

    await this.tryStartPolling()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.loginCancelled = true
    this.loginGeneration += 1
    this.bridge?.stop()
    this.bridge = undefined
    this.transport.stop()
    await this.lock?.release()
    this.lock = undefined
  }

  kickLogin(sessionID: string, mode: SessionMode): void {
    void this.login(sessionID, mode).catch((error) => {
      this.logger.error("登录流程失败", error)
      void this.notify(sessionID, `❌ 登录失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  async login(sessionID: string, mode: SessionMode): Promise<void> {
    if (this.disposed) return
    if (this.loginInFlight) {
      await this.notify(sessionID, "登录已经进行中，请用手机扫描上一条消息里的二维码")
      return
    }

    if (this.binding && this.bridge?.running) {
      await this.notify(
        sessionID,
        `已经绑定到 ${this.binding.directory}。如需重新绑定，请先运行 /wx-logout。`,
      )
      return
    }

    const lock = this.lock ?? (await this.acquireLock(this.ctx.location.directory))
    if (!lock) {
      const owner = await readLockInfo(this.paths.lockFile)
      await this.notify(
        sessionID,
        `另一个 OpenCode 实例正在持有微信长轮询锁${owner?.directory ? `（${owner.directory}）` : ""}。请先在那里运行 /wx-logout，或关闭该实例。`,
      )
      return
    }
    this.lock = lock

    this.loginInFlight = true
    this.loginCancelled = false
    const generation = (this.loginGeneration += 1)
    try {
      await this.notify(sessionID, "正在获取微信登录二维码…")

      let connected: Credentials | undefined
      await this.transport.login((event) => {
        if (this.loginCancelled || generation !== this.loginGeneration) return
        void this.handleLoginEvent(sessionID, event)
        if (event.kind === "connected") connected = event.credentials
      })

      if (this.loginCancelled || this.disposed || generation !== this.loginGeneration) {
        await this.transport.clearCredentials()
        await this.lock?.release()
        this.lock = undefined
        return
      }

      if (!connected) throw new Error("登录结束但没有拿到凭据")

      const binding: Binding = {
        version: 1,
        accountId: connected.accountId,
        userId: connected.userId,
        baseUrl: connected.baseUrl,
        projectID: this.ctx.location.project.id,
        directory: this.ctx.location.directory,
        controlSessionID: sessionID,
        mode,
        allowFrom: [...new Set([connected.userId, ...this.options.allowFrom])],
        updatedAt: new Date().toISOString(),
      }
      await this.store.writeBinding(binding)
      await this.store.clearSessions()
      this.binding = binding

      await this.notify(
        sessionID,
        [
          "✅ 已连接到微信。",
          "",
          `绑定目录：${binding.directory}`,
          `会话模式：${binding.mode === "shared" ? "共享（接着当前会话）" : "专用（每个微信用户独立会话）"}`,
          "",
          "现在请打开微信，给 ClawBot 发一条消息来激活会话。",
        ].join("\n"),
      )

      await this.startBridge()
    } catch (error) {
      if (!this.bridge?.running) {
        await this.lock?.release()
        this.lock = undefined
      }
      throw error
    } finally {
      this.loginInFlight = false
    }
  }

  async use(sessionID: string, mode: SessionMode): Promise<void> {
    const binding = (await this.store.readBinding()) ?? this.binding
    if (!binding) {
      await this.notify(sessionID, "尚未绑定微信，请先运行 /wx-login")
      return
    }
    if (!(await this.transport.hasCredentials())) {
      await this.notify(sessionID, "微信凭据缺失，请重新运行 /wx-login")
      return
    }

    if (!this.lock) {
      const lock = await this.acquireLock(this.ctx.location.directory)
      if (!lock) {
        const owner = await readLockInfo(this.paths.lockFile)
        await this.notify(
          sessionID,
          `另一个 OpenCode 实例正在持有微信长轮询锁${owner?.directory ? `（${owner.directory}）` : ""}。请先在那里运行 /wx-logout。`,
        )
        return
      }
      this.lock = lock
    }

    const next: Binding = {
      ...binding,
      projectID: this.ctx.location.project.id,
      directory: this.ctx.location.directory,
      controlSessionID: sessionID,
      mode,
      allowFrom: [...new Set([binding.userId, ...this.options.allowFrom])],
      updatedAt: new Date().toISOString(),
    }
    await this.store.writeBinding(next)
    await this.store.clearSessions()
    this.binding = next

    if (!this.bridge?.running) {
      await this.startBridge()
    }

    await this.notify(
      sessionID,
      `✅ 微信已切换到当前目录：${next.directory}（${next.mode === "shared" ? "共享" : "专用"}）`,
    )
  }

  async logout(sessionID: string): Promise<void> {
    this.loginCancelled = true
    this.loginGeneration += 1

    if (!this.lock) {
      await this.notify(
        sessionID,
        "当前实例没有持有微信长轮询锁；请到正在轮询的实例里运行 /wx-logout。",
      )
      return
    }

    this.bridge?.stop()
    this.bridge = undefined
    this.transport.stop()
    await this.transport.clearCredentials()
    await this.store.clearBinding()
    await this.store.clearSessions()
    await this.lock?.release()
    this.lock = undefined
    this.binding = undefined

    await this.notify(sessionID, "✅ 已解除微信绑定并清除凭据")
  }

  async statusText(): Promise<string> {
    const binding = (await this.store.readBinding()) ?? this.binding
    const transport = this.transport.status()
    const bridge = this.bridge?.status()
    const lock = await readLockInfo(this.paths.lockFile)
    const lockActive = lock
      ? Date.now() - lock.heartbeat < 90_000 && isProcessAlive(lock.pid)
      : false
    const polling = bridge?.running
      ? "运行中"
      : lockActive
        ? `运行中（pid=${lock?.pid}）`
        : "停止"

    return [
      `插件：${this.options.enabled ? "启用" : "禁用"}`,
      `登录：${transport.loggedIn ? "是" : "否"}`,
      `微信账号：${transport.accountId ?? "-"}`,
      `绑定目录：${binding?.directory ?? "-"}`,
      `会话模式：${binding?.mode ?? "-"}`,
      `轮询：${polling}`,
      `待完成回合：${bridge?.pending ?? 0}`,
      `媒体：${this.options.media ? "开" : "关"}`,
      `远程审批：${this.options.remotePermission ? "开" : "关"}`,
      `表单转发：${this.options.forms ? "开" : "关"}`,
      `待审批/待填表单：${bridge?.pendingPermissions ?? 0}/${bridge?.pendingForms ?? 0}`,
      `最近入站：${formatTime(bridge?.lastInboundAt)}`,
      `最近回复：${formatTime(bridge?.lastReplyAt)}`,
      `最近错误：${bridge?.lastError ?? "-"}`,
      `日志：${this.paths.pluginLog}`,
      `锁持有者：${lock ? `pid=${lock.pid} ${lock.directory}` : "无"}`,
      `白名单：${binding?.allowFrom.join(", ") || "-"}`,
      `二维码文件：${this.paths.qrPng}`,
    ].join("\n")
  }

  get mediaMaxBytes(): number {
    return this.options.mediaMaxBytes
  }

  get mediaRoots(): string[] {
    const binding = this.binding
    return binding ? [binding.directory, this.paths.mediaDir] : [this.paths.mediaDir]
  }

  /** 发送工具使用：会话对应的微信用户。 */
  resolveWechatUser(sessionID: string): string | undefined {
    return this.bridge?.resolveWechatUser(sessionID)
  }

  /** 发送工具使用：向微信用户推送媒体文件。 */
  async sendWechatMedia(userId: string, content: OutboundMediaContent): Promise<void> {
    if (!this.bridge?.running) throw new Error("微信桥接未运行，无法发送文件")
    await this.bridge.sendMediaToUser(userId, content)
  }

  async notify(sessionID: string, text: string): Promise<void> {
    try {
      await this.ctx.session.synthetic({ sessionID, text, description: text, resume: false })
    } catch (error) {
      this.logger.debug("向会话发送通知失败", error)
    }
  }

  /** Last lines of the persistent plugin log, for `/wx-log`. */
  async logTail(lines = 40): Promise<string> {
    try {
      const raw = await fs.readFile(this.paths.pluginLog, "utf8")
      const tail = raw.trimEnd().split("\n").slice(-Math.max(1, lines))
      return [`日志：${this.paths.pluginLog}`, "", ...tail].join("\n")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return `还没有日志：${this.paths.pluginLog}`
      }
      return `读取日志失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  private async handleLoginEvent(sessionID: string, event: LoginEvent): Promise<void> {
    if (this.loginCancelled || this.disposed) return
    if (event.kind === "qr") {
      try {
        const raw = await QRCode.toString(event.url, {
          type: "terminal",
          small: true,
          margin: 1,
        })
        const ascii = raw.replace(/\x1b\[[0-9;]*m/g, "")
        await QRCode.toFile(this.paths.qrPng, event.url, { width: 512, margin: 2 })
        await this.notify(
          sessionID,
          [
            "请用微信扫描下面的二维码：",
            "",
            ascii,
            "",
            `二维码也保存到了：${this.paths.qrPng}`,
          ].join("\n"),
        )
      } catch (error) {
        this.logger.warn("渲染二维码失败", error)
        await this.notify(sessionID, `请用微信打开以下链接完成授权：\n${event.url}`)
      }
      return
    }

    if (event.kind === "scanned") {
      await this.notify(sessionID, "已扫码，请在手机上确认授权。")
      return
    }

    if (event.kind === "expired") {
      await this.notify(sessionID, "二维码已过期，正在重新获取…")
      return
    }

    await this.notify(sessionID, "已确认授权，正在保存凭据…")
  }

  private async tryStartPolling(): Promise<void> {
    const binding = this.binding
    if (!binding) return

    const lock = await this.acquireLock(binding.directory)
    if (!lock) {
      const owner = await readLockInfo(this.paths.lockFile)
      this.logger.info(
        `另一个实例持有微信长轮询锁${owner?.directory ? `（${owner.directory}）` : ""}，本实例只提供命令`,
      )
      return
    }
    this.lock = lock

    try {
      await this.startBridge()
    } catch (error) {
      this.logger.error("启动微信桥接失败", error)
      await this.lock?.release()
      this.lock = undefined
    }
  }

  private async startBridge(): Promise<void> {
    if (this.bridge?.running) return

    const bridge = new Bridge({
      ctx: this.ctx,
      options: this.options,
      paths: this.paths,
      store: this.store,
      transport: this.transport,
      logger: this.logger.child("bridge"),
      getBinding: () => this.binding,
      setBinding: async (binding) => {
        this.binding = binding
        await this.store.writeBinding(binding)
      },
    })

    await bridge.start()
    this.bridge = bridge
  }

  private async acquireLock(directory: string): Promise<FileLock | null> {
    return FileLock.acquire(this.paths.lockFile, { directory })
  }
}

function formatTime(value?: number): string {
  if (!value) return "-"
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}
