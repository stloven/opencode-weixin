import fs from "node:fs/promises"
import path from "node:path"

import type { ResolvedOptions } from "./config.ts"

export interface Paths {
  stateDir: string
  storageDir: string
  bindingFile: string
  sessionsFile: string
  processedFile: string
  lockFile: string
  qrPng: string
  mediaDir: string
  pluginLog: string
}

export function resolvePaths(options: ResolvedOptions): Paths {
  return {
    stateDir: options.stateDir,
    storageDir: options.storageDir,
    bindingFile: path.join(options.stateDir, "binding.json"),
    sessionsFile: path.join(options.stateDir, "sessions.json"),
    processedFile: path.join(options.stateDir, "processed.json"),
    lockFile: path.join(options.stateDir, "bridge.lock"),
    qrPng: path.join(options.stateDir, "login-qr.png"),
    mediaDir: path.join(options.stateDir, "media"),
    pluginLog: path.join(options.stateDir, "plugin.log"),
  }
}

export async function ensureStateDirs(paths: Paths): Promise<void> {
  await fs.mkdir(paths.stateDir, { recursive: true, mode: 0o700 })
  await fs.mkdir(paths.storageDir, { recursive: true, mode: 0o700 })
  await fs.mkdir(paths.mediaDir, { recursive: true, mode: 0o700 })
}
