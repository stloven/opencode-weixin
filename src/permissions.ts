import type { Logger } from "./log.ts"

export type PermissionDecision = "once" | "always" | "reject"

export interface PermissionAsk {
  sessionID: string
  requestID: string
  action: string
  resources: readonly string[]
  message?: string
}

export interface PermissionBrokerDeps {
  logger: Logger
  /** 该 session 归属的微信 userId；非微信会话返回 undefined */
  resolveTarget: (sessionID: string) => string | undefined
  /** 主动发文本给微信用户 */
  send: (userId: string, text: string) => Promise<void>
  /** 调用 ctx.permission.reply */
  reply: (input: {
    sessionID: string
    requestID: string
    decision: PermissionDecision
  }) => Promise<void>
}

/** 通知里最多逐条列出的资源数，超出部分只显示剩余数量。 */
const RESOURCE_LIMIT = 10

const ANSWER_MAP: ReadonlyMap<string, PermissionDecision> = new Map<string, PermissionDecision>([
  ["1", "once"],
  ["允许", "once"],
  ["同意", "once"],
  ["允许一次", "once"],
  ["2", "always"],
  ["总是", "always"],
  ["一直允许", "always"],
  ["总是允许", "always"],
  ["3", "reject"],
  ["拒绝", "reject"],
  ["不允许", "reject"],
  ["否", "reject"],
])

const FEEDBACK: Record<PermissionDecision, string> = {
  once: "✅ 已允许（一次）",
  always: "✅ 已总是允许",
  reject: "✅ 已拒绝",
}

/** 授权请求已被处理后，继续回复 1/2/3 的提醒有效期。 */
const RECENT_TTL_MS = 120_000

const PROCESSED_TEXT = "该授权请求已处理。"

interface PendingPermission {
  sessionID: string
  requestID: string
  action: string
  resources: readonly string[]
  message?: string
}

function formatAsk(ask: PermissionAsk, waiting: number): string {
  const resources = ask.resources
  const lines = ["🔐 需要授权", `操作：${ask.action}`, "资源："]
  for (const resource of resources.slice(0, RESOURCE_LIMIT)) {
    lines.push(`- ${resource}`)
  }
  if (resources.length > RESOURCE_LIMIT) {
    lines.push(`- … 其余 ${resources.length - RESOURCE_LIMIT} 项`)
  }
  const message = ask.message?.trim()
  if (message) lines.push(message)
  lines.push("", "回复 1 = 允许一次", "回复 2 = 总是允许", "回复 3 = 拒绝")
  let text = lines.join("\n")
  if (waiting > 0) text += `\n（还有 ${waiting} 个待审批）`
  return text
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把微信侧的 1/2/3 文本回复转成 OpenCode permission.reply 调用。
 * pending 按微信 userId 分 FIFO 队列，事件与文本两侧都能清理。
 */
export class PermissionBroker {
  private readonly deps: PermissionBrokerDeps
  private readonly pending = new Map<string, PendingPermission[]>()
  /** userId → 最近一次授权请求被处理的时间戳 */
  private readonly recent = new Map<string, number>()

  constructor(deps: PermissionBrokerDeps) {
    this.deps = deps
  }

  /** 返回 true 表示已转发；无 target 时返回 false 且不记录 */
  async asked(ask: PermissionAsk): Promise<boolean> {
    const target = this.deps.resolveTarget(ask.sessionID)
    if (!target) return false
    if (this.find(ask.requestID)) {
      this.deps.logger.debug(`授权请求 ${ask.requestID} 已在队列中，忽略重复事件`)
      return true
    }

    const waiting = this.pendingFor(target)
    this.queueFor(target).push({
      sessionID: ask.sessionID,
      requestID: ask.requestID,
      action: ask.action,
      resources: [...ask.resources],
      message: ask.message,
    })

    try {
      await this.deps.send(target, formatAsk(ask, waiting))
      return true
    } catch (error) {
      this.remove(ask.requestID)
      this.deps.logger.warn(`发送授权通知失败：${ask.requestID}`, error)
      return false
    }
  }

  /** permission.replied 事件到达时清理本地 pending */
  async replied(input: { sessionID: string; requestID: string }): Promise<void> {
    const target = this.deps.resolveTarget(input.sessionID)
    if (target) this.rememberRecent(target)
    if (this.remove(input.requestID)) {
      this.deps.logger.debug(`授权请求 ${input.requestID} 已由事件清理`)
    }
  }

  /** 消费用户文本；命中返回 true。1=once，2=always，3=reject */
  async tryAnswer(userId: string, text: string): Promise<boolean> {
    const queue = this.pending.get(userId)
    const decision = ANSWER_MAP.get(text.trim().toLowerCase())

    if (!queue || queue.length === 0) {
      if (decision && this.recentHit(userId)) {
        await this.notify(userId, PROCESSED_TEXT)
        return true
      }
      return false
    }

    if (!decision) return false

    const item = queue[0]
    if (!item) return false

    try {
      await this.deps.reply({
        sessionID: item.sessionID,
        requestID: item.requestID,
        decision,
      })
      await this.notify(userId, FEEDBACK[decision])
    } catch (error) {
      this.deps.logger.warn(`授权回复失败：${item.requestID}`, error)
      await this.notify(userId, `⚠️ 授权回复失败：${errorText(error)}`)
    } finally {
      this.remove(item.requestID)
      this.rememberRecent(userId)
    }
    return true
  }

  pendingFor(userId: string): number {
    return this.pending.get(userId)?.length ?? 0
  }

  pendingCount(): number {
    let total = 0
    for (const queue of this.pending.values()) total += queue.length
    return total
  }

  clear(): void {
    this.pending.clear()
    this.recent.clear()
  }

  private rememberRecent(userId: string): void {
    this.recent.set(userId, Date.now())
  }

  private recentHit(userId: string): boolean {
    const at = this.recent.get(userId)
    if (at === undefined) return false
    if (Date.now() - at > RECENT_TTL_MS) {
      this.recent.delete(userId)
      return false
    }
    return true
  }

  private queueFor(userId: string): PendingPermission[] {
    let queue = this.pending.get(userId)
    if (!queue) {
      queue = []
      this.pending.set(userId, queue)
    }
    return queue
  }

  private find(requestID: string): PendingPermission | undefined {
    for (const queue of this.pending.values()) {
      const match = queue.find((item) => item.requestID === requestID)
      if (match) return match
    }
    return undefined
  }

  private remove(requestID: string): boolean {
    for (const [userId, queue] of this.pending) {
      const index = queue.findIndex((item) => item.requestID === requestID)
      if (index === -1) continue
      queue.splice(index, 1)
      if (queue.length === 0) this.pending.delete(userId)
      return true
    }
    return false
  }

  private async notify(userId: string, text: string): Promise<void> {
    try {
      await this.deps.send(userId, text)
    } catch (error) {
      this.deps.logger.warn("发送授权反馈失败", error)
    }
  }
}
