/** Controlled-time browser regression for city creation, reuse, 24h expiry, revival, roads, parties, and historical links. */
import assert from "node:assert/strict"
import { mkdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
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

  const proof = Bun.spawnSync([process.execPath, import.meta.path], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  })
  process.exit(proof.exitCode ?? 1)
}

const shots = process.env.SHOTS || resolve(homedir(), "ichor", "shots")
mkdirSync(shots, { recursive: true })

const project = "Lantern"
const DAY_MS = 86_400_000
const BASE_NOW = Date.UTC(2026, 11, 25, 18, 0, 0)
// Compare city coordinates at the same map size before and after the viewport sweeps.
const DESKTOP = { width: 1440, height: 844 }
const VIEWPORTS = [[360, 640], [390, 844], [DESKTOP.width, DESKTOP.height]] as const

const ATLAS_FIELD = "Atlas & Maps"
const ATLAS_KEY = "atlas & maps"
const ATLAS_ID = `city:${ATLAS_KEY}`

const API_FIELD = "API Core"
const API_KEY = "api core"
const API_ID = `city:${API_KEY}`

const SEARCH_FIELD = "Search & Rank"
const SEARCH_KEY = "search & rank"
const SEARCH_ID = `city:${SEARCH_KEY}`

const run = (thread: string, started = BASE_NOW - 60_000) => ({
  started,
  server: "north",
  thread,
  model: "a/b",
  link: "",
})

const qEvent = (at: number, what: string) => [{ at, what }]

const initialProjects = [god(project)]
const initialLeaders = [
  leader("ada", project, { name: "Ada", field: ATLAS_FIELD, avatar: 1, quest: "q2", at: 1 }),
  leader("nils", project, { name: "Nils", field: API_FIELD, avatar: 2, quest: "q3", at: 2 }),
]
const initialQuests = [
  quest(1, project, "delivered", {
    hero: "ada",
    title: "Draw compass roads",
    at: BASE_NOW - 7_200_000,
    ended: BASE_NOW - 3_600_000,
    events: qEvent(BASE_NOW - 3_600_000, "delivered"),
  }),
  quest(2, project, "working", {
    hero: "ada",
    title: "Polish city gates",
    at: BASE_NOW - 1_800_000,
    events: qEvent(BASE_NOW - 1_800_000, "working"),
  }),
  quest(3, project, "delivered", {
    hero: "nils",
    title: "Keep links steady",
    at: BASE_NOW - 7_200_000,
    ended: BASE_NOW - 1_800_000,
    events: qEvent(BASE_NOW - 1_800_000, "delivered"),
  }),
]
const initialTasks = [
  part(2, 1, "done"),
  part(2, 2, "running", { run: run("atlas-2") }),
  part(2, 3, "waiting"),
]

const clockInitScript = (baseNow: number) => `(() => {
  const KEY = "__ichor_city_life_clock";
  let current = ${baseNow};
  try {
    const saved = Number(sessionStorage.getItem(KEY));
    if (Number.isFinite(saved) && saved > 0) current = saved;
  } catch {}

  const persist = () => {
    try { sessionStorage.setItem(KEY, String(current)); } catch {}
  };
  persist();

  const RealDate = Date;
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const tracked = new Map();

  function FakeDate(...args) {
    if (!(this instanceof FakeDate)) return new RealDate(current).toString();
    if (args.length === 0) return new RealDate(current);
    return new RealDate(...args);
  }
  FakeDate.prototype = RealDate.prototype;
  Object.setPrototypeOf(FakeDate, RealDate);
  FakeDate.now = () => current;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.parse = RealDate.parse;
  globalThis.Date = FakeDate;

  globalThis.setTimeout = function(fn, delay = 0, ...args) {
    const ms = Number(delay) || 0;
    if (ms >= 60_000) {
      const entry = { fn, args, due: current + ms, delay: ms, cleared: false, fired: false };
      const id = realSetTimeout(() => {
        if (entry.cleared || entry.fired) return;
        entry.fired = true;
        tracked.delete(id);
        if (typeof entry.fn === "function") entry.fn(...entry.args);
      }, 2_147_483_647);
      tracked.set(id, entry);
      return id;
    }
    return realSetTimeout(fn, delay, ...args);
  };

  globalThis.clearTimeout = function(id) {
    const entry = tracked.get(id);
    if (entry) {
      entry.cleared = true;
      tracked.delete(id);
    }
    return realClearTimeout(id);
  };

  globalThis.__clock = {
    now: () => current,
    pending: () => [...tracked.values()].map(e => ({ due: e.due, delay: e.delay })),
    set(ms) {
      current = ms;
      persist();
      let ran = 0;
      const ready = [...tracked.entries()]
        .filter(([, e]) => !e.cleared && !e.fired && e.due <= current)
        .sort((a, b) => a[1].due - b[1].due);
      for (const [id, entry] of ready) {
        if (entry.cleared || entry.fired) continue;
        entry.fired = true;
        tracked.delete(id);
        realClearTimeout(id);
        ran++;
        if (typeof entry.fn === "function") entry.fn(...entry.args);
      }
      return { now: current, ran, pending: [...tracked.values()].length };
    },
    advance(ms) {
      return globalThis.__clock.set(current + ms);
    },
  };
})();`

