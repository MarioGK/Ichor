/** HTTP response helpers and handlers for `/changes/<questId>/<view>/{file,text,image}` sub-routes. */

import { randomBytes } from "node:crypto"
import { gitRead } from "../git.ts"
import { sniff } from "../media.ts"
import { repoTarget } from "../repos.ts"
import { run } from "../servers.ts"
import type { Project, Server } from "../types.ts"
import { cache, withOpenSlot } from "./cache.ts"
import { splitSections } from "./parse.ts"
import {
  buildGitFileHeader,
  formatGitPatchPart,
  formatUntrackedPatchPart,
  type ParsedPart,
} from "./patch.ts"
import {
  GIT_FILE_IMAGE_SCRIPT,
  GIT_FILE_PATCH_SCRIPT,
  GIT_FILE_TEXT_SCRIPT,
  OPEN_IMAGE_SCRIPT,
  OPEN_TEXT_SCRIPT,
  OPEN_TRACKED_PATCH_SCRIPT,
  OPEN_UNTRACKED_PATCH_SCRIPT,
} from "./scripts.ts"
import { baseName, bytesHavePrivateKey, hasPrivateKey, scrubLine, scrubText } from "./scrub.ts"
import {
  ALLOWED_IMAGES,
  EMPTY_TREE,
  IMMUTABLE_PRIVATE,
  MAX_IMAGE_BYTES,
  MAX_WHOLE_BYTES,
  NO_STORE,
  OPEN_TIMEOUT_MS,
  PART_RE,
  SERVER_PATCH_BYTES,
  SERVER_PATCH_LINES,
  type ChangeFilePatch,
  type ChangeFileText,
  type FileEntry,
  type MarkData,
} from "./types.ts"

// --- Response helpers ---

export const jsonRes = (data: unknown, status = 200, headers: Record<string, string> = NO_STORE) =>
  Response.json(data, { status, headers })
export const wrong = (status: number, why: string, extra: Record<string, string> = {}) =>
  Response.json({ wrong: why }, { status, headers: { ...NO_STORE, ...extra } })
export const notFound = () => wrong(404, "Nothing here.")

function imageResponse(bytes: Uint8Array, mime: string, path: string, immutable = false): Response {
  const safeName = baseName(path).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 200).toWellFormed() || "image"
  const name = encodeURIComponent(safeName).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)
  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      "content-type": mime,
      "content-disposition": `inline; filename*=UTF-8''${name}`,
      "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": immutable ? IMMUTABLE_PRIVATE["cache-control"] : "no-store",
    },
  })
}

function parsePart(raw: string | null): { skip: number; oldLine: number; newLine: number } | null {
  if (!raw || raw === "0") return { skip: 0, oldLine: 0, newLine: 0 }
  const m = PART_RE.exec(raw)
  if (!m) return null
  return { skip: Number(m[1]), oldLine: Number(m[2]), newLine: Number(m[3]) }
}

export type SubRouteCtx = {
  url: URL
  p: Project
  questId: string
  view: string
  mark: string
  markData: Exclude<MarkData, { k: "e" }>
  openServer?: Server
  entry: FileEntry
}

