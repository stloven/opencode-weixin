import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"

export interface LockInfo {
  pid: number
  hostname: string
  directory: string
  startedAt: number
  heartbeat: number
  token?: string
}

export interface AcquireOptions {
  directory: string
  staleMs?: number
  heartbeatMs?: number
}

const DEFAULT_STALE_MS = 90_000
const DEFAULT_HEARTBEAT_MS = 20_000

export async function readLockInfo(file: string): Promise<LockInfo | undefined> {
  try {
    const raw = await fs.readFile(file, "utf8")
    const parsed = JSON.parse(raw) as Partial<LockInfo>
    if (typeof parsed.pid !== "number" || typeof parsed.heartbeat !== "number") return undefined
    return {
      pid: parsed.pid,
      hostname: typeof parsed.hostname === "string" ? parsed.hostname : "",
      directory: typeof parsed.directory === "string" ? parsed.directory : "",
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      heartbeat: parsed.heartbeat,
      token: typeof parsed.token === "string" ? parsed.token : undefined,
    }
  } catch {
    return undefined
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function isStale(info: LockInfo | undefined, staleMs: number): boolean {
  if (!info) return true
  if (Date.now() - info.heartbeat > staleMs) return true
  if (info.hostname === os.hostname() && !isProcessAlive(info.pid)) return true
  return false
}

export class FileLock {
  private timer?: NodeJS.Timeout
  private released = false

  private readonly file: string
  private readonly info: LockInfo
  private readonly token: string

  private constructor(file: string, info: LockInfo, token: string) {
    this.file = file
    this.info = info
    this.token = token
  }

  static async acquire(file: string, options: AcquireOptions): Promise<FileLock | null> {
    const staleMs = options.staleMs ?? DEFAULT_STALE_MS
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const now = Date.now()
      const token = crypto.randomUUID()
      const info: LockInfo = {
        pid: process.pid,
        hostname: os.hostname(),
        directory: options.directory,
        startedAt: now,
        heartbeat: now,
        token,
      }

      try {
        const handle = await fs.open(file, "wx", 0o600)
        try {
          await handle.writeFile(JSON.stringify(info, null, 2), "utf8")
        } finally {
          await handle.close()
        }

        const lock = new FileLock(file, info, token)
        lock.timer = setInterval(() => {
          void lock.heartbeat()
        }, heartbeatMs)
        lock.timer.unref?.()
        return lock
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        const current = await readLockInfo(file)
        if (!isStale(current, staleMs)) return null
        await fs.rm(file, { force: true })
      }
    }

    return null
  }

  get owner(): LockInfo {
    return this.info
  }

  private async heartbeat(): Promise<void> {
    if (this.released) return
    const current = await readLockInfo(this.file)
    if (!current || current.token !== this.token) {
      // Missing or taken over: stop pretending we own the lock.
      this.released = true
      if (this.timer) clearInterval(this.timer)
      return
    }
    const next: LockInfo = { ...this.info, heartbeat: Date.now() }
    try {
      await fs.writeFile(this.file, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 })
    } catch {
      this.released = true
      if (this.timer) clearInterval(this.timer)
    }
  }

  async release(): Promise<void> {
    if (this.released) return
    this.released = true
    if (this.timer) clearInterval(this.timer)
    const current = await readLockInfo(this.file)
    if (current && current.token === this.token) {
      await fs.rm(this.file, { force: true })
    }
  }
}
