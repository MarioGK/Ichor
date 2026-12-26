/**
 * Browser-independent check for the phone runner's first-page weight measurement, budget boundaries,
 * and successful/failing CLI reports (exact integer raw/gzip bytes, baselines, effective limits, +10% allowance).
 */
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const {
  budgetLimits,
  budgetSummary,
  checkBudget,
  formatPhoneReport,
  loadBudget,
  measureFirstPageWeight,
} = await import("../phone.ts")

// Fail immediately on older code that does not expose the exact-byte report helpers.
need(typeof budgetLimits === "function", "deploy/phone.ts must export budgetLimits")
need(typeof budgetSummary === "function", "deploy/phone.ts must export budgetSummary")
need(typeof formatPhoneReport === "function", "deploy/phone.ts must export formatPhoneReport")

// --- 1. Distinct synthetic values: passing full run and passing single-page run ---

const distinctSpec = { rawBytes: 987654, gzipBytes: 234567, maxIncreasePct: 10 }
const distinctLimits = budgetLimits(distinctSpec)
need(
  distinctLimits.rawBytes === 1086419 && distinctLimits.gzipBytes === 258023,
  `Unexpected distinct limits: ${JSON.stringify(distinctLimits)}`,
)

const distinctMeasured = { rawBytes: 1012345, gzipBytes: 245678 }
need(
  checkBudget(distinctMeasured, distinctSpec).length === 0,
  "Within-budget distinct values must produce 0 faults",
)

const distinctSummary = budgetSummary(distinctMeasured, distinctSpec)
need(
  distinctSummary.rawBytes === 1012345 &&
    distinctSummary.gzipBytes === 245678 &&
    distinctSummary.baselineRaw === 987654 &&
    distinctSummary.baselineGzip === 234567 &&
    distinctSummary.limitRaw === 1086419 &&
    distinctSummary.limitGzip === 258023 &&
    distinctSummary.maxIncreasePct === 10,
  `Unexpected budgetSummary: ${JSON.stringify(distinctSummary)}`,
)

const fullPass = formatPhoneReport({
  faults: [],
  sheetPath: "/tmp/phone-sheet.png",
  sheetBytes: 1048576,
  webkitRan: true,
  webkitNote: "WebKit found",
  budget: distinctSummary,
  pagesChecked: 42,
  elapsedMs: 12340,
})
need(fullPass.exitCode === 0 && fullPass.stderr.length === 0, `Full passing report must exit 0 with empty stderr: ${JSON.stringify(fullPass)}`)
const fullPassOut = fullPass.stdout.join("\n")
need(
  fullPassOut.includes("Phone check (12.3s): 42 page audits across Chromium + WebKit, first-page weight 239.9 KB gz / 988.6 KB raw (baseline 229.1 KB gz / 964.5 KB raw, limit +10%)."),
  `Full passing report must keep rounded KB summary with both baselines and allowance, got:\n${fullPassOut}`,
)
need(
  fullPassOut.includes("First-page weight (allowance +10%):"),
  `Full passing report must print allowance header, got:\n${fullPassOut}`,
)
need(
  fullPassOut.includes("  gzip: 245678 B (239.9 KB), baseline 234567 B (229.1 KB), limit 258023 B (252.0 KB)"),
  `Full passing report must print exact gzip bytes, baseline, and limit, got:\n${fullPassOut}`,
)
need(
  fullPassOut.includes("  raw: 1012345 B (988.6 KB), baseline 987654 B (964.5 KB), limit 1086419 B (1061.0 KB)"),
  `Full passing report must print exact raw bytes, baseline, and limit, got:\n${fullPassOut}`,
)
need(fullPassOut.includes("Phone sheet: /tmp/phone-sheet.png (1.00 MB)"), `Full passing report must preserve sheet line, got:\n${fullPassOut}`)
need(fullPassOut.includes("All phone checks passed."), `Full passing report must preserve pass confirmation, got:\n${fullPassOut}`)

