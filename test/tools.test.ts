import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { createLogger } from "../src/log.ts"
import { createWechatSendFileTool, registerWechatTools, type WechatToolDeps } from "../src/tools.ts"
import type { OutboundMediaContent } from "../src/transport.ts"

async function makeRoot(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wx-tools-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

interface Sent {
  userId: string
  content: OutboundMediaContent
}

function makeTool(root: string, sent: Sent[], overrides: Partial<WechatToolDeps> = {}) {
  return createWechatSendFileTool({
    logger: createLogger("silent"),
    resolveUserId: () => "u1@im.wechat",
    mediaRoots: () => [root],
    maxMediaBytes: () => 1024,
    sendMedia: async (userId, content) => {
      sent.push({ userId, content })
    },
    ...overrides,
  })
}

const context = { sessionID: "ses_1" }

test("wechat_send_file sends an existing file to the WeChat user", async (t) => {
  const root = await makeRoot(t)
  const data = Buffer.from("ppt-data")
  await fs.writeFile(path.join(root, "deck.pptx"), data)
  const sent: Sent[] = []
  const tool = makeTool(root, sent)

  const result = await tool.execute({ path: "deck.pptx" }, context)

  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.userId, "u1@im.wechat")
  assert.equal(sent[0]?.content.kind, "file")
  assert.equal(sent[0]?.content.fileName, "deck.pptx")
  assert.deepEqual([...((sent[0]?.content.data ?? Buffer.alloc(0)))], [...data])
  assert.match(String(result.content), /deck\.pptx/)
})

test("wechat_send_file keeps image kind for image extensions", async (t) => {
  const root = await makeRoot(t)
  await fs.writeFile(path.join(root, "shot.png"), "png")
  const sent: Sent[] = []
  const tool = makeTool(root, sent)

  await tool.execute({ path: path.join(root, "shot.png") }, context)

  assert.equal(sent[0]?.content.kind, "image")
  assert.equal(sent[0]?.content.fileName, "shot.png")
})

test("wechat_send_file rejects sessions without a WeChat user", async (t) => {
  const root = await makeRoot(t)
  await fs.writeFile(path.join(root, "deck.pptx"), "x")
  const sent: Sent[] = []
  const tool = makeTool(root, sent, { resolveUserId: () => undefined })

  await assert.rejects(tool.execute({ path: "deck.pptx" }, context), /没有关联微信用户/)
  assert.equal(sent.length, 0)
})

test("wechat_send_file rejects missing, escaped and oversized files", async (t) => {
  const root = await makeRoot(t)
  const outside = path.join(await makeRoot(t), "secret.pptx")
  await fs.writeFile(outside, "secret")
  await fs.writeFile(path.join(root, "big.pptx"), Buffer.alloc(2048))
  const sent: Sent[] = []
  const tool = makeTool(root, sent)

  await assert.rejects(tool.execute({ path: "nope.pptx" }, context), /无法发送文件.*不存在/)
  await assert.rejects(tool.execute({ path: outside }, context), /无法发送文件.*越界/)
  await assert.rejects(tool.execute({ path: "big.pptx" }, context), /无法发送文件.*过大/)
  assert.equal(sent.length, 0)
})

test("wechat_send_file rejects an empty path", async (t) => {
  const root = await makeRoot(t)
  const tool = makeTool(root, [])

  await assert.rejects(tool.execute({ path: "   " }, context), /path 不能为空/)
})

test("registerWechatTools registers the send-file tool", async () => {
  const added: Array<{ name?: string }> = []
  const ctx = {
    tool: {
      transform: async (fn: (editor: { add: (tool: { name?: string }) => void }) => void) => {
        fn({ add: (tool) => added.push(tool) })
      },
    },
  }

  await registerWechatTools(ctx as never, {
    logger: createLogger("silent"),
    resolveWechatUser: () => "u1@im.wechat",
    mediaRoots: [],
    mediaMaxBytes: 1024,
    sendWechatMedia: async () => {},
  } as never)

  assert.equal(added.length, 1)
  assert.equal(added[0]?.name, "wechat_send_file")
})
