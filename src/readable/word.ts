/**
 * Word (.docx) reader extracting headings, lists, tables, footnotes, and endnotes.
 */
import type { Readable } from "../kinds.ts"
import { capText, finalize } from "./common.ts"
import {
  attrOf,
  childElements,
  DoctypeError,
  findAll,
  findFirst,
  isOle2,
  parseXml,
  partText,
  textContent,
  unpackOfficeParts,
  type XmlNode,
} from "./xml.ts"

export function readWord(bytes: Uint8Array): Readable {
  const missing: string[] = []
  if (isOle2(bytes)) {
    return {
      kind: "word",
      text: "",
      missing: ["This Word file is password-protected or uses an older binary format and could not be read."],
    }
  }
  const parts = unpackOfficeParts(bytes, missing)
  if (!parts) return { kind: "word", text: "", missing }

  const docXml = partText(parts, "word/document.xml")
  if (!docXml) {
    missing.push("This Word document is missing word/document.xml and could not be read.")
    return { kind: "word", text: "", missing }
  }

  try {
    const doc = parseXml(docXml)

    // Heading styles map from word/styles.xml
    const headingStyles = new Map<string, number>()
    const stylesXml = partText(parts, "word/styles.xml")
    if (stylesXml) {
      const stylesDoc = parseXml(stylesXml)
      for (const st of findAll(stylesDoc, "style")) {
        const id = attrOf(st, "styleId")
        if (!id) continue
        const nameNode = findFirst(st, "name")
        const styleName = (nameNode ? attrOf(nameNode, "val") : "") ?? ""
        const m = /^heading\s*([1-6])$/i.exec(styleName) ?? /^Heading([1-6])$/i.exec(id)
        if (m) {
          headingStyles.set(id, Number(m[1]))
        } else if (/^title$/i.test(styleName) || /^title$/i.test(id)) {
          headingStyles.set(id, 1)
        }
      }
    }

    // List numbering formats from word/numbering.xml
    const numFmts = new Map<string, Map<number, string>>()
    const numberingXml = partText(parts, "word/numbering.xml")
    if (numberingXml) {
      const numDoc = parseXml(numberingXml)
      const abstractFmts = new Map<string, Map<number, string>>()
      for (const abs of findAll(numDoc, "abstractNum")) {
        const absId = attrOf(abs, "abstractNumId")
        if (!absId) continue
        const lvls = new Map<number, string>()
        for (const lvl of childElements(abs, "lvl")) {
          const ilvl = Number(attrOf(lvl, "ilvl") ?? "0")
          const fmtNode = findFirst(lvl, "numFmt")
          const fmt = fmtNode ? (attrOf(fmtNode, "val") ?? "decimal") : "decimal"
          lvls.set(ilvl, fmt)
        }
        abstractFmts.set(absId, lvls)
      }
      for (const num of findAll(numDoc, "num")) {
        const numId = attrOf(num, "numId")
        const absNode = findFirst(num, "abstractNumId")
        const absId = absNode ? attrOf(absNode, "val") : undefined
        if (numId && absId && abstractFmts.has(absId)) {
          numFmts.set(numId, abstractFmts.get(absId)!)
        }
      }
    }

    let imageCount = 0
    for (const k of parts.keys()) {
      if (k.startsWith("word/media/")) imageCount++
    }
    if (parts.has("word/vbaproject.bin")) {
      missing.push("This Word document contains macros that were not run or read.")
    }

    const referencedFootnotes: string[] = []
    const referencedEndnotes: string[] = []
    const listCounters = new Map<string, number>()

    function extractInline(node: XmlNode): string {
      let out = ""
      for (const child of node.children) {
        if (typeof child === "string") continue
        switch (child.local) {
          case "pPr":
          case "rPr":
          case "del":
          case "instrText":
          case "fldChar":
          case "Fallback":
            break
          case "t":
            out += textContent(child)
            break
          case "tab":
            out += "\t"
            break
          case "br":
          case "cr":
            out += "\n"
            break
          case "noBreakHyphen":
            out += "-"
            break
          case "footnoteReference": {
            const id = attrOf(child, "id")
            if (id) {
              out += `[^${id}]`
              if (!referencedFootnotes.includes(id)) referencedFootnotes.push(id)
            }
            break
          }
          case "endnoteReference": {
            const id = attrOf(child, "id")
            if (id) {
              out += `[^e${id}]`
              if (!referencedEndnotes.includes(id)) referencedEndnotes.push(id)
            }
            break
          }
          case "drawing":
          case "pict":
          case "imagedata":
            imageCount++
            break
          default:
            out += extractInline(child)
            break
        }
      }
      return out
    }

    function formatParagraph(p: XmlNode): string {
      const raw = extractInline(p).trim()
      if (!raw) return ""
      const pPr = childElements(p, "pPr")[0]
      let headingLevel = 0
      let listPrefix = ""
      if (pPr) {
        const pStyle = childElements(pPr, "pStyle")[0]
        const styleId = pStyle ? attrOf(pStyle, "val") : undefined
        if (styleId && headingStyles.has(styleId)) {
          headingLevel = headingStyles.get(styleId)!
        } else if (styleId && /^Heading([1-6])$/i.test(styleId)) {
          headingLevel = Number(styleId.slice(7))
        }
        if (!headingLevel) {
          const outline = childElements(pPr, "outlineLvl")[0]
          const lvl = outline ? Number(attrOf(outline, "val")) : NaN
          if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) {
            headingLevel = lvl + 1
          }
        }
        const numPr = childElements(pPr, "numPr")[0]
        if (numPr && !headingLevel) {
          const numIdNode = childElements(numPr, "numId")[0]
          const ilvlNode = childElements(numPr, "ilvl")[0]
          const numId = numIdNode ? attrOf(numIdNode, "val") : undefined
          const ilvl = Number((ilvlNode ? attrOf(ilvlNode, "val") : undefined) ?? "0")
          if (numId && numId !== "0") {
            const fmt = numFmts.get(numId)?.get(ilvl) ?? "bullet"
            if (fmt !== "none") {
              const indent = "  ".repeat(Math.min(ilvl, 6))
              if (fmt === "bullet") {
                listPrefix = `${indent}- `
              } else {
                const counterKey = `${numId}:${ilvl}`
                const next = (listCounters.get(counterKey) ?? 0) + 1
                listCounters.set(counterKey, next)
                listPrefix = `${indent}${next}. `
              }
            }
          }
        }
      }
      if (headingLevel > 0) return `${"#".repeat(headingLevel)} ${raw}`
      if (listPrefix) return `${listPrefix}${raw}`
      return raw
    }

    function formatTable(tbl: XmlNode): string {
      const rows: string[][] = []
      for (const tr of childElements(tbl, "tr")) {
        const cells: string[] = []
        for (const tc of childElements(tr, "tc")) {
          const cellParts: string[] = []
          for (const child of childElements(tc)) {
            if (child.local === "p") {
              const t = extractInline(child).trim()
              if (t) cellParts.push(t)
            } else if (child.local === "tbl") {
              cellParts.push(formatTable(child))
            }
          }
          cells.push(cellParts.join(" ").replace(/\|/g, "\\|").replace(/\r?\n/g, " "))
        }
        if (cells.length > 0) rows.push(cells)
      }
      if (rows.length === 0) return ""
      const colCount = Math.max(...rows.map(r => r.length))
      const lines: string[] = []
      for (let r = 0; r < rows.length; r++) {
        const padded = rows[r]!.slice()
        while (padded.length < colCount) padded.push("")
        lines.push(`| ${padded.join(" | ")} |`)
        if (r === 0) {
          lines.push(`| ${padded.map(() => "---").join(" | ")} |`)
        }
      }
      return lines.join("\n")
    }

    const blocks: string[] = []
    const body = findFirst(doc, "body") ?? doc
    for (const child of childElements(body)) {
      if (child.local === "p") {
        const line = formatParagraph(child)
        if (line) blocks.push(line)
      } else if (child.local === "tbl") {
        const tbl = formatTable(child)
        if (tbl) blocks.push(tbl)
      } else if (child.local === "sdt") {
        const content = findFirst(child, "sdtContent")
        if (content) {
          for (const inner of childElements(content)) {
            if (inner.local === "p") {
              const line = formatParagraph(inner)
              if (line) blocks.push(line)
            } else if (inner.local === "tbl") {
              const tbl = formatTable(inner)
              if (tbl) blocks.push(tbl)
            }
          }
        }
      }
    }

    // Footnotes
    const footnotesXml = partText(parts, "word/footnotes.xml")
    if (footnotesXml) {
      const fnDoc = parseXml(footnotesXml)
      const fnMap = new Map<string, string>()
      for (const fn of findAll(fnDoc, "footnote")) {
        const type = attrOf(fn, "type")
        if (type === "separator" || type === "continuationSeparator") continue
        const id = attrOf(fn, "id")
        if (!id) continue
        const lines: string[] = []
        for (const p of findAll(fn, "p")) {
          const t = extractInline(p).trim()
          if (t) lines.push(t)
        }
        if (lines.length > 0) fnMap.set(id, lines.join(" "))
      }
      if (fnMap.size > 0) {
        const orderedIds = [
          ...referencedFootnotes.filter(id => fnMap.has(id)),
          ...[...fnMap.keys()].filter(id => !referencedFootnotes.includes(id)),
        ]
        blocks.push(orderedIds.map(id => `[^${id}]: ${fnMap.get(id)!}`).join("\n"))
      }
    }

    // Endnotes
    const endnotesXml = partText(parts, "word/endnotes.xml")
    if (endnotesXml) {
      const enDoc = parseXml(endnotesXml)
      const enMap = new Map<string, string>()
      for (const en of findAll(enDoc, "endnote")) {
        const type = attrOf(en, "type")
        if (type === "separator" || type === "continuationSeparator") continue
        const id = attrOf(en, "id")
        if (!id) continue
        const lines: string[] = []
        for (const p of findAll(en, "p")) {
          const t = extractInline(p).trim()
          if (t) lines.push(t)
        }
        if (lines.length > 0) enMap.set(id, lines.join(" "))
      }
      if (enMap.size > 0) {
        const orderedIds = [
          ...referencedEndnotes.filter(id => enMap.has(id)),
          ...[...enMap.keys()].filter(id => !referencedEndnotes.includes(id)),
        ]
        blocks.push(orderedIds.map(id => `[^e${id}]: ${enMap.get(id)!}`).join("\n"))
      }
    }

    if (imageCount > 0) {
      missing.push("This Word document contains pictures that were not read.")
    }

    const text = capText(blocks.join("\n\n"), missing)
    return finalize({ kind: "word", text, missing })
  } catch (err) {
    if (err instanceof DoctypeError) {
      return {
        kind: "word",
        text: "",
        missing: ["This Word document contains a disallowed XML DOCTYPE declaration and was refused."],
      }
    }
    return {
      kind: "word",
      text: "",
      missing: ["This Word document is damaged and could not be read."],
    }
  }
}
