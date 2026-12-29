/**
 * Repeatable responsive layout & delivery benchmark for adaptive ordinary questions.
 *
 * Usage:
 *   bun deploy/tests/adaptive-layout.ts --self-test
 *   bun deploy/tests/adaptive-layout.ts --require-browser --engines chromium
 *   bun deploy/tests/adaptive-layout.ts --require-browser --engines chromium,webkit --capture=before
 *   bun deploy/tests/adaptive-layout.ts --require-browser --engines chromium,webkit --capture=after
 *
 * Uses the same production choice filters on both pre-change and post-change checkouts
 * using only test helpers, existing selectors, and `[data-question-actions]` when present.
 */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { godChoices } from "../../src/quick-answer.ts"
import { questionLayout } from "../../src/question-options.ts"
import type { Message, Quest, QuestionPart } from "../../src/types.ts"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { byKey, project } from "../made-up.ts"
import { startIchor } from "../page.ts"
import { ChromiumBrowser, WebKitBrowser, findChromium, findWebKit, type PageHandle } from "../phone.ts"
import { withPhoneLifecycle } from "../phone-lifecycle.ts"
import {
  benchmarkCases,
  fixtureFingerprint,
  pageWish,
  script,
  type BenchmarkCase,
} from "./adaptive-fixtures.ts"

const json = JSON.stringify
const owner = { id: "owner", role: "owner", name: "Owner", email: "owner@example.com", at: 1 }

// --- Pure metric & assertion helpers (validated by --self-test) ---

export type Rect = { x: number; y: number; width: number; height: number }
export type Coord = Rect & { label: string }

export type RowStats = {
  rowCount: number
  rowDistribution: number[]
  columnsFirstRow: number
  columnsMin: number
  columnsMax: number
}

export type AlignmentStats = {
  maxLabelXDrift: number
  maxDetailXDrift: number
  maxLabelToDetailXDiff: number
  columnCount: number
}

export type BaselineComparison = {
  refPx: number
  measuredPx: number
  deltaPx: number
  pctChange: number
  baselineMismatch: boolean
  note: string
}

export type StickyActionMetrics = {
  present: boolean
  usesDataQuestionActions: boolean
  position: string
  emptyBarObscuresChoices: boolean
  emptyBarSliverBelowPx: number
  activeBarGapToScrollEdgePx: number
  activeBarSliverBelow: boolean
  middleChoiceHitsSend: boolean
  reachableFromTop: boolean
  reachableFromBottom: boolean
  obscuresChoices: boolean
  obscuresNextCard: boolean
  obscuresComposer: boolean
  releasedOnTyping: boolean
  textareaVisibleWithKeyboard: boolean
  selectedCountAfterTop: number
  selectedCountAfterBottom: number
  details: string[]
}

export type CaseMeasurement = {
  engine: "chromium" | "webkit"
  width: number
  height: number
  panel: string
  caseId: string
  title: string
  renderedLayout: string
  actualPanelWidth: number
  optionsGroupWidth: number
  choiceGroupHeight: number
  samplesCollected: number
  rows: RowStats
  alignment: AlignmentStats
  labelCoords: Coord[]
  detailCoords: Coord[]
  selectionShiftPx: number
  selectedCount: number
  targetDimensions: { minWidth: number; minHeight: number; below44Count: number }
  fontSizes: { minLabelPx: number; minDetailPx: number; minInputPx: number | null }
  overflow: {
    documentOverflowPx: number
    cardOverflowPx: number
    choiceOverflowCount: number
    clippedCount: number
  }
  hitTesting: {
    topChoiceHitOk: boolean
    bottomChoiceHitOk: boolean
    sendHitOk: boolean | null
    coveredDetails: string[]
  }
  prosConsSideBySide: boolean | null
  codeWhitespacePreserved: boolean | null
  inertHtmlSafe: boolean | null
  swatchesRendered: number
  recommendedDistinctFromSelected: boolean | null
  tabOrderNatural: boolean | null
  stickyActions?: StickyActionMetrics
  exactSentPayload?: string
  baseline?: BaselineComparison
  screenshotPath: string
  simulatedKeyboard: boolean
  simulatedZoom: boolean
  physicalDevice: false
}

export type LiveResizeStep = {
  width: number
  height: number
  actualPanelWidth: number
  choiceGroupHeight: number
  rows: RowStats
  documentOverflowPx: number
}

export type AssertionFailure = {
  scope: string
  rule: string
  detail: string
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10
}

/** Group button bounding boxes into visual rows using a vertical tolerance (default 8px). */
export function groupRows(rects: readonly Rect[], tolerance = 8): RowStats {
  if (rects.length === 0) {
    return { rowCount: 0, rowDistribution: [], columnsFirstRow: 0, columnsMin: 0, columnsMax: 0 }
  }
  const sorted = [...rects].sort((a, b) => (Math.abs(a.y - b.y) <= tolerance ? a.x - b.x : a.y - b.y))
  const rows: Rect[][] = []
  for (const r of sorted) {
    const current = rows.at(-1)
    if (!current || Math.abs(r.y - current[0]!.y) > tolerance) {
      rows.push([r])
    } else {
      current.push(r)
    }
  }
  const dist = rows.map(row => row.length)
  return {
    rowCount: dist.length,
    rowDistribution: dist,
    columnsFirstRow: dist[0] ?? 0,
    columnsMin: Math.min(...dist),
    columnsMax: Math.max(...dist),
  }
}

/** Measure horizontal alignment of headings/labels and details within each visual column. */
export function measureAlignment(
  labels: readonly Coord[],
  details: readonly Coord[],
  colTolerance = 28,
): AlignmentStats {
  if (labels.length === 0) {
    return { maxLabelXDrift: 0, maxDetailXDrift: 0, maxLabelToDetailXDiff: 0, columnCount: 0 }
  }
  const cols: number[][] = []
  for (const item of labels) {
    const bucket = cols.find(xs => Math.abs(xs[0]! - item.x) <= colTolerance)
    if (bucket) bucket.push(item.x)
    else cols.push([item.x])
  }
  const spread = (groups: number[][]) => {
    let max = 0
    for (const xs of groups) {
      const diff = Math.max(...xs) - Math.min(...xs)
      if (diff > max) max = diff
    }
    return round1(max)
  }
  const detailCols: number[][] = []
  for (const item of details) {
    const bucket = detailCols.find(xs => Math.abs(xs[0]! - item.x) <= colTolerance)
    if (bucket) bucket.push(item.x)
    else detailCols.push([item.x])
  }
  const detailByLabel = new Map(details.map(d => [d.label, d]))
  let maxPairDiff = 0
  for (const l of labels) {
    const d = detailByLabel.get(l.label)
    if (d) {
      const diff = Math.abs(l.x - d.x)
      if (diff > maxPairDiff) maxPairDiff = diff
    }
  }
  return {
    maxLabelXDrift: spread(cols),
    maxDetailXDrift: spread(detailCols),
    maxLabelToDetailXDiff: round1(maxPairDiff),
    columnCount: cols.length,
  }
}

export function computeBaselineComparison(
  refPx: number,
  measuredPx: number,
  captureMode: "before" | "after" | "assert",
): BaselineComparison {
  const deltaPx = round1(measuredPx - refPx)
  const pctChange = refPx > 0 ? round1((deltaPx / refPx) * 100) : 0
  // In before-capture mode, flag >12% divergence from the reviewed baseline so mismatches are explicit.
  const baselineMismatch = captureMode === "before" && Math.abs(pctChange) > 12
  const direction = deltaPx < 0 ? `${Math.abs(deltaPx)}px shorter (${Math.abs(pctChange)}% reduction)`
    : deltaPx > 0 ? `${deltaPx}px taller (+${pctChange}%)` : "unchanged (0px)"
  const note = baselineMismatch
    ? `BASELINE MISMATCH vs reviewed ${refPx}px: measured ${measuredPx}px (${direction})`
    : `vs ref ${refPx}px: ${measuredPx}px (${direction})`
  return { refPx, measuredPx, deltaPx, pctChange, baselineMismatch, note }
}

