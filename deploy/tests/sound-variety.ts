/** Render the live synthesizers in Chromium, then tap native controls on a touch screen. */
import { strict as assert } from "node:assert"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Sound variety skipped (no Chromium found).")
  process.exit(0)
}

const sound = await serveModule({ entry: "src/web/effects/sound.ts" })
try {
  await withPage({ viewport: "phone" }, async page => {
    await page.goto(sound.url)
    const rendered = await page.eval<number>(`(async () => {
      const s = await import(document.scripts[0].src)
      let count = 0
      for (const [lengths, schedule] of [[s.MOVE_SOUND_LENGTH, s.scheduleMoveSound], [s.SOUND_LENGTH, s.scheduleMomentSound]]) {
        for (const [name, length] of Object.entries(lengths)) {
          let previous, energy
          for (let i = 0; i < 3; i++) {
            const ctx = new OfflineAudioContext(1, Math.ceil((length + .3) * 22050), 22050)
            const cue = schedule(s.createChain(ctx, 100), name, .01)
            if (cue.endAt > length + .08) throw new Error(name + " exceeds its cleanup time")
            const samples = (await ctx.startRendering()).getChannelData(0)
            let peak = 0, total = 0, delta = 0
            for (let j = 0; j < samples.length; j++) {
              peak = Math.max(peak, Math.abs(samples[j]))
              total += samples[j] ** 2
              if (previous) delta += (samples[j] - previous[j]) ** 2
            }
            if (!(peak > .01 && peak < 1)) throw new Error(name + " silent or clipped: " + peak)
            if (previous && delta < total * .001) throw new Error(name + " repeated the same sound")
            if (previous && !(total / energy > .5 && total / energy < 2)) throw new Error(name + " jumped in loudness")
            previous = samples
            energy = total
            count++
          }
        }
      }
      return count
    })()`)
    assert.equal(rendered, 72)
    console.log("Chromium rendered 72 variations of 24 cues. No adjacent repeats, clipping or volume jumps.")
  })
} finally { sound.close() }

const moves = await serveModule({
  entry: "src/web/effects/feel.ts",
  bodyHtml: '<button role="tab">Tab</button><button aria-expanded="false">Open</button><button>Custom</button><button disabled>Disabled</button><input type="text"><input type="checkbox"><button class="gk-btn">Retry</button><div role="menuitem">Copy</div><a href="#next">Link</a><button aria-disabled="true">Busy</button><form><button type="submit">Submit</button></form>',
})
try {
  await withPage({ viewport: "phone" }, async page => {
    await page.goto(moves.url)
    await page.eval(`(async () => {
      const {feel} = await import(document.scripts[0].src)
      const create = AudioContext.prototype.createOscillator
      window.heard = []
      AudioContext.prototype.createOscillator = function() {
        const osc = create.call(this)
        const set = osc.frequency.setValueAtTime
        osc.frequency.setValueAtTime = function(value, at) {
          heard.push(value)
          return set.call(this, value, at)
        }
        return osc
      }
      window.enable = sound => dispatchEvent(new StorageEvent("storage", {
        key: "effects", newValue: JSON.stringify({sound, volume:60})
      }))
      window.controls = [...document.querySelectorAll("button,input,a,[role=menuitem]")]
      controls.forEach(el => el.style.cssText = "display:block;width:100px;height:50px")
      controls[6].onclick = e => e.stopPropagation()
      controls[2].onclick = () => { feel("send"); feel("press") }
      document.forms[0].onsubmit = e => { e.preventDefault(); feel("send") }
      enable(true)
    })()`)
    const tap = async (i: number) => {
      await page.tap(await page.eval<[number, number]>(`(() => {
        const r = controls[${i}].getBoundingClientRect()
        return [r.x + r.width/2, r.y + r.height/2]
      })()`))
      await Bun.sleep(170)
      return page.eval<number[]>("heard.splice(0)")
    }
    assert.deepEqual(await tap(0), [185], "native tab")
    assert.deepEqual(await tap(1), [128], "expand button")
    assert.deepEqual(await tap(2), [164.8, 116], "one send cue, no extra press")
    assert.deepEqual(await tap(3), [], "disabled button")
    assert.deepEqual(await tap(4), [], "typing field")
    assert.deepEqual(await tap(5), [260, 120], "checkbox")
    assert.deepEqual(await tap(6), [138], "shared button without its own cue")
    assert.deepEqual(await tap(7), [138], "menu item")
    assert.deepEqual(await tap(8), [128], "link")
    assert.deepEqual(await tap(9), [], "unavailable action")
    assert.deepEqual(await tap(10), [164.8, 116], "form submission without a second press")
    await page.eval("enable(false)")
    assert.deepEqual(await tap(0), [], "muted tab")
    console.log("Touch controls played one cue per action. Disabled, text entry and muted controls stayed silent.")
  })
} finally { moves.close() }
