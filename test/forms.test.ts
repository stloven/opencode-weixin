import assert from "node:assert/strict"
import test from "node:test"

import {
  FormBroker,
  type FormAnswer,
  type FormAsk,
  type FormField,
  type FormOption,
} from "../src/forms.ts"
import { createLogger } from "../src/log.ts"

interface SentText {
  userId: string
  text: string
}

interface ReplyCall {
  sessionID: string
  formID: string
  answer: FormAnswer
}

interface CancelCall {
  sessionID: string
  formID: string
}

function makeHarness(options: { timeoutMs?: number; target?: string | null } = {}) {
  const sent: SentText[] = []
  const replied: ReplyCall[] = []
  const cancelled: CancelCall[] = []
  const target = options.target === null ? undefined : (options.target ?? "wx-user")

  const broker = new FormBroker({
    logger: createLogger("silent"),
    resolveTarget: () => target,
    send: async (userId, text) => {
      sent.push({ userId, text })
    },
    reply: async (input) => {
      replied.push(input)
    },
    cancel: async (input) => {
      cancelled.push(input)
    },
    timeoutMs: options.timeoutMs ?? 0,
  })

  return { broker, sent, replied, cancelled }
}

function makeAsk(formID: string, fields: FormField[], title = "表单"): FormAsk {
  return { formID, sessionID: "session-secret", title, fields }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

const COLORS: readonly FormOption[] = [
  { value: "red", label: "红色", description: "热烈" },
  { value: "blue", label: "蓝色" },
]

test("options field prompts with title, numbering and description", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  assert.equal(
    await h.broker.created(
      makeAsk("f-options", [
        {
          key: "color",
          title: "颜色",
          description: "请选一个颜色",
          type: "string",
          options: COLORS,
        },
      ]),
    ),
    true,
  )

  assert.equal(h.sent.length, 1)
  const prompt = h.sent[0]?.text ?? ""
  assert.ok(prompt.includes("📋 表单"))
  assert.ok(prompt.includes("请选择（回复序号）：颜色"))
  assert.ok(prompt.includes("请选一个颜色"))
  assert.ok(prompt.includes("1. 红色 — 热烈"))
  assert.ok(prompt.includes("2. 蓝色"))
  assert.ok(prompt.includes("回复 /cancel 取消"))
  assert.ok(!prompt.includes("session-secret"))
  assert.equal(h.sent[0]?.userId, "wx-user")

  assert.equal(await h.broker.tryAnswer("wx-user", "2"), true)
  assert.deepEqual(h.replied, [
    { sessionID: "session-secret", formID: "f-options", answer: { color: "blue" } },
  ])
  assert.ok(h.sent.some((item) => item.text === "✅ 表单「表单」已提交"))
  assert.equal(h.broker.pendingCount(), 0)
})

test("full-width digits select an option", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-fullwidth", [{ key: "color", title: "颜色", type: "string", options: COLORS }]),
  )

  assert.equal(await h.broker.tryAnswer("wx-user", "１"), true)
  assert.deepEqual(h.replied, [
    { sessionID: "session-secret", formID: "f-fullwidth", answer: { color: "red" } },
  ])
})

test("option input matches the displayed label with description", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-option-label", [{ key: "color", title: "颜色", type: "string", options: COLORS }]),
  )

  assert.equal(await h.broker.tryAnswer("wx-user", "红色 — 热烈"), true)
  assert.deepEqual(h.replied[0]?.answer, { color: "red" })
})

test("slash commands pass through while a form is active", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-slash", [{ key: "name", title: "姓名", type: "string" }]))
  const sentBefore = h.sent.length

  assert.equal(await h.broker.tryAnswer("wx-user", "/stop"), false)
  assert.equal(await h.broker.tryAnswer("wx-user", "/status"), false)

  assert.equal(h.sent.length, sentBefore)
  assert.equal(h.broker.pendingCount(), 1)
  assert.equal(h.cancelled.length, 0)
  assert.equal(h.replied.length, 0)
  assert.ok(!h.sent.some((item) => item.text.includes("没看懂")))
})

test("required string rejects blank input and accepts a value", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-name", [{ key: "name", title: "姓名", required: true, type: "string" }]))

  assert.equal(await h.broker.tryAnswer("wx-user", "   "), true)
  assert.equal(h.replied.length, 0)
  assert.equal(h.broker.pendingCount(), 1)
  assert.ok(h.sent.at(-1)?.text.includes("该项为必填"))

  assert.equal(await h.broker.tryAnswer("wx-user", " 小王 "), true)
  assert.deepEqual(h.replied[0]?.answer, { name: "小王" })
  assert.equal(h.broker.pendingFor("wx-user"), 0)
})

