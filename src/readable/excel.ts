/**
 * Excel (.xlsx) reader with safe XML parsing, date formatting, and row/column/byte budgets.
 */
import type { Readable } from "../kinds.ts"
import {
  capText,
  finalize,
  jsonStringBytes,
  MAX_COLS,
  MAX_ROWS,
  MAX_SHEETS_BYTES,
  MAX_TEXT_BYTES,
  MAX_TEXT_CHARS,
  rowJsonBytes,
  trimRowToBudget,
} from "./common.ts"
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

type DateFmtKind = "date" | "datetime" | "time" | "other"

const BUILTIN_DATE_IDS = new Set([
  14, 15, 16, 17, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  50, 51, 52, 53, 54, 55, 56, 57, 58, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
])
const BUILTIN_TIME_IDS = new Set([18, 19, 20, 21, 45, 46, 47])

function classifyFormatCode(code: string): DateFmtKind {
  // Use first section before ';'
  const first = code.split(";", 1)[0] ?? ""
  // Remove quoted literals, escaped chars, spacing (_x), fills (*x)
  let cleaned = first
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/_./g, "")
    .replace(/\*./g, "")
  const hasElapsedTime = /\[(h+|m+|s+)\]/i.test(cleaned)
  cleaned = cleaned.replace(/\[[^\]]*\]/g, "")
  if (/general/i.test(cleaned)) return "other"
  const lower = cleaned.toLowerCase()
  const hasYearOrDay = /[yd]/.test(lower)
  const hasTime = hasElapsedTime || /[hs]/.test(lower) || /am\/pm|a\/p/.test(lower)
  const hasMonth = !hasTime && /m/.test(lower)
  const hasDate = hasYearOrDay || hasMonth
  if (hasDate && hasTime) return "datetime"
  if (hasDate) return "date"
  if (hasTime) return "time"
  return "other"
}

function classifyNumFmt(numFmtId: number, custom: Map<number, string>): DateFmtKind {
  const customCode = custom.get(numFmtId)
  if (customCode !== undefined) return classifyFormatCode(customCode)
  if (numFmtId === 22) return "datetime"
  if (BUILTIN_DATE_IDS.has(numFmtId)) return "date"
  if (BUILTIN_TIME_IDS.has(numFmtId)) return "time"
  return "other"
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatExcelDate(serial: number, kind: DateFmtKind, date1904: boolean): string {
  if (!Number.isFinite(serial)) return String(serial)
  let wholeDays = Math.floor(serial)
  const frac = serial - wholeDays
  let totalSec = Math.round(frac * 86400)
  if (totalSec >= 86400) {
    wholeDays += 1
    totalSec -= 86400
  }
  const hh = Math.floor(totalSec / 3600)
  const mm = Math.floor((totalSec % 3600) / 60)
  const ss = totalSec % 60
  const timeStr = `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`

  if (kind === "time" && wholeDays === 0) return timeStr

  let dateStr: string
  if (date1904) {
    const d = new Date(Date.UTC(1904, 0, 1) + wholeDays * 86_400_000)
    dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  } else if (wholeDays === 60) {
    dateStr = "1900-02-29"
  } else {
    const epoch = wholeDays >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31)
    const d = new Date(epoch + wholeDays * 86_400_000)
    dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  }

  if (kind === "datetime" || (kind === "time" && wholeDays !== 0) || totalSec > 0) {
    return `${dateStr} ${timeStr}`
  }
  return dateStr
}

function parseCellRef(ref: string): { col: number; row: number } | undefined {
  let i = 0
  let col = 0
  while (i < ref.length) {
    const c = ref.charCodeAt(i)
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64)
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96)
    } else {
      break
    }
    i++
  }
  if (col === 0) return undefined
  const row = Number(ref.slice(i))
  if (!Number.isInteger(row) || row <= 0) return undefined
  return { col: col - 1, row }
}

function parseDimensionMaxRow(ref: string): number | undefined {
  const parts = ref.split(":")
  const last = parts[parts.length - 1]
  if (!last) return undefined
  return parseCellRef(last)?.row
}

function collectSheetText(node: XmlNode): string {
  let out = ""
  for (const c of node.children) {
    if (typeof c === "string" || c.local === "rPh") continue
    if (c.local === "t") out += textContent(c)
    else out += collectSheetText(c)
  }
  return out
}

/**
 * Parses a worksheet with fast-xml-parser (refusing DOCTYPE), never allocates arrays from
 * claimed dimensions or sparse row numbers, and enforces row (2,000) and column (200) limits.
 */
