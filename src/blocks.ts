/** Pure reading of rich chat forms (quest cards, pictures, workspace logo, tables and charts) and plain-text summaries.
 *  Has no page or React imports so both the server and the page share one definition. */
import { Lexer, type Token, type Tokens } from "marked"
import { outputLabel } from "./output-format.ts"

export const FORMS = ["quest", "pictures", "logo", "table", "chart"] as const
export type FormName = (typeof FORMS)[number]

export const MAX_TABLE_COLS = 12
export const MAX_TABLE_ROWS = 100
export const MAX_CHART_POINTS = 24

export type Align = "left" | "center" | "right"
export type ChartKind = "bar" | "line"
export type ChartPoint = { label: string; value: number; unit: string }

export type QuestBlock = { kind: "quest"; n: number; raw: string }
export type PicturesBlock = { kind: "pictures"; n: number; raw: string }
export type LogoBlock = { kind: "logo"; raw: string }
export type BracketBlock = QuestBlock | PicturesBlock | LogoBlock
export type TableBlock = {
  kind: "table"
  headers: string[]
  align: Align[]
  rows: string[][]
  raw: string
  totalCols: number
  totalRows: number
}
export type ChartBlock = {
  kind: "chart"
  chart: ChartKind
  title: string
  points: ChartPoint[]
  raw: string
}
export type CodeBlock = { kind: "code"; lang: string; code: string; raw: string }
export type TextBlock = { kind: "text"; text: string }

export type Block = TextBlock | CodeBlock | BracketBlock | TableBlock | ChartBlock

const QUEST_LINE = /^\[quest\s+([1-9]\d*)\]$/
const PICTURES_LINE = /^\[pictures\s+([1-9]\d*)\]$/
const LOGO_LINE = /^\[logo\]$/
const SEP_CELL = /^:?-+:?$/
const CHART_HEAD = /^(bar|line)\s+(.+)$/
const CHART_VAL = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(?:(?:\s+|(?=[%°A-Za-z€£¥$]))([^0-9.,+\-\s][^\n]{0,19}))?$/

const lexBlocks = (src: string) => new Lexer({ gfm: true, breaks: false }).lex(src)

function parseBracket(line: string): BracketBlock | undefined {
  const trimmed = line.trim()
  let m = QUEST_LINE.exec(trimmed)
  if (m) {
    const n = Number(m[1])
    if (Number.isSafeInteger(n) && n > 0) return { kind: "quest", n, raw: trimmed }
    return
  }
  m = PICTURES_LINE.exec(trimmed)
  if (m) {
    const n = Number(m[1])
    if (Number.isSafeInteger(n) && n > 0) return { kind: "pictures", n, raw: trimmed }
    return
  }
  if (LOGO_LINE.test(trimmed)) return { kind: "logo", raw: trimmed }
}

/** Splits one Markdown table row into trimmed cells, honoring escaped pipes (\|) and pipes inside inline code. */
function splitTableRow(line: string): string[] | undefined {
  const s = line.trim()
  if (!s) return
  let hasPipe = false
  let inCode = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === "\\" && !inCode) { i++; continue }
    if (ch === "`") { inCode = !inCode; continue }
    if (ch === "|" && !inCode) { hasPipe = true; break }
  }
  if (!hasPipe) return

  let start = 0
  let end = s.length
  if (s[0] === "|") start = 1
  if (end > start && s[end - 1] === "|") {
    let slashes = 0
    for (let i = end - 2; i >= start && s[i] === "\\"; i--) slashes++
    if (slashes % 2 === 0) end--
  }

  const cells: string[] = []
  let cur = ""
  inCode = false
  for (let i = start; i < end; i++) {
    const ch = s[i]!
    if (ch === "\\" && !inCode && i + 1 < end && s[i + 1] === "|") {
      cur += "|"
      i++
      continue
    }
    if (ch === "`") inCode = !inCode
    if (ch === "|" && !inCode) {
      cells.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells.length ? cells : undefined
}

function parseAligns(cells: string[]): Align[] | undefined {
  const out: Align[] = []
  for (const c of cells) {
    if (!SEP_CELL.test(c)) return
    const left = c.startsWith(":")
    const right = c.endsWith(":")
    out.push(left && right ? "center" : right ? "right" : "left")
  }
  return out
}

function toTableBlock(tok: Tokens.Table): TableBlock | undefined {
  const raw = tok.raw.replace(/\n+$/, "")
  const lines = raw.split("\n")
  if (lines.length < 3) return
  const headCells = splitTableRow(lines[0]!)
  if (!headCells) return
  const sepCells = splitTableRow(lines[1]!)
  if (!sepCells || sepCells.length !== headCells.length) return
  const aligns = parseAligns(sepCells)
  if (!aligns) return

  const rawRows: string[][] = []
  for (let i = 2; i < lines.length; i++) {
    const row = splitTableRow(lines[i]!)
    if (!row) return
    rawRows.push(row)
  }
  if (!rawRows.length) return

  const totalCols = headCells.length
  const cols = Math.min(totalCols, MAX_TABLE_COLS)
  const totalRows = rawRows.length
  const headers = headCells.slice(0, cols)
  const align = aligns.slice(0, cols)
  const rows = rawRows.slice(0, MAX_TABLE_ROWS).map(r => {
    const out = r.slice(0, cols)
    while (out.length < cols) out.push("")
    return out
  })
  return { kind: "table", headers, align, rows, raw, totalCols, totalRows }
}

export function isClosedFence(raw: string): boolean {
  const lines = raw.replace(/\n+$/, "").split("\n")
  if (lines.length < 2) return false
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0]!)
  if (!open) return false
  const ch = open[1]![0]!
  const close = new RegExp(`^ {0,3}${ch}{${open[1]!.length},}[ \\t]*$`)
  return close.test(lines.at(-1)!)
}

