/**
 * SSR checks for the History page components (src/web/game/history.tsx):
 * real table with caption and ARIA roles, minutes text for every bar whose parts add up to the whole,
 * 'not known' for quests without events, running/stopped/multi-day/60-quest/expanded states,
 * plain English wording without code words, and the empty-page sentence.
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CAUSES, causeWords, history, partialNote, partWords, past } from "../../src/history.ts"
import type { Happened, Project, Quest, QuestAttribution, Task, User } from "../../src/types.ts"
import { HistoryPage, HistoryTable, HistoryView } from "../../src/web/game/history.tsx"
import { formatAttributionTime } from "../../src/web/game/quest/attribution.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const M = 60_000
const T0 = Date.parse("2026-06-01T10:00:00Z")
const min = (n: number) => T0 + n * M

const project: Project = {
  id: "p1",
  name: "Ichor Test",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "claude/opus:high", leader: "claude/opus:high", party: "claude/sonnet:medium", judge: "claude/opus:high", helper: "claude/haiku:low" },
}

function mkQuest(over: Partial<Quest> & { id: string; n: number }): Quest {
  return {
    project: "p1",
    title: `Quest ${over.n}`,
    goal: `Goal ${over.n}`,
    state: "delivered",
    round: 1,
    at: min(0),
    ended: min(30),
    ...over,
  }
}

function mkTask(over: Partial<Task> & { id: string; quest: string; n: number }): Task {
  return {
    title: `Task ${over.n}`,
    brief: `Do task ${over.n}`,
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    ...over,
  }
}

/** Parses every `.hist-bar-sr` text out of HTML and asserts each bar's part minutes add up to its total. */
function checkAllBarsAddUp(html: string, expectedBars: number, label: string) {
  const matches = [...html.matchAll(/class="sr-only hist-bar-sr">([^<]+)</g)].map(m => m[1]!)
  need(matches.length === expectedBars, `${label}: expected ${expectedBars} bar texts, got ${matches.length}`)
  for (const text of matches) {
    const m = /^Total ([0-9]+(?:\.[0-9]+)?) min: (.+)\.$/.exec(text)
    need(m, `${label}: bar text did not match expected minute format: ${text}`)
    const whole = Number(m[1])
    const items = m[2]!.split(", ")
    need(items.length >= 1, `${label}: bar text had no parts: ${text}`)
    let sum = 0
    for (const item of items) {
      const pm = /^(.+) ([0-9]+(?:\.[0-9]+)?) min$/.exec(item)
      need(pm, `${label}: part item did not have minutes: ${item} in ${text}`)
      sum += Number(pm[2])
    }
    need(Math.abs(sum - whole) < 1e-6, `${label}: parts sum (${sum}) != whole (${whole}) in "${text}"`)
  }
}

// 1. Empty workspace: must show the empty sentence and no table.
{
  const emptyHistory = history([], [], "p1", min(100))
  const html = renderToStaticMarkup(createElement(HistoryView, { projectId: "p1", data: emptyHistory, running: [], now: min(100) }))
  need(html.includes("No finished quests yet, so there is nothing to compare."), "Empty page missing comparison sentence.")
  need(html.includes("No quests yet"), "Empty page missing empty-state heading.")
  need(!html.includes("<table"), "Empty page should not render an empty table.")
}

