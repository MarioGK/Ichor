/** Verify simultaneous same-city, cross-city, and crowded (>8) traveling parties on the Blood Atlas. */
import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { words } from "../../src/address.ts"
import { parseRoad, roadSvg } from "../../src/web/atlas/road-geometry.ts"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium() ?? Bun.which("chromium") ?? Bun.which("chromium-browser") ?? Bun.which("google-chrome")
assert.ok(chromeBin, "Atlas screenshots require Chromium. Run on a browser host or set ICHOR_CHROME to the executable.")

// The proof runner only prepares dependencies for repositories with a lockfile.
const root = resolve(import.meta.dir, "../..")
const react = resolve(root, "node_modules/react/package.json")
if (process.env.ICHOR_PROOF && !await Bun.file(react).exists()) {
  const setup = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  })
  assert.equal(setup.exitCode, 0, "prepare the page bundle dependencies")
  assert.ok(await Bun.file(react).exists(), "React must be installed in the proof checkout")

  // Bun.build can reuse directory listings cached before node_modules existed.
  const proof = Bun.spawnSync([process.execPath, import.meta.path], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  })
  process.exit(proof.exitCode ?? 1)
}

// The Angel runs this page check in its own workspace to keep the PNGs
// after the automated proof checkout and its temporary HOME are removed.
const shots = process.env.SHOTS || resolve(homedir(), "ichor", "shots")
const project = "Lantern"
const BASE_NOW = Date.UTC(2026, 11, 25, 18, 0, 0)
const run = (thread: string) => ({
  started: BASE_NOW - 2000,
  server: "north",
  thread,
  model: "a/b",
  link: "",
})

type QuestSpec = {
  n: number
  hero: string
  field: string
  title: string
  state: string
  tasks: ReturnType<typeof part>[]
}

// Use two named specialties. General work can split into multiple new settlements.
const twoCitySpecs: QuestSpec[] = [
  { n: 78, hero: "Ada", field: "Scheduling", title: "Route parties onto roads", state: "working", tasks: [part(78, 1, "done"), part(78, 2, "running", { run: run("s1") }), part(78, 3, "waiting")] },
  { n: 17, hero: "Ada", field: "Scheduling", title: "Blend river crossings", state: "working", tasks: [part(17, 1, "done"), part(17, 2, "done"), part(17, 3, "running", { run: run("s2") }), part(17, 4, "waiting")] },
  { n: 33, hero: "Mina", field: "Scheduling", title: "Stabilize gate steps", state: "working", tasks: [part(33, 1, "done"), part(33, 2, "done"), part(33, 3, "running", { run: run("s3") })] },
  { n: 80, hero: "Nils", field: "Roads", title: "Connect Cathedral road", state: "asking", tasks: [part(80, 1, "done"), part(80, 2, "waiting")] },
  { n: 7, hero: "Nils", field: "Roads", title: "Keep cobbles legible", state: "working", tasks: [part(7, 1, "done"), part(7, 2, "done"), part(7, 3, "done"), part(7, 4, "running", { run: run("g1") })] },
  { n: 10, hero: "Bram", field: "Roads", title: "Clear Cathedral label", state: "judging", tasks: [part(10, 1, "done"), part(10, 2, "done"), part(10, 3, "done"), part(10, 4, "done"), part(10, 5, "running", { run: run("g2") })] },
]

const allQuestSpecs: QuestSpec[] = [
  { n: 1, hero: "Mara", field: "pages", title: "Tighten header spacing", state: "working", tasks: [part(1, 1, "running", { run: run("b1") }), part(1, 2, "waiting")] },
  { n: 2, hero: "Vale", field: "pages", title: "Add mobile shortcut", state: "working", tasks: [part(2, 1, "done"), part(2, 2, "running", { run: run("b2") }), part(2, 3, "waiting")] },
  { n: 3, hero: "Sora", field: "pages", title: "Polish empty screen", state: "planning", tasks: [part(3, 1, "waiting")] },
  { n: 4, hero: "Kael", field: "api", title: "Speed up quest query", state: "working", tasks: [part(4, 1, "done"), part(4, 2, "running", { run: run("b4") }), part(4, 3, "waiting"), part(4, 4, "waiting")] },
  { n: 5, hero: "Nira", field: "api", title: "Handle timeout cleanly", state: "working", tasks: [part(5, 1, "running", { run: run("b5") }), part(5, 2, "waiting")] },
  { n: 6, hero: "Tavi", field: "search", title: "Rank exact matches", state: "working", tasks: [part(6, 1, "done"), part(6, 2, "done"), part(6, 3, "running", { run: run("b6") }), part(6, 4, "waiting")] },
  { n: 7, hero: "Oren", field: "search", title: "Index quest numbers", state: "working", tasks: [part(7, 1, "running", { run: run("b7") }), part(7, 2, "waiting")] },
  { n: 8, hero: "Lina", field: "models", title: "Cache model catalog", state: "working", tasks: [part(8, 1, "running", { run: run("b8") }), part(8, 2, "waiting")] },
  { n: 9, hero: "Dax", field: "models", title: "Surface rate limits", state: "working", tasks: [part(9, 1, "done"), part(9, 2, "running", { run: run("b9") })] },
  { n: 10, hero: "Faye", field: "fleet", title: "Report disk space", state: "working", tasks: [part(10, 1, "running", { run: run("b10") }), part(10, 2, "waiting")] },
]

