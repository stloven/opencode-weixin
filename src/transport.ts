import crypto from "node:crypto"

import { WeChatBot, type Credentials, type IncomingMessage, type SendContent } from "@wechatbot/wechatbot"
import { STORAGE_KEYS } from "@wechatbot/wechatbot/storage"

import type { LogLevel } from "./config.ts"
import type { Logger } from "./log.ts"

export type { Credentials }

export type InboundType = "text" | "image" | "voice" | "file" | "video"

export interface InboundMessage {
  id: string
  userId: string
  text: string
  type: InboundType
  raw: IncomingMessage
}

/** 已下载的入站媒体。 */
export interface DownloadedMedia {
  data: Buffer
  type: "image" | "file" | "video" | "voice"
  fileName?: string
  format?: string
}

/** 待发送的出站媒体。 */
export interface OutboundMediaContent {
  kind: "image" | "file" | "video"
  data: Buffer
  fileName?: string
  caption?: string
}

export type LoginEvent =
  | { kind: "qr"; url: string }
  | { kind: "scanned" }
  | { kind: "expired" }
  | { kind: "connected"; credentials: Credentials }

export interface TransportStatus {
  loggedIn: boolean
  accountId?: string
  userId?: string
  baseUrl?: string
}

export interface TransportHooks {
  onError?: (error: unknown) => void
  onSessionExpired?: () => void
}

export interface Transport {
  hasCredentials(): Promise<boolean>
  ensureCredentials(): Promise<boolean>
  login(onEvent: (event: LoginEvent) => void): Promise<Credentials>
  start(onMessage: (message: InboundMessage) => Promise<void>, hooks?: TransportHooks): Promise<void>
  stop(): void
  clearCredentials(): Promise<void>
  sendText(userId: string, text: string): Promise<void>
  reply(message: InboundMessage, text: string): Promise<void>
  download(message: InboundMessage): Promise<DownloadedMedia | null>
  sendMedia(userId: string, content: OutboundMediaContent): Promise<void>
  replyMedia(message: InboundMessage, content: OutboundMediaContent): Promise<void>
  sendTyping(userId: string): Promise<void>
  status(): TransportStatus
}

export interface TransportOptions {
  storageDir: string
  botAgent: string
  logLevel: LogLevel
  verifyPin: boolean
  logger: Logger
  /** Override the iLink API base URL (tests, or a compatible proxy). */
  baseUrl?: string
}

function messageId(message: IncomingMessage): string {
  if (message.messageId) return message.messageId
  return crypto
    .createHash("sha1")
    .update(`${message.userId}|${message.timestamp.toISOString()}|${message.type}|${message.text}`)
    .digest("hex")
}

/** 把内部出站媒体映射为 SDK 的 SendContent。 */
export function toSendContent(content: OutboundMediaContent): SendContent {
  switch (content.kind) {
    case "image":
      return { image: content.data, caption: content.caption }
    case "video":
      return { video: content.data, caption: content.caption }
    case "file":
      return { file: content.data, fileName: content.fileName ?? "file.bin", caption: content.caption }
  }
}

export class WechatSdkTransport implements Transport {
  private readonly options: TransportOptions
  private readonly logger: Logger
  private bot: WeChatBot
  private credentials?: Credentials
  private running = false
  private registered = false
  private handler?: (message: InboundMessage) => Promise<void>
  private hooks: TransportHooks = {}

  constructor(options: TransportOptions) {
    this.options = options
    this.logger = options.logger
    this.bot = this.createBot()
  }

  private createBot(): WeChatBot {
    return new WeChatBot({
      storage: "file",
      storageDir: this.options.storageDir,
      baseUrl: this.options.baseUrl,
      autoRelogin: false,
      verifyPin: this.options.verifyPin,
      botAgent: this.options.botAgent,
      logLevel: this.options.logLevel,
    })
  }

  async hasCredentials(): Promise<boolean> {
    return this.bot.storage.has(STORAGE_KEYS.CREDENTIALS)
  }

