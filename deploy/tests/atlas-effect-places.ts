import assert from "node:assert/strict"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Atlas effect places skipped because Chromium is unavailable.")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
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
    // Legacy quests without a saved city follow their topic until a Leader takes them.
    // Keep Storage mounted through the handoff so stale effect targets are detectable.
    quest(1, project, "posted", { title: "Storage" }),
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
      window.AudioContext = class extends AudioContext {
        constructor(...args) { super(...args); window.atlasAudio = this }
      }
    ` })
    await page.goto(live.url + "/#w/Lantern")
    await page.waitFor(`document.querySelector('[data-place="city:storage"][data-holds~="q1"]')?.offsetWidth > 0`, { timeout: 30000 })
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
      at(posted, "city:storage")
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
    await page.waitFor(`!!document.querySelector('[data-place="city:pages"][data-holds~="q1"]')`)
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
        // A floating toolbar masks its own area. A full-width toolbar clips the whole row.
        check(f.clip.bottom <= controls.top + 1 || f.masks.some(m =>
          m.left <= controls.left && m.right >= controls.right &&
          m.top <= controls.top && m.bottom >= controls.bottom), "Unprotected map controls")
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
    await page.waitFor(`!!document.querySelector('[data-place="city:storage"][data-holds~="q1"]')`)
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
    await page.eval(`const pad = document.createElement("div")
      pad.style.cssText = "position:fixed;inset:0;z-index:999999"
      document.body.append(pad)`)
    await page.tap([100, 100])
    await page.eval("pad.remove()")
    await page.waitFor(`${status}.audio.state === "suspended"`)
    await page.eval("window.__ichorEffects.resetStats()")
    const ended = Date.now()
    live.change("quest", "q3", { state: "delivered", ended, round: 2 })
    await Bun.sleep(2450)
    assert.equal(await page.eval(`${status}.played.some(m => m.questId === "q3")`), false)
    // Isolate the Pages sound count from the 140 ms resume deadline.
    // The ten events below exercise ordinary suspended playback under load.
    await page.eval("window.atlasAudio.resume()")
    assert.equal(await page.eval(`${status}.audio.state`), "running")
    live.change("quest", "q4", { state: "delivered", ended: ended + 1, round: 2 })
    await page.waitFor(`document.querySelector('#effect[data-name="delivered"] canvas')?.width &&
      ${status}.played.at(-1)?.questId === "q4"`,
      { label: "Pages delivery after Storage delivered" })
    await page.waitFor(`!${status}.playing && !${status}.queued && !${status}.audio.active`)
    assert.equal(await page.eval(`${status}.audio.played`), 1)
    assert.equal(await page.eval(`${status}.played.filter(m => m.questId === "q4").length`), 1)
    const idle = `!${status}.playing && !${status}.queued && !${status}.audio.active && ${status}.audio.state === "suspended"`
    assert.equal(live.get("user", "me").feast, ended + 1)
    assert.equal(await page.eval(`${status}.played.some(m => m.questId === "q3")`), false)
    // Let the hashchange delivery retry run before checking for an idle stage.
    await page.eval(`new Promise(resolve => {
      addEventListener("hashchange", () => setTimeout(resolve, 0), { once: true })
      location.hash = "w/Lantern"
    })`)
    await page.waitFor(`!!document.querySelector('.atlas-world .atlas-city[data-members~="q3"]')`)
    await page.waitFor(idle)
    assert.equal(await page.eval(`${status}.played.at(-1)?.questId`), "q3",
      "Older Storage delivery blooms on World after Pages")
    assert.equal(await page.eval(`${status}.audio.played`), 1)
    assert.equal(await page.eval(`${status}.played.filter(m => m.questId === "q3").length`), 1)
    console.log("Pages bloomed with sound, then Storage bloomed once in silence on World")

    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
    await page.eval('location.hash = "w/Lantern/city/pages"')
    await page.waitFor(`document.activeElement.matches(".atlas-city-back") &&
      !!document.querySelector('.atlas-city-delivered[aria-expanded=false]')`)
    await page.eval(`window.beforeFocus = document.activeElement
      window.beforeTop = document.querySelector(".atlas-city-scroll").scrollTop`)
    live.change("quest", "q5", { state: "delivered", ended: Date.now(), round: 2 })
    await page.waitFor(`!!document.querySelector('#effect[data-still=true][data-edge=bottom] p')`)
    await page.eval(`(() => {
      const p = document.querySelector("#effect p"), r = p.getBoundingClientRect()
      check(p.textContent === "#5 is live" && !p.dataset.srOnly && getComputedStyle(p).opacity === "1"
        && r.width > 1 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
        "Folded delivery words are invisible")
      for (const el of document.querySelectorAll(".atlas-city-view :is(a,button,h1,h2,p),.tabbar")) {
        const b = el.getBoundingClientRect()
        check(r.right <= b.left || r.left >= b.right || r.bottom <= b.top || r.top >= b.bottom,
          "Words cover " + el.className)
      }
      check(document.activeElement === beforeFocus && document.querySelector(".atlas-city-scroll").scrollTop === beforeTop
        && document.querySelector('.atlas-city-delivered[aria-expanded=false]'), "Changed the folded list")
    })()`)
    await page.waitFor(idle)
    console.log("Still words visible with Delivered folded and controls clear")

    // Observe the engine's own resumes after the unlock tap, including late
    // ones. Never wake the context from the test.
    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
    await page.eval(`location.hash = "w/Lantern"
      window.delays = []
      const resume = AudioContext.prototype.resume
      AudioContext.prototype.resume = function() {
        const start = performance.now()
        const result = resume.call(this)
        result.then(() => delays.push(performance.now() - start))
        return result
      }`)
    await page.waitFor(`document.querySelector(".atlas-world") && ${idle}`)
    await page.cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
    let played = 0
    for (let i = 0; i < 10; i++) {
      const id = "q" + (6 + i)
      await page.eval("window.__ichorEffects.resetStats()")
      live.change("quest", id, { state: "judging" })
      await page.waitFor(`${status}.played.at(-1)?.questId === "${id}" && delays.length === ${i + 1} && ${idle}`)
      const ms = await page.eval<number>("delays.at(-1)")
      const sounds = await page.eval<number>(`${status}.audio.played`)
      console.log("4x CPU", id, "resume ms", ms, "sounds", sounds)
      assert.ok(sounds === 0 || sounds === 1)
      if (ms > 140) assert.equal(sounds, 0, "late playback")
      // The engine starts its deadline before calling resume and checks it after our observer.
      if (ms < 135) assert.equal(sounds, 1, "timely resume missed")
      played += sounds
    }
    await page.cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
    assert.ok(played > 0, "No ordinary suspended-context playback")
    assert.equal(await page.eval(`${status}.played.filter(m => m.questId === "q3").length`), 1)
    console.log("4x CPU suspended-context sounds", played, "of 10")
  })

  for (const width of [360, 390, 1440]) {
    const city = await fakeLive({
      project: [god(project)],
      leader: [leader("Ash", project)],
      quest: Array.from({ length: 25 }, (_, i) => quest(i + 1, project, "working", {
        hero: "Ash",
        title: "Keep a running quest visible across the workspace and its city on the map",
      })),
    })
    try {
      await withPage(async page => {
        await page.setViewport({ width, height: width === 360 ? 800 : 844, scale: 1, mobile: width < 500, touch: true })
        await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
        await page.goto(city.url + "/lantern/city/pages")
        // City entry focuses World in a passive effect after the cards mount.
        await page.waitFor(`document.activeElement.matches(".atlas-city-back") &&
          document.querySelectorAll('.atlas-city-card[data-group="run"]').length === 25`)
        // Atlas focuses World in a React effect after the cards mount.
        await page.waitFor(`document.activeElement.matches(".atlas-city-back")`)
        const id = await page.eval<string>(`(() => {
          const list = document.querySelector(".atlas-city-scroll")
          list.scrollTop = 1400
          window.beforeTop = list.scrollTop
          window.beforeFocus = document.activeElement
          const first = list.querySelector(".atlas-city-card")
          window.beforeFirstH = first.getBoundingClientRect().height
          const listTop = list.getBoundingClientRect().top
          const visible = [...list.querySelectorAll(".atlas-city-card")].find(c => c.getBoundingClientRect().bottom > listTop)
          window.beforeAnchor = visible ? [visible.dataset.place, visible.getBoundingClientRect().top] : null
          if (first.getBoundingClientRect().bottom > listTop) throw new Error("Quest still visible")
          return first.dataset.place
        })()`)
        if (width < 500) assert.equal(await page.eval("beforeTop"), 1400)
        city.change("quest", id, { state: "judging" })
        await page.waitFor(`!!document.querySelector('#effect[data-still=true][data-edge=top] p')`)
        await page.eval(`(() => {
          const p = document.querySelector("#effect p"), r = p.getBoundingClientRect()
          const list = document.querySelector(".atlas-city-scroll")
          if (p.textContent !== "With the Angel" || p.dataset.srOnly || getComputedStyle(p).opacity !== "1" ||
              r.width <= 1 || r.height <= 1 || r.left < 0 || r.right > innerWidth || r.top < 0 ||
              r.bottom > list.getBoundingClientRect().top) throw new Error("Offscreen Angel words invisible or clipped")
          for (const el of document.querySelectorAll(".atlas-city-head > *, .tabbar, .atlas-controls")) {
            const b = el.getBoundingClientRect()
            if (r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom)
              throw new Error("Words cover " + el.tagName)
          }
          // Offscreen status copy can wrap to a taller line and trigger CSS scroll anchoring; verify the visible card did not jump.
          const first = list.querySelector(".atlas-city-card")
          const heightDelta = first.getBoundingClientRect().height - beforeFirstH
          const scrollDelta = list.scrollTop - beforeTop
          if (Math.abs(scrollDelta - heightDelta) > 2 && scrollDelta !== 0)
            throw new Error("Moved list from " + beforeTop + " to " + list.scrollTop + " (height delta " + heightDelta + ")")
          if (beforeAnchor) {
            const anchor = list.querySelector('.atlas-city-card[data-place="' + beforeAnchor[0] + '"]')
            if (Math.abs(anchor.getBoundingClientRect().top - beforeAnchor[1]) > 2)
              throw new Error("Visible card jumped from " + beforeAnchor[1] + " to " + anchor.getBoundingClientRect().top)
          }
          if (document.activeElement !== beforeFocus) throw new Error("Moved focus off World")
        })()`)
        console.log(width, "With the Angel visible above 25 running quests, controls clear, scroll unchanged at", await page.eval("beforeTop"))
      })
    } finally { city.close() }
  }
} finally {
  live.close()
}