function buildFixture(name: string, specs: readonly QuestSpec[]) {
  const seenHeroes = new Set<string>()
  const leaders = specs.flatMap((spec, idx) => {
    if (seenHeroes.has(spec.hero)) return []
    seenHeroes.add(spec.hero)
    return [leader(spec.hero, name, {
      field: spec.field,
      avatar: (idx % 8) + 1,
      quest: `q${spec.n}`,
      at: idx + 1,
    })]
  })
  const quests = specs.map((spec, idx) =>
    quest(spec.n, name, spec.state, {
      hero: spec.hero,
      title: spec.title,
      at: BASE_NOW - (20 - idx) * 60_000,
      ...(spec.state === "planning" ? { leader: run(`plan-${spec.n}`) } : {}),
    }),
  )
  const tasks = specs.flatMap(spec => spec.tasks)
  const projects = [god(name)]
  return { projects, leaders, quests, tasks }
}

const crowded = buildFixture(project, allQuestSpecs)
const twoCity = buildFixture(project, twoCitySpecs)

const atRoute = (fixture: typeof crowded, route: string) => {
  const path = words(route, fixture.projects, fixture.quests)
  assert.ok(path, `unknown fixture route ${route}`)
  return `location.pathname === ${JSON.stringify(path)}`
}

const live = await fakeLive({
  project: crowded.projects,
  leader: crowded.leaders,
  quest: crowded.quests,
  task: crowded.tasks,
})

const activeStage = `document.querySelector('dialog.atlas-full[open] .atlas-stage') || document.querySelector('.atlas-stage')`

const waitMapReady = async (page: Page) => {
  await page.waitFor(
    `(() => {
      const s = ${activeStage};
      return !!s && !!s.querySelector('.atlas-journey, .atlas-overflow-toggle') && !!s.querySelector('.atlas-city');
    })()`,
    { label: "Atlas with traveling parties" },
  )
  await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")
}

const resetCamera = async (page: Page) => {
  await page.eval(`(() => {
    const s = ${activeStage};
    const btn = s?.querySelector('button[aria-label="Whole world"]');
    if (btn && !btn.disabled) btn.click();
  })()`)
  await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")
}

const resize = async (page: Page, width: number, height: number) => {
  const mobile = width < 600
  await page.setViewport({ width, height, mobile, touch: mobile, scale: 1 })
  await page.waitFor(`innerWidth === ${width}`)
  await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")
}

type PartyBox = {
  id: string
  x: number
  y: number
  w: number
  h: number
  footX: number
  footY: number
  footVisible: boolean
  overlapsCathedral: boolean
  offsetPath: string
  distance: string
  dx: string
  dy: string
  tag: string
  aria: string
}

type MapAudit = {
  stage: { x: number; y: number; w: number; h: number }
  scrollOverflow: boolean
  roads: { id: string; d: string; len: number }[]
  surfaces: string[]
  cities: string[]
  hasCathedral: boolean
  layeredRoads: boolean
  tradeLinks: number
  bridgeGroups: number
  gateHooks: number
  controlsOk: { label: string; w: number; h: number }[]
}

