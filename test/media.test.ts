import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { resolveOptions } from "../src/config.ts"
import {
  outboundKindFor,
  planOutboundMedia,
  pruneMedia,
  resolveOutboundFile,
  saveInboundMedia,
} from "../src/media.ts"
import { resolvePaths } from "../src/paths.ts"

async function makeWorkspace(t: { after: (fn: () => Promise<void>) => void }) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-media-"))
  const paths = resolvePaths(resolveOptions({ stateDir }))
  await fs.mkdir(paths.mediaDir, { recursive: true, mode: 0o700 })
  const project = path.join(stateDir, "project")
  await fs.mkdir(project, { recursive: true })
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }))
  return { stateDir, paths, project }
}

test("saveInboundMedia writes into mediaDir with fileName extension", async (t) => {
  const { paths } = await makeWorkspace(t)
  const data = Buffer.from("png-bytes")

  const saved = await saveInboundMedia(paths, "wx/msg:1", {
    data,
    type: "image",
    fileName: "photo.PNG",
  })

  assert.equal(path.dirname(saved.path), paths.mediaDir)
  assert.match(path.basename(saved.path), /^wxmsg1-[0-9a-f]{8}\.png$/)
  assert.equal(saved.name, "photo.PNG")
  assert.equal(saved.kind, "image")
  assert.equal(saved.bytes, data.length)
  assert.equal((await fs.stat(saved.path)).mode & 0o777, 0o600)
  assert.deepEqual(await fs.readFile(saved.path), data)
})

test("saveInboundMedia infers extension from kind and format", async (t) => {
  const { paths } = await makeWorkspace(t)

  const voice = await saveInboundMedia(paths, "m-voice", {
    data: Buffer.from("silk"),
    type: "voice",
    format: "wav",
  })
  assert.ok(voice.path.endsWith(".wav"))
  assert.equal(voice.name, "wechat-voice.wav")

  const file = await saveInboundMedia(paths, "m-file", { data: Buffer.from("x"), type: "file" })
  assert.ok(file.path.endsWith(".bin"))
  assert.equal(file.name, "wechat-file.bin")

  const image = await saveInboundMedia(paths, "m-image", { data: Buffer.from("x"), type: "image" })
  assert.ok(image.path.endsWith(".jpg"))

  const video = await saveInboundMedia(paths, "m-video", { data: Buffer.from("x"), type: "video" })
  assert.ok(video.path.endsWith(".mp4"))
})

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

test("saveInboundMedia sniffs image extensions without fileName", async (t) => {
  const { paths } = await makeWorkspace(t)
  const webpHeader = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from([0x10, 0x00, 0x00, 0x00]),
    Buffer.from("WEBP"),
  ])
  const cases: Array<[string, Buffer, string]> = [
    ["png", Buffer.concat([PNG_HEADER, Buffer.from("rest")]), ".png"],
    ["jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), ".jpg"],
    ["gif87", Buffer.from("GIF87a...."), ".gif"],
    ["gif89", Buffer.from("GIF89a...."), ".gif"],
    ["webp", Buffer.concat([webpHeader, Buffer.from("rest")]), ".webp"],
    ["unknown", Buffer.from("plain-bytes"), ".jpg"],
  ]

  for (const [label, data, ext] of cases) {
    const saved = await saveInboundMedia(paths, `m-${label}`, { data, type: "image" })
    assert.ok(saved.path.endsWith(ext), `${label} should end with ${ext}`)
    assert.equal(saved.name, `wechat-image${ext}`)
  }
})

test("saveInboundMedia prefers fileName extension over magic sniffing", async (t) => {
  const { paths } = await makeWorkspace(t)

  const saved = await saveInboundMedia(paths, "m-named", {
    data: Buffer.concat([PNG_HEADER, Buffer.from("x")]),
    type: "image",
    fileName: "capture.bin",
  })

  assert.ok(saved.path.endsWith(".bin"))
  assert.equal(saved.name, "capture.bin")
})