/** Evaluate all responsive compactness, alignment, safety, and reachability rules on one case measurement. */
export function evaluateCaseAssertions(m: CaseMeasurement, spec: BenchmarkCase): AssertionFailure[] {
  const failures: AssertionFailure[] = []
  const scope = `${m.engine}/${m.width}px/${m.panel}/${m.caseId}`
  const fail = (rule: string, detail: string) => failures.push({ scope, rule, detail })

  // 1. Rendered layout matches expected (including partial-metadata fallback to list)
  if (m.renderedLayout !== spec.expectedRenderedLayout) {
    fail("layout", `expected data-layout="${spec.expectedRenderedLayout}", got "${m.renderedLayout}"`)
  }

  // 2. Zero viewport / card / choice horizontal overflow and zero clipping
  if (m.overflow.documentOverflowPx > 1) {
    fail("overflow", `document scrollWidth exceeds viewport by ${m.overflow.documentOverflowPx}px`)
  }
  if (m.overflow.cardOverflowPx > 1) {
    fail("overflow", `card scrollWidth exceeds clientWidth by ${m.overflow.cardOverflowPx}px`)
  }
  if (m.overflow.choiceOverflowCount > 0) {
    fail("overflow", `${m.overflow.choiceOverflowCount} choice(s) overflow their button width`)
  }
  if (m.overflow.clippedCount > 0) {
    fail("clipping", `${m.overflow.clippedCount} choice(s) extend outside viewport bounds`)
  }

  // 3. Touch targets >= 44px and readable fonts
  if (m.targetDimensions.below44Count > 0 || m.targetDimensions.minHeight < 43.5) {
    fail("target-size", `min target height ${m.targetDimensions.minHeight}px (${m.targetDimensions.below44Count} below 44px)`)
  }
  if (m.fontSizes.minLabelPx < 12) {
    fail("font-size", `choice label font-size ${m.fontSizes.minLabelPx}px < 12px`)
  }
  if (m.width < 600 && m.fontSizes.minInputPx !== null && m.fontSizes.minInputPx < 15.95) {
    fail("field-font", `mobile input font-size ${m.fontSizes.minInputPx}px < 16px (would zoom on iPhone)`)
  }

  // 4. Concise phone columns (360px & 390px, non-zoomed)
  if ((m.width === 360 || m.width === 390) && !m.simulatedZoom) {
    if (spec.expectPhoneMultiCol && m.rows.columnsFirstRow < 2) {
      fail("phone-columns", `expected >=2 concise columns at ${m.width}px, got ${JSON.stringify(m.rows.rowDistribution)} (height ${m.choiceGroupHeight}px)`)
    }
    if (spec.expectStackedOnPhone && m.rows.columnsMax > 1) {
      fail("phone-stacking", `verbose/code content should stack to 1 column at ${m.width}px, got ${JSON.stringify(m.rows.rowDistribution)}`)
    }
    if (spec.expectSideBySideProsCons && m.prosConsSideBySide !== true) {
      fail("pros-cons-side-by-side", `short pros and cons did not sit side by side at ${m.width}px (height ${m.choiceGroupHeight}px)`)
    }
  }

  // 5. Measurable compactness improvements against reviewed baselines (non-zoomed single-card Inbox)
  if (!m.simulatedZoom && m.panel === "inbox-single") {
    if (m.caseId === "inbox-samples-9" && m.width === 360 && m.choiceGroupHeight >= 950) {
      fail("compactness-360-samples", `9 formatted samples height ${m.choiceGroupHeight}px did not improve enough from 1109px baseline (<950px required)`)
    }
    if (m.caseId === "inbox-samples-9" && m.width === 390 && m.choiceGroupHeight >= 660) {
      fail("compactness-390-samples", `9 formatted samples height ${m.choiceGroupHeight}px did not improve enough from 691px baseline (<660px required)`)
    }
    if (m.caseId === "short-comparisons-8" && (m.width === 360 || m.width === 390) && m.choiceGroupHeight >= 1350) {
      fail("compactness-comparisons", `short comparisons height ${m.choiceGroupHeight}px did not improve enough from 1514px baseline (<1350px required)`)
    }
    if ((m.caseId === "plain-choices-6" || m.caseId === "plain-choices-9") && (m.width === 360 || m.width === 390) && m.choiceGroupHeight >= 420) {
      fail("compactness-plain", `plain choices height ${m.choiceGroupHeight}px did not improve enough from 460px baseline (<420px required)`)
    }
  }

  // 6. Wide desktop 9-sample 3x3 balance
  if (spec.expectWide3x3 && m.width >= 1200 && m.panel === "inbox-full") {
    if (JSON.stringify(m.rows.rowDistribution) !== "[3,3,3]") {
      fail("wide-3x3", `expected 3x3 grid [3,3,3] on wide desktop (panelWidth=${m.actualPanelWidth}px), got ${JSON.stringify(m.rows.rowDistribution)}`)
    }
  }

  // 7. Zero horizontal selection jump (eliminates the measured 22px sideways jump)
  if (m.selectionShiftPx > 1.5) {
    fail("selection-jump", `toggling selection shifted text horizontally by ${m.selectionShiftPx}px (limit <=1.5px)`)
  }

  // 8. Heading/label & detail alignment
  if (m.alignment.maxLabelXDrift > 2.5) {
    fail("alignment-label", `label x-coordinates drift by ${m.alignment.maxLabelXDrift}px within a column`)
  }
  if (m.detailCoords.length > 0 && m.alignment.maxDetailXDrift > 2.5) {
    fail("alignment-detail", `detail x-coordinates drift by ${m.alignment.maxDetailXDrift}px within a column`)
  }
  if (m.detailCoords.length > 0 && m.alignment.maxLabelToDetailXDiff > 2.5) {
    fail("alignment-pair", `label and detail x-coordinates misaligned by ${m.alignment.maxLabelToDetailXDiff}px`)
  }

  // 9. Safety, swatches, code whitespace, recommendation distinction, hit testing, tab order
  if (spec.checkInertHtml && m.inertHtmlSafe !== true) {
    fail("inert-html", "inert HTML or active-content safety check failed")
  }
  if (spec.checkCodeWhitespace && m.codeWhitespacePreserved !== true) {
    fail("code-whitespace", "code block whitespace preservation check failed")
  }
  if (spec.checkSwatches && m.swatchesRendered < spec.labels.length) {
    fail("swatches", `expected ${spec.labels.length} colour swatches, rendered ${m.swatchesRendered}`)
  }
  if (m.recommendedDistinctFromSelected === false) {
    fail("recommendation-distinction", "recommended option styling is not distinct from selected option styling")
  }
  if (m.hitTesting.coveredDetails.length > 0 || !m.hitTesting.topChoiceHitOk || !m.hitTesting.bottomChoiceHitOk) {
    fail("hit-test", `hit testing failed: ${m.hitTesting.coveredDetails.join("; ") || "top/bottom choice covered"}`)
  }
  if (m.tabOrderNatural === false) {
    fail("tab-order", "tab order did not match natural reading order of choices and actions")
  }

  // 10. Sticky actions reachability, empty-bar non-obstruction, lower scroll edge, middle hit points, containment, composer clearance, and keyboard release
  if (m.stickyActions) {
    const s = m.stickyActions
    if (!s.present) fail("sticky-actions", "multi-select action bar not found")
    if (s.emptyBarObscuresChoices) fail("sticky-empty-obscures", "disabled 0-selected action bar floats over choices/previews before any selection")
    if (s.emptyBarSliverBelowPx > 4) fail("sticky-empty-sliver", `disabled 0-selected action bar leaves ${s.emptyBarSliverBelowPx}px of card/option content peeking below it`)
    if (s.activeBarSliverBelow || s.activeBarGapToScrollEdgePx > 6) {
      fail("sticky-sliver-below", `active sticky bar does not meet lower scroll edge (gap=${s.activeBarGapToScrollEdgePx}px, sliverBelow=${s.activeBarSliverBelow})`)
    }
    if (s.middleChoiceHitsSend) fail("sticky-middle-unintended-send", "middle choice hit the action bar or the focused choice did not own its center hit point")
    if (!s.reachableFromTop) fail("sticky-reach-top", "Send action was not reachable from top tap without auto-centering")
    if (!s.reachableFromBottom) fail("sticky-reach-bottom", "Send action was not reachable from bottom tap without auto-centering")
    if (s.obscuresChoices) fail("sticky-obscures-choices", "action bar obscured a choice button")
    if (s.obscuresNextCard) fail("sticky-card-boundary", "action bar bled outside its card boundary onto another card")
    if (s.obscuresComposer) fail("sticky-composer", "action bar obscured the chat composer")
    if (!s.releasedOnTyping) fail("sticky-keyboard-release", "sticky action bar did not release while typing with keyboard open")
    if (!s.textareaVisibleWithKeyboard) fail("keyboard-textarea", "custom reply textarea was not visible with simulated keyboard open")
    if (s.selectedCountAfterTop !== 1 || s.selectedCountAfterBottom !== 2) {
      fail("selected-count", `expected selected counts 1 then 2, got ${s.selectedCountAfterTop} then ${s.selectedCountAfterBottom}`)
    }
  }

  return failures
}

// --- Self-test mode (no browser or server) ---

function runSelfTest() {
  const casesA = benchmarkCases("/adaptive-tracker")
  const casesB = benchmarkCases("/adaptive-tracker")
  assert.equal(fixtureFingerprint(casesA), fixtureFingerprint(casesB), "fixture fingerprint must be deterministic")

  for (const spec of casesA) {
    if (spec.id !== "long-labels") makeGodMessage("self-test", spec, 1)
    else assert.ok(spec.labels.every(label => label.length > 30), "quest fixture must exercise long labels")
  }

  // Verify unique IDs and exact reuse of script(pageWish(1))
  const ids = new Set(casesA.map(c => c.id))
  assert.equal(ids.size, casesA.length, "benchmark case IDs must be unique")
  const inbox9 = casesA.find(c => c.id === "inbox-samples-9")
  assert.ok(inbox9, "inbox-samples-9 case must exist")
  const refScript = script(pageWish(1), "/adaptive-tracker")
  assert.deepEqual(inbox9.labels, refScript.labels, "inbox-samples-9 must reuse exact script(pageWish(1)) labels")
  assert.deepEqual(inbox9.options, refScript.options, "inbox-samples-9 must reuse exact script(pageWish(1)) options")
  assert.equal(inbox9.recommended, "Focus", "match the gallery recommendation in both captures")
  assert.equal(inbox9.labels.length, 9, "inbox-samples-9 must have 9 choices")

  // Verify short-comparisons-8 matches script index 5 baseline (8 choices, multi=true, no recommendation)
  const comp8 = casesA.find(c => c.id === "short-comparisons-8")
  assert.ok(comp8, "short-comparisons-8 case must exist")
  const refComp5 = script(pageWish(5), "/adaptive-tracker")
  assert.deepEqual(comp8.labels, refComp5.labels, "short-comparisons-8 must match script(pageWish(5)) labels")
  assert.equal(comp8.multi, true, "short-comparisons-8 must be multi=true to match reviewed baseline")
  assert.equal(comp8.recommended, undefined, "short-comparisons-8 must have no recommendation to match reviewed baseline")

  // Verify 3..9 choice count coverage
  const counts = new Set(casesA.map(c => c.labels.length))
  for (let n = 3; n <= 9; n++) {
    assert.ok(counts.has(n), `benchmark suite must cover ${n} choices`)
  }

  // Verify median calculation
  assert.equal(median([10, 30, 20]), 20)
  assert.equal(median([10, 40, 20, 30]), 25)
  assert.equal(median([42]), 42)
  assert.equal(median([]), 0)

  // Verify row grouping (4+4+1 vs 3x3 vs 2-col)
  const makeGrid = (cols: number, count: number): Rect[] =>
    Array.from({ length: count }, (_, i) => ({
      x: (i % cols) * 180,
      y: Math.floor(i / cols) * 100,
      width: 170,
      height: 80,
    }))
  assert.deepEqual(groupRows(makeGrid(4, 9)).rowDistribution, [4, 4, 1])
  assert.deepEqual(groupRows(makeGrid(3, 9)).rowDistribution, [3, 3, 3])
  assert.deepEqual(groupRows(makeGrid(2, 9)).rowDistribution, [2, 2, 2, 2, 1])
  assert.deepEqual(groupRows(makeGrid(1, 9)).rowDistribution, [1, 1, 1, 1, 1, 1, 1, 1, 1])

  // Verify alignment drift detection
  const alignedLabels: Coord[] = [
    { label: "A", x: 16, y: 10, width: 100, height: 20 },
    { label: "B", x: 16, y: 90, width: 100, height: 20 },
  ]
  const alignedDetails: Coord[] = [
    { label: "A", x: 16, y: 32, width: 100, height: 18 },
    { label: "B", x: 16, y: 112, width: 100, height: 18 },
  ]
  assert.equal(measureAlignment(alignedLabels, alignedDetails).maxLabelXDrift, 0)
  assert.equal(measureAlignment(alignedLabels, alignedDetails).maxLabelToDetailXDiff, 0)
  const shiftedLabels: Coord[] = [
    { label: "A", x: 16, y: 10, width: 100, height: 20 },
    { label: "B", x: 38, y: 90, width: 100, height: 20 },
  ]
  assert.equal(measureAlignment(shiftedLabels, alignedDetails).maxLabelXDrift, 22)

  // Verify baseline comparison & mismatch flagging
  const okBefore = computeBaselineComparison(1109, 1100, "before")
  assert.equal(okBefore.baselineMismatch, false)
  const badBefore = computeBaselineComparison(1109, 800, "before")
  assert.equal(badBefore.baselineMismatch, true)
  const afterImproved = computeBaselineComparison(1109, 640, "after")
  assert.equal(afterImproved.baselineMismatch, false)
  assert.ok(afterImproved.deltaPx < 0 && afterImproved.pctChange < -40)

  // Verify assertions fail on old-code regressions and pass on improved geometry
  const baseMeasurement: CaseMeasurement = {
    engine: "chromium",
    width: 360,
    height: 740,
    panel: "inbox-single",
    caseId: "inbox-samples-9",
    title: inbox9.title,
    renderedLayout: "gallery",
    actualPanelWidth: 336,
    optionsGroupWidth: 312,
    choiceGroupHeight: 620,
    samplesCollected: 3,
    rows: groupRows(makeGrid(2, 9)),
    alignment: { maxLabelXDrift: 0, maxDetailXDrift: 0, maxLabelToDetailXDiff: 0, columnCount: 2 },
    labelCoords: alignedLabels,
    detailCoords: alignedDetails,
    selectionShiftPx: 0,
    selectedCount: 0,
    targetDimensions: { minWidth: 150, minHeight: 48, below44Count: 0 },
    fontSizes: { minLabelPx: 14, minDetailPx: 12, minInputPx: 16 },
    overflow: { documentOverflowPx: 0, cardOverflowPx: 0, choiceOverflowCount: 0, clippedCount: 0 },
    hitTesting: { topChoiceHitOk: true, bottomChoiceHitOk: true, sendHitOk: true, coveredDetails: [] },
    prosConsSideBySide: null,
    codeWhitespacePreserved: null,
    inertHtmlSafe: true,
    swatchesRendered: 0,
    recommendedDistinctFromSelected: true,
    tabOrderNatural: true,
    screenshotPath: "/tmp/example.png",
    simulatedKeyboard: false,
    simulatedZoom: false,
    physicalDevice: false,
  }
  assert.deepEqual(evaluateCaseAssertions(baseMeasurement, inbox9), [], "clean improved measurement must pass")

  // Old 360px 1-column 1109px + 22px selection jump must fail
  const regressed360: CaseMeasurement = {
    ...baseMeasurement,
    choiceGroupHeight: 1109,
    rows: groupRows(makeGrid(1, 9)),
    selectionShiftPx: 22,
  }
  const fails360 = evaluateCaseAssertions(regressed360, inbox9).map(f => f.rule)
  assert.ok(fails360.includes("phone-columns"), "must catch 1-column phone regression")
  assert.ok(fails360.includes("compactness-360-samples"), "must catch 1109px height regression")
  assert.ok(fails360.includes("selection-jump"), "must catch 22px sideways jump")

  // Old 1440px 4+4+1 must fail wide-3x3; 3x3 must pass
  const regressed1440: CaseMeasurement = {
    ...baseMeasurement,
    width: 1440,
    height: 900,
    panel: "inbox-full",
    actualPanelWidth: 740,
    rows: groupRows(makeGrid(4, 9)),
  }
  assert.ok(evaluateCaseAssertions(regressed1440, inbox9).some(f => f.rule === "wide-3x3"), "must catch 4+4+1 desktop layout")
  const fixed1440: CaseMeasurement = {
    ...regressed1440,
    rows: groupRows(makeGrid(3, 9)),
  }
  assert.deepEqual(evaluateCaseAssertions(fixed1440, inbox9), [], "3x3 desktop layout must pass")

  // Floating disabled 0-selected bar, 32px sliver below sticky bar, and middle choice hitting Send must fail
  const obstructedSticky: CaseMeasurement = {
    ...baseMeasurement,
    stickyActions: {
      present: true,
      usesDataQuestionActions: true,
      position: "sticky",
      emptyBarObscuresChoices: true,
      emptyBarSliverBelowPx: 32,
      activeBarGapToScrollEdgePx: 32,
      activeBarSliverBelow: true,
      middleChoiceHitsSend: true,
      reachableFromTop: true,
      reachableFromBottom: true,
      obscuresChoices: false,
      obscuresNextCard: false,
      obscuresComposer: false,
      releasedOnTyping: true,
      textareaVisibleWithKeyboard: true,
      selectedCountAfterTop: 1,
      selectedCountAfterBottom: 2,
      details: [],
    },
  }
  const stickyFails = evaluateCaseAssertions(obstructedSticky, inbox9).map(f => f.rule)
  assert.ok(stickyFails.includes("sticky-empty-obscures"), "must catch floating disabled 0-selected bar")
  assert.ok(stickyFails.includes("sticky-empty-sliver"), "must catch sliver below disabled bar")
  assert.ok(stickyFails.includes("sticky-sliver-below"), "must catch 32px sliver below active sticky bar")
  assert.ok(stickyFails.includes("sticky-middle-unintended-send"), "must catch middle choice intercepted by Send")

  console.log(`adaptive-layout self-test passed (fixtures=${casesA.length}, fingerprint=${fixtureFingerprint(casesA)})`)
}

