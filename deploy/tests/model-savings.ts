/**
 * Fixed-history unit checks for src/model-savings.ts:
 * - Both sides of the savings comparison (saved vs outweighed, including 2m saved - 3m repairs = -1m net)
 * - Exact equality (both zero-repair tie and repairs-cancel-initial-saving tie)
 * - Initially slower work (distinct from outweighed)
 * - Sparse samples (9 vs 10 in both directions, 9 vs 9)
 * - Missing/invalid/contradictory/incomplete records and excluded limit interruptions
 * - Duplicate quest IDs (identical deduplication and contradictory rejection)
 * - Unequal group sizes and unrounded millisecond arithmetic
 * - Costly handoff and separate repair attribution without treating a rescue model as a baseline
 * - No pooling across base models and deterministic permutation-invariant pair ordering
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { MIN_TASKS, type EverydaySample } from "../../src/model-history.ts"
import { compareEveryday, type SavingComparison } from "../../src/model-savings.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function sameJson(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${what}:\n  expected: ${b}\n  actual:   ${a}`)
}

const MIN = 60_000
const DS_FLASH = "opencode/opencode-go/deepseek-v4.1-flash"
const DS_PRO = "opencode/opencode-go/deepseek-v4-pro"
const OPUS = "claudeAgent/claude-opus-5-6"
const NEON = "antigravity/gemini-4-neon"
const ASTRA = "codex/gpt-6.3-astra"

function mkBatch(
  prefix: string,
  model: string,
  durations: readonly (number | readonly [number, number])[],
  complete = true,
): EverydaySample[] {
  return durations.map((d, i) => {
    const [firstMs, totalMs] = typeof d === "number" ? [d, d] : d
    return { quest: `${prefix}-${i + 1}`, model, firstMs, totalMs, complete }
  })
}

need(MIN_TASKS === 10, `Expected MIN_TASKS=10, got ${MIN_TASKS}`)

// 1. Empty and single-side histories produce an empty list.
{
  sameJson(compareEveryday([]), [], "Empty samples must return []")
  sameJson(
    compareEveryday([
      ...mkBatch("o", `${OPUS}:medium`, Array(12).fill(5 * MIN)),
      ...mkBatch("n", `${NEON}:high`, Array(12).fill(4 * MIN)),
    ]),
    [],
    "Non-DeepSeek models alone must return []",
  )
  sameJson(
    compareEveryday([
      ...mkBatch("f", `${DS_FLASH}:low`, Array(12).fill(3 * MIN)),
      ...mkBatch("p", `${DS_PRO}:high`, Array(12).fill(4 * MIN)),
    ]),
    [],
    "DeepSeek models alone must return []",
  )
  sameJson(
    compareEveryday([
      ...mkBatch("o", OPUS, Array(10).fill(5 * MIN)),
      ...mkBatch("bad", DS_FLASH, Array(5).fill(3 * MIN), false),
    ]),
    [],
    "Incomplete DeepSeek samples alone must not form a pair",
  )
}

// 2. Positive net savings (`saved`): includes levels grouped into base model and other's own repairs in other.totalMs.
{
  // Cheap (10 tasks): firstMs = 3m each; 2 tasks have a 1.5m repair -> sumRepair = 3m -> repairMs = 18_000ms.
  // Mean cheap first = 180_000ms, mean cheap total = 198_000ms.
  // Levels (:low, :medium, bare) must group under one DeepSeek base model.
  const cheap: EverydaySample[] = [
    ...mkBatch("df-a", `${DS_FLASH}:low`, Array(4).fill(3 * MIN)),
    ...mkBatch("df-b", `${DS_FLASH}:medium`, Array(4).fill(3 * MIN)),
    { quest: "df-9", model: DS_FLASH, firstMs: 3 * MIN, totalMs: 4.5 * MIN, complete: true },
    { quest: "df-10", model: `${DS_FLASH}:low`, firstMs: 3 * MIN, totalMs: 4.5 * MIN, complete: true },
  ]
  // Other (10 tasks): firstMs = 4m, totalMs = 5m (1m repair on other's side).
  // Both firstSavingMs and netSavingMs must use other.totalMs (5m = 300_000ms), not other.firstMs.
  const other = mkBatch("op", `${OPUS}:medium`, Array(10).fill([4 * MIN, 5 * MIN] as const))

  const res = compareEveryday([...cheap, ...other])
  sameJson(res, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: 120_000,
    repairMs: 18_000,
    netSavingMs: 102_000,
    verdict: "saved",
  }], "Positive net savings with levels and other repairs")
}

// 3. Outweighed: 2 minutes saved initially and 3 minutes of repairs/handoffs yield 1 minute lost (-60_000ms).
//    Explicitly models both a costly handoff (to Opus) and a separate repair task, attributed to the initial DeepSeek model,
//    never treating the rescue model (Opus) as an independent baseline sample for that quest.
{
  // Baseline non-DeepSeek: 10 Neon tasks at 10m total each (600_000ms).
  const neon = mkBatch("ne", `${NEON}:high`, Array(10).fill(10 * MIN))

  // DeepSeek: 10 tasks each taking 8m on the first try (480_000ms -> +2m initial saving vs Neon).
  // - 8 clean quests: 8m total (0 repair)
  // - 1 costly handoff quest: 8m initial DeepSeek + 20m handoff to Opus = 28m total (20m extra, attributed to DeepSeek)
  // - 1 separate repair quest: 8m initial DeepSeek + 10m separate repair task = 18m total (10m extra, attributed to DeepSeek)
  // Mean extra work across 10 quests = (20m + 10m) / 10 = 3m (180_000ms).
  // Net saving = 2m - 3m = -1m (-60_000ms) -> verdict: "outweighed".
  const deepseek: EverydaySample[] = [
    ...mkBatch("ds-clean", `${DS_FLASH}:low`, Array(8).fill(8 * MIN)),
    { quest: "ds-handoff", model: `${DS_FLASH}:low`, firstMs: 8 * MIN, totalMs: 28 * MIN, complete: true },
    { quest: "ds-repair", model: `${DS_FLASH}:low`, firstMs: 8 * MIN, totalMs: 18 * MIN, complete: true },
  ]

  const res = compareEveryday([...deepseek, ...neon])
  sameJson(res, [{
    cheap: DS_FLASH,
    other: NEON,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: 120_000,
    repairMs: 180_000,
    netSavingMs: -60_000,
    verdict: "outweighed",
  }], "2m initial saving erased by 3m of handoff + separate repair must yield -1m outweighed")
  need(!res.some(r => r.other === OPUS), "Rescue model from a handoff must never appear as an independent baseline")
}

// 4. Exact equality (`even`): both zero-repair tie and positive-initial-saving-cancelled-by-repairs tie.
{
  // 4a. Identical first and total time (0 repair).
  const resZero = compareEveryday([
    ...mkBatch("ds", DS_FLASH, Array(10).fill(6 * MIN)),
    ...mkBatch("op", OPUS, Array(10).fill(6 * MIN)),
  ])
  sameJson(resZero, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: 0,
    repairMs: 0,
    netSavingMs: 0,
    verdict: "even",
  }], "Identical times must yield even")
  need(Object.is(resZero[0]!.netSavingMs, 0), "netSavingMs must be +0, never -0")

  // 4b. Positive initial saving (+2m) exactly offset by 2m mean repairs -> net 0 -> even (not outweighed).
  const resCancel = compareEveryday([
    ...mkBatch("ds", DS_FLASH, [
      ...Array(8).fill(4 * MIN),
      [4 * MIN, 14 * MIN] as const,
      [4 * MIN, 14 * MIN] as const,
    ]),
    ...mkBatch("op", OPUS, Array(10).fill(6 * MIN)),
  ])
  sameJson(resCancel, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: 120_000,
    repairMs: 120_000,
    netSavingMs: 0,
    verdict: "even",
  }], "Repairs exactly equal to initial saving must yield even")
}

// 5. Initially slower work (`slower`): distinct from outweighed whether repairs are 0 or positive.
{
  // 5a. Slower on the first try with zero repairs.
  const resNoRepair = compareEveryday([
    ...mkBatch("ds", DS_PRO, Array(10).fill(7 * MIN)),
    ...mkBatch("ne", NEON, Array(10).fill(5 * MIN)),
  ])
  sameJson(resNoRepair, [{
    cheap: DS_PRO,
    other: NEON,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: -120_000,
    repairMs: 0,
    netSavingMs: -120_000,
    verdict: "slower",
  }], "Initially slower model with zero repairs must yield slower")

  // 5b. Slower on the first try AND additional repairs -> still slower, never outweighed.
  const resWithRepair = compareEveryday([
    ...mkBatch("ds", DS_PRO, Array(10).fill([6 * MIN, 6.5 * MIN] as const)),
    ...mkBatch("ne", NEON, Array(10).fill(5 * MIN)),
  ])
  sameJson(resWithRepair, [{
    cheap: DS_PRO,
    other: NEON,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: -60_000,
    repairMs: 30_000,
    netSavingMs: -90_000,
    verdict: "slower",
  }], "Initially slower model with repairs must yield slower, not outweighed")

  // 5c. Equal on first try (firstSavingMs = 0) and slower after repairs -> slower (no positive initial saving).
  const resZeroFirst = compareEveryday([
    ...mkBatch("ds", DS_PRO, Array(10).fill([5 * MIN, 5.5 * MIN] as const)),
    ...mkBatch("ne", NEON, Array(10).fill(5 * MIN)),
  ])
  sameJson(resZeroFirst, [{
    cheap: DS_PRO,
    other: NEON,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: 0,
    repairMs: 30_000,
    netSavingMs: -30_000,
    verdict: "slower",
  }], "Zero initial saving with repairs must yield slower, not outweighed")
}

// 6. Sparse samples: 9 versus 10 on either side (and 9 vs 9) yield verdict "insufficient".
{
  const cheapNine = compareEveryday([
    ...mkBatch("ds", DS_FLASH, Array(9).fill(3 * MIN)),
    ...mkBatch("op", OPUS, Array(10).fill(6 * MIN)),
  ])
  sameJson(cheapNine, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 9,
    otherCount: 10,
    firstSavingMs: 180_000,
    repairMs: 0,
    netSavingMs: 180_000,
    verdict: "insufficient",
  }], "9 cheap vs 10 other must be insufficient")

  const otherNine = compareEveryday([
    ...mkBatch("ds", DS_FLASH, Array(10).fill(3 * MIN)),
    ...mkBatch("op", OPUS, Array(9).fill(6 * MIN)),
  ])
  sameJson(otherNine, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 10,
    otherCount: 9,
    firstSavingMs: 180_000,
    repairMs: 0,
    netSavingMs: 180_000,
    verdict: "insufficient",
  }], "10 cheap vs 9 other must be insufficient")
}

// 7. Missing records, invalid/contradictory entries, incomplete runs, and excluded limit interruptions
//    must be rejected and cannot inflate 9 comparable tasks to 10.
{
  const junk: EverydaySample[] = [
    // Incomplete / interrupted (e.g. excluded limit hit or missing repair end time)
    { quest: "limit-ds", model: DS_FLASH, firstMs: 2 * MIN, totalMs: 2 * MIN, complete: false },
    { quest: "limit-ds-zero", model: DS_FLASH, firstMs: 0, totalMs: 0, complete: false },
    { quest: "limit-op", model: OPUS, firstMs: 4 * MIN, totalMs: 4 * MIN, complete: false },
    // Missing quest ID or invalid model
    { quest: "", model: DS_FLASH, firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "   ", model: OPUS, firstMs: 4 * MIN, totalMs: 4 * MIN, complete: true },
    { quest: "no-model-1", model: "", firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "no-model-2", model: "   ", firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "bad-model-1", model: "bad model", firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "bad-model-2", model: ":low", firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "bad-model-3", model: "opencode/", firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "bad-model-4", model: "/deepseek-v4", firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    { quest: "bad-model-5", model: `${DS_FLASH}:`, firstMs: 2 * MIN, totalMs: 2 * MIN, complete: true },
    // Invalid or contradictory timings
    { quest: "zero-ds", model: DS_FLASH, firstMs: 0, totalMs: 0, complete: true },
    { quest: "zero-first", model: DS_FLASH, firstMs: 0, totalMs: 60_000, complete: true },
    { quest: "neg-ds", model: DS_FLASH, firstMs: -1000, totalMs: 60_000, complete: true },
    { quest: "nan-ds", model: DS_FLASH, firstMs: Number.NaN, totalMs: 60_000, complete: true },
    { quest: "inf-op", model: OPUS, firstMs: 60_000, totalMs: Number.POSITIVE_INFINITY, complete: true },
    { quest: "contra-time-ds", model: DS_FLASH, firstMs: 180_000, totalMs: 120_000, complete: true },
    { quest: "contra-time-op", model: OPUS, firstMs: 240_000, totalMs: 120_000, complete: true },
  ]

  const res = compareEveryday([
    ...mkBatch("ds", DS_FLASH, Array(9).fill(3 * MIN)),
    ...mkBatch("op", OPUS, Array(9).fill(6 * MIN)),
    ...junk,
  ])
  sameJson(res, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 9,
    otherCount: 9,
    firstSavingMs: 180_000,
    repairMs: 0,
    netSavingMs: 180_000,
    verdict: "insufficient",
  }], "Invalid, incomplete, contradictory and limit-interrupted samples must not inflate 9 to 10")
}

// 8. Duplicate quest IDs: identical duplicates count once; contradictory duplicates are rejected regardless of order.
{
  // 8a. 9 unique cheap quests + identical duplicates (including another effort level) cannot reach 10.
  const base9 = mkBatch("ds", `${DS_FLASH}:low`, Array(9).fill(3 * MIN))
  const op10 = mkBatch("op", OPUS, Array(10).fill(5 * MIN))
  const dupRes = compareEveryday([
    ...base9,
    { ...base9[0]! },
    { ...base9[1]!, model: `${DS_FLASH}:medium` },
    ...op10,
  ])
  need(dupRes.length === 1 && dupRes[0]!.cheapCount === 9 && dupRes[0]!.verdict === "insufficient",
    `Duplicate quest IDs must not inflate count from 9 to 10: ${JSON.stringify(dupRes)}`)

  // 8b. Duplicate of an outlier in a 10-task batch must not skew the mean.
  const tenWithOutlier: EverydaySample[] = [
    ...mkBatch("ds", DS_FLASH, Array(9).fill(4 * MIN)),
    { quest: "ds-10", model: DS_FLASH, firstMs: 4 * MIN, totalMs: 14 * MIN, complete: true },
  ]
  const noSkew = compareEveryday([
    ...tenWithOutlier,
    { quest: "ds-10", model: `${DS_FLASH}:high`, firstMs: 4 * MIN, totalMs: 14 * MIN, complete: true },
    { quest: "ds-10", model: DS_FLASH, firstMs: 4 * MIN, totalMs: 14 * MIN, complete: true },
    ...mkBatch("op", OPUS, Array(10).fill(6 * MIN)),
  ])
  sameJson(noSkew, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 10,
    otherCount: 10,
    firstSavingMs: 120_000,
    repairMs: 60_000,
    netSavingMs: 60_000,
    verdict: "saved",
  }], "Repeated identical outlier quest must be counted exactly once")

  // 8c. Contradictory duplicate quest IDs (different model, different times, or complete vs incomplete) are rejected in either order.
  const conflictPairs: EverydaySample[] = [
    // Same quest claimed by both initial DeepSeek and rescue Opus -> contradictory, rejected for both.
    { quest: "c-model", model: DS_FLASH, firstMs: 3 * MIN, totalMs: 9 * MIN, complete: true },
    { quest: "c-model", model: OPUS, firstMs: 6 * MIN, totalMs: 6 * MIN, complete: true },
    // Same quest with conflicting durations -> rejected.
    { quest: "c-time", model: DS_FLASH, firstMs: 3 * MIN, totalMs: 3 * MIN, complete: true },
    { quest: "c-time", model: DS_FLASH, firstMs: 4 * MIN, totalMs: 4 * MIN, complete: true },
    // Same quest complete in one entry and incomplete in another -> rejected in both orders.
    { quest: "c-comp-a", model: DS_FLASH, firstMs: 3 * MIN, totalMs: 3 * MIN, complete: true },
    { quest: "c-comp-a", model: DS_FLASH, firstMs: 3 * MIN, totalMs: 3 * MIN, complete: false },
    { quest: "c-comp-b", model: OPUS, firstMs: 5 * MIN, totalMs: 5 * MIN, complete: false },
    { quest: "c-comp-b", model: OPUS, firstMs: 5 * MIN, totalMs: 5 * MIN, complete: true },
  ]
  const conflictForward = compareEveryday([
    ...mkBatch("ds", DS_FLASH, Array(9).fill(3 * MIN)),
    ...mkBatch("op", OPUS, Array(9).fill(5 * MIN)),
    ...conflictPairs,
  ])
  const conflictReversed = compareEveryday([
    ...conflictPairs.slice().reverse(),
    ...mkBatch("op", OPUS, Array(9).fill(5 * MIN)),
    ...mkBatch("ds", DS_FLASH, Array(9).fill(3 * MIN)),
  ])
  sameJson(conflictForward, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 9,
    otherCount: 9,
    firstSavingMs: 120_000,
    repairMs: 0,
    netSavingMs: 120_000,
    verdict: "insufficient",
  }], "Contradictory duplicate quest IDs must be rejected")
  sameJson(conflictReversed, conflictForward, "Contradictory duplicate rejection must be order-independent")
}

// 9. Unequal group sizes and exact unrounded millisecond means.
{
  // Cheap: 12 tasks. 11 tasks at [100_000, 115_000], 1 task at [100_004, 115_010].
  //   sumFirst = 1_200_004 -> meanFirst = 100_000 + 1/3
  //   sumRepair = 11 * 15_000 + 15_006 = 180_006 -> repairMs = 15_000.5 (unrounded!)
  //   sumTotal = 1_380_010 -> meanTotal = 115_000 + 5/6
  // Other: 15 tasks. 14 tasks at 140_000, 1 task at 140_005.
  //   sumTotal = 2_100_005 -> meanOtherTotal = 140_000 + 1/3
  // Exact differences:
  //   firstSavingMs = (140_000 + 1/3) - (100_000 + 1/3) = 40_000
  //   repairMs = 15_000.5
  //   netSavingMs = (140_000 + 1/3) - (115_000 + 5/6) = 24_999.5
  const cheap12: EverydaySample[] = [
    ...mkBatch("u-ds", DS_FLASH, Array(11).fill([100_000, 115_000] as const)),
    { quest: "u-ds-12", model: DS_FLASH, firstMs: 100_004, totalMs: 115_010, complete: true },
  ]
  const other15: EverydaySample[] = [
    ...mkBatch("u-op", OPUS, Array(14).fill(140_000)),
    { quest: "u-op-15", model: OPUS, firstMs: 140_005, totalMs: 140_005, complete: true },
  ]
  const res = compareEveryday([...cheap12, ...other15])
  sameJson(res, [{
    cheap: DS_FLASH,
    other: OPUS,
    cheapCount: 12,
    otherCount: 15,
    firstSavingMs: 40_000,
    repairMs: 15_000.5,
    netSavingMs: 24_999.5,
    verdict: "saved",
  }], "Unequal group sizes must use exact unrounded millisecond means")

  // Non-terminating fractional firstSavingMs (11 vs 13 tasks) must not be rounded.
  const cheap11 = mkBatch("f11", DS_FLASH, Array(11).fill(10_000))
  const other13: EverydaySample[] = [
    ...mkBatch("f13", OPUS, Array(12).fill(20_000)),
    { quest: "f13-13", model: OPUS, firstMs: 20_001, totalMs: 20_001, complete: true },
  ]
  const frac = compareEveryday([...cheap11, ...other13])[0]!
  need(frac.firstSavingMs === 130_001 / 13, `Expected unrounded firstSavingMs, got ${frac.firstSavingMs}`)
  need(frac.netSavingMs === 130_001 / 13, `Expected unrounded netSavingMs, got ${frac.netSavingMs}`)
  need(frac.firstSavingMs !== Math.round(frac.firstSavingMs), "Fractional ms must not be rounded")
}

// 10. Never pool models (two DeepSeek base models x three non-DeepSeek base models),
//     unrelated/sparse models cannot inflate any pair, and deterministic permutation-invariant ordering.
{
  const samples: EverydaySample[] = [
    // DeepSeek V4.1 Flash: 10 tasks (first 4m, total 5m -> 1m repair)
    ...mkBatch("df", `${DS_FLASH}:low`, Array(10).fill([4 * MIN, 5 * MIN] as const)),
    // DeepSeek V4 Pro: 6 tasks (must NOT pool with Flash to reach 16!)
    ...mkBatch("dp", `${DS_PRO}:high`, Array(6).fill(3 * MIN)),
    // Opus: 12 tasks (6m total -> Flash saves 1m net)
    ...mkBatch("op", `${OPUS}:medium`, Array(12).fill(6 * MIN)),
    // Neon: 10 tasks (4.5m total -> Flash saves 0.5m initially, 1m repair -> -0.5m net, outweighed)
    ...mkBatch("ne", `${NEON}:high`, Array(10).fill(4.5 * MIN)),
    // Astra: 4 tasks (must NOT pool with Opus or Neon; sparse -> insufficient)
    ...mkBatch("as", `${ASTRA}:medium`, Array(4).fill(7 * MIN)),
  ]

  const expected: SavingComparison[] = [
    // Sufficient pairs first, by total comparable count descending, then cheap asc, other asc.
    {
      cheap: DS_FLASH,
      other: OPUS,
      cheapCount: 10,
      otherCount: 12,
      firstSavingMs: 120_000,
      repairMs: 60_000,
      netSavingMs: 60_000,
      verdict: "saved",
    },
    {
      cheap: DS_FLASH,
      other: NEON,
      cheapCount: 10,
      otherCount: 10,
      firstSavingMs: 30_000,
      repairMs: 60_000,
      netSavingMs: -30_000,
      verdict: "outweighed",
    },
    // Insufficient pairs next, same deterministic tie-breaking.
    {
      cheap: DS_PRO,
      other: OPUS,
      cheapCount: 6,
      otherCount: 12,
      firstSavingMs: 180_000,
      repairMs: 0,
      netSavingMs: 180_000,
      verdict: "insufficient",
    },
    {
      cheap: DS_PRO,
      other: NEON,
      cheapCount: 6,
      otherCount: 10,
      firstSavingMs: 90_000,
      repairMs: 0,
      netSavingMs: 90_000,
      verdict: "insufficient",
    },
    {
      cheap: DS_FLASH,
      other: ASTRA,
      cheapCount: 10,
      otherCount: 4,
      firstSavingMs: 180_000,
      repairMs: 60_000,
      netSavingMs: 120_000,
      verdict: "insufficient",
    },
    {
      cheap: DS_PRO,
      other: ASTRA,
      cheapCount: 6,
      otherCount: 4,
      firstSavingMs: 240_000,
      repairMs: 0,
      netSavingMs: 240_000,
      verdict: "insufficient",
    },
  ]

  const snapshot = JSON.stringify(samples)
  const forward = compareEveryday(samples)
  sameJson(forward, expected, "Multi-model comparison must never pool and must use deterministic order")
  need(JSON.stringify(samples) === snapshot, "compareEveryday must not mutate input array")

  // Reversed and interleaved input permutations must yield identical output.
  const reversed = compareEveryday([...samples].reverse())
  sameJson(reversed, expected, "Reversed input must yield identical deterministic order")
  const interleaved = compareEveryday(samples.filter((_, i) => i % 2 === 1).concat(samples.filter((_, i) => i % 2 === 0)))
  sameJson(interleaved, expected, "Interleaved input must yield identical deterministic order")
}

// 11. Purity and policy check on src/model-savings.ts: pure, browser-safe, measured time only.
{
  const src = readFileSync(join(import.meta.dir, "../../src/model-savings.ts"), "utf8")
  need(!/\bfetch\s*\(/.test(src), "src/model-savings.ts must not call fetch")
  need(!/from\s+["']\.\/store/.test(src), "src/model-savings.ts must not import store")
  need(!/from\s+["'](?:node|bun):/.test(src), "src/model-savings.ts must not import node/bun builtins")
  need(!/t3\s*code/i.test(src), "src/model-savings.ts must not mention T3 Code")
  need(!/\b(usd|dollar|price|rental)\b/i.test(src), "src/model-savings.ts must stay in measured time and never infer money")
}

console.log("All model-savings checks passed.")
