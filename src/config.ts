import os from "node:os"
import path from "node:path"

export const PLUGIN_ID = "opencode-weixin"
export const PLUGIN_VERSION = "0.1.0"

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent"
export type SessionMode = "dedicated" | "shared"

export interface ModelRef {
  providerID: string
  id: string
}

export interface ResolvedOptions {
  enabled: boolean
  stateDir: string
  storageDir: string
  sessionMode: SessionMode
  allowFrom: string[]
  replyChunkSize: number
  agent?: string
  model?: ModelRef
  typing: boolean
  botAgent: string
  logLevel: LogLevel
  turnTimeoutMs: number
  verifyPin: boolean
  media: boolean
  mediaMaxBytes: number
  progress: boolean
  progressIntervalMs: number
  remotePermission: boolean
  forms: boolean
  formTimeoutMs: number
}

const LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error", "silent"]

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function asNumber(value: unknown, fallback: number, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return value >= min ? value : fallback
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
}

function asModel(value: unknown): ModelRef | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const providerID = asString(record.providerID)
  const id = asString(record.id)
  if (!providerID || !id) return undefined
  return { providerID, id }
}

function asSessionMode(value: unknown): SessionMode {
  return value === "shared" ? "shared" : "dedicated"
}

function asLogLevel(value: unknown): LogLevel {
  return typeof value === "string" && (LOG_LEVELS as string[]).includes(value) ? (value as LogLevel) : "info"
}

export function defaultStateDir(): string {
  const base = asString(process.env.XDG_STATE_HOME) ?? path.join(os.homedir(), ".local", "state")
  // Historical directory name, kept so existing bindings and credentials survive upgrades.
  return path.join(base, "opencode", "wechat-clawbot")
}

export function resolveOptions(raw: unknown): ResolvedOptions {
  const options = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const stateDir = asString(options.stateDir) ?? defaultStateDir()
  const storageDir = asString(options.storageDir) ?? path.join(stateDir, "sdk")

  return {
    enabled: asBoolean(options.enabled, true),
    stateDir,
    storageDir,
    sessionMode: asSessionMode(options.sessionMode),
    allowFrom: asStringArray(options.allowFrom),
    replyChunkSize: Math.floor(asNumber(options.replyChunkSize, 3500, 200)),
    agent: asString(options.agent),
    model: asModel(options.model),
    typing: asBoolean(options.typing, true),
    botAgent: asString(options.botAgent) ?? `${PLUGIN_ID}/${PLUGIN_VERSION}`,
    logLevel: asLogLevel(options.logLevel),
    turnTimeoutMs: Math.floor(asNumber(options.turnTimeoutMs, 30 * 60 * 1000, 0)),
    verifyPin: asBoolean(options.verifyPin, false),
    media: asBoolean(options.media, true),
    mediaMaxBytes: Math.floor(asNumber(options.mediaMaxBytes, 20 * 1024 * 1024, 1)),
    progress: asBoolean(options.progress, true),
    progressIntervalMs: Math.max(1000, Math.floor(asNumber(options.progressIntervalMs, 3000, 0))),
    remotePermission: asBoolean(options.remotePermission, true),
    forms: asBoolean(options.forms, true),
    formTimeoutMs: Math.floor(asNumber(options.formTimeoutMs, 15 * 60 * 1000, 0)),
  }
}
