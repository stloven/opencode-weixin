export interface MessageLike {
  type: string
  time?: { created?: number }
  content?: ReadonlyArray<{ type: string; text?: string }>
  error?: { message?: string } | null
  finish?: string
  outcome?: string
}

export interface AssistantReply {
  text: string
  error?: string
  finish?: string
}

const EMPTY_REPLY = "（本轮没有文本输出）"

/**
 * Pick the last assistant message created after `after` and join its text
 * parts. Intermediate tool-loop assistant messages are ignored in favour of
 * the last one that actually contains text.
 */
export function extractAssistantReply(
  messages: ReadonlyArray<MessageLike>,
  after: number,
): AssistantReply {
  const assistants = messages
    .filter((message) => message.type === "assistant" && (message.time?.created ?? 0) >= after)
    .sort((left, right) => (left.time?.created ?? 0) - (right.time?.created ?? 0))

  const last = assistants.at(-1)
  if (last?.error?.message) {
    return { text: `⚠️ 执行失败：${last.error.message}`, error: last.error.message, finish: last.finish }
  }

  for (let index = assistants.length - 1; index >= 0; index -= 1) {
    const assistant = assistants[index]
    if (!assistant?.content) continue
    const text = assistant.content
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("")
      .trim()
    if (text) {
      return { text, finish: assistant.finish }
    }
  }

  const idle = messages
    .filter((message) => message.type === "idle" && (message.time?.created ?? 0) >= after)
    .at(-1)
  if (idle?.outcome === "failed" && idle.error?.message) {
    return { text: `⚠️ 执行失败：${idle.error.message}`, error: idle.error.message }
  }
  if (idle?.outcome === "interrupted") {
    return { text: "⏹ 本轮执行已中断" }
  }

  return { text: EMPTY_REPLY }
}

/**
 * Split a reply into iLink-friendly chunks without breaking a line when it can
 * be avoided. Very long single lines are hard-split.
 */
export function chunkText(text: string, limit: number): string[] {
  const max = Math.max(1, Math.floor(limit))
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []
  if (normalized.length <= max) return [normalized]

  const chunks: string[] = []
  let current = ""

  const flush = () => {
    const value = current.trimEnd()
    if (value) chunks.push(value)
    current = ""
  }

  for (const line of normalized.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line
    if (candidate.length <= max) {
      current = candidate
      continue
    }

    if (current) flush()

    if (line.length <= max) {
      current = line
      continue
    }

    let rest = line
    while (rest.length > max) {
      chunks.push(rest.slice(0, max))
      rest = rest.slice(max)
    }
    current = rest
  }

  flush()
  return chunks.length > 0 ? chunks : [normalized]
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 秒"
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (remainder === 0) return `${minutes} 分钟`
  return `${minutes} 分 ${remainder} 秒`
}