const readVisibleParties = (page: Page) =>
  page.eval<PartyBox[]>(`(() => {
    const stage = ${activeStage};
    if (!stage) return [];
    const sr = stage.getBoundingClientRect();
    const cathedral = [...stage.querySelectorAll('.atlas-cathedral, .atlas-cathedral-frame')].map(el => el.getBoundingClientRect());
    return [...stage.querySelectorAll('.atlas-journey')].map(el => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const travelers = [...el.querySelectorAll('.atlas-traveler')];
      const feet = travelers.map(t => t.getBoundingClientRect()).filter(b => b.width > 0 && b.height > 0);
      const footX = feet.length ? feet.reduce((s, b) => s + b.left + b.width / 2, 0) / feet.length : r.left + r.width / 2;
      const footY = feet.length ? Math.max(...feet.map(b => b.bottom)) : r.top + r.height * 0.7;
      const footVisible = feet.length > 0
        && Number(cs.opacity || '1') > 0
        && footX >= sr.left - 2 && footX <= sr.right + 2
        && footY >= sr.top - 2 && footY <= sr.bottom + 2;
      return {
        id: el.dataset.party ?? '',
        x: r.left,
        y: r.top,
        w: r.width,
        h: r.height,
        footX,
        footY,
        footVisible,
        overlapsCathedral: [r, ...feet, el.querySelector('.atlas-journey-label').getBoundingClientRect()].some(box =>
          cathedral.some(c => box.left < c.right && box.right > c.left && box.top < c.bottom && box.bottom > c.top)),
        offsetPath: cs.offsetPath || '',
        distance: cs.offsetDistance,
        dx: cs.getPropertyValue('--dx').trim(),
        dy: cs.getPropertyValue('--dy').trim(),
        tag: el.querySelector('.atlas-party-tag')?.textContent?.trim() ?? '',
        aria: el.getAttribute('aria-label') ?? '',
      };
    });
  })()`)

const auditMap = (page: Page) =>
  page.eval<MapAudit>(`(() => {
    const stage = ${activeStage};
    const sr = stage.getBoundingClientRect();
    const roads = [...stage.querySelectorAll('path.atlas-road')].map(p => ({
      id: p.getAttribute('data-road') ?? '',
      // Compare both paths after Chromium has serialized their coordinates at CSS precision.
      d: getComputedStyle(p).d,
      len: typeof p.getTotalLength === 'function' ? p.getTotalLength() : 0,
    }));
    const cities = [...stage.querySelectorAll('.atlas-city')].map(c => c.getAttribute('data-place') ?? '');
    const controls = [...stage.querySelectorAll('.atlas-ctrl, .atlas-size')].map(el => {
      const r = el.getBoundingClientRect();
      return { label: el.getAttribute('aria-label') ?? el.className, w: r.width, h: r.height };
    });
    return {
      stage: { x: sr.left, y: sr.top, w: sr.width, h: sr.height },
      scrollOverflow: document.documentElement.scrollWidth > innerWidth,
      roads,
      surfaces: [...stage.querySelectorAll('.atlas-heartland .atlas-road-surface')].map(p => getComputedStyle(p).d),
      cities,
      hasCathedral: !!stage.querySelector('.atlas-cathedral'),
      layeredRoads: !!stage.querySelector('.atlas-roads[data-layered="true"]'),
      tradeLinks: stage.querySelectorAll('.atlas-trade').length,
      bridgeGroups: stage.querySelectorAll('.atlas-bridges').length,
      gateHooks: stage.querySelectorAll('.atlas-gate-apron').length,
      controlsOk: controls,
    };
  })()`)

const assertNoOverlapAndTapSize = (parties: PartyBox[], label: string) => {
  for (const p of parties) {
    assert.ok(p.w >= 44 && p.h >= 44, `${label}: party ${p.id} target too small (${p.w}x${p.h})`)
  }
  for (let i = 0; i < parties.length; i++) {
    for (let j = i + 1; j < parties.length; j++) {
      const a = parties[i]!
      const b = parties[j]!
      const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      assert.ok(
        overlapX <= 0 || overlapY <= 0,
        `${label}: party ${a.id} and ${b.id} overlap by ${overlapX.toFixed(1)}x${overlapY.toFixed(1)}px`,
      )
    }
  }
}

