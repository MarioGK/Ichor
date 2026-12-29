/**
 * Directory, onboarding, planning and shared artwork checks after retiring the world landscape.
 * Verifies:
 * 1. World renders an accessible Gods directory (priority sort, needs/running counts, workspace identity, search, keyboard list) without terrain, forts or city controls.
 * 2. Empty and archived-only Welcome states render cleanly without canvas/terrain/fort elements.
 * 3. Access rules: owners see Add God and Grand God wiring; members do not; guests see no Gods directory.
 * 4. Gate screens (locked, closed, nogod, opening) render without terrain or forts.
 * 5. Planning components (ProjectPicker, PlanReview) and Menu render without GodFort, PixelTerrain or canvas.
 * 6. Shared artwork exports: map-only renderers removed; Angels, empty scenes, relics and quest sigils remain usable.
 * 7. Source audit: owned UI files contain zero imports of pixel-terrain, pixel-fort, mapGround, mapPiece, sigil/city or sigil/stronghold.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import type { State } from "../../src/web/live.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { PlanReview, ProjectPicker } from "../../src/web/game/brainstorm-parts.tsx"
import { Gate } from "../../src/web/game/gate.tsx"
import * as kitMod from "../../src/web/game/kit.tsx"
import { Menu } from "../../src/web/game/menu.tsx"
import { loadAllBeings } from "../../src/web/game/sigil/being.ts"
import { questSigil } from "../../src/web/game/sigil/quest.ts"
import { relic, RELIC_SHOWCASE } from "../../src/web/game/sigil/relics.ts"
import * as worldArt from "../../src/web/game/sigil/world.ts"
import { World } from "../../src/web/game/world.tsx"
import { fakeLive, god, quest } from "../fake-live.ts"
import { leaders, NOW, project as sampleProject } from "../made-up.ts"
import { findChromium, withPage } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "../..")

function makeState(over: Partial<State> = {}): State {
  const ago = (m: number) => NOW - m * 60_000
  const calmProj: Project = {
    ...sampleProject,
    id: "calm-app",
    name: "Amber Notes",
    url: "https://example.invalid/amber.git",
  }
  const runProj: Project = {
    ...sampleProject,
    id: "run-app",
    name: "Cobalt Runner",
    url: "https://example.invalid/cobalt.git",
  }
  const askProj: Project = {
    ...sampleProject,
    id: "ask-app",
    name: "Zephyr Billing",
    url: "https://example.invalid/zephyr.git",
  }
  const quests: Quest[] = [
    {
      id: "q-ask",
      n: 1,
      project: "ask-app",
      title: "Confirm invoice rounding",
      goal: "Round line items consistently.",
      state: "asking",
      round: 1,
      at: ago(20),
    },
    {
      id: "q-run",
      n: 2,
      project: "run-app",
      title: "Speed up queue sync",
      goal: "Reduce sync lag.",
      state: "working",
      round: 1,
      at: ago(10),
    },
    {
      id: "q-live",
      n: 3,
      project: "calm-app",
      title: "Keyboard shortcuts",
      goal: "Add shortcuts.",
      state: "delivered",
      round: 1,
      at: ago(120),
      ended: ago(60),
    },
  ]
  const tasks: Task[] = [
    {
      id: "t-run-1",
      quest: "q-run",
      n: 1,
      title: "Batch writes",
      brief: "Batch queue writes.",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: { server: "north", thread: "th-1", link: "", model: "atelier/spark:medium", started: ago(5) },
    },
  ]
  return {
    state: "open",
    seen: true,
    wrong: "",
    note: "",
    me: { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(10_000) },
    store: { kind: "terrascale", ok: true },
    speech: false,
    here: {},
    update: false,
    first: {},
    version: "test-v1",
    hellos: 1,
    project: [calmProj, runProj, askProj],
    room: [],
    quest: quests,
    task: tasks,
    leader: leaders,
    tavern: [],
    user: [
      { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(10_000) },
      { id: "u-member", name: "Sam", email: "sam@example.com", role: "member", at: ago(5_000) },
      { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: ago(3_000) },
    ],
    message: [
      { id: "m-ask", project: "ask-app", from: "god", text: "Waiting for your reply on rounding.", at: ago(2), asks: true },
      { id: "m-run", project: "run-app", from: "god", text: "Batch writes running on north.", at: ago(4) },
    ],
    media: [],
    server: [],
    routine: [],
    habit: [],
    todo: [],
    schedule: [],
    settings: [{ id: "main", rent: { ...rentDefaults, on: false } }],
    ...over,
  }
}

function assertNoLandscape(html: string, where: string) {
  assert(!html.includes("<canvas"), `${where}: must not render <canvas>`)
  assert(!html.includes("wd-map"), `${where}: must not render .wd-map`)
  assert(!html.includes("wd-citadels"), `${where}: must not render .wd-citadels`)
  assert(!html.includes("wd-map-ground"), `${where}: must not render .wd-map-ground`)
  assert(!html.includes("gt-citadel"), `${where}: must not render .gt-citadel`)
  assert(!html.includes("pixelFort"), `${where}: must not leak pixelFort`)
  assert(!html.includes("data-city="), `${where}: must not render city map attributes`)
}

await loadAllBeings()

// 1. Directory with multiple Gods: priority sorting, counts, search, identity, owner actions
const ownerState = makeState()
const worldHtml = renderToStaticMarkup(createElement(World, {
  live: ownerState,
  tasks: ownerState.task,
  now: NOW,
  autoRedirectSingle: false,
}))
assertNoLandscape(worldHtml, "World (owner)")
assert(worldHtml.includes('class="wd-gods"'), "World must render accessible Gods list (.wd-gods)")
assert(worldHtml.includes('role="list"'), "World Gods list must expose role=list")
assert(worldHtml.includes('aria-label="Find a God"'), "World must render search input for Gods")
assert(worldHtml.includes("Add God"), "Owner must see Add God button")
assert(worldHtml.includes("Needs you"), "World must keep Needs you section")
assert(worldHtml.includes("Agents at work"), "World must keep Agents at work strip")

const idxAsk = worldHtml.indexOf('data-god="ask-app"')
const idxRun = worldHtml.indexOf('data-god="run-app"')
const idxCalm = worldHtml.indexOf('data-god="calm-app"')
assert(idxAsk > 0 && idxRun > idxAsk && idxCalm > idxRun, "Gods must be sorted by priority: needs you -> running -> calm")

const recentState = makeState({
  quest: [],
  task: [],
  message: [{ id: "recent", project: "ask-app", from: "you", text: "Recent wish", at: NOW }],
})
const recentHtml = renderToStaticMarkup(createElement(World, { live: recentState, tasks: [], now: NOW }))
assert.equal(recentHtml.match(/data-god="([^"]+)"/)?.[1], "ask-app", "Quiet Gods follow recent chat activity like the menu")

// 2. Access rules: member & guest
const memberState = makeState({
  me: { id: "u-member", name: "Sam", email: "sam@example.com", role: "member", at: NOW - 60_000 },
})
const memberHtml = renderToStaticMarkup(createElement(World, {
  live: memberState,
  tasks: memberState.task,
  now: NOW,
  autoRedirectSingle: false,
}))
assertNoLandscape(memberHtml, "World (member)")
assert(memberHtml.includes('class="wd-gods"'), "Member with access still sees Gods directory")
assert(!memberHtml.includes("Add God"), "Member must not see Add God button")
assert(!memberHtml.includes("data-plan-open=\"grand\""), "Member must not see Grand God")

const guestState = makeState({
  me: { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: NOW - 60_000 },
})
const guestHtml = renderToStaticMarkup(createElement(World, {
  live: guestState,
  tasks: guestState.task,
  now: NOW,
  autoRedirectSingle: false,
}))
assertNoLandscape(guestHtml, "World (guest)")
assert(!guestHtml.includes('class="wd-gods"'), "Guest must not see Gods directory")
assert(guestHtml.includes("No God yet") && !guestHtml.includes("Add a workspace"), "Guests see access guidance without owner onboarding")

// 3. Empty & archived-only Welcome states
const welcome = (project: Project[]) => renderToStaticMarkup(createElement(World, {
  live: makeState({ project, quest: [], message: [], task: [] }),
  tasks: [],
  now: NOW,
}))
const emptyHtml = welcome([])
assertNoLandscape(emptyHtml, "Welcome (empty)")
assert(emptyHtml.includes("Wake your first God") && emptyHtml.includes("Add a workspace"), "Empty Welcome keeps onboarding action")

const archivedProj: Project = { ...sampleProject, id: "old-one", name: "Old Repo", archived: NOW - 86_400_000 }
const archivedHtml = welcome([archivedProj])
assertNoLandscape(archivedHtml, "Welcome (archived)")
assert(archivedHtml.includes("Every workspace is archived") && archivedHtml.includes("Bring back") && archivedHtml.includes("Add a workspace"), "Archived Welcome keeps restore and add actions")

// 4. Gate screens
for (const st of ["locked", "closed", "nogod", "opening"] as const) {
  const gateHtml = renderToStaticMarkup(createElement(Gate, { live: makeState({ state: st }) }))
  assertNoLandscape(gateHtml, `Gate (${st})`)
}

// 5. Planning presentation (ProjectPicker & PlanReview)
const pickerHtml = renderToStaticMarkup(createElement(ProjectPicker, {
  projects: ownerState.project,
  selected: ["ask-app"],
  disabled: false,
  toggle: () => {},
}))
assertNoLandscape(pickerHtml, "ProjectPicker")
assert(pickerHtml.includes("Zephyr Billing") && pickerHtml.includes('aria-pressed="true"'), "ProjectPicker preserves selection state")

const reply: PlanReply = {
  phase: "review",
  text: "Ready to start.",
  proof: "All checks pass.",
  briefs: [{ project: "ask-app", title: "Round invoices", goal: "Fix rounding.", proof: "Unit test passes.", after: [] }],
}
const draft: PlanDraft = {
  id: "plan-1",
  by: "u-owner",
  version: 1,
  updated: NOW,
  projects: ["ask-app"],
  turns: [{ text: "Fix rounding", reply }],
}
const reviewHtml = renderToStaticMarkup(createElement(PlanReview, {
  draft,
  reply,
  projects: ownerState.project,
  close: () => {},
}))
assertNoLandscape(reviewHtml, "PlanReview")
assert(reviewHtml.includes("Round invoices") && reviewHtml.includes("Zephyr Billing"), "PlanReview preserves briefs")

// 6. Menu renders workspace identities without GodFort
const menuHtml = renderToStaticMarkup(createElement(Menu, {
  route: parseRoute(""),
  live: ownerState,
  tasks: ownerState.task,
  now: NOW,
}))
assertNoLandscape(menuHtml, "Menu")
assert(menuHtml.includes("All Gods") && menuHtml.includes("Add a workspace"), "Menu keeps All Gods and Add a workspace")

// 7. Shared artwork exports: map-only renderers removed, retained exports still work
const worldArtKeys = Object.keys(worldArt)
for (const gone of ["mapGround", "mapPiece", "mapPlace", "MAP_GROUND_KINDS", "MAP_PIECE_NAMES", "MAP_PLACE_SIZES"]) {
  assert(!worldArtKeys.includes(gone), `sigil/world.ts must not export ${gone}`)
}
for (const kept of ["angel", "angel256", "judge", "judge256", "angelSign", "judgeSign", "emptyScene"]) {
  assert(worldArtKeys.includes(kept), `sigil/world.ts must keep exporting ${kept}`)
}
const kitKeys = Object.keys(kitMod)
assert(!kitKeys.includes("mapGround") && !kitKeys.includes("mapPiece"), "kit.tsx must not re-export mapGround or mapPiece")

assert(worldArt.angel("fighting").startsWith("<svg "), "angel() must render valid SVG")
assert(worldArt.emptyScene("first-start").startsWith("<svg "), "emptyScene() must render valid SVG")
assert(relic(RELIC_SHOWCASE.pages).startsWith("<svg "), "relic() must render valid SVG")
assert(questSigil("bell", "forge", "tile", "live").startsWith("<svg "), "questSigil() must render valid SVG")

// 8. Static source audit of owned files
const ownedFiles = [
  "src/web/game/world.tsx",
  "src/web/game/gate.tsx",
  "src/web/game/brainstorm-parts.tsx",
  "src/web/game/menu.tsx",
  "src/web/game/trophies.tsx",
  "src/web/game/kit.tsx",
  "src/web/game/effects-page.tsx",
]
for (const rel of ownedFiles) {
  const src = readFileSync(join(REPO, rel), "utf8")
  for (const banned of ["pixel-terrain", "pixel-fort", "sigil/city", "sigil/stronghold", "mapGround", "mapPiece", "mapPlace"]) {
    assert(!src.includes(banned), `${rel} must not reference ${banned}`)
  }
}

const worldSrc = readFileSync(join(REPO, "src/web/game/world.tsx"), "utf8")
assert(!worldSrc.includes("GodFort"), "The directory must not keep the retired fort renderer")
assert(worldSrc.includes("isOwner(live.me) && <PlanOpen />"), "world.tsx must gate Grand God PlanOpen behind isOwner(live.me)")

if (findChromium()) {
  const live = await fakeLive({
    project: [god("Amber"), god("Cobalt"), god("Old", { archived: NOW })],
    quest: [quest(1, "Cobalt", "stuck")],
  })
  try {
    await withPage({ viewport: "desktop" }, async page => {
      await page.goto(live.url)
      await page.waitFor("!!document.querySelector('.wd-need-act button') && !!document.querySelector('[data-plan-open=grand]')")
      const rows = "Array.from(document.querySelectorAll('.wd-god-row'), row => row.dataset.god)"
      assert.deepEqual(await page.eval(rows), ["Cobalt", "Amber"])
      for (const width of [360, 390, 1440]) {
        await page.setViewport({ width, height: 844, mobile: width < 760, touch: width < 760 })
        assert(await page.eval(`[document.documentElement, document.querySelector('.wd-page')].every(el => el.scrollWidth <= el.clientWidth)`), `No overflow at ${width}px`)
        assert(await page.eval(`Array.from(document.querySelectorAll('.wd-god-row, .wd-search-input, .wd-need-act button')).every(el => el.getBoundingClientRect().height >= 44)`), `Tap targets at ${width}px`)
      }
      await page.eval("document.querySelector('.wd-search-input').focus()")
      await page.keys("AMB")
      assert.deepEqual(await page.eval(rows), ["Amber"])
      await page.keys("X")
      await page.waitFor("!!document.querySelector('.wd-empty-search button')")
      await page.eval("document.querySelector('.wd-empty-search button').click()")
      await page.waitFor(rows + ".length === 2")
      await page.eval("document.querySelector('.wd-god-row').focus()")
      await page.press("ArrowDown")
      assert.equal(await page.eval("document.activeElement.dataset.god"), "Amber")
      // Keep the real socket and lazy preview host. FakeLive records orders but does not issue preview receipts.
      await page.eval(`(() => {
        const send = WebSocket.prototype.send
        WebSocket.prototype.send = function(data) {
          if (typeof data === "string" && data.includes('"quest.retryPreview"')) window.__retrySocket = this
          return send.call(this, data)
        }
      })()`)
      const orders = (name: string) => live.orders.filter(o => o.order === name && o.what === "again" && o.id === "q1")
      async function request(name: string, count: number) {
        for (let i = 0; i < 200 && orders(name).length < count; i++) await Bun.sleep(25)
        assert.equal(orders(name).length, count, name + " request count")
        return orders(name)[count - 1]!
      }
      async function reply(ticket: unknown, confirmation: string) {
        assert.equal(typeof ticket, "string")
        const output = JSON.stringify({ kept: [], repeat: ["Run the unfinished check"], protected: [], extraUsd: 0, confirmation })
        const data = JSON.stringify({ retryPreview: { ticket, output } })
        await page.eval(`window.__retrySocket.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(data)} }))`)
      }
      await page.eval("document.querySelector('.wd-need-act button').focus()")
      await page.press("Enter")
      const first = await request("quest.retryPreview", 1)
      await page.waitFor(`!!document.querySelector('[data-retry-preview-status="loading"]')`)
      await page.eval("document.querySelector('.wd-need-act button').click()")
      await reply(first.ticket, "a".repeat(64))
      await page.waitFor(`!!document.querySelector('[data-retry-preview-status="ready"]')`)
      assert.equal(await page.eval("document.querySelectorAll('[data-retry-preview-status]').length"), 1)
      assert.equal(orders("quest.retryPreview").length, 1)
      assert.equal(orders("quest").length, 0, "Opening the preview never retries a quest")
      live.change("quest", "q1", { round: 2 })
      await page.waitFor(`!!document.querySelector('[data-retry-preview-status="stale"]')`)
      assert(await page.eval("document.querySelector('[data-retry-confirm]').disabled"))
      assert(!await page.eval("!!document.querySelector('[data-retry-cost], [data-retry-repeat]')"), "Stale plans and costs must disappear")
      await page.eval("document.querySelector('[data-retry-cancel]').click()")
      await page.waitFor("!document.querySelector('[data-retry-preview-status]')")
      await page.eval("document.querySelector('.wd-need-act button').click()")
      const second = await request("quest.retryPreview", 2)
      await page.waitFor(`!!document.querySelector('[data-retry-preview-status="loading"]')`)
      assert.notEqual(first.ticket, second.ticket)
      await reply(first.ticket, "a".repeat(64))
      assert(await page.eval("document.querySelector('[data-retry-confirm]').disabled"))
      assert.equal(orders("quest").length, 0, "A stale receipt must never authorize a retry")
      const fresh = "b".repeat(64)
      await reply(second.ticket, fresh)
      await page.waitFor("!!document.querySelector('[data-retry-confirm]:not(:disabled)')")
      await page.eval(`(() => { const btn = document.querySelector('[data-retry-confirm]'); btn.click(); btn.click() })()`)
      await page.waitFor("!document.querySelector('[data-retry-preview-status]')")
      assert.equal((await request("quest", 1)).confirmation, fresh)
      assert.equal(orders("quest.retryPreview").length, 2)
      console.log("One preview per request. Changed quest and old receipt blocked. Double confirmation sent one fresh retry.")
      console.log("Gods directory: 360/390/1440px, search, keyboard switching, Grand God and Try again passed.")
    })
  } finally { live.close() }
}
console.log("gods-directory: all directory, empty, access, gate, planning, menu, artwork and source checks passed.")