type CityPos = { id: string; left: string; top: string; w: number; h: number }
type MapSnapshot = {
  cities: CityPos[]
  roadIds: string[]
  partyIds: string[]
  scrollOverflow: boolean
  controlsOk: { label: string; w: number; h: number }[]
  emptyNote: string
}

const activeStage = `document.querySelector('dialog.atlas-full[open] .atlas-stage') || document.querySelector('.atlas-stage')`

const settle = (page: Page) =>
  page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))")

const resize = async (page: Page, width: number, height: number) => {
  const mobile = width < 600
  await page.setViewport({ width, height, mobile, touch: mobile, scale: 1 })
  await page.waitFor(`innerWidth === ${width}`, { label: `viewport ${width}px` })
  await settle(page)
}

const resetCamera = async (page: Page) => {
  await page.eval(`(() => {
    const s = ${activeStage};
    const btn = s?.querySelector('button[aria-label="Whole world"]');
    if (btn && !btn.disabled) btn.click();
  })()`)
  await settle(page)
}

const readSnapshot = (page: Page) =>
  page.eval<MapSnapshot>(`(() => {
    const s = ${activeStage};
    const cities = [...(s?.querySelectorAll('.atlas-city') ?? [])].map(el => {
      const r = el.getBoundingClientRect();
      return {
        id: el.getAttribute('data-place') ?? '',
        left: el.style.left || '',
        top: el.style.top || '',
        w: r.width,
        h: r.height,
      };
    });
    const roadIds = [...(s?.querySelectorAll('path.atlas-road') ?? [])].map(el => el.getAttribute('data-road') ?? '');
    const partyIds = [...(s?.querySelectorAll('.atlas-journey') ?? [])].map(el => el.getAttribute('data-party') ?? '');
    const controlsOk = [...(s?.querySelectorAll('.atlas-ctrl, .atlas-size') ?? [])].map(el => {
      const r = el.getBoundingClientRect();
      return { label: el.getAttribute('aria-label') ?? el.className, w: r.width, h: r.height };
    });
    return {
      cities,
      roadIds,
      partyIds,
      scrollOverflow: document.documentElement.scrollWidth > innerWidth,
      controlsOk,
      emptyNote: s?.querySelector('.atlas-empty-note')?.textContent?.trim() ?? '',
    };
  })()`)

const cityIdsOf = (snap: MapSnapshot) => snap.cities.map(c => c.id).sort()
const cityMapOf = (snap: MapSnapshot) => new Map(snap.cities.map(c => [c.id, c]))

const assertMapUsable = (snap: MapSnapshot, label: string) => {
  assert.ok(!snap.scrollOverflow, `${label}: horizontal overflow detected`)
  assert.equal(
    snap.roadIds.length,
    snap.cities.length,
    `${label}: road count (${snap.roadIds.length}) must match city count (${snap.cities.length})`,
  )
  for (const c of snap.cities) {
    assert.ok(c.w >= 44 && c.h >= 44, `${label}: city ${c.id} target too small (${c.w.toFixed(1)}x${c.h.toFixed(1)})`)
  }
  for (const ctrl of snap.controlsOk) {
    assert.ok(ctrl.w >= 44 && ctrl.h >= 44, `${label}: control "${ctrl.label}" too small (${ctrl.w.toFixed(1)}x${ctrl.h.toFixed(1)})`)
  }
}