function parseChart(code: string, raw: string): ChartBlock | undefined {
  const lines = code.split("\n").map(l => l.trim()).filter(Boolean)
  if (lines.length < 2) return
  const head = CHART_HEAD.exec(lines[0]!)
  if (!head) return
  const chart = head[1] as ChartKind
  const title = head[2]!.trim()
  if (!title) return

  const dataLines = lines.slice(1)
  if (dataLines.length < 1 || dataLines.length > MAX_CHART_POINTS) return

  const points: ChartPoint[] = []
  for (const line of dataLines) {
    const colon = line.lastIndexOf(":")
    if (colon <= 0) return
    const label = line.slice(0, colon).trim()
    const valPart = line.slice(colon + 1).trim()
    if (!label || !valPart) return
    const m = CHART_VAL.exec(valPart)
    if (!m) return
    const value = Number(m[1])
    if (!Number.isFinite(value)) return
    const unit = (m[2] ?? "").trim()
    points.push({ label, value, unit })
  }
  return { kind: "chart", chart, title, points, raw }
}

export function isDrawingBlock(b: Block): boolean {
  return b.kind === "quest" || b.kind === "pictures" || b.kind === "logo" || b.kind === "table" || b.kind === "chart"
}

/** Parses message text into ordered blocks via marked's Lexer. Set `brackets: true` for God messages so bracket forms are recognized. */
export function parseBlocks(text: string, opts?: { brackets?: boolean }): Block[] {
  const allowBrackets = !!opts?.brackets
  const normalized = text.replace(/\r\n?/g, "\n")
  const out: Block[] = []
  let buf = ""

  const flush = () => {
    const trimmed = buf.replace(/^\n+|\n+$/g, "")
    buf = ""
    if (trimmed.trim()) out.push({ kind: "text", text: trimmed })
  }

  for (const tok of lexBlocks(normalized)) {
    if (tok.type === "code" && (tok as Tokens.Code).codeBlockStyle !== "indented") {
      flush()
      const codeTok = tok as Tokens.Code
      const lang = (codeTok.lang ?? "").trim()
      const raw = codeTok.raw.replace(/\n+$/, "")
      if (isClosedFence(raw) && lang === "chart") {
        const parsed = parseChart(codeTok.text, raw)
        if (parsed) { out.push(parsed); continue }
      }
      out.push({ kind: "code", lang, code: codeTok.text, raw })
      continue
    }

    if (tok.type === "table") {
      const tblTok = tok as Tokens.Table
      const raw = tblTok.raw.replace(/\n+$/, "")
      if (allowBrackets) {
        const lines = raw.split("\n")
        const bIdx = lines.findIndex(l => parseBracket(l) !== undefined)
        if (bIdx >= 0) {
          flush()
          if (bIdx > 0) out.push(...parseBlocks(lines.slice(0, bIdx).join("\n"), { brackets: false }))
          out.push(parseBracket(lines[bIdx]!)!)
          if (bIdx + 1 < lines.length) out.push(...parseBlocks(lines.slice(bIdx + 1).join("\n"), { brackets: true }))
          const trailing = tblTok.raw.slice(raw.length)
          if (trailing) buf += trailing
          continue
        }
      }
      const table = toTableBlock(tblTok)
      if (table) {
        flush()
        out.push(table)
        const trailing = tblTok.raw.slice(raw.length)
        if (trailing) buf += trailing
        continue
      }
      buf += tblTok.raw
      continue
    }

    if (allowBrackets) {
      const lines = tok.raw.split("\n")
      if (lines.some(l => parseBracket(l) !== undefined)) {
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!
          const bracket = parseBracket(line)
          if (bracket) {
            flush()
            out.push(bracket)
          } else {
            buf += i + 1 < lines.length ? `${line}\n` : line
          }
        }
        continue
      }
    }

    buf += tok.raw
  }
  flush()
  return out
}