const assertGeometry = (audit: MapAudit, parties: PartyBox[], label: string) => {
  assert.ok(audit.hasCathedral, `${label}: missing Cathedral`)
  assert.ok(!audit.scrollOverflow, `${label}: must not scroll horizontally`)
  for (const ctrl of audit.controlsOk) {
    assert.ok(ctrl.w >= 44 && ctrl.h >= 44, `${label}: control "${ctrl.label}" too small (${ctrl.w.toFixed(1)}x${ctrl.h.toFixed(1)})`)
  }
  assert.equal(audit.roads.length, audit.cities.length, `${label}: expected one road per city (${audit.roads.length} vs ${audit.cities.length})`)
  for (const road of audit.roads) {
    assert.ok(road.d.startsWith("path(") && road.len > 0, `${label}: road "${road.id}" is empty or discontinuous`)
  }
  // Cathedral journeys join several roads and can walk a curve in reverse.
  const segments = (css: string) => {
    const path = /^path\("(M[^M"]+)"\)$/.exec(css)
    assert.ok(path, `${label}: expected one continuous path, got ${css}`)
    return parseRoad(path[1]!)
  }
  const painted = new Set(audit.surfaces.flatMap(path => segments(path).flatMap(({ a, b, c, d }) => [
    roadSvg([{ a, b, c, d }]), roadSvg([{ a: b, b: a, c: d, d: c }]),
  ])))
  for (const p of parties) {
    assert.ok(!p.overlapsCathedral, `${label}: party ${p.id} overlaps the Cathedral`)
    assert.ok(p.footVisible, `${label}: party ${p.id} feet clipped or hidden at (${p.footX.toFixed(1)}, ${p.footY.toFixed(1)})`)
    const route = segments(p.offsetPath)
    assert.ok(route.length && route.every(edge => painted.has(roadSvg([edge]))), `${label}: party ${p.id} leaves the painted roads`)
  }
  console.log(
    `${label}: cathedral=${audit.hasCathedral} layered=${audit.layeredRoads} links=${audit.tradeLinks} bridges=${audit.bridgeGroups} gates=${audit.gateHooks} parties=${parties.length}`,
  )
}

const VIEWPORTS = [[360, 640], [390, 844], [1440, 844]] as const

const captureScene = async (page: Page, scene: "crowded" | "two-city") => {
  for (const [width, height] of VIEWPORTS) {
    await resize(page, width, height)
    await resetCamera(page)
    const normalAudit = await auditMap(page)
    const fields = scene === "two-city" ? twoCitySpecs : allQuestSpecs
    const expected = [...new Set(fields.map(spec => `city:${spec.field.toLowerCase()}`))].sort()
    assert.deepEqual(normalAudit.cities.toSorted(), expected, `${scene} normal ${width}px: wrong city assignments`)
    const normalParties = await readVisibleParties(page)
    assertNoOverlapAndTapSize(normalParties, `${scene} normal ${width}px`)
    assertGeometry(normalAudit, normalParties, `${scene} normal ${width}px`)
    const normalFile = resolve(shots, `parties-${scene}-${width}.png`)
    await page.shot(normalFile)
    assert.ok(statSync(normalFile).size > 0, `missing screenshot ${normalFile}`)
    if (scene === "crowded") {
      const legacyFile = resolve(shots, `parties-${width}.png`)
      await page.shot(legacyFile)
      assert.ok(statSync(legacyFile).size > 0, `missing legacy screenshot ${legacyFile}`)
    }

    await page.eval("document.querySelector('button[aria-label=\"Expand map\"]').click()")
    await page.waitFor("!!document.querySelector('dialog.atlas-full[open]')", { label: `expanded map at ${width}px` })
    await waitMapReady(page)
    await resetCamera(page)
    const expAudit = await auditMap(page)
    assert.deepEqual(expAudit.cities.toSorted(), expected, `${scene} expanded ${width}px: wrong city assignments`)
    const expParties = await readVisibleParties(page)
    if (scene === "crowded" && width >= 390) {
      assert.ok(new Set(expParties.map(p => p.id)).size >= 2, `expected concurrent parties on the expanded ${width}px map`)
    }
    assertNoOverlapAndTapSize(expParties, `${scene} expanded ${width}px`)
    assertGeometry(expAudit, expParties, `${scene} expanded ${width}px`)
    const expFile = resolve(shots, `parties-${scene}-expanded-${width}.png`)
    await page.shot(expFile)
    assert.ok(statSync(expFile).size > 0, `missing expanded screenshot ${expFile}`)
    await page.eval("document.querySelector('button[aria-label=\"Exit full map\"]').click()")
    await page.waitFor("!document.querySelector('dialog.atlas-full[open]')", { label: `close expanded map at ${width}px` })
    await waitMapReady(page)
  }
}

