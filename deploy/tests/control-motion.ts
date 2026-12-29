import assert from "node:assert/strict"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

assert(findChromium(), "Control motion needs Chromium")
const fixture = await serveModule({
  entry: "deploy/control-motion-fixture.tsx",
  bodyHtml: `<div id="kit"></div><button id="plain">Plain</button><button id="other">Other</button>
    <label for="check" id="label">Toggle</label><input type="checkbox" id="check">
    <form><button id="submit">Apply</button></form>
    <button id="route">Route</button><button id="tab" role="tab">Tab</button>
    <div class="chg-seg"><button aria-pressed="false" id="seg">Split</button></div>
    <button id="cancel">Cancel</button><button id="toggle">Switch</button>
    <dialog><div id="clip"><div id="panel"><textarea id="draft">private</textarea>
    <video></video><span aria-live="polite">private</span></div></div></dialog>`,
})
const deadline = setTimeout(() => { console.error("Control checks exceeded 90s"); process.exit(1) }, 90_000)
try {
  await withPage(async page => {
    for (const width of [360, 390, 1440]) {
      const touch = width < 500
      await page.setViewport({ width, height: 844, scale: 1, mobile: touch, touch })
      await page.goto(fixture.url)
      await page.waitFor('!!document.querySelector("#arm")', { timeout: 3000 })
      await page.eval(`(async () => {
        window.fx = await import(document.scripts[0].src)
        fx.savePrefs({ strength: "strong", sound: false, anyway: false })
        window.by = id => document.getElementById(id)
        window.records = []
        const animate = Element.prototype.animate
        Element.prototype.animate = function(frames, options) {
          const node = this.closest("[data-control-motion]")
          records.push(node?.dataset.kind || node?.dataset.controlMotion || this.id)
          return animate.call(this, frames, options)
        }
        document.querySelectorAll("button,label").forEach(el => el.style.cssText="display:block;width:120px;height:44px")
        by("route").onclick = () => { fx.feel("switch"); fx.routeSound("w/a","w/b") }
        by("cancel").onclick = e => e.preventDefault()
        by("toggle").onclick = e => fx.controlMotion(e.currentTarget, "on", "toggle")
        document.forms[0].onsubmit = e => { e.preventDefault(); fx.feel("send") }
      })()`)
      const take = () => page.eval<string[]>("new Promise(resolve => setTimeout(() => resolve(records.splice(0)), 40))")
      for (const [id, expected] of Object.entries({
        plain: ["plain"], double: ["send"], arm: ["arm"], label: ["tick"], submit: ["send"],
        route: [], tab: [], seg: [], cancel: [], toggle: ["on"],
      })) {
        const [x, y] = await page.eval<[number, number]>(`(() => {
          const r = by("${id}").getBoundingClientRect()
          return [r.x + r.width/2, r.y + r.height/2]
        })()`)
        if (touch) await page.tap([x, y])
        else {
          for (const type of ["mousePressed", "mouseReleased"]) {
            await page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
          }
        }
        assert.deepEqual(await take(), expected, width + " " + id)
      }
      if (touch) {
        const point = await page.eval<{x:number; y:number}>('(() => {const r=by("plain").getBoundingClientRect(); return {x:r.x+10,y:r.y+10}})()')
        await page.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] })
        await page.cdp("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })
        assert.deepEqual(await take(), [], "canceled touch")
      }
      await page.eval('by("plain").focus()')
      await page.press("Space")
      assert.deepEqual(await take(), ["plain"])
      assert.deepEqual(await page.eval(`(() => {
        for (const id of ["plain","other"]) fx.feel("press", {el:by(id)})
        return ["plain","other"].map(id => by(id).getAnimations().length)
      })()`), [1, 1])
      // Seek to the deepest frame so a fast machine cannot miss a shrinking target.
      assert.deepEqual(await page.eval(`(() => {
        const b = by("plain")
        b.style.cssText = "width:44px;height:44px;box-sizing:border-box"
        fx.feel("press", {el:b})
        const a = b.getAnimations()[0]
        a.pause()
        a.currentTime = a.effect.getTiming().duration * .4
        const { width, height } = b.getBoundingClientRect()
        const visible = Number(getComputedStyle(b).opacity) < 1
        a.cancel()
        return { width, height, visible }
      })()`), { width: 44, height: 44, visible: true }, "a press stays visible without shrinking its target")
      await page.eval(`(() => {
        const check = (ok, why) => { if (!ok) throw Error(why) }
        const before = JSON.stringify(fx.met().moves)
        fx.feel("tick",{sample:true,el:by("plain")})
        check(JSON.stringify(fx.met().moves)===before,"preview must not change counts")
        const panel = by("panel"), dialog = panel.closest("dialog")
        by("clip").style.cssText="width:180px;height:70px;overflow:hidden"
        panel.style.cssText="width:300px;height:160px"
        dialog.showModal()
        const current = () => document.querySelector("[data-control-motion]")
        const durations = []
        for (const strength of ["calm","strong","wild"]) {
          fx.savePrefs({strength})
          const stale = fx.controlMotion(panel,"enter","menu")
          const close = fx.controlMotion(panel,"exit","menu")
          panel.remove()
          stale(); stale()
          const copy = current(), r = copy.getBoundingClientRect()
          check(copy.matches(":popover-open") && copy.inert && copy.getAttribute("aria-hidden")==="true", "inert top layer")
          check(getComputedStyle(copy).pointerEvents==="none" && !copy.textContent && !copy.querySelector("[id],textarea,video,[aria-live]"), "no retained content")
          check(r.width===180 && r.height===70 && r.x===by("clip").getBoundingClientRect().x, "clipped departure")
          durations.push(copy.getAnimations({subtree:true})[0].effect.getTiming().duration)
          by("clip").append(panel)
          fx.controlMotion(panel,"enter","menu")
          close(); close()
          check(!copy.isConnected && current()?.dataset.controlMotion==="enter","interrupted reopen")
          fx.cancelControlMotion(panel)
          check(!current(),"immediate cancellation")
        }
        check(durations[0]<durations[1] && durations[1]<durations[2] && durations[2]<=240,"bounded strengths")
        // A loading sheet may be replaced by a wider, differently positioned sheet.
        const stop = fx.controlMotion(panel,"exit","sheet")
        const rim = current()
        panel.remove()
        const replacement = document.createElement("div")
        replacement.style.cssText = "width:122px;height:60px;margin-left:36px"
        by("clip").append(replacement)
        fx.controlMotion(replacement,"enter","sheet")
        check(!rim.isConnected && current()?.dataset.controlMotion==="enter","stale loading sheet over the new panel")
        stop()
        fx.cancelControlMotion(replacement)
        replacement.remove()
        by("clip").append(panel)
        dialog.close()
        fx.controlMotion(by("plain"),"pending","result")
        fx.savePrefs({strength:"none"})
        fx.controlMotion(by("plain"),"success","result")
        check(!current(),"none cancels current and blocks new motion")
        fx.savePrefs({strength:"strong"})
        records.length=0
      })()`)
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
      await page.eval('fx.feel("send",{el:by("plain")}); fx.controlMotion(by("plain"),"failure","result")')
      assert.deepEqual(await take(), [])
      await page.eval('fx.savePrefs({anyway:true}); fx.controlMotion(by("plain"),"neutral","result"); by("plain").remove()')
      assert.deepEqual(await take(), ["neutral"])
      await page.waitFor('!document.querySelector("[data-control-motion]")', { timeout: 1000 })
      await page.cdp("Emulation.setEmulatedMedia", { features: [] })
      console.log(width, "single muted activations, route ownership, clipped exits, replacement and motion preferences passed")
    }
  })
} finally {
  clearTimeout(deadline)
  fixture.close()
}