const waitCities = async (page: Page, expected: readonly string[], label: string) => {
  const sorted = [...expected].sort()
  await page.waitFor(
    `(() => {
      const s = ${activeStage};
      if (!s) return false;
      const ids = [...s.querySelectorAll('.atlas-city')].map(el => el.getAttribute('data-place') ?? '').sort();
      return JSON.stringify(ids) === ${JSON.stringify(JSON.stringify(sorted))};
    })()`,
    { label, timeout: 10_000 },
  )
  await settle(page)
}

const captureAllWidths = async (page: Page, prefix: string, expectedCities: readonly string[]) => {
  for (const [width, height] of VIEWPORTS) {
    await resize(page, width, height)
    await resetCamera(page)
    const snap = await readSnapshot(page)
    assert.deepEqual(cityIdsOf(snap), [...expectedCities].sort(), `${prefix} ${width}px: unexpected cities`)
    assertMapUsable(snap, `${prefix} ${width}px`)
    const file = resolve(shots, `${prefix}-${width}.png`)
    await page.shot(file)
    assert.ok(statSync(file).size > 0, `missing screenshot ${file}`)
  }
}

const live = await fakeLive({
  project: initialProjects,
  leader: initialLeaders,
  quest: initialQuests,
  task: initialTasks,
})

