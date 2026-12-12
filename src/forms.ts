import type { Logger } from "./log.ts"

export interface FormOption {
  value: string
  label: string
  description?: string
}

export interface FormField {
  key: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external"
  options?: readonly FormOption[]
  minimum?: number
  maximum?: number
  default?: unknown
}

export interface FormAsk {
  formID: string
  sessionID: string
  title: string
  fields: readonly FormField[]
}

export type FormAnswer = Record<string, string | number | boolean | string[]>

export interface FormBrokerDeps {
  logger: Logger
  resolveTarget: (sessionID: string) => string | undefined
  send: (userId: string, text: string) => Promise<void>
  reply: (input: { sessionID: string; formID: string; answer: FormAnswer }) => Promise<void>
  cancel: (input: { sessionID: string; formID: string }) => Promise<void>
  timeoutMs: number
}

interface PendingForm {
  ask: FormAsk
  userId: string
  fields: readonly FormField[]
  index: number
  answer: FormAnswer
  timer?: NodeJS.Timeout
  prompted: boolean
}

type ParsedValue = string | number | boolean | string[]
type ParseResult = { ok: true; value: ParsedValue } | { ok: false; message: string }

const INVALID_INPUT = "没看懂，请重新输入。"
const REQUIRED_INPUT = "该项为必填，请重新输入"

const TRUE_WORDS = new Set(["1", "是", "y", "yes", "true", "允许"])
const FALSE_WORDS = new Set(["0", "否", "n", "no", "false", "拒绝"])

function fieldTitle(field: FormField): string {
  const title = field.title?.trim()
  return title && title !== "" ? title : field.key
}

function optionLabel(option: FormOption): string {
  return option.description && option.description !== ""
    ? `${option.label} — ${option.description}`
    : option.label
}

function matchOption(field: FormField, token: string): FormOption | undefined {
  const options = field.options ?? []
  if (/^\d+$/.test(token)) {
    const index = Number(token)
    if (index >= 1 && index <= options.length) return options[index - 1]
  }
  return options.find(
    (option) => option.label === token || option.value === token || optionLabel(option) === token,
  )
}

/** 只把全角数字归一化为半角，其他全角字符保持原样。 */
function normalizeDigits(input: string): string {
  return input.replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
}

/** 非必填字段是否允许直接空输入跳过。 */
function canSkip(field: FormField): boolean {
  return (
    field.type === "number" ||
    field.type === "integer" ||
    field.type === "multiselect" ||
    (field.options ?? []).length > 0
  )
}

function parseInteger(value: number): boolean {
  return Number.isInteger(value)
}

function parseField(field: FormField, input: string): ParseResult {
  const options = field.options ?? []

  switch (field.type) {
    case "string": {
      if (options.length > 0) {
        if (input === "") {
          return field.required ? { ok: false, message: REQUIRED_INPUT } : { ok: true, value: "" }
        }
        const option = matchOption(field, input)
        if (!option) return { ok: false, message: INVALID_INPUT }
        return { ok: true, value: option.value }
      }
      if (input === "" && field.required) return { ok: false, message: REQUIRED_INPUT }
      return { ok: true, value: input }
    }

    case "number":
    case "integer": {
      if (input === "") return { ok: false, message: "请回复一个有效数字" }
      const value = Number(input)
      if (!Number.isFinite(value)) return { ok: false, message: "请回复一个有效数字" }
      if (field.type === "integer" && !parseInteger(value)) {
        return { ok: false, message: "请输入一个整数" }
      }
      if (field.minimum !== undefined && value < field.minimum) {
        return { ok: false, message: `数值不能小于 ${field.minimum}` }
      }
      if (field.maximum !== undefined && value > field.maximum) {
        return { ok: false, message: `数值不能大于 ${field.maximum}` }
      }
      return { ok: true, value }
    }

    case "boolean": {
      const token = input.toLowerCase()
      if (TRUE_WORDS.has(token)) return { ok: true, value: true }
      if (FALSE_WORDS.has(token)) return { ok: true, value: false }
      return { ok: false, message: INVALID_INPUT }
    }

    case "multiselect": {
      const tokens = input.split(/[,，\s]+/).filter((token) => token !== "")
      if (tokens.length === 0) {
        return field.required ? { ok: false, message: REQUIRED_INPUT } : { ok: false, message: INVALID_INPUT }
      }
      const values: string[] = []
      for (const token of tokens) {
        if (options.length > 0) {
          const option = matchOption(field, token)
          if (!option) return { ok: false, message: INVALID_INPUT }
          if (!values.includes(option.value)) values.push(option.value)
        } else if (!values.includes(token)) {
          values.push(token)
        }
      }
      return { ok: true, value: values }
    }

    default:
      return { ok: false, message: INVALID_INPUT }
  }
}