/** Formats one chart value with its optional unit. */
export function formatValue(value: number, unit: string): string {
  const num = Object.is(value, -0) ? "0" : Number(value.toFixed(4)).toString()
  if (!unit) return num
  return /^[%°]/.test(unit) ? `${num}${unit}` : `${num} ${unit}`
}

function tokenText(tokens: readonly Token[]): string {
  let out = ""
  for (const t of tokens) {
    if (t.type === "image") {
      out += (t as Tokens.Image).text
    } else if ("tokens" in t && Array.isArray(t.tokens)) {
      out += tokenText(t.tokens)
    } else if (t.type === "codespan" || t.type === "escape" || t.type === "text") {
      out += (t as Tokens.Text).text
    } else if (t.type === "br") {
      out += " "
    } else if (t.type === "html") {
      out += t.raw
    }
  }
  return out
}

/** Strips lightweight inline Markdown markers for snippets and push notifications. */
function stripInline(text: string): string {
  const parts: string[] = []
  const walk = (list: readonly Token[]) => {
    for (const t of list) {
      if (t.type === "list") {
        for (const item of (t as Tokens.List).items) walk(item.tokens)
      } else if (t.type === "blockquote") {
        walk((t as Tokens.Blockquote).tokens)
      } else if ("tokens" in t && Array.isArray(t.tokens)) {
        const s = tokenText(t.tokens).trim()
        if (s) parts.push(s)
      } else if (t.type === "code") {
        const s = (t as Tokens.Code).text.trim()
        if (s) parts.push(s)
      } else if (t.type === "text" || t.type === "html") {
        const s = (t.type === "text" ? (t as Tokens.Text).text : t.raw).trim()
        if (s) parts.push(s)
      }
    }
  }
  walk(lexBlocks(text))
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

export type PlainOptions = {
  /** Whether bracket forms ([quest N], [pictures N], [logo]) are recognized. Defaults to true. */
  brackets?: boolean
  /** Returns the quest title for quest number `n`, when visible to the reader. */
  questTitle?: (n: number) => string | undefined
  /** Workspace name for [logo] when known. */
  workspace?: string
}

/** Turns rich chat forms into short plain words suitable for rail snippets and notifications. */
export function plain(text: string, opts?: PlainOptions): string {
  const brackets = opts?.brackets ?? true
  const blocks = parseBlocks(text, { brackets })
  const parts: string[] = []
  for (const b of blocks) {
    switch (b.kind) {
      case "quest": {
        const title = opts?.questTitle?.(b.n)?.trim()
        parts.push(title ? `Quest ${b.n}: ${title}` : `Quest ${b.n}`)
        break
      }
      case "pictures":
        parts.push(`Pictures of quest ${b.n}`)
        break
      case "logo":
        parts.push(opts?.workspace?.trim() || "Logo")
        break
      case "table":
        parts.push("Table")
        break
      case "chart":
        parts.push(b.title)
        break
      case "code": {
        const label = brackets && outputLabel(b.lang)
        if (label) { parts.push(label); break }
        const cleaned = b.code.replace(/\s+/g, " ").trim()
        if (cleaned) parts.push(cleaned)
        break
      }
      case "text": {
        const cleaned = stripInline(b.text)
        if (cleaned) parts.push(cleaned)
        break
      }
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

/** True when the last non-drawing block in `text` is text whose last non-empty line ends with "?". */
export function lastTextEndsWithQuestion(text: string, brackets = true): boolean {
  const blocks = parseBlocks(text, { brackets })
  let i = blocks.length - 1
  while (i >= 0 && isDrawingBlock(blocks[i]!)) i--
  if (i < 0) return false
  const b = blocks[i]!
  if (b.kind !== "text") return false
  const lines = b.text.split("\n").map(l => l.trimEnd()).filter(Boolean)
  const last = lines.at(-1) ?? ""
  return last.endsWith("?")
}
