import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { Bridge } from "../src/bridge.ts"
import { resolveOptions } from "../src/config.ts"
import { createLogger } from "../src/log.ts"
import { ensureStateDirs, resolvePaths } from "../src/paths.ts"
import { StateStore, type Binding } from "../src/store.ts"
import type {
  DownloadedMedia,
  InboundMessage,
  InboundType,
  OutboundMediaContent,
  Transport,
} from "../src/transport.ts"

class FakeEvents {
  private readonly queue: unknown[] = []
  private readonly waiters: Array<(value: unknown) => void> = []

  push(event: unknown): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter(event)
    else this.queue.push(event)
  }

  async *subscribe(options: { signal?: AbortSignal } = {}): AsyncIterable<unknown> {
    const signal = options.signal
    while (!signal?.aborted) {
      const queued = this.queue.shift()
      if (queued !== undefined) {
        yield queued
        continue
      }
      await new Promise<void>((resolve) => {
        let waiter!: (value: unknown) => void
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          signal?.removeEventListener("abort", onAbort)
          resolve()
        }
        waiter = (value: unknown) => {
          signal?.removeEventListener("abort", onAbort)
          this.queue.push(value)
          resolve()
        }
        this.waiters.push(waiter)
        if (signal?.aborted) onAbort()
        else signal?.addEventListener("abort", onAbort, { once: true })
      })
    }
  }
}

interface FakeSession {
  id: string
}

class FakeForms {
  readonly replies: Array<Record<string, unknown>> = []
  readonly cancels: Array<Record<string, unknown>> = []

  async reply(input: Record<string, unknown>): Promise<void> {
    this.replies.push(input)
  }

  async cancel(input: Record<string, unknown>): Promise<void> {
    this.cancels.push(input)
  }
}

class FakePermissions {
  readonly replies: Array<Record<string, unknown>> = []

  async reply(input: Record<string, unknown>): Promise<void> {
    this.replies.push(input)
  }
}

class FakeSessions {
  readonly created: Array<Record<string, unknown> & { id: string }> = []
  readonly prompts: Array<Record<string, unknown>> = []
  readonly synthetics: Array<Record<string, unknown>> = []
  readonly form = new FakeForms()
  messages: Array<Record<string, unknown>> = []

  async create(input: Record<string, unknown>): Promise<FakeSession> {
    const session = { ...input, id: `ses_${this.created.length + 1}` }
    this.created.push(session)
    return { id: session.id }
  }

  async get(input: { sessionID: string }): Promise<FakeSession> {
    if (!this.created.some((session) => session.id === input.sessionID)) {
      throw new Error(`session ${input.sessionID} not found`)
    }
    return { id: input.sessionID }
  }

  async prompt(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.prompts.push(input)
    const message = {
      id: `msg_${this.prompts.length}`,
      sessionID: input.sessionID,
      type: "user",
      time: { created: Date.now() },
      payload: { text: input.text },
      delivery: input.delivery ?? "steer",
    }
    this.messages.push({ type: "user", metadata: input.metadata, time: message.time })
    return message
  }

  async context(): Promise<Array<Record<string, unknown>>> {
    return this.messages
  }

  async interrupt(): Promise<void> {}
  async synthetic(input: Record<string, unknown>): Promise<void> {
    this.synthetics.push(input)
  }
}

class FakeTransport implements Transport {
  readonly replies: string[] = []
  readonly mediaReplies: OutboundMediaContent[] = []
  readonly sentMedia: OutboundMediaContent[] = []
  downloadResult: DownloadedMedia | null = null
  failReplies = 0
  failSendText = 0
  private handler?: (message: InboundMessage) => Promise<void>

  async hasCredentials(): Promise<boolean> {
    return true
  }

  async ensureCredentials(): Promise<boolean> {
    return true
  }

  async login(): Promise<never> {
    throw new Error("not used")
  }

  async start(onMessage: (message: InboundMessage) => Promise<void>): Promise<void> {
    this.handler = onMessage
  }

  stop(): void {}
  async clearCredentials(): Promise<void> {}

