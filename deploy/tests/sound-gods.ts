/** Hear the real app's synth from first tap through touch, links and Alt+number. No remote traffic. */
import { strict as assert } from "node:assert"
import { fakeLive, god } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("God switch sounds skipped (Chromium unavailable).")
  process.exit(0)
}

const live = await fakeLive({ project: [god("Lantern"), god("Quill")] })
try {
  await withPage({ viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      localStorage.setItem("effects", JSON.stringify({sound:true, strength:"calm", volume:60, offered:true}))
      window.heard = []
      window.bells = []
      const create = AudioContext.prototype.createOscillator
      AudioContext.prototype.createOscillator = function() {
        const osc = create.call(this)
        const set = osc.frequency.setValueAtTime
        osc.frequency.setValueAtTime = function(value, at) {
          heard.push(value)
          if (value === 156) bells.push(osc.detune.value)
          return set.call(this, value, at)
        }
        return osc
      }
    ` })
    const tap = async (selector: string) => {
      const button = `document.querySelector(${JSON.stringify(selector)})`
      await page.waitFor(`${button}?.getBoundingClientRect().width > 0`, { label: selector })
      await page.tap(await page.eval<[number, number]>(`(() => {
        const r = ${button}.getBoundingClientRect()
        return [r.x + r.width/2, r.y + r.height/2]
      })()`))
    }
    const heard = async (expected: number[], name: string) => {
      // Navigation schedules its cue after click dispatch. Give a busy browser
      // time to start it, then keep the full window for duplicates and silence.
      if (expected.length) await page.waitFor("heard.length > 0", { timeout: 2_000, label: name })
      await Bun.sleep(180)
      assert.deepEqual(await page.eval("heard.splice(0)"), expected, name)
    }
    const cue = [156, 312]
    await page.goto(live.url)
    await page.waitFor("!!document.querySelector('.wd-god-row')")
    await heard([], "startup")
    await tap('.wd-god-row[data-god="Lantern"]')
    await heard(cue, "first God from home")
    await tap(".mn-ptab")
    await heard([185], "Gods menu")
    await tap('.mn-row[data-god="Quill"]')
    await heard(cue, "change God on phone")
    await tap(".mn-ptab[data-nav='w/Quill/board']")
    await heard([185], "within the same God")
    console.log("Phone taps played one cue per move. God changes sounded different from tabs.")
    await page.setViewport({width: 1440, height: 900})
    await tap('.mn-row[data-god="Lantern"]')
    await heard(cue, "desktop rail")
    const shortcut = async () => {
      const code = await page.eval<string>(`document.querySelector('.mn-row[data-god="Quill"]').getAttribute("aria-keyshortcuts").slice(-1)`)
      await page.press("Digit" + code, { alt: true })
    }
    await shortcut()
    await heard(cue, "Alt and a number")
    const [first, second, back, again] = await page.eval<[number, number, number, number]>("bells")
    assert.ok(Math.abs(first - second) > 60, "these Gods have distinct pitches")
    assert.ok(Math.abs(first - back) <= 60 && Math.abs(second - again) <= 60, "each God keeps its pitch across controls")
    // Navigation intercepts this anchor. Preventing a full page load must not swallow the cue.
    await page.eval(`(() => {
      const link = document.body.appendChild(document.createElement("a"))
      link.id = "test-link"; link.href = "#w/Quill/board"; link.textContent = "Quests"
      link.style.cssText = "position:fixed;top:20px;right:20px;z-index:99999;padding:20px"
    })()`)
    await tap("#test-link")
    await heard([128], "intercepted internal link")
    await page.eval(`dispatchEvent(new StorageEvent("storage", {key:"effects",newValue:'{"sound":false}'}))`)
    await tap('.mn-row[data-god="Lantern"]')
    await shortcut()
    await heard([], "muted God changes")
    console.log("Rail, Alt+number and internal links played once. Startup and muted God changes stayed silent.")
  })
} finally { live.close() }