export async function handleFilePatch(ctx: SubRouteCtx): Promise<Response> {
  const { url, p, questId: qId, view, mark, markData, openServer, entry } = ctx
  const q = { id: qId }
  const partParam = url.searchParams.get("part")
    const part = parsePart(partParam)
    if (!part) return notFound()

    const whole = entry.file.kind === "text" && entry.oldSize <= MAX_WHOLE_BYTES && entry.newSize <= MAX_WHOLE_BYTES

    const headers = markData.k === "g" ? IMMUTABLE_PRIVATE : NO_STORE
    if (entry.file.kind === "binary" || entry.file.kind === "image") {
      const patch = `${buildGitFileHeader(entry).join("\n")}\n`
      const out: ChangeFilePatch = { path: entry.file.path, patch, whole: false }
      return jsonRes(out, 200, headers)
    }

    const patchCacheKey = markData.k === "g" ? `file:${q.id}:${view}:${mark}:${entry.file.path}:${part.skip}:${part.oldLine}:${part.newLine}` : undefined
    if (patchCacheKey) {
      const hit = cache.get<ChangeFilePatch>(patchCacheKey)
      if (hit) return jsonRes(hit, 200, headers)
    }

    let parsed: ParsedPart
    if (markData.k === "g") {
      const need = [markData.b, markData.m, markData.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
      const res = await gitRead(
        p,
        GIT_FILE_PATCH_SCRIPT,
        {
          BASE: markData.b,
          MERGE_OTHER: markData.m ?? "",
          HEAD: markData.h,
          FILE_PATH: entry.rawPath,
          OLD_PATH: entry.rawOld ?? "",
          SKIP: String(part.skip),
          LIMIT_LINES: String(SERVER_PATCH_LINES + 1),
          LIMIT_BYTES: String(SERVER_PATCH_BYTES + 1),
        },
        { need, ...(markData.r ? { repo: markData.r } : {}) },
      )
      if (!res.ok || !res.ready) return wrong(503, res.err || "Could not read file patch.")
      const byteLen = Buffer.byteLength(res.out)
      const lineCount = res.out ? res.out.split("\n").length - (res.out.endsWith("\n") ? 1 : 0) : 0
      const serverTruncated = byteLen > SERVER_PATCH_BYTES || lineCount > SERVER_PATCH_LINES
      parsed = await formatGitPatchPart(res.out, entry, part.skip, part.oldLine, part.newLine, serverTruncated)
    } else if (entry.untracked) {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_UNTRACKED_PATCH_SCRIPT,
          {
            ID: repoTarget(p, markData.r).id,
            BRANCH: markData.br,
            FILE_PATH: entry.rawPath,
            SKIP: String(part.skip),
            LIMIT_LINES: String(SERVER_PATCH_LINES + 1),
            LIMIT_BYTES: String(SERVER_PATCH_BYTES + 1),
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out) || /^@nope$/m.test(res.out)) return notFound()
      if (res.out.startsWith("@sym\n")) {
        const target = res.out.slice(5).replace(/\n$/, "")
        if (hasPrivateKey(target)) return notFound()
        const hdr = buildGitFileHeader(entry)
        const patch = `${[...hdr, "@@ -0,0 +1,1 @@", "+" + scrubLine(target), "\\ No newline at end of file"].join("\n")}\n`
        parsed = { patch, privateKeyFound: false }
      } else {
        const m = /^@nl ([01])\n@body\n/.exec(res.out)
        if (!m) return notFound()
        const hasNl = m[1] === "1"
        const body = res.out.slice(m[0].length)
        const byteLen = Buffer.byteLength(body)
        const lineCount = body ? body.split("\n").length - (body.endsWith("\n") ? 1 : 0) : 0
        const serverTruncated = byteLen > SERVER_PATCH_BYTES || lineCount > SERVER_PATCH_LINES
        parsed = await formatUntrackedPatchPart(body, entry, part.skip, hasNl, serverTruncated)
      }
    } else {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_TRACKED_PATCH_SCRIPT,
          {
            ID: repoTarget(p, markData.r).id,
            BRANCH: markData.br,
            WT_HEAD: markData.h,
            FILE_PATH: entry.rawPath,
            OLD_PATH: entry.rawOld ?? "",
            SKIP: String(part.skip),
            LIMIT_LINES: String(SERVER_PATCH_LINES + 1),
            LIMIT_BYTES: String(SERVER_PATCH_BYTES + 1),
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out)) return notFound()
      const byteLen = Buffer.byteLength(res.out)
      const lineCount = res.out ? res.out.split("\n").length - (res.out.endsWith("\n") ? 1 : 0) : 0
      const serverTruncated = byteLen > SERVER_PATCH_BYTES || lineCount > SERVER_PATCH_LINES
      parsed = await formatGitPatchPart(res.out, entry, part.skip, part.oldLine, part.newLine, serverTruncated)
    }

    if (parsed.privateKeyFound) return notFound()
    const out: ChangeFilePatch = {
      path: entry.file.path,
      patch: parsed.patch,
      whole,
      ...(parsed.next ? { next: parsed.next } : {}),
    }
    if (patchCacheKey) cache.set(patchCacheKey, out, Buffer.byteLength(out.patch) + 200)
    return jsonRes(out, 200, headers)
}