const singlePagePass = formatPhoneReport({
  faults: [],
  webkitRan: false,
  webkitNote: "WebKit skipped: one page only; the whole check runs it.",
  budget: distinctSummary,
  pagesChecked: 2,
  elapsedMs: 5400,
})
need(singlePagePass.exitCode === 0 && singlePagePass.stderr.length === 0, "Single-page passing report must exit 0")
const singlePageOut = singlePagePass.stdout.join("\n")
need(
  singlePageOut.includes("Phone check (5.4s): 2 page audits across Chromium, first-page weight 239.9 KB gz / 988.6 KB raw") &&
    !singlePageOut.includes("Chromium + WebKit") &&
    !singlePageOut.includes("Phone sheet:"),
  `Single-page report must preserve single-page summary without sheet, got:\n${singlePageOut}`,
)
need(
  singlePageOut.includes("  gzip: 245678 B (239.9 KB), baseline 234567 B (229.1 KB), limit 258023 B (252.0 KB)") &&
    singlePageOut.includes("  raw: 1012345 B (988.6 KB), baseline 987654 B (964.5 KB), limit 1086419 B (1061.0 KB)"),
  `Single-page report must include exact raw and gzip lines, got:\n${singlePageOut}`,
)

// --- 2. Independent raw and gzip boundary checks (exact limit vs +1 byte excess) ---

const baselineSpec = { rawBytes: 1259877, gzipBytes: 350136, maxIncreasePct: 10 }
const baselineLimits = budgetLimits(baselineSpec)
need(
  baselineLimits.rawBytes === 1385864 && baselineLimits.gzipBytes === 385149,
  `Baseline 1259877 raw / 350136 gzip at +10% must give limits 1385864 raw / 385149 gzip, got ${JSON.stringify(baselineLimits)}`,
)

// Exact limit on both metrics passes.
const exactBoundary = { rawBytes: 1385864, gzipBytes: 385149 }
const exactFaults = checkBudget(exactBoundary, baselineSpec)
need(exactFaults.length === 0, `Exact limits must pass with 0 faults, got ${JSON.stringify(exactFaults)}`)
const exactReport = formatPhoneReport({
  faults: exactFaults,
  webkitRan: true,
  webkitNote: "WebKit found",
  budget: budgetSummary(exactBoundary, baselineSpec),
  pagesChecked: 10,
  elapsedMs: 3000,
})
need(exactReport.exitCode === 0 && exactReport.stderr.length === 0, "Exact boundary report must pass")
const exactOut = exactReport.stdout.join("\n")
need(
  exactOut.includes("  gzip: 385149 B (376.1 KB), baseline 350136 B (341.9 KB), limit 385149 B (376.1 KB)") &&
    exactOut.includes("  raw: 1385864 B (1353.4 KB), baseline 1259877 B (1230.3 KB), limit 1385864 B (1353.4 KB)"),
  `Exact boundary report must print both exact limits, got:\n${exactOut}`,
)

// Raw +1 byte only fails raw and leaves gzip passing.
const rawOverOne = { rawBytes: 1385865, gzipBytes: 385149 }
const rawOverFaults = checkBudget(rawOverOne, baselineSpec)
need(rawOverFaults.length === 1, `1-byte raw excess must produce 1 fault, got ${JSON.stringify(rawOverFaults)}`)
const [rawFault] = rawOverFaults
need(
  rawFault !== undefined &&
    rawFault.engine === "budget" &&
    rawFault.page === "/" &&
    rawFault.context === "first-page weight" &&
    rawFault.kind === "budget" &&
    rawFault.detail === "first-page raw weight 1385865 B is +10.0% over baseline 1259877 B (limit 1385864 B, +10%)",
  `Unexpected 1-byte raw excess fault: ${JSON.stringify(rawFault)}`,
)
const rawOverReport = formatPhoneReport({
  faults: rawOverFaults,
  webkitRan: false,
  webkitNote: "WebKit skipped: one page only; the whole check runs it.",
  budget: budgetSummary(rawOverOne, baselineSpec),
  pagesChecked: 2,
  elapsedMs: 5400,
})
need(rawOverReport.exitCode === 1, "1-byte raw excess report must exit 1")
const rawOverOut = rawOverReport.stdout.join("\n")
const rawOverErr = rawOverReport.stderr.join("\n")
need(!rawOverOut.includes("All phone checks passed."), "Failing report must not claim all checks passed")
need(
  rawOverOut.includes("  gzip: 385149 B (376.1 KB), baseline 350136 B (341.9 KB), limit 385149 B (376.1 KB)") &&
    rawOverOut.includes("  raw: 1385865 B (1353.4 KB), baseline 1259877 B (1230.3 KB), limit 1385864 B (1353.4 KB)"),
  `Failing raw report must print exact raw and gzip bytes and limits, got:\n${rawOverOut}`,
)
need(
  rawOverErr.includes("Found 1 phone fault(s):") &&
    rawOverErr.includes("[budget] / (first-page weight) [budget]: first-page raw weight 1385865 B is +10.0% over baseline 1259877 B (limit 1385864 B, +10%)"),
  `Failing raw report stderr mismatch:\n${rawOverErr}`,
)

