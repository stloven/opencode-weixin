import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { resolveOptions } from "../src/config.ts"
import { resolvePaths } from "../src/paths.ts"
import { StateStore, type Binding } from "../src/store.ts"

async function makeStore() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-store-"))
  const options = resolveOptions({ stateDir })
  const paths = resolvePaths(options)
  const store = new StateStore(paths)
  return { stateDir, paths, store }
}

test("binding round-trip", async () => {
  const { store } = await makeStore()
  const binding: Binding = {
    version: 1,
    accountId: "bot-1",
    userId: "user-1",
    baseUrl: "https://example.test",
    projectID: "p1",
    directory: "/tmp/project",
    controlSessionID: "ses_1",
    mode: "dedicated",
    allowFrom: ["user-1"],
    updatedAt: new Date().toISOString(),
  }
  await store.writeBinding(binding)
  assert.deepEqual(await store.readBinding(), binding)
  await store.clearBinding()
  assert.equal(await store.readBinding(), undefined)
})

test("session map is stored per user", async () => {
  const { store } = await makeStore()
  await store.setSession("u1", { sessionID: "ses_1", mode: "dedicated", updatedAt: "now" })
  await store.setSession("u2", { sessionID: "ses_2", mode: "dedicated", updatedAt: "now" })
  assert.equal((await store.getSession("u1"))?.sessionID, "ses_1")
  await store.deleteSession("u1")
  assert.equal(await store.getSession("u1"), undefined)
  assert.equal((await store.getSession("u2"))?.sessionID, "ses_2")
  await store.clearSessions()
  assert.equal(await store.getSession("u2"), undefined)
})

test("dedupe remembers processed ids", async () => {
  const { store } = await makeStore()
  assert.equal(await store.hasProcessed("m1"), false)
  await store.markProcessed("m1")
  assert.equal(await store.hasProcessed("m1"), true)
  await store.markProcessed("m1")
  assert.equal(await store.hasProcessed("m1"), true)
})
