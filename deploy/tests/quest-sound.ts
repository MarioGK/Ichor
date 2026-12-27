/** Real-browser verification of progress sounds from incoming live Board updates. */
import { strict as assert } from "node:assert"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Board sounds skipped (no Chromium found).")
  process.exit(0)
}

const live = await fakeLive({
  project: [god("Lantern")],
  leader: [leader("Sable", "Lantern")],
  quest: [quest(1, "Lantern", "working", { hero: "Sable" }), quest(2, "Lantern", "working", { title: "Storage" })],
  task: [part(1, 1, "running"), part(1, 2, "waiting"), part(2, 1, "running")],
})
const status = "window.__ichorEffects.status()"
const audio = status + ".audio.played"

try {
  await withPage({ viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      localStorage.setItem("effects", JSON.stringify({sound:true, strength:"calm", volume:60, offered:true}));
      window.__liveConnections = 0;
      const Socket = window.WebSocket;
      window.WebSocket = class extends Socket {
        constructor(...args) {
          super(...args);
          this.addEventListener("open", () => { if (new URL(this.url).pathname === "/live") window.__liveConnections++ });
        }
      };
    ` })
    await page.goto(live.url + "/#w/Lantern/board")
    await page.waitFor(`!!document.querySelector('.gb-row[data-quest="q1"]') &&
      !!document.querySelector('.gb-row[data-quest="q2"]')`)
    assert.equal(await page.eval(audio), 0, "Initial hydration is silent")
    await page.eval(`const pad = document.createElement("div")
      pad.style.cssText = "position:fixed;inset:0;z-index:999999"
      document.body.append(pad)`)
    await page.tap([150, 20])
    await page.eval("pad.remove()")
    await Bun.sleep(150)
    const before = await page.eval<number>(audio)
    live.change("task", "t1-1", { state: "done" })
    await page.waitFor(`${status}.played.some(p => p.questId === "q1" && p.name === "vein")`)
    await page.waitFor(`!${status}.playing`)
    assert.equal(await page.eval(audio), before + 1, "A completed part plays one sound")

    live.change("quest", "q2", { state: "judging" })
    await page.waitFor(`${status}.played.some(p => p.questId === "q2" && p.name === "judge")`)
    await page.waitFor(`!${status}.playing`)
    assert.equal(await page.eval(audio), before + 2, "The Angel cue plays once")

    // A storage event is how changes in another tab update the live preference.
    await page.eval(`dispatchEvent(new StorageEvent("storage", {
      key: "effects", newValue: JSON.stringify({sound:false, strength:"calm", volume:60})
    }))`)
    live.change("task", "t1-2", { state: "done" })
    await page.waitFor(`${status}.played.some(p => p.questId === "q1" && p.name === "task")`)
    assert.equal(await page.eval(audio), before + 2, "Mute still allows visible progress")
    await page.waitFor(`!${status}.playing`)

    await page.eval(`dispatchEvent(new StorageEvent("storage", {
      key: "effects", newValue: JSON.stringify({sound:true, strength:"calm", volume:60})
    }))`)
    // Simulate the document becoming hidden independently of the CDP target.
    await page.eval(`Object.defineProperty(document, "hidden", {configurable:true, value:true});
      document.dispatchEvent(new Event("visibilitychange"))`)
    live.change("task", "t2-1", { state: "done" })
    await Bun.sleep(300)
    assert.equal(await page.eval(`${status}.played.length`), 3, "No playback while hidden")
    await page.eval(`delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))`)
    assert.equal(await page.eval(audio), before + 2, "A hidden tab does not play progress")
    await page.waitFor(`${status}.played.length === 4 && !${status}.playing`)

    live.quietly("quest", "q1", { state: "judging" })
    live.cut()
    await page.waitFor(`window.__liveConnections === 2`, { label: "Board reconnected" })
    await Bun.sleep(300)
    assert.equal(await page.eval(audio), before + 2, "A reconnect snapshot does not replay progress")
  })
  console.log("Board progress sounds played once on both cards. Hydration, mute, hidden tab and reconnect stayed silent.")
} finally { live.close() }