// --- Browser benchmark runner ---

function gitCommitShort(): string {
  try {
    const res = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"])
    const text = new TextDecoder().decode(res.stdout).trim()
    return text || "unknown"
  } catch {
    return "unknown"
  }
}

function saveShot(path: string, bytes: Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

async function capturePng(page: PageHandle): Promise<Buffer> {
  const fn = page.screenshot ?? page.picture
  if (!fn) throw Error(`Engine ${page.engine} does not support screenshots`)
  return fn()
}

async function waitSettled(page: PageHandle) {
  // WPE returns from Runtime.evaluate without awaiting a returned Promise.
  // Wait for the painted scroll before dispatching touch input at DOM coordinates.
  if (page.engine === "webkit") {
    await page.eval(`window.adaptiveSettled = false;
      requestAnimationFrame(() => requestAnimationFrame(() =>
        setTimeout(() => { window.adaptiveSettled = true }, 40)))`)
    await page.waitFor("window.adaptiveSettled", "adaptive layout paint")
    return
  }
  await page.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))`)
}

async function eventually(label: string, observed: () => unknown, timeoutMs = 12_000) {
  for (let end = Date.now() + timeoutMs; Date.now() < end;) {
    if (observed()) return
    await Bun.sleep(40)
  }
  throw Error("Timed out waiting for " + label)
}

async function tapElement(page: PageHandle, expr: string, opts: { scrollCenter?: boolean } = {}) {
  await page.waitFor(`(()=>{const e=${expr};return e && !e.disabled && e.getClientRects().length})()`, expr, 12_000)
  // Chat can restore its scroll anchor after a pick changes the action bar.
  // Recenter only on an explicit scroll, never for the obstruction probes.
  const point = () => page.eval<{ x: number; y: number; mobile: boolean; coveredBy: string | null }>(`(() => {
    const e=${expr}, r=e.getBoundingClientRect()
    const x=Math.round(r.x+r.width/2), y=Math.round(r.y+r.height/2)
    const hit=document.elementFromPoint(x,y)
    return {x, y, mobile:innerWidth<600, coveredBy:e.contains(hit) ? null : hit?.outerHTML.slice(0,120) ?? 'outside viewport'}
  })()`)
  const target = async () => {
    if (opts.scrollCenter === false) return point()
    for (let attempt = 1; attempt <= 3; attempt++) {
      await page.eval(`(${expr}).scrollIntoView({block:'center',behavior:'instant'})`)
      await waitSettled(page)
      const start = await point()
      await waitSettled(page)
      const end = await point()
      if (end.x === start.x && end.y === start.y && !end.coveredBy) return end
      if (attempt === 3 && end.coveredBy) return end
    }
    throw Error("Moving after scrolling: " + expr)
  }
  const { x, y, mobile, coveredBy } = await target()
  if (coveredBy) throw Error(`Covered: ${expr} at (${x}, ${y}) by ${coveredBy}`)
  if (mobile) {
    assert.ok(page.touchTap, "Phone checks require real touch input")
    await page.touchTap(x, y)
  } else await page.eval(`(()=>{const e=${expr};e.focus({preventScroll:true});e.click()})()`)
  await waitSettled(page)
}

type RawSample = {
  renderedLayout: string
  actualPanelWidth: number
  optionsGroupWidth: number
  choiceGroupHeight: number
  buttonRects: Rect[]
  labelCoords: Coord[]
  detailCoords: Coord[]
  selectedCount: number
  minTargetWidth: number
  minTargetHeight: number
  below44Count: number
  minLabelPx: number
  minDetailPx: number
  minInputPx: number | null
  documentOverflowPx: number
  cardOverflowPx: number
  choiceOverflowCount: number
  clippedCount: number
  prosConsSideBySide: boolean | null
  codeWhitespacePreserved: boolean | null
  inertHtmlSafe: boolean
  swatchesRendered: number
  tabOrderNatural: boolean
}

function questionExpr(id: string, scope = ""): string {
  return `document.querySelector(${json(`${scope}.gask[data-state=open][data-question=${json(id)}]`)})`
}

function inboxExpr(messageId: string): string {
  return questionExpr("god:" + messageId, ".ib-list .ib-item ")
}

// A matching question alone doesn't prove the intended grid. Even an unrelated
// decision without a QuestionCard prevents the Inbox :only-child layout.
async function waitForInbox(page: PageHandle, label: string, ...roots: string[]) {
  await page.waitFor(`document.querySelectorAll('.ib-list > .ib-item').length === ${roots.length} &&
    ${roots.map(root => `!!(${root})?.querySelector('[data-question-options]')`).join(" && ")}`, label, 15_000)
}

function optionBtnExpr(rootExpr: string, label: string): string {
  return `(${rootExpr}).querySelector(${json(`[data-option-btn=${json(label)}]`)})`
}

function buildSampleExpr(rootExpr: string, spec: BenchmarkCase): string {
  return `(() => {
    const root = ${rootExpr};
    if (!root) throw Error("Missing question root");
    const group = root.querySelector('[data-question-options]');
    if (!group) throw Error("Missing [data-question-options]");
    const labels = ${json(spec.labels)};
    if (group.querySelectorAll('[data-option-btn]').length !== labels.length) throw Error("Wrong option count for " + ${json(spec.id)});
    const buttons = labels.map(l => group.querySelector('[data-option-btn=' + JSON.stringify(l) + ']'));
    if (buttons.some(b => !b)) throw Error("Missing expected option buttons");
    if (${json(spec.id)} === "partial-metadata" && group.querySelector('.gqopt-sample,.gqopt-swatch,.gqopt-compare-cell')) {
      throw Error("Partial metadata leaked into the fallback list");
    }
    const rootRect = root.getBoundingClientRect();
    const groupRect = group.getBoundingClientRect();
    const buttonRects = buttons.map(b => {
      const r = b.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    });
    const labelCoords = buttons.map((b, i) => {
      const el = b.querySelector('.gk-btn-label, .gqopt-label') || b;
      const r = el.getBoundingClientRect();
      return { label: labels[i], x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 };
    });
    const detailCoords = [];
    let minDetailPx = 999;
    buttons.forEach((b, i) => {
      const d = b.querySelector('.gqopt-detail');
      if (d && d.getClientRects().length) {
        const r = d.getBoundingClientRect();
        detailCoords.push({ label: labels[i], x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 });
        minDetailPx = Math.min(minDetailPx, parseFloat(getComputedStyle(d).fontSize) || 12);
      }
    });
    let minLabelPx = 999;
    let minTargetWidth = 9999;
    let minTargetHeight = 9999;
    let below44Count = 0;
    let choiceOverflowCount = 0;
    let clippedCount = 0;
    for (const b of buttons) {
      const r = b.getBoundingClientRect();
      minTargetWidth = Math.min(minTargetWidth, r.width);
      minTargetHeight = Math.min(minTargetHeight, r.height);
      if (r.height < 43.5) below44Count++;
      if (b.scrollWidth > b.clientWidth + 1.5) choiceOverflowCount++;
      if (r.left < -1.5 || r.right > innerWidth + 1.5) clippedCount++;
      const lbl = b.querySelector('.gk-btn-label, .gqopt-label') || b;
      minLabelPx = Math.min(minLabelPx, parseFloat(getComputedStyle(lbl).fontSize) || 14);
    }
    const actionBtn = root.querySelector('[data-question-actions] button, .gask-progress button, .brain-multi-actions button');
    if (actionBtn && actionBtn.getClientRects().length) {
      const ar = actionBtn.getBoundingClientRect();
      minTargetHeight = Math.min(minTargetHeight, ar.height);
      if (ar.height < 43.5) below44Count++;
    }
    const ta = root.querySelector('textarea');
    const minInputPx = ta && ta.getClientRects().length ? parseFloat(getComputedStyle(ta).fontSize) : null;
    const selectedCount = buttons.filter(b => b.getAttribute('aria-pressed') === 'true').length;

    let prosConsSideBySide = null;
    if (group.dataset.layout === 'comparison') {
      const items = [...group.querySelectorAll('.gqopt-item')];
      prosConsSideBySide = items.length > 0 && items.every(item => {
        const cells = [...item.querySelectorAll('.gqopt-compare-cell')];
        if (cells.length !== 2) return false;
        const r0 = cells[0].getBoundingClientRect();
        const r1 = cells[1].getBoundingClientRect();
        return Math.abs(r0.top - r1.top) <= 8 && r1.left >= r0.right - 2;
      });
    }

    let codeWhitespacePreserved = null;
    const pres = [...group.querySelectorAll('pre')];
    if (pres.length > 0) {
      codeWhitespacePreserved = pres.every(p => {
        const ws = getComputedStyle(p).whiteSpace;
        return (ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces') && (p.textContent || '').includes('  ');
      });
    }

    const inertHtmlSafe = !window.adaptiveBad &&
      !document.querySelector('#forged') &&
      !root.querySelector('iframe,script,img[src*="adaptive-tracker"],[onerror],[onclick]') &&
      !performance.getEntriesByType('resource').some(r => r.name.includes('adaptive-tracker'));

    const swatchesRendered = [...group.querySelectorAll('.gqopt-swatch')].filter(s => s.getClientRects().length > 0).length;

    const focusables = [...root.querySelectorAll('button, textarea, input, summary, a[href]')].filter(el => el.getClientRects().length > 0 && !el.disabled);
    const btnIndices = buttons.map(b => focusables.indexOf(b));
    const tabOrderNatural = btnIndices.every((idx, i) => idx >= 0 && (i === 0 || idx > btnIndices[i - 1]));

    return {
      renderedLayout: group.dataset.layout || '',
      actualPanelWidth: Math.round(rootRect.width * 10) / 10,
      optionsGroupWidth: Math.round(groupRect.width * 10) / 10,
      choiceGroupHeight: Math.round(groupRect.height * 10) / 10,
      buttonRects,
      labelCoords,
      detailCoords,
      selectedCount,
      minTargetWidth: Math.round(minTargetWidth * 10) / 10,
      minTargetHeight: Math.round(minTargetHeight * 10) / 10,
      below44Count,
      minLabelPx: Math.round(minLabelPx * 10) / 10,
      minDetailPx: minDetailPx === 999 ? 0 : Math.round(minDetailPx * 10) / 10,
      minInputPx: minInputPx === null ? null : Math.round(minInputPx * 10) / 10,
      documentOverflowPx: Math.max(0, Math.round((document.documentElement.scrollWidth - innerWidth) * 10) / 10),
      cardOverflowPx: Math.max(0, Math.round((root.scrollWidth - root.clientWidth) * 10) / 10),
      choiceOverflowCount,
      clippedCount,
      prosConsSideBySide,
      codeWhitespacePreserved,
      inertHtmlSafe,
      swatchesRendered,
      tabOrderNatural,
    };
  })()`
}

async function measureCase(
  page: PageHandle,
  rootExpr: string,
  spec: BenchmarkCase,
  ctx: {
    width: number
    height: number
    panel: string
    shotPath: string
    captureMode: "before" | "after" | "assert"
    simulatedZoom?: boolean
    testSelectionJump?: boolean
    testStickyAndKeyboard?: boolean
    nextCardExpr?: string
    composerExpr?: string
  },
): Promise<CaseMeasurement> {
  const sampleExpr = buildSampleExpr(rootExpr, spec)
  const samples: RawSample[] = []
  for (let i = 0; i < 3; i++) {
    await waitSettled(page)
    samples.push(await page.eval<RawSample>(sampleExpr))
  }
  const mid = samples[1] ?? samples[0]!
  const actualPanelWidth = round1(median(samples.map(s => s.actualPanelWidth)))
  const optionsGroupWidth = round1(median(samples.map(s => s.optionsGroupWidth)))
  const choiceGroupHeight = round1(median(samples.map(s => s.choiceGroupHeight)))
  const rows = groupRows(mid.buttonRects)
  const alignment = measureAlignment(mid.labelCoords, mid.detailCoords)

  // Hit-test top and bottom choice buttons
  const hitTesting = await page.eval<{
    topChoiceHitOk: boolean
    bottomChoiceHitOk: boolean
    sendHitOk: boolean | null
    coveredDetails: string[]
  }>(`(() => {
    const root = ${rootExpr};
    const labels = ${json(spec.labels)};
    const topBtn = root.querySelector('[data-option-btn=' + JSON.stringify(labels[0]) + ']');
    const botBtn = root.querySelector('[data-option-btn=' + JSON.stringify(labels[labels.length - 1]) + ']');
    const coveredDetails = [];
    const probe = (el, name) => {
      if (!el) { coveredDetails.push(name + ' missing'); return false; }
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2));
      const y = Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2));
      const hit = document.elementFromPoint(x, y);
      const ok = !!hit && (hit === el || el.contains(hit));
      if (!ok) coveredDetails.push(name + ' covered by ' + (hit ? hit.tagName + '.' + String(hit.className) : 'null'));
      return ok;
    };
    const topChoiceHitOk = probe(topBtn, 'top-choice');
    const bottomChoiceHitOk = probe(botBtn, 'bottom-choice');
    topBtn?.scrollIntoView({ block: 'start', behavior: 'instant' });
    return { topChoiceHitOk, bottomChoiceHitOk, sendHitOk: null, coveredDetails };
  })()`)
  await waitSettled(page)
  saveShot(ctx.shotPath, await capturePng(page))

  // Measure horizontal selection shift and recommendation vs selection distinction on multi-select cases
  let selectionShiftPx = 0
  let recommendedDistinctFromSelected: boolean | null = null
  let stickyActions: StickyActionMetrics | undefined
  let simulatedKeyboard = false

  if (spec.multi && (ctx.testSelectionJump || ctx.testStickyAndKeyboard)) {
    const firstLabel = spec.labels[0]!
    const secondLabel = spec.labels[1] ?? spec.labels[0]!
    const lastLabel = spec.labels.at(-1)!
    const btnExpr = (label: string) => optionBtnExpr(rootExpr, label)
    const coordExpr = (label: string) => `(() => {
      const b = ${btnExpr(label)};
      const l = b.querySelector('.gk-btn-label, .gqopt-label') || b;
      const d = b.querySelector('.gqopt-detail');
      return {
        lx: l.getBoundingClientRect().left,
        dx: d ? d.getBoundingClientRect().left : null,
        bg: getComputedStyle(b).backgroundColor,
        border: getComputedStyle(b).borderColor,
      };
    })()`

    const beforeSecond = await page.eval<{ lx: number; dx: number | null; bg: string; border: string }>(coordExpr(secondLabel))
    const beforeRec = spec.recommended
      ? await page.eval<{ bg: string; border: string }>(coordExpr(spec.recommended))
      : null

    // Tap second option (non-recommended) to measure horizontal shift and recommendation vs selection distinction
    const pressedCount = `(${rootExpr}).querySelectorAll('[data-option-btn][aria-pressed="true"]').length`
    await tapElement(page, btnExpr(secondLabel))
    await page.waitFor(`(${btnExpr(secondLabel)}).getAttribute('aria-pressed') === 'true' && ${pressedCount} === 1`,
      `${ctx.panel}/${spec.id} only ${secondLabel} selected`)
    const afterSecond = await page.eval<{ lx: number; dx: number | null; bg: string; border: string }>(coordExpr(secondLabel))
    selectionShiftPx = round1(Math.max(
      Math.abs(afterSecond.lx - beforeSecond.lx),
      beforeSecond.dx !== null && afterSecond.dx !== null ? Math.abs(afterSecond.dx - beforeSecond.dx) : 0,
    ))
    if (beforeRec && spec.recommended && spec.recommended !== secondLabel) {
      recommendedDistinctFromSelected = beforeRec.bg !== afterSecond.bg || beforeRec.border !== afterSecond.border
    }

    // Untoggle second option before sticky test
    await tapElement(page, btnExpr(secondLabel))
    await page.waitFor(`(${btnExpr(secondLabel)}).getAttribute('aria-pressed') === 'false' && ${pressedCount} === 0`,
      `${ctx.panel}/${spec.id} no selections after clearing ${secondLabel}`)

    if (ctx.testStickyAndKeyboard) {
      const details: string[] = []
      const actionSel = `[data-question-actions], .gask-progress, .brain-multi-actions`
      const sendSel = `[data-question-actions] button[aria-label="Send selected answers"], .gask-progress button[aria-label="Send selected answers"], .brain-multi-actions button`

      // 1. Before any selection (0 selected): verify disabled empty action bar is NOT floating over previews/choices
      //    and leaves no sliver of option/card content peeking underneath it before the lower scroll edge.
      await page.eval(`(${rootExpr}).scrollIntoView({ block: 'start', behavior: 'instant' })`)
      await waitSettled(page)
      const emptyCheck = await page.eval<{
        emptyBarObscuresChoices: boolean
        emptyBarSliverBelowPx: number
        note: string
      }>(`(() => {
        const root = ${rootExpr};
        const bar = root.querySelector(${json(actionSel)});
        if (!bar || getComputedStyle(bar).display === 'none' || !bar.getClientRects().length) {
          return { emptyBarObscuresChoices: false, emptyBarSliverBelowPx: 0, note: 'hidden-when-empty' };
        }
        const br = bar.getBoundingClientRect();
        const pos = getComputedStyle(bar).position;
        const scroller = root.closest('.ib-page, .chat, .gq-scroll, .gk-sheet-body, .page, .panel') || document.documentElement;
        const sr = scroller === document.documentElement ? { bottom: innerHeight } : scroller.getBoundingClientRect();
        const tabbar = document.querySelector('.tabbar');
        const tr = tabbar && getComputedStyle(tabbar).display !== 'none' ? tabbar.getBoundingClientRect() : null;
        const lowerEdge = Math.min(innerHeight, sr.bottom, tr ? tr.top : innerHeight);
        const items = [...root.querySelectorAll('.gqopt-item, [data-option-btn]')];
        const emptyBarObscuresChoices = pos === 'sticky' || pos === 'fixed' || items.some(el => {
          const r = el.getBoundingClientRect();
          return Math.min(br.bottom, r.bottom) - Math.max(br.top, r.top) > 2 &&
            Math.min(br.right, r.right) - Math.max(br.left, r.left) > 2;
        });
        let sliverPx = 0;
        if (pos === 'sticky' || pos === 'fixed') {
          const hasContentBelow = items.some(el => {
            const r = el.getBoundingClientRect();
            return r.bottom > br.bottom + 2 && r.top < lowerEdge - 2;
          });
          if (hasContentBelow) sliverPx = Math.max(0, Math.round((lowerEdge - br.bottom) * 10) / 10);
        }
        return {
          emptyBarObscuresChoices,
          emptyBarSliverBelowPx: sliverPx,
          note: 'empty-pos=' + pos + ' y=' + Math.round(br.top) + '..' + Math.round(br.bottom) + ' edge=' + Math.round(lowerEdge),
        };
      })()`)
      details.push(emptyCheck.note)
      const middle = spec.id === "short-comparisons-8" ? ["Reading 3"] : ["Cards", "Priority"]
      for (const label of middle) {
        const choice = btnExpr(label)
        const ownsCenter = await page.eval<boolean>(`(() => {
          const c = ${choice}, r = c.getBoundingClientRect();
          const y = r.top + r.height / 2;
          const port = c.closest('.ib-page, .chat');
          if (y >= port.getBoundingClientRect().bottom) c.scrollIntoView({block: 'center', behavior: 'instant'});
          const box = c.getBoundingClientRect();
          return c.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        })()`)
        if (!ownsCenter) hitTesting.coveredDetails.push("Empty bar: " + label)
      }
      await page.eval(`(${rootExpr}).scrollIntoView({ block: 'start', behavior: 'instant' })`)
      await waitSettled(page)

      // 2. Tap top choice and check active bar reachability, lower scroll edge meeting, and middle choice hit points
      await tapElement(page, btnExpr(firstLabel), { scrollCenter: false })

      // Check reachability of Send from top WITHOUT calling scrollIntoView on Send!
      // The first pick enables the positioning effect in a second React commit.
      // Wait for that commit on the tall chat fixture without moving the page.
      if (ctx.panel === "chat" && ctx.captureMode !== "before") {
        await page.waitFor(`(${btnExpr(firstLabel)}).getAttribute('aria-pressed') === 'true' &&
          !!(${rootExpr}).querySelector('[data-question-actions="sticky"]')`, "selected chat actions", 4000)
      }
      if (ctx.panel === "inbox-split" && ctx.captureMode !== "before") {
        // The split card can also fit in flow. Wait for Send to enter its
        // scrollport without scrolling or assuming a particular positioning mode.
        await page.waitFor(`(() => {
          const root = ${rootExpr};
          const send = root.querySelector(${json(sendSel)});
          const edge = root.closest('.ib-page').getBoundingClientRect().bottom;
          return (${btnExpr(firstLabel)}).getAttribute('aria-pressed') === 'true' &&
            send && !send.disabled && send.getBoundingClientRect().bottom <= Math.min(innerHeight, edge) + 1.5;
        })()`, "selected split Inbox actions", 4000)
      }
      await waitSettled(page)
      const topCheck = await page.eval<{
        present: boolean
        usesDataQuestionActions: boolean
        position: string
        reachable: boolean
        obscuresChoices: boolean
        obscuresNextCard: boolean
        obscuresComposer: boolean
        activeBarGapToScrollEdgePx: number
        activeBarSliverBelow: boolean
        middleChoiceHitsSend: boolean
        selectedCount: number
        edgeNote: string
        boundaryLabels: string[]
      }>(`(() => {
        const root = ${rootExpr};
        const bar = root.querySelector(${json(actionSel)});
        const send = root.querySelector(${json(sendSel)});
        const pressed = root.querySelectorAll('[data-option-btn][aria-pressed="true"]').length;
        if (!bar || !send) {
          return {
            present: false, usesDataQuestionActions: false, position: '', reachable: false,
            obscuresChoices: false, obscuresNextCard: false, obscuresComposer: false,
            activeBarGapToScrollEdgePx: 0, activeBarSliverBelow: false, middleChoiceHitsSend: false,
            selectedCount: pressed, edgeNote: 'missing-bar', boundaryLabels: [],
          };
        }
        const br = bar.getBoundingClientRect();
        const sr = send.getBoundingClientRect();
        const pos = getComputedStyle(bar).position;
        const scroller = root.closest('.ib-page, .chat, .gq-scroll, .gk-sheet-body, .page, .panel') || document.documentElement;
        const scRect = scroller === document.documentElement ? { bottom: innerHeight } : scroller.getBoundingClientRect();
        const tabbar = document.querySelector('.tabbar');
        const tr = tabbar && getComputedStyle(tabbar).display !== 'none' ? tabbar.getBoundingClientRect() : null;
        const lowerEdge = Math.min(innerHeight, scRect.bottom, tr ? tr.top : innerHeight);

        const inView = sr.width > 0 && sr.height > 0 && sr.top >= 0 && sr.bottom <= lowerEdge + 1.5 && sr.left >= 0 && sr.right <= innerWidth + 1;
        const hit = inView ? document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2) : null;
        const count = bar.querySelector('[role=status]');
        const reachable = !send.disabled && count?.textContent === pressed + ' selected' &&
          count.getClientRects().length > 0 && inView && !!hit && (hit === send || send.contains(hit));

        const choices = [...root.querySelectorAll('[data-option-btn]')];
        const items = [...root.querySelectorAll('.gqopt-item, [data-option-btn]')];
        // Only an edge-aligned sticky row can define the bottom of the
        // visible answers. Probe the visible part of every intersecting row,
        // then reveal and hit-test the complete buttons below.
        let obscuresChoices = false;
        let middleChoiceHitsSend = false;
        const boundaryLabels = [];
        for (const c of choices) {
          const cr = c.getBoundingClientRect();
          const cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
          if (cy > 0 && cy < lowerEdge) {
            const hit = document.elementFromPoint(cx, cy);
            if (hit && bar.contains(hit)) {
              boundaryLabels.push(c.dataset.optionBtn);
              if (cy < br.top || cy >= br.bottom) middleChoiceHitsSend = true;
            }
          }
          if (cr.bottom <= br.top || cr.top >= br.bottom) continue;
          if (pos !== 'sticky' || Math.abs(br.bottom - lowerEdge) > 2) obscuresChoices = true;
          if (cr.top < br.top - 2) {
            const hit = document.elementFromPoint(cr.left + cr.width / 2, (cr.top + br.top) / 2);
            if (!c.contains(hit)) middleChoiceHitsSend = true;
          }
        }

        // Check if active sticky bar meets the real lower scroll edge with no option sliver peeking underneath
        const hasOptionBelowBar = items.some(el => el.getBoundingClientRect().bottom > br.bottom + 2);
        const isPinned = (pos === 'sticky' || pos === 'fixed') && hasOptionBelowBar;
        const activeBarGapToScrollEdgePx = isPinned ? Math.max(0, Math.round((lowerEdge - br.bottom) * 10) / 10) : 0;
        const activeBarSliverBelow = isPinned && activeBarGapToScrollEdgePx > 1;

        // Check containment before moving focus (which can scroll the card).
        const rootRect = root.getBoundingClientRect();
        let obscuresNextCard = br.bottom > rootRect.bottom + 2 || br.top < rootRect.top - 2;
        const nextCard = ${ctx.nextCardExpr ?? "null"};
        if (nextCard) {
          const nr = nextCard.getBoundingClientRect();
          if (Math.min(br.bottom, nr.bottom) - Math.max(br.top, nr.top) > 2 &&
              Math.min(br.right, nr.right) - Math.max(br.left, nr.left) > 2) {
            obscuresNextCard = true;
          }
        }
        let obscuresComposer = false;
        const composer = ${ctx.composerExpr ?? "null"};
        if (composer) {
          const cr = composer.getBoundingClientRect();
          if (Math.min(br.bottom, cr.bottom) - Math.max(br.top, cr.top) > 2 &&
              Math.min(br.right, cr.right) - Math.max(br.left, cr.left) > 2) {
            obscuresComposer = true;
          }
        }

        return {
          present: true,
          usesDataQuestionActions: bar.hasAttribute('data-question-actions'),
          position: pos,
          reachable,
          obscuresChoices,
          obscuresNextCard,
          obscuresComposer,
          activeBarGapToScrollEdgePx,
          activeBarSliverBelow,
          middleChoiceHitsSend,
          selectedCount: pressed,
          boundaryLabels,
          edgeNote: 'active-pos=' + pos + ' y=' + Math.round(br.top) + '..' + Math.round(br.bottom) + ' edge=' + Math.round(lowerEdge) + ' gap=' + activeBarGapToScrollEdgePx,
        };
      })()`)
      details.push(topCheck.edgeNote, "Choices at scroll boundary: " + topCheck.boundaryLabels.join(", "))
      const saveState = async (state: string) =>
        saveShot(ctx.shotPath.replace(/\.png$/, "-" + state + ".png"), await capturePng(page))
      await saveState("selected-top")

      // Focus in reading order without pre-scrolling. Even an option that
      // started directly under Send must become independently tappable.
      for (const label of spec.labels.slice(1, -1)) {
        const choice = btnExpr(label)
        await page.eval(`(${choice}).focus()`)
        await waitSettled(page)
        const ownsCenter = await page.eval<boolean>(`(() => {
          const c = ${choice}, r = c.getBoundingClientRect();
          const bar = (${rootExpr}).querySelector(${json(actionSel)});
          return document.activeElement === c && c.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
            && r.bottom <= bar.getBoundingClientRect().top + 1;
        })()`)
        if (!ownsCenter) {
          topCheck.middleChoiceHitsSend = true
          details.push("Covered focus: " + label)
          continue // Never dispatch a tap to a covered coordinate.
        }
        if (!middle.includes(label) && !topCheck.boundaryLabels.includes(label)) continue
        await saveState("focus-" + label.replaceAll(" ", "-"))
        for (const selected of [true, false]) {
          await tapElement(page, choice, { scrollCenter: false })
          await page.waitFor(`(${choice})?.getAttribute("aria-pressed") === "${selected}" &&
            (${btnExpr(firstLabel)})?.getAttribute("aria-pressed") === "true"`, "middle toggle " + label)
        }
      }

      // Scroll to bottom choice, tap it, and check Send reachability WITHOUT auto-centering Send!
      await page.eval(`(${btnExpr(lastLabel)}).scrollIntoView({ block: 'center', behavior: 'instant' })`)
      await waitSettled(page)
      await tapElement(page, btnExpr(lastLabel), { scrollCenter: false })

      const botCheck = await page.eval<{ reachable: boolean; obscuresChoices: boolean; selectedCount: number }>(`(() => {
        const root = ${rootExpr};
        const bar = root.querySelector(${json(actionSel)});
        const send = root.querySelector(${json(sendSel)});
        const pressed = root.querySelectorAll('[data-option-btn][aria-pressed="true"]').length;
        if (!bar || !send) return { reachable: false, obscuresChoices: false, selectedCount: pressed };
        const br = bar.getBoundingClientRect();
        const sr = send.getBoundingClientRect();
        const inView = sr.width > 0 && sr.height > 0 && sr.top >= 0 && sr.bottom <= innerHeight + 1;
        const hit = inView ? document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2) : null;
        const count = bar.querySelector('[role=status]');
        const reachable = !send.disabled && count?.textContent === pressed + ' selected' &&
          count.getClientRects().length > 0 && inView && !!hit && (hit === send || send.contains(hit));
        const lastBtn = ${btnExpr(lastLabel)};
        const lr = lastBtn.getBoundingClientRect();
        const obscuresChoices = Math.min(br.bottom, lr.bottom) - Math.max(br.top, lr.top) > 2 &&
          Math.min(br.right, lr.right) - Math.max(br.left, lr.left) > 2;
        return { reachable, obscuresChoices, selectedCount: pressed };
      })()`)

      await saveState("selected-bottom")

      // Open custom reply if collapsed, focus textarea, simulate virtual keyboard, and verify sticky release
      let releasedOnTyping = true
      let textareaVisibleWithKeyboard = true
      if (ctx.width < 600 && page.setFakeVisualViewport) {
        simulatedKeyboard = true
        await page.eval(`(() => {
          const root = ${rootExpr};
          const details = root.querySelector('details.gask-custom');
          if (details && !details.open) details.open = true;
          const ta = root.querySelector('textarea');
          if (ta) {
            ta.scrollIntoView({ block: 'center', behavior: 'instant' });
            ta.focus();
          }
        })()`)
        await page.setFakeVisualViewport(420)
        // Chat resizes its pane and reveals the active answer in scheduled
        // layout passes. Observe that work without scrolling on its behalf.
        if (ctx.panel === "chat") {
          await page.waitFor(`(() => {
            const ta = (${rootExpr}).querySelector('textarea');
            const chat = ta?.closest('.chat')?.getBoundingClientRect();
            if (!chat || document.activeElement !== ta || visualViewport.height !== 420) return false;
            const r = ta.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.top >= Math.max(0, chat.top) - 1 &&
              r.bottom <= Math.min(420, chat.bottom) + 1;
          })()`, "focused chat reply inside the message pane above the simulated keyboard", 4000)
        }
        await waitSettled(page)
        const kbState = await page.eval<{ released: boolean; taVisible: boolean; note: string }>(`(() => {
          const root = ${rootExpr};
          const ta = root.querySelector('textarea');
          const bar = root.querySelector(${json(actionSel)});
          if (!ta || document.activeElement !== ta) return { released: false, taVisible: false, note: 'missing or unfocused textarea' };
          const tr = ta.getBoundingClientRect();
          const taVisible = tr.width > 0 && tr.height > 0 && tr.top >= -1 && tr.bottom <= 421;
          if (!bar?.getClientRects().length) {
            return { released: !root.querySelector('details.gask-custom[open]'), taVisible, note: 'bar hidden while typing' };
          }
          const pos = getComputedStyle(bar).position;
          const br = bar.getBoundingClientRect();
          const overlapsTa = Math.min(br.bottom, tr.bottom) - Math.max(br.top, tr.top) > 2 &&
            Math.min(br.right, tr.right) - Math.max(br.left, tr.left) > 2;
          const released = pos !== 'sticky' && !overlapsTa;
          return { released, taVisible, note: 'pos=' + pos + ' overlapsTa=' + overlapsTa };
        })()`)
        await saveState("keyboard")
        releasedOnTyping = kbState.released
        textareaVisibleWithKeyboard = kbState.taVisible
        details.push(`simulated-keyboard(420px): ${kbState.note}`)
        await page.setFakeVisualViewport(null)
        // Collapse the alternative before checking how the choices behave
        // without an editor open, including the actual chat delivery.
        await page.eval(`(() => {
          const root = ${rootExpr};
          root.querySelector('textarea')?.blur();
          const custom = root.querySelector('details.gask-custom');
          if (custom) custom.open = false;
        })()`)
        await waitSettled(page)
      }

      stickyActions = {
        present: topCheck.present,
        usesDataQuestionActions: topCheck.usesDataQuestionActions,
        position: topCheck.position,
        emptyBarObscuresChoices: emptyCheck.emptyBarObscuresChoices,
        emptyBarSliverBelowPx: emptyCheck.emptyBarSliverBelowPx,
        activeBarGapToScrollEdgePx: topCheck.activeBarGapToScrollEdgePx,
        activeBarSliverBelow: topCheck.activeBarSliverBelow,
        middleChoiceHitsSend: topCheck.middleChoiceHitsSend,
        reachableFromTop: topCheck.reachable,
        reachableFromBottom: botCheck.reachable,
        obscuresChoices: topCheck.obscuresChoices || botCheck.obscuresChoices,
        obscuresNextCard: topCheck.obscuresNextCard,
        obscuresComposer: topCheck.obscuresComposer,
        releasedOnTyping,
        textareaVisibleWithKeyboard,
        selectedCountAfterTop: topCheck.selectedCount,
        selectedCountAfterBottom: botCheck.selectedCount,
        details,
      }
      hitTesting.sendHitOk = topCheck.reachable && botCheck.reachable

      // Clean up picks so later checks start fresh
      await tapElement(page, btnExpr(firstLabel))
      await tapElement(page, btnExpr(lastLabel))
    }
  }

  const refPx = spec.baselineRef?.[ctx.width]
  const baseline = refPx !== undefined ? computeBaselineComparison(refPx, choiceGroupHeight, ctx.captureMode) : undefined

  return {
    engine: page.engine,
    width: ctx.width,
    height: ctx.height,
    panel: ctx.panel,
    caseId: spec.id,
    title: spec.title,
    renderedLayout: mid.renderedLayout,
    actualPanelWidth,
    optionsGroupWidth,
    choiceGroupHeight,
    samplesCollected: samples.length,
    rows,
    alignment,
    labelCoords: mid.labelCoords,
    detailCoords: mid.detailCoords,
    selectionShiftPx,
    selectedCount: mid.selectedCount,
    targetDimensions: {
      minWidth: mid.minTargetWidth,
      minHeight: mid.minTargetHeight,
      below44Count: mid.below44Count,
    },
    fontSizes: {
      minLabelPx: mid.minLabelPx,
      minDetailPx: mid.minDetailPx,
      minInputPx: mid.minInputPx,
    },
    overflow: {
      documentOverflowPx: mid.documentOverflowPx,
      cardOverflowPx: mid.cardOverflowPx,
      choiceOverflowCount: mid.choiceOverflowCount,
      clippedCount: mid.clippedCount,
    },
    hitTesting,
    prosConsSideBySide: mid.prosConsSideBySide,
    codeWhitespacePreserved: mid.codeWhitespacePreserved,
    inertHtmlSafe: mid.inertHtmlSafe,
    swatchesRendered: mid.swatchesRendered,
    recommendedDistinctFromSelected,
    tabOrderNatural: mid.tabOrderNatural,
    ...(stickyActions && { stickyActions }),
    ...(baseline && { baseline }),
    screenshotPath: ctx.shotPath,
    simulatedKeyboard,
    simulatedZoom: Boolean(ctx.simulatedZoom),
    physicalDevice: false,
  }
}

function makeGodMessage(id: string, spec: BenchmarkCase, at: number): Message {
  const text = spec.recommended
    ? `${spec.question}\nRecommended: ${spec.recommended}`
    : spec.question
  const offered = godChoices(text, { answers: spec.labels, options: spec.options, multi: spec.multi })
  assert.deepEqual(offered.answers, spec.labels, spec.id + ": God quick answers changed")
  assert.equal(!!offered.multi, spec.multi, spec.id + ": multi flag changed")
  assert.equal(questionLayout(offered.options ?? []), spec.expectedRenderedLayout, spec.id + ": filtered layout")
  return {
    id,
    project: project.id,
    from: "god",
    asks: true,
    at,
    text,
    answers: spec.labels,
    options: spec.options,
    multi: spec.multi,
  }
}

function makeQuestWithCase(id: string, qId: string, spec: BenchmarkCase, at: number): Quest {
  const part: QuestionPart = {
    text: spec.question,
    choices: spec.labels,
    options: spec.options,
    multi: spec.multi,
    ...(spec.recommended ? { recommended: spec.recommended } : {}),
  }
  return {
    ...byKey.question_choices!,
    id,
    state: "planning",
    questions: [{
      ...byKey.question_choices!.questions![0]!,
      id: qId,
      thread: "bench-" + qId,
      at,
      about: "other",
      kind: "asked",
      state: "open",
      parts: [part],
    }],
  }
}

function makePlanDraft(id: string, request: string, spec: BenchmarkCase, at: number): PlanDraft & { ownerContext: boolean } {
  const reply: PlanReply = {
    phase: "ideas",
    text: "Compare the layout options.",
    question: spec.question,
    multi: spec.multi,
    choices: spec.options.map(o => ({
      ...o,
      detail: o.detail ?? o.label,
      ...(spec.recommended === o.label ? { recommended: true } : {}),
    })),
  }
  return {
    id,
    by: owner.id,
    ownerContext: true,
    version: 1,
    updated: at,
    projects: [project.id],
    turns: [{ text: request, reply }],
  }
}

async function runEngine(
  engine: "chromium" | "webkit",
  browser: ChromiumBrowser | WebKitBrowser,
  outRoot: string,
  commit: string,
  captureMode: "before" | "after" | "assert",
) {
  let trackerHits = 0
  const tracker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      trackerHits++
      return new Response("unexpected")
    },
  })
  const trackerUrl = `http://127.0.0.1:${tracker.port}/adaptive-tracker`
  const cases = benchmarkCases(trackerUrl)
  const byId = new Map(cases.map(c => [c.id, c]))
  const measurements: CaseMeasurement[] = []
  const liveResizeSteps: LiveResizeStep[] = []
  const failures: AssertionFailure[] = []

  const engineDir = join(outRoot, commit, engine)
  mkdirSync(engineDir, { recursive: true })
  const shotPath = (width: number, panel: string, caseId: string) =>
    join(engineDir, String(width), panel, `${caseId}.png`)

  try {
    const app = await startIchor({
      entry: "deploy/adaptive-agent.ts",
      env: { ADAPTIVE_TRACKER: trackerUrl },
      docs: [
        { kind: "user", doc: owner },
        { kind: "project", doc: project },
        {
          kind: "quest",
          doc: {
            ...byKey.question_choices!,
            id: "example",
            questions: [{
              ...byKey.question_choices!.questions![0]!,
              id: "permission",
              kind: "approval",
              thread: "permission",
              parts: [{ text: "A permission is pending.", choices: ["Try again"] }],
            }],
          },
        },
      ],
      sessions: [{ token: "bench", user: owner.id, email: owner.email }],
    })

    try {
      const page = await browser.newPage()
      try {
        await page.setCookie("ichor", "bench", app.url)
        let navSeq = 0
        const open = async (hash: string) => {
          const url = `${app.url}/?bench=${++navSeq}${hash}`
          await page.navigate(url)
          await page.waitFor(`window.__phoneURL===${json(url)} && document.readyState!=='loading'`, hash, 18_000)
          await waitSettled(page)
        }

        const clearBenchMessages = () => {
          for (const m of app.ts.docs<Message>("message")) {
            if (m.id.startsWith("bench-")) app.ts.remove("message", m.id)
          }
        }
        const clearBenchQuests = () => {
          for (const q of app.ts.docs<Quest>("quest")) {
            if (q.id.startsWith("bench-")) app.ts.remove("quest", q.id)
          }
        }

        // Exercise the protected control alongside an ordinary selection, then
        // remove both fixtures before any solo or split measurements.
        {
          const spec = byId.get("inbox-samples-9")!
          const id = "bench-permission-neighbor"
          app.ts.seed("message", makeGodMessage(id, spec, Date.now()))
          await page.setViewport(360, 780, "dark", false, true)
          await open("#inbox")
          const approval = questionExpr("permission", '.ib-item[data-quest="example"] ')
          const ordinary = inboxExpr(id)
          await page.waitFor(`!!(${approval}) && !!(${ordinary})?.querySelector('[data-question-options]')`, "approval and ordinary question")
          const first = optionBtnExpr(ordinary, spec.labels[0]!)
          await tapElement(page, first)
          assert.ok(await page.eval(`(() => {
            const card = ${approval}
            return (${first}).getAttribute('aria-pressed') === 'true' &&
              card?.dataset.kind === 'approval' &&
              [...card.querySelectorAll('button')].some(b => b.textContent.includes('Try again') && b.getClientRects().length) &&
              !card.querySelector('textarea,[aria-pressed],.gask-choice,[data-question-options],[data-question-actions]')
          })()`), "permission must retain its dedicated controls after a neighboring selection")
          const perm = app.ts.get<Quest>("quest", "example")?.questions?.find(q => q.id === "permission")
          assert.equal(perm?.state, "open", "neighboring selection changed the protected approval")
          app.ts.remove("quest", "example")
          clearBenchMessages()
        }

        const measureInboxSingle = async (width: number, height: number, panel: string, caseIds: string[], opts: { simulatedZoom?: boolean } = {}) => {
          await page.setViewport(width, height, "dark", false, width < 600)
          for (const id of caseIds) {
            const spec = byId.get(id)!
            clearBenchMessages()
            const msgId = `bench-msg-${id}-${width}`
            clearBenchQuests()
            const quest = id === "long-labels"
            if (quest) app.ts.seed("quest", makeQuestWithCase("bench-long", msgId, spec, Date.now()))
            else app.ts.seed("message", makeGodMessage(msgId, spec, Date.now()))
            await open("#inbox")
            if (opts.simulatedZoom) {
              await page.eval(`document.documentElement.style.fontSize = '125%'`)
              await waitSettled(page)
            }
            const rootExpr = quest ? questionExpr(msgId, '.ib-list .ib-item[data-quest="bench-long"] ') : inboxExpr(msgId)
            await waitForInbox(page, `${panel}/${id}`, rootExpr)
            const m = await measureCase(page, rootExpr, spec, {
              width,
              height,
              panel,
              shotPath: shotPath(width, panel, opts.simulatedZoom ? `${id}-zoom` : id),
              captureMode,
              simulatedZoom: opts.simulatedZoom,
              testSelectionJump: spec.multi && !opts.simulatedZoom && (id === "inbox-samples-9" || id === "short-comparisons-8" || id === "recommendations-multi"),
              testStickyAndKeyboard: spec.multi && !opts.simulatedZoom && (id === "inbox-samples-9" || id === "short-comparisons-8") && width < 600,
            })
            measurements.push(m)
            failures.push(...evaluateCaseAssertions(m, spec))
          }
          clearBenchMessages()
          clearBenchQuests()
        }

        // 1. 360x780 phone touch — full case matrix on single-card Inbox (matches reviewed 360x780 Chrome check)
        await measureInboxSingle(360, 780, "inbox-single", [
          "inbox-samples-9",
          "plain-choices-6",
          "plain-choices-9",
          "short-comparisons-8",
          "choices-3",
          "choices-4",
          "choices-5",
          "choices-7",
          "swatches-6",
          "long-labels",
          "verbose-markdown",
          "inert-html",
          "code-whitespace",
          "partial-metadata",
          "recommendations-multi",
        ])

        // 2. 360px phone simulated text zoom (125%)
        await measureInboxSingle(360, 740, "inbox-zoom", ["inbox-samples-9", "long-labels"], { simulatedZoom: true })

        // 3. 360px phone — multiple Inbox cards (card boundary isolation)
        {
          clearBenchMessages()
          const s1 = byId.get("inbox-samples-9")!
          const s2 = byId.get("short-comparisons-8")!
          app.ts.seed("message", makeGodMessage("bench-multi-1", s1, Date.now() - 2000))
          app.ts.seed("message", makeGodMessage("bench-multi-2", s2, Date.now() - 1000))
          await page.setViewport(360, 740, "dark", false, true)
          await open("#inbox")
          const gallery = inboxExpr("bench-multi-1")
          const comparison = inboxExpr("bench-multi-2")
          await waitForInbox(page, "inbox-multi-360", gallery, comparison)
          const m = await measureCase(page, gallery, s1, {
            width: 360,
            height: 740,
            panel: "inbox-multi",
            shotPath: shotPath(360, "inbox-multi", "inbox-samples-9"),
            captureMode,
            testStickyAndKeyboard: true,
            nextCardExpr: comparison,
          })
          measurements.push(m)
          failures.push(...evaluateCaseAssertions(m, s1))
          clearBenchMessages()
        }

        // 4. 360px phone — God chat (sticky action clearance above composer + exact multi-select reply in tap order)
        {
          clearBenchMessages()
          const spec = byId.get("inbox-samples-9")!
          const msgId = "bench-chat-samples-9"
          app.ts.seed("message", makeGodMessage(msgId, spec, Date.now()))
          await page.setViewport(360, 740, "dark", false, true)
          await open("#w/lantern/chat")
          const rootExpr = questionExpr("god:" + msgId, ".gchat ")
          await page.waitFor(`!!(${rootExpr}) && !!(${rootExpr}).querySelector('[data-question-options]')`, "chat-360", 15_000)
          const m = await measureCase(page, rootExpr, spec, {
            width: 360,
            height: 740,
            panel: "chat",
            shotPath: shotPath(360, "chat", "inbox-samples-9"),
            captureMode,
            testStickyAndKeyboard: true,
            composerExpr: `document.querySelector('.gchat .write')`,
          })
          // Verify exact multi-select delivery in tap order when tapped last-then-first
          const lastLabel = spec.labels.at(-1)!
          const firstLabel = spec.labels[0]!
          await tapElement(page, optionBtnExpr(rootExpr, lastLabel))
          await tapElement(page, optionBtnExpr(rootExpr, firstLabel))
          await tapElement(page, `(${rootExpr}).querySelector('[aria-label="Send selected answers"]')`, { scrollCenter: captureMode === "before" })
          const expected = `${lastLabel}, ${firstLabel}`
          await eventually("chat multi reply", () =>
            app.ts.docs<Message>("message").some(msg => msg.from === "you" && msg.re?.message === msgId))
          const delivered = app.ts.docs<Message>("message").filter(msg => msg.from === "you" && msg.re?.message === msgId)
          m.exactSentPayload = delivered[0]?.text
          if (delivered.length !== 1 || delivered[0]?.text !== expected) {
            failures.push({
              scope: `${engine}/360px/chat/inbox-samples-9`,
              rule: "exact-reply",
              detail: `expected 1 reply ${json(expected)}, got ${delivered.length}: ${json(delivered.map(d => d.text))}`,
            })
          }
          measurements.push(m)
          failures.push(...evaluateCaseAssertions(m, spec))
          clearBenchMessages()
        }

        // 5. 390px phone touch — key baseline workloads
        await measureInboxSingle(390, 844, "inbox-single", [
          "inbox-samples-9",
          "plain-choices-6",
          "short-comparisons-8",
          "long-labels",
          "code-whitespace",
          "swatches-6",
        ])

        // 6. 768px tablet
        await measureInboxSingle(768, 1024, "inbox-single", [
          "inbox-samples-9",
          "short-comparisons-8",
          "plain-choices-6",
          "long-labels",
        ])

        // 7. 1440px desktop — full single-card Inbox (verifies 3x3 for 9 samples!)
        await measureInboxSingle(1440, 900, "inbox-full", [
          "inbox-samples-9",
          "short-comparisons-8",
          "plain-choices-6",
          "swatches-6",
          "long-labels",
          "code-whitespace",
        ])

        // 8. 1440px desktop — split 2-column Inbox cards
        {
          clearBenchMessages()
          const s1 = byId.get("inbox-samples-9")!
          const s2 = byId.get("short-comparisons-8")!
          app.ts.seed("message", makeGodMessage("bench-split-1", s1, Date.now() - 2000))
          app.ts.seed("message", makeGodMessage("bench-split-2", s2, Date.now() - 1000))
          await page.setViewport(1440, 900, "dark", false, false)
          await open("#inbox")
          const gallery = inboxExpr("bench-split-1")
          const comparison = inboxExpr("bench-split-2")
          await waitForInbox(page, "inbox-split-1440", gallery, comparison)
          const m1 = await measureCase(page, gallery, s1, {
            width: 1440,
            height: 900,
            panel: "inbox-split",
            shotPath: shotPath(1440, "inbox-split", "inbox-samples-9"),
            captureMode,
            testSelectionJump: true,
          })
          const m2 = await measureCase(page, comparison, s2, {
            width: 1440,
            height: 900,
            panel: "inbox-split",
            shotPath: shotPath(1440, "inbox-split", "short-comparisons-8"),
            captureMode,
            testStickyAndKeyboard: true,
            nextCardExpr: gallery,
          })
          measurements.push(m1, m2)
          failures.push(...evaluateCaseAssertions(m1, s1), ...evaluateCaseAssertions(m2, s2))
          clearBenchMessages()
        }

        // 9. 1440px desktop — split-pane God chat, Quest page, and Plan first sheet
        {
          clearBenchMessages()
          clearBenchQuests()
          const spec = byId.get("inbox-samples-9")!
          app.ts.seed("message", makeGodMessage("bench-chat-1440", spec, Date.now()))
          await page.setViewport(1440, 900, "dark", false, false)
          await open("#w/lantern/chat")
          const chatRoot = questionExpr("god:bench-chat-1440", ".gchat ")
          await page.waitFor(`!!(${chatRoot}) && !!(${chatRoot}).querySelector('[data-question-options]')`, "chat-split-1440", 15_000)
          const mChat = await measureCase(page, chatRoot, spec, {
            width: 1440,
            height: 900,
            panel: "chat-split",
            shotPath: shotPath(1440, "chat-split", "inbox-samples-9"),
            captureMode,
            testSelectionJump: true,
          })
          measurements.push(mChat)
          failures.push(...evaluateCaseAssertions(mChat, spec))
          clearBenchMessages()

          // Quest surface
          app.ts.seed("quest", makeQuestWithCase("bench-quest", "bench-q1", spec, Date.now()))
          await open("#w/lantern/quest/bench-quest")
          const questRoot = questionExpr("bench-q1")
          await page.waitFor(`!!(${questRoot}) && !!(${questRoot}).querySelector('[data-question-options]')`, "quest-1440", 15_000)
          const mQuest = await measureCase(page, questRoot, spec, {
            width: 1440,
            height: 900,
            panel: "quest",
            shotPath: shotPath(1440, "quest", "inbox-samples-9"),
            captureMode,
            testSelectionJump: true,
          })
          measurements.push(mQuest)
          failures.push(...evaluateCaseAssertions(mQuest, spec))
          clearBenchQuests()

          // Plan first surface
          const planId = "000000000000000000000171"
          const planReq = `Bench plan nine Inbox layouts (${planId})`
          app.ts.seedPrivate("planning", planId, makePlanDraft(planId, planReq, spec, Date.now()))
          await open("#w/lantern/chat")
          await tapElement(page, `document.querySelector('.gchat [data-plan-open=lantern]')`)
          await tapElement(page, `document.querySelector('.brainstorm details summary')`)
          await tapElement(page, `[...document.querySelectorAll('.brainstorm button')].find(b=>b.textContent.includes(${json(planReq)}) && b.getClientRects().length)`)
          const planRoot = `document.querySelector('.brainstorm .brain-round')`
          await page.waitFor(`!!(${planRoot}) && !!(${planRoot}).querySelector('[data-question-options]')`, "plan-1440", 15_000)
          const mPlan = await measureCase(page, planRoot, spec, {
            width: 1440,
            height: 900,
            panel: "plan",
            shotPath: shotPath(1440, "plan", "inbox-samples-9"),
            captureMode,
            testSelectionJump: true,
          })
          measurements.push(mPlan)
          failures.push(...evaluateCaseAssertions(mPlan, spec))
        }

        // 10. Live resize without reload: 1440 -> 768 -> 390 -> 360 -> 1440
        {
          clearBenchMessages()
          const spec = byId.get("inbox-samples-9")!
          app.ts.seed("message", makeGodMessage("bench-resize", spec, Date.now()))
          await page.setViewport(1440, 900, "dark", false, false)
          await open("#inbox")
          const rootExpr = inboxExpr("bench-resize")
          await waitForInbox(page, "live-resize", rootExpr)
          const picked = optionBtnExpr(rootExpr, spec.labels[0]!)
          await tapElement(page, picked)
          const resizePlan: [number, number, boolean][] = [
            [1440, 900, false],
            [768, 1024, false],
            [390, 844, true],
            [360, 740, true],
            [1440, 900, false],
          ]
          for (const [w, h, mobile] of resizePlan) {
            const viewportReady = `innerWidth === ${w} && innerHeight === ${h} &&
              visualViewport.width === ${w} && visualViewport.height === ${h}`
            if (engine === "webkit" && mobile) {
              // WPE can retain the previous visual viewport across mobile resizes.
              await page.setViewport(w, h, "dark", false, false)
              await page.waitFor(viewportReady, `fluid viewport ${w}x${h}`, 4000)
              await waitSettled(page)
            }
            await page.setViewport(w, h, "dark", false, mobile)
            if (engine === "webkit" && mobile) {
              await page.waitFor(viewportReady, `mobile viewport ${w}x${h}`, 4000)
            }
            await waitSettled(page)
            if (engine === "webkit" && w === 360) {
              const metrics = await page.eval<number[]>(`[
                innerWidth, innerHeight, visualViewport.width, visualViewport.height,
                document.documentElement.scrollWidth, document.documentElement.clientWidth
              ]`)
              console.log("WebKit live resize 390×844 → 360×740", JSON.stringify(metrics))
              if (JSON.stringify(metrics) !== JSON.stringify([w, h, w, h, w, w])) {
                failures.push({
                  scope: `${engine}/live-resize/${w}px`,
                  rule: "resize-viewport",
                  detail: `expected [360,740,360,740,360,360], got ${JSON.stringify(metrics)}`,
                })
              }
            }
            const s = await page.eval<RawSample>(buildSampleExpr(rootExpr, spec))
            if (s.selectedCount !== 1 || !await page.eval(`(${picked}).getAttribute('aria-pressed') === 'true'`)) {
              failures.push({
                scope: `${engine}/live-resize/${w}px`,
                rule: "resize-selection",
                detail: `expected only ${spec.labels[0]} to stay selected at ${w}x${h}`,
              })
            }
            const step: LiveResizeStep = {
              width: w,
              height: h,
              actualPanelWidth: s.actualPanelWidth,
              choiceGroupHeight: s.choiceGroupHeight,
              rows: groupRows(s.buttonRects),
              documentOverflowPx: s.documentOverflowPx,
            }
            liveResizeSteps.push(step)
            if (step.documentOverflowPx > 1) {
              failures.push({
                scope: `${engine}/live-resize/${w}px`,
                rule: "resize-overflow",
                detail: `overflow ${step.documentOverflowPx}px after live resize to ${w}x${h}`,
              })
            }
          }
          const finalStep = liveResizeSteps.at(-1)
          if (finalStep && JSON.stringify(finalStep.rows.rowDistribution) !== "[3,3,3]") {
            failures.push({
              scope: `${engine}/live-resize/1440px`,
              rule: "resize-wide-3x3",
              detail: `expected [3,3,3] after live resize back to 1440px, got ${JSON.stringify(finalStep.rows.rowDistribution)}`,
            })
          }
          clearBenchMessages()
        }

        // Verify zero tracker hits across all fixtures
        if (trackerHits > 0) {
          failures.push({ scope: `${engine}/safety`, rule: "tracker-hits", detail: `observed ${trackerHits} unexpected tracker requests` })
        }
      } finally {
        await page.close()
      }
    } finally {
      await app.close()
    }
  } finally {
    tracker.stop(true)
  }

  const engineReport = {
    commit,
    engine,
    captureMode,
    fixtureFingerprint: fixtureFingerprint(cases),
    environment: {
      simulatedKeyboard: true,
      simulatedZoom: true,
      physicalDevice: false,
      note: "Keyboard (visualViewport=420px) and text zoom (125%) are simulated in headless browsers, not measured on a physical device.",
    },
    trackerHits,
    measurements,
    liveResizeSteps,
    failures,
  }
  writeFileSync(join(engineDir, "measurements.json"), JSON.stringify(engineReport, null, 2))

  const lines: string[] = [
    `Adaptive Layout Benchmark [${engine}] commit=${commit} mode=${captureMode} fixtures=${engineReport.fixtureFingerprint}`,
    `[simulated keyboard/zoom; not a physical device]`,
    "",
  ]
  for (const m of measurements) {
    const baseNote = m.baseline ? ` | ${m.baseline.note}` : ""
    const shiftNote = m.selectionShiftPx > 0 ? ` | shift=${m.selectionShiftPx}px` : ""
    const stickyNote = m.stickyActions
      ? ` | sticky(top=${m.stickyActions.reachableFromTop},bot=${m.stickyActions.reachableFromBottom},emptyObs=${m.stickyActions.emptyBarObscuresChoices},edgeGap=${m.stickyActions.activeBarGapToScrollEdgePx}px,midSend=${m.stickyActions.middleChoiceHitsSend},kbRel=${m.stickyActions.releasedOnTyping})`
      : ""
    lines.push(
      `${m.width}px ${m.panel} ${m.caseId}: panel=${m.actualPanelWidth}px h=${m.choiceGroupHeight}px rows=${JSON.stringify(m.rows.rowDistribution)} ` +
      `align(lbl=${m.alignment.maxLabelXDrift},det=${m.alignment.maxDetailXDrift}) minTap=${m.targetDimensions.minHeight}px${shiftNote}${stickyNote}${baseNote}`,
    )
  }
  if (liveResizeSteps.length > 0) {
    lines.push("", "Live resize: " + liveResizeSteps.map(s => `${s.width}px->${JSON.stringify(s.rows.rowDistribution)}(h=${s.choiceGroupHeight})`).join(" -> "))
  }
  if (failures.length > 0) {
    lines.push("", `Failures (${failures.length}):`)
    for (const f of failures) lines.push(`  - [${f.scope}] ${f.rule}: ${f.detail}`)
  } else {
    lines.push("", "All assertions passed.")
  }
  const summaryText = lines.join("\n") + "\n"
  writeFileSync(join(engineDir, "summary.txt"), summaryText)
  console.log(summaryText)

  return engineReport
}

