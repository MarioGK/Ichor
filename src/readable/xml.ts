/**
 * Safe XML reader via fast-xml-parser (processEntities: false, refuses DOCTYPE)
 * and shared OOXML container/relationship helpers.
 */
import { posix } from "node:path"
import { XMLParser } from "fast-xml-parser"
import { unpack as unpackZip } from "../zip.ts"
import {
  MAX_XML_DEPTH,
  MAX_XML_NODES,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_PART_BYTES,
  MAX_ZIP_TOTAL_BYTES,
} from "./common.ts"

export class DoctypeError extends Error {
  constructor() {
    super("XML contains a disallowed DOCTYPE declaration.")
    this.name = "DoctypeError"
  }
}

export type XmlNode = {
  tag: string
  local: string
  attrs: Record<string, string>
  children: (XmlNode | string)[]
}

type FxpEntry = Record<string, unknown>

function decodeXmlEntities(s: string): string {
  if (!s.includes("&")) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, body: string) => {
    switch (body) {
      case "amp": return "&"
      case "lt": return "<"
      case "gt": return ">"
      case "quot": return "\""
      case "apos": return "'"
    }
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return ""
      }
      return String.fromCodePoint(cp)
    }
    return full
  })
}

function localNameOf(tag: string): string {
  const colon = tag.indexOf(":")
  return colon >= 0 ? tag.slice(colon + 1) : tag
}

function fxpItemsToChildren(items: unknown): (XmlNode | string)[] {
  if (!Array.isArray(items)) return []
  const out: (XmlNode | string)[] = []
  for (const item of items as FxpEntry[]) {
    if (!item || typeof item !== "object") continue
    const attrs = (item[":@"] && typeof item[":@"] === "object" ? item[":@"] : {}) as Record<string, string>
    for (const key of Object.keys(item)) {
      if (key === ":@") continue
      const val = item[key]
      if (key === "#text") {
        if (typeof val === "string" && val.length > 0) out.push(val)
      } else if (key === "#cdata") {
        if (Array.isArray(val)) {
          for (const c of val as FxpEntry[]) {
            if (typeof c?.["#text"] === "string" && c["#text"].length > 0) out.push(c["#text"])
          }
        }
      } else {
        out.push({
          tag: key,
          local: localNameOf(key),
          attrs,
          children: fxpItemsToChildren(val),
        })
      }
    }
  }
  return out
}

export function parseXml(xml: string): XmlNode {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new DoctypeError()
  }
  const source = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml
  let nodes = 0
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
    processEntities: false,
    cdataPropName: "#cdata",
    maxNestedTags: MAX_XML_DEPTH,
    updateTag: (tag) => (++nodes > MAX_XML_NODES ? false : tag),
    tagValueProcessor: (_tag, val) => (typeof val === "string" ? decodeXmlEntities(val) : val),
    attributeValueProcessor: (_attr, val) => (typeof val === "string" ? decodeXmlEntities(val) : val),
  })
  const parsed = parser.parse(source)
  return { tag: "#root", local: "#root", attrs: {}, children: fxpItemsToChildren(parsed) }
}

export function attrOf(node: XmlNode, local: string): string | undefined {
  if (local in node.attrs) return node.attrs[local]
  const suffix = `:${local}`
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.endsWith(suffix)) return v
  }
  return undefined
}

export function relIdOf(node: XmlNode): string | undefined {
  if ("r:id" in node.attrs) return node.attrs["r:id"]
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.endsWith(":id")) return v
  }
  return node.attrs["id"]
}

export function childElements(node: XmlNode, local?: string): XmlNode[] {
  const out: XmlNode[] = []
  for (const c of node.children) {
    if (typeof c !== "string" && (!local || c.local === local)) out.push(c)
  }
  return out
}

export function findFirst(node: XmlNode, local: string): XmlNode | undefined {
  for (const c of node.children) {
    if (typeof c === "string") continue
    if (c.local === local) return c
    const found = findFirst(c, local)
    if (found) return found
  }
  return undefined
}

export function findAll(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (typeof c === "string") continue
    if (c.local === local) out.push(c)
    findAll(c, local, out)
  }
  return out
}

export function textContent(node: XmlNode): string {
  let out = ""
  for (const c of node.children) {
    out += typeof c === "string" ? c : textContent(c)
  }
  return out
}

export function isOle2(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
}

export function resolveRelPath(basePart: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1)
  const dir = posix.dirname(basePart)
  return posix.normalize(dir === "." ? target : posix.join(dir, target))
}

export function parseRels(xml: string, basePart: string): Map<string, { target: string; type: string }> {
  const doc = parseXml(xml)
  const rels = new Map<string, { target: string; type: string }>()
  for (const rel of findAll(doc, "Relationship")) {
    const id = attrOf(rel, "Id")
    const target = attrOf(rel, "Target")
    const type = attrOf(rel, "Type") ?? ""
    const targetMode = attrOf(rel, "TargetMode")
    if (!id || !target || targetMode === "External") continue
    rels.set(id, { target: resolveRelPath(basePart, target), type })
  }
  return rels
}

export function unpackOfficeParts(bytes: Uint8Array, missing: string[]): Map<string, Uint8Array> | undefined {
  let res: ReturnType<typeof unpackZip>
  try {
    res = unpackZip(bytes, {
      maxEntries: MAX_ZIP_ENTRIES,
      maxEntryBytes: MAX_ZIP_PART_BYTES,
      maxTotalBytes: MAX_ZIP_TOTAL_BYTES,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Archive is damaged."
    missing.push(`This file is damaged and could not be unpacked (${msg})`)
    return undefined
  }
  if (res.truncated) missing.push(res.truncated)
  if (res.bad.length > 0) {
    const reasons = [...new Set(res.bad.map(b => b.reason))].slice(0, 3).join(" ")
    missing.push(`Skipped ${res.bad.length} unsafe or damaged part${res.bad.length === 1 ? "" : "s"} in the file: ${reasons}`)
  }
  const map = new Map<string, Uint8Array>()
  for (const e of res.entries) {
    map.set(e.path.toLowerCase(), e.bytes)
  }
  return map
}

export function partText(parts: Map<string, Uint8Array>, path: string): string | undefined {
  const raw = parts.get(path.toLowerCase())
  if (!raw) return undefined
  return new TextDecoder("utf-8").decode(raw)
}
