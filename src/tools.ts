import fs from "node:fs/promises"
import path from "node:path"

import type { Plugin } from "@opencode/plugin"

import type { Logger } from "./log.ts"
import { formatBytes, outboundKindFor, resolveOutboundFile } from "./media.ts"
import type { Runtime } from "./runtime.ts"
import type { OutboundMediaContent } from "./transport.ts"

export interface WechatToolDeps {
  logger: Logger
  /** 会话对应的微信用户；没有关联时返回 undefined。 */
  resolveUserId: (sessionID: string) => string | undefined
  /** 允许发送文件的根目录（绑定项目目录 + 微信媒体目录）。 */
  mediaRoots: () => string[]
  maxMediaBytes: () => number
  sendMedia: (userId: string, content: OutboundMediaContent) => Promise<void>
}

interface SendFileInput {
  path?: unknown
}

interface SendFileContext {
  sessionID: string
}

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "要发送的本地文件路径，支持绝对路径或相对绑定项目目录的路径。",
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const

/**
 * 把本地文件推送到当前微信会话。
 *
 * 模型在微信里被要求“发文件/图片/视频”时调用；路径和大小校验与
 * `[[send-file:...]]` 指令共用 `resolveOutboundFile`。
 */
export function createWechatSendFileTool(deps: WechatToolDeps) {
  return {
    name: "wechat_send_file",
    description: [
      "把本地文件发送到当前微信会话（图片、文档、视频均可）。",
      "当用户在微信里要求“把文件/图片/视频发给我”时调用本工具。",
      "path 必须是已存在的普通文件，且位于绑定项目目录或微信媒体目录内；",
      "相对路径按绑定项目目录解析。如果文件还不存在，先在工作目录生成或导出，再调用本工具。",
      `单个文件不超过 ${formatBytes(deps.maxMediaBytes())}。一次只发送一个文件；多个文件请多次调用。`,
      "用本工具发送后，最终回复里不要再写 [[send-file:...]]，否则会重复发送。",
    ].join("\n"),
    input: INPUT_SCHEMA,
    execute: async (input: SendFileInput, context: SendFileContext) => {
      const rawPath = typeof input?.path === "string" ? input.path.trim() : ""
      if (!rawPath) throw new Error("path 不能为空")

      const userId = deps.resolveUserId(context.sessionID)
      if (!userId) {
        throw new Error("当前会话没有关联微信用户，可能尚未绑定微信或微信桥接未运行")
      }

      const resolution = await resolveOutboundFile(rawPath, {
        roots: deps.mediaRoots(),
        maxBytes: deps.maxMediaBytes(),
      })
      if (!resolution.media) {
        throw new Error(`无法发送文件：${resolution.warning ?? "未知原因"}`)
      }

      const media = resolution.media
      const data = await fs.readFile(media.path)
      const fileName = path.basename(media.path)
      await deps.sendMedia(userId, {
        // 未知扩展名统一按 file 发送，SDK 会再按文件名自动路由。
        kind: outboundKindFor(fileName),
        data,
        fileName,
        caption: "",
      })

      deps.logger.info(`工具发送微信文件 ${fileName}（${formatBytes(data.length)}）`)
      return { content: `已发送文件到微信：${fileName}（${formatBytes(data.length)}）` }
    },
  }
}

export async function registerWechatTools(ctx: Plugin.Context, runtime: Runtime): Promise<void> {
  const tool = createWechatSendFileTool({
    logger: runtime.logger,
    resolveUserId: (sessionID) => runtime.resolveWechatUser(sessionID),
    mediaRoots: () => runtime.mediaRoots,
    maxMediaBytes: () => runtime.mediaMaxBytes,
    sendMedia: (userId, content) => runtime.sendWechatMedia(userId, content),
  })

  await ctx.tool.transform((editor) => {
    editor.add(tool as never)
  })
}
