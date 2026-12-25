/** Pure reading of rich chat forms (quest cards, pictures, workspace logo, tables and charts) and plain-text summaries.
 *  Has no page or React imports so both the server and the page share one definition. */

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
    // Only strip a trailing pipe when it is not escaped.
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

function parseTable(lines: string[], start: number, allowBrackets: boolean): { block: TableBlock; next: number } | undefined {
  if (start + 2 >= lines.length) return
  const headCells = splitTableRow(lines[start]!)
  if (!headCells) return
  const sepCells = splitTableRow(lines[start + 1]!)
  if (!sepCells || sepCells.length !== headCells.length) return
  const aligns = parseAligns(sepCells)
  if (!aligns) return

  const rawRows: string[][] = []
  let i = start + 2
  for (; i < lines.length; i++) {
    const l = lines[i]!
    if (!l.trim() || l.startsWith("```") || (allowBrackets && parseBracket(l))) break
    const row = splitTableRow(l)
    if (!row) break
    rawRows.push(row)
  }
  // An unfinished table (header + separator with no data rows) stays plain text.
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
  return {
    block: {
      kind: "table",
      headers,
      align,
      rows,
      raw: lines.slice(start, i).join("\n"),
      totalCols,
      totalRows,
    },
    next: i,
  }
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

/** Parses message text into ordered blocks. Set `brackets: true` for God messages so bracket forms are recognized. */
export function parseBlocks(text: string, opts?: { brackets?: boolean }): Block[] {
  const allowBrackets = !!opts?.brackets
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const out: Block[] = []
  let buf: string[] = []

  const flush = () => {
    if (!buf.length) return
    const joined = buf.join("\n")
    if (joined.trim()) out.push({ kind: "text", text: joined })
    buf = []
  }

  for (let i = 0; i < lines.length;) {
    const l = lines[i]!
    if (l.startsWith("```")) {
      flush()
      const lang = l.slice(3).trim()
      const start = i
      const codeLines: string[] = []
      let closed = false
      for (i++; i < lines.length; i++) {
        if (lines[i]!.startsWith("```")) { closed = true; i++; break }
        codeLines.push(lines[i]!)
      }
      const code = codeLines.join("\n")
      const raw = lines.slice(start, i).join("\n")
      if (closed && lang === "chart") {
        const parsed = parseChart(code, raw)
        if (parsed) { out.push(parsed); continue }
      }
      out.push({ kind: "code", lang, code, raw })
      continue
    }

    if (allowBrackets) {
      const bracket = parseBracket(l)
      if (bracket) {
        flush()
        out.push(bracket)
        i++
        continue
      }
    }

    const table = parseTable(lines, i, allowBrackets)
    if (table) {
      flush()
      out.push(table.block)
      i = table.next
      continue
    }

    buf.push(l)
    i++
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

/** Strips lightweight inline Markdown markers for snippets and push notifications. */
function stripInline(text: string): string {
  return text
    .replace(/\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]+)\)/g, "$1")
    .replace(/[*`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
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
        const cleaned = stripInline(b.code)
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
