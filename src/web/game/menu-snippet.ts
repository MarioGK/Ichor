/**
 * Lightweight plain-text snippet helper for the side menu, avoiding pulling `marked`
 * (via src/blocks.ts) into the first-load entry bundle.
 */

import { outputLabel } from "../../output-format.ts"

const QUEST_LINE = /^\[quest\s+([1-9]\d*)\]$/
const PICTURES_LINE = /^\[pictures\s+([1-9]\d*)\]$/
const LOGO_LINE = /^\[logo\]$/
const SEP_CELL = /^:?-+:?$/
const CHART_HEAD = /^(bar|line)\s+(.+)$/
const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/

function isTableSeparator(line: string): boolean {
  const s = line.trim()
  if (!s.includes("|") && !s.includes("-")) return false
  const stripped = s.replace(/^\||\|$/g, "")
  const parts = stripped.split("|").map(c => c.trim())
  return parts.length >= 1 && parts.every(c => SEP_CELL.test(c))
}

function stripInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/_([^_\n]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

export type MenuSnippetOptions = {
  brackets?: boolean
  questTitle?: (n: number) => string | undefined
  workspace?: string
}

export function menuPlainSnippet(text: string, opts?: MenuSnippetOptions): string {
  const brackets = opts?.brackets ?? true
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const parts: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed) { i++; continue }

    // Fenced code blocks (including ```chart)
    const fence = FENCE_OPEN.exec(trimmed)
    if (fence) {
      const marker = fence[1]!
      const lang = (fence[2] ?? "").trim().toLowerCase()
      const closeRe = new RegExp(`^${marker[0]}{${marker.length},}\\s*$`)
      const body: string[] = []
      i++
      while (i < lines.length && !closeRe.test(lines[i]!.trim())) {
        body.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      const label = brackets && outputLabel(lang)
      if (label) { parts.push(label); continue }
      if (lang === "chart") {
        const first = body.find(l => l.trim().length > 0)?.trim() ?? ""
        const head = CHART_HEAD.exec(first)
        if (head) {
          parts.push(head[2]!.trim())
          continue
        }
      }
      const cleaned = body.join(" ").replace(/\s+/g, " ").trim()
      if (cleaned) parts.push(cleaned)
      continue
    }

    // Markdown table header + separator + body rows
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      i += 2
      while (i < lines.length && lines[i]!.trim().includes("|")) i++
      parts.push("Table")
      continue
    }

    if (brackets) {
      const qm = QUEST_LINE.exec(trimmed)
      if (qm) {
        const n = Number(qm[1])
        if (Number.isSafeInteger(n) && n > 0) {
          const title = opts?.questTitle?.(n)?.trim()
          parts.push(title ? `Quest ${n}: ${title}` : `Quest ${n}`)
          i++
          continue
        }
      }
      const pm = PICTURES_LINE.exec(trimmed)
      if (pm) {
        const n = Number(pm[1])
        if (Number.isSafeInteger(n) && n > 0) {
          parts.push(`Pictures of quest ${n}`)
          i++
          continue
        }
      }
      if (LOGO_LINE.test(trimmed)) {
        parts.push(opts?.workspace?.trim() || "Logo")
        i++
        continue
      }
    }

    const cleaned = stripInline(line)
    if (cleaned) parts.push(cleaned)
    i++
  }
  return parts.join(" ").replace(/\s+/g, " ").trim()
}