// --- CLI entrypoint ---

if (import.meta.main) {
  if (process.argv.includes("--self-test")) {
    runSelfTest()
    process.exit(0)
  }

  const engIdx = process.argv.indexOf("--engines")
  const engines = (engIdx < 0 ? ["chromium", "webkit"] : (process.argv[engIdx + 1] ?? "").split(",").filter(Boolean)) as Array<"chromium" | "webkit">
  assert.ok(engines.length > 0 && engines.every(e => e === "chromium" || e === "webkit"), "Unsupported --engines value")
  const required = process.argv.includes("--require-browser")
  const captureArg = process.argv.find(a => a.startsWith("--capture="))
  const captureMode: "before" | "after" | "assert" =
    captureArg === "--capture=before" ? "before"
      : captureArg === "--capture=after" ? "after"
        : "assert"
  assert.ok(!captureArg || captureMode !== "assert", `Invalid capture flag: ${captureArg}`)

  const outRoot = process.env.ICHOR_ADAPTIVE_SHOTS ?? join(process.env.HOME!, "ichor/shots/adaptive-layout")
  const commit = gitCommitShort()

  await withPhoneLifecycle(async life => {
    const reports: Awaited<ReturnType<typeof runEngine>>[] = []
    for (const engine of engines) {
      const bin = engine === "webkit" ? findWebKit().bin : findChromium()
      if (!bin) {
        if (required) throw Error("Required engine unavailable: " + engine)
        console.log("Skipping unavailable engine", engine)
        continue
      }
      const browser = engine === "webkit"
        ? await WebKitBrowser.launch(bin, life)
        : await ChromiumBrowser.launch(bin, life.temp(), life)
      try {
        reports.push(await runEngine(engine, browser, outRoot, commit, captureMode))
      } finally {
        await browser.close()
      }
    }

    const commitDir = join(outRoot, commit)
    mkdirSync(commitDir, { recursive: true })
    const combinedPath = join(commitDir, "report.json")
    writeFileSync(combinedPath, JSON.stringify({
      commit,
      captureMode,
      generatedAt: new Date().toISOString(),
      reports,
    }, null, 2))
    console.log(`Saved benchmark report: ${combinedPath}`)

    const allFailures = reports.flatMap(r => r.failures)
    if (captureMode !== "before" && allFailures.length > 0) {
      const first = allFailures[0]!
      throw Error(`Adaptive layout benchmark recorded ${allFailures.length} failure(s): [${first.scope}] ${first.rule}: ${first.detail}; see ${combinedPath}`)
    }
  })
}
