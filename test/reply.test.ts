import assert from "node:assert/strict"
import test from "node:test"

import { chunkText, extractAssistantReply } from "../src/reply.ts"

test("chunkText keeps short text in one chunk", () => {
  assert.deepEqual(chunkText("hello", 100), ["hello"])
})

test("chunkText splits long text under the limit", () => {
  const text = Array.from({ length: 20 }, (_, index) => `line-${index}-${"x".repeat(30)}`).join("\n")
  const chunks = chunkText(text, 120)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) assert.ok(chunk.length <= 120)
  assert.ok(chunks.join("\n").includes("line-19"))
})

test("chunkText hard-splits a single oversized line", () => {
  const chunks = chunkText("y".repeat(250), 100)
  assert.deepEqual(chunks.map((chunk) => chunk.length), [100, 100, 50])
})

test("extractAssistantReply picks the last assistant text", () => {
  const reply = extractAssistantReply(
    [
      { type: "user", time: { created: 1 }, content: [] },
      { type: "assistant", time: { created: 2 }, content: [{ type: "text", text: "old" }] },
      { type: "assistant", time: { created: 3 }, content: [{ type: "text", text: "new" }] },
    ],
    2,
  )
  assert.equal(reply.text, "new")
})

test("extractAssistantReply reports assistant errors", () => {
  const reply = extractAssistantReply(
    [
      {
        type: "assistant",
        time: { created: 5 },
        content: [{ type: "text", text: "partial" }],
        error: { message: "boom" },
      },
    ],
    0,
  )
  assert.match(reply.text, /boom/)
  assert.equal(reply.error, "boom")
})

test("extractAssistantReply reports interrupted idle", () => {
  const reply = extractAssistantReply(
    [{ type: "idle", time: { created: 5 }, outcome: "interrupted" }],
    0,
  )
  assert.match(reply.text, /中断/)
})

test("extractAssistantReply falls back when there is no text", () => {
  const reply = extractAssistantReply([{ type: "assistant", time: { created: 5 }, content: [] }], 0)
  assert.match(reply.text, /没有文本输出/)
})
