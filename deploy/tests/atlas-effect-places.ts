import assert from "node:assert/strict"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Atlas effect places skipped because Chromium is unavailable.")
  process.exit(0)
}

// Exercise the public lookup on the real page DOM without a production test hook.
// The original places.ts also bundles here, so the first assertion catches the old city filter.
const bundle = await Bun.build({
  entrypoints: [`${import.meta.dir}/../../src/web/effects/places.ts`],
  target: "browser",
})
assert.ok(bundle.success, bundle.logs.map(log => log.message).join("\n"))
const moduleUrl = "data:text/javascript;base64," + Buffer.from(await bundle.outputs[0]!.arrayBuffer()).toString("base64")
const project = "Lantern"
const live = await fakeLive({
  project: [god(project), god("Elsewhere")],
  leader: [leader("Ash", project), leader("Elm", project, { field: "Storage" })],
  quest: [
    quest(1, project, "posted"),
    quest(2, project, "delivered", { hero: "Ash", ended: 1 }),
    quest(3, project, "working", { hero: "Elm" }),
    ...Array.from({ length: 24 }, (_, i) => quest(i + 4, project, "working", { hero: "Ash" })),
  ],
})

try {
  await withPage({}, async page => {
    await page.setViewport("phone")
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      localStorage.setItem("effects", JSON.stringify({ strength: "strong", sound: true, volume: 50, offered: true }))
    ` })
    await page.goto(live.url + "/#w/Lantern")
    await page.waitFor(`document.querySelector('.atlas-citadel[data-holds~="q1"]')?.offsetWidth > 0`, { timeout: 30000 })
    await page.eval(`(async () => {
      const { findPlace } = await import("${moduleUrl}")
      window.place = (name, questId, more = {}) => findPlace({ name, questId, project: "Lantern", ...more })
      window.check = (ok, message) => { if (!ok) throw new Error(message) }
      window.at = (p, id) => check(p?.find()?.dataset.place === id && p.map?.(), "Missing map target " + id)
      window.edgeAt = (p, side) => {
        const f = p.map()
        check(f?.edge === side, "Expected " + side + " got " + f?.edge)
        const { visible: v, clip: c } = f
        check(v[side] === c[side] && v.left >= c.left && v.top >= c.top &&
          v.right <= c.right && v.bottom <= c.bottom, "Edge outside clip")
        check(!f.masks.some(m => m.left < v.right && m.right > v.left &&
          m.top < v.bottom && m.bottom > v.top), "Glow overlaps a mask")
      }
      window.posted = place("posted", "q1")
      at(posted, "citadel")
      at(place("delivered", "q2"), "city:pages")
      at(place("vein", "q3"), "city:storage")
      at(place("level", undefined, { leaderId: "Ash" }), "city:pages")
      check(!place("delivered", "q2", { project: "Elsewhere" }), "Crossed workspaces")
      const root = document.querySelector("main.atlas")
      root.dataset.hidden = "true"
      check(!posted.map() && !place("delivered", "q1"), "Hidden map")
      delete root.dataset.hidden
    })()`)
    live.change("quest", "q1", { hero: "Ash", state: "planning" })
    await page.waitFor(`!!document.querySelector('.atlas-city[data-holds~="q1"]')`)
    await page.eval(`(() => {
      at(posted, "city:pages")
      for (const name of ["taken", "task", "judge", "back", "passed", "asks", "stuck", "live"])
        at(place(name, "q1"), "city:pages")
      const world = document.querySelector(".atlas-world"), original = world.style.transform
      const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
      const controls = document.querySelector(".atlas-controls").getBoundingClientRect()
      const art = posted.find().querySelector(".atlas-city-frame").getBoundingClientRect()
      const focus = document.activeElement
      const x = (stage.left + stage.right - art.left - art.right) / 2
      const y = (stage.top + controls.top - art.top - art.bottom) / 2
      for (const [side, dx, dy] of [["left",-1500,0],["right",1500,0],["top",0,-1500],["bottom",0,1500],["",0,0]]) {
        world.style.transform = "translate(" + (x+dx) + "px," + (y+dy) + "px) " + original
        const before = world.style.transform
        const f = posted.map()
        check(Math.abs(f.clip.bottom - controls.top) < 1, "Controls inside clip")
        if (side) edgeAt(posted, side)
        else {
          const now = posted.find().querySelector(".atlas-city-frame").getBoundingClientRect()
          check(!f.edge && f.rect.x === now.x && f.rect.y === now.y, "Missed city artwork")
          const label = posted.find().querySelector(".atlas-city-body").getBoundingClientRect()
          check(f.masks.some(m => Math.abs(m.x-label.x) < 1 && Math.abs(m.y-label.y) < 1), "Unprotected city label")
        }
        check(world.style.transform === before && document.activeElement === focus, "Moved camera or focus")
      }
      world.style.transform = original
    })()`)
    live.change("quest", "q1", { state: "delivered", hero: undefined, ended: Date.now() })
    await page.waitFor(`!!document.querySelector('.atlas-citadel[data-holds~="q1"]')`)
    await page.eval(`at(place("level", "q1", { leaderId: "Ash" }), "city:pages")`)
    console.log("World membership, Leader handoff and level, old delivery, four edges and camera passed")

    await page.waitFor(`window.__ichorEffects.status().played.some(m => m.name === "delivered" && m.questId === "q1")`)
    await page.eval(`location.hash = "w/Lantern/city/pages"`)
    await page.waitFor(`document.querySelector(".atlas-city-delivered")?.offsetHeight > 0`)
    await page.eval(`(() => {
      const list = document.querySelector(".atlas-city-scroll"), focus = document.activeElement
      const cards = list.querySelectorAll(".atlas-city-card")
      const first = cards[0], last = cards[cards.length - 1]
      const p = place("vein", first.dataset.place)
      at(p, first.dataset.place)
      const sigil = first.querySelector(".atlas-sheet-sigil").getBoundingClientRect()
      check(!p.map().edge && p.map().rect.x === sigil.x && p.map().rect.y === sigil.y, "Missed quest sigil")
      check(!place("task", "q3"), "Other city's quest")
      edgeAt(place("task", last.dataset.place), "bottom")
      window.delivery = place("delivered", "q2")
      edgeAt(delivery, "bottom")
      check(list.scrollTop === 0, "Scrolled down")
      list.scrollTop = list.scrollHeight
      const top = list.scrollTop
      edgeAt(p, "top")
      edgeAt(delivery, "bottom")
      check(Math.abs(p.map().clip.top - list.getBoundingClientRect().top) < 1, "Header inside clip")
      const toggle = list.querySelector(".atlas-city-delivered")
      check(toggle.getAttribute("aria-expanded") === "false" && list.scrollTop === top &&
        document.activeElement === focus, "Expanded, focused or scrolled the list")
      toggle.click()
    })()`)
    await page.waitFor(`!!document.querySelector('.atlas-city-card[data-place="q2"]')`)
    await page.eval(`at(delivery, "q2")`)
    console.log("City sigil, list edges, folded and reopened delivery, focus and scroll passed")

    // A delivery in Storage used to hold the only delivery slot even after
    // the stage gave up looking for its card in Pages.
    const status = "window.__ichorEffects.status()"
    const ended = Date.now()
    live.change("quest", "q3", { state: "delivered", ended, round: 2 })
    await Bun.sleep(1350)
    assert.equal(await page.eval(`${status}.played.some(m => m.questId === "q3")`), false)
    await page.eval(`const pad = document.createElement("div")
      pad.style.cssText = "position:fixed;inset:0;z-index:999999"
      document.body.append(pad)`)
    await page.tap([100, 100])
    await page.eval("pad.remove()")
    await page.waitFor(`${status}.audio.state === "suspended"`)
    await page.eval("window.__ichorEffects.resetStats()")
    live.change("quest", "q4", { state: "delivered", ended: ended + 1, round: 2 })
    await page.waitFor(`document.querySelector('#effect[data-name="delivered"] canvas')?.width &&
      ${status}.played.at(-1)?.questId === "q4" && ${status}.audio.played === 1`,
      { label: "Pages delivery and sound after Storage delivered" })
    await page.waitFor(`!${status}.playing && !${status}.queued && !${status}.audio.active`)
    assert.equal(await page.eval(`${status}.audio.played`), 1)
    assert.equal(await page.eval(`${status}.played.filter(m => m.questId === "q4").length`), 1)
    console.log("Storage stayed quiet and the next Pages delivery bloomed and sounded once")
  })
} finally {
  live.close()
}