// 2. Rich dataset: running quest, full-event quest with all 5 causes, no-events quest,
//    no-events-no-runs quest, multi-day quest with tiny sliver, fractional quest, stopped quest, long title.
{
  const fullEvents: Happened[] = [
    { at: min(0), what: "posted" },
    { at: min(0), what: "step", step: "branch" },
    { at: min(1), what: "leader", who: "h1", server: "gamma", model: "claude/opus:high" },
    { at: min(5), what: "planned" },
    { at: min(9), what: "go" }, // 4m owner
    { at: min(9), what: "waits", cause: "quest", why: "After quest 1." },
    { at: min(14), what: "on" }, // 5m quest wait
    { at: min(14), what: "waits", cause: "room", why: "All servers are full." },
    { at: min(17), what: "on" }, // 3m room wait
    { at: min(17), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(25), what: "again", n: 1, server: "gamma", model: "claude/sonnet:medium", cause: "fault", why: "Unit check failed on edge case" }, // 8m building
    { at: min(25), what: "begun", n: 1, server: "delta", model: "claude/sonnet:medium" },
    { at: min(29), what: "again", n: 1, server: "delta", model: "claude/sonnet:medium", cause: "limit", why: "Model reached its limit" }, // 4m repairing
    { at: min(29), what: "waits", cause: "limit", why: "Waiting for quota reset" },
    { at: min(31), what: "on" }, // 2m other
    { at: min(31), what: "begun", n: 1, server: "beta", model: "openai/gpt-5:high" },
    { at: min(34), what: "lost", who: "task", n: 1, server: "beta", model: "openai/gpt-5:high", cause: "server", why: "Server stopped answering" }, // 3m repairing
    { at: min(34), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(36), what: "again", n: 1, server: "gamma", model: "claude/sonnet:medium", cause: "answer", why: "Could not read final reply" }, // 2m repairing
    { at: min(36), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(40), what: "done", n: 1, server: "gamma" }, // 4m repairing
    { at: min(40), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
    { at: min(45), what: "back", n: 1, server: "delta", model: "claude/opus:high", cause: "merge", why: "Branch no longer merges cleanly" }, // 5m judging
    { at: min(45), what: "begun", n: 2, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(48), what: "done", n: 2, server: "gamma" }, // 3m repairing
    { at: min(48), what: "judge", n: 2, server: "delta", model: "claude/opus:high" },
    { at: min(52), what: "passed", n: 2, server: "delta", model: "claude/opus:high" }, // 4m judging
    { at: min(52), what: "pushing" },
    { at: min(55), what: "delivered" }, // 3m live
  ]

  const qFull = mkQuest({ id: "q-full", n: 20, title: "Full quest with all five retry causes", at: min(0), ended: min(55), round: 2, merges: 1, events: fullEvents })
  const qNoEvents = mkQuest({
    id: "q-no-events",
    n: 19,
    title: "Legacy quest without events",
    at: min(100),
    ended: min(140),
    leader: { server: "gamma", thread: "tl", link: "", model: "claude/opus:high", started: min(102), ended: min(108) },
    judge: { server: "delta", thread: "tj", link: "", model: "claude/opus:high", started: min(130), ended: min(135) },
  })
  const qTotallyUnknown = mkQuest({
    id: "q-unknown",
    n: 18,
    title: "Stopped before anything ran",
    state: "stopped",
    at: min(200),
    ended: min(225),
  })
  const qMultiDay = mkQuest({
    id: "q-multiday",
    n: 17,
    title: "A very long quest title that spans over many words and checks wrapping without horizontal overflow across phone and desktop viewports cleanly",
    at: min(300),
    ended: min(300 + 3 * 1440 + 240), // 3 days 4 hours = 4560 min
    events: [
      { at: min(300), what: "posted" },
      { at: min(300), what: "leader", server: "gamma", model: "claude/opus:high" },
      { at: min(300.5), what: "planned" }, // tiny 0.5 min part
      { at: min(300 + 2 * 1440), what: "go" },
      { at: min(300 + 2 * 1440), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(300 + 3 * 1440 + 240), what: "delivered" },
    ],
  })
  const qFractional = mkQuest({
    id: "q-frac",
    n: 16,
    title: "Fractional minutes rounding check",
    at: min(10_000),
    ended: min(10_000) + 756_000, // 12.6 min
    events: [
      { at: min(10_000), what: "posted" },
      { at: min(10_000), what: "leader", server: "gamma", model: "claude/opus:high" },
      { at: min(10_000) + 86_000, what: "planned" }, // 1.4333m
      { at: min(10_000) + 86_000, what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(10_000) + 470_000, what: "done", n: 1, server: "gamma" }, // 6.4m
      { at: min(10_000) + 470_000, what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(10_000) + 756_000, what: "delivered" }, // 4.7667m
    ],
  })
  const qRunning = mkQuest({
    id: "q-run",
    n: 21,
    title: "Currently running quest",
    state: "working",
    at: min(20_000),
    ended: undefined,
    events: [
      { at: min(20_000), what: "posted" },
      { at: min(20_000), what: "leader", server: "gamma", model: "claude/opus:high" },
      { at: min(20_004), what: "planned" },
      { at: min(20_004), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
    ],
  })

  const tasks: Task[] = [
    mkTask({ id: "t-full-1", quest: "q-full", n: 1, tries: 4 }),
    mkTask({ id: "t-full-2", quest: "q-full", n: 2, role: "repair", tries: 1 }),
    mkTask({ id: "t-old-1", quest: "q-no-events", n: 1, run: { server: "gamma", thread: "t1", link: "", model: "claude/sonnet:medium", started: min(112), ended: min(124) } }),
    mkTask({ id: "t-md-1", quest: "q-multiday", n: 1 }),
    mkTask({ id: "t-fr-1", quest: "q-frac", n: 1 }),
    mkTask({ id: "t-run-1", quest: "q-run", n: 1, state: "running" }),
  ]

  const now = min(20_014)
  const quests = [qFull, qNoEvents, qTotallyUnknown, qMultiDay, qFractional, qRunning]
  const h = history(quests, tasks, "p1", now)
  const running = [past(qRunning, tasks.filter(t => t.quest === qRunning.id), now)]

  const html = renderToStaticMarkup(createElement(HistoryView, {
    projectId: "p1",
    data: h,
    running,
    now,
    initialExpanded: ["q-full"],
  }))

  const summary = html.match(/<header class="ghist-topbar"[^>]*>(.*?)<\/header>/s)?.[1] ?? ""
  need(/<a [^>]*href="#hist-quests-head"[^>]*>Jump to quests<\/a>/.test(summary), "Missing History summary shortcut")
  need(/<h2 id="hist-quests-head" tabindex="-1">Single quests<\/h2>/i.test(html), "Single quests must accept focus")

  // Table with caption and restored ARIA roles
  need(html.includes('<table class="hist-table" role="table">'), "Missing real <table> with role=table.")
  need(html.includes("<caption>") && html.includes("</caption>"), "Missing <caption> inside <table>.")
  need(html.includes('role="columnheader"') && html.includes('role="rowheader"') && html.includes('role="cell"'), "Missing restored ARIA table roles.")

  // Still-running quest comes first and is marked with its real group ("Running"), filter tab says "Not finished"
  const table = html.slice(html.indexOf("<table"))
  const runIdx = table.indexOf("Currently running quest")
  const fullIdx = table.indexOf("Full quest with all five retry causes")
  need(runIdx > 0 && fullIdx > runIdx, "Not-finished quest must appear before finished quests.")
  need(html.includes('data-kind="run">Running<'), "Running quest must show the Running group badge.")
  need(html.includes(">Not finished<"), "History filter tab must be labeled 'Not finished'.")
  need(!html.includes("Still running"), "History badge must not say 'Still running'.")
  need(html.includes("Stopped"), "Stopped quest must be marked as stopped.")

  // HistoryPage classifies unfinished quests into Running, Waiting, and Needs you from counts.ts
  const qWait = mkQuest({
    id: "q-wait-hist",
    n: 22,
    title: "Waiting behind another quest",
    state: "working",
    behind: [21],
    at: min(20_005),
    ended: undefined,
    events: [{ at: min(20_005), what: "posted" }, { at: min(20_006), what: "waits", cause: "quest" }],
  })
  const qAsk = mkQuest({
    id: "q-ask-hist",
    n: 23,
    title: "Plan ready for approval",
    state: "asking",
    at: min(20_008),
    ended: undefined,
    events: [{ at: min(20_008), what: "posted" }, { at: min(20_009), what: "planned" }],
  })
  const pageWithGroups = renderToStaticMarkup(createElement(HistoryPage, {
    project: { id: "p1", name: "Lantern", url: "", branch: "main", rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } },
    quests: [...quests, qWait, qAsk],
    tasks,
    now,
  }))
  need(pageWithGroups.includes('data-kind="run">Running<'), "HistoryPage missing Running badge")
  need(pageWithGroups.includes('data-kind="wait">Waiting<'), "HistoryPage missing Waiting badge for behind quest")
  need(pageWithGroups.includes('data-kind="you">Needs you<'), "HistoryPage missing Needs you badge for asking quest")
  need(pageWithGroups.includes("Not finished"), "HistoryPage missing Not finished filter tab")

  // Every bar has its minutes text and parts add up to the whole
  checkAllBarsAddUp(html, 6, "rich dataset")

  // Quest without events shows 'not known' and notes early steps were not written down
  need(html.includes("not known"), "Missing 'not known' inside dashed segment for quest without events.")
  need(html.includes("Not known 17 min") && html.includes("Not known 25 min"), "Missing 'Not known' minutes text for quests without events.")
  need(html.includes(partialNote), "Missing one-line note that early steps were not written down for old quests.")
  // New preparing ("Getting ready") part has its own SVG pattern and label
  need(html.includes("-preparing\"") && html.includes(partWords.preparing), "Missing 'Getting ready' pattern and label on History page.")

  // Multi-day duration formatted cleanly
  need(html.includes("3 days 4 h"), "Multi-day quest duration missing.")

  // All 5 causes appear in the reasons section with quest links
  for (const c of CAUSES) {
    need(html.includes(causeWords[c]), `Missing cause word "${causeWords[c]}" in rendered HTML.`)
  }
  need(html.includes('href="#w/p1/quest/q-full"'), "Missing quest link using questPath format.")

  // Expanded row details for q-full: parts, second tries, runs with model and server
  need(html.includes("Unit check failed on edge case"), "Expanded row missing retry note.")
  need(html.includes("Branch no longer merges cleanly"), "Expanded row missing judge back note.")
  need(html.includes("opus (high)") && html.includes("gamma") && html.includes("delta"), "Expanded row missing run model/server details.")

  // Legend and scale explanation above the table
  need(html.includes("Each bar shows the full time of its quest"), "Missing explanation of bar length meaning.")
  need(html.indexOf('aria-label="Time bar legend"') < html.indexOf("<table"), "Legend must stand above the table.")

  // Plain English check: no stray bare 'tries' (only 'second tries')
  const plainText = html.replace(/<[^>]+>/g, " ")
  const bareTries = plainText.match(/(?<!second )\btries\b/gi)
  need(!bareTries, `Found bare code-word 'tries' in rendered text: ${bareTries?.join(", ")}`)
}

// 3. Direct HistoryTable component test with 60 quests + comparison of 10 vs 3 + HistoryPage wrapper.
{
  const quests60: Quest[] = []
  for (let i = 1; i <= 60; i++) {
    const start = min(i * 100)
    quests60.push(mkQuest({
      id: `q-${i}`,
      n: i,
      title: `Quest number ${i}`,
      at: start,
      ended: start + 20 * M,
      events: [
        { at: start, what: "posted" },
        { at: start, what: "leader", server: "gamma", model: "claude/opus:high" },
        { at: start + 4 * M, what: "planned" },
        { at: start + 4 * M, what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
        { at: start + 15 * M, what: "done", n: 1, server: "gamma" },
        { at: start + 15 * M, what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
        { at: start + 20 * M, what: "delivered" },
      ],
    }))
  }

  const h60 = history(quests60, [], "p1", min(7000))
  const tableHtml = renderToStaticMarkup(createElement(HistoryTable, { projectId: "p1", rows: h60.quests, now: min(7000) }))
  checkAllBarsAddUp(tableHtml, 10, "60 quests first page")
  need(tableHtml.includes("Show older"), "60 quests must show 'Show older' button after first 10 rows.")
  need(tableHtml.includes("Quest 60:") && !tableHtml.includes("Quest 50:"), "First page of 60 quests must show newest 10 only.")

  // 13 quests -> comparison mentions 10 vs 3
  const page13Html = renderToStaticMarkup(createElement(HistoryPage, { project, quests: quests60.slice(0, 13), tasks: [], now: min(7000) }))
  need(page13Html.includes("Compared the last 10 quests with the 3 before."), "13 quests must say how many earlier quests were compared.")
  checkAllBarsAddUp(page13Html, 10, "13 quests HistoryPage")

  // The newest ten include nine 20-minute quests and one unrecorded 120-minute quest.
  // Unknown has a zero median and Building has an 11-minute median. Neither is a group total.
  const unrecorded = mkQuest({ id: "no-events", n: 61, at: min(6100), ended: min(6220) })
  const splitHtml = renderToStaticMarkup(createElement(HistoryPage, {
    project, quests: [...quests60, unrecorded], tasks: [], now: min(7000),
  }))
  const panel = splitHtml.match(/<section[^>]*aria-labelledby="ghist-q2"[^>]*>([\s\S]*?)<\/section>/)?.[1]
  need(panel && panel.includes(">5 h total<"), "Recent time split should show 300 minutes across the newest ten quests")
  const rows = panel.match(/<li class="ghist-phase-row">[\s\S]*?<\/li>/g) ?? []
  const expected = { unknown: 120, building: 9 * 11, judging: 9 * 5, planning: 9 * 4 }
  need(rows.length === 4, "Expected all four phases of the recent quests")
  for (const [part, minutes] of Object.entries(expected)) {
    const row = rows.find(r => r.includes(`data-part="${part}"`))
    const pct = Math.round(minutes / 300 * 100)
    need(row?.includes(`<strong>${pct}%</strong><small>${minutes} min</small>`),
      `Expected ${part} to show ${pct}% and ${minutes} min of the 300 min total, got ${row}`)
  }

  // 1 quest -> nothing earlier to compare yet, and no partial note when first event is posted
  const page1Html = renderToStaticMarkup(createElement(HistoryPage, { project, quests: quests60.slice(0, 1), tasks: [], now: min(7000) }))
  need(page1Html.includes("nothing earlier to compare yet"), "1 quest must say there is nothing earlier to compare yet.")
  need(!page1Html.includes(partialNote), "Quest starting with posted must not show missing-early-steps note.")
  checkAllBarsAddUp(page1Html, 1, "1 quest HistoryPage")
}

// 4. Small quest badge + wish to live time, and "large" event with zero unknown time.
{
  const qSmall = mkQuest({
    id: "q-small-hist",
    n: 50,
    title: "Small colour tweak",
    small: true,
    wished: min(0),
    at: min(2),
    ended: min(8),
    events: [
      { at: min(2), what: "posted" },
      { at: min(2), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(5), what: "done", n: 1, server: "gamma" },
      { at: min(5), what: "judge", n: 1, server: "delta", model: "claude/opus:medium" },
      { at: min(7), what: "passed", n: 1, server: "delta", model: "claude/opus:medium" },
      { at: min(7), what: "pushing" },
      { at: min(8), what: "delivered" },
    ],
  })
  const qLarge = mkQuest({
    id: "q-large-hist",
    n: 51,
    title: "Escalated to a Leader",
    large: { why: "Touches auth.", at: min(14) },
    at: min(10),
    ended: min(24),
    events: [
      { at: min(10), what: "posted" },
      { at: min(10), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(14), what: "large", why: "Touches auth." },
      { at: min(16), what: "leader", who: "h1", server: "delta", model: "claude/opus:high" },
      { at: min(19), what: "planned" },
      { at: min(19), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(24), what: "delivered" },
    ],
  })
  const hSmall = history([qSmall, qLarge], [], "p1", min(30))
  const html = renderToStaticMarkup(createElement(HistoryView, { projectId: "p1", data: hSmall, running: [], now: min(30) }))
  need(html.includes('data-kind="small">Small<'), "History page missing Small badge for small quest.")
  need(html.includes("wish to live 8 min"), "History page missing wish to live time for delivered small quest.")
  need(!html.includes("Not known"), "History page must not show Not known for small or large-event quests.")
  checkAllBarsAddUp(html, 2, "small and large quests")
}

// 5. Verified human attribution inside expanded Single quests rows:
//    exact quest association (same-project only), exact labels/names/times/order,
//    repeated refinements, hidden/blank/invalid omission, collapsed compactness,
//    direct History style loading, and intact table controls.
{
  const EQUAL_AT = Date.UTC(2026, 11, 27, 14, 15, 0)
  const EARLIER_AT = EQUAL_AT - 2 * 60 * 60_000
  const LATER_AT = EQUAL_AT + 45 * 60_000
  const LONG_NAME = "Alexandria Bartholomew-Montgomery-Fitzgerald the Third of Lantern Works"
  const HIDDEN_ID = "u-hidden-private"

  const visibleUsers: readonly Pick<User, "id" | "name">[] = [
    { id: "u-req", name: "Ada Lovelace" },
    { id: "u-cre", name: "Grace Hopper" },
    { id: "u-long", name: LONG_NAME },
    { id: "u-blank", name: "   " },
  ]

  const attrRows: QuestAttribution[] = [
    { role: "requester", by: "u-req", at: EARLIER_AT },
    { role: "creator", by: "u-cre", at: EQUAL_AT },
    { role: "contributor", by: "u-long", at: EQUAL_AT },
    { role: "contributor", by: "u-long", at: LATER_AT },
    { role: "contributor", by: HIDDEN_ID, at: LATER_AT },
    { role: "contributor", by: "u-blank", at: LATER_AT },
    { role: "contributor", by: "u-cre", at: Number.NaN },
  ]

  const qWithAttrib = mkQuest({
    id: "q-hist-attrib",
    n: 95,
    title: "Quest with verified contributors",
    at: EARLIER_AT,
    ended: LATER_AT + 10 * M,
    attribution: attrRows,
  })
  const qHistorical = mkQuest({
    id: "q-hist-legacy",
    n: 94,
    title: "Historical quest without attribution",
    at: EARLIER_AT - 60 * M,
    ended: EARLIER_AT - 30 * M,
  })
  const qHiddenOnly = mkQuest({
    id: "q-hist-hidden",
    n: 93,
    title: "Quest with unresolved attribution only",
    at: EARLIER_AT - 120 * M,
    ended: EARLIER_AT - 90 * M,
    attribution: [
      { role: "requester", by: HIDDEN_ID, at: EARLIER_AT },
      { role: "contributor", by: "u-blank", at: EQUAL_AT },
    ],
  })
  // Same id as qHistorical but in another project: must not leak into p1.
  const qOtherProject = mkQuest({
    id: "q-hist-legacy",
    project: "p-other",
    n: 1,
    title: "Other project quest",
    at: EARLIER_AT,
    ended: EQUAL_AT,
    attribution: [{ role: "requester", by: "u-req", at: EARLIER_AT }],
  })

  const quests = [qWithAttrib, qHistorical, qHiddenOnly, qOtherProject]
  const h = history(quests, [], "p1", LATER_AT + 20 * M)

  const errors: string[] = []
  const origError = console.error
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
  let expandedHtml = ""
  let collapsedHtml = ""
  let pageHtml = ""
  try {
    expandedHtml = renderToStaticMarkup(createElement(HistoryTable, {
      projectId: "p1",
      rows: h.quests,
      quests,
      users: visibleUsers,
      now: LATER_AT + 20 * M,
      initialExpanded: ["q-hist-attrib", "q-hist-legacy", "q-hist-hidden"],
    }))
    collapsedHtml = renderToStaticMarkup(createElement(HistoryTable, {
      projectId: "p1",
      rows: h.quests,
      quests,
      users: visibleUsers,
      now: LATER_AT + 20 * M,
    }))
    pageHtml = renderToStaticMarkup(createElement(HistoryPage, {
      project,
      quests,
      tasks: [],
      users: visibleUsers,
      now: LATER_AT + 20 * M,
    }))
  } finally {
    console.error = origError
  }
  const keyErrors = errors.filter(e => /same key|duplicate key|unique "key"/i.test(e))
  need(keyErrors.length === 0, `History attribution produced duplicate React key warnings: ${keyErrors.join(" | ")}`)

  // Collapsed table stays compact with no attribution list or empty heading.
  need(!collapsedHtml.includes("gq-attrib"), "Collapsed History rows must not render attribution lists.")
  need(!collapsedHtml.includes("<h3>Who</h3>"), "Collapsed History rows must not render an empty Who heading.")

  // Direct HistoryPage visit loads shared attribution CSS independently of Details.
  need(pageHtml.includes(".gq-attrib"), "HistoryPage must load shared .gq-attrib styles directly.")

  // Table semantics and controls remain intact.
  need(expandedHtml.includes('<table class="hist-table" role="table">'), "Attribution fixture: table role intact.")
  need(expandedHtml.includes("<caption>"), "Attribution fixture: table caption intact.")
  need(expandedHtml.includes('aria-expanded="true"') && expandedHtml.includes('aria-controls="hist-detail-q-hist-attrib"'), "Attribution fixture: row toggle ARIA intact.")
  need(expandedHtml.includes('href="#w/p1/quest/q-hist-attrib"'), "Attribution fixture: quest link intact.")
  need(pageHtml.includes("Filter quests"), "Attribution fixture: filter tabs intact.")

  const detailOf = (id: string): string => {
    const m = expandedHtml.match(new RegExp(`<tr id="hist-detail-${id}"[^>]*>[\\s\\S]*?<\\/tr>`))
    need(m, `Missing expanded detail row for ${id}`)
    return m[0]!
  }

  // Attributed quest shows exact visible entries in order with semantic <time> elements.
  const attribDetail = detailOf("q-hist-attrib")
  const listMatch = attribDetail.match(/<ul[^>]*class="gq-attrib"[^>]*aria-label="Attribution"[^>]*>([\s\S]*?)<\/ul>/)
  need(listMatch, "Expanded attributed quest missing <ul class='gq-attrib' aria-label='Attribution'>.")
  need(attribDetail.includes("<h3>Who</h3>"), "Expanded attributed quest missing Who heading.")
  const itemMatches = [...listMatch[1]!.matchAll(/<li[^>]*data-role="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)]
  const expected: { role: QuestAttribution["role"]; label: string; name: string; at: number }[] = [
    { role: "requester", label: "Requested by", name: "Ada Lovelace", at: EARLIER_AT },
    { role: "creator", label: "Created by", name: "Grace Hopper", at: EQUAL_AT },
    { role: "contributor", label: "Contributed by", name: LONG_NAME, at: EQUAL_AT },
    { role: "contributor", label: "Contributed by", name: LONG_NAME, at: LATER_AT },
  ]
  need(itemMatches.length === expected.length, `Expected ${expected.length} visible attribution rows, got ${itemMatches.length}.`)
  for (let i = 0; i < expected.length; i++) {
    const want = expected[i]!
    const gotRole = itemMatches[i]![1]!
    const body = itemMatches[i]![2]!
    need(gotRole === want.role, `Attribution row ${i}: expected role ${want.role}, got ${gotRole}.`)
    need(body.includes(want.label), `Attribution row ${i}: missing label "${want.label}".`)
    need(body.includes(want.name), `Attribution row ${i}: missing name "${want.name}".`)
    need(body.toLowerCase().includes(`datetime="${new Date(want.at).toISOString().toLowerCase()}"`), `Attribution row ${i}: missing ISO datetime.`)
    need(body.includes(formatAttributionTime(want.at)), `Attribution row ${i}: missing formatted local time.`)
  }
  need(!expandedHtml.includes(HIDDEN_ID), "Hidden user id must not leak into History HTML.")

  // Absent and unresolved-only quests omit the attribution list and Who heading; cross-project quest does not leak.
  for (const id of ["q-hist-legacy", "q-hist-hidden"]) {
    const d = detailOf(id)
    need(!d.includes("gq-attrib"), `${id}: must not render attribution list without visible evidence.`)
    need(!d.includes("<h3>Who</h3>"), `${id}: must not render empty Who heading without visible evidence.`)
  }
}

console.log("All History page SSR checks passed (table+caption, bar sums, not known, 60 quests, running/stopped/multi-day, empty, comparison & small/large).")
