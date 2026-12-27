/** Verify simultaneous same-city, cross-city, and crowded (>8) traveling parties on the Blood Atlas. */
import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { words } from "../../src/address.ts"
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
const run = (thread: string) => ({
  started: Date.now() - 2000,
  server: "north",
  thread,
  model: "a/b",
  link: "",
})

const sameCityIds = ["q1", "q2", "q3"]
const allQuestSpecs = [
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

const leaders = allQuestSpecs.map((spec, idx) =>
  leader(spec.hero, project, {
    field: spec.field,
    avatar: (idx % 8) + 1,
    quest: `q${spec.n}`,
    at: idx + 1,
  }),
)
const quests = allQuestSpecs.map((spec, idx) =>
  quest(spec.n, project, spec.state, {
    hero: spec.hero,
    title: spec.title,
    at: Date.now() - (20 - idx) * 60_000,
    ...(spec.state === "planning" ? { leader: run(`plan-${spec.n}`) } : {}),
  }),
)
const tasks = allQuestSpecs.flatMap(spec => spec.tasks)

const projects = [god(project)]
const atRoute = (route: string) => {
  const path = words(route, projects, quests)
  assert.ok(path, `unknown fixture route ${route}`)
  return `location.pathname === ${JSON.stringify(path)}`
}

const live = await fakeLive({
  project: projects,
  leader: leaders,
  quest: quests,
  task: tasks,
})

const waitMapReady = async (page: Page) => {
  await page.waitFor(
    "document.querySelectorAll('.atlas-journey').length + document.querySelectorAll('.atlas-overflow-item').length >= 1 && !!document.querySelector('.atlas-city')",
    { label: "Atlas with traveling parties" },
  )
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
  distance: string
  dx: string
  dy: string
  tag: string
  aria: string
}

const readVisibleParties = (page: Page) =>
  page.eval<PartyBox[]>(`[...document.querySelectorAll('.atlas-journey')].map(el => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return {
      id: el.dataset.party ?? '',
      x: r.left,
      y: r.top,
      w: r.width,
      h: r.height,
      distance: cs.offsetDistance,
      dx: cs.getPropertyValue('--dx').trim(),
      dy: cs.getPropertyValue('--dy').trim(),
      tag: el.querySelector('.atlas-party-tag')?.textContent?.trim() ?? '',
      aria: el.getAttribute('aria-label') ?? '',
    }
  })`)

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

try {
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    await page.goto(`${live.url}/#w/${project}`)
    await waitMapReady(page)

    // 1. Desktop 1440px: verify crowded map beyond 8, same-city crews, labels, no overlaps
    await resize(page, 1440, 844)
    const initial = await readVisibleParties(page)
    assertNoOverlapAndTapSize(initial, "1440px")
    assert.ok(initial.length >= 2, `expected multiple visible parties at 1440px, got ${initial.length}`)

    // Confirm same-city and cross-city simultaneous presence across visible + overflow
    const hasOverflow = await page.eval<boolean>("!!document.querySelector('.atlas-overflow-toggle')")
    let overflowIds: string[] = []
    if (hasOverflow) {
      await page.eval("document.querySelector('.atlas-overflow-toggle').click()")
      await page.waitFor("!!document.querySelector('.atlas-overflow-panel')")
      overflowIds = await page.eval<string[]>(`[...document.querySelectorAll('.atlas-overflow-item')].map(a => a.dataset.party ?? '')`)
      const overflowHeightsOk = await page.eval<boolean>(`[...document.querySelectorAll('.atlas-overflow-item')].every(el => el.getBoundingClientRect().height >= 44)`)
      assert.ok(overflowHeightsOk, "every overflow quest action must be >= 44px high")
      await page.press("Escape")
      await page.waitFor("!document.querySelector('.atlas-overflow-panel')")
      assert.equal(await page.eval("document.activeElement?.className"), "atlas-overflow-toggle", "Escape returns focus to overflow toggle")
    }
    const allIds = new Set([...initial.map(p => p.id), ...overflowIds])
    assert.equal(allIds.size, allQuestSpecs.length, `expected all ${allQuestSpecs.length} quests reachable across map + overflow, got ${allIds.size}`)
    for (const id of sameCityIds) {
      assert.ok(allIds.has(id), `same-city quest ${id} must be reachable`)
    }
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

    // 2. Check all three widths: 1440, 390, 360
    for (const [width, height] of [[1440, 844], [390, 844], [360, 640]] as const) {
      await resize(page, width, height)
      const mobile = width < 600
      const parties = await readVisibleParties(page)
      assertNoOverlapAndTapSize(parties, `${width}px`)
      assert.ok(
        await page.eval<boolean>("document.documentElement.scrollWidth <= innerWidth"),
        `${width}px must not scroll horizontally`,
      )
      if (width === 1440 || width === 390) {
        const onMap = parties.filter(p => p.x >= 0 && p.y >= 0 && p.x + p.w <= width && p.y + p.h <= height)
        assert.ok(new Set(onMap.map(p => p.id)).size >= 2, `expected concurrent parties in the ${width}px screenshot`)
      }
      const file = resolve(shots, `parties-${width}.png`)
      await page.shot(file)
      assert.ok(statSync(file).size > 0, `missing Atlas screenshot at ${width}px`)
      console.log(`Atlas parties ${parties.map(p => p.id).join(", ")} saved to ${file}`)

      // Inspect first visible party, verify Open quest >= 44px, Escape returns focus
      const first = parties[0]!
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
      await page.waitFor(atRoute(`w/${project}/quest/${first.id}`), { label: `opened quest ${first.id} at ${width}px` })
      await page.eval("history.back()")
      await page.waitFor(atRoute(`w/${project}`), { label: `Back returned to map at ${width}px` })
      await waitMapReady(page)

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
        const overflowId = await page.eval<string>("document.querySelector('.atlas-overflow-item').dataset.party ?? ''")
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
        await page.waitFor(atRoute(`w/${project}/quest/${overflowId}`), { label: `overflow opened ${overflowId} at ${width}px` })
        await page.eval("history.back()")
        await page.waitFor(atRoute(`w/${project}`), { label: `Back returned from overflow quest at ${width}px` })
        await waitMapReady(page)
      }
      console.log(`Atlas parties passed at ${width}x${height} (${parties.length} visible).`)
    }
  })
} finally {
  live.close()
}