test("number validates finite values and bounds", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-number", [{ key: "age", title: "年龄", type: "number", minimum: 1, maximum: 10 }]),
  )

  assert.equal(await h.broker.tryAnswer("wx-user", "abc"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("有效数字"))

  assert.equal(await h.broker.tryAnswer("wx-user", "0"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("不能小于 1"))

  assert.equal(await h.broker.tryAnswer("wx-user", "11"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("不能大于 10"))

  assert.equal(await h.broker.tryAnswer("wx-user", "7"), true)
  assert.deepEqual(h.replied[0]?.answer, { age: 7 })
  assert.equal(h.broker.pendingCount(), 0)
})

test("integer rejects fractional values", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-int", [{ key: "count", title: "数量", type: "integer" }]))

  assert.equal(await h.broker.tryAnswer("wx-user", "2.5"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("整数"))

  assert.equal(await h.broker.tryAnswer("wx-user", "3"), true)
  assert.deepEqual(h.replied[0]?.answer, { count: 3 })
})

test("boolean maps yes/no and 1/0", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  const cases: Array<[string, string, boolean]> = [
    ["f-b1", "是", true],
    ["f-b2", "1", true],
    ["f-b3", "否", false],
    ["f-b4", "0", false],
  ]

  for (const [formID, answer, expected] of cases) {
    await h.broker.created(makeAsk(formID, [{ key: "ok", title: "确认", type: "boolean" }]))
    assert.equal(await h.broker.tryAnswer("wx-user", answer), true)
    assert.deepEqual(h.replied.at(-1)?.answer, { ok: expected })
  }

  assert.equal(h.replied.length, cases.length)
})

test("multiselect maps indexes and rejects unknown numbers", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-multi", [
      {
        key: "tags",
        title: "标签",
        required: true,
        type: "multiselect",
        options: [
          { value: "read", label: "阅读" },
          { value: "book", label: "读书" },
          { value: "run", label: "跑步" },
        ],
      },
    ]),
  )

  const prompt = h.sent[0]?.text ?? ""
  assert.ok(prompt.includes("可多选，用逗号分隔序号"))

  assert.equal(await h.broker.tryAnswer("wx-user", "1,9"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("没看懂"))

  assert.equal(await h.broker.tryAnswer("wx-user", "1，3"), true)
  assert.deepEqual(h.replied[0]?.answer, { tags: ["read", "run"] })
})

test("multi-field form walks fields in order and replies once", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-multi-field", [
      { key: "name", title: "姓名", required: true, type: "string" },
      { key: "age", title: "年龄", type: "number" },
      { key: "ok", title: "确认", type: "boolean" },
    ]),
  )

  assert.ok(h.sent[0]?.text.includes("（第 1/3 项）"))

  assert.equal(await h.broker.tryAnswer("wx-user", "小王"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("（第 2/3 项）"))
  assert.ok(h.sent.at(-1)?.text.includes("请输入 年龄"))

  assert.equal(await h.broker.tryAnswer("wx-user", "30"), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("（第 3/3 项）"))

  assert.equal(await h.broker.tryAnswer("wx-user", "是"), true)
  assert.equal(h.replied.length, 1)
  assert.deepEqual(h.replied[0]?.answer, { name: "小王", age: 30, ok: true })
  assert.deepEqual(Object.keys(h.replied[0]?.answer ?? {}), ["name", "age", "ok"])
  assert.equal(h.broker.pendingCount(), 0)
})

test("optional fields can be skipped with blank input", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-skip", [
      { key: "name", title: "姓名", required: true, type: "string" },
      { key: "age", title: "年龄", type: "number" },
      {
        key: "tags",
        title: "标签",
        type: "multiselect",
        options: [
          { value: "read", label: "阅读" },
          { value: "run", label: "跑步" },
        ],
      },
      { key: "ok", title: "确认", type: "boolean" },
    ]),
  )

  assert.equal(await h.broker.tryAnswer("wx-user", "小王"), true)
  assert.ok(h.sent.at(-1)?.text.includes("（第 2/4 项）"))

  // 可选 number 空输入：直接进入下一字段
  assert.equal(await h.broker.tryAnswer("wx-user", "   "), true)
  assert.equal(h.replied.length, 0)
  assert.ok(h.sent.at(-1)?.text.includes("（第 3/4 项）"))
  assert.ok(h.sent.at(-1)?.text.includes("标签"))

  // 可选 multiselect 空输入：同样跳过
  assert.equal(await h.broker.tryAnswer("wx-user", ""), true)
  assert.ok(h.sent.at(-1)?.text.includes("（第 4/4 项）"))

  assert.equal(await h.broker.tryAnswer("wx-user", "是"), true)
  assert.deepEqual(h.replied[0]?.answer, { name: "小王", ok: true })
  assert.deepEqual(Object.keys(h.replied[0]?.answer ?? {}), ["name", "ok"])
})

test("required numeric fields still reject blank input", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-required-number", [{ key: "age", title: "年龄", required: true, type: "number" }]),
  )

  const sentBefore = h.sent.length
  assert.equal(await h.broker.tryAnswer("wx-user", ""), true)
  assert.equal(h.replied.length, 0)
  assert.equal(h.broker.pendingCount(), 1)
  assert.equal(h.sent.length, sentBefore + 1)
  assert.ok(h.sent.at(-1)?.text.includes("有效数字"))
})

