import { Plugin } from "@opencode/plugin"

import { registerCommands } from "./commands.ts"
import { PLUGIN_ID, resolveOptions } from "./config.ts"
import { createLogger, setLogFile, type Logger } from "./log.ts"
import { ensureStateDirs, resolvePaths } from "./paths.ts"
import { Runtime } from "./runtime.ts"
import { StateStore } from "./store.ts"
import { registerWechatTools } from "./tools.ts"

interface SharedRuntime {
  runtime: Runtime
  refs: number
  signature: string
  retire?: NodeJS.Timeout
}

/** Keep a runtime alive across plugin re-evaluations (hot reload/config churn). */
const RETIRE_MS = 15_000

/**
 * OpenCode can evaluate this module again on hot reload and run `setup` more
 * than once for the same location. Keep the runtime registry on `globalThis`
 * so a re-evaluated module reuses the runtime that already owns the long poll
 * instead of starting a second one that cannot acquire the lock.
 */
const REGISTRY_KEY = Symbol.for("opencode-weixin.shared-runtimes")

function sharedRuntimes(): Map<string, SharedRuntime> {
  const store = globalThis as unknown as Record<symbol, Map<string, SharedRuntime> | undefined>
  let registry = store[REGISTRY_KEY]
  if (!registry) {
    registry = new Map()
    store[REGISTRY_KEY] = registry
  }
  return registry
}

function releaseShared(key: string, logger: Logger): void {
  const registry = sharedRuntimes()
  const entry = registry.get(key)
  if (!entry) return
  entry.refs = Math.max(0, entry.refs - 1)
  if (entry.refs > 0) return

  // A plugin reload disposes the old instance before the new one is set up.
  // Retire after a grace period so the replacement reuses the live runtime
  // instead of stopping the poller and aborting an in-flight WeChat turn.
  if (entry.retire) clearTimeout(entry.retire)
  entry.retire = setTimeout(() => {
    const current = registry.get(key)
    if (!current || current !== entry || current.refs > 0) return
    registry.delete(key)
    void current.runtime.dispose().catch((error) => {
      logger.error("释放微信运行时失败", error)
    })
  }, RETIRE_MS)
  entry.retire.unref?.()
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const options = resolveOptions(ctx.options)
    const logger = createLogger(options.logLevel)

    if (!options.enabled) {
      logger.info("插件已禁用")
      return
    }

    const paths = resolvePaths(options)
    await ensureStateDirs(paths)
    setLogFile(paths.pluginLog)

    const key = `${options.stateDir}\u0000${ctx.location.directory}`
    const signature = JSON.stringify(options)
    const existing = sharedRuntimes().get(key)
    if (existing && existing.signature === signature) {
      if (existing.retire) {
        clearTimeout(existing.retire)
        existing.retire = undefined
      }
      existing.refs += 1
      logger.debug(`复用已加载的微信运行时（${ctx.location.directory}）`)
      await registerCommands(ctx, existing.runtime)
      if (options.media) await registerWechatTools(ctx, existing.runtime)
      return () => releaseShared(key, logger)
    }
    if (existing) {
      sharedRuntimes().delete(key)
      if (existing.retire) clearTimeout(existing.retire)
      await existing.runtime.dispose()
    }

    const store = new StateStore(paths)
    const runtime = new Runtime({ ctx, options, paths, store, logger })
    const entry: SharedRuntime = { runtime, refs: 1, signature }
    sharedRuntimes().set(key, entry)

    try {
      await registerCommands(ctx, runtime)
      if (options.media) await registerWechatTools(ctx, runtime)
      await runtime.init()
    } catch (error) {
      sharedRuntimes().delete(key)
      await runtime.dispose()
      throw error
    }

    return () => releaseShared(key, logger)
  },
})