function parseWorksheet(
  xml: string,
  sharedStrings: string[],
  cellStyleFormats: DateFmtKind[],
  date1904: boolean,
  rowBudgetBytes: number,
  allowTrimFirstRow: boolean,
): {
  rows: string[][]
  totalRows: number
  claimedRows: number
  colsTruncated: boolean
  hasDrawing: boolean
  usedRowBytes: number
  budgetHit: boolean
  rowTrimmed: boolean
} {
  const doc = parseXml(xml)
  const dimNode = findFirst(doc, "dimension")
  const dimRef = dimNode ? attrOf(dimNode, "ref") : undefined
  const claimedRows = dimRef ? (parseDimensionMaxRow(dimRef) ?? 0) : 0
  const hasDrawing = Boolean(findFirst(doc, "drawing") || findFirst(doc, "picture"))

  const rows: string[][] = []
  let actualRowCount = 0
  let maxRowNum = 0
  let colsTruncated = false
  let usedRowBytes = 0
  let budgetHit = rowBudgetBytes <= 0
  let rowTrimmed = false

  const sheetData = findFirst(doc, "sheetData")
  const rowNodes = sheetData ? childElements(sheetData, "row") : []
  for (const rowNode of rowNodes) {
    actualRowCount++
    const rAttr = Number(attrOf(rowNode, "r"))
    if (Number.isInteger(rAttr) && rAttr > maxRowNum) maxRowNum = rAttr
    if (actualRowCount > MAX_ROWS || budgetHit) continue

    const currentRow: string[] = []
    let nextCol = 0
    for (const cNode of childElements(rowNode, "c")) {
      const refAttr = attrOf(cNode, "r")
      const ref = refAttr ? parseCellRef(refAttr) : undefined
      const cellCol = ref ? ref.col : nextCol
      nextCol = cellCol + 1
      const cellType = attrOf(cNode, "t") ?? ""
      const styleAttr = attrOf(cNode, "s")
      const cellStyle = styleAttr !== undefined ? Number(styleAttr) : -1
      const vNode = childElements(cNode, "v")[0]
      const cellVal = vNode ? textContent(vNode) : ""

      let formatted = ""
      if (cellType === "s") {
        const idx = Number(cellVal)
        formatted = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : ""
      } else if (cellType === "inlineStr") {
        const isNode = childElements(cNode, "is")[0]
        formatted = isNode ? collectSheetText(isNode) : ""
      } else if (cellType === "str" || cellType === "e" || cellType === "d") {
        formatted = cellVal
      } else if (cellType === "b") {
        formatted = cellVal === "1" || cellVal.toLowerCase() === "true" ? "TRUE" : "FALSE"
      } else if (cellVal !== "") {
        const fmtKind = cellStyle >= 0 && cellStyle < cellStyleFormats.length
          ? cellStyleFormats[cellStyle]!
          : "other"
        const num = Number(cellVal)
        formatted = fmtKind !== "other" && Number.isFinite(num)
          ? formatExcelDate(num, fmtKind, date1904)
          : cellVal
      }

      if (cellCol < MAX_COLS) {
        while (currentRow.length <= cellCol) currentRow.push("")
        currentRow[cellCol] = formatted
      } else {
        colsTruncated = true
      }
    }

    while (currentRow.length > 0 && currentRow[currentRow.length - 1] === "") {
      currentRow.pop()
    }
    const cost = rowJsonBytes(currentRow)
    if (usedRowBytes + cost <= rowBudgetBytes) {
      rows.push(currentRow)
      usedRowBytes += cost
    } else if (rows.length === 0 && allowTrimFirstRow && rowBudgetBytes >= 64) {
      const trimmed = trimRowToBudget(currentRow, rowBudgetBytes)
      rows.push(trimmed.row)
      usedRowBytes += trimmed.bytes
      budgetHit = true
      rowTrimmed = true
    } else {
      budgetHit = true
    }
  }

  return {
    rows,
    totalRows: Math.max(actualRowCount, maxRowNum),
    claimedRows: Math.max(claimedRows, maxRowNum, actualRowCount),
    colsTruncated,
    hasDrawing,
    usedRowBytes,
    budgetHit,
    rowTrimmed,
  }
}

