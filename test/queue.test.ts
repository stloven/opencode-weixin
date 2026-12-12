import assert from "node:assert/strict"
import test from "node:test"

import { KeyedQueue, SerialQueue } from "../src/queue.ts"

test("serial queue preserves order", async () => {
  const queue = new SerialQueue()
  const seen: number[] = []
  await Promise.all(
    [1, 2, 3].map((value) =>
      queue.run(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        seen.push(value)
      }),
    ),
  )
  assert.deepEqual(seen, [1, 2, 3])
})

test("keyed queue serializes per key but not across keys", async () => {
  const queue = new KeyedQueue()
  const seen: string[] = []
  await Promise.all([
    queue.run("a", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      seen.push("a1")
    }),
    queue.run("a", async () => {
      seen.push("a2")
    }),
    queue.run("b", async () => {
      seen.push("b1")
    }),
  ])
  assert.deepEqual(seen.filter((value) => value.startsWith("a")), ["a1", "a2"])
})