try {
  await withPage({ chromeBin, viewport: DESKTOP }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: clockInitScript(BASE_NOW) })
    await page.goto(`${live.url}/#w/${project}`)
    await waitCities(page, [ATLAS_ID, API_ID], "initial two cities")

    // 1. Initial deadline is scheduled for API Core (delivered at BASE_NOW - 1_800_000).
    const firstDeadline = BASE_NOW - 1_800_000 + DAY_MS
    // waitCities has settled the map. A missing timer is a lifecycle failure, not a page timeout.
    const deadlines = await page.eval<number[]>("globalThis.__clock.pending().map(t => t.due)")
    assert.ok(deadlines.includes(firstDeadline), `API Core must expire at ${firstDeadline}, scheduled deadlines: ${JSON.stringify(deadlines)}`)

    // Record initial positions of Atlas & Maps and API Core.
    const initialSnap = await readSnapshot(page)
    assert.ok(cityMapOf(initialSnap).has(API_ID), "API Core must exist before expiry")
    assert.ok(initialSnap.partyIds.includes("q2"), "active party q2 must travel on the map")

    // 2. Dynamic creation: new Leader + active quest creates Search & Rank city.
    live.say("leader", leader("mina", project, { name: "Mina", field: SEARCH_FIELD, avatar: 3, quest: "q4", at: 3 }))
    live.say("quest", quest(4, project, "working", {
      hero: "mina",
      title: "Rank exact city matches",
      at: BASE_NOW + 10_000,
      events: qEvent(BASE_NOW + 10_000, "working"),
    }))
    live.say("task", part(4, 1, "running", { run: run("search-4", BASE_NOW + 10_000) }))
    await waitCities(page, [ATLAS_ID, API_ID, SEARCH_ID], "new city created")
    const apiPosBefore = cityMapOf(await readSnapshot(page)).get(API_ID)!
    assert.ok(apiPosBefore, "API Core must remain visible after Search & Rank creation")

    // 3. Reuse + deadline reset: new work for API Core reuses the same city and cancels the old deadline.
    const q5Start = BASE_NOW + 60_000
    live.say("quest", quest(5, project, "working", {
      hero: "nils",
      title: "Preserve old city links",
      at: q5Start,
      events: qEvent(q5Start, "working"),
    }))
    live.say("task", part(5, 1, "running", { run: run("api-5", q5Start) }))
    await settle(page)

    const reuseSnap = await readSnapshot(page)
    assert.deepEqual(cityIdsOf(reuseSnap), [API_ID, ATLAS_ID, SEARCH_ID].sort(), "reused city must not duplicate")
    assertMapUsable(reuseSnap, "after reuse")
    const apiPosReused = cityMapOf(reuseSnap).get(API_ID)!
    assert.equal(apiPosReused.left, apiPosBefore.left, "reused city left shifted")
    assert.equal(apiPosReused.top, apiPosBefore.top, "reused city top shifted")

    // Old deadline must be cancelled while q5 is active.
    await page.waitFor(
      `!globalThis.__clock.pending().some(t => Math.abs(t.due - ${firstDeadline}) <= 5000)`,
      { label: "old expiry deadline cancelled by returning work" },
    )

    // Before-expiry screenshots at 360 (touch), 390 (touch) and 1440 (desktop).
    await captureAllWidths(page, "city-life-before", [ATLAS_ID, API_ID, SEARCH_ID])

    // Finish q5 so API Core starts a NEW 24h countdown from q5End.
    const q5End = BASE_NOW + 120_000
    const resetDeadline = q5End + DAY_MS
    live.change("task", "t5-1", { state: "done" })
    live.change("quest", "q5", { state: "delivered", ended: q5End, events: qEvent(q5End, "delivered") })
    await page.waitFor(
      `globalThis.__clock.pending().some(t => Math.abs(t.due - ${resetDeadline}) <= 5000)`,
      { label: "reset expiry deadline timer for API Core" },
    )

    // 4. Advance past old deadline (firstDeadline): API Core MUST stay alive because q5 reset the countdown.
    await page.eval(`globalThis.__clock.set(${firstDeadline + 1000})`)
    await settle(page)
    const afterOldDeadline = await readSnapshot(page)
    assert.ok(cityIdsOf(afterOldDeadline).includes(API_ID), "API Core must stay alive after cancelled old deadline")

    // 5. Exact expiry without a live update: 1ms before resetDeadline still alive; at resetDeadline retired!
    await page.eval(`globalThis.__clock.set(${resetDeadline - 1})`)
    await settle(page)
    assert.ok(
      cityIdsOf(await readSnapshot(page)).includes(API_ID),
      "API Core must still be visible 1ms before its 24h deadline",
    )

    await page.eval(`globalThis.__clock.set(${resetDeadline})`)
    await waitCities(page, [ATLAS_ID, SEARCH_ID], "API Core retired at exact 24h deadline without live update")

    // Retired screenshots at 360, 390 and 1440 px.
    await captureAllWidths(page, "city-life-retired", [ATLAS_ID, SEARCH_ID])

    // 6. Direct encoded historical city link & Back navigation at 360, 390, 1440 px.
    const historyHash = `#w/${encodeURIComponent(project)}/city/${encodeURIComponent(API_KEY)}/${encodeURIComponent("q3")}`
    await page.goto(`${live.url}/${historyHash}`)
    await page.waitFor(
      `(() => {
        const h1 = document.querySelector('.atlas-city-head h1')?.textContent?.trim();
        return h1 && h1 !== 'City not found';
      })()`,
      { label: "historical city route opened" },
    )
    const historyHeading = await page.eval<string>("document.querySelector('.atlas-city-head h1')?.textContent?.trim() ?? ''")
    assert.equal(historyHeading.toLowerCase(), API_KEY, "historical city heading must match retired city")
    await page.waitFor(
      `document.body.textContent?.includes('Keep links steady')`,
      { label: "historical delivered quest visible" },
    )

    for (const [width, height] of VIEWPORTS) {
      await resize(page, width, height)
      const overflow = await page.eval<boolean>("document.documentElement.scrollWidth > innerWidth")
      assert.ok(!overflow, `historical city view at ${width}px must not overflow horizontally`)
      const backH = await page.eval<number>("document.querySelector('.atlas-city-back')?.getBoundingClientRect().height ?? 0")
      assert.ok(backH >= 44, `World back link at ${width}px must be >= 44px high (${backH})`)
      const shotFile = resolve(shots, `city-life-history-${width}.png`)
      await page.shot(shotFile)
      assert.ok(statSync(shotFile).size > 0, `missing screenshot ${shotFile}`)
    }

    // World link returns to map, browser Back returns to historical city view.
    await page.eval("document.querySelector('.atlas-city-back')?.click()")
    await waitCities(page, [ATLAS_ID, SEARCH_ID], "World link returned to map")
    await page.eval("history.back()")
    await page.waitFor(
      `document.querySelector('.atlas-city-head h1')?.textContent?.trim().toLowerCase() === ${JSON.stringify(API_KEY)}`,
      { label: "Back returned to historical city view" },
    )
    await page.eval("document.querySelector('.atlas-city-back')?.click()")
    await waitCities(page, [ATLAS_ID, SEARCH_ID], "returned to map after history check")

    // 7. Reconnect recovery: cut socket, reconnect automatically, verify no phantom retirement or duplicate place orders.
    const ordersBeforeCut = live.orders.filter(o => o.order === "places").length
    live.cut()
    await page.eval("new Promise(r => setTimeout(r, 400))")
    await page.waitFor(
      `(() => {
        const s = ${activeStage};
        return !!s && s.querySelectorAll('.atlas-city').length === 2 && !document.querySelector('.atlas-empty-note');
      })()`,
      { label: "cities preserved across reconnect" },
    )
    await settle(page)
    const afterReconnect = await readSnapshot(page)
    assert.deepEqual(cityIdsOf(afterReconnect), [ATLAS_ID, SEARCH_ID].sort(), "no phantom retirement on reconnect")
    assertMapUsable(afterReconnect, "after reconnect")
    const ordersAfterCut = live.orders.filter(o => o.order === "places").length
    assert.ok(ordersAfterCut - ordersBeforeCut <= 1, `too many places orders after reconnect (${ordersAfterCut - ordersBeforeCut})`)

    // 8. Reload at the advanced clock time: retired city stays retired, active cities keep stable positions.
    await page.reload()
    await waitCities(page, [ATLAS_ID, SEARCH_ID], "cities stable after reload")
    const afterReload = await readSnapshot(page)
    assert.deepEqual(cityIdsOf(afterReload), [ATLAS_ID, SEARCH_ID].sort(), "retired city must stay retired after reload")
    assertMapUsable(afterReload, "after reload")

    // 9. Revival: returning work revives API Core at its original position with its road restored.
    const reviveAt = resetDeadline + 60_000
    live.say("quest", quest(6, project, "working", {
      hero: "nils",
      title: "Revive API Core settlement",
      at: reviveAt,
      events: qEvent(reviveAt, "working"),
    }))
    live.say("task", part(6, 1, "running", { run: run("api-6", reviveAt) }))
    await waitCities(page, [ATLAS_ID, API_ID, SEARCH_ID], "API Core revived on returning work")

    const revivedSnap = await readSnapshot(page)
    assertMapUsable(revivedSnap, "after revival")
    const apiPosRevived = cityMapOf(revivedSnap).get(API_ID)!
    assert.equal(apiPosRevived.left, apiPosBefore.left, "revived city must recover original left position")
    assert.equal(apiPosRevived.top, apiPosBefore.top, "revived city must recover original top position")
    assert.ok(revivedSnap.partyIds.includes("q6"), "revived city must show traveling party q6")

    // Revived screenshots at 360, 390 and 1440 px.
    await captureAllWidths(page, "city-life-revived", [ATLAS_ID, API_ID, SEARCH_ID])

    // 10. Empty map note when all cities retire: must not claim the first Leader founds a city.
    const allEnd = reviveAt + 10_000
    live.change("task", "t2-2", { state: "done" })
    live.change("task", "t2-3", { state: "done" })
    live.change("quest", "q2", { state: "delivered", ended: allEnd, events: qEvent(allEnd, "delivered") })
    live.change("task", "t4-1", { state: "done" })
    live.change("quest", "q4", { state: "delivered", ended: allEnd, events: qEvent(allEnd, "delivered") })
    live.change("task", "t6-1", { state: "done" })
    live.change("quest", "q6", { state: "delivered", ended: allEnd, events: qEvent(allEnd, "delivered") })
    await page.waitFor(
      `globalThis.__clock.pending().some(t => Math.abs(t.due - ${allEnd + DAY_MS}) <= 5000)`,
      { label: "final expiry deadline scheduled" },
    )

    await page.eval(`globalThis.__clock.set(${allEnd + DAY_MS})`)
    await waitCities(page, [], "all cities retired")
    const emptySnap = await readSnapshot(page)
    assert.equal(emptySnap.emptyNote, "No active cities right now. New work opens one.")
    assert.ok(!emptySnap.emptyNote.includes("first Leader"), "empty map note must not claim first Leader founds a city")
    assertMapUsable(emptySnap, "empty retired map")

    console.log("Atlas city life regression passed at 360, 390 and 1440 px.")
  })
} finally {
  live.close()
}