try {
  // A. Repeatable screenshot-like two-city scene (normal + expanded at 360, 390, 1440 px)
  const twoCityLive = await fakeLive({
    project: twoCity.projects,
    leader: twoCity.leaders,
    quest: twoCity.quests,
    task: twoCity.tasks,
  })
  try {
    await withPage({ chromeBin, viewport: "desktop" }, async page => {
      await page.goto(`${twoCityLive.url}/#w/${project}`)
      await waitMapReady(page)
      await captureScene(page, "two-city")
      await checkInteractions(page, twoCity)
    })
  } finally {
    twoCityLive.close()
  }

  // B. Crowded grid scene (normal + expanded at 360, 390, 1440 px + interactions)
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    await page.goto(`${live.url}/#w/${project}`)
    await waitMapReady(page)
    await captureScene(page, "crowded")

    // 1. Desktop 1440px: verify crowded map beyond 8, same-city crews, labels, no overlaps
    await resize(page, 1440, 844)
    await resetCamera(page)
    const initial = await readVisibleParties(page)
    assertNoOverlapAndTapSize(initial, "1440px")
    assert.ok(initial.length >= 2, `expected multiple visible parties at 1440px, got ${initial.length}`)

    // Check visible party tags show quest number and percentage
    for (const p of initial) {
      const spec = allQuestSpecs.find(s => `q${s.n}` === p.id)!
      assert.ok(p.aria.startsWith(`#${spec.n} ${spec.title}.`), `aria-label missing quest title for ${p.id}`)
      assert.match(p.tag, new RegExp(`^#${spec.n} \\d+%$`), `visible tag must show #${spec.n} and progress for ${p.id}, got "${p.tag}"`)
    }

    // Check independent progress update leaves unaffected parties in stable positions
    const target = initial[0]!
    const targetSpec = allQuestSpecs.find(s => `q${s.n}` === target.id)!
    const targetWaiting = targetSpec.tasks.find(t => t.state === "waiting") ?? targetSpec.tasks[0]!
    const othersBefore = new Map(initial.filter(p => p.id !== target.id).map(p => [p.id, p]))
    live.change("task", String(targetWaiting.id), { state: "done" })
    await page.waitFor(
      `document.querySelector('.atlas-journey[data-party="${target.id}"] .atlas-party-tag')?.textContent?.trim() !== ${JSON.stringify(target.tag)}`,
      { label: "updated progress on target party" },
    )
    const afterUpdate = new Map((await readVisibleParties(page)).map(p => [p.id, p]))
    for (const [id, before] of othersBefore) {
      const p = afterUpdate.get(id)
      assert.ok(p, `unaffected party ${id} disappeared from the map`)
      assert.equal(p.dx, before.dx, `unaffected party ${p.id} dx shifted`)
      assert.equal(p.dy, before.dy, `unaffected party ${p.id} dy shifted`)
      assert.equal(p.distance, before.distance, `unaffected party ${p.id} offsetDistance shifted`)
    }

    await checkInteractions(page, crowded)
  })
} finally {
  live.close()
}