test("saveInboundMedia sanitizes and truncates display names", async (t) => {
  const { paths } = await makeWorkspace(t)
  const data = Buffer.concat([PNG_HEADER, Buffer.from("x")])

  const messy = await saveInboundMedia(paths, "m-messy", {
    data,
    type: "image",
    fileName: "  图\x00片\x1f\n名\x7f.png  ",
  })
  assert.equal(messy.name, "图片名.png")

  const long = await saveInboundMedia(paths, "m-long", {
    data,
    type: "image",
    fileName: `${"a".repeat(200)}.png`,
  })
  assert.equal(long.name, "a".repeat(120))
})

test("saveInboundMedia falls back when fileName is empty", async (t) => {
  const { paths } = await makeWorkspace(t)
  const data = Buffer.concat([PNG_HEADER, Buffer.from("x")])

  const empty = await saveInboundMedia(paths, "m-empty", { data, type: "image", fileName: "" })
  assert.equal(empty.name, "wechat-image.png")
  assert.ok(empty.path.endsWith(".png"))

  const onlyControl = await saveInboundMedia(paths, "m-control", {
    data,
    type: "image",
    fileName: "\x00\x01",
  })
  // fileName 存在但清洗后为空：回退到默认展示名；扩展名沿用“有 fileName 时不嗅探”的默认值。
  assert.equal(onlyControl.name, "wechat-image.jpg")
})

test("planOutboundMedia keeps directive order and resolves relative paths", async (t) => {
  const { project: root } = await makeWorkspace(t)
  await fs.writeFile(path.join(root, "rel.png"), "img")
  await fs.writeFile(path.join(root, "doc.pdf"), "pdf")

  const plan = await planOutboundMedia(
    `第一行\n[[send-image:rel.png]]\n中间 [[send-file:${path.join(root, "doc.pdf")}]] 结尾`,
    { roots: [root], maxBytes: 1024 * 1024 },
  )

  assert.deepEqual(
    plan.media.map((item) => item.kind),
    ["image", "file"],
  )
  assert.equal(plan.media[0]?.path, path.join(root, "rel.png"))
  assert.equal(plan.media[1]?.path, path.join(root, "doc.pdf"))
  assert.equal(plan.media[0]?.bytes, 3)
  assert.deepEqual(plan.warnings, [])
  assert.ok(!plan.text.includes("[["))
  assert.ok(plan.text.startsWith("第一行\n"))
  assert.ok(plan.text.endsWith(" 结尾"))
})

test("planOutboundMedia is case-insensitive and cleans blank lines", async (t) => {
  const { project: root } = await makeWorkspace(t)
  const target = path.join(root, "a.png")
  await fs.writeFile(target, "a")

  const plan = await planOutboundMedia(`说明\n\n[[SEND-IMAGE:${target}]]\n\n\n\n结尾`, {
    roots: [root],
    maxBytes: 1024,
  })

  assert.equal(plan.media.length, 1)
  assert.equal(plan.text, "说明\n\n结尾")
})

test("planOutboundMedia rejects escaped paths using separator-aware prefixes", async (t) => {
  const { project: root } = await makeWorkspace(t)
  const sibling = `${root}c`
  await fs.mkdir(sibling, { recursive: true })
  await fs.writeFile(path.join(sibling, "evil.png"), "x")
  const rootFile = path.join(root, "ok.png")
  await fs.writeFile(rootFile, "x")

  const plan = await planOutboundMedia(`[[send-image:${path.join(sibling, "evil.png")}]]`, {
    roots: [root],
    maxBytes: 1024,
  })

  assert.equal(plan.media.length, 0)
  assert.equal(plan.warnings.length, 1)
  assert.ok(plan.warnings[0]?.includes("越界"))
  assert.equal(plan.text, "")

  const ok = await planOutboundMedia(`[[send-image:${rootFile}]]`, { roots: [root], maxBytes: 1024 })
  assert.equal(ok.media.length, 1)
  assert.deepEqual(ok.warnings, [])
})

