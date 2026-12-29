/** A fresh quest reaches the real chat and board. A snapshot or replay stays quiet. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"
import { questMoments } from "../../src/web/effects/happened.ts"
import type { Quest } from "../../src/types.ts"

const project = "Lantern"
const fresh = (n: number) => {
  const at = Date.now()
  return quest(n, project, "posted", { title: "Add keyboard navigation", at, events: [{ at, what: "posted" }] })
}
const shots = process.env.SHOTS
if (shots) mkdirSync(shots, { recursive: true })
if (findChromium()) {
  for (const [width, board] of [[360, false], [390, true], [1440, false]] as const) {
    const quests = [quest(1, project, "posted"), quest(2, project, "working", { hero: "Ash" })]
    const live = await fakeLive({
      project: [god(project)], leader: [leader("Ash", project), leader("Mica", project, { field: "Storage" })],
      quest: quests,
    })
    try {
      await withPage({}, async page => {
        await page.setViewport({ width, height: width === 360 ? 740 : 844, mobile: width < 500, touch: true, scale: 1 })
        await page.cdp("Page.bringToFront")
        await page.goto(live.url + "/#w/Lantern" + (board ? "/board" : "/chat"))
        const ready = board ? '[data-quest="q1"]' : '.gchat [data-quest="q1"]'
        await page.waitFor(`!!document.querySelector('${ready}')`)
        const status = "window.__ichorEffects.status()"
        const count = `${status}.played.filter(m=>m.name === "posted").length`
        const canvas = 'document.querySelector(\'canvas.quest-reaction-overlay[data-reaction-kind="arrival"]:not([data-reaction-notice])\')'
        const idle = `!${status}.playing && !${status}.queued`
        await Bun.sleep(300)
        assert.equal(await page.eval(count), 0, "snapshot replayed")
        live.create("quest", fresh(3))
        if (width === 1440) live.change("quest", "q3", { state: "planning", hero: "Ash" })
        await page.waitFor(`!!${canvas}`)
        await Bun.sleep(220)
        if (shots) await page.shot(shots + "/" + width + ".png")
        assert.ok(await page.eval(`(() => {
          const caption = document.querySelector('[data-effect-caption][data-quest="q3"]').getBoundingClientRect()
          const row = document.querySelector('${board ? ".gb-row" : ".gchat-qrow"}[data-quest="q3"][data-reaction="arrival"]').getBoundingClientRect()
          return caption.bottom <= row.top || caption.top >= row.bottom || caption.right <= row.left || caption.left >= row.right
        })()`), `${width} px caption covers the new quest`)
        assert.match(await page.eval<string>(`(() => {
          const caption = document.querySelector('[data-effect-caption][data-quest="q3"]')
          return caption.querySelector('[data-god-caption-toggle]')?.getAttribute('aria-label') ?? caption.textContent
        })()`), /#3.*Add keyboard navigation/i)
        assert.equal(await page.eval(`document.querySelectorAll('[data-reaction="arrival"]').length`), 1)
        assert.equal(await page.eval(`getComputedStyle(${canvas}).pointerEvents`), "none")
        const picture = `${canvas}.toDataURL()`
        const first = await page.eval(picture)
        await Bun.sleep(100)
        assert.notEqual(await page.eval(picture), first)
        live.change("quest", "q3", { title: "Add keyboard navigation to the menu" })
        await page.waitFor(idle)
        assert.equal(await page.eval(count), 1, "an edit repeated the entrance")
        if (board) {
          // Place an old quest in the next hello without ever sending a live change for it.
          quests.push(quest(6, project, "posted"))
          live.cut()
          await page.waitFor(`!!document.querySelector('[data-quest="q6"]')`)
          await Bun.sleep(300)
          assert.equal(await page.eval(count), 1, "reconnected snapshot replayed")
          console.log("Reconnected with a backfilled posted quest and no second entrance.")
        }
        if (width === 360) {
          await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
          live.create("quest", fresh(4))
          await page.waitFor(`!!${canvas}`)
          assert.ok(await page.eval(`document.querySelector('.gchat-qrow[data-quest="q4"][data-reaction-still]') !== null`))
          const still = await page.eval(picture)
          await Bun.sleep(200)
          assert.equal(await page.eval(picture), still)
          if (shots) await page.shot(shots + "/still.png")
          await page.eval(`dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"none",sound:false})}))`)
          await page.waitFor(idle)
          live.create("quest", fresh(5))
          await page.waitFor(`${count} === 3`)
          assert.equal(await page.eval(`!!${canvas} || ${status}.audio.played > 0`), false)
          console.log("Reduced motion stayed still. Effects off stayed silent and drew no canvas.")
        }
        await page.cdp("Page.reload")
        await page.waitFor(`!!document.querySelector('${ready}')`)
        await Bun.sleep(300)
        assert.equal(await page.eval(count), 0, "reload replayed")
        console.log(width, board ? "board" : "chat", "one animated quest, click-through, edits and reload quiet")
      })
    } finally { live.close() }
  }
}
for (const state of ["planning", "working", "judging", "delivered", "stopped"]) {
  const events = questMoments(undefined, quest(6, project, state) as unknown as Quest, [])
  assert.equal(events.some(e => e.name === "posted"), false, "backfilled " + state)
}
console.log("Backfilled work does not announce creation.")
