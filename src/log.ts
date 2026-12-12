import fs from "node:fs"

import { PLUGIN_ID, type LogLevel } from "./config.ts"

export interface Logger {
  debug(message: string, extra?: unknown): void
  info(message: string, extra?: unknown): void
  warn(message: string, extra?: unknown): void
  error(message: string, extra?: unknown): void
  child(scope: string): Logger
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
}

const MAX_LOG_BYTES = 4 * 1024 * 1024

let logFile: string | undefined
let written = 0

/** Mirror plugin logs to a file: the OpenCode service discards stdout. */
export function setLogFile(file: string): void {
  logFile = file
  try {
    written = fs.statSync(file).size
  } catch {
    written = 0
  }
}

function appendToFile(line: string): void {
  if (!logFile) return
  const text = `${new Date().toISOString()} ${line}\n`
  try {
    if (written > MAX_LOG_BYTES) {
      fs.renameSync(logFile, `${logFile}.1`)
      written = 0
    }
    fs.appendFileSync(logFile, text, { mode: 0o600 })
    written += Buffer.byteLength(text)
  } catch {
    // Logging must never break the bridge.
  }
}


function formatExtra(extra: unknown): string {
  if (extra === undefined) return ""
  if (extra instanceof Error) return ` ${extra.stack ?? extra.message}`
  if (typeof extra === "string") return ` ${extra}`
  try {
    return ` ${JSON.stringify(extra)}`
  } catch {
    return ` ${String(extra)}`
  }
}

export function createLogger(level: LogLevel, scope = ""): Logger {
  const prefix = scope ? `[${PLUGIN_ID}:${scope}]` : `[${PLUGIN_ID}]`
  const threshold = LEVEL_WEIGHT[level]

  const emit = (weight: number, method: "log" | "warn" | "error", message: string, extra?: unknown) => {
    if (weight < threshold) return
    const line = `${prefix} ${message}${formatExtra(extra)}`
    appendToFile(line)
    if (method === "error") console.error(line)
    else if (method === "warn") console.warn(line)
    else console.log(line)
  }

  return {
    debug: (message, extra) => emit(LEVEL_WEIGHT.debug, "log", message, extra),
    info: (message, extra) => emit(LEVEL_WEIGHT.info, "log", message, extra),
    warn: (message, extra) => emit(LEVEL_WEIGHT.warn, "warn", message, extra),
    error: (message, extra) => emit(LEVEL_WEIGHT.error, "error", message, extra),
    child: (childScope) => createLogger(level, scope ? `${scope}:${childScope}` : childScope),
  }
}
