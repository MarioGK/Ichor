/** Signed-in Atlas milestones. Add --shots for the full, uncropped viewport at every step. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const milestones = [0, 2, 5, 10, 20, 40, 60, 80, 100]
const sizes = [[360, 640], [390, 844], [1440, 844]] as const
const directory = join(homedir(), "ichor/shots/atlas-city-evolution")
const city = '.atlas-city[data-place="city:interface"]'
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`

// madeUpWorld delivers the first fifth. Keep Q1 (the latest delivery) in the
// second city so its resident party and label also stay put at 100.
const total = 101
const world = madeUpWorld({ cities: 2, quests: total * 5 })
const founder = world.leaders[0]!
const neighbor = world.leaders[1]!
const active = world.quests.find(q => q.state === "working")!
const party = `.atlas-journey[data-party="${active.id}"]`
// The fixed historical deliveries predate the 24-hour retirement window.
// Keep the neighbor's latest delivery recent for the entire milestone series.
const neighborIdleAt = Date.now() - 60_000
const places = {
  interface: { slot: 0, founder: founder.id },
  "quest page": { slot: 1, founder: neighbor.id },
}

export function evolutionDocs(delivered: number) {
  assert.ok(Number.isInteger(delivered) && delivered >= 0 && delivered < total)
  const project = { ...world.project, places }
  const leaders = [{ ...founder, delivered }, { ...neighbor, delivered: total - delivered }]
  const quests = world.quests.filter(q => q.state === "delivered" || q.id === active.id).map(q => {
    const hero = q.id === active.id || q.n > total - delivered ? founder.id : neighbor.id
    return { ...q, hero, ...(q.n === 1 ? { cityIdleAt: neighborIdleAt } : {}),
      events: q.events?.map(e => e.what === "leader" ? { ...e, who: hero } : e) }
  })
  const tasks = world.tasks.filter(t => t.quest === active.id)
  return [
    { kind: "project", id: project.id, doc: project },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ]
}

async function settled(page: Page) {
  await page.waitFor(`!!(${query(".atlas-realm")} && ${query(party)} && ${query(city + " .atlas-city-frame img")}
    && localStorage.getItem("atlas-cities:lantern"))`, { label: "Interface, saved slots and active road party" })
  await page.eval(`(async () => {
    await document.fonts.ready
    await Promise.all([...document.querySelectorAll(".atlas-stage img")].map(img => img.decode()))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))
  })()`)
}

async function inspect(page: Page, width: number, height: number, delivered: number, level: number) {
  await settled(page)
  const label = `${width}px, ${delivered} deliveries`
  const result = await page.eval<{
    stage: number; aria: string; pixels: string; slots: typeof places; geometry: unknown
  }>(`(() => {
    const check = (ok, message) => { if (!ok) throw Error(message) }
    const atlas = document.querySelector("main.atlas")
    const stage = atlas.querySelector(".atlas-stage").getBoundingClientRect()
    const target = ${query(city)}, party = ${query(party)}
    const img = target.querySelector(".atlas-city-frame img")
    const rect = el => el.getBoundingClientRect()
    const inside = r => r.left >= Math.max(0, stage.left) - .5 && r.top >= Math.max(0, stage.top) - .5
      && r.right <= Math.min(innerWidth, stage.right) + .5 && r.bottom <= Math.min(innerHeight, stage.bottom) + .5
    check(innerWidth === ${width} && innerHeight === ${height} && document.documentElement.scrollWidth <= innerWidth, "viewport or overflow")
    check(matchMedia("(prefers-reduced-motion: reduce)").matches, "motion enabled")
    check(atlas.dataset.project === "lantern" && atlas.dataset.realm && atlas.dataset.level === "6", "realm changed")
    check(target.dataset.leaders === "${founder.id}" && target.dataset.members.split(" ").length === ${delivered + 1}, "wrong founder or tally")
    const cities = [...atlas.querySelectorAll(".atlas-city[data-place]")]
    check(cities.length === 2 && cities[1].dataset.members.split(" ").length === ${total - delivered}, "unbalanced neighbor")
    const p = rect(party)
    check(party.dataset.state === "working", "inactive party")
    for (const el of [...cities, party]) {
      const r = rect(el)
      check(inside(r) && r.width >= 44 && r.height >= 44 &&
        el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2)), "unreachable " + el.ariaLabel)
      if (el === party) continue
      const art = rect(el.querySelector(".atlas-city-frame img"))
      check(inside(art) && art.width > 0 && art.height > 0, "clipped " + el.ariaLabel)
      for (const b of [r, art]) check(p.right <= b.left || p.left >= b.right || p.bottom <= b.top || p.top >= b.bottom, "party overlaps city")
    }
    const gate = rect(atlas.querySelector('[data-gate-hook="city:interface"]'))
    const x = gate.x + gate.width/2, y = gate.y + gate.height/2
    const art = rect(img)
    check(x >= art.left - 1 && x <= art.right + 1 && Math.abs(y - art.bottom) <= 12, "road misses city base")
    // Read the browser's decoded image at display size. Metadata-only SVG changes don't count.
    const canvas = document.createElement("canvas")
    canvas.width = Math.round(art.width)
    canvas.height = Math.round(art.height)
    const ctx = canvas.getContext("2d")
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    check(ctx.getImageData(0, 0, canvas.width, canvas.height).data.some(v => v), "empty artwork")
    const position = el => [el.dataset.place, rect(el).x, rect(el).y]
    return { stage: Number(target.dataset.stage), aria: target.ariaLabel, pixels: canvas.toDataURL(),
      slots: JSON.parse(localStorage.getItem("atlas-cities:lantern")),
      geometry: [atlas.dataset.realm, getComputedStyle(atlas.querySelector(".atlas-world")).transform,
        ...cities.map(position), art.x + art.width/2, art.bottom, x, y] }
  })()`)
  assert.deepEqual(result.slots, places, label)
  assert.equal(result.stage, Math.min(level, 5), label)
  assert.ok(result.aria.startsWith("Interface.") && result.aria.endsWith(` Level ${level}.`), `${label}: ${result.aria}`)
  return result
}

async function activate(page: Page, selector: string, touch: boolean) {
  await page.waitFor(`${query(selector)}?.getClientRects().length`, { label: selector })
  if (!touch) {
    await page.eval(`${query(selector)}.focus()`)
    await page.press("Enter")
    return
  }
  const point = await page.eval<[number, number]>(`(() => {
    const r = ${query(selector)}.getBoundingClientRect()
    return [r.x + r.width/2, r.y + r.height/2]
  })()`)
  await page.tap(point)
}

async function openTargets(page: Page, touch: boolean, delivered: number) {
  await activate(page, city, touch)
  if (delivered === 0) {
    // A city with just one quest opens its details directly.
    const details = `.atlas-sheet[data-kind="quest"][data-place="${active.id}"][data-open="true"]`
    await activate(page, details + " .atlas-sheet-close", touch)
    await page.waitFor(`!${query(".atlas-sheet")}`, { label: "Interface quest details dismissed" })
  } else {
    await page.waitFor(`${query(".atlas-city-head h1")}?.textContent === "Interface"
      && !!${query(`.atlas-city-card[data-place="${active.id}"]`)}`, { label: "Interface quest list" })
    assert.equal(await page.eval(`${query(".atlas-city-delivered")}?.textContent.trim()`), `${delivered} delivered`)
    await activate(page, ".atlas-city-back", touch)
  }
  await settled(page)
  if (touch) await activate(page, party, true)
  else {
    // Keyboard focus itself opens the detail. Enter on an open party closes it.
    await page.press("Tab")
    await page.eval(`${query(party)}.focus()`)
  }
  await activate(page, ".atlas-party-detail .atlas-party-open", touch)
  await page.waitFor(`location.pathname === "/lantern/${active.n}"
    && !!${query(`.gq-page[data-quest="${active.id}"]`)}`, { label: "active party's quest" })
}

async function run(shots: boolean) {
  const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
  if (!chromeBin) {
    if (shots) throw Error("--shots requires real Chromium. Set ICHOR_CHROME.")
    console.log("Atlas city evolution skipped (no Chromium found).")
    return
  }
  const series = new Map<number, { geometry: unknown; pictures: Set<string> }>()
  const captures = new Set<string>()
  await withPage({ chromeBin }, async page => {
    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
    for (const [index, delivered] of milestones.entries()) {
      // A fresh store also proves an established city needs no earlier page visits.
      const app = await startIchor({ docs: evolutionDocs(delivered) })
      try {
        for (const [width, height] of sizes) {
          const touch = width < 900
          await page.setViewport({ width, height, scale: 1, mobile: touch, touch })
          if (width === 360) await app.signIn(page, "w/lantern")
          else await page.goto(app.url + "/lantern")
          const level = index + 1
          const read = () => inspect(page, width, height, delivered, level)
          const { geometry, pixels, stage } = await read()
          const row = series.get(width) ?? { geometry, pictures: new Set<string>() }
          assert.deepEqual(geometry, row.geometry, `${width}px camera, city or gate moved at ${delivered}`)
          assert.ok(!row.pictures.has(pixels), `${width}px repeated artwork at ${delivered}`)
          row.pictures.add(pixels)
          series.set(width, row)
          if (delivered === 100) {
            await page.reload()
            const restored = await read()
            assert.deepEqual(restored.geometry, geometry)
            assert.ok(restored.pixels === pixels, "established artwork changed on reload")
          }
          if (shots) {
            const file = join(directory, `${width}-${delivered}.png`)
            await page.shot(file)
            const png = readFileSync(file)
            assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", file)
            assert.equal(png.readUInt32BE(16), width, file)
            assert.equal(png.readUInt32BE(20), height, file)
            captures.add(file)
            console.log(file)
          }
          await openTargets(page, touch, delivered)
          console.log(`${width}x${height} Interface ${delivered} delivered, stage ${stage}, level ${level}, distinct art, stable gate, city and party opened${delivered === 100 ? ", reload passed" : ""}`)
        }
        await page.goto("about:blank")
      } finally { await app.close() }
    }
  })
  for (const [width] of sizes) assert.equal(series.get(width)?.pictures.size, 9)
  if (shots) assert.equal(captures.size, 27, "missing Atlas captures")
}

if (import.meta.main) await run(process.argv.includes("--shots"))
