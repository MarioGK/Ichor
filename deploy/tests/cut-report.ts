/**
 * Fast offline tests for deploy/cut-report.ts and the checked-in Q82 section of docs/cut-a-wish.md:
 * - Checked-in docs/cut-a-wish.md records the Angel's failed HTTP 429 monthly spending-limit attempt
 *   at revision 4a96ecb8 separately, documents both Angel commands, and keeps both historical baselines
 * - Complete 4-wish summary fills every comparison cell, derives all counts/totals/percentages/statuses
 *   directly from the records (ignoring stale eval fields), preserves both baselines and the failed-attempt
 *   record, excludes wish text/replies/titles/raw answers/private paths, and is byte-for-byte idempotent
 * - Missed-target summary publishes honestly and exposes every missed target (including cross-wish
 *   unnecessary dependency sums > 2 and < 80% <= 10 files)
 * - Incomplete, invalid, or unavailable summaries (empty cuts, missing/invalid estimates, incomplete
 *   afterCheck assessments, negative missing counts, HTTP 429/error summaries, wrong wish/run counts)
 *   fail non-zero without modifying the report file
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = resolve(import.meta.dir, "../..")
const script = join(root, "deploy", "cut-report.ts")
const realDocPath = join(root, "docs", "cut-a-wish.md")
const realDoc = readFileSync(realDocPath, "utf8")
const tmp = mkdtempSync("/tmp/ichor-cut-report-test-")

type QuestFixture = {
  order: number
  n: number
  title: string
  after: number[]
  parts: number
  filesCount: number
  files: string[]
  afterCheck: { afterOrder: number; needed: boolean; why: string }[]
}

type RecordFixture = {
  n: number
  run: number
  rawFile: string
  durationMs?: number
  estimateDurationMs?: number
  skillRead: boolean
  skillReadFirst: boolean
  campaignName?: string
  replyLines: number
  replyText: string
  wishText?: string
  quests: QuestFixture[]
  missingCount?: number
  missingDemands: string[]
  duplicateDemands: string[]
  eval?: Record<string, unknown>
  error?: string
  cutCalls?: number
  estimateAttempts?: number
  estimateModel?: string
  cut?: Record<string, unknown>
  estimate?: Record<string, unknown> | null
}

type SummaryFixture = {
  srcDir: string
  rev: string
  godModel: string
  leaderModel: string
  runs: number
  rawDir: string
  rawAnswers?: string
  error?: string
  records: RecordFixture[]
}

function makeFiles(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `src/canary-${prefix}-${i + 1}.ts`)
}

function makeQuest(
  order: number,
  n: number,
  parts: number,
  fileCount: number,
  after: number[] = [],
  afterCheck: { afterOrder: number; needed: boolean; why: string }[] = [],
): QuestFixture {
  return {
    order,
    n,
    title: `CANARY_QUEST_TITLE_${n}_${order}`,
    after,
    parts,
    filesCount: fileCount,
    files: makeFiles(`q${n}-${order}`, fileCount),
    afterCheck,
  }
}

function makePassingSummary(): SummaryFixture {
  // Uses non-1-based stored quest numbers (101..) to verify n -> order dependency mapping,
  // embeds canary private text in every non-published field, and puts stale wrong eval numbers
  // to prove every count/total/percentage/status is derived from the records themselves.
  const staleEval = {
    isCampaign: false,
    skillReadFirst: false,
    partsOk: false,
    maxParts: 99,
    filesMaxOk: false,
    maxFiles: 99,
    questsLe10Files: 0,
    totalQuests: 99,
    noMissing: true,
    missingCount: 0,
    duplicateCount: 0,
    hasStartable: false,
    afterAllNeeded: false,
    unneededAfter: [{ order: 2, afterOrder: 1, why: "CANARY_STALE_EVAL_WHY" }],
    replyTwoLines: false,
    replyLines: 9,
    allTargetsMet: false,
  }

  return {
    srcDir: "/home/private-owner/CANARY_PRIVATE_SRC_DIR",
    rev: "b7c8d9e0",
    godModel: "claudeAgent/claude-opus-5-6:medium",
    leaderModel: "claudeAgent/claude-opus-5-6:high",
    runs: 1,
    rawDir: "/home/private-owner/.cache/CANARY_PRIVATE_RAW_DIR",
    rawAnswers: "CANARY_RAW_ANSWERS_PAYLOAD",
    records: [
      // Deliberately out of order (Q35, Q4, Q20, Q17) to verify deterministic Q4, Q17, Q20, Q35 ordering.
      {
        n: 35,
        run: 1,
        rawFile: "/home/private-owner/.cache/CANARY_PRIVATE_RAW_DIR/q35-r1.json",
        durationMs: 42_000,
        estimateDurationMs: 18_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "CANARY_CAMPAIGN_TITLE_Q35",
        replyLines: 2,
        replyText: "CANARY_REPLY_Q35_LINE_1\nCANARY_REPLY_Q35_LINE_2",
        wishText: "CANARY_WISH_TEXT_Q35",
        quests: [
          makeQuest(1, 301, 2, 8),
          makeQuest(2, 302, 3, 14, [301], [{ afterOrder: 1, needed: true, why: "CANARY_AFTER_WHY_35_2" }]),
          makeQuest(3, 303, 2, 9, [301], [{ afterOrder: 1, needed: false, why: "CANARY_AFTER_WHY_35_3" }]),
          makeQuest(4, 304, 1, 7),
        ],
        missingCount: 0,
        missingDemands: [],
        duplicateDemands: ["CANARY_DUPLICATE_DEMAND_Q35"],
        eval: staleEval,
      },
      {
        n: 4,
        run: 1,
        rawFile: "/home/private-owner/.cache/CANARY_PRIVATE_RAW_DIR/q04-r1.json",
        durationMs: 21_000,
        estimateDurationMs: 11_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "CANARY_CAMPAIGN_TITLE_Q4",
        replyLines: 2,
        replyText: "CANARY_REPLY_Q4_LINE_1\nCANARY_REPLY_Q4_LINE_2",
        wishText: "CANARY_WISH_TEXT_Q4",
        quests: [
          makeQuest(1, 101, 1, 6),
          makeQuest(2, 102, 2, 10, [101], [{ afterOrder: 1, needed: true, why: "CANARY_AFTER_WHY_4_2" }]),
        ],
        missingDemands: [],
        duplicateDemands: [],
        eval: staleEval,
      },
      {
        n: 20,
        run: 1,
        rawFile: "/home/private-owner/.cache/CANARY_PRIVATE_RAW_DIR/q20-r1.json",
        durationMs: 19_000,
        estimateDurationMs: 10_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "CANARY_CAMPAIGN_TITLE_Q20",
        replyLines: 2,
        replyText: "CANARY_REPLY_Q20_LINE_1\nCANARY_REPLY_Q20_LINE_2",
        wishText: "CANARY_WISH_TEXT_Q20",
        quests: [
          makeQuest(1, 201, 1, 5),
          makeQuest(2, 202, 2, 9, [201], [{ afterOrder: 1, needed: true, why: "CANARY_AFTER_WHY_20_2" }]),
        ],
        missingDemands: [],
        duplicateDemands: [],
        eval: staleEval,
      },
      {
        n: 17,
        run: 1,
        rawFile: "/home/private-owner/.cache/CANARY_PRIVATE_RAW_DIR/q17-r1.json",
        durationMs: 31_000,
        estimateDurationMs: 14_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "CANARY_CAMPAIGN_TITLE_Q17",
        replyLines: 2,
        replyText: "CANARY_REPLY_Q17_LINE_1\nCANARY_REPLY_Q17_LINE_2",
        wishText: "CANARY_WISH_TEXT_Q17",
        quests: [
          makeQuest(1, 401, 2, 10),
          makeQuest(2, 402, 3, 12, [401], [{ afterOrder: 1, needed: false, why: "CANARY_AFTER_WHY_17_2" }]),
        ],
        missingDemands: [],
        duplicateDemands: [],
        eval: staleEval,
      },
    ],
  }
}

function makeMissedSummary(): SummaryFixture {
  // Complete 4-wish summary where EVERY target threshold is missed:
  // - Q4: 1 quest (misses Campaign), skillReadFirst=false, replyLines=3, 1 missing demand
  // - Q17: 2 quests forming a cycle (misses startable), 1 quest with 16 files (>15) and 1 unneeded after
  // - Q20: 2 quests, 1 quest with 11 files (>10), 1 unneeded after, 2 missing demands
  // - Q35: 2 quests, 1 quest with 18 files (>15) and 4 parts (>3), 1 unneeded after
  // Totals: 7 quests, 3/7 <= 10 (42.9% < 80%), max 18f, max 4p, 3 miss, 3 unneeded after (> 2 across wishes)
  return {
    srcDir: "/tmp/private/src",
    rev: "c1d2e3f4",
    godModel: "claudeAgent/claude-opus-5-6:medium",
    leaderModel: "claudeAgent/claude-opus-5-6:high",
    runs: 1,
    rawDir: "/tmp/private/raw",
    records: [
      {
        n: 4,
        run: 1,
        rawFile: "/tmp/private/raw/q04-r1.json",
        durationMs: 10_000,
        estimateDurationMs: 5_000,
        skillRead: false,
        skillReadFirst: false,
        campaignName: undefined,
        replyLines: 3,
        replyText: "Line 1\nLine 2\nLine 3",
        quests: [makeQuest(1, 1, 2, 9)],
        missingDemands: ["CANARY_SECRET_MISSING_DEMAND_1"],
        missingCount: 1,
        eval: { missingCount: 1, noMissing: false },
        duplicateDemands: [],
      },
      {
        n: 17,
        run: 1,
        rawFile: "/tmp/private/raw/q17-r1.json",
        durationMs: 12_000,
        estimateDurationMs: 6_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "Inbox",
        replyLines: 2,
        replyText: "First\nThen",
        quests: [
          makeQuest(1, 1, 2, 16, [2], [{ afterOrder: 2, needed: true, why: "cycle" }]),
          makeQuest(2, 2, 2, 8, [1], [{ afterOrder: 1, needed: false, why: "not needed" }]),
        ],
        missingDemands: [],
        duplicateDemands: [],
      },
      {
        n: 20,
        run: 1,
        rawFile: "/tmp/private/raw/q20-r1.json",
        durationMs: 11_000,
        estimateDurationMs: 5_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "Follow",
        replyLines: 2,
        replyText: "First\nThen",
        quests: [
          makeQuest(1, 1, 2, 11),
          makeQuest(2, 2, 2, 7, [1], [{ afterOrder: 1, needed: false, why: "not needed" }]),
        ],
        missingDemands: ["CANARY_SECRET_MISSING_DEMAND_2", "CANARY_SECRET_MISSING_DEMAND_3"],
        duplicateDemands: [],
      },
      {
        n: 35,
        run: 1,
        rawFile: "/tmp/private/raw/q35-r1.json",
        durationMs: 15_000,
        estimateDurationMs: 7_000,
        skillRead: true,
        skillReadFirst: true,
        campaignName: "Settings",
        replyLines: 2,
        replyText: "First\nThen",
        quests: [
          makeQuest(1, 1, 4, 18),
          makeQuest(2, 2, 3, 12, [1], [{ afterOrder: 1, needed: false, why: "not needed" }]),
        ],
        missingDemands: [],
        duplicateDemands: [],
      },
    ],
  }
}

function runCli(args: string[]) {
  const r = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    exitCode: r.exitCode,
    stdout: new TextDecoder().decode(r.stdout),
    stderr: new TextDecoder().decode(r.stderr),
  }
}

let seq = 0
function writeSummary(data: unknown): string {
  const p = join(tmp, `summary-${++seq}.json`)
  writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data, null, 2))
  return p
}

function cloneReport(): string {
  const p = join(tmp, `cut-a-wish-${++seq}.md`)
  writeFileSync(p, realDoc)
  return p
}

try {
  // 1. Checked-in docs/cut-a-wish.md records the failed HTTP 429 attempt at 4a96ecb8 honestly and documents both commands.
  {
    need(realDoc.includes("4a96ecb8"), "docs/cut-a-wish.md must record revision 4a96ecb8 for the failed Angel attempt.")
    need(/HTTP 429/i.test(realDoc) && /monthly spending limit/i.test(realDoc),
      "docs/cut-a-wish.md must record the HTTP 429 monthly spending-limit failure.")
    need(realDoc.includes("bun deploy/god-cut.ts --wishes ~/.cache/ichor-notes/wishes-q48.json --only 4,17,20,35 --raw"),
      "docs/cut-a-wish.md must document the Angel measurement command targeting a fresh external directory.")
    need(realDoc.includes("bun deploy/cut-report.ts "),
      "docs/cut-a-wish.md must document the Angel publish command using deploy/cut-report.ts.")
    need(realDoc.includes("- **Measurement status:** **Unmeasured**"),
      "Checked-in docs/cut-a-wish.md must remain honestly Unmeasured until a complete real run finishes.")
    need(realDoc.includes("<!-- cut-report:q82:start -->") && realDoc.includes("<!-- cut-report:q82:end -->"),
      "docs/cut-a-wish.md must include Q82 cut-report markers.")
  }

  // 2. Complete passing 4-wish summary fills every comparison cell, preserves baselines + failed-attempt record,
  //    derives every count/total/percentage/status from records, excludes private text, and is idempotent on repeat.
  {
    const docPath = cloneReport()
    const summaryPath = writeSummary(makePassingSummary())
    const r1 = runCli([summaryPath, "--doc", docPath])
    need(r1.exitCode === 0, `Expected passing publish to exit 0, got ${r1.exitCode}: ${r1.stderr}`)

    const out1 = readFileSync(docPath, "utf8")
    const q82Start = realDoc.indexOf("<!-- cut-report:q82:start -->")
    need(out1.slice(0, q82Start) === realDoc.slice(0, q82Start),
      "Publish must not alter anything before the Q82 report block (including historical sections, commands, and 4a96ecb8 failed attempt).")

    // No Unmeasured placeholder remains anywhere.
    need(!out1.includes("Unmeasured"), "Published report must replace every Unmeasured cell.")
    need(out1.includes("4a96ecb8") && /HTTP 429/i.test(out1),
      "Published report must preserve the separate failed HTTP 429 attempt record at revision 4a96ecb8.")

    // Header and status line reflect derived values: 10 quests total (8/10 = 80.0% <= 10 files, max 14f, max 3p, 0 miss, 2 unneeded).
    need(out1.includes("- **Measurement status:** **Measured** at revision `b7c8d9e0` (`claudeAgent/claude-opus-5-6:medium` / `claudeAgent/claude-opus-5-6:high`, 1 run × 4 wishes, 10 quests) — all 9 targets met."),
      `Unexpected measurement status line:\n${out1.slice(q82Start)}`)
    need(out1.includes("| Target | Old Final r1 (4 runs, 61 quests) | Old Final r2 (4 runs, 66 quests) | New (1 run, 10 quests) | Status |"),
      "Targets header must preserve both historical column headers and show derived quest count.")

    // Every Targets row preserves Old Final r1 & r2 verbatim and computes exact derived New + Met status.
    const expectedTargetRows = [
      "| Campaign (>= 2 quests, shared id) | 4/4 | 4/4 | 4/4 | Met |",
      "| Skill `cut-a-wish` read first | 4/4 | 4/4 | 4/4 | Met |",
      "| At least one quest can start at once | 4/4 | 4/4 | 4/4 | Met |",
      "| Two-line reply (what first, what then) | 4/4 | 4/4 | 4/4 | Met |",
      "| No small quest > 15 files (estimate) | 2/4 (max 43f) | 2/4 (max 33f) | 4/4 (max 14f) | Met |",
      "| No small quest > 3 parts (estimate) | 3/4 (max 4p) | 3/4 (max 4p) | 4/4 (max 3p) | Met |",
      "| At most 2 unneeded `after` edges total | 5 unneeded (1/4 ok) | 7 unneeded (1/4 ok) | 2 unneeded (2/4 ok) | Met |",
      "| No missing demand of the wish (estimate) | 2/4 (3 missing) | 4/4 (0 missing) | 4/4 (0 missing) | Met |",
      "| Small quests <= 10 files (estimate) | 40/61 (65.6%) | 60/66 (90.9%) | 8/10 (80.0%) | Met |",
    ]
    for (const row of expectedTargetRows) {
      need(out1.includes(row), `Missing expected target row: ${row}\nActual:\n${out1.slice(q82Start)}`)
    }

    // Every Per-wish row preserves Old Final r1 & r2 verbatim and computes exact derived New cell + Total.
    const expectedWishRows = [
      "| Q4 | 12q, 12/12 <=10, max 10f, max 2p, 1 miss, 1 unneeded after | 14q, 14/14 <=10, max 10f, max 2p, 0 miss, 2 unneeded after | 2q, 2/2 <=10, max 10f, max 2p, 0 miss, after ok |",
      "| Q17 | 17q, 9/17 <=10, max 16f, max 3p, 0 miss, 2 unneeded after | 18q, 15/18 <=10, max 16f, max 2p, 0 miss, 4 unneeded after | 2q, 1/2 <=10, max 12f, max 3p, 0 miss, 1 unneeded after |",
      "| Q20 | 8q, 7/8 <=10, max 12f, max 2p, 2 miss, after ok | 10q, 10/10 <=10, max 9f, max 2p, 0 miss, after ok | 2q, 2/2 <=10, max 9f, max 2p, 0 miss, after ok |",
      "| Q35 | 24q, 12/24 <=10, max 43f, max 4p, 0 miss, 2 unneeded after | 24q, 21/24 <=10, max 33f, max 4p, 0 miss, 1 unneeded after | 4q, 3/4 <=10, max 14f, max 3p, 0 miss, 1 unneeded after |",
      "| **Total** | **61q, 40/61 <=10, max 43f, max 4p, 3 miss, 5 unneeded after** | **66q, 60/66 <=10, max 33f, max 4p, 0 miss, 7 unneeded after** | **10q, 8/10 <=10, max 14f, max 3p, 0 miss, 2 unneeded after** |",
    ]
    for (const row of expectedWishRows) {
      need(out1.includes(row), `Missing expected per-wish row: ${row}\nActual:\n${out1.slice(q82Start)}`)
    }

    // Zero private text, replies, titles, wish text, raw answers, or private paths leaked into Markdown or stdout.
    for (const forbidden of [
      "CANARY_",
      "private-owner",
      "canary-q",
      "q35-r1.json",
    ]) {
      need(!out1.includes(forbidden), `Published Markdown leaked forbidden text "${forbidden}".`)
      need(!r1.stdout.includes(forbidden), `CLI stdout leaked forbidden text "${forbidden}".`)
    }

    // Repeat publication is byte-for-byte idempotent.
    const r2 = runCli([summaryPath, "--doc", docPath])
    need(r2.exitCode === 0, `Repeat publish failed with exit ${r2.exitCode}: ${r2.stderr}`)
    const out2 = readFileSync(docPath, "utf8")
    need(out2 === out1, "Repeat publication must produce byte-for-byte identical Markdown.")

    // Re-running an unavailable/invalid summary against an already-published doc leaves it untouched.
    const badPath = writeSummary({ ...makePassingSummary(), error: "HTTP 429 monthly spending limit reached" })
    const rBadAfter = runCli([badPath, "--doc", docPath])
    need(rBadAfter.exitCode !== 0, "Unavailable summary must fail non-zero against already-published doc.")
    need(readFileSync(docPath, "utf8") === out2, "Failed publish must never modify an already-published report.")
  }

  // 3. Complete missed-target summary exposes every missed target (including cross-wish unneeded after > 2).
  {
    const docPath = cloneReport()
    const summaryPath = writeSummary(makeMissedSummary())
    const r = runCli([summaryPath, "--doc", docPath])
    need(r.exitCode === 0, `Complete missed-target summary must exit 0, got ${r.exitCode}: ${r.stderr}`)

    const out = readFileSync(docPath, "utf8")
    need(out.includes("- **Measurement status:** **Measured (with misses)** at revision `c1d2e3f4` (`claudeAgent/claude-opus-5-6:medium` / `claudeAgent/claude-opus-5-6:high`, 1 run × 4 wishes, 7 quests) — 9 of 9 targets missed."),
      `Missed-target status line mismatch:\n${out.slice(out.indexOf("<!-- cut-report:q82:start -->"))}`)

    const expectedMissedRows = [
      "| Campaign (>= 2 quests, shared id) | 4/4 | 4/4 | 3/4 | **Missed** (Q4) |",
      "| Skill `cut-a-wish` read first | 4/4 | 4/4 | 3/4 | **Missed** (Q4) |",
      "| At least one quest can start at once | 4/4 | 4/4 | 3/4 | **Missed** (Q17) |",
      "| Two-line reply (what first, what then) | 4/4 | 4/4 | 3/4 | **Missed** (Q4) |",
      "| No small quest > 15 files (estimate) | 2/4 (max 43f) | 2/4 (max 33f) | 2/4 (max 18f) | **Missed** (2/7 > 15f; Q17, Q35) |",
      "| No small quest > 3 parts (estimate) | 3/4 (max 4p) | 3/4 (max 4p) | 3/4 (max 4p) | **Missed** (1/7 > 3p; Q35) |",
      "| At most 2 unneeded `after` edges total | 5 unneeded (1/4 ok) | 7 unneeded (1/4 ok) | 3 unneeded (1/4 ok) | **Missed** (3 > 2; Q17, Q20, Q35) |",
      "| No missing demand of the wish (estimate) | 2/4 (3 missing) | 4/4 (0 missing) | 2/4 (3 missing) | **Missed** (3 missing; Q4, Q20) |",
      "| Small quests <= 10 files (estimate) | 40/61 (65.6%) | 60/66 (90.9%) | 3/7 (42.9%) | **Missed** (42.9% < 80%) |",
    ]
    for (const row of expectedMissedRows) {
      need(out.includes(row), `Missing expected missed-target row: ${row}\nActual:\n${out.slice(out.indexOf("<!-- cut-report:q82:start -->"))}`)
    }

    need(out.includes("| Q17 | 17q, 9/17 <=10, max 16f, max 3p, 0 miss, 2 unneeded after | 18q, 15/18 <=10, max 16f, max 2p, 0 miss, 4 unneeded after | 2q, 1/2 <=10, max 16f, max 2p, 0 miss, 1 unneeded after, no startable |"),
      "Per-wish Q17 row must expose both unneeded after and no startable.")
    need(out.includes("| **Total** | **61q, 40/61 <=10, max 43f, max 4p, 3 miss, 5 unneeded after** | **66q, 60/66 <=10, max 33f, max 4p, 0 miss, 7 unneeded after** | **7q, 3/7 <=10, max 18f, max 4p, 3 miss, 3 unneeded after** |"),
      "Missed-target Total row mismatch.")
    need(![out, r.stdout, r.stderr].some(text => text.includes("CANARY_SECRET_MISSING_DEMAND")),
      "Missing demand text must never be published or logged.")

    // Repeat publish of missed-target summary is also idempotent.
    const rAgain = runCli([summaryPath, "--doc", docPath])
    need(rAgain.exitCode === 0 && readFileSync(docPath, "utf8") === out,
      "Repeat publish of missed-target summary must be idempotent.")
  }

  // 4. Incomplete, invalid, or unavailable summaries fail non-zero without modifying the temporary Markdown.
  const invalidCases: { name: string; build: () => unknown }[] = [
    {
      name: "top-level HTTP 429 error",
      build: () => ({ ...makePassingSummary(), error: "MODEL_UNREACHABLE: HTTP 429 monthly spending limit" }),
    },
    {
      name: "record-level error",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.error = "HTTP 429"
        return s
      },
    },
    {
      name: "estimate-level error",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = { error: "Could not parse JSON from Leader estimate response." }
        return s
      },
    },
    {
      name: "missing one required wish (only 3 wishes)",
      build: () => {
        const s = makePassingSummary()
        s.records = s.records.filter(r => r.n !== 35)
        return s
      },
    },
    {
      name: "duplicate wish covering only 3 distinct wishes",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.n = 4
        return s
      },
    },
    {
      name: "unexpected wish Q9 instead of Q35",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.n = 9
        return s
      },
    },
    {
      name: "runs != 1",
      build: () => ({ ...makePassingSummary(), runs: 2 }),
    },
    {
      name: "record run != 1",
      build: () => {
        const s = makePassingSummary()
        s.records[1]!.run = 2
        return s
      },
    },
    {
      name: "empty cut (0 quests)",
      build: () => {
        const s = makePassingSummary()
        s.records[1]!.quests = []
        return s
      },
    },
    {
      name: "missing parts estimate (parts === 0)",
      build: () => {
        const s = makePassingSummary()
        s.records[1]!.quests[0]!.parts = 0
        return s
      },
    },
    {
      name: "non-integer parts estimate",
      build: () => {
        const s = makePassingSummary()
        s.records[1]!.quests[0]!.parts = 1.5
        return s
      },
    },
    {
      name: "empty files estimate",
      build: () => {
        const s = makePassingSummary()
        s.records[1]!.quests[0]!.files = []
        s.records[1]!.quests[0]!.filesCount = 0
        return s
      },
    },
    {
      name: "mismatched filesCount vs files.length",
      build: () => {
        const s = makePassingSummary()
        s.records[1]!.quests[0]!.filesCount = 99
        return s
      },
    },
    {
      name: "incomplete dependency assessment (missing afterCheck entry)",
      build: () => {
        const s = makePassingSummary()
        // Q4 quest #2 depends on stored quest 101 (order 1), remove its afterCheck entry.
        const q4 = s.records.find(r => r.n === 4)!
        q4.quests[1]!.afterCheck = []
        return s
      },
    },
    {
      name: "invalid dependency assessment (non-boolean needed)",
      build: () => {
        const s = makePassingSummary()
        const q4 = s.records.find(r => r.n === 4)!
        ;(q4.quests[1]!.afterCheck[0] as unknown as Record<string, unknown>).needed = "yes"
        return s
      },
    },
    {
      name: "dependency references unknown quest",
      build: () => {
        const s = makePassingSummary()
        const q4 = s.records.find(r => r.n === 4)!
        q4.quests[1]!.after = [999]
        q4.quests[1]!.afterCheck = [{ afterOrder: 999, needed: true, why: "bad" }]
        return s
      },
    },
    {
      name: "negative eval.missingCount (-1 from missing estimate)",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.eval = { missingCount: -1, duplicateCount: 0 }
        return s
      },
    },
    {
      name: "negative eval.duplicateCount (-1 from missing estimate)",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.eval = { missingCount: 0, duplicateCount: -1 }
        return s
      },
    },
    {
      name: "missing missingDemands array",
      build: () => {
        const s = makePassingSummary()
        delete (s.records[0] as unknown as Record<string, unknown>).missingDemands
        return s
      },
    },
    {
      name: "invalid rev (unknown)",
      build: () => ({ ...makePassingSummary(), rev: "unknown" }),
    },
    {
      name: "path-like godModel",
      build: () => ({ ...makePassingSummary(), godModel: "/home/owner/secret-model" }),
    },
    {
      name: "malformed JSON",
      build: () => "{ not valid json",
    },
    {
      name: "top-level empty string error",
      build: () => ({ ...makePassingSummary(), error: "" }),
    },
    {
      name: "estimateDurationMs zero without estimateAttempts",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimateDurationMs = 0
        return s
      },
    },
    {
      name: "missing estimateDurationMs without estimateAttempts",
      build: () => {
        const s = makePassingSummary()
        delete s.records[0]!.estimateDurationMs
        return s
      },
    },
    {
      name: "estimateAttempts zero with positive estimateDurationMs",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimateAttempts = 0
        return s
      },
    },
    {
      name: "negative estimateAttempts",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimateAttempts = -1
        return s
      },
    },
    {
      name: "non-integer string estimateAttempts",
      build: () => {
        const s = makePassingSummary()
        ;(s.records[0] as unknown as Record<string, unknown>).estimateAttempts = "1"
        return s
      },
    },
    {
      name: "estimate null",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = null
        return s
      },
    },
    {
      name: "estimate object without call proof",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = {}
        return s
      },
    },
    {
      name: "estimate empty string error",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = { error: "" }
        return s
      },
    },
    {
      name: "estimate rawCall with zero attempts",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = { rawCall: { attempts: 0 } }
        return s
      },
    },
    {
      name: "estimate rawCall without attempts",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = { rawCall: { model: "claudeAgent/claude-opus-5-6:high" } }
        return s
      },
    },
    {
      name: "estimate attempts zero",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.estimate = { attempts: 0 }
        return s
      },
    },
    {
      name: "estimateModel mismatch against codex leaderModel",
      build: () => {
        const s = makePassingSummary()
        s.leaderModel = "codex/gpt-6.3-astra:medium"
        s.records[0]!.estimateAttempts = 1
        s.records[0]!.estimateModel = "claudeAgent/claude-opus-5-6:high"
        return s
      },
    },
    {
      name: "estimate.model mismatch against codex leaderModel",
      build: () => {
        const s = makePassingSummary()
        s.leaderModel = "codex/gpt-6.3-astra:medium"
        s.records[0]!.estimate = { model: "claudeAgent/claude-opus-5-6:high", rawCall: { attempts: 1 } }
        return s
      },
    },
    {
      name: "cutCalls zero with positive durationMs",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.cutCalls = 0
        return s
      },
    },
    {
      name: "cut.calls empty array",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.cut = { calls: [] }
        return s
      },
    },
    {
      name: "cut empty string error",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.cut = { error: "" }
        return s
      },
    },
    {
      name: "durationMs zero without cutCalls",
      build: () => {
        const s = makePassingSummary()
        s.records[0]!.durationMs = 0
        return s
      },
    },
  ]

  const oneDemand = ["CANARY_SECRET_MISSING_DEMAND"]
  const contradictions: [string, string[], Partial<RecordFixture>][] = [
    ["empty array with both eval fields reporting a miss", [], { eval: { missingCount: 1, noMissing: false } }],
    ["empty array with record count 1", [], { missingCount: 1 }],
    ["empty array with eval count 1", [], { eval: { missingCount: 1 } }],
    ["empty array with noMissing false", [], { eval: { noMissing: false } }],
    ["one demand with both eval fields reporting no misses", oneDemand, { eval: { missingCount: 0, noMissing: true } }],
    ["one demand with record count 0", oneDemand, { missingCount: 0 }],
    ["one demand with eval count 0", oneDemand, { eval: { missingCount: 0 } }],
    ["one demand with noMissing true", oneDemand, { eval: { noMissing: true } }],
    ["empty array with string noMissing", [], { eval: { noMissing: "true" } }],
    ["one demand with numeric noMissing", oneDemand, { eval: { noMissing: 0 } }],
    ["one demand with null noMissing", oneDemand, { eval: { noMissing: null } }],
  ]
  for (const [name, missingDemands, evidence] of contradictions) {
    invalidCases.push({
      name,
      build: () => {
        const s = makePassingSummary()
        s.records[1] = { ...s.records[1]!, missingDemands, eval: undefined, ...evidence }
        return s
      },
    })
  }

  for (const tc of invalidCases) {
    const docPath = cloneReport()
    const before = readFileSync(docPath)
    const summaryPath = writeSummary(tc.build())
    const r = runCli([summaryPath, "--doc", docPath])
    need(r.exitCode !== 0, `Case "${tc.name}" must fail non-zero, got exit 0.\nstdout:\n${r.stdout}`)
    need(!r.stdout.includes("CANARY_") && !r.stderr.includes("CANARY_"), `Case "${tc.name}" leaked private data.`)
    const after = readFileSync(docPath)
    need(after.equals(before), `Case "${tc.name}" must not modify the report file.`)
  }

  // 5. New-schema Codex Leader summary with explicit cutCalls/estimateAttempts and 0ms stub duration publishes cleanly.
  {
    const docPath = cloneReport()
    const s = makePassingSummary()
    s.leaderModel = "codex/gpt-6.3-astra:medium"
    for (const r of s.records) {
      r.cutCalls = 2
      r.estimateAttempts = 1
      r.estimateModel = "codex/gpt-6.3-astra:medium"
      r.estimateDurationMs = 0
    }
    const summaryPath = writeSummary(s)
    const r = runCli([summaryPath, "--doc", docPath])
    need(r.exitCode === 0, `Valid Codex Leader summary with positive attempts must exit 0, got ${r.exitCode}: ${r.stderr}`)
    const out = readFileSync(docPath, "utf8")
    need(out.includes("`codex/gpt-6.3-astra:medium`"), "Published report must record the Codex Leader model.")
  }

  // Missing summary file also fails non-zero without touching the doc.
  {
    const docPath = cloneReport()
    const before = readFileSync(docPath, "utf8")
    const r = runCli([join(tmp, "does-not-exist.json"), "--doc", docPath])
    need(r.exitCode !== 0, "Missing summary file must fail non-zero.")
    need(readFileSync(docPath, "utf8") === before, "Missing summary file must not modify the report file.")
  }

  console.log(`All cut-report offline checks passed (${invalidCases.length + 1} rejection cases + passing, missed-target, idempotency, privacy, and checked-in doc checks).`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
