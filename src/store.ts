import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import type { SessionMode } from "./config.ts"
import type { Paths } from "./paths.ts"
import { SerialQueue } from "./queue.ts"

export interface Binding {
  version: 1
  accountId: string
  userId: string
  baseUrl: string
  projectID: string
  directory: string
  controlSessionID: string | null
  mode: SessionMode
  allowFrom: string[]
  updatedAt: string
}

export interface SessionRecord {
  sessionID: string
  mode: SessionMode
  updatedAt: string
}

type SessionsState = Record<string, SessionRecord>

interface ProcessedState {
  ids: string[]
}

const MAX_PROCESSED_IDS = 2000

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    const raw = await fs.readFile(file, "utf8")
    return JSON.parse(raw) as T
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return undefined
    throw error
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
  await fs.writeFile(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 })
  await fs.rename(temp, file)
}

export class StateStore {
  private readonly writes = new SerialQueue()
  private readonly paths: Paths

  constructor(paths: Paths) {
    this.paths = paths
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    return this.writes.run(work)
  }

  async readBinding(): Promise<Binding | undefined> {
    const binding = await readJson<Binding>(this.paths.bindingFile)
    if (!binding || binding.version !== 1) return undefined
    return binding
  }

  async writeBinding(binding: Binding): Promise<void> {
    await this.mutate(() => writeJsonAtomic(this.paths.bindingFile, binding))
  }

  async clearBinding(): Promise<void> {
    await this.mutate(async () => {
      await fs.rm(this.paths.bindingFile, { force: true })
    })
  }

  async readSessions(): Promise<SessionsState> {
    return (await readJson<SessionsState>(this.paths.sessionsFile)) ?? {}
  }

  async getSession(userId: string): Promise<SessionRecord | undefined> {
    const sessions = await this.readSessions()
    return sessions[userId]
  }

  async setSession(userId: string, record: SessionRecord): Promise<void> {
    await this.mutate(async () => {
      const sessions = (await readJson<SessionsState>(this.paths.sessionsFile)) ?? {}
      sessions[userId] = record
      await writeJsonAtomic(this.paths.sessionsFile, sessions)
    })
  }

  async deleteSession(userId: string): Promise<void> {
    await this.mutate(async () => {
      const sessions = (await readJson<SessionsState>(this.paths.sessionsFile)) ?? {}
      delete sessions[userId]
      await writeJsonAtomic(this.paths.sessionsFile, sessions)
    })
  }

  async clearSessions(): Promise<void> {
    await this.mutate(async () => {
      await fs.rm(this.paths.sessionsFile, { force: true })
    })
  }

  async hasProcessed(id: string): Promise<boolean> {
    const state = (await readJson<ProcessedState>(this.paths.processedFile)) ?? { ids: [] }
    return state.ids.includes(id)
  }

  async markProcessed(id: string): Promise<void> {
    await this.mutate(async () => {
      const state = (await readJson<ProcessedState>(this.paths.processedFile)) ?? { ids: [] }
      if (state.ids.includes(id)) return
      state.ids.push(id)
      if (state.ids.length > MAX_PROCESSED_IDS) {
        state.ids = state.ids.slice(-MAX_PROCESSED_IDS)
      }
      await writeJsonAtomic(this.paths.processedFile, state)
    })
  }
}
