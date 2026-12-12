import assert from "node:assert/strict"
import test from "node:test"

import { createLogger } from "../src/log.ts"
import {
  PermissionBroker,
  type PermissionAsk,
  type PermissionDecision,
} from "../src/permissions.ts"

interface SentMessage {
  userId: string
  text: string
}

interface ReplyCall {
  sessionID: string
  requestID: string
  decision: PermissionDecision
}

function setup(owners: Record<string, string>) {
  const sent: SentMessage[] = []
  const replies: ReplyCall[] = []
  const failure: { reply?: string } = {}
  const broker = new PermissionBroker({
    logger: createLogger("silent"),
    resolveTarget: (sessionID) => owners[sessionID],
    send: async (userId, text) => {
      sent.push({ userId, text })
    },
    reply: async (input) => {
      replies.push(input)
      if (failure.reply) throw new Error(failure.reply)
    },
  })
  return { broker, sent, replies, failure }
}

function makeAsk(overrides: Partial<PermissionAsk> = {}): PermissionAsk {
  return {
    sessionID: "ses_1",
    requestID: "req_1",
    action: "bash",
    resources: [],
    ...overrides,
  }
}

test("asked forwards the request to the owning WeChat user", async () => {
  const { broker, sent } = setup({ ses_1: "wx_alice" })

  const ok = await broker.asked(
    makeAsk({
      action: "bash",
      resources: ["src/app.ts"],
      message: "命令：git push",
    }),
  )

  assert.equal(ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.userId, "wx_alice")
  const text = sent[0]?.text ?? ""
  for (const needle of [
    "🔐 需要授权",
    "操作：bash",
    "资源：\n- src/app.ts",
    "命令：git push",
    "回复 1 = 允许一次",
    "回复 2 = 总是允许",
    "回复 3 = 拒绝",
  ]) {
    assert.ok(text.includes(needle), `notification missing ${JSON.stringify(needle)}`)
  }
  assert.equal(broker.pendingFor("wx_alice"), 1)
  assert.equal(broker.pendingCount(), 1)
})

test("asked returns false for sessions without a WeChat owner", async () => {
  const { broker, sent } = setup({})

  const ok = await broker.asked(makeAsk({ sessionID: "ses_other" }))

  assert.equal(ok, false)
  assert.equal(sent.length, 0)
  assert.equal(broker.pendingCount(), 0)
})

test("asked lists at most 10 resources and reports the remainder", async () => {
  const { broker, sent } = setup({ ses_1: "wx_alice" })
  const resources = Array.from({ length: 12 }, (_, index) => `r${index + 1}.ts`)

  await broker.asked(makeAsk({ resources }))

  const text = sent[0]?.text ?? ""
  assert.ok(text.includes("- r10.ts"))
  assert.ok(!text.includes("r11.ts"))
  assert.ok(text.includes("- … 其余 2 项"))
})

test("asked does not enqueue the same requestID twice", async () => {
  const { broker, sent } = setup({ ses_1: "wx_alice" })

  const first = await broker.asked(makeAsk({ requestID: "req_dup" }))
  const second = await broker.asked(makeAsk({ requestID: "req_dup" }))

  assert.equal(first, true)
  assert.equal(second, true)
  assert.equal(sent.length, 1)
  assert.equal(broker.pendingFor("wx_alice"), 1)
  assert.equal(broker.pendingCount(), 1)
})

test("answers consume pending requests in FIFO order", async () => {
  const { broker, sent, replies } = setup({ ses_1: "wx_alice" })

  await broker.asked(makeAsk({ requestID: "req_a", action: "read", resources: ["a.ts"] }))
  await broker.asked(makeAsk({ requestID: "req_b", action: "write", resources: ["b.ts"] }))

  assert.equal(sent.length, 2)
  assert.ok(sent[1]?.text.includes("操作：write"))
  assert.ok(sent[1]?.text.endsWith("（还有 1 个待审批）"))

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.deepEqual(replies, [{ sessionID: "ses_1", requestID: "req_a", decision: "once" }])
  assert.equal(sent.at(-1)?.text, "✅ 已允许（一次）")
  assert.equal(broker.pendingFor("wx_alice"), 1)

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.deepEqual(replies[1], { sessionID: "ses_1", requestID: "req_b", decision: "once" })
  assert.equal(broker.pendingFor("wx_alice"), 0)

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.equal(sent.at(-1)?.text, "该授权请求已处理。")
  assert.equal(replies.length, 2)
})

