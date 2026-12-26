import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ModelReport } from "../../src/model-history.ts"
import type { SavingComparison } from "../../src/model-savings.ts"
import { BALANCED } from "../../src/model-sets.ts"
import { ModelHistory } from "../../src/web/game/model-report.tsx"
import { ModelSettings } from "../../src/web/model-settings.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function includes(text: string, ...expected: string[]) {
  for (const word of expected) need(text.includes(word), `Missing "${word}" in ${text}`)
}

const empty: ModelReport = { questCount: 0, taskCount: 0, unknownFinished: 0, rows: [], samples: [] }
function render(report: ModelReport, comparisons?: SavingComparison[]) {
  return renderToStaticMarkup(createElement(ModelHistory, {
    workspace: "Forge", report, name: model => model, comparisons,
  })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
}

const settings = renderToStaticMarkup(createElement(ModelSettings, {
  p: { id: "p1", name: "Forge", url: "https://example.invalid/forge.git", branch: "main",
    rule: "any", servers: [], push: "ask", models: { ...BALANCED } },
  catalog: { list: undefined, models: [], servers: [], at: 0, loading: false, refreshing: false, error: "" },
}))
includes(settings, "Everyday time savings", "Ready sets", "The party", "When a model has reached its limit", "Work by model")
includes(render(empty), "Workspace Forge", "0 recent delivered quests (up to 50)", "0 completed builder and repair tasks",
  "No completed builder or repair tasks yet.", "Insufficient evidence to compare models.", "Tokens and cost were not recorded.")

const retired = "old/" + "LongModelName".repeat(18)
const sparse = { model: retired, finished: 7, started: 9, firstTry: 6, repaired: 3,
  repairTasks: 2, measuredMs: 0, timedAttempts: 0, attempts: 11 }
const few = render({ ...empty, questCount: 6, taskCount: 9, unknownFinished: 2, rows: [sparse] })
includes(few, retired, "6 recent delivered quests", "Unknown finishing model 2 of 9", "Finished 7 of 9",
  "Repair tasks finished 2", "Started 9", "Passed first try 6 of 9", "Needed retries 3 of 9",
  "Measured time Unavailable", "Attempts timed 0 of 11")
need(!few.includes("%"), "No rates below ten")

const rows = Array.from({ length: 30 }, (_, i) => ({ ...sparse, model: `retired/model-${i}`, started: 1,
  finished: 1, firstTry: 1, repaired: 0, repairTasks: 0, attempts: 1 }))
const full: ModelReport = { ...empty, questCount: 50, taskCount: 50, unknownFinished: 1, rows: [
  { ...sparse, model: "A", started: 10, finished: 9, firstTry: 8, repaired: 2, measuredMs: 3723000, timedAttempts: 8 },
  { ...sparse, model: "B", started: 9, finished: 10 }, ...rows,
] }
const many = render(full)
includes(many, "50 recent delivered quests (up to 50)", "50 completed builder and repair tasks",
  "Unknown finishing model 1 of 50", "Finished 9 of 50 Repair tasks", "Passed first try 8 of 10 (80%)",
  "Needed retries 2 of 10 (20%)", "Measured time 1 h 2 min 3 s", "Attempts timed 8 of 11",
  "Finished 10 of 50 (20%)", "Passed first try 6 of 9 Needed retries", "retired/model-29")

// Exercise the actual comparison through the page when only Opus retries.
const samples = Array.from({ length: 10 }, (_, i) => [
  { quest: `ds-${i}`, model: "opencode/deepseek-flash", firstMs: 60_000, totalMs: 60_000, complete: true },
  { quest: `op-${i}`, model: "claudeAgent/claude-opus", firstMs: 120_000, totalMs: 300_000, complete: true },
]).flat()
includes(render({ ...full, samples }), "opencode/deepseek-flash (10) vs claudeAgent/claude-opus (10)",
  "First attempt 1 min faster.", "Repairs and handoffs took 3 min less.", "Saved 4 min per task overall.")

const pair: SavingComparison = { cheap: "Swift", other: "Strong", cheapCount: 12, otherCount: 14,
  firstSavingMs: 45000, repairMs: 15000, netSavingMs: 30000, verdict: "saved" }
const saved = render(full, [pair])
includes(saved, "Small quests with one builder", "average time per task including repairs and handoffs",
  "Swift (12) vs Strong (14)", "Saved 30 s per task overall.", "First attempt 45 s faster.", "Repairs and handoffs took 15 s more.")
includes(render(full, [pair, { ...pair, other: "Other", verdict: "outweighed", repairMs: 65000, netSavingMs: -20000 }]),
  "Swift (12) vs Other (14)", "Repairs outweighed the time saved.", "Each task took 20 s longer overall.", "1 min 5 s more")
includes(render(full, [{ ...pair, verdict: "even", repairMs: 45000, netSavingMs: 0 }]), "Tied overall after repairs and handoffs.")
includes(render(full, [{ ...pair, verdict: "slower", firstSavingMs: -10000, netSavingMs: -25000 }]),
  "Slower on the first attempt.", "Overall 25 s slower.")
const insufficient = render(full, [{ ...pair, verdict: "insufficient", cheapCount: 9 }])
includes(insufficient, "Swift (9) vs Strong (14)", "Insufficient evidence to compare these models.")
need(!insufficient.includes("30 s") && !insufficient.includes("45 s"), "No savings claim for sparse comparisons")
console.log("Models shows workspace totals, attribution, timing coverage, rate thresholds and all five time comparisons.")