export async function handleFileText(ctx: SubRouteCtx): Promise<Response> {
  const { p, questId: qId, view, mark, markData, openServer, entry } = ctx
  const q = { id: qId }
  if (entry.file.kind !== "text") return notFound()
    if (entry.oldSize > MAX_WHOLE_BYTES || entry.newSize > MAX_WHOLE_BYTES) {
      return wrong(413, "This file is too large to load in full.")
    }

    const headers = markData.k === "g" ? IMMUTABLE_PRIVATE : NO_STORE
    const textCacheKey = markData.k === "g" ? `text:${q.id}:${view}:${mark}:${entry.file.path}` : undefined
    if (textCacheKey) {
      const hit = cache.get<ChangeFileText>(textCacheKey)
      if (hit) return jsonRes(hit, 200, headers)
    }

    const sep = randomBytes(8).toString("hex")
    const oldPath = entry.file.state === "added" ? "" : (entry.rawOld ?? entry.rawPath)
    const newPath = entry.file.state === "deleted" ? "" : entry.rawPath

    let rawOut: string
    if (markData.k === "g") {
      const need = [markData.b, markData.m, markData.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
      const res = await gitRead(
        p,
        GIT_FILE_TEXT_SCRIPT,
        {
          BASE: markData.b,
          MERGE_OTHER: markData.m ?? "",
          HEAD: markData.h,
          OLD_PATH: oldPath,
          NEW_PATH: newPath,
          SEP: sep,
          MAX_WHOLE: String(MAX_WHOLE_BYTES),
          EMPTY_TREE,
        },
        { need, ...(markData.r ? { repo: markData.r } : {}) },
      )
      if (!res.ok || !res.ready) return wrong(503, res.err || "Could not read file text.")
      rawOut = res.out
    } else {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_TEXT_SCRIPT,
          {
            ID: repoTarget(p, markData.r).id,
            BRANCH: markData.br,
            WT_HEAD: markData.h,
            OLD_PATH: oldPath,
            NEW_PATH: newPath,
            SEP: sep,
            MAX_WHOLE: String(MAX_WHOLE_BYTES),
            EMPTY_TREE,
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out)) return notFound()
      rawOut = res.out
    }

    const secs = splitSections(rawOut, sep)
    if (secs.has("ESC")) return notFound()
    if (secs.has("OLD_BIG") || secs.has("NEW_BIG")) {
      return wrong(413, "This file is too large to load in full.")
    }

    const rawOld = secs.has("OLD") ? secs.get("OLD")! : null
    const rawNew = secs.has("NEW") ? secs.get("NEW")! : null

    if ((rawOld !== null && hasPrivateKey(rawOld)) || (rawNew !== null && hasPrivateKey(rawNew))) {
      return notFound()
    }

    const out: ChangeFileText = {
      old: rawOld === null ? null : await scrubText(rawOld),
      new: rawNew === null ? null : await scrubText(rawNew),
    }
    if (textCacheKey) {
      cache.set(textCacheKey, out, (out.old ? Buffer.byteLength(out.old) : 0) + (out.new ? Buffer.byteLength(out.new) : 0) + 128)
    }
    return jsonRes(out, 200, headers)
}

export async function handleFileImage(ctx: SubRouteCtx): Promise<Response> {
  const { url, p, markData, openServer, entry } = ctx
  if (entry.file.kind !== "image") return notFound()
  const side = url.searchParams.get("side")
  if (side !== "old" && side !== "new") return notFound()
    if (side === "old" && entry.file.state === "added") return notFound()
    if (side === "new" && entry.file.state === "deleted") return notFound()
    const filePath = side === "old" ? (entry.rawOld ?? entry.rawPath) : entry.rawPath
    const expectedSize = side === "old" ? entry.oldSize : entry.newSize
    if (expectedSize > MAX_IMAGE_BYTES) return wrong(413, "This image is larger than 5 MB.")

    let rawOut: string
    if (markData.k === "g") {
      const need = [markData.b, markData.m, markData.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
      const res = await gitRead(
        p,
        GIT_FILE_IMAGE_SCRIPT,
        {
          BASE: markData.b,
          MERGE_OTHER: markData.m ?? "",
          HEAD: markData.h,
          SIDE: side,
          FILE_PATH: filePath,
          MAX_IMG: String(MAX_IMAGE_BYTES),
          EMPTY_TREE,
        },
        { need, ...(markData.r ? { repo: markData.r } : {}) },
      )
      if (!res.ok || !res.ready) return wrong(503, res.err || "Could not read image.")
      rawOut = res.out
    } else {
      const res = await withOpenSlot(p.id, () =>
        run(
          openServer!,
          OPEN_IMAGE_SCRIPT,
          {
            ID: repoTarget(p, markData.r).id,
            BRANCH: markData.br,
            WT_HEAD: markData.h,
            SIDE: side,
            FILE_PATH: filePath,
            MAX_IMG: String(MAX_IMAGE_BYTES),
            EMPTY_TREE,
          },
          "",
          OPEN_TIMEOUT_MS,
        ),
      )
      if (!res.ok || /^@nowt$/m.test(res.out)) return notFound()
      rawOut = res.out
    }

    if (/^@toobig$/m.test(rawOut)) return wrong(413, "This image is larger than 5 MB.")
    const imgMatch = /(?:^|\n)@img\r?\n/.exec(rawOut)
    if (!imgMatch) return notFound()
    const b64 = rawOut.slice(imgMatch.index + imgMatch[0].length).trim()
    if (!b64) return notFound()

    const bytes = new Uint8Array(Buffer.from(b64, "base64"))
    if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) return wrong(413, "This image is larger than 5 MB.")
    if (bytesHavePrivateKey(bytes)) return notFound()

    const mime = sniff(bytes)
    if (!mime || !ALLOWED_IMAGES.has(mime)) return notFound()

    return imageResponse(bytes, mime, side === "old" ? (entry.file.old ?? entry.file.path) : entry.file.path, markData.k === "g")
}
