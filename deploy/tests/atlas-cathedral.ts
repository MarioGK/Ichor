/**
 * Focused layout, pixel-art, accessibility, and rendered-map tests for the Blood Atlas Cathedral.
 * Covers empty, active, simultaneous multi-review, waiting, failed, dense, tight, and expanded cases,
 * verifying unchanged Citadel and city coordinates and panel placement outside transformed terrain.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest } from "../../src/types.ts"
import type { CathedralReview } from "../../src/web/atlas/cathedral.tsx"
import { worldLayout, worldModel, type Box, type WorldLayout } from "../../src/web/atlas/cities.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { territory } from "../../src/web/atlas/territory.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { WorldView, worldRoadNetwork } from "../../src/web/atlas/world-map.tsx"
import { counts } from "../../src/web/counts.ts"
import { leaders, NOW, project, quests, tasks } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

const noop = () => {}

function makeWorld(cityQuests: readonly Quest[], cityLeaders = leaders, cityTasks = tasks) {
  const input = { quests: cityQuests, tasks: cityTasks, leaders: cityLeaders, messages: [], now: NOW }
  const scope = counts({ ...input, projects: [project] }).forProject(project.id)
  const model = atlasModel({ ...input, quests: [...cityQuests], project, sending: [] })
  return worldModel({ ...input, project, scope, model })
}

function makeReview(over: Partial<CathedralReview> & { id: string; n: number; state: CathedralReview["state"]; active: boolean }): CathedralReview {
  const quest: Quest = {
    project: project.id,
    id: over.id,
    n: over.n,
    title: `Review quest ${over.n}`,
    goal: "Verify changes cleanly.",
    state: over.state === "waiting" ? "working" : "judging",
    round: over.round ?? 1,
    at: NOW - 60_000,
  }
  return {
    quest,
    state: over.state,
    active: over.active,
    round: over.round ?? 1,
    proven: over.proven ?? 1,
    total: over.total ?? 3,
    pending: over.pending ?? 1,
    failed: over.failed ?? (over.state === "failed" ? 1 : 0),
    detail: over.detail ?? "Checking proofs",
  }
}

function cardBounds(card: { box: Box; art: Box }): Box {
  const x0 = Math.min(card.box.x, card.box.x + card.art.x)
  const y0 = Math.min(card.box.y, card.box.y + card.art.y)
  const x1 = Math.max(card.box.x + card.box.w, card.box.x + card.art.x + card.art.w)
  const y1 = Math.max(card.box.y + card.box.h, card.box.y + card.art.y + card.art.h)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function snapshotGeometry(layout: WorldLayout) {
  return JSON.stringify({
    width: layout.width,
    height: layout.height,
    citadel: layout.citadel,
    cities: layout.cities,
    roads: layout.roads,
  })
}

// Check the map before loading helpers that don't exist on the pre-Cathedral revision.
{
  const emptyHtml = renderToStaticMarkup(createElement(WorldView, {
    project,
    world: makeWorld([]),
    layout: landmarkLayout(makeWorld([]), { width: 390, height: 560 }),
    reviews: [],
    selectedId: null,
    onSelectCity: noop,
    onSelectCitadel: noop,
    onSelectCathedral: noop,
  }))
  assert.ok(emptyHtml.includes('data-place="cathedral"'), "Empty map must render permanent Cathedral")
  assert.ok(emptyHtml.includes('data-active="0"'), "Empty Cathedral must report 0 active reviews")
  assert.ok(emptyHtml.includes(">Quiet<"), "Empty Cathedral must show Quiet cue")
}

const { Cathedral, cathedralLayout, cathedralSummary, pixelCathedral } = await import("../../src/web/atlas/cathedral.tsx")
const { cathedralReviews } = await import("../../src/web/atlas/cathedral-model.ts")

// =========================================================================
// 1. Original pixel-art SVG and summary counts
// =========================================================================
{
  const calmSvg = pixelCathedral("calm", 0, 0, 0)
  const runSvg = pixelCathedral("run", 2, 0, 0)
  const waitSvg = pixelCathedral("wait", 0, 1, 0)
  const failSvg = pixelCathedral("failed", 1, 1, 2)

  for (const [name, svg] of [["calm", calmSvg], ["run", runSvg], ["wait", waitSvg], ["failed", failSvg]] as const) {
    assert.ok(svg.startsWith("<svg "), `${name} SVG must start with <svg`)
    assert.ok(svg.includes('shape-rendering="crispEdges"'), `${name} SVG must be crisp pixel art`)
    assert.ok(svg.includes('viewBox="0 0 64 72"'), `${name} SVG must use expected 64x72 viewBox`)
    assert.ok(!svg.includes("<animate"), `${name} SVG must not use SMIL animations`)
    assert.ok(!svg.includes("data-quest"), `${name} SVG must not reference data-quest`)
  }
  assert.notEqual(calmSvg, runSvg, "Active Cathedral art must differ from quiet state")
  assert.notEqual(calmSvg, waitSvg, "Waiting Cathedral art must differ from quiet state")
  assert.notEqual(runSvg, failSvg, "Failed Cathedral art must differ from active state")
  // Distinct Angel wings & ivory silhouette present in all states
  assert.ok(calmSvg.includes("#f8fafc"), "Cathedral must include pale Angel silhouette")
  assert.ok(runSvg.includes("#ff3b63"), "Active Cathedral must glow with crimson stained glass")
  assert.ok(failSvg.includes("#ff425e"), "Failed Cathedral must display failure crimson highlight")

  const empty = cathedralSummary([])
  assert.deepEqual(
    { active: empty.active, waiting: empty.waiting, failed: empty.failed, tone: empty.tone },
    { active: 0, waiting: 0, failed: 0, tone: "calm" },
  )
  assert.ok(empty.ariaLabel.includes("Quiet"))

  const mixed = cathedralSummary([
    makeReview({ id: "r1", n: 1, state: "reviewing", active: true }),
    makeReview({ id: "r2", n: 2, state: "reviewing", active: true }),
    makeReview({ id: "r3", n: 3, state: "waiting", active: false }),
    makeReview({ id: "r4", n: 4, state: "failed", active: false, failed: 2 }),
  ])
  assert.deepEqual(
    { active: mixed.active, waiting: mixed.waiting, failed: mixed.failed, total: mixed.total, tone: mixed.tone },
    { active: 2, waiting: 1, failed: 1, total: 4, tone: "failed" },
  )
  assert.ok(mixed.ariaLabel.includes("2 active reviews"))
  assert.ok(mixed.ariaLabel.includes("1 waiting"))
  assert.ok(mixed.ariaLabel.includes("1 failed"))

  const runningOnly = cathedralSummary([makeReview({ id: "r1", n: 1, state: "reviewing", active: true })])
  assert.equal(runningOnly.tone, "run")
  assert.ok(runningOnly.ariaLabel.includes("1 active review"))

  const waitingOnly = cathedralSummary([makeReview({ id: "r1", n: 1, state: "waiting", active: false })])
  assert.equal(waitingOnly.tone, "wait")
}

// =========================================================================
// 2. Layout placement, invariance, bounds, tap size & crowded-map fallback
// =========================================================================
{
  const emptyWorld = makeWorld([])
  // Keep the ordinary four specializations distinct from the full grid.
  // Unassigned legacy work now founds four additional Outposts.
  const normalWorld = makeWorld(quests.filter(q => q.hero))
  assert.equal(normalWorld.cities.length, 4)
  const full = makeWorld(quests)
  assert.equal(full.cities.length, 8)
  for (const stage of [{ width: 360, height: 414 }, { width: 390, height: 560 }]) {
    const layout = landmarkLayout(full, stage)
    const { cathedral } = worldRoadNetwork(layout, territory(layout, full.citadel.delivered))
    const foot = cardBounds(cathedral)
    const { x, y, z } = layout.fit
    assert.ok(foot.x * z + x >= 104 && (foot.x + foot.w) * z + x <= stage.width - 142)
    assert.ok(foot.y * z + y >= stage.height - 52 && (foot.y + foot.h) * z + y <= stage.height)
    assert.ok(cathedral.box.h * z >= 44 && cathedral.box.w * z >= 44)
    for (const city of layout.cities) assert.ok(!overlaps(foot, cardBounds(city)))
  }
  const denseData = madeUpWorld({ cities: 20, quests: 36 })
  const denseScope = counts({
    projects: [denseData.project],
    quests: denseData.quests,
    tasks: denseData.tasks,
    leaders: denseData.leaders,
    messages: [],
    now: NOW,
  }).forProject(denseData.project.id)
  const denseModel = atlasModel({
    project: denseData.project,
    quests: denseData.quests,
    tasks: denseData.tasks,
    messages: [],
    sending: [],
    leaders: denseData.leaders,
    now: NOW,
  })
  const denseWorld = worldModel({
    project: denseData.project,
    quests: denseData.quests,
    leaders: denseData.leaders,
    scope: denseScope,
    model: denseModel,
    now: NOW,
  })

  // A four-city phone map used to put the Cathedral below the controls,
  // even when the measured grid left a clear 44px northern row.
  const crowded = {
    journeys: new Map(),
    citadel: { ...normalWorld.citadel, name: "Lantern Reading Studio Citadel", needs: 14, running: 19, waiting: 42, stuck: 15, eta: undefined },
    cities: ["Interface", "Data", "Checks", "Layout"].map((name, slot) => ({
      ...denseWorld.cities[slot]!, slot, name, party: undefined,
      needs: [6, 1, 0, 0][slot]!, running: [1, 5, 5, 3][slot]!, waiting: slot === 1 ? 2 : 0,
      eta: slot < 2 ? "~4m" : undefined,
    })),
  }
  const cases = [
    { name: "member-360", world: crowded, stage: { width: 360, height: 350 }, expectClean: true },
    { name: "owner-390", world: crowded, stage: { width: 390, height: 320 }, expectClean: true },
    { name: "short-grid-360", world: crowded, stage: { width: 360, height: 241 }, expectClean: true },
    { name: "empty-360", world: emptyWorld, stage: { width: 360, height: 414 }, expectClean: true },
    { name: "empty-390", world: emptyWorld, stage: { width: 390, height: 560 }, expectClean: true },
    { name: "empty-1440", world: emptyWorld, stage: { width: 1440, height: 900 }, expectClean: true },
    { name: "normal-360", world: normalWorld, stage: { width: 360, height: 414 }, expectClean: true },
    { name: "normal-390", world: normalWorld, stage: { width: 390, height: 560 }, expectClean: true },
    { name: "normal-1440", world: normalWorld, stage: { width: 1440, height: 900 }, expectClean: true },
    { name: "expanded-390", world: normalWorld, stage: { width: 390, height: 760 }, expectClean: true },
    { name: "expanded-1440", world: normalWorld, stage: { width: 1440, height: 860 }, expectClean: true },
    { name: "dense-360", world: denseWorld, stage: { width: 360, height: 414 }, expectClean: false },
    { name: "dense-1440", world: denseWorld, stage: { width: 1440, height: 900 }, expectClean: false },
    { name: "tight-360", world: normalWorld, stage: { width: 360, height: 280 }, expectClean: false },
  ] as const

  for (const c of cases) {
    const layout = landmarkLayout(c.world, c.stage)
    const before = snapshotGeometry(layout)
    const cath = cathedralLayout(layout)
    const cathAgain = cathedralLayout(layout)
    const after = snapshotGeometry(layout)

    assert.equal(after, before, `${c.name}: Cathedral layout must never mutate Citadel, cities, or roads`)
    assert.deepEqual(cathAgain, cath, `${c.name}: Cathedral layout must be deterministic`)

    // Accessible >= 44px button target
    assert.ok(cath.box.w >= 44, `${c.name}: Cathedral width ${cath.box.w} < 44px`)
    assert.ok(cath.box.h >= 44, `${c.name}: Cathedral height ${cath.box.h} < 44px`)

    // Secondary to central Citadel
    assert.ok(
      cath.art.h < layout.citadel.art.h || layout.citadel.art.h <= 36,
      `${c.name}: Cathedral art (${cath.art.h}) must be secondary to Citadel (${layout.citadel.art.h})`,
    )

    // Combined footprint stays inside the world frame (strictly above CONTROLS_H band)
    const foot = cardBounds(cath)
    assert.ok(foot.x >= 0 && foot.x + foot.w <= layout.width + 1, `${c.name}: Cathedral X out of bounds (${foot.x}..${foot.x + foot.w} vs ${layout.width})`)
    assert.ok(foot.y >= 0 && foot.y + foot.h <= layout.height + 1, `${c.name}: Cathedral Y out of bounds (${foot.y}..${foot.y + foot.h} vs ${layout.height})`)

    if (c.world === crowded) {
      assert.ok(foot.x * layout.fit.z + layout.fit.x >= 80 || foot.y * layout.fit.z + layout.fit.y >= 56,
        c.name + ": the party overflow button covers the Cathedral")
    }
    if (c.expectClean) {
      assert.equal(cath.fallback, false, `${c.name}: expected free-space placement without crowded fallback`)
      assert.ok(!overlaps(foot, cardBounds(layout.citadel)), `${c.name}: Cathedral overlaps Citadel`)
      for (const city of layout.cities) {
        assert.ok(!overlaps(foot, cardBounds(city)), `${c.name}: Cathedral overlaps city ${city.id}`)
      }
    }
  }

  // Also verify direct worldLayout (grid fallback) compatibility
  const gridLayout = worldLayout(denseWorld, { width: 360, height: 414 })
  const gridBefore = snapshotGeometry(gridLayout)
  const gridCath = cathedralLayout(gridLayout)
  assert.equal(snapshotGeometry(gridLayout), gridBefore, "Grid layout geometry must remain unchanged")
  assert.ok(gridCath.box.h >= 44 && gridCath.box.w >= 44, "Grid fallback Cathedral target must remain >= 44px")
}

// =========================================================================
// 3. Rendered WorldView SSR checks (active, multi-review, expanded)
// =========================================================================
{
  const normalWorld = makeWorld(quests)
  const layout = landmarkLayout(normalWorld, { width: 390, height: 560 })
  // A release can retain an old failed proof after the Angel's pass leaves the event history.
  const release: Quest = {
    id: "r5", n: 105, project: project.id, title: "Release", goal: "", state: "stuck", round: 2,
    at: NOW - 60_000, commit: "abc1234", pushed: NOW - 30_000,
    events: [{ what: "stuck", cause: "live", at: NOW }],
    proofs: [{ id: "old", what: { run: "check" }, state: "bad" }],
  }
  const multiReviews: CathedralReview[] = [
    makeReview({ id: "r1", n: 101, state: "reviewing", active: true }),
    makeReview({ id: "r2", n: 102, state: "reviewing", active: true }),
    makeReview({ id: "r3", n: 103, state: "waiting", active: false }),
    makeReview({ id: "r4", n: 104, state: "failed", active: false, failed: 1 }),
    ...cathedralReviews(project.id, [release], []),
  ]

  // Multiple reviews + panel outside transformed terrain
  const panelMarker = '<aside class="cathedral-panel-test">PANEL</aside>'
  const html = renderToStaticMarkup(createElement(WorldView, {
    project,
    world: normalWorld,
    layout,
    reviews: multiReviews,
    selectedId: null,
    cathedralOpen: true,
    cathedralPanel: createElement("aside", { className: "cathedral-panel-test" }, "PANEL"),
    onSelectCity: noop,
    onSelectCitadel: noop,
    onSelectCathedral: noop,
    expanded: true,
    toggleSize: noop,
  }))

  const buttonMatch = html.match(/<button[^>]*class="atlas-cathedral"[^>]*>/)
  assert.ok(buttonMatch, "WorldView must render native <button class=\"atlas-cathedral\">")
  const buttonTag = buttonMatch[0]
  assert.ok(buttonTag.includes('type="button"'), "Cathedral button must be type=\"button\"")
  assert.ok(buttonTag.includes('data-place="cathedral"'), "Cathedral button must expose data-place=\"cathedral\"")
  assert.ok(buttonTag.includes('data-active="2"'), "Cathedral button must expose true active count")
  assert.ok(buttonTag.includes('data-waiting="1"'), "Cathedral button must expose true waiting count")
  assert.ok(buttonTag.includes('data-failed="1"'), "Cathedral must count the failed review and exclude stale proof from a failed release")
  assert.ok(buttonTag.includes('aria-expanded="true"'), "Cathedral button must expose aria-expanded")

  // Cathedral sits inside .atlas-heartland (world layer), NOT inside .atlas-cities
  const heartlandIdx = html.indexOf('class="atlas-heartland"')
  const cathedralIdx = html.indexOf('class="atlas-cathedral"')
  const citiesIdx = html.indexOf('class="atlas-cities"')
  assert.ok(heartlandIdx > 0 && cathedralIdx > heartlandIdx && cathedralIdx < citiesIdx,
    "Cathedral must render in the world layer beside the Citadel, outside .atlas-cities")

  // Panel must render strictly outside .atlas-world transformed terrain
  const worldIdx = html.indexOf('class="atlas-world"')
  const controlsIdx = html.indexOf('class="atlas-controls"')
  const panelIdx = html.indexOf(panelMarker)
  assert.ok(worldIdx > 0 && controlsIdx > worldIdx && panelIdx > controlsIdx,
    "CathedralPanel must render outside the transformed .atlas-world layer")

  // Standalone Cathedral component cues check
  const soloHtml = renderToStaticMarkup(createElement(Cathedral, {
    layout: cathedralLayout(layout),
    reviews: multiReviews,
    open: false,
    onSelect: noop,
  }))
  assert.ok(soloHtml.includes('data-kind="active"'), "Active cue must render")
  assert.ok(soloHtml.includes('data-kind="waiting"'), "Waiting cue must render")
  assert.ok(soloHtml.includes('data-kind="failed"'), "Failed cue must render")
  assert.ok(soloHtml.includes(">Cathedral<"), "Cathedral label must render")
}

// =========================================================================
// 4. Wiring and CSS hygiene checks
// =========================================================================
{
  const root = resolve(import.meta.dir, "../..")
  const indexSrc = readFileSync(resolve(root, "src/web/atlas/index.tsx"), "utf8")
  const mapSrc = readFileSync(resolve(root, "src/web/atlas/world-map.tsx"), "utf8")
  const mapCss = readFileSync(resolve(root, "src/web/atlas/world-map.css"), "utf8")

  assert.ok(indexSrc.includes('from "./cathedral-model.ts"'), "index.tsx must import cathedralReviews from ./cathedral-model.ts")
  assert.ok(indexSrc.includes("cathedralReviews(project.id, live.quest, tasks)"), "index.tsx must derive cathedralReviews(project.id, live.quest, tasks)")
  assert.ok(indexSrc.includes("reviews={reviews}"), "index.tsx must pass reviews to WorldMap")

  assert.ok(mapSrc.includes('from "./cathedral-panel.tsx"'), "world-map.tsx must import CathedralPanel from ./cathedral-panel.tsx")
  assert.ok(mapSrc.includes("<CathedralPanel"), "world-map.tsx must render CathedralPanel")
  assert.ok(mapSrc.includes("project.id"), "world-map.tsx must clear stale Cathedral state on workspace change")
  assert.ok(mapSrc.includes("cathedralPanel"), "world-map.tsx must forward cathedralPanel into WorldView inside the expanded dialog")
  assert.match(mapSrc, /<CathedralPanel\s+portalTarget=\{dialog\.current\}/,
    "The Cathedral portal must target the expanded map's native dialog")

  assert.ok(mapCss.includes(".atlas-cathedral"), "world-map.css must style .atlas-cathedral")
  assert.ok(mapCss.includes("min-height: 44px"), "world-map.css must enforce >= 44px tap target")
  assert.ok(!/\bfilter\s*:/.test(mapCss), "world-map.css must not use filter")
  assert.ok(!/stroke-dashoffset/.test(mapCss), "world-map.css must not animate stroke-dashoffset")
  for (const m of mapCss.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    assert.ok(Number(m[1]) >= 12, `world-map.css has font-size ${m[1]}px below 12px`)
  }
}

// SSR renders portals inline, so check actual focus and touch in the browser's top layer.
const chromeBin = findChromium()
if (chromeBin) {
  // Keep dependency resolution in the proof process. A fresh worktree may only
  // have Bun's package cache, which the isolated Ichor child doesn't inherit.
  const dir = mkdtempSync(resolve(tmpdir(), "atlas-cathedral-"))
  const web = resolve(import.meta.dir, "../../src/web")
  let app: Awaited<ReturnType<typeof serveModule>> | undefined
  try {
    const entry = resolve(dir, "map.tsx")
    const world = makeWorld([], [], [])
    writeFileSync(entry, `
      import { createRoot } from "react-dom/client"
      import { WorldMap } from "${web}/atlas/world-map.tsx"
      import "${web}/style.css"
      import "${web}/game/kit.css"
      import "${web}/atlas/atlas.css"
      const props = ${JSON.stringify({ project, world, reviews: [], selectedId: null, announcement: "" })}
      props.world.journeys = new Map(${JSON.stringify([...world.journeys])})
      const noop = () => {}
      createRoot(document.getElementById("app")).render(
        <WorldMap {...props} onSelectCity={noop} onSelectCitadel={noop} onClearSelection={noop} />
      )
    `)
    app = await serveModule({ entry, bodyHtml: '<main id="app" class="atlas"></main>' })
    const url = app.url
    await withPage({ chromeBin, viewport: "phone" }, async page => {
      await page.goto(url)
      await page.waitFor('!!document.querySelector(".atlas-size")')
      await page.eval('document.querySelector(".atlas-size").click()')
      await page.waitFor('!!document.querySelector("dialog:modal button.atlas-cathedral")')
      await page.eval('document.querySelector("dialog:modal button.atlas-cathedral").focus()')
      await page.press("Enter")
      await page.waitFor('!!document.querySelector(".atlas-cathedral-close")')
      assert.ok(await page.eval('!!document.querySelector("dialog:modal [role=dialog] .atlas-cathedral-empty")'),
        "The review panel must be inside the active map dialog")
      await page.waitFor('document.querySelector("dialog:modal [role=dialog]").contains(document.activeElement)')
      assert.notEqual(await page.eval('getComputedStyle(document.querySelector(".atlas-cathedral-empty").parentElement).position'),
        "absolute", "Review content must stay in the dialog scroll flow")
      const center = await page.eval<[number, number]>(`(() => {
        const b = document.querySelector(".atlas-cathedral-close").getBoundingClientRect()
        return [b.left + b.width / 2, b.top + b.height / 2]
      })()`)
      await page.tap(center)
      await page.waitFor('!document.querySelector(".atlas-cathedral-close") && document.activeElement.matches("dialog:modal button.atlas-cathedral")')
    })
  } finally {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  }
} else {
  console.log("Expanded Cathedral touch check skipped (Chromium unavailable).")
}

console.log("All atlas-cathedral checks passed.")