  async sendText(_userId: string, text: string): Promise<void> {
    if (this.failSendText > 0) {
      this.failSendText -= 1
      throw new Error("sendText failed")
    }
    this.replies.push(text)
  }

  async reply(_message: InboundMessage, text: string): Promise<void> {
    if (this.failReplies > 0) {
      this.failReplies -= 1
      throw new Error("reply failed")
    }
    this.replies.push(text)
  }

  async download(): Promise<DownloadedMedia | null> {
    return this.downloadResult
  }

  async sendMedia(_userId: string, content: OutboundMediaContent): Promise<void> {
    this.sentMedia.push(content)
  }

  async replyMedia(_message: InboundMessage, content: OutboundMediaContent): Promise<void> {
    this.mediaReplies.push(content)
  }

  async sendTyping(): Promise<void> {}

  status() {
    return { loggedIn: true, accountId: "bot-1", userId: "me" }
  }

  async emit(message: InboundMessage): Promise<void> {
    await this.handler?.(message)
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function makeBridge(
  mode: "dedicated" | "shared" = "dedicated",
  overrides: Record<string, unknown> = {},
) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-bridge-"))
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-project-"))
  const options = resolveOptions({
    stateDir,
    logLevel: "silent",
    turnTimeoutMs: 5000,
    ...overrides,
  })
  const paths = resolvePaths(options)
  await ensureStateDirs(paths)
  const store = new StateStore(paths)
  const events = new FakeEvents()
  const sessions = new FakeSessions()
  const permissions = new FakePermissions()

  const ctx = {
    location: { directory: "/project", project: { id: "p1" } },
    event: { subscribe: (subscribeOptions?: { signal?: AbortSignal }) => events.subscribe(subscribeOptions) },
    session: sessions,
    permission: permissions,
  }

  let binding: Binding = {
    version: 1,
    accountId: "bot-1",
    userId: "u1@im.wechat",
    baseUrl: "https://example.test",
    projectID: "p1",
    directory: projectDir,
    controlSessionID: mode === "shared" ? "ses_shared" : null,
    mode,
    allowFrom: ["u1@im.wechat"],
    updatedAt: new Date().toISOString(),
  }
  if (mode === "shared") {
    sessions.created.push({ id: "ses_shared", title: "shared" })
  }

  const transport = new FakeTransport()
  const bridge = new Bridge({
    ctx: ctx as never,
    options,
    paths,
    store,
    transport,
    logger: createLogger("silent"),
    getBinding: () => binding,
    setBinding: async (next) => {
      binding = next
    },
  })
  await bridge.start()
  return {
    bridge,
    transport,
    sessions,
    events,
    store,
    paths,
    projectDir,
    permissions,
    forms: sessions.form,
    binding: () => binding,
  }
}

const message = (
  id: string,
  text: string,
  userId = "u1@im.wechat",
  type: InboundType = "text",
): InboundMessage => ({
  id,
  userId,
  text,
  type,
  raw: {} as never,
})

/** Push an assistant message dated in the future, then settle the execution. */
function finishTurn(
  sessions: FakeSessions,
  events: FakeEvents,
  text: string,
  offsetMs: number,
  sessionID = "ses_1",
): void {
  sessions.messages.push({
    type: "assistant",
    time: { created: Date.now() + offsetMs },
    content: [{ type: "text", text }],
  })
  events.push({ type: "session.execution.succeeded", data: { sessionID } })
}

test("text turn creates a session, prompts, then replies", async () => {
  const { bridge, transport, sessions, events } = await makeBridge()

  await transport.emit(message("m1", "hi"))
  await waitFor(() => sessions.prompts.length === 1)

  assert.equal(sessions.created.length, 1)
  assert.equal(sessions.prompts[0]?.text, "hi")
  assert.equal(sessions.prompts[0]?.delivery, "queue")
  assert.equal((sessions.prompts[0]?.metadata as Record<string, unknown>).source, "wechat")

  finishTurn(sessions, events, "hello", 1000)

  await waitFor(() => transport.replies.length === 1)
  assert.equal(transport.replies[0], "hello")
  bridge.stop()
})

test("duplicate messages are ignored", async () => {
  const { bridge, transport, sessions } = await makeBridge()
  await transport.emit(message("m1", "hi"))
  await transport.emit(message("m1", "hi"))
  await waitFor(() => sessions.prompts.length === 1)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(sessions.prompts.length, 1)
  bridge.stop()
})

test("non-allowlisted senders are ignored", async () => {
  const { bridge, transport, sessions } = await makeBridge()
  await transport.emit(message("m2", "hi", "stranger@im.wechat"))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(sessions.prompts.length, 0)
  bridge.stop()
})

test("/new creates a fresh session", async () => {
  const { bridge, transport, sessions } = await makeBridge()
  await transport.emit(message("m3", "/new"))
  await waitFor(() => transport.replies.length === 1)
  assert.equal(sessions.created.length, 1)
  assert.match(transport.replies[0] ?? "", /已新建会话/)
  bridge.stop()
})

test("shared mode prompts the bound control session", async () => {
  const { bridge, transport, sessions } = await makeBridge("shared")
  await transport.emit(message("m4", "hello"))
  await waitFor(() => sessions.prompts.length === 1)
  assert.equal(sessions.prompts[0]?.sessionID, "ses_shared")
  bridge.stop()
})

test("inbound image is downloaded, saved to mediaDir, and prompted as a file", async () => {
  const { bridge, transport, sessions, events, paths } = await makeBridge()
  transport.downloadResult = {
    data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    type: "image",
    fileName: "photo.png",
  }

  await transport.emit(message("media1", "", "u1@im.wechat", "image"))
  await waitFor(() => sessions.prompts.length === 1)

  const prompt = sessions.prompts[0] ?? {}
  assert.equal(prompt.text, "我发送了图片，请查看附件。")

  const files = prompt.files as Array<{ uri: string; name: string }>
  assert.equal(files.length, 1)
  assert.match(files[0]?.uri ?? "", /^file:\/\//)
  const savedPath = fileURLToPath(files[0]?.uri ?? "")
  assert.equal(path.dirname(savedPath), paths.mediaDir)
  assert.equal(files[0]?.name, "photo.png")
  assert.deepEqual([...(await fs.readFile(savedPath))], [0x89, 0x50, 0x4e, 0x47])
  assert.equal((prompt.metadata as Record<string, unknown>).wechatMedia, savedPath)

  finishTurn(sessions, events, "收到", 1000)
  await waitFor(() => transport.replies.includes("收到"))
  bridge.stop()
})

test("outbound directives send in-project media and warn on out-of-project paths", async () => {
  const { bridge, transport, sessions, events, projectDir } = await makeBridge()
  await fs.writeFile(path.join(projectDir, "shot.png"), Buffer.from([1, 2, 3]))

  await transport.emit(message("m5", "hi"))
  await waitFor(() => sessions.prompts.length === 1)

  finishTurn(sessions, events, "报告\n[[send-file:shot.png]]", 1000)
  await waitFor(() => transport.mediaReplies.length === 1)

  const sent = transport.mediaReplies[0]
  assert.equal(sent?.kind, "file")
  assert.equal(sent?.fileName, "shot.png")
  assert.deepEqual([...(sent?.data ?? [])], [1, 2, 3])
  assert.ok(transport.replies.includes("报告"))
  assert.ok(!transport.replies.some((text) => text.includes("[[send-file")))

  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-outside-"))
  const outsideFile = path.join(outsideDir, "secret.txt")
  await fs.writeFile(outsideFile, "secret")

  sessions.messages.push({
    type: "assistant",
    time: { created: Date.now() + 2000 },
    content: [{ type: "text", text: `[[send-file:${outsideFile}]]` }],
  })
  await transport.emit(message("m6", "hi again"))
  await waitFor(() => sessions.prompts.length === 2)
  events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
  await waitFor(() => transport.replies.some((text) => text.includes("路径越界")))

  assert.equal(transport.mediaReplies.length, 1)
  bridge.stop()
})

test("permission.asked is forwarded and numeric answers call permission.reply", async () => {
  const { bridge, transport, sessions, events, permissions } = await makeBridge()

  await transport.emit(message("m7", "hi"))
  await waitFor(() => sessions.prompts.length === 1)
  finishTurn(sessions, events, "ok", 1000)
  await waitFor(() => transport.replies.includes("ok"))

  events.push({
    type: "permission.asked",
    data: {
      id: "per_1",
      sessionID: "ses_1",
      action: "bash",
      resources: ["rm -rf /tmp/scratch"],
    },
  })
  await waitFor(() => transport.replies.some((text) => text.includes("需要授权")))

  await transport.emit(message("m8", "1"))
  await waitFor(() => permissions.replies.length === 1)

  assert.deepEqual(permissions.replies[0], {
    sessionID: "ses_1",
    requestID: "per_1",
    decision: "once",
  })
  assert.ok(transport.replies.some((text) => text.includes("已允许")))
  bridge.stop()
})

test("form.created is forwarded and option indexes are replied", async () => {
  const { bridge, transport, sessions, events, forms } = await makeBridge()

  await transport.emit(message("m9", "hi"))
  await waitFor(() => sessions.prompts.length === 1)
  finishTurn(sessions, events, "ok", 1000)
  await waitFor(() => transport.replies.includes("ok"))

  events.push({
    type: "form.created",
    data: {
      form: {
        id: "form_1",
        sessionID: "ses_1",
        title: "选颜色",
        fields: [
          {
            key: "color",
            title: "颜色",
            type: "string",
            options: [
              { value: "red", label: "红色" },
              { value: "blue", label: "蓝色" },
            ],
          },
        ],
      },
    },
  })
  await waitFor(() => transport.replies.some((text) => text.includes("1. 红色")))

  await transport.emit(message("m10", "2"))
  await waitFor(() => forms.replies.length === 1)

  assert.deepEqual(forms.replies[0], {
    sessionID: "ses_1",
    formID: "form_1",
    answer: { color: "blue" },
  })
  bridge.stop()
})

test("progress events do not push WeChat messages", async () => {
  const { bridge, transport, sessions, events } = await makeBridge()

  await transport.emit(message("m11", "hi"))
  await waitFor(() => sessions.prompts.length === 1)

  events.push({ type: "session.step.started", data: { sessionID: "ses_1" } })
  events.push({
    type: "session.tool.input.started",
    data: { sessionID: "ses_1", name: "bash" },
  })
  await new Promise((resolve) => setTimeout(resolve, 100))

  // 过程性消息全部去掉，回合进行中不应有任何推送。
  assert.equal(transport.replies.length, 0)

  finishTurn(sessions, events, "done", 1000)
  await waitFor(() => transport.replies.includes("done"))
  assert.deepEqual(transport.replies, ["done"])
  bridge.stop()
})

test("numeric text without pending approvals is delivered as a normal prompt", async () => {
  const { bridge, transport, sessions, events } = await makeBridge()

  await transport.emit(message("m12", "1"))
  await waitFor(() => sessions.prompts.length === 1)

  assert.equal(sessions.prompts[0]?.text, "1")
  assert.equal(sessions.created.length, 1)

  finishTurn(sessions, events, "done", 1000)
  await waitFor(() => transport.replies.includes("done"))
  bridge.stop()
})

test("timeout keeps the queue blocked until the late result arrives", async () => {
  const { bridge, transport, sessions, events } = await makeBridge("dedicated", { turnTimeoutMs: 50 })

  await transport.emit(message("m1", "first"))
  await waitFor(() => sessions.prompts.length === 1)
  await waitFor(() => transport.replies.some((text) => text.includes("仍在执行中")))

  await transport.emit(message("m2", "second"))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(sessions.prompts.length, 1)

  finishTurn(sessions, events, "迟到结果", 1000)
  await waitFor(() => transport.replies.includes("迟到结果"))
  await waitFor(() => sessions.prompts.length === 2)
  assert.equal(sessions.prompts[1]?.text, "second")
  bridge.stop()
})

test("shared mode ignores execution events from non-WeChat turns", async () => {
  const { bridge, transport, sessions, events } = await makeBridge("shared")

  await transport.emit(message("m1", "hello"))
  await waitFor(() => sessions.prompts.length === 1)

  sessions.messages.push({ type: "user", metadata: { source: "tui" }, time: { created: Date.now() } })
  events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_shared" } })

  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(transport.replies.length, 0)
  bridge.stop()
})

test("messages emitted after stop are ignored", async () => {
  const { bridge, transport, sessions } = await makeBridge()

  await transport.emit(message("m1", "hello"))
  await waitFor(() => sessions.prompts.length === 1)

  bridge.stop()
  await transport.emit(message("m2", "again"))

  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(sessions.prompts.length, 1)
  assert.ok(!transport.replies.some((text) => text.includes("处理失败") || text.includes("已停止")))
})

test("oversized inbound media is rejected without prompting", async () => {
  const { bridge, transport, sessions } = await makeBridge("dedicated", { mediaMaxBytes: 2 })

  transport.downloadResult = {
    data: Buffer.from([1, 2, 3, 4]),
    type: "image",
    fileName: "big.png",
  }

  await transport.emit(message("media2", "", "u1@im.wechat", "image"))
  await waitFor(() => transport.replies.some((text) => text.includes("文件过大")))
  assert.equal(sessions.prompts.length, 0)
  bridge.stop()
})

test("permission.asked from another directory is ignored", async () => {
  const { bridge, transport, events } = await makeBridge()

  events.push({
    type: "permission.asked",
    location: { directory: "/another-project" },
    data: { id: "per_other", sessionID: "ses_1", action: "bash", resources: ["ls"] },
  })

  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.ok(!transport.replies.some((text) => text.includes("需要授权")))
  bridge.stop()
})

test("an empty text message gets an explicit reply instead of silence", async () => {
  const { bridge, transport, sessions } = await makeBridge()
  await transport.emit(message("empty1", "   "))
  await waitFor(() => transport.replies.length === 1)
  assert.match(transport.replies[0] ?? "", /空文本/)
  assert.equal(sessions.prompts.length, 0)
  bridge.stop()
})

test("a transient reply failure is retried before giving up", async () => {
  const { bridge, transport, sessions, events } = await makeBridge()
  await transport.emit(message("retry1", "hi"))
  await waitFor(() => sessions.prompts.length === 1)

  transport.failReplies = 1
  finishTurn(sessions, events, "hello", 1000)

  await waitFor(() => transport.replies.includes("hello"), 4000)
  assert.deepEqual(transport.replies, ["hello"])
  assert.equal(bridge.status().lastReplyAt !== undefined, true)
  bridge.stop()
})

test("status records the last inbound and reply times", async () => {
  const { bridge, transport, sessions, events } = await makeBridge()
  await transport.emit(message("stat1", "hi"))
  await waitFor(() => sessions.prompts.length === 1)
  finishTurn(sessions, events, "ok", 1000)
  await waitFor(() => transport.replies.includes("ok"))

  const status = bridge.status()
  assert.ok((status.lastInboundAt ?? 0) > 0)
  assert.ok((status.lastReplyAt ?? 0) > 0)
  assert.equal(status.lastError, undefined)
  bridge.stop()
})

test("a voice message with a WeChat transcript is prompted as text", async () => {
  const { bridge, transport, sessions } = await makeBridge()
  await transport.emit({
    id: "voice1",
    userId: "u1@im.wechat",
    text: "[voice]",
    type: "voice",
    raw: { voices: [{ text: "帮我看下构建日志" }] } as never,
  })

  await waitFor(() => sessions.prompts.length === 1)
  assert.match(String(sessions.prompts[0]?.text), /帮我看下构建日志/)
  assert.equal((sessions.prompts[0]?.metadata as Record<string, unknown>).wechatType, "voice")
  bridge.stop()
})

test("a voice message without a transcript asks for text", async () => {
  const { bridge, transport, sessions } = await makeBridge()
  await transport.emit({
    id: "voice2",
    userId: "u1@im.wechat",
    text: "[voice]",
    type: "voice",
    raw: { voices: [{}] } as never,
  })

  await waitFor(() => transport.replies.length === 1)
  assert.match(transport.replies[0] ?? "", /没有转写文本/)
  assert.equal(sessions.prompts.length, 0)
  bridge.stop()
})
