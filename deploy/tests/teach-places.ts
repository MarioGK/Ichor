/**
 * Verifies every place where "Teach" joins the rest of Ichor:
 * - Both settings tabs (#settings/teach and #w/ID/setup/teach), their order and summaries.
 * - Search finds both tabs for "astra" and "which model" for the owner, and none for a member or guest.
 * - Old p.routing text shows word for word under "Your earlier words" on the God's Teach tab.
 * - ModelPick and ModelSettings both hold the Teach link, and tapping it on a 390 px phone sheet
 *   closes the sheet, arrives at Teach, and lets Back return cleanly.
 * - A part with a chosen-by rule shows it on the quest page (above the result) and in TaskList (above facts).
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { BALANCED } from "../../src/model-sets.ts"
import { rulesFor } from "../../src/teach.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { liveSnapshot, useLiveStore } from "../../src/web/live.ts"
import { ModelSettings } from "../../src/web/model-settings.tsx"
import { ModelPick, type ModelsHook } from "../../src/web/models.tsx"
import { parseRoute } from "../../src/web/routes.ts"
import { find } from "../../src/web/settings/find.ts"
import { addressOf, type Seen } from "../../src/web/settings/tab.ts"
import { tabs } from "../../src/web/settings/tabs.ts"
import { EarlierWords, teach, teachHere } from "../../src/web/settings/tabs/teach.tsx"
import { TaskList } from "../../src/web/tasks.tsx"
import { TeachLink } from "../../src/web/teach/link.tsx"
import { findChromium, type Page, startIchor, withPage } from "../page-kit.ts"
import { enter } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

const OLD_ROUTING = "Use Neon for benchmarks, Astra for UI pages, and Opus for tricky engine work."
const EXPECTED_RULE_TEXT = "Your rule: Astra for UI and pages"

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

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

const teachAllIdx = tabs.findIndex(t => t.place === "ichor" && t.id === "teach")
const modelsIdx = tabs.findIndex(t => t.place === "god" && t.id === "models")
const teachGodIdx = tabs.findIndex(t => t.place === "god" && t.id === "teach")

need(teachAllIdx >= 0 && teach.name === "Teach models", "Teach models must be discoverable in Ichor Settings.")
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
const expectedNow = `${defaultRules.length} ${defaultRules.length === 1 ? "rule" : "rules"}`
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

const now = Date.now()
const ruledTask: Task = {
  id: "t-ui-1",
  quest: "q-teach-1",
  n: 1,
  title: "Polish start page",
  brief: "Make the start page nicer.",
  role: "builder",
  model: "codex/gpt-6.3-astra:high",
  rule: { id: "astra", name: "Astra", for: "UI and pages" },
  after: [],
  state: "done",
  tries: 1,
  result: "Start page updated.",
}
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

const replacement: Task = {
  ...ruledTask,
  stands: { for: "Astra", why: "limit" },
  run: { server: "gamma", thread: "th-ui", link: "", model: "antigravity/gemini-4-neon:high", started: now - 3000, ended: now },
}
const explanation = `Astra is at its limit, so Gemini 4 Neon, high does it. ${EXPECTED_RULE_TEXT}`
const modelOnly: Task = { ...ruledTask, rule: undefined, id: "model-only", n: 2 }
const runOnly: Task = { ...modelOnly, id: "run-only", n: 3, model: undefined, run: replacement.run }
const inherited: Project = { ...baseProject, id: "dock", name: "Dock" }
const cases = [
  { project: ownProject, q: sampleQuest, href: "#w/harbor/setup/teach", path: "/harbor/settings/teach" },
  { project: inherited, q: { ...sampleQuest, id: "q-dock", project: inherited.id }, href: "#settings/teach", path: "/settings/teach" },
]

function listHtml(q: Quest, t: Task, project?: Project) {
  return renderToStaticMarkup(createElement(TaskList, {
    q, tasks: [t], project, now, openDetails: new Set([t.id]), loadTaskCount: null,
  }))
}

function partHtml(q: Quest, t: Task, project: Project, guest = false) {
  const html = renderToStaticMarkup(createElement(QuestPageView, {
    q, tasks: [t], project, guest, now, target: `task/${t.id}`,
    leaders: [], users: [], media: [], backTo: "/", backLabel: "Back", backShort: "Back", tell: () => true,
  }))
  const at = html.indexOf(`data-task-detail="${t.id}"`)
  need(at >= 0, `Part ${t.id} did not open for ${q.state}.`)
  return html.slice(at)
}

const live = liveSnapshot()
const ownerLists = new Map<string, string>()
const savedState = useLiveStore.getState()
function publish() {
  useLiveStore.setState({ me: live.me, project: live.project, projectById: new Map(live.project.map(p => [p.id, p])) })
}
try {
  for (const { q, project, href } of cases) {
    live.project = []
    live.me = { id: "owner", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 }
    publish()
    const views = (t: Task) => [
      [listHtml(q, t, project), "task-raw-facts"],
      [partHtml(q, t, project), "gq-part-result"],
      [partHtml({ ...q, state: "delivered" }, t, project), "gq-part-result"],
    ] as const
    const task = { ...replacement, quest: q.id }
    ownerLists.set(q.id, listHtml(q, task, project))
    for (const t of [task, { ...ruledTask, quest: q.id }]) {
      for (const [html, below] of views(t)) {
        const at = html.indexOf(t.stands ? explanation : EXPECTED_RULE_TEXT)
        const link = html.indexOf(`href="${href}"`)
        need(at >= 0 && link > at && html.indexOf(below) > link, `${project.id}: expected explanation and ${href} above ${below}.`)
      }
    }
    live.project = [inherited, ownProject]
    publish()
    need(listHtml(q, task).includes(`href="${href}"`), `TaskList must resolve ${q.project} from live projects.`)
    for (const t of [modelOnly, runOnly]) {
      for (const [html, below] of views({ ...t, quest: q.id })) {
        need(html.includes(below) && !html.includes("teach-why") && !html.includes("No rule fits"), `${t.id} invented a reason above ${below}.`)
      }
    }
    need(!partHtml(q, task, project, true).includes("teach-why"), "Guests must not see the quest rule.")
    live.me = { ...live.me, role: "member" }
    publish()
    for (const [html, below] of views(task)) {
      need(html.includes(explanation) && !html.includes("teach-why-change") && !html.includes(`href="${href}"`), `Members should see only the explanation above ${below}.`)
    }
  }
} finally {
  live.me = savedState.me
  live.project = savedState.project
  useLiveStore.setState(savedState)
}

// --- 3. Real headless Chromium verification ---

if (!findChromium()) {
  console.log(`Teach places: ${passed} checks (no Chromium here, browser step skipped).`)
  process.exit(0)
}

async function followChange(page: Page, root: string, { href, path }: typeof cases[number]) {
  const geometry = await page.eval<{
    text: string; href: string; lines: number; gap: number; height: number; fits: boolean; before: boolean
    center: { x: number; y: number }
  }>(`(async () => {
    await document.fonts.ready
    const view = document.querySelector("${root}")
    const text = view.querySelector(".teach-why-text")
    const link = view.querySelector(".teach-why-change")
    const below = view.querySelector(".gq-part-result, .task-raw-facts")
    link.scrollIntoView({ block: "center", behavior: "instant" })
    await new Promise(requestAnimationFrame)
    const range = document.createRange()
    range.selectNodeContents(text)
    const lines = [...range.getClientRects()].filter(r => r.width > 0)
    const rect = link.getBoundingClientRect()
    return {
      text: text.innerText, href: link.getAttribute("href"),
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      lines: new Set(lines.map(r => r.top)).size,
      gap: rect.top - Math.max(...lines.map(r => r.bottom)), height: rect.height,
      fits: innerWidth === 390 && document.documentElement.scrollWidth <= innerWidth &&
        view.scrollWidth <= view.clientWidth && [rect, ...lines].every(r => r.left >= 0 && r.right <= innerWidth),
      before: rect.bottom <= below.getBoundingClientRect().top,
    }
  })()`)
  const info = `${root} at 390px: ${JSON.stringify(geometry)}`
  need(geometry.text === explanation && geometry.lines > 1, `Expected wrapped replacement and rule in ${info}`)
  need(geometry.gap >= 0 && geometry.height >= 44 && geometry.before && geometry.fits, `Change must fit below the text and above the result or facts in ${info}`)
  need(geometry.href === href, `Expected ${href} in ${info}`)
  await page.tap(geometry.center)
  await page.waitFor(`location.pathname === "${path}" &&
    !!document.querySelector('.st-main[data-tab="teach"] [data-setting="cards"]') &&
    !!document.querySelector('.st-main[data-tab="teach"] [data-setting="words"] textarea') === ${href === "#w/harbor/setup/teach"}`,
    { label: `${root} Change opens ${path}` })
  passed++
}

const H = 3_600_000
const users = [
  { id: "owner", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 },
  { id: "mem", name: "Mika", email: "mika@example.invalid", role: "guest", at: 1 },
]

const ichor = await startIchor({
  docs: [
    ...users.map(u => ({ kind: "user", id: u.id, doc: u as unknown as Record<string, unknown> })),
    ...cases.flatMap(({ project, q }) => [
      { kind: "project", id: project.id, doc: { ...project, members: ["mem"] } },
      { kind: "quest", id: q.id, doc: { ...q } },
      ...[replacement, modelOnly, runOnly].map(t => {
        const id = `${project.id}-${t.id}`
        return { kind: "task", id, doc: { ...t, id, quest: q.id } }
      }),
    ]),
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
  beforeStart(_home, ts) {
    for (const u of users) {
      ts.seedSession({ token: u.id, user: u.id, email: u.email, via: "ts", until: now + 10 * H })
    }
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

    await page.eval(`location.hash = "menu"`)
    await page.waitFor(`!!document.querySelector(".mn-foot-btn")`, { label: "Main menu" })
    need(await page.eval(`![...document.querySelectorAll(".mn-foot button")].some(b => b.textContent.includes("Teach models"))`), "Teach models belongs in Settings.")
    await page.eval(`[...document.querySelectorAll(".mn-foot-btn")].find(b => b.textContent.trim() === "Settings").click()`)
    await page.waitFor(`!!document.querySelector('.st-tab[href="#settings/teach"]')`, { label: "Teach models in Settings" })
    await page.eval(`document.querySelector('.st-tab[href="#settings/teach"]').click()`)
    await page.waitFor(`!!document.querySelector('.st-main[data-tab="teach"] [data-setting="cards"]') && !!document.querySelector('.st-main[data-tab="teach"] [data-setting="try"]')`, { label: "Ichor Teach tab" })
    passed++

    await page.eval(`location.hash = "w/harbor/setup/models"`)
    await page.waitFor(`!!document.querySelector('.ms-teach a[href*="teach"]')`, { label: "Teach link in ModelSettings" })
    await page.eval(`document.querySelector('.ms-teach a[href*="teach"]').click()`)
    await page.waitFor(`location.pathname === "/harbor/settings/teach" && !!document.querySelector('.st-main[data-tab="teach"]')`, { label: "ModelSettings link arrives at Teach" })
    passed++

    // Phone 390px: tapping Teach link inside the model picker closes sheet, arrives at Teach, and Back works.
    await size(page, 390)
    await page.eval(`location.hash = "w/harbor/setup/models"`)
    await page.waitFor(`location.pathname === "/harbor/settings/models" && !!document.querySelector(".ms-section .mp-trigger")`, { label: "Models tab on phone" })
    await page.eval(`document.querySelector(".ms-section .mp-trigger").click()`)
    await page.waitFor(`!!document.querySelector('.mp-sheet .mp-foot a[href*="teach"]')`, { label: "Teach link in phone picker footer" })
    const pickerNoOverflow = await page.eval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth && document.querySelector(".mp-sheet").scrollWidth <= window.innerWidth`)
    need(pickerNoOverflow, "Phone model picker with Teach link overflows sideways.")
    await page.eval(`document.querySelector('.mp-sheet .mp-foot a[href*="teach"]').click()`)
    await page.waitFor(`location.pathname === "/harbor/settings/teach" && !document.querySelector(".mp-sheet") && !document.body.dataset.mpOpen && !!document.querySelector('.st-main[data-tab="teach"]')`, { label: "Phone picker link closes sheet and arrives at Teach" })
    passed++

    await page.eval(`history.back()`)
    await page.waitFor(`location.pathname === "/harbor/settings/models" && !!document.querySelector(".ms-section") && !document.querySelector(".mp-sheet")`, { label: "Back from Teach returns to Models with sheet closed" })
    passed++

    for (const fixture of cases) {
      const { q, project } = fixture
      const openQuest = async () => {
        await page.eval(`location.hash = "w/${project.id}/quest/${q.id}"`)
        await page.waitFor(`!!document.querySelector('.gq-col-battle .gq-fold-head') && !!document.querySelector('.gq-node[data-task-id="${project.id}-${replacement.id}"]')`, { label: q.id })
        await page.eval(`(() => { const d = document.querySelector(".gq-col-battle .gq-fold"); if (d && !d.open) d.querySelector(".gq-fold-head").click() })()`)
        await page.waitFor(`!!document.querySelector(".gq-col-battle .gq-fold")?.open`, { label: `${q.id} parts open` })
      }
      await openQuest()
      for (const t of [modelOnly, runOnly, replacement]) {
        const id = `${project.id}-${t.id}`
        await page.eval(`document.querySelector('.gq-node[data-task-id="${id}"]').click()`)
        await page.waitFor(`!!document.querySelector('[data-task-detail="${id}"] .gq-part-result')`, { label: id })
        if (!t.stands) {
          need(await page.eval(`!document.querySelector(".gq-part-detail .teach-why")`), `${id} has no recorded reason.`)
        }
      }
      await followChange(page, ".gq-part-detail", fixture)

      // TaskList has no route. Mount the open SSR row alongside the app, using its loaded styles and router.
      await openQuest()
      const markup = ownerLists.get(q.id)!
      await page.eval(`(() => {
        const host = document.createElement("section")
        host.id = "list-fixture"
        host.style.cssText = "position:fixed;inset:0;overflow:auto;z-index:9999;background:var(--plate)"
        host.innerHTML = ${JSON.stringify(markup)}
        document.body.append(host)
      })()`)
      await followChange(page, "#list-fixture .task-details-body", fixture)
      await page.eval(`document.getElementById("list-fixture").remove()`)
    }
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
