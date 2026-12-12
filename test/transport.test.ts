import assert from "node:assert/strict"
import fs from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { createLogger } from "../src/log.ts"
import { toSendContent, WechatSdkTransport, type InboundMessage, type LoginEvent } from "../src/transport.ts"

function sendJson(res: http.ServerResponse, value: unknown): void {
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(value))
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString("utf8")
}

function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timed out"))
      setTimeout(tick, 20)
    }
    tick()
  })
}

test("login, inbound message, and reply through a fake iLink server", async () => {
  let updates = 0
  let sendBody: Record<string, unknown> | undefined

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const route = url.pathname

    if (route.endsWith("/ilink/bot/get_bot_qrcode")) {
      sendJson(res, { qrcode: "qr-1", qrcode_img_content: "https://example.test/qr" })
      return
    }

    if (route.endsWith("/ilink/bot/get_qrcode_status")) {
      sendJson(res, {
        status: "confirmed",
        bot_token: "token-1",
        ilink_bot_id: "bot@im.bot",
        ilink_user_id: "user@im.wechat",
        baseurl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      })
      return
    }

    if (route.endsWith("/ilink/bot/getupdates")) {
      updates += 1
      if (updates === 1) {
        sendJson(res, {
          ret: 0,
          get_updates_buf: "cursor-1",
          longpolling_timeout_ms: 200,
          msgs: [
            {
              message_id: "m-1",
              from_user_id: "user@im.wechat",
              to_user_id: "bot@im.bot",
              client_id: "c-1",
              create_time_ms: Date.now(),
              message_type: 1,
              message_state: 2,
              context_token: "context-1",
              item_list: [{ type: 1, text_item: { text: "hi" } }],
            },
          ],
        })
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
      sendJson(res, { ret: 0, msgs: [], get_updates_buf: "cursor-1", longpolling_timeout_ms: 200 })
      return
    }

    if (route.endsWith("/ilink/bot/sendmessage")) {
      sendBody = JSON.parse(await readBody(req)) as Record<string, unknown>
      sendJson(res, { ret: 0, message_id: "server-1" })
      return
    }

    if (route.endsWith("/ilink/bot/getconfig")) {
      sendJson(res, { ret: 0, typing_ticket: "ticket-1" })
      return
    }

    sendJson(res, { ret: 0 })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-transport-"))

  const transport = new WechatSdkTransport({
    storageDir,
    baseUrl,
    botAgent: "test/1.0",
    logLevel: "silent",
    verifyPin: false,
    logger: createLogger("silent"),
  })

  try {
    const events: LoginEvent[] = []
    const credentials = await transport.login((event) => events.push(event))
    assert.equal(credentials.accountId, "bot@im.bot")
    assert.ok(events.some((event) => event.kind === "qr"))
    assert.ok(events.some((event) => event.kind === "connected"))
    assert.equal(transport.status().loggedIn, true)

    let inbound: InboundMessage | undefined
    await transport.start(async (message) => {
      inbound = message
    })

    await waitFor(() => Boolean(inbound))
    assert.equal(inbound?.text, "hi")
    assert.equal(inbound?.userId, "user@im.wechat")
    assert.equal(inbound?.id, "m-1")

    await transport.reply(inbound!, "hello")
    await waitFor(() => Boolean(sendBody))
    const msg = sendBody?.msg as Record<string, unknown>
    const items = msg?.item_list as Array<Record<string, unknown>>
    assert.equal(msg?.context_token, "context-1")
    assert.equal((items[0]?.text_item as Record<string, unknown>)?.text, "hello")
  } finally {
    transport.stop()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("toSendContent maps media content to SDK SendContent", () => {
  const data = Buffer.from("media-bytes")

  const image = toSendContent({ kind: "image", data, caption: "看图" })
  assert.deepEqual(image, { image: data, caption: "看图" })
  assert.equal((image as { image: Buffer }).image, data)

  assert.deepEqual(toSendContent({ kind: "image", data }), { image: data, caption: undefined })
  assert.deepEqual(toSendContent({ kind: "video", data, caption: "视频" }), { video: data, caption: "视频" })
  assert.deepEqual(toSendContent({ kind: "video", data }), { video: data, caption: undefined })

  // file 未提供 fileName 时回退到 "file.bin"
  assert.deepEqual(toSendContent({ kind: "file", data }), { file: data, fileName: "file.bin", caption: undefined })
  assert.deepEqual(toSendContent({ kind: "file", data, fileName: "report.pdf", caption: "文档" }), {
    file: data,
    fileName: "report.pdf",
    caption: "文档",
  })
})
