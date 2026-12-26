/**
 * Verifies every place where "Teach" joins the rest of Ichor:
 * - Both settings tabs (#settings/teach and #w/ID/setup/teach), their order and summaries.
 * - Search finds both tabs for "astra" and "which model" for the owner, and none for a member or guest.
 * - Old p.routing text shows word for word under "Your earlier words" on the God's Teach tab.
 * - ModelPick and ModelSettings both hold the Teach link, and tapping it on a 390 px phone sheet
 *   closes the sheet, arrives at Teach, and lets Back return cleanly.
 * - A part with a chosen-by rule shows it on the quest page (above the result) and in TaskList (above facts).
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { BALANCED } from "../../src/model-sets.ts"
import { rulesFor } from "../../src/teach.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import { ModelSettings } from "../../src/web/model-settings.tsx"
import { ModelPick, type ModelsHook } from "../../src/web/models.tsx"
import { parseRoute } from "../../src/web/routes.ts"
import { find } from "../../src/web/settings/find.ts"
import { addressOf, type Seen } from "../../src/web/settings/tab.ts"
import { tabs } from "../../src/web/settings/tabs.ts"
import { EarlierWords, teach, teachHere } from "../../src/web/settings/tabs/teach.tsx"
import { TaskList } from "../../src/web/tasks.tsx"
import { TeachLink } from "../../src/web/teach/link.tsx"
import { TaskRule } from "../../src/web/teach/why.tsx"
import { findChromium, startIchor, withPage } from "../page-kit.ts"
import { enter } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

const REPO = resolve(import.meta.dir, "../..")
const OLD_ROUTING = "Use Neon for benchmarks, Astra for UI pages, and Opus for tricky engine work."
const RULE_TEXT = "UI and pages"

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

const stripHtml = (html: string) => html
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
  .replace(/&nbsp;/g, " ")
  .replace(/&rarr;/g, "→")
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&amp;/g, "&")
  .replace(/\s+/g, " ")
  .trim()

const emptyCatalog: ModelsHook = {
  list: undefined,
  models: [],
  servers: [],
  at: 0,
  loading: false,
  refreshing: false,
  error: "",
}

const baseProject: Project = {
  id: "harbor",
  name: "Harbor",
  url: "git@github.com:made-up/harbor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { ...BALANCED },
  routing: OLD_ROUTING,
  fallback: "ask",
}

const seen = (role: Seen["role"], p?: Project): Seen => ({
  role,
  p,
  live: { project: [], room: [], settings: [], server: [], habit: [] },
} as unknown as Seen)

// --- 1. Tabs, placement, addresses, summaries, and search ---

const voiceIdx = tabs.findIndex(t => t.place === "ichor" && t.id === "voice")
const teachAllIdx = tabs.findIndex(t => t.place === "ichor" && t.id === "teach")
const modelsIdx = tabs.findIndex(t => t.place === "god" && t.id === "models")
const teachGodIdx = tabs.findIndex(t => t.place === "god" && t.id === "teach")

need(voiceIdx >= 0 && teachAllIdx === voiceIdx + 1, "Teach (all Gods) must sit right after Voice.")
need(modelsIdx >= 0 && teachGodIdx === modelsIdx + 1, "Teach (one God) must sit right after Models.")
need(teach.who === "owner" && teachHere.who === "owner", "Both Teach tabs must be owner-only.")

const allAddr = addressOf("ichor", undefined, "teach")
const godAddr = addressOf("god", "harbor", "teach")
need(allAddr === "settings/teach", `Unexpected all-Gods Teach address: ${allAddr}`)
need(godAddr === "w/harbor/setup/teach", `Unexpected God Teach address: ${godAddr}`)
const rAll = parseRoute(`#${allAddr}`)
const rGod = parseRoute(`#${godAddr}`)
need(rAll.matched && rAll.at === "settings" && rAll.id === "teach", "Route #settings/teach did not resolve.")
need(rGod.matched && rGod.at === "w" && rGod.id === "harbor" && rGod.view === "setup" && rGod.quest === "teach", "Route #w/harbor/setup/teach did not resolve.")

const defaultRules = rulesFor(undefined, undefined)
need(defaultRules.length > 0, "rulesFor() must return default model rules.")
const expectedNow = `${defaultRules.length} ${defaultRules.length === 1 ? "model" : "models"}`
need(teach.now?.(seen("owner")) === expectedNow, `Unexpected Teach summary: ${teach.now?.(seen("owner"))}`)
need(teachHere.now?.(seen("owner", baseProject)) === "As for all Gods", `Expected "As for all Gods", got ${teachHere.now?.(seen("owner", baseProject))}`)
const ownProject: Project = { ...baseProject, teach: defaultRules.slice(0, 1) }
need(teachHere.now?.(seen("owner", ownProject)) === "Own rules", `Expected "Own rules", got ${teachHere.now?.(seen("owner", ownProject))}`)

for (const query of ["astra", "which model"]) {
  const ownerHits = find(tabs, query, seen("owner", baseProject)).filter(h => h.tab.id === "teach")
  need(ownerHits.some(h => h.tab.place === "ichor"), `Owner search "${query}" did not find Ichor Teach tab.`)
  need(ownerHits.some(h => h.tab.place === "god"), `Owner search "${query}" did not find God Teach tab.`)
  for (const role of ["member", "guest"] as const) {
    const blocked = find(tabs, query, seen(role, baseProject)).filter(h => h.tab.id === "teach")
    need(blocked.length === 0, `${role} search "${query}" must find no Teach tab, found ${blocked.length}.`)
  }
}

// --- 2. Old p.routing word-for-word, TeachLink in picker & Models tab, and TaskRule placement (SSR) ---

const wordsHtml = renderToStaticMarkup(createElement(EarlierWords, { p: baseProject, catalog: emptyCatalog }))
need(wordsHtml.includes(OLD_ROUTING), "Old p.routing text must show word for word on the Teach tab.")
need(wordsHtml.includes('maxLength="2000"'), "Your earlier words must allow up to 2000 characters.")

const emptyWordsHtml = renderToStaticMarkup(createElement(EarlierWords, { p: { ...baseProject, routing: "" }, catalog: emptyCatalog }))
need(emptyWordsHtml.includes("<textarea") && /cards.*enough/i.test(emptyWordsHtml), "Empty earlier words must say the cards are enough while keeping the field writable.")

const linkHtml = renderToStaticMarkup(createElement(TeachLink, { project: "harbor" }))
const hrefMatch = /href="([^"]+)"/.exec(linkHtml)
need(hrefMatch?.[1] && hrefMatch[1].includes("w/harbor/setup/teach"), `TeachLink did not point to #w/harbor/setup/teach: ${linkHtml}`)
const expectedHref = hrefMatch[1]

const pickerHtml = renderToStaticMarkup(createElement(ModelPick, {
  value: BALANCED.party,
  onPick: () => {},
  label: "Model of the Party",
  project: "harbor",
  catalog: emptyCatalog,
  history: {},
  defaultOpen: true,
}))
const footIdx = pickerHtml.indexOf('class="mp-foot"')
const linkInPickerIdx = pickerHtml.indexOf(expectedHref, Math.max(0, footIdx))
need(footIdx >= 0 && linkInPickerIdx > footIdx, "ModelPick footer must hold TeachLink.")

const modelsTabHtml = renderToStaticMarkup(createElement(ModelSettings, { p: baseProject, catalog: emptyCatalog, history: {} }))
need(modelsTabHtml.includes(expectedHref), "ModelSettings must hold TeachLink.")
need(!modelsTabHtml.includes("Put in the example"), "ModelSettings must no longer render Put in the example.")

// Build a task fixture that triggers TaskRule regardless of the exact field name chosen on Task.
const BASE_TASK_KEYS = new Set([
  "id", "quest", "n", "title", "plain", "brief", "role", "model", "done_means", "prove", "proofs",
  "base", "files", "after", "held", "state", "run", "check", "checked", "notes", "tries", "tried",
  "commit", "result", "summary", "suggests", "why",
])

function buildRuledTask(base: Task): { task: Task; html: string; text: string } {
  const whySrc = readFileSync(join(REPO, "src/web/teach/why.tsx"), "utf8")
  const foundProps: string[] = []
  for (const m of whySrc.matchAll(/\bt\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
    const k = m[1]!
    if (!BASE_TASK_KEYS.has(k) && !foundProps.includes(k)) foundProps.push(k)
  }
  const candidates = [
    ...foundProps,
    "rule", "modelRule", "model_rule", "whyModel", "modelWhy", "teach", "chosen", "reason", "byRule", "matched",
  ]
  const unique = [...new Set(candidates)]
  const firstRule = defaultRules[0] as unknown as Record<string, unknown> | undefined
  const firstRuleId = typeof firstRule?.id === "string" ? firstRule.id : "ui"

  const tryRender = (candidate: Record<string, unknown>): { task: Task; html: string; text: string } | undefined => {
    try {
      const html = renderToStaticMarkup(createElement(TaskRule, { t: candidate as unknown as Task }))
      const text = stripHtml(html)
      if (text) return { task: candidate as unknown as Task, html, text }
    } catch {}
    return undefined
  }

  for (const k of unique) {
    const hit = tryRender({ ...base, [k]: RULE_TEXT })
    if (hit) return hit
  }
  const rich = {
    id: firstRuleId,
    rule: RULE_TEXT,
    what: RULE_TEXT,
    why: RULE_TEXT,
    name: RULE_TEXT,
    label: RULE_TEXT,
    text: RULE_TEXT,
    about: RULE_TEXT,
    for: RULE_TEXT,
    model: base.model,
    from: BALANCED.party,
    instead: BALANCED.party,
  }
  for (const k of unique) {
    const hit = tryRender({ ...base, [k]: rich })
    if (hit) return hit
  }
  if (foundProps.length > 1) {
    const combined: Record<string, unknown> = { ...base }
    for (const k of foundProps) combined[k] = RULE_TEXT
    const hit = tryRender(combined)
    if (hit) return hit
  }
  if (firstRule) {
    for (const k of unique) {
      const hit = tryRender({ ...base, [k]: firstRule }) ?? tryRender({ ...base, [k]: firstRuleId })
      if (hit) return hit
    }
  }
  throw new Error(`Could not produce visible output from TaskRule({ t }) using fields ${unique.join(", ")}`)
}

const now = Date.now()
const baseTask: Task = {
  id: "t-ui-1",
  quest: "q-teach-1",
  n: 1,
  title: "Polish start page",
  brief: "Make the start page nicer.",
  role: "builder",
  model: "codex/gpt-6.3-astra:high",
  after: [],
  state: "done",
  tries: 1,
  result: "Start page updated.",
}
const ruled = buildRuledTask(baseTask)
need(ruled.text.length > 0, "TaskRule must render visible rule text for a task with a rule.")

const sampleQuest: Quest = {
  id: "q-teach-1",
  n: 1,
  project: "harbor",
  title: "Polish start page",
  goal: "Make the start page nicer.",
  state: "working",
  round: 1,
  at: now - 300_000,
}

const taskListHtml = renderToStaticMarkup(createElement(TaskList, { q: sampleQuest, tasks: [ruled.task] }))
const ruleRawIdx = taskListHtml.indexOf(ruled.html)
const factsIdxInList = taskListHtml.indexOf("task-raw-facts")
need(ruleRawIdx >= 0, `TaskList must render TaskRule output ("${ruled.text}").`)
need(factsIdxInList > 0 && ruleRawIdx < factsIdxInList, "TaskRule must appear above the list of facts in TaskList.")

const questSrc = readFileSync(join(REPO, "src/web/game/quest.tsx"), "utf8")
need(questSrc.includes("{!guest && <TaskRule t={selectedTask} />}"), "quest.tsx must show <TaskRule t={selectedTask} /> only for non-guests.")

// --- 3. Real headless Chromium verification ---

if (!findChromium()) {
  console.log(`Teach places: ${passed} checks (no Chromium here, browser step skipped).`)
  process.exit(0)
}

const H = 3_600_000
const users = [
  { id: "owner", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 },
  { id: "mem", name: "Mika", email: "mika@example.invalid", role: "guest", at: 1 },
]

const ichor = await startIchor({
  docs: [
    ...users.map(u => ({ kind: "user", id: u.id, doc: u as unknown as Record<string, unknown> })),
    { kind: "project", id: "harbor", doc: { ...baseProject, members: ["mem"] } as unknown as Record<string, unknown> },
    { kind: "quest", id: sampleQuest.id, doc: sampleQuest as unknown as Record<string, unknown> },
    { kind: "task", id: ruled.task.id, doc: ruled.task as unknown as Record<string, unknown> },
    {
      kind: "settings",
      id: "main",
      doc: {
        id: "main",
        rent: { on: false, most: 2, day_usd: 1, month_usd: 10, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 },
      },
    },
  ],
  env: { ICHOR_TEST: "1", ICHOR_OWNER: "o@example.invalid" },
  beforeStart(home) {
    const db = new Database(join(home, "auth.db"), { create: true })
    db.run("CREATE TABLE sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
    for (const u of users) {
      db.run("INSERT INTO sessions VALUES (?, ?, ?, 'ts', ?)", [createHash("sha256").update(u.id).digest("hex"), u.id, u.email, now + 10 * H])
    }
    db.close()
  },
})

try {
  await withPage({}, async page => {
    // Desktop: old p.routing shows word for word, Models tab link leads to Teach, and #settings/teach opens.
    await size(page, 1440)
    await enter(page, ichor.url, "owner", "w/harbor/setup/teach")
    await page.waitFor(`!!document.querySelector('.st-main[data-tab="teach"] [data-setting="words"] textarea')`, { label: "God Teach tab words" })
    const shownWords = await page.eval<string>(`document.querySelector('[data-setting="words"] textarea').value`)
    need(shownWords === OLD_ROUTING, `Old p.routing changed on Teach tab: ${JSON.stringify(shownWords)}`)

    await page.eval(`location.hash = "settings/teach"`)
    await page.waitFor(`!!document.querySelector('.st-main[data-tab="teach"] [data-setting="cards"]') && !!document.querySelector('.st-main[data-tab="teach"] [data-setting="try"]')`, { label: "Ichor Teach tab" })
    passed++

    await page.eval(`location.hash = "w/harbor/setup/models"`)
    await page.waitFor(`!!document.querySelector('.ms-teach a[href*="teach"]')`, { label: "Teach link in ModelSettings" })
    await page.eval(`document.querySelector('.ms-teach a[href*="teach"]').click()`)
    await page.waitFor(`location.hash === "#w/harbor/setup/teach" && !!document.querySelector('.st-main[data-tab="teach"]')`, { label: "ModelSettings link arrives at Teach" })
    passed++

    // Phone 390px: tapping Teach link inside the model picker closes sheet, arrives at Teach, and Back works.
    await size(page, 390)
    await page.eval(`location.hash = "w/harbor/setup/models"`)
    await page.waitFor(`!!document.querySelector(".ms-section .mp-trigger")`, { label: "Models tab on phone" })
    await page.eval(`document.querySelector(".ms-section .mp-trigger").click()`)
    await page.waitFor(`!!document.querySelector('.mp-sheet .mp-foot a[href*="teach"]')`, { label: "Teach link in phone picker footer" })
    const pickerNoOverflow = await page.eval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth && document.querySelector(".mp-sheet").scrollWidth <= window.innerWidth`)
    need(pickerNoOverflow, "Phone model picker with Teach link overflows sideways.")
    await page.eval(`document.querySelector('.mp-sheet .mp-foot a[href*="teach"]').click()`)
    await page.waitFor(`location.hash === "#w/harbor/setup/teach" && !document.querySelector(".mp-sheet") && !document.body.dataset.mpOpen && !!document.querySelector('.st-main[data-tab="teach"]')`, { label: "Phone picker link closes sheet and arrives at Teach" })
    passed++

    await page.eval(`history.back()`)
    await page.waitFor(`location.hash === "#w/harbor/setup/models" && !!document.querySelector(".ms-section") && !document.querySelector(".mp-sheet")`, { label: "Back from Teach returns to Models with sheet closed" })
    passed++

    // Quest page at 390px: a part with a rule shows it directly above the result.
    await page.eval(`location.hash = "w/harbor/quest/${sampleQuest.id}"`)
    await page.waitFor(`!!document.querySelector('.gq-node[data-n="1"]')`, { label: "Part #1 on quest page" })
    await page.eval(`document.querySelector('.gq-node[data-n="1"]').click()`)
    await page.waitFor(`!!document.querySelector(".gq-part-detail")`, { label: "Part #1 details open" })
    const detail = await page.eval<{ text: string; noHoriz: boolean }>(`(() => ({
      text: document.querySelector(".gq-part-detail")?.innerText ?? "",
      noHoriz: document.documentElement.scrollWidth <= window.innerWidth,
    }))()`)
    const normText = detail.text.replace(/\s+/g, " ").trim()
    const rulePos = normText.indexOf(ruled.text)
    const resultPos = normText.indexOf("Start page updated.")
    need(rulePos >= 0, `Quest part details did not show the model rule ("${ruled.text}"): ${normText}`)
    need(resultPos > rulePos, `Model rule must appear above the part result on the quest page: ${normText}`)
    need(detail.noHoriz, "Quest page with part rule overflows sideways at 390px.")
  })

  // Member: cannot open Teach tabs or find them via search.
  await withPage({}, async page => {
    await size(page, 390)
    await enter(page, ichor.url, "mem", "settings/teach")
    await page.waitFor(`!!document.querySelector(".st-side")`, { label: "Member bounced to settings list" })
    need(await page.eval<boolean>(`!document.querySelector('.st-main[data-tab="teach"]')`), "Member must not open #settings/teach.")
    await page.eval(`location.hash = "w/harbor/setup/teach"`)
    await Bun.sleep(250)
    need(await page.eval<boolean>(`!document.querySelector('.st-main[data-tab="teach"]')`), "Member must not open #w/harbor/setup/teach.")
  })
} finally {
  await ichor.close()
}

console.log(`Teach places: ${passed} checks passed.`)
process.exit(0)