test("hidden fields are skipped, all-hidden forms stay in the terminal", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(
    makeAsk("f-hidden", [
      { key: "secret", title: "隐藏项", hidden: true, type: "string" },
      { key: "name", title: "姓名", type: "string" },
    ]),
  )
  assert.ok(!(h.sent[0]?.text ?? "").includes("隐藏项"))
  assert.ok(h.sent[0]?.text.includes("请输入 姓名"))

  const allHidden = makeHarness()
  t.after(() => allHidden.broker.clear())
  assert.equal(
    await allHidden.broker.created(
      makeAsk("f-all-hidden", [{ key: "secret", title: "隐藏项", hidden: true, type: "string" }], "仅终端"),
    ),
    false,
  )
  assert.deepEqual(allHidden.sent, [
    { userId: "wx-user", text: "📋 表单「仅终端」需要在终端完成。" },
  ])
  assert.equal(allHidden.broker.pendingCount(), 0)
})

test("/cancel cancels the form and clears it", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-cancel", [{ key: "name", title: "姓名", type: "string" }]))
  assert.equal(await h.broker.tryAnswer("wx-user", " /CANCEL "), true)

  assert.deepEqual(h.cancelled, [{ sessionID: "session-secret", formID: "f-cancel" }])
  assert.equal(h.sent.at(-1)?.text, "已取消表单「表单」")
  assert.equal(h.broker.pendingCount(), 0)
  assert.equal(h.broker.pendingFor("wx-user"), 0)
  assert.equal(h.replied.length, 0)
})

test("replied and cancelled events clean pending by formID", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-event-1", [{ key: "name", title: "姓名", type: "string" }]))
  const sentBefore = h.sent.length
  await h.broker.replied({ formID: "f-event-1" })
  assert.equal(h.broker.pendingCount(), 0)
  assert.equal(h.sent.length, sentBefore)

  await h.broker.created(makeAsk("f-event-2", [{ key: "name", title: "姓名", type: "string" }]))
  const sentAfterCreate = h.sent.length
  await h.broker.cancelled({ formID: "f-event-2" })
  assert.equal(h.broker.pendingCount(), 0)
  assert.equal(h.sent.length, sentAfterCreate)
  assert.equal(h.cancelled.length, 0)
})

test("timeout cancels the form and asks the user to start over", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 })
  const h = makeHarness({ timeoutMs: 20 })
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-timeout", [{ key: "name", title: "姓名", type: "string" }]))
  assert.equal(h.broker.pendingCount(), 1)

  t.mock.timers.tick(19)
  await flush()
  assert.equal(h.broker.pendingCount(), 1)
  assert.deepEqual(h.cancelled, [])

  t.mock.timers.tick(1)
  await flush()

  assert.equal(h.broker.pendingCount(), 0)
  assert.deepEqual(h.cancelled, [{ sessionID: "session-secret", formID: "f-timeout" }])
  const last = h.sent.at(-1)?.text ?? ""
  assert.equal(last, "⌛ 表单「表单」已取消（超时），请重新发起。")
  assert.ok(last.includes("已取消（超时）"))
})

test("timeout starts counting only when a form becomes the queue head", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 })
  const h = makeHarness({ timeoutMs: 100 })
  t.after(() => h.broker.clear())

  await h.broker.created(makeAsk("f-q1", [{ key: "name", title: "姓名", type: "string" }], "排队一"))
  await h.broker.created(makeAsk("f-q2", [{ key: "name", title: "姓名", type: "string" }], "排队二"))

  assert.equal(h.broker.pendingCount(), 2)
  // 第二个表单排队中，不展示也不计时
  assert.equal(h.sent.length, 1)

  t.mock.timers.tick(60)
  await flush()
  assert.equal(h.sent.length, 1)

  // 完成第一个表单后，第二个才提示并开始计时
  assert.equal(await h.broker.tryAnswer("wx-user", "完成一"), true)
  assert.equal(h.replied.length, 1)
  assert.equal(h.broker.pendingCount(), 1)
  assert.ok(h.sent.at(-1)?.text.includes("排队二"))

  // 已超过创建时刻 + timeout，但第二个此刻才计时，不应超时
  t.mock.timers.tick(60)
  await flush()
  assert.equal(h.broker.pendingCount(), 1)
  assert.deepEqual(h.cancelled, [])

  t.mock.timers.tick(40)
  await flush()
  assert.equal(h.broker.pendingCount(), 0)
  assert.deepEqual(h.cancelled, [{ sessionID: "session-secret", formID: "f-q2" }])
  assert.equal(h.sent.at(-1)?.text, "⌛ 表单「排队二」已取消（超时），请重新发起。")
})

test("tryAnswer returns false when nothing is pending", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  assert.equal(await h.broker.tryAnswer("nobody", "1"), false)
  assert.equal(h.sent.length, 0)
  assert.equal(h.replied.length, 0)
})

test("duplicate created calls do not enqueue twice", async (t) => {
  const h = makeHarness()
  t.after(() => h.broker.clear())

  const ask = makeAsk("f-dup", [{ key: "name", title: "姓名", type: "string" }])
  assert.equal(await h.broker.created(ask), true)
  assert.equal(await h.broker.created(ask), true)
  assert.equal(h.broker.pendingCount(), 1)
  assert.equal(h.sent.length, 1)
})