// Gzip +1 byte only fails gzip and leaves raw passing.
const gzipOverOne = { rawBytes: 1385864, gzipBytes: 385150 }
const gzipOverFaults = checkBudget(gzipOverOne, baselineSpec)
need(gzipOverFaults.length === 1, `1-byte gzip excess must produce 1 fault, got ${JSON.stringify(gzipOverFaults)}`)
const [gzipFault] = gzipOverFaults
need(
  gzipFault !== undefined &&
    gzipFault.engine === "budget" &&
    gzipFault.kind === "budget" &&
    gzipFault.detail === "first-page gzip weight 385150 B is +10.0% over baseline 350136 B (limit 385149 B, +10%)",
  `Unexpected 1-byte gzip excess fault: ${JSON.stringify(gzipFault)}`,
)
const gzipOverReport = formatPhoneReport({
  faults: gzipOverFaults,
  webkitRan: true,
  webkitNote: "WebKit found",
  budget: budgetSummary(gzipOverOne, baselineSpec),
  pagesChecked: 10,
  elapsedMs: 4100,
})
need(gzipOverReport.exitCode === 1, "1-byte gzip excess report must exit 1")
const gzipOverOut = gzipOverReport.stdout.join("\n")
const gzipOverErr = gzipOverReport.stderr.join("\n")
need(
  gzipOverOut.includes("  gzip: 385150 B (376.1 KB), baseline 350136 B (341.9 KB), limit 385149 B (376.1 KB)") &&
    gzipOverOut.includes("  raw: 1385864 B (1353.4 KB), baseline 1259877 B (1230.3 KB), limit 1385864 B (1353.4 KB)"),
  `Failing gzip report must print exact raw and gzip bytes and limits, got:\n${gzipOverOut}`,
)
need(
  gzipOverErr.includes("Found 1 phone fault(s):") &&
    gzipOverErr.includes("[budget] / (first-page weight) [budget]: first-page gzip weight 385150 B is +10.0% over baseline 350136 B (limit 385149 B, +10%)"),
  `Failing gzip report stderr mismatch:\n${gzipOverErr}`,
)

// Both metrics +1 byte over produce two independent budget faults.
const bothOverOne = { rawBytes: 1385865, gzipBytes: 385150 }
const bothOverFaults = checkBudget(bothOverOne, baselineSpec)
need(bothOverFaults.length === 2, `1-byte excess on both metrics must produce 2 faults, got ${JSON.stringify(bothOverFaults)}`)
const bothOverReport = formatPhoneReport({
  faults: bothOverFaults,
  webkitRan: true,
  webkitNote: "WebKit found",
  budget: budgetSummary(bothOverOne, baselineSpec),
  pagesChecked: 10,
  elapsedMs: 4100,
})
const bothOverErr = bothOverReport.stderr.join("\n")
need(
  bothOverReport.exitCode === 1 &&
    bothOverErr.includes("Found 2 phone fault(s):") &&
    bothOverErr.includes("first-page gzip weight 385150 B") &&
    bothOverErr.includes("first-page raw weight 1385865 B"),
  `Both-over report must list both faults, got:\n${bothOverErr}`,
)