async function checkInteractions(page: Page, fixture: typeof crowded) {
  const scene = fixture === twoCity ? "two-city" : "crowded"
  for (const [width, height] of [[1440, 844], [390, 844], [360, 640]] as const) {
    await resize(page, width, height)
    const mobile = width < 600
    const parties = await readVisibleParties(page)
    assertNoOverlapAndTapSize(parties, `${width}px`)
    assert.ok(
      await page.eval<boolean>("document.documentElement.scrollWidth <= innerWidth"),
      `${width}px must not scroll horizontally`,
    )
    // Dense phone maps may legitimately send every party to the overflow list.
    // The two-city scene must still exercise real targets at every width.
    if (fixture === twoCity || !mobile) {
      const onMap = parties.filter(p => p.x >= 0 && p.y >= 0 && p.x + p.w <= width && p.y + p.h <= height)
      assert.ok(new Set(onMap.map(p => p.id)).size >= (width === 360 ? 1 : 2), `${scene} ${width}px: missing on-map parties`)
    }

    // Inspect first visible party, verify Open quest >= 44px, Escape returns focus
    const first = parties[0]
    if (first) {
      const btnSel = `.atlas-journey[data-party="${first.id}"]`
      if (mobile) {
        await page.tap({ x: first.x + first.w / 2, y: first.y + first.h / 2 })
      } else {
        await page.press("Tab")
        await page.eval(`document.querySelector('${btnSel}').focus()`)
      }
      await page.waitFor("!!document.querySelector('.atlas-party-detail .atlas-party-open')", { label: `party detail open at ${width}px` })
      assert.ok(
        await page.eval<boolean>("document.querySelector('.atlas-party-open').getBoundingClientRect().height >= 44"),
        `Open quest button at ${width}px must be >= 44px high`,
      )
      if (process.env.SHOTS && width === 390) await page.shot(`${process.env.SHOTS}/parties-detail-390.png`)

      await page.press("Escape")
      await page.waitFor("!document.querySelector('.atlas-party-detail')", { label: `Escape closes detail at ${width}px` })
      assert.equal(
        await page.eval<string>("document.activeElement?.dataset.party ?? ''"),
        first.id,
        `Escape returns focus to party ${first.id} at ${width}px`,
      )

      // Open the quest via Open quest link and verify Back returns to the map
      if (mobile) {
        await page.tap({ x: first.x + first.w / 2, y: first.y + first.h / 2 })
        await page.waitFor("!!document.querySelector('.atlas-party-open')")
        const openPt = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('.atlas-party-open').getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`)
        await page.tap(openPt)
      } else {
        await page.press("Enter")
        await page.waitFor("!!document.querySelector('.atlas-party-open')", { label: "Enter reopens party detail" })
        await page.press("Tab")
        await page.waitFor("document.activeElement?.className === 'atlas-party-open'", { label: "Tab focuses Open quest" })
        await page.press("Tab")
        assert.equal(await page.eval("document.activeElement?.dataset.party"), parties[1]!.id, "Tab leaves Open quest for the next party")
        await page.press("Tab", { shift: true })
        await page.waitFor(`document.activeElement === document.querySelector('${btnSel}[aria-expanded="true"]')`, { label: "Shift+Tab returns to the first party" })
        await page.press("Tab")
        await page.waitFor("document.activeElement?.className === 'atlas-party-open'", { label: "first quest link focused again" })
        await page.press("Enter")
      }
      await page.waitFor(atRoute(fixture, `w/${project}/quest/${first.id}`), { label: `opened quest ${first.id} at ${width}px` })
      await page.eval("history.back()")
      await page.waitFor(atRoute(fixture, `w/${project}`), { label: `Back returned to map at ${width}px` })
      await waitMapReady(page)
    }

    // Account for every quest exactly once, including every member of a shared city.
    const visible = await readVisibleParties(page)
    const ids = visible.map(p => p.id)
    const expected = fixture.quests.map(q => q.id).sort()
    // Verify overflow quests open the right quest at each width when present
    if (await page.eval<boolean>("!!document.querySelector('.atlas-overflow-toggle')")) {
      if (mobile) {
        const togglePt = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('.atlas-overflow-toggle').getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`)
        await page.tap(togglePt)
      } else {
        await page.eval("document.querySelector('.atlas-overflow-toggle').focus()")
        await page.press("Enter")
      }
      await page.waitFor("!!document.querySelector('.atlas-overflow-item')")
      const overflow = await page.eval<string[]>(`[...document.querySelectorAll('.atlas-overflow-item')].map(a => a.dataset.party ?? '')`)
      ids.push(...overflow)
      assert.ok(await page.eval<boolean>(`[...document.querySelectorAll('.atlas-overflow-item')].every(el => el.getBoundingClientRect().height >= 44)`),
        "every overflow quest action must be >= 44px high")
      await page.press("Escape")
      await page.waitFor("!document.querySelector('.atlas-overflow-panel')")
      assert.equal(await page.eval("document.activeElement?.className"), "atlas-overflow-toggle", "Escape returns focus to overflow toggle")
      await page.press("Enter")
      await page.waitFor("!!document.querySelector('.atlas-overflow-item')")
      const overflowId = overflow[0]!
      assert.ok(overflowId.length > 0)
      if (mobile) {
        const itemPt = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('.atlas-overflow-item').getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`)
        await page.tap(itemPt)
      } else {
        await page.eval("document.querySelector('.atlas-overflow-item').focus()")
        await page.press("Enter")
      }
      await page.waitFor(atRoute(fixture, `w/${project}/quest/${overflowId}`), { label: `overflow opened ${overflowId} at ${width}px` })
      await page.eval("history.back()")
      await page.waitFor(atRoute(fixture, `w/${project}`), { label: `Back returned from overflow quest at ${width}px` })
      await waitMapReady(page)
    }
    assert.deepEqual(ids.sort(), expected, `${scene} ${width}px: every quest must be reachable once across map + overflow`)
    console.log(`Atlas parties passed at ${width}x${height} (${scene}, ${visible.length} visible, ${ids.length} reachable).`)
  }
}