test("planOutboundMedia rejects missing files, non-files and oversized files", async (t) => {
  const { project: root } = await makeWorkspace(t)
  const dir = path.join(root, "folder")
  await fs.mkdir(dir, { recursive: true })
  const big = path.join(root, "big.bin")
  await fs.writeFile(big, Buffer.alloc(2048))

  const plan = await planOutboundMedia(
    [
      `[[send-file:${path.join(root, "nope.png")}]]`,
      `[[send-file:${dir}]]`,
      `[[send-video:${big}]]`,
    ].join("\n"),
    { roots: [root], maxBytes: 1024 },
  )

  assert.equal(plan.media.length, 0)
  assert.equal(plan.warnings.length, 3)
  assert.ok(plan.warnings[0]?.includes("不存在"))
  assert.ok(plan.warnings[1]?.includes("不是文件"))
  assert.ok(plan.warnings[2]?.includes("过大"))
  for (const warning of plan.warnings) assert.match(warning, /^⚠️ /)
  assert.equal(plan.text, "")
})

test("outboundKindFor routes common extensions", () => {
  assert.equal(outboundKindFor("a.PNG"), "image")
  assert.equal(outboundKindFor("a.mp4"), "video")
  assert.equal(outboundKindFor("a.pptx"), "file")
  assert.equal(outboundKindFor("a.unknown"), "file")
})

test("resolveOutboundFile validates a single file for tool calls", async (t) => {
  const { project: root } = await makeWorkspace(t)
  const ppt = path.join(root, "deck.pptx")
  await fs.writeFile(ppt, Buffer.from("ppt-bytes"))
  await fs.writeFile(path.join(root, "shot.png"), "png")

  const ok = await resolveOutboundFile("deck.pptx", { roots: [root], maxBytes: 1024 })
  assert.equal(ok.warning, undefined)
  assert.equal(ok.media?.path, ppt)
  assert.equal(ok.media?.kind, "file")
  assert.equal(ok.media?.bytes, 9)

  const image = await resolveOutboundFile("shot.png", { roots: [root], maxBytes: 1024 })
  assert.equal(image.media?.kind, "image")

  const missing = await resolveOutboundFile("nope.pptx", { roots: [root], maxBytes: 1024 })
  assert.equal(missing.media, undefined)
  assert.match(missing.warning ?? "", /不存在/)
})

test("resolveOutboundFile rejects escaped, non-file and oversized paths", async (t) => {
  const { project: root } = await makeWorkspace(t)
  const sibling = `${root}c`
  await fs.mkdir(sibling, { recursive: true })
  await fs.writeFile(path.join(sibling, "evil.pptx"), "x")
  const folder = path.join(root, "folder")
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(root, "big.pptx"), Buffer.alloc(2048))

  const outside = await resolveOutboundFile(path.join(sibling, "evil.pptx"), {
    roots: [root],
    maxBytes: 1024,
  })
  assert.match(outside.warning ?? "", /越界/)

  const directory = await resolveOutboundFile("folder", { roots: [root], maxBytes: 1024 })
  assert.match(directory.warning ?? "", /不是文件/)

  const big = await resolveOutboundFile("big.pptx", { roots: [root], maxBytes: 1024 })
  assert.match(big.warning ?? "", /过大/)
})

test("pruneMedia deletes stale files and keeps fresh ones", async (t) => {
  const { paths } = await makeWorkspace(t)
  const stale = path.join(paths.mediaDir, "old.png")
  const fresh = path.join(paths.mediaDir, "new.png")
  await fs.writeFile(stale, "old")
  await fs.writeFile(fresh, "new")

  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000)
  await fs.utimes(stale, tenDaysAgo, tenDaysAgo)

  const removed = await pruneMedia(paths, 7 * 24 * 3600 * 1000)

  assert.equal(removed, 1)
  await assert.rejects(fs.stat(stale))
  assert.equal((await fs.stat(fresh)).size, 3)
})

test("pruneMedia returns 0 when mediaDir does not exist", async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "wx-media-missing-"))
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }))
  const paths = resolvePaths(resolveOptions({ stateDir }))

  assert.equal(await pruneMedia(paths, 1000), 0)
})
