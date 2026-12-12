import type { Plugin } from "@opencode/plugin"

import type { Runtime } from "./runtime.ts"

function hasFlag(text: string, flag: string): boolean {
  return new RegExp(`(^|\\s)${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(text)
}

export async function registerCommands(ctx: Plugin.Context, runtime: Runtime): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "wx-login",
      description: "扫码绑定微信 ClawBot（默认专用会话，--shared 绑定当前会话）",
      execute: async ({ sessionID, prompt }) => {
        const shared = hasFlag(prompt.text, "--shared")
        runtime.kickLogin(sessionID, shared ? "shared" : "dedicated")
      },
    })

    editor.add({
      name: "wx-status",
      description: "查看微信 ClawBot 绑定、登录和轮询状态",
      execute: async ({ sessionID }) => {
        await runtime.notify(sessionID, await runtime.statusText())
      },
    })

    editor.add({
      name: "wx-log",
      description: "查看微信 ClawBot 最近日志",
      execute: async ({ sessionID }) => {
        await runtime.notify(sessionID, await runtime.logTail())
      },
    })

    editor.add({
      name: "wx-use",
      description: "把微信绑定切换到当前项目目录（--shared 绑定当前会话）",
      execute: async ({ sessionID, prompt }) => {
        const shared = hasFlag(prompt.text, "--shared")
        await runtime.use(sessionID, shared ? "shared" : "dedicated")
      },
    })

    editor.add({
      name: "wx-logout",
      description: "解除微信绑定并清除凭据",
      execute: async ({ sessionID }) => {
        await runtime.logout(sessionID)
      },
    })
  })
}