export function readExcel(bytes: Uint8Array): Readable {
  const missing: string[] = []
  if (isOle2(bytes)) {
    return {
      kind: "excel",
      text: "",
      missing: ["This Excel file is password-protected or uses an older binary format and could not be read."],
    }
  }
  const parts = unpackOfficeParts(bytes, missing)
  if (!parts) return { kind: "excel", text: "", missing }

  const wbXml = partText(parts, "xl/workbook.xml")
  if (!wbXml) {
    missing.push("This Excel workbook is missing xl/workbook.xml and could not be read.")
    return { kind: "excel", text: "", missing }
  }

  try {
    const wbDoc = parseXml(wbXml)
    const wbPr = findFirst(wbDoc, "workbookPr")
    const date1904Attr = wbPr ? attrOf(wbPr, "date1904") : undefined
    const date1904 = date1904Attr === "1" || date1904Attr === "true"

    const relsXml = partText(parts, "xl/_rels/workbook.xml.rels")
    const rels = relsXml ? parseRels(relsXml, "xl/workbook.xml") : new Map<string, { target: string; type: string }>()

    // Shared strings
    const sharedStrings: string[] = []
    const ssXml = partText(parts, "xl/sharedStrings.xml")
    if (ssXml) {
      const ssDoc = parseXml(ssXml)
      for (const si of findAll(ssDoc, "si")) {
        sharedStrings.push(collectSheetText(si))
      }
    }

    // Styles & number formats
    const cellStyleFormats: DateFmtKind[] = []
    const stylesXml = partText(parts, "xl/styles.xml")
    if (stylesXml) {
      const stDoc = parseXml(stylesXml)
      const customFmts = new Map<number, string>()
      for (const nf of findAll(stDoc, "numFmt")) {
        const id = Number(attrOf(nf, "numFmtId"))
        const code = attrOf(nf, "formatCode")
        if (Number.isFinite(id) && code !== undefined) customFmts.set(id, code)
      }
      const cellXfs = findFirst(stDoc, "cellXfs")
      if (cellXfs) {
        for (const xf of childElements(cellXfs, "xf")) {
          const id = Number(attrOf(xf, "numFmtId") ?? "0")
          cellStyleFormats.push(classifyNumFmt(id, customFmts))
        }
      }
    }

    let hasMedia = false
    for (const k of parts.keys()) {
      if (k.startsWith("xl/media/")) hasMedia = true
    }
    if (parts.has("xl/vbaproject.bin")) {
      missing.push("This Excel workbook contains macros that were not run or read.")
    }

    const sheets: { name: string; rows: string[][]; total?: number }[] = []
    const textSections: string[] = []
    let remainingSheetBytes = MAX_SHEETS_BYTES
    let totalKeptRows = 0
    let textChars = 0
    let textBytes = 0

    const sheetNodes = findAll(wbDoc, "sheet")
    for (let idx = 0; idx < sheetNodes.length; idx++) {
      const sNode = sheetNodes[idx]!
      const sheetName = attrOf(sNode, "name") ?? `Sheet ${idx + 1}`
      const rid = relIdOf(sNode)
      const target = (rid ? rels.get(rid)?.target : undefined) ?? `xl/worksheets/sheet${idx + 1}.xml`
      const wsXml = partText(parts, target)
      if (!wsXml) {
        missing.push(`Sheet "${sheetName}" could not be found in the workbook.`)
        continue
      }

      const wrapperBytes = jsonStringBytes(sheetName) + 48
      const rowBudget = Math.max(0, remainingSheetBytes - wrapperBytes)
      const parsed = parseWorksheet(
        wsXml,
        sharedStrings,
        cellStyleFormats,
        date1904,
        rowBudget,
        totalKeptRows === 0,
      )
      if (parsed.hasDrawing) hasMedia = true

      remainingSheetBytes = Math.max(0, remainingSheetBytes - wrapperBytes - parsed.usedRowBytes)
      totalKeptRows += parsed.rows.length

      const reported = Math.max(parsed.claimedRows, parsed.totalRows)
      const exceededRows = parsed.rows.length < reported || parsed.budgetHit
      if (exceededRows) {
        missing.push(
          `Sheet "${sheetName}" shows ${parsed.rows.length.toLocaleString("en-US")} of ${reported.toLocaleString("en-US")} rows.`,
        )
      }
      if (parsed.rowTrimmed) {
        missing.push(`Sheet "${sheetName}" had a very wide row shortened to fit the size limit.`)
      }
      if (parsed.colsTruncated) {
        missing.push(`Sheet "${sheetName}" had columns beyond ${MAX_COLS} that were cut.`)
      }

      sheets.push({
        name: sheetName,
        rows: parsed.rows,
        ...(exceededRows ? { total: reported } : {}),
      })

      if (textChars <= MAX_TEXT_CHARS && textBytes <= MAX_TEXT_BYTES) {
        const lines = [`## ${sheetName}`]
        for (const r of parsed.rows) {
          const line = r.join("\t")
          lines.push(line)
          textChars += line.length + 1
          textBytes += jsonStringBytes(line)
          if (textChars > MAX_TEXT_CHARS || textBytes > MAX_TEXT_BYTES) break
        }
        textSections.push(lines.join("\n"))
      }
    }

    if (hasMedia) {
      missing.push("This Excel workbook contains pictures or drawings that were not read.")
    }

    const text = capText(textSections.join("\n\n"), missing)
    return finalize({ kind: "excel", text, sheets, missing })
  } catch (err) {
    if (err instanceof DoctypeError) {
      return {
        kind: "excel",
        text: "",
        missing: ["This Excel workbook contains a disallowed XML DOCTYPE declaration and was refused."],
      }
    }
    return {
      kind: "excel",
      text: "",
      missing: ["This Excel workbook is damaged and could not be read."],
    }
  }
}
