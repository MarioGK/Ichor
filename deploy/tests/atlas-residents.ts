/** An empty workspace still has people at the gate, without inventing any work. */
import assert from "node:assert/strict"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Citadel residents skipped (Chromium unavailable).")
  process.exit(0)
}
const live = await fakeLive({ project: [god("Lantern")] })
try {
  await withPage({ chromeBin, viewport: "phone" }, async p => {
    await p.goto(live.url + "/#w/Lantern")
    await p.waitFor("!!document.querySelector('.atlas-empty-note')")
    const people = "[...document.querySelectorAll('.atlas-residents .atlas-traveler')]"
    for (const width of [360, 390, 1440]) {
      await p.setViewport({ width, height: width === 360 ? 640 : 844, mobile: width < 600 })
      await p.waitFor(`innerWidth === ${width}`)
      await p.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
      assert.ok(await p.eval(`${people}.length >= 4`), "People must gather at a new Citadel")
      assert.ok(await p.eval(`[null, "::before", "::after"].every((part, index) => {
        const rows = ${people}.map(el => {
          const css = getComputedStyle(el.firstElementChild, part)
          if (!css.backgroundImage.includes("/companions-v1.png")) return -1
          return Math.round(parseFloat(css.backgroundPositionY) * 35 / 100)
        })
        return new Set(rows).size === 6 && rows.every(row => Math.floor(row / 12) === index)
      })`), "Every resident needs distinct body, head and tool layers")
      assert.ok(await p.eval(`!document.querySelector(".atlas-journey, .atlas-focus")`))
      assert.ok(await p.eval(`(() => {
        const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
        const label = document.querySelector(".atlas-citadel").getBoundingClientRect()
        const note = document.querySelector(".atlas-empty-note").getBoundingClientRect()
        return ${people}.every(el=>{
          const r = el.getBoundingClientRect()
          return r.x >= stage.x && r.right <= stage.right && r.top > stage.top + stage.height * .235 &&
            r.bottom <= note.top && (r.right <= label.left || r.left >= label.right || r.bottom <= label.top) &&
            getComputedStyle(el).pointerEvents === "none"
        })
      })()`), "Residents must clear the sky, label and empty hint")
      assert.ok(await p.eval(`(async () => {
        const image = new Image()
        image.src = "/companions-v1.png"
        await image.decode()
        return image.naturalWidth === 384 && image.naturalHeight === 1152
      })()`))
      if (process.env.SHOTS) await p.shot(process.env.SHOTS + "/residents-" + width + ".png")
      console.log(width, "Citadel residents visible, no quest or worker invented.")
    }
    await p.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
    await p.waitFor(`!${people}.some(el => el.getAnimations({subtree:true}).some(a => a.playState === "running"))`)
    live.say("leader", leader("Vale", "Lantern"))
    live.say("quest", quest(1, "Lantern", "planning", { hero: "Vale" }))
    await p.waitFor(`document.querySelector('.atlas-journey [data-role="leader"]') && !${people}.length`)
    console.log("Reduced motion holds the scene. First party takes over at quest creation.")
  })
} finally { live.close() }
