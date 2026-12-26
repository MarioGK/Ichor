#!/usr/bin/env bun
/**
 * Offline report writer for the Q82 four-wish (Q4, Q17, Q20, Q35) cut-a-wish comparison.
 *
 * Reads a summary.json produced by `deploy/god-cut.ts --only 4,17,20,35`, validates completeness
 * and estimate integrity, derives every per-wish count, total, percentage and target status from
 * the records, and updates only the Q82 comparison block in `docs/cut-a-wish.md` while preserving
 * both historical baselines and the separate failed-attempt record.
 *
 * Usage:
 *   bun deploy/cut-report.ts SUMMARY.json [--doc PATH]
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const REQUIRED_WISHES = [4, 17, 20, 35] as const
export type RequiredWish = (typeof REQUIRED_WISHES)[number]

export const Q82_HEADING = "## Four-wish re-measurement (Q4, Q17, Q20, Q35)"
export const TARGETS_HEADING = "### Targets vs previous baseline (Q4, Q17, Q20, Q35)"
export const PER_WISH_HEADING = "### Per-wish comparison (Old Final r1 & r2 vs New)"
export const REPORT_START = "<!-- cut-report:q82:start -->"
export const REPORT_END = "<!-- cut-report:q82:end -->"
export const DEFAULT_DOC_PATH = join(resolve(import.meta.dir, ".."), "docs", "cut-a-wish.md")

const REQUIRED_WISH_SET = new Set<number>(REQUIRED_WISHES)
const MAX_PARTS = 3
const MAX_FILES = 15
const SMALL_FILES = 10
const MAX_UNNEEDED_AFTER = 2
const REV_RE = /^[0-9a-f]{7,40}$/i
const MODEL_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:-]+)?$/
const TABLE_SEP_RE = /^\|(?:\s*:?-{3,}:?\s*\|)+$/

const TARGET_LABELS = [
  "Campaign (>= 2 quests, shared id)",
  "Skill `cut-a-wish` read first",
  "At least one quest can start at once",
  "Two-line reply (what first, what then)",
  "No small quest > 15 files (estimate)",
  "No small quest > 3 parts (estimate)",
  "At most 2 unneeded `after` edges total",
  "No missing demand of the wish (estimate)",
  "Small quests <= 10 files (estimate)",
] as const

export type WishReport = {
  n: RequiredWish
  totalQuests: number
  questsLe10Files: number
  maxFiles: number
  maxParts: number
  over15Quests: number
  over3PartsQuests: number
  missingCount: number
  unneededAfterCount: number
  isCampaign: boolean
  skillReadFirst: boolean
  hasStartable: boolean
  afterAllNeeded: boolean
  replyTwoLines: boolean
  partsOk: boolean
  filesMaxOk: boolean
  noMissing: boolean
}

export type TargetRowReport = { label: string; value: string; met: boolean; status: string }

export type CutReport = {
  rev: string
  godModel: string
  leaderModel: string
  wishes: WishReport[]
  totalQuests: number
  totalLe10Files: number
  le10Pct: string
  totalMaxFiles: number
  totalMaxParts: number
  totalOver15Quests: number
  totalOver3PartsQuests: number
  totalMissing: number
  totalUnneededAfter: number
  missedTargets: number
  targets: TargetRowReport[]
}

type ValidQuest = {
  order: number
  n: number
  parts: number
  filesCount: number
  after: number[]
  afterCheck: Map<number, boolean>
}

type ParsedTable = { oldR1Header: string; oldR2Header: string; rows: Map<string, [string, string]> }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1
const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0
const hasError = (v: unknown): boolean => v !== undefined && v !== null && v !== false
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

function validateRev(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("Summary rev must be a string.")
  const rev = raw.trim()
  if (!REV_RE.test(rev)) throw new Error(`Summary rev must be a 7-40 character hex git revision, got "${rev}".`)
  return rev
}

function validateModelId(raw: unknown, field: string): string {
  if (typeof raw !== "string") throw new Error(`Summary ${field} must be a string.`)
  const id = raw.trim()
  if (!id || id.length > 120 || id.includes("..") || !MODEL_RE.test(id)) {
    throw new Error(`Summary ${field} must be a valid model identifier.`)
  }
  return id
}

function validateQuest(raw: unknown, wishN: RequiredWish, idx: number): ValidQuest {
  if (!isRecord(raw)) throw new Error(`Q${wishN} quest #${idx + 1} must be an object.`)
  const { order, n, parts, files, filesCount, after: rawAfter, afterCheck: rawChecks } = raw
  if (!isPosInt(order)) throw new Error(`Q${wishN} quest #${idx + 1} has invalid order.`)
  if (!isPosInt(n)) throw new Error(`Q${wishN} quest #${order} has invalid stored quest number.`)
  if (!isPosInt(parts)) throw new Error(`Q${wishN} quest #${order} has missing or invalid parts estimate.`)

  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`Q${wishN} quest #${order} has missing or empty files estimate.`)
  }
  for (const f of files) {
    if (typeof f !== "string" || f.trim().length === 0) {
      throw new Error(`Q${wishN} quest #${order} has invalid file entry in estimate.`)
    }
  }
  if (!isPosInt(filesCount) || filesCount !== files.length) {
    throw new Error(`Q${wishN} quest #${order} has missing or mismatched filesCount estimate.`)
  }

  if (!Array.isArray(rawAfter)) throw new Error(`Q${wishN} quest #${order} must have an after array.`)
  const after: number[] = []
  for (const a of rawAfter) {
    if (!isPosInt(a)) throw new Error(`Q${wishN} quest #${order} has invalid after entry.`)
    after.push(a)
  }

  if (!Array.isArray(rawChecks)) throw new Error(`Q${wishN} quest #${order} must have an afterCheck array.`)
  const afterCheck = new Map<number, boolean>()
  for (const chk of rawChecks) {
    if (!isRecord(chk)) throw new Error(`Q${wishN} quest #${order} has invalid afterCheck assessment.`)
    const { afterOrder, needed } = chk
    if (!isPosInt(afterOrder) || typeof needed !== "boolean") {
      throw new Error(`Q${wishN} quest #${order} has invalid afterCheck assessment.`)
    }
    if (afterCheck.has(afterOrder)) {
      throw new Error(`Q${wishN} quest #${order} has duplicate afterCheck assessment for #${afterOrder}.`)
    }
    afterCheck.set(afterOrder, needed)
  }

  return { order, n, parts, filesCount: files.length, after, afterCheck }
}

function validateRecord(raw: unknown, leaderModel: string): WishReport {
  if (!isRecord(raw)) throw new Error("Summary record must be an object.")
  const {
    error,
    cut,
    estimate,
    durationMs,
    estimateDurationMs,
    cutCalls,
    estimateAttempts,
    estimateModel,
    n: rawN,
    run,
    skillReadFirst,
    replyLines,
    campaignName,
    missingCount: rawMissingCount,
    eval: rawEval,
    missingDemands,
    duplicateDemands,
    quests: rawQuests,
  } = raw

  if (hasError(error)) throw new Error("Summary record contains an error and cannot be published.")
  if (cut !== undefined && (!isRecord(cut) || hasError(cut.error))) {
    throw new Error("Summary record contains a cut error and cannot be published.")
  }
  if (estimate === null || (estimate !== undefined && (!isRecord(estimate) || hasError(estimate.error)))) {
    throw new Error("Summary record contains a missing or failed estimate.")
  }
  if (!isPosInt(rawN) || !REQUIRED_WISH_SET.has(rawN)) {
    throw new Error(`Unexpected wish number in summary record: ${String(rawN)}.`)
  }
  const n = rawN as RequiredWish
  if (run !== 1) throw new Error(`Q${n} must be from run 1, got run ${String(run)}.`)

  // Cut call provenance: reject explicit zero/invalid call counts and missing timing when call count is absent.
  if (cutCalls !== undefined && !isPosInt(cutCalls)) {
    throw new Error(`Q${n} has invalid or zero cutCalls.`)
  }
  if (isRecord(cut) && cut.calls !== undefined) {
    if (!Array.isArray(cut.calls) || cut.calls.length < 1) {
      throw new Error(`Q${n} cut recorded no model calls.`)
    }
  }
  const hasCutCall = cutCalls !== undefined || (isRecord(cut) && Array.isArray(cut.calls))
  if (durationMs !== undefined) {
    if (!isFiniteNum(durationMs) || (hasCutCall ? durationMs < 0 : durationMs <= 0)) {
      throw new Error(`Q${n} has invalid or non-positive cut durationMs.`)
    }
  }

  // Leader estimate provenance: reject zero/invalid attempts, mismatched model, incomplete estimate objects,
  // and missing/zero estimateDurationMs when no positive attempt count proves the Leader ran.
  if (estimateAttempts !== undefined && !isPosInt(estimateAttempts)) {
    throw new Error(`Q${n} has invalid or zero estimateAttempts (missing Leader call).`)
  }
  if (estimateModel !== undefined && (typeof estimateModel !== "string" || estimateModel.trim() !== leaderModel)) {
    throw new Error(`Q${n} estimateModel does not match summary leaderModel.`)
  }
  let estimateObjHasCall = false
  if (isRecord(estimate)) {
    if (estimate.model !== undefined && (typeof estimate.model !== "string" || estimate.model.trim() !== leaderModel)) {
      throw new Error(`Q${n} estimate.model does not match summary leaderModel.`)
    }
    if (estimate.attempts !== undefined) {
      if (!isPosInt(estimate.attempts)) {
        throw new Error(`Q${n} estimate.attempts must be a positive integer.`)
      }
      estimateObjHasCall = true
    }
    if (estimate.rawCall !== undefined) {
      if (!isRecord(estimate.rawCall)) {
        throw new Error(`Q${n} estimate.rawCall must be an object.`)
      }
      if (estimate.rawCall.model !== undefined && (typeof estimate.rawCall.model !== "string" || estimate.rawCall.model.trim() !== leaderModel)) {
        throw new Error(`Q${n} estimate.rawCall.model does not match summary leaderModel.`)
      }
      if (estimate.rawCall.attempts !== undefined) {
        if (!isPosInt(estimate.rawCall.attempts)) {
          throw new Error(`Q${n} estimate.rawCall.attempts must be a positive integer.`)
        }
        estimateObjHasCall = true
      }
    }
    if (!estimateObjHasCall && estimateAttempts === undefined) {
      throw new Error(`Q${n} estimate is missing Leader call proof (attempts).`)
    }
  }
  const hasLeaderCall = estimateAttempts !== undefined || estimateObjHasCall
  if (hasLeaderCall) {
    if (estimateDurationMs !== undefined && (!isFiniteNum(estimateDurationMs) || estimateDurationMs < 0)) {
      throw new Error(`Q${n} has invalid estimateDurationMs.`)
    }
  } else if (!isFiniteNum(estimateDurationMs) || estimateDurationMs <= 0) {
    throw new Error(`Q${n} is missing a Leader measurement (no estimateAttempts or positive estimateDurationMs).`)
  }

  if (typeof skillReadFirst !== "boolean") throw new Error(`Q${n} is missing boolean skillReadFirst.`)
  if (!isNonNegInt(replyLines)) throw new Error(`Q${n} has invalid replyLines.`)
  if (campaignName !== undefined && typeof campaignName !== "string") throw new Error(`Q${n} has invalid campaignName.`)
  if (!Array.isArray(missingDemands)) throw new Error(`Q${n} is missing missingDemands array.`)
  for (const d of missingDemands) {
    if (typeof d !== "string" || d.trim().length === 0) throw new Error(`Q${n} has invalid entry in missingDemands.`)
  }
  const missingCount = missingDemands.length
  if (rawMissingCount !== undefined && rawMissingCount !== missingCount) {
    throw new Error(`Q${n} missingCount must match missingDemands length.`)
  }

  if (rawEval !== undefined) {
    if (!isRecord(rawEval)) throw new Error(`Q${n} has invalid eval object.`)
    if (rawEval.missingCount !== undefined && rawEval.missingCount !== missingCount) {
      throw new Error(`Q${n} eval.missingCount must match missingDemands length.`)
    }
    if (rawEval.noMissing !== undefined && rawEval.noMissing !== (missingCount === 0)) {
      throw new Error(`Q${n} eval.noMissing must be true for empty missingDemands and false otherwise.`)
    }
    if (rawEval.duplicateCount !== undefined && !isNonNegInt(rawEval.duplicateCount)) {
      throw new Error(`Q${n} has negative or invalid eval.duplicateCount (missing estimate).`)
    }
  }

  if (duplicateDemands !== undefined && !Array.isArray(duplicateDemands)) {
    throw new Error(`Q${n} has invalid duplicateDemands array.`)
  }
  if (!Array.isArray(rawQuests) || rawQuests.length === 0) throw new Error(`Q${n} has an empty cut (0 quests).`)

  const quests: ValidQuest[] = []
  const orderSet = new Set<number>()
  const nToOrder = new Map<number, number>()
  for (let i = 0; i < rawQuests.length; i++) {
    const q = validateQuest(rawQuests[i], n, i)
    if (orderSet.has(q.order)) throw new Error(`Q${n} has duplicate quest order #${q.order}.`)
    if (nToOrder.has(q.n)) throw new Error(`Q${n} has duplicate stored quest number ${q.n}.`)
    orderSet.add(q.order)
    nToOrder.set(q.n, q.order)
    quests.push(q)
  }

  let maxParts = 0
  let maxFiles = 0
  let questsLe10Files = 0
  let over15Quests = 0
  let over3PartsQuests = 0
  let hasStartable = false
  let unneededAfterCount = 0

  for (const q of quests) {
    if (q.parts > maxParts) maxParts = q.parts
    if (q.parts > MAX_PARTS) over3PartsQuests++
    if (q.filesCount > maxFiles) maxFiles = q.filesCount
    if (q.filesCount > MAX_FILES) over15Quests++
    if (q.filesCount <= SMALL_FILES) questsLe10Files++
    if (q.after.length === 0) hasStartable = true

    const seenAfter = new Set<number>()
    for (const an of q.after) {
      const ao = nToOrder.get(an) ?? an
      if (!orderSet.has(ao)) throw new Error(`Q${n} quest #${q.order} depends on unknown quest ${an}.`)
      if (ao === q.order) throw new Error(`Q${n} quest #${q.order} cannot depend on itself.`)
      if (seenAfter.has(ao)) continue
      seenAfter.add(ao)
      const needed = q.afterCheck.get(ao)
      if (needed === undefined) {
        throw new Error(`Q${n} quest #${q.order} has incomplete afterCheck assessment for dependency #${ao}.`)
      }
      if (!needed) unneededAfterCount++
    }
  }

  const totalQuests = quests.length
  return {
    n,
    totalQuests,
    questsLe10Files,
    maxFiles,
    maxParts,
    over15Quests,
    over3PartsQuests,
    missingCount,
    unneededAfterCount,
    isCampaign: totalQuests >= 2 && typeof campaignName === "string" && campaignName.trim().length > 0,
    skillReadFirst,
    hasStartable,
    afterAllNeeded: hasStartable && unneededAfterCount === 0,
    replyTwoLines: replyLines === 2,
    partsOk: over3PartsQuests === 0,
    filesMaxOk: over15Quests === 0,
    noMissing: missingCount === 0,
  }
}

export function buildCutReport(rawSummary: unknown): CutReport {
  if (!isRecord(rawSummary)) throw new Error("Summary JSON must be an object.")
  if (hasError(rawSummary.error)) throw new Error("Summary reports an error and cannot be published.")

  const rev = validateRev(rawSummary.rev)
  const godModel = validateModelId(rawSummary.godModel, "godModel")
  const leaderModel = validateModelId(rawSummary.leaderModel, "leaderModel")
  if (rawSummary.runs !== 1) throw new Error(`Summary must cover exactly 1 run, got runs=${String(rawSummary.runs)}.`)
  const rawRecords = rawSummary.records
  if (!Array.isArray(rawRecords) || rawRecords.length !== REQUIRED_WISHES.length) {
    throw new Error(`Summary must contain exactly ${REQUIRED_WISHES.length} records (Q4, Q17, Q20, Q35).`)
  }

  const byWish = new Map<RequiredWish, WishReport>()
  for (const rawRec of rawRecords) {
    const rec = validateRecord(rawRec, leaderModel)
    if (byWish.has(rec.n)) throw new Error(`Summary contains duplicate record for Q${rec.n}.`)
    byWish.set(rec.n, rec)
  }

  const wishes = REQUIRED_WISHES.map(n => {
    const w = byWish.get(n)
    if (!w) throw new Error(`Summary is missing required wish Q${n}.`)
    return w
  })

  const totalQuests = wishes.reduce((s, w) => s + w.totalQuests, 0)
  const totalLe10Files = wishes.reduce((s, w) => s + w.questsLe10Files, 0)
  const totalMaxFiles = Math.max(...wishes.map(w => w.maxFiles))
  const totalMaxParts = Math.max(...wishes.map(w => w.maxParts))
  const totalOver15Quests = wishes.reduce((s, w) => s + w.over15Quests, 0)
  const totalOver3PartsQuests = wishes.reduce((s, w) => s + w.over3PartsQuests, 0)
  const totalMissing = wishes.reduce((s, w) => s + w.missingCount, 0)
  const totalUnneededAfter = wishes.reduce((s, w) => s + w.unneededAfterCount, 0)
  const le10Pct = ((totalLe10Files / totalQuests) * 100).toFixed(1)

  const missedIds = (pred: (w: WishReport) => boolean) => wishes.filter(w => !pred(w)).map(w => `Q${w.n}`).join(", ")
  const count = (pred: (w: WishReport) => boolean) => wishes.filter(pred).length
  const row = (label: string, value: string, met: boolean, missDetail: string): TargetRowReport => ({
    label,
    value,
    met,
    status: met ? "Met" : `**Missed** (${missDetail})`,
  })

  const campaigns = count(w => w.isCampaign)
  const skillFirst = count(w => w.skillReadFirst)
  const startable = count(w => w.hasStartable)
  const reply2 = count(w => w.replyTwoLines)
  const filesOk = count(w => w.filesMaxOk)
  const partsOk = count(w => w.partsOk)
  const afterOk = count(w => w.afterAllNeeded)
  const noMissing = count(w => w.noMissing)
  const le10Ok = totalLe10Files * 5 >= totalQuests * 4

  const targets: TargetRowReport[] = [
    row(TARGET_LABELS[0], `${campaigns}/4`, campaigns === 4, missedIds(w => w.isCampaign)),
    row(TARGET_LABELS[1], `${skillFirst}/4`, skillFirst === 4, missedIds(w => w.skillReadFirst)),
    row(TARGET_LABELS[2], `${startable}/4`, startable === 4, missedIds(w => w.hasStartable)),
    row(TARGET_LABELS[3], `${reply2}/4`, reply2 === 4, missedIds(w => w.replyTwoLines)),
    row(TARGET_LABELS[4], `${filesOk}/4 (max ${totalMaxFiles}f)`, filesOk === 4, `${totalOver15Quests}/${totalQuests} > ${MAX_FILES}f; ${missedIds(w => w.filesMaxOk)}`),
    row(TARGET_LABELS[5], `${partsOk}/4 (max ${totalMaxParts}p)`, partsOk === 4, `${totalOver3PartsQuests}/${totalQuests} > ${MAX_PARTS}p; ${missedIds(w => w.partsOk)}`),
    row(TARGET_LABELS[6], `${totalUnneededAfter} unneeded (${afterOk}/4 ok)`, totalUnneededAfter <= MAX_UNNEEDED_AFTER, `${totalUnneededAfter} > ${MAX_UNNEEDED_AFTER}; ${missedIds(w => w.unneededAfterCount === 0)}`),
    row(TARGET_LABELS[7], `${noMissing}/4 (${totalMissing} missing)`, noMissing === 4 && totalMissing === 0, `${totalMissing} missing; ${missedIds(w => w.noMissing)}`),
    row(TARGET_LABELS[8], `${totalLe10Files}/${totalQuests} (${le10Pct}%)`, le10Ok, `${le10Pct}% < 80%`),
  ]

  return {
    rev,
    godModel,
    leaderModel,
    wishes,
    totalQuests,
    totalLe10Files,
    le10Pct,
    totalMaxFiles,
    totalMaxParts,
    totalOver15Quests,
    totalOver3PartsQuests,
    totalMissing,
    totalUnneededAfter,
    missedTargets: targets.filter(t => !t.met).length,
    targets,
  }
}

function splitTableRow(line: string): string[] | undefined {
  const t = line.trim()
  if (!t.startsWith("|") || !t.endsWith("|")) return undefined
  return t.slice(1, -1).split("|").map(cell => cell.trim())
}

function parseBaselineTable(
  lines: string[],
  heading: string,
  expectedCols: number,
  expectedKeys: readonly string[],
): ParsedTable {
  const headIdx = lines.findIndex(l => l.trim() === heading)
  if (headIdx < 0) throw new Error(`Missing table heading: ${heading}`)

  let i = headIdx + 1
  while (i < lines.length && (lines[i] ?? "").trim() === "") i++
  const headerLine = lines[i]
  const sepLine = lines[i + 1]
  if (!headerLine || !sepLine || !TABLE_SEP_RE.test(sepLine.trim())) {
    throw new Error(`Malformed Markdown table under: ${heading}`)
  }

  const headerCells = splitTableRow(headerLine)
  if (!headerCells || headerCells.length !== expectedCols) {
    throw new Error(`Expected ${expectedCols} columns under: ${heading}`)
  }
  const oldR1Header = headerCells[1] ?? ""
  const oldR2Header = headerCells[2] ?? ""
  if (!oldR1Header.startsWith("Old Final r1") || !oldR2Header.startsWith("Old Final r2")) {
    throw new Error(`Expected Old Final r1 and Old Final r2 columns under: ${heading}`)
  }

  const rows = new Map<string, [string, string]>()
  for (i += 2; i < lines.length; i++) {
    const cells = splitTableRow(lines[i] ?? "")
    if (!cells) break
    if (cells.length !== expectedCols) throw new Error(`Unexpected column count in row under: ${heading}`)
    const key = cells[0] ?? ""
    const oldR1 = cells[1] ?? ""
    const oldR2 = cells[2] ?? ""
    if (!key || !oldR1 || !oldR2) throw new Error(`Empty baseline cell in row "${key}" under: ${heading}`)
    rows.set(key, [oldR1, oldR2])
  }

  for (const key of expectedKeys) {
    if (!rows.has(key)) throw new Error(`Missing baseline row "${key}" under: ${heading}`)
  }
  return { oldR1Header, oldR2Header, rows }
}

function formatWishCell(w: WishReport): string {
  const afterPart = !w.hasStartable
    ? (w.unneededAfterCount > 0 ? `${w.unneededAfterCount} unneeded after, no startable` : "no startable")
    : (w.unneededAfterCount === 0 ? "after ok" : `${w.unneededAfterCount} unneeded after`)
  return `${w.totalQuests}q, ${w.questsLe10Files}/${w.totalQuests} <=10, max ${w.maxFiles}f, max ${w.maxParts}p, ${w.missingCount} miss, ${afterPart}`
}

function renderReportBlock(report: CutReport, targetsBase: ParsedTable, perWishBase: ParsedTable): string {
  const summaryTag = report.missedTargets === 0
    ? `**Measured** at revision \`${report.rev}\` (\`${report.godModel}\` / \`${report.leaderModel}\`, 1 run × 4 wishes, ${report.totalQuests} quests) — all ${report.targets.length} targets met.`
    : `**Measured (with misses)** at revision \`${report.rev}\` (\`${report.godModel}\` / \`${report.leaderModel}\`, 1 run × 4 wishes, ${report.totalQuests} quests) — ${report.missedTargets} of ${report.targets.length} targets missed.`

  const targetRows = report.targets.map(t => {
    const [oldR1, oldR2] = targetsBase.rows.get(t.label)!
    return `| ${t.label} | ${oldR1} | ${oldR2} | ${t.value} | ${t.status} |`
  })
  const wishRows = report.wishes.map(w => {
    const key = `Q${w.n}`
    const [oldR1, oldR2] = perWishBase.rows.get(key)!
    return `| ${key} | ${oldR1} | ${oldR2} | ${formatWishCell(w)} |`
  })
  const [totalR1, totalR2] = perWishBase.rows.get("**Total**")!
  const totalNew = `**${report.totalQuests}q, ${report.totalLe10Files}/${report.totalQuests} <=10, max ${report.totalMaxFiles}f, max ${report.totalMaxParts}p, ${report.totalMissing} miss, ${report.totalUnneededAfter} unneeded after**`

  return [
    `- **Measurement status:** ${summaryTag}`,
    "",
    TARGETS_HEADING,
    "",
    `| Target | ${targetsBase.oldR1Header} | ${targetsBase.oldR2Header} | New (1 run, ${report.totalQuests} quests) | Status |`,
    "| --- | ---: | ---: | ---: | --- |",
    ...targetRows,
    "",
    PER_WISH_HEADING,
    "",
    `| Wish | ${perWishBase.oldR1Header} | ${perWishBase.oldR2Header} | New (1 run) |`,
    "| ---: | --- | --- | --- |",
    ...wishRows,
    `| **Total** | ${totalR1} | ${totalR2} | ${totalNew} |`,
  ].join("\n")
}

export function updateCutReportMarkdown(markdown: string, rawSummary: unknown): { markdown: string; report: CutReport } {
  const report = buildCutReport(rawSummary)
  const q82Idx = markdown.indexOf(Q82_HEADING)
  if (q82Idx < 0) throw new Error(`Report missing section heading: ${Q82_HEADING}`)

  const startIdx = markdown.indexOf(REPORT_START)
  const endIdx = markdown.indexOf(REPORT_END)
  if (startIdx < 0 || endIdx < 0 || startIdx < q82Idx || endIdx <= startIdx) {
    throw new Error("Report is missing Q82 cut-report markers.")
  }
  if (markdown.indexOf(REPORT_START, startIdx + 1) !== -1 || markdown.indexOf(REPORT_END, endIdx + 1) !== -1) {
    throw new Error("Report contains duplicate Q82 cut-report markers.")
  }

  const lines = markdown.slice(startIdx + REPORT_START.length, endIdx).replace(/\r\n/g, "\n").split("\n")
  const targetsBase = parseBaselineTable(lines, TARGETS_HEADING, 5, TARGET_LABELS)
  const perWishBase = parseBaselineTable(lines, PER_WISH_HEADING, 4, ["Q4", "Q17", "Q20", "Q35", "**Total**"])
  const rendered = renderReportBlock(report, targetsBase, perWishBase)
  return {
    markdown: `${markdown.slice(0, startIdx + REPORT_START.length)}\n${rendered}\n${markdown.slice(endIdx)}`,
    report,
  }
}

export function publishCutReport(
  summaryPath: string,
  docPath = DEFAULT_DOC_PATH,
): { report: CutReport; changed: boolean } {
  const absSummary = resolve(summaryPath)
  if (!existsSync(absSummary)) throw new Error(`Summary file not found: ${absSummary}`)

  let rawSummary: unknown
  try {
    rawSummary = JSON.parse(readFileSync(absSummary, "utf8"))
  } catch (e) {
    throw new Error(`Could not parse summary JSON: ${e instanceof Error ? e.message : String(e)}`)
  }

  const absDoc = resolve(docPath)
  if (!existsSync(absDoc)) throw new Error(`Report Markdown file not found: ${absDoc}`)

  const before = readFileSync(absDoc, "utf8")
  const { markdown: after, report } = updateCutReportMarkdown(before, rawSummary)
  const changed = after !== before
  if (changed) {
    const tmpPath = `${absDoc}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`
    try {
      writeFileSync(tmpPath, after)
      renameSync(tmpPath, absDoc)
    } catch (e) {
      try { rmSync(tmpPath, { force: true }) } catch {}
      throw e
    }
  }
  return { report, changed }
}

function parseCliArgs(argv: string[]): { help: boolean; summaryPath?: string; docPath: string } {
  let summaryPath: string | undefined
  let docPath = DEFAULT_DOC_PATH
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "-h" || arg === "--help") return { help: true, docPath }
    if (arg === "--doc") {
      const next = argv[++i]
      if (!next) throw new Error("Missing path after --doc.")
      docPath = next
      continue
    }
    if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`)
    if (summaryPath !== undefined) throw new Error(`Unexpected extra argument: ${arg}`)
    summaryPath = arg
  }
  return { help: false, summaryPath, docPath }
}

if (import.meta.main) {
  try {
    const args = parseCliArgs(process.argv.slice(2))
    if (args.help) {
      console.log("Usage: bun deploy/cut-report.ts SUMMARY.json [--doc PATH]")
      process.exit(0)
    }
    if (!args.summaryPath) {
      console.error("Missing required SUMMARY.json argument. Usage: bun deploy/cut-report.ts SUMMARY.json [--doc PATH]")
      process.exit(1)
    }
    const { report, changed } = publishCutReport(args.summaryPath, args.docPath)
    const metCount = report.targets.length - report.missedTargets
    console.log(
      `Published Q82 comparison (rev ${report.rev}, ${report.totalQuests} quests, ${metCount}/${report.targets.length} targets met${changed ? "" : ", unchanged"}).`,
    )
  } catch (e) {
    console.error(`Failed to publish Q82 report: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