// Independent boundary checks on the distinct synthetic values as well.
need(checkBudget({ rawBytes: 1086419, gzipBytes: 258023 }, distinctSpec).length === 0, "Distinct exact limits must pass")
const distinctRawOver = checkBudget({ rawBytes: 1086420, gzipBytes: 258023 }, distinctSpec)
need(
  distinctRawOver.length === 1 &&
    distinctRawOver[0]!.detail.includes("1086420 B") &&
    distinctRawOver[0]!.detail.includes("987654 B") &&
    distinctRawOver[0]!.detail.includes("limit 1086419 B, +10%"),
  `Distinct raw +1 byte fault mismatch: ${JSON.stringify(distinctRawOver)}`,
)
const distinctGzipOver = checkBudget({ rawBytes: 1086419, gzipBytes: 258024 }, distinctSpec)
need(
  distinctGzipOver.length === 1 &&
    distinctGzipOver[0]!.detail.includes("258024 B") &&
    distinctGzipOver[0]!.detail.includes("234567 B") &&
    distinctGzipOver[0]!.detail.includes("limit 258023 B, +10%"),
  `Distinct gzip +1 byte fault mismatch: ${JSON.stringify(distinctGzipOver)}`,
)

// Non-budget fault still prints the full weight report on stdout and preserves fault formatting on stderr.
const nonBudgetReport = formatPhoneReport({
  faults: [
    {
      engine: "chromium",
      page: "workspace-chat",
      context: "much owner 360x640 dark",
      kind: "overflow",
      detail: "main scrollWidth=370 > clientWidth=360",
    },
  ],
  webkitRan: true,
  webkitNote: "WebKit found",
  budget: distinctSummary,
  pagesChecked: 12,
  elapsedMs: 2500,
})
need(
  nonBudgetReport.exitCode === 1 &&
    nonBudgetReport.stdout.join("\n").includes("  raw: 1012345 B (988.6 KB), baseline 987654 B (964.5 KB), limit 1086419 B (1061.0 KB)") &&
    nonBudgetReport.stderr.join("\n").includes("[chromium] workspace-chat (much owner 360x640 dark) [overflow]: main scrollWidth=370 > clientWidth=360"),
  `Non-budget failing report mismatch: ${JSON.stringify(nonBudgetReport)}`,
)

// --- 3. Checked-in budget file remains valid with a 10% allowance and consistent integer limits ---

const checkedIn = loadBudget()
need(
  Number.isInteger(checkedIn.rawBytes) &&
    checkedIn.rawBytes > 0 &&
    Number.isInteger(checkedIn.gzipBytes) &&
    checkedIn.gzipBytes > 0 &&
    checkedIn.maxIncreasePct === 10,
  `Checked-in phone-budget.json must have positive integer byte baselines and 10% allowance, got ${JSON.stringify(checkedIn)}`,
)
const checkedInLimits = budgetLimits(checkedIn)
need(checkBudget(checkedInLimits, checkedIn).length === 0, "Checked-in budget limits must pass checkBudget")
need(
  checkBudget({ rawBytes: checkedInLimits.rawBytes + 1, gzipBytes: checkedInLimits.gzipBytes }, checkedIn).length === 1,
  "Checked-in raw limit + 1 byte must fail checkBudget",
)
need(
  checkBudget({ rawBytes: checkedInLimits.rawBytes, gzipBytes: checkedInLimits.gzipBytes + 1 }, checkedIn).length === 1,
  "Checked-in gzip limit + 1 byte must fail checkBudget",
)

// --- 4. measureFirstPageWeight counts HTML + direct script/stylesheet/icon with per-resource gzip ---

