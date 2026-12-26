/** Parsers for NUL-delimited Git diff/numstat/check-attr output and image magic-byte sniffing. */

import { sniff } from "../media.ts"
import { ALLOWED_IMAGES, type ChangeFileState } from "./types.ts"

// --- Parsing Git --raw -z and --numstat -z ---

export type RawRec = {
  oldMode: string
  newMode: string
  oldSha: string
  newSha: string
  status: string
  rawPath: string
  rawOld?: string
}

export function parseRawZ(buf: string): RawRec[] {
  const out: RawRec[] = []
  let i = 0
  while (i < buf.length) {
    if (buf[i] === "\n") { i++; continue }
    if (buf[i] !== ":") break
    const nul = buf.indexOf("\0", i)
    if (nul < 0) break
    const meta = buf.slice(i + 1, nul)
    const parts = meta.split(" ")
    if (parts.length < 5) break
    const [oldMode = "", newMode = "", oldSha = "", newSha = "", status = ""] = parts
    i = nul + 1
    const isRename = status.startsWith("R") || status.startsWith("C")
    const nul1 = buf.indexOf("\0", i)
    if (nul1 < 0) break
    const firstPath = buf.slice(i, nul1)
    i = nul1 + 1
    if (isRename) {
      const nul2 = buf.indexOf("\0", i)
      if (nul2 < 0) break
      const secondPath = buf.slice(i, nul2)
      i = nul2 + 1
      out.push({ oldMode, newMode, oldSha, newSha, status, rawOld: firstPath, rawPath: secondPath })
    } else {
      out.push({ oldMode, newMode, oldSha, newSha, status, rawPath: firstPath })
    }
  }
  return out
}

export type NumStat = { added: number; removed: number; binary: boolean }

export function parseNumStatZ(buf: string): Map<string, NumStat> {
  const out = new Map<string, NumStat>()
  let i = 0
  while (i < buf.length) {
    const tab1 = buf.indexOf("\t", i)
    if (tab1 < 0) break
    const aStr = buf.slice(i, tab1)
    const tab2 = buf.indexOf("\t", tab1 + 1)
    if (tab2 < 0) break
    const rStr = buf.slice(tab1 + 1, tab2)
    i = tab2 + 1
    let key: string
    if (buf[i] === "\0") {
      // Rename/copy format: added\tremoved\t\0old\0new\0
      i++
      const nul1 = buf.indexOf("\0", i)
      if (nul1 < 0) break
      const oldP = buf.slice(i, nul1)
      i = nul1 + 1
      const nul2 = buf.indexOf("\0", i)
      if (nul2 < 0) break
      const newP = buf.slice(i, nul2)
      i = nul2 + 1
      key = `${oldP}\0${newP}`
    } else {
      const nul = buf.indexOf("\0", i)
      if (nul < 0) break
      const p = buf.slice(i, nul)
      i = nul + 1
      key = `\0${p}`
    }
    const binary = aStr === "-" || rStr === "-"
    out.set(key, {
      added: binary ? 0 : (Number(aStr) || 0),
      removed: binary ? 0 : (Number(rStr) || 0),
      binary,
    })
  }
  return out
}

export function parseCheckAttrZ(buf: string): Map<string, string> {
  const out = new Map<string, string>()
  const parts = buf.split("\0")
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const p = parts[i]!, val = parts[i + 2]!
    if (p) out.set(p, val)
  }
  return out
}

export function splitSections(raw: string, sep: string): Map<string, string> {
  const out = new Map<string, string>()
  const marker = `\0${sep}:`
  let pos = raw.indexOf(marker)
  while (pos >= 0) {
    const nameStart = pos + marker.length
    const nameEnd = raw.indexOf("\0", nameStart)
    if (nameEnd < 0) break
    const name = raw.slice(nameStart, nameEnd)
    const next = raw.indexOf(marker, nameEnd + 1)
    const body = next >= 0 ? raw.slice(nameEnd + 1, next) : raw.slice(nameEnd + 1)
    out.set(name, body)
    pos = next
  }
  return out
}

export function stateOf(r: RawRec): ChangeFileState {
  if (r.status === "A" || r.status.startsWith("C")) return "added"
  if (r.status === "D") return "deleted"
  if (r.status.startsWith("R")) return "renamed"
  if (r.oldSha === r.newSha && r.oldMode !== r.newMode) return "mode"
  return "changed"
}

export function sniffImageHead(b64: string | undefined): string | undefined {
  if (!b64) return undefined
  try {
    const bytes = new Uint8Array(Buffer.from(b64, "base64"))
    if (!bytes.byteLength) return undefined
    const mime = sniff(bytes)
    return mime && ALLOWED_IMAGES.has(mime) ? mime : undefined
  } catch {
    return undefined
  }
}