test("maps numeric and Chinese answers after trim and lowercase", async () => {
  const cases: Array<[string, PermissionDecision, string]> = [
    ["1", "once", "✅ 已允许（一次）"],
    ["允许", "once", "✅ 已允许（一次）"],
    ["同意", "once", "✅ 已允许（一次）"],
    ["允许一次", "once", "✅ 已允许（一次）"],
    [" 2 ", "always", "✅ 已总是允许"],
    ["总是", "always", "✅ 已总是允许"],
    ["一直允许", "always", "✅ 已总是允许"],
    ["总是允许", "always", "✅ 已总是允许"],
    ["3", "reject", "✅ 已拒绝"],
    ["拒绝", "reject", "✅ 已拒绝"],
    ["不允许", "reject", "✅ 已拒绝"],
    ["否", "reject", "✅ 已拒绝"],
    ["  拒绝  ", "reject", "✅ 已拒绝"],
  ]

  for (const [answer, decision, feedback] of cases) {
    const { broker, sent, replies } = setup({ ses_1: "wx_alice" })
    await broker.asked(makeAsk({ requestID: "req_map" }))

    assert.equal(await broker.tryAnswer("wx_alice", answer), true, `answer ${answer}`)
    assert.equal(replies.length, 1, `answer ${answer}`)
    assert.equal(replies[0]?.decision, decision, `answer ${answer}`)
    assert.equal(sent.at(-1)?.text, feedback, `answer ${answer}`)
    assert.equal(broker.pendingCount(), 0, `answer ${answer}`)
  }
})

test("tryAnswer returns false without pending or for unknown text", async () => {
  const { broker, sent, replies } = setup({ ses_1: "wx_alice" })

  assert.equal(await broker.tryAnswer("wx_alice", "1"), false)

  await broker.asked(makeAsk())
  const sentBefore = sent.length

  assert.equal(await broker.tryAnswer("wx_alice", "hello"), false)
  assert.equal(await broker.tryAnswer("wx_alice", "12"), false)
  assert.equal(await broker.tryAnswer("wx_bob", "1"), false)
  assert.equal(replies.length, 0)
  assert.equal(sent.length, sentBefore)
  assert.equal(broker.pendingFor("wx_alice"), 1)
})

test("reply failures are reported and drop the pending", async () => {
  const { broker, sent, failure } = setup({ ses_1: "wx_alice" })
  failure.reply = "boom"
  await broker.asked(makeAsk())

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.equal(sent.at(-1)?.text, "⚠️ 授权回复失败：boom")
  assert.equal(broker.pendingFor("wx_alice"), 0)
  assert.equal(broker.pendingCount(), 0)
  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.equal(sent.at(-1)?.text, "该授权请求已处理。")
})

test("answers after the request was already handled get a processed notice", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const { broker, sent, replies } = setup({ ses_1: "wx_alice" })

  await broker.asked(makeAsk())
  assert.equal(sent.length, 1)

  // 终端处理完成 → permission.replied 事件
  await broker.replied({ sessionID: "ses_1", requestID: "req_1" })
  assert.equal(broker.pendingFor("wx_alice"), 0)

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.equal(sent.at(-1)?.text, "该授权请求已处理。")
  assert.equal(replies.length, 0)
})

test("a repeated answer right after replying is not treated as plain text", async () => {
  const { broker, sent, replies } = setup({ ses_1: "wx_alice" })
  await broker.asked(makeAsk())

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  const sentAfterReply = sent.length

  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  assert.equal(sent.length, sentAfterReply + 1)
  assert.equal(sent.at(-1)?.text, "该授权请求已处理。")
  assert.equal(replies.length, 1)

  // 不相关文本仍然是普通文本
  assert.equal(await broker.tryAnswer("wx_alice", "hello"), false)
})

test("the processed notice expires after the recent TTL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 5_000_000 })
  const { broker, sent } = setup({ ses_1: "wx_alice" })
  await broker.asked(makeAsk())
  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  const sentAfterReply = sent.length

  t.mock.timers.tick(120_001)
  assert.equal(await broker.tryAnswer("wx_alice", "1"), false)
  assert.equal(sent.length, sentAfterReply)
})

test("clear forgets recently handled requests", async () => {
  const { broker, sent } = setup({ ses_1: "wx_alice" })
  await broker.asked(makeAsk())
  assert.equal(await broker.tryAnswer("wx_alice", "1"), true)
  const sentAfterReply = sent.length

  broker.clear()
  assert.equal(await broker.tryAnswer("wx_alice", "1"), false)
  assert.equal(sent.length, sentAfterReply)
})

test("replied clears by requestID and helpers report pending state", async () => {
  const { broker, sent } = setup({ ses_1: "wx_alice", ses_2: "wx_bob" })
  await broker.asked(makeAsk({ sessionID: "ses_1", requestID: "req_1" }))
  await broker.asked(makeAsk({ sessionID: "ses_2", requestID: "req_2", action: "edit" }))

  assert.equal(broker.pendingCount(), 2)
  assert.equal(broker.pendingFor("wx_alice"), 1)
  assert.equal(broker.pendingFor("wx_bob"), 1)

  const sentBefore = sent.length
  await broker.replied({ sessionID: "ses_1", requestID: "req_1" })
  assert.equal(broker.pendingFor("wx_alice"), 0)
  assert.equal(broker.pendingFor("wx_bob"), 1)
  assert.equal(broker.pendingCount(), 1)
  assert.equal(sent.length, sentBefore)

  await broker.replied({ sessionID: "ses_1", requestID: "req_1" })
  assert.equal(broker.pendingCount(), 1)

  broker.clear()
  assert.equal(broker.pendingCount(), 0)
  assert.equal(broker.pendingFor("wx_bob"), 0)
  assert.equal(sent.length, sentBefore)
})
