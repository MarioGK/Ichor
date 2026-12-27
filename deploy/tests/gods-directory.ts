/**
 * Directory, onboarding, planning and shared artwork checks after retiring the world landscape.
 * Verifies:
 * 1. World renders an accessible Gods directory (priority sort, needs/running counts, workspace identity, search, keyboard list) without terrain, forts or city controls.
 * 2. Empty and archived-only Welcome states render cleanly without canvas/terrain/fort elements.
 * 3. Access rules: owners see Add God and Grand God wiring; members do not; guests see no Gods directory.
 * 4. Gate screens (locked, closed, nogod, opening) render without terrain or forts.
 * 5. Planning components (ProjectPicker, PlanReview) and Menu render without GodFort, PixelTerrain or canvas.
 * 6. Shared artwork exports: map-only renderers removed; Angels, empty scenes, relics, citadel and quest sigils remain usable.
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
import { Gate, Welcome } from "../../src/web/game/gate.tsx"
import * as kitMod from "../../src/web/game/kit.tsx"
import { Menu } from "../../src/web/game/menu.tsx"
import { loadAllBeings } from "../../src/web/game/sigil/being.ts"
import { questSigil } from "../../src/web/game/sigil/quest.ts"
import { relic, RELIC_SHOWCASE } from "../../src/web/game/sigil/relics.ts"
import * as worldArt from "../../src/web/game/sigil/world.ts"
import { World } from "../../src/web/game/world.tsx"
import { leaders, NOW, project as sampleProject } from "../made-up.ts"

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

// 3. Empty & archived-only Welcome states
const emptyHtml = renderToStaticMarkup(createElement(Welcome, { archived: [] }))
assertNoLandscape(emptyHtml, "Welcome (empty)")
assert(emptyHtml.includes("Wake your first God") && emptyHtml.includes("Add a workspace"), "Empty Welcome keeps onboarding action")

const archivedProj: Project = { ...sampleProject, id: "old-one", name: "Old Repo", archived: NOW - 86_400_000 }
const archivedHtml = renderToStaticMarkup(createElement(Welcome, { archived: [archivedProj] }))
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
for (const kept of ["angel", "angel256", "judge", "judge256", "angelSign", "judgeSign", "emptyScene", "citadel"]) {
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
assert(worldSrc.includes("isOwner(live.me) && <PlanOpen />"), "world.tsx must gate Grand God PlanOpen behind isOwner(live.me)")

console.log("gods-directory: all directory, empty, access, gate, planning, menu, artwork and source checks passed.")
