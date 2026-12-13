import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import type { Paths } from "./paths.ts"
import type { DownloadedMedia } from "./transport.ts"

type MediaKind = DownloadedMedia["type"]
type OutboundKind = Exclude<MediaKind, "voice">

export interface SavedMedia {
  path: string
  name: string
  kind: MediaKind
  bytes: number
}

const EXTENSION_BY_KIND: Record<MediaKind, string> = {
  image: ".jpg",
  video: ".mp4",
  voice: ".silk",
  file: ".bin",
}

const SAFE_EXTENSION = /^\.[A-Za-z0-9]{1,16}$/
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g
const MAX_DISPLAY_NAME_LENGTH = 120

function sanitizeMessageId(messageId: string): string {
  const cleaned = messageId.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40)
  return cleaned === "" ? "media" : cleaned
}

function extensionOf(fileName: string): string | undefined {
  const ext = path.extname(fileName)
  return SAFE_EXTENSION.test(ext) ? ext.toLowerCase() : undefined
}

function startsWithBytes(data: Buffer, bytes: number[]): boolean {
  if (data.length < bytes.length) return false
  return bytes.every((byte, index) => data[index] === byte)
}

/** Sniff common image formats so inbound images without a fileName get a usable extension. */
function sniffImageExtension(data: Buffer): string | undefined {
  if (startsWithBytes(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return ".png"
  if (startsWithBytes(data, [0xff, 0xd8, 0xff])) return ".jpg"
  if (data.length >= 6) {
    const head = data.subarray(0, 6).toString("latin1")
    if (head === "GIF87a" || head === "GIF89a") return ".gif"
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("latin1") === "RIFF" &&
    data.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return ".webp"
  }
  return undefined
}

function inferExtension(media: DownloadedMedia): string {
  if (media.fileName) {
    const ext = extensionOf(media.fileName)
    if (ext) return ext
  }
  if (media.type === "image" && !media.fileName) {
    return sniffImageExtension(media.data) ?? EXTENSION_BY_KIND.image
  }
  if (media.type === "voice" && media.format === "wav") return ".wav"
  return EXTENSION_BY_KIND[media.type] ?? ".bin"
}

function displayName(media: DownloadedMedia, ext: string): string {
  if (media.fileName !== undefined) {
    const cleaned = media.fileName.replace(CONTROL_CHARS, "").trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
    if (cleaned !== "") return cleaned
  }
  return `wechat-${media.type}${ext}`
}

export async function saveInboundMedia(
  paths: Paths,
  messageId: string,
  media: DownloadedMedia,
): Promise<SavedMedia> {
  const ext = inferExtension(media)
  const fileName = sanitizeMessageId(messageId)
  const suffix = crypto.randomBytes(4).toString("hex")
  const target = path.join(paths.mediaDir, `${fileName}-${suffix}${ext}`)

  await fs.writeFile(target, media.data, { mode: 0o600 })

  return {
    path: target,
    name: displayName(media, ext),
    kind: media.type,
    bytes: media.data.length,
  }
}

/** Delete regular files under `mediaDir` whose mtime is older than `maxAgeMs`. */
export async function pruneMedia(paths: Paths, maxAgeMs: number): Promise<number> {
  let entries
  try {
    entries = await fs.readdir(paths.mediaDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
    throw error
  }

  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const target = path.join(paths.mediaDir, entry.name)
    try {
      const stat = await fs.stat(target)
      if (stat.mtimeMs >= cutoff) continue
      await fs.unlink(target)
      removed += 1
    } catch {
      // File vanished or is not removable; leave it for the next run.
    }
  }
  return removed
}

export interface OutboundMedia {
  path: string
  kind: OutboundKind
  bytes: number
}

export interface OutboundPlan {
  text: string
  media: OutboundMedia[]
  warnings: string[]
}

export interface OutboundResolveOptions {
  roots: string[]
  maxBytes: number
}

export interface OutboundResolution {
  media?: OutboundMedia
  /** 解析失败的原因；成功时不存在。 */
  warning?: string
}

interface ResolvedFile {
  path: string
  bytes: number
}

interface FileResolution {
  file?: ResolvedFile
  warning?: string
}

const SEND_COMMAND = /\[\[send-(image|file|video):\s*([^\]\n]*?)\s*\]\]/gi

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"])
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi"])

/** 根据扩展名推断出站媒体类型；未知扩展名按普通文件处理。 */
export function outboundKindFor(fileName: string): OutboundKind {
  const ext = path.extname(fileName).toLowerCase()
  if (IMAGE_EXTENSIONS.has(ext)) return "image"
  if (VIDEO_EXTENSIONS.has(ext)) return "video"
  return "file"
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024)
    return `${Number.isInteger(mb) ? mb.toFixed(0) : mb.toFixed(1)} MB`
  }
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${bytes} B`
}

function isInside(root: string, target: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
  return target.startsWith(prefix)
}

async function realpathOrUndefined(target: string): Promise<string | undefined> {
  try {
    return await fs.realpath(target)
  } catch {
    return undefined
  }
}

async function resolveRoots(roots: string[]): Promise<string[]> {
  const list = await Promise.all(roots.map((root) => realpathOrUndefined(root)))
  return list.filter((root): root is string => root !== undefined)
}

async function resolveOutboundPath(
  rawPath: string,
  opts: { roots: string[]; base: string; maxBytes: number },
): Promise<FileResolution> {
  if (!rawPath) return { warning: "文件不存在" }

  const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(opts.base, rawPath)
  const real = await realpathOrUndefined(candidate)
  if (!real) return { warning: "文件不存在" }

  if (!opts.roots.some((root) => isInside(root, real))) return { warning: "路径越界" }

  let stat
  try {
    stat = await fs.stat(real)
  } catch {
    return { warning: "文件不存在" }
  }
  if (!stat.isFile()) return { warning: "不是文件" }
  if (stat.size > opts.maxBytes) {
    return { warning: `文件过大（超过 ${formatBytes(opts.maxBytes)}）` }
  }

  return { file: { path: real, bytes: stat.size } }
}

/**
 * 校验单个待发送文件：解析相对路径、限制在允许的根目录内、拒绝目录和超大文件。
 * 供出站指令解析和微信发送工具共用。
 */
export async function resolveOutboundFile(
  rawPath: string,
  opts: OutboundResolveOptions,
  kind?: OutboundKind,
): Promise<OutboundResolution> {
  const roots = await resolveRoots(opts.roots)
  const result = await resolveOutboundPath(rawPath.trim(), {
    roots,
    base: opts.roots[0] ?? process.cwd(),
    maxBytes: opts.maxBytes,
  })
  if (!result.file) return { warning: result.warning }
  return {
    media: {
      ...result.file,
      kind: kind ?? outboundKindFor(path.basename(result.file.path)),
    },
  }
}

/**
 * Parse `[[send-image:<path>]]` style directives out of a reply.
 *
 * Every directive is stripped from the text; directives that cannot be turned
 * into a sendable file are reported as one Chinese warning per line.
 */
export async function planOutboundMedia(
  text: string,
  opts: { roots: string[]; maxBytes: number },
): Promise<OutboundPlan> {
  const roots = await resolveRoots(opts.roots)
  const base = opts.roots[0] ?? process.cwd()

  const media: OutboundMedia[] = []
  const warnings: string[] = []

  for (const match of text.matchAll(SEND_COMMAND)) {
    const kind = match[1]?.toLowerCase() as OutboundKind | undefined
    const rawPath = (match[2] ?? "").trim()
    const label = match[0]
    if (!kind) continue

    const result = await resolveOutboundPath(rawPath, { roots, base, maxBytes: opts.maxBytes })
    if (!result.file) {
      warnings.push(`⚠️ 已忽略发送指令 ${label}：${result.warning ?? "未知原因"}`)
      continue
    }
    media.push({ ...result.file, kind })
  }

  return { text: cleanText(text), media, warnings }
}

/** Drop send directives and collapse the blank lines they leave behind. */
function cleanText(text: string): string {
  const lines = text.replace(SEND_COMMAND, "").replace(/\r\n/g, "\n").split("\n")
  const kept: string[] = []
  for (const line of lines) {
    if (line.trim() === "") {
      if (kept.length > 0 && kept[kept.length - 1] === "") continue
      kept.push("")
      continue
    }
    kept.push(line.trimEnd())
  }
  return kept.join("\n").trim()
}