function buildPrompt(ask: FormAsk, fields: readonly FormField[], index: number): string {
  const field = fields[index]
  if (!field) return ""
  const lines: string[] = []
  const step = fields.length > 1 ? `（第 ${index + 1}/${fields.length} 项）` : ""
  const title = fieldTitle(field)
  lines.push(`📋 ${ask.title}${step}`)
  if ((field.options ?? []).length > 0) {
    lines.push(`请选择（回复序号）：${title}`)
  } else {
    lines.push(`请输入 ${title}`)
  }
  if (field.description && field.description !== "") lines.push(field.description)
  for (const [optionIndex, option] of (field.options ?? []).entries()) {
    lines.push(`${optionIndex + 1}. ${optionLabel(option)}`)
  }
  if (field.type === "multiselect") lines.push("可多选，用逗号分隔序号")
  lines.push("回复 /cancel 取消")
  return lines.join("\n")
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Forwards OpenCode form (question) requests to WeChat and walks the user
 * through the fields one answer at a time.
 */
export class FormBroker {
  private readonly pendingByForm = new Map<string, PendingForm>()
  private readonly queues = new Map<string, PendingForm[]>()

  private readonly deps: FormBrokerDeps

  constructor(deps: FormBrokerDeps) {
    this.deps = deps
  }

  async created(ask: FormAsk): Promise<boolean> {
    if (this.pendingByForm.has(ask.formID)) return true

    const userId = this.deps.resolveTarget(ask.sessionID)
    if (!userId) return false

    const fields = ask.fields.filter((field) => field.hidden !== true && field.type !== "external")
    if (fields.length === 0) {
      await this.sendText(userId, `📋 表单「${ask.title}」需要在终端完成。`)
      return false
    }

    const pending: PendingForm = {
      ask,
      userId,
      fields,
      index: 0,
      answer: {},
      prompted: false,
    }

    const existing = this.queues.get(userId)
    const shouldPrompt = !existing || existing.length === 0
    if (existing) existing.push(pending)
    else this.queues.set(userId, [pending])
    this.pendingByForm.set(ask.formID, pending)

    if (shouldPrompt) await this.sendPrompt(pending)
    return true
  }

  async replied(input: { formID: string }): Promise<void> {
    const pending = this.pendingByForm.get(input.formID)
    if (!pending) return
    this.remove(pending)
    await this.promptNext(pending.userId)
  }

  async cancelled(input: { formID: string }): Promise<void> {
    const pending = this.pendingByForm.get(input.formID)
    if (!pending) return
    this.remove(pending)
    await this.promptNext(pending.userId)
  }

  async tryAnswer(userId: string, text: string): Promise<boolean> {
    const pending = this.queues.get(userId)?.[0]
    if (!pending) return false

    const input = normalizeDigits(text.trim())

    if (input.toLowerCase() === "/cancel") {
      try {
        await this.deps.cancel({ sessionID: pending.ask.sessionID, formID: pending.ask.formID })
      } catch (error) {
        this.deps.logger.warn("failed to cancel form", error)
      }
      this.remove(pending)
      await this.sendText(userId, `已取消表单「${pending.ask.title}」`)
      await this.promptNext(userId)
      return true
    }

    // 其他斜杠命令交给 bridge 处理，表单激活时不吞掉。
    if (input.startsWith("/")) return false

    const field = pending.fields[pending.index]
    if (!field) return false

    if (input === "" && field.required !== true && canSkip(field)) {
      return this.advance(pending)
    }

    const result = parseField(field, input)
    if (!result.ok) {
      await this.sendText(userId, result.message)
      return true
    }

    return this.advance(pending, { key: field.key, value: result.value })
  }

  pendingFor(userId: string): number {
    return this.queues.get(userId)?.length ?? 0
  }

  pendingCount(): number {
    return this.pendingByForm.size
  }

  clear(): void {
    for (const pending of this.pendingByForm.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer)
        pending.timer = undefined
      }
    }
    this.pendingByForm.clear()
    this.queues.clear()
  }

  private async advance(
    pending: PendingForm,
    answer?: { key: string; value: ParsedValue },
  ): Promise<boolean> {
    if (answer) pending.answer[answer.key] = answer.value
    pending.index += 1

    if (pending.index < pending.fields.length) {
      await this.sendPrompt(pending)
      return true
    }

    this.remove(pending)
    try {
      await this.deps.reply({
        sessionID: pending.ask.sessionID,
        formID: pending.ask.formID,
        answer: pending.answer,
      })
      await this.sendText(pending.userId, `✅ 表单「${pending.ask.title}」已提交`)
    } catch (error) {
      await this.sendText(pending.userId, `⚠️ 表单提交失败：${errorMessage(error)}`)
    }
    await this.promptNext(pending.userId)
    return true
  }

  private async expire(pending: PendingForm): Promise<void> {
    if (this.pendingByForm.get(pending.ask.formID) !== pending) return
    this.remove(pending)
    try {
      await this.deps.cancel({ sessionID: pending.ask.sessionID, formID: pending.ask.formID })
    } catch (error) {
      this.deps.logger.warn("failed to cancel timed out form", error)
    }
    await this.sendText(pending.userId, `⌛ 表单「${pending.ask.title}」已取消（超时），请重新发起。`)
    await this.promptNext(pending.userId)
  }

  private async sendPrompt(pending: PendingForm): Promise<void> {
    if (this.deps.timeoutMs > 0 && !pending.timer) {
      pending.timer = setTimeout(() => void this.expire(pending), this.deps.timeoutMs)
      pending.timer.unref()
    }
    pending.prompted = true
    await this.sendText(pending.userId, buildPrompt(pending.ask, pending.fields, pending.index))
  }

  private async promptNext(userId: string): Promise<void> {
    const next = this.queues.get(userId)?.[0]
    if (next && !next.prompted) await this.sendPrompt(next)
  }

  private remove(pending: PendingForm): void {
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    this.pendingByForm.delete(pending.ask.formID)

    const queue = this.queues.get(pending.userId)
    if (!queue) return
    const index = queue.indexOf(pending)
    if (index >= 0) queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(pending.userId)
  }

  private async sendText(userId: string, text: string): Promise<void> {
    try {
      await this.deps.send(userId, text)
    } catch (error) {
      this.deps.logger.warn("failed to send form message", error)
    }
  }
}
