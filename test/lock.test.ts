import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { FileLock, readLockInfo } from "../src/lock.ts"

async function tempLock() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-lock-"))
  return { dir, file: path.join(dir, "bridge.lock") }
}

test("lock is exclusive and can be re-acquired after release", async () => {
  const { file } = await tempLock()
  const first = await FileLock.acquire(file, { directory: "/a" })
  assert.ok(first)
  assert.equal(await FileLock.acquire(file, { directory: "/b" }), null)
  await first.release()
  const second = await FileLock.acquire(file, { directory: "/b" })
  assert.ok(second)
  assert.equal((await readLockInfo(file))?.directory, "/b")
  await second.release()
})

test("stale lock is taken over", async () => {
  const { file } = await tempLock()
  await fs.writeFile(
    file,
    JSON.stringify({
      pid: 999999,
      hostname: os.hostname(),
      directory: "/old",
      startedAt: 1,
      heartbeat: 1,
    }),
  )
  const lock = await FileLock.acquire(file, { directory: "/new", staleMs: 1000 })
  assert.ok(lock)
  assert.equal((await readLockInfo(file))?.directory, "/new")
  await lock.release()
})