const enc = new TextEncoder()
const shared = "ichor-first-page-weight-".repeat(80)
const htmlText = `<!doctype html><html><head><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/app.css"></head><body><script type="module" src="/app.js"></script></body></html>`
const jsText = `/* ${shared} */\nexport const loadLater = () => import("/lazy.js")\n`
const cssText = `/* ${shared} */\nbody { background: #000; color: #fff; }\n`
const iconText = `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${shared} --><path d="M0 0h8v8H0z"/></svg>`
const lazyText = `/* ${shared} lazy chunk must not count on first page */ export const lazy = 1\n`

const resources: Record<string, { text: string; bytes: Uint8Array<ArrayBuffer>; type: string }> = {
  "/": { text: htmlText, bytes: enc.encode(htmlText), type: "text/html; charset=utf-8" },
  "/icon.svg": { text: iconText, bytes: enc.encode(iconText), type: "image/svg+xml" },
  "/app.css": { text: cssText, bytes: enc.encode(cssText), type: "text/css; charset=utf-8" },
  "/app.js": { text: jsText, bytes: enc.encode(jsText), type: "text/javascript; charset=utf-8" },
  "/lazy.js": { text: lazyText, bytes: enc.encode(lazyText), type: "text/javascript; charset=utf-8" },
}

const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: freePort(),
  fetch(req) {
    const pathname = new URL(req.url).pathname
    const item = resources[pathname]
    if (!item) return new Response("not found", { status: 404 })
    return new Response(item.text, { headers: { "content-type": item.type } })
  },
})

try {
  const measured = await measureFirstPageWeight(`http://127.0.0.1:${srv.port}`)
  const directPaths = ["/", "/icon.svg", "/app.css", "/app.js"] as const
  const expectedRaw = directPaths.reduce((sum, p) => sum + resources[p]!.bytes.byteLength, 0)
  const expectedGzip = directPaths.reduce((sum, p) => sum + Bun.gzipSync(resources[p]!.bytes).byteLength, 0)
  const combined = new Uint8Array(expectedRaw)
  let offset = 0
  for (const p of directPaths) {
    const chunk = resources[p]!.bytes
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  const combinedGzip = Bun.gzipSync(combined).byteLength

  need(
    measured.files.length === directPaths.length &&
      directPaths.every(p => measured.files.includes(p)) &&
      !measured.files.includes("/lazy.js"),
    `measureFirstPageWeight must include only HTML, direct script, stylesheet, and icon, got ${JSON.stringify(measured.files)}`,
  )
  need(
    measured.rawBytes === expectedRaw,
    `measureFirstPageWeight rawBytes mismatch: expected ${expectedRaw}, got ${measured.rawBytes}`,
  )
  need(
    measured.gzipBytes === expectedGzip && expectedGzip > combinedGzip,
    `measureFirstPageWeight must sum per-resource gzip (${expectedGzip} B > combined ${combinedGzip} B), got ${measured.gzipBytes} B`,
  )

  const measuredSpec = { rawBytes: expectedRaw, gzipBytes: expectedGzip, maxIncreasePct: 10 }
  const measuredLimits = budgetLimits(measuredSpec)
  const measuredReport = formatPhoneReport({
    faults: checkBudget(measured, measuredSpec),
    webkitRan: false,
    webkitNote: "WebKit skipped: one page only; the whole check runs it.",
    budget: budgetSummary(measured, measuredSpec),
    pagesChecked: 2,
    elapsedMs: 1200,
  })
  const measuredOut = measuredReport.stdout.join("\n")
  need(
    measuredReport.exitCode === 0 &&
      measuredOut.includes(`  gzip: ${expectedGzip} B`) &&
      measuredOut.includes(`limit ${measuredLimits.gzipBytes} B`) &&
      measuredOut.includes(`  raw: ${expectedRaw} B`) &&
      measuredOut.includes(`limit ${measuredLimits.rawBytes} B`),
    `Measured report must print exact measured bytes and limits, got:\n${measuredOut}`,
  )
} finally {
  srv.stop(true)
}

console.log(
  `phone-weight-report passed (exact integer bytes, independent +1 B raw/gzip boundaries, limits 1385864 raw / 385149 gzip at +10%, per-resource gzip measurement).`,
)