  /**
   * Load stored credentials into the SDK without starting a QR login.
   *
   * The SDK keeps credentials in memory; a fresh transport (for example after
   * OpenCode reloads the plugin) has none until `login()` or `start()` loads
   * them. Calling `login()` with valid stored credentials returns immediately.
   */
  async ensureCredentials(): Promise<boolean> {
    if (this.credentials) return true
    if (!(await this.hasCredentials())) return false

    try {
      this.credentials = await this.bot.login({
        callbacks: {
          onQrUrl: () => {
            throw new Error("本地微信凭据无效，请重新运行 /wx-login")
          },
        },
      })
      return true
    } catch (error) {
      this.logger.warn("加载本地微信凭据失败", error)
      return false
    }
  }

  async login(onEvent: (event: LoginEvent) => void): Promise<Credentials> {
    const credentials = await this.bot.login({
      callbacks: {
        onQrUrl: (url) => {
          onEvent({ kind: "qr", url })
        },
        onScanned: () => {
          onEvent({ kind: "scanned" })
        },
        onExpired: () => {
          onEvent({ kind: "expired" })
        },
        onVerifyCode: () => {
          throw new Error("微信要求输入配对验证码；当前版本不支持交互式输入，请在手机上取消后重试")
        },
      },
    })

    this.credentials = credentials
    onEvent({ kind: "connected", credentials })
    return credentials
  }

  async start(
    onMessage: (message: InboundMessage) => Promise<void>,
    hooks: TransportHooks = {},
  ): Promise<void> {
    this.handler = onMessage
    this.hooks = hooks

    if (!this.registered) {
      this.bot.onMessage(async (message) => {
        const inbound: InboundMessage = {
          id: messageId(message),
          userId: message.userId,
          text: message.text,
          type: message.type,
          raw: message,
        }
        this.logger.debug(`inbound ${inbound.type} from ${inbound.userId} id=${inbound.id}`)
        await this.handler?.(inbound)
      })

      this.bot.on("session:expired", () => {
        this.logger.warn("微信会话已过期，需要重新扫码")
        this.hooks.onSessionExpired?.()
      })

      this.bot.on("error", (error) => {
        this.logger.warn("微信 SDK 报错", error)
        this.hooks.onError?.(error)
      })

      this.registered = true
    }

    if (this.running) return

    if (!(await this.ensureCredentials())) {
      throw new Error("尚未登录微信，请先运行 /wx-login")
    }

    this.running = true
    void this.bot.start().catch((error) => {
      this.running = false
      this.logger.error("微信长轮询退出", error)
      this.hooks.onError?.(error)
    })
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    this.bot.stop()
  }

  async clearCredentials(): Promise<void> {
    await this.bot.storage.delete(STORAGE_KEYS.CREDENTIALS)
    await this.bot.storage.delete(STORAGE_KEYS.CURSOR)
    await this.bot.storage.delete(STORAGE_KEYS.CONTEXT_TOKENS)
    await this.bot.storage.delete(STORAGE_KEYS.TYPING_TICKETS)
    this.credentials = undefined
    this.bot = this.createBot()
    this.registered = false
    this.running = false
  }

  async sendText(userId: string, text: string): Promise<void> {
    await this.bot.send(userId, text)
  }

  async reply(message: InboundMessage, text: string): Promise<void> {
    await this.bot.reply(message.raw, text)
  }

  async download(message: InboundMessage): Promise<DownloadedMedia | null> {
    const media = await this.bot.download(message.raw)
    if (!media) return null
    return {
      data: media.data,
      type: media.type,
      fileName: media.fileName,
      format: media.format,
    }
  }

  async replyMedia(message: InboundMessage, content: OutboundMediaContent): Promise<void> {
    await this.bot.reply(message.raw, toSendContent(content))
  }

  async sendMedia(userId: string, content: OutboundMediaContent): Promise<void> {
    await this.bot.send(userId, toSendContent(content))
  }

  async sendTyping(userId: string): Promise<void> {
    await this.bot.sendTyping(userId)
  }

  status(): TransportStatus {
    const credentials = this.credentials ?? this.bot.getCredentials()
    return {
      loggedIn: Boolean(credentials),
      accountId: credentials?.accountId,
      userId: credentials?.userId,
      baseUrl: credentials?.baseUrl,
    }
  }
}
