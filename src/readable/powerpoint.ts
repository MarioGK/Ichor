/**
 * PowerPoint (.pptx) reader preserving slide order and extracting speaker notes.
 */
import { posix } from "node:path"
import type { Readable } from "../kinds.ts"
import { capText, finalize } from "./common.ts"
import {
  attrOf,
  childElements,
  DoctypeError,
  findAll,
  findFirst,
  isOle2,
  parseRels,
  parseXml,
  partText,
  relIdOf,
  textContent,
  unpackOfficeParts,
  type XmlNode,
} from "./xml.ts"

function extractDrawingParagraph(p: XmlNode): string {
  let out = ""
  for (const c of p.children) {
    if (typeof c === "string") continue
    if (c.local === "r" || c.local === "fld") {
      for (const rc of c.children) {
        if (typeof rc !== "string" && rc.local === "t") out += textContent(rc)
      }
    } else if (c.local === "br") {
      out += "\n"
    } else if (c.local === "tab") {
      out += "\t"
    } else if (c.local === "t") {
      out += textContent(c)
    }
  }
  return out
}

function extractSlideText(doc: XmlNode, skipSlideNumberPlaceholder: boolean): { lines: string[]; hasPic: boolean } {
  const lines: string[] = []
  let hasPic = false

  function walkNode(node: XmlNode): void {
    if (node.local === "pic") {
      hasPic = true
      return
    }
    if (node.local === "sp") {
      if (skipSlideNumberPlaceholder) {
        const ph = findFirst(node, "ph")
        const phType = ph ? attrOf(ph, "type") : undefined
        if (phType === "sldNum" || phType === "sldImg") return
      }
      const txBody = findFirst(node, "txBody")
      if (txBody) {
        for (const p of childElements(txBody, "p")) {
          const t = extractDrawingParagraph(p).trim()
          if (t) lines.push(t)
        }
      }
      return
    }
    if (node.local === "tbl") {
      for (const tr of childElements(node, "tr")) {
        const cells: string[] = []
        for (const tc of childElements(tr, "tc")) {
          const cellLines: string[] = []
          for (const p of findAll(tc, "p")) {
            const t = extractDrawingParagraph(p).trim()
            if (t) cellLines.push(t)
          }
          cells.push(cellLines.join(" "))
        }
        if (cells.some(c => c.length > 0)) lines.push(`| ${cells.join(" | ")} |`)
      }
      return
    }
    for (const c of node.children) {
      if (typeof c !== "string") walkNode(c)
    }
  }

  walkNode(doc)
  return { lines, hasPic }
}

export function readPowerPoint(bytes: Uint8Array): Readable {
  const missing: string[] = []
  if (isOle2(bytes)) {
    return {
      kind: "powerpoint",
      text: "",
      missing: ["This PowerPoint file is password-protected or uses an older binary format and could not be read."],
    }
  }
  const parts = unpackOfficeParts(bytes, missing)
  if (!parts) return { kind: "powerpoint", text: "", missing }

  const presXml = partText(parts, "ppt/presentation.xml")
  if (!presXml) {
    missing.push("This PowerPoint presentation is missing ppt/presentation.xml and could not be read.")
    return { kind: "powerpoint", text: "", missing }
  }

  try {
    const presDoc = parseXml(presXml)
    const relsXml = partText(parts, "ppt/_rels/presentation.xml.rels")
    const presRels = relsXml ? parseRels(relsXml, "ppt/presentation.xml") : new Map<string, { target: string; type: string }>()

    const slidePaths: string[] = []
    const sldIdLst = findFirst(presDoc, "sldIdLst")
    if (sldIdLst) {
      for (const sldId of childElements(sldIdLst, "sldId")) {
        const rid = relIdOf(sldId)
        const target = rid ? presRels.get(rid)?.target : undefined
        if (target) slidePaths.push(target)
      }
    }

    let hasMedia = false
    for (const k of parts.keys()) {
      if (k.startsWith("ppt/media/")) hasMedia = true
    }
    if (parts.has("ppt/vbaproject.bin")) {
      missing.push("This PowerPoint presentation contains macros that were not run or read.")
    }

    const sections: string[] = []
    for (let i = 0; i < slidePaths.length; i++) {
      const slidePath = slidePaths[i]!
      const slideXml = partText(parts, slidePath)
      if (!slideXml) {
        missing.push(`Slide ${i + 1} could not be found in the presentation.`)
        continue
      }
      const slideDoc = parseXml(slideXml)
      const slideData = extractSlideText(slideDoc, false)
      if (slideData.hasPic) hasMedia = true

      // Find notes slide via slide's own .rels
      const slideDir = posix.dirname(slidePath)
      const slideBase = posix.basename(slidePath)
      const slideRelsPath = posix.join(slideDir, "_rels", `${slideBase}.rels`)
      const slideRelsXml = partText(parts, slideRelsPath)
      let notesLines: string[] = []
      if (slideRelsXml) {
        const sRels = parseRels(slideRelsXml, slidePath)
        for (const rel of sRels.values()) {
          if (rel.type.endsWith("/notesSlide")) {
            const notesXml = partText(parts, rel.target)
            if (notesXml) {
              const notesDoc = parseXml(notesXml)
              notesLines = extractSlideText(notesDoc, true).lines
            }
            break
          }
        }
      }

      const bodyParts = [`## Slide ${i + 1}`]
      if (slideData.lines.length > 0) bodyParts.push(slideData.lines.join("\n"))
      if (notesLines.length > 0) bodyParts.push(`Notes:\n${notesLines.join("\n")}`)
      sections.push(bodyParts.join("\n\n"))
    }

    if (hasMedia) {
      missing.push("This PowerPoint presentation contains pictures that were not read.")
    }

    const text = capText(sections.join("\n\n"), missing)
    return finalize({ kind: "powerpoint", text, pages: slidePaths.length, missing })
  } catch (err) {
    if (err instanceof DoctypeError) {
      return {
        kind: "powerpoint",
        text: "",
        missing: ["This PowerPoint presentation contains a disallowed XML DOCTYPE declaration and was refused."],
      }
    }
    return {
      kind: "powerpoint",
      text: "",
      missing: ["This PowerPoint presentation is damaged and could not be read."],
    }
  }
}
