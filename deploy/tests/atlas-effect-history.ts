/** The real Atlas and sound chain against a fake live connection. */
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Atlas history not proven here. Chromium is unavailable.")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

const now = Date.now() - 10_000
const q = (n: number, state: string, more = {}) => quest(n, "Lantern", state, { hero: "Ash", round: 2, ...more })
const live = await fakeLive({
  user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 }],
  project: [god("Lantern")],
  leader: [leader("Ash", "Lantern")],
  quest: [
    q(1, "delivered", { ended: now }),
    q(2, "asking", { events: [{ at: now, what: "planned" }] }),
    q(3, "working", { events: [{ at: now, what: "done", n: 1 }] }),
    ...[4, 5, 6, 7, 8].map(n => q(n, "pushing")),
  ],
})

// Observe actual Web Audio scheduling. The socket wrapper runs the chosen action
// immediately after receipt, before any promise, React lookup or stage timer.
const observe = `
  window.sounds = []
  window.resumes = []
  window.scenes = []
  window.received = []
  window.setSound = (sound, volume = 60) => {
    const newValue = JSON.stringify({ strength: "strong", sound, offered: true, volume })
    localStorage.setItem("effects", newValue)
    dispatchEvent(new StorageEvent("storage", { key: "effects", newValue }))
  }
  setSound(true)
  localStorage.setItem("effects-here", String(Date.now() - 3600000))
  window.WebSocket = class extends WebSocket {
    set onmessage(fn) {
      super.onmessage = e => {
        const m = JSON.parse(e.data)
        fn.call(this, e)
        received.push(m)
        if (m.hello && sessionStorage.getItem("tapAfterHello")) {
          sessionStorage.removeItem("tapAfterHello")
          dispatchEvent(new PointerEvent("pointerup"))
        }
        if (m.kind === "quest" && window.afterQuest) {
          const f = window.afterQuest
          window.afterQuest = null
          f()
        }
      }
    }
  }
  const start = OscillatorNode.prototype.start
  OscillatorNode.prototype.start = function(...args) {
    start.apply(this, args)
    sounds.push({ state: this.context.state, volume: window.output?.gain.value })
  }
  const connect = AudioNode.prototype.connect
  AudioNode.prototype.connect = function(...args) {
    if (args[0] === this.context.destination && this instanceof GainNode) window.output = this
    return connect.apply(this, args)
  }
  const resume = AudioContext.prototype.resume
  AudioContext.prototype.resume = function() {
    const mode = window.mode
    resumes.push(mode)
    if (mode === "fail") return Promise.reject(new Error("denied"))
    if (mode === "suspended") return Promise.resolve()
    if (mode === "late") return new Promise(resolve => window.release = () => resolve(resume.call(this)))
    return resume.call(this)
  }
  window.setHidden = hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden })
    document.dispatchEvent(new Event("visibilitychange"))
  }
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node.id === "effect") scenes.push(node.dataset.name)
      if (node.className === "back-lights") scenes.push("return lights")
    }
  }).observe(document, { childList: true, subtree: true })
`
const ready = (p: Page) => p.waitFor('!!document.querySelector(".atlas-city")', { timeout: 30000 })
const idle = (p: Page) => p.waitFor(`(() => {
  const s = window.__ichorEffects.status()
  return !s.playing && !s.queued && !s.audio.active && s.audio.state !== "running" &&
    !document.querySelector("#effect, .back-lights")
})()`, { timeout: 15000, label: "no canvas, queue or active audio" })

async function check(p: Page, expression: string, label: string) {
  if (!await p.eval(expression)) {
    const details = await p.eval(`({ scenes, sounds, resumes, status: window.__ichorEffects.status() })`)
    throw new Error(label + " " + JSON.stringify(details))
  }
  console.log(label)
}

async function feast(at: number) {
  const until = Date.now() + 5000
  while (live.get("user", "me").feast !== at) {
    if (Date.now() > until) throw new Error(`Expected feast ${at}, got ${live.get("user", "me").feast}`)
    await Bun.sleep(30)
  }
}

async function reconnect(p: Page) {
  const count = await p.eval<number>("received.filter(m => m.hello).length")
  live.cut()
  await p.waitFor(`received.filter(m => m.hello).length > ${count}`)
}

async function history(p: Page) {
  await p.goto(live.url + "/lantern")
  await ready(p)
  await feast(now)
  await Bun.sleep(900)
  await check(p, "!scenes.length && !sounds.length", "First visit establishes the baseline without replaying old news")

  for (const n of [4, 5]) live.quietly("quest", "q" + n, { state: "delivered", ended: now + n })
  await p.eval('sessionStorage.setItem("tapAfterHello", "1")')
  await p.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  await p.reload()
  await ready(p)
  await p.waitFor(`document.querySelector('#effect[data-name="delivered"][data-still="true"] canvas')?.width &&
    document.querySelector("#effect .effect-words")?.textContent.includes("2")`, { label: "one still and words for both unseen deliveries" })
  await feast(now + 5)
  await reconnect(p)
  await idle(p)
  await check(p, 'scenes.join() === "delivered" && !sounds.length', "A tap after hello cannot give the waiting bloom a sound")
  await p.eval('location.hash = "w/Lantern/board"')
  await p.waitFor('!!document.querySelector(\'.app[data-view="board"]\')')
  await p.eval('location.hash = "w/Lantern"')
  await ready(p)
  await reconnect(p)
  await Bun.sleep(900)
  await check(p, 'scenes.join() === "delivered"', "Reconnect and remount do not replay a seen delivery")

  await p.eval("setHidden(true)")
  live.change("quest", "q6", { state: "delivered", ended: now + 6 })
  live.change("user", "me", { feast: now + 6 })
  await p.waitFor(`received.some(m => m.kind === "user" && m.doc.feast === ${now + 6})`)
  live.change("quest", "q7", { state: "delivered", ended: now + 7 })
  await p.waitFor('received.some(m => m.kind === "quest" && m.doc.id === "q7")')
  await reconnect(p)
  await p.eval("setHidden(false)")
  await p.waitFor('document.querySelector("#effect .effect-words")?.textContent.includes("7")', { label: "only the unseen delivery on return" })
  await feast(now + 7)
  await idle(p)
  await p.eval("setHidden(true); setHidden(false)")
  await Bun.sleep(900)
  await check(p, 'scenes.join() === "delivered,delivered" && !sounds.length', "Hidden deliveries respect the other device and bloom once in silence")

  await p.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
  live.quietly("quest", "q8", { state: "delivered", ended: now + 8 })
  await reconnect(p)
  await p.waitFor('scenes.length === 3 && sounds.length >= 14', { label: "reconnected delivery and its chord" })
  await feast(now + 8)
  await idle(p)
  await check(p, 'scenes.join() === "delivered,delivered,delivered" && sounds.length === 14 && window.__ichorEffects.status().audio.played === 1',
    "One animated bloom and one delivery sound on reconnect, without return lights")
}

async function deferred(p: Page, width: number) {
  const city = await fakeLive({
    project: [god("Lantern")],
    leader: [leader("Ash", "Lantern"), leader("Elm", "Lantern", { field: "Storage" })],
    quest: [q(1, "pushing", { hero: "Elm" }), q(2, "pushing")],
  })
  try {
    await p.setViewport({ width, height: width === 360 ? 800 : 844, scale: 1, mobile: width < 500, touch: true })
    await p.goto(city.url + "/lantern/city/pages")
    await p.waitFor(`!!document.querySelector('.atlas-city-card[data-place="q2"]')`)
    city.change("quest", "q1", { state: "delivered", ended: now })
    await p.waitFor('received.some(m => m.kind === "quest" && m.doc.id === "q1")')
    await Bun.sleep(2400)
    await check(p, "!scenes.length", width + " Storage waits outside Pages")
    city.change("quest", "q2", { state: "delivered", ended: now + 1 })
    await p.waitFor('window.__ichorEffects.status().played.at(-1)?.questId === "q2"')
    await idle(p)
    if (city.get("user", "me").feast !== now + 1) throw new Error("Pages feast missing")
    // Once Pages advances the feast, a fresh document needs the older delivery on disk.
    await check(p, `(() => {
      const saved = JSON.parse(localStorage.getItem("effects-deferred:me") ?? "null")
      return saved?.through === ${now + 1} && saved.ended?.q1 === ${now}
    })()`, width + " Storage remains saved as unseen after Pages")
    await p.eval('sessionStorage.setItem("tapAfterHello", "1")')
    await p.goto(city.url + "/lantern")
    await ready(p)
    await p.waitFor('scenes.includes("delivered")', { label: width + " Storage bloom in a fresh World document" })
    await idle(p)
    await check(p, `scenes.join() === "delivered" && !sounds.length &&
      window.__ichorEffects.status().played.at(-1)?.questId === "q1" &&
      !window.__ichorEffects.status().played.at(-1).sound`, width + " Storage alone blooms silently after Pages")
    await p.reload()
    await ready(p)
    await Bun.sleep(1500)
    await check(p, "!scenes.length && !sounds.length", width + " Neither delivery replays on reload")
  } finally { city.close() }
}

async function audio(p: Page) {
  await p.goto(live.url + "/lantern/city/pages")
  await p.waitFor(`!!document.querySelector('.atlas-city-card[data-place="q3"]')`)
  await Bun.sleep(650)
  await check(p, "!scenes.length && !sounds.length && !window.__ichorEffects.status().audio.created", "No historic card news or context before a tap")
  const change = async (state: string, name: string) => {
    const count = await p.eval<number>("scenes.length")
    live.change("quest", "q3", { state })
    await p.waitFor(`scenes.length > ${count} && scenes[${count}] === "${name}"`, { interval: 20, label: name })
  }
  await change("judging", "judge")
  await idle(p)
  await check(p, "!sounds.length && !resumes.length", "A live moment before the first tap stays silent")
  await p.eval(`const pad = document.createElement("div")
    pad.style.cssText = "position:fixed;inset:0;z-index:999999"
    document.body.append(pad)`)
  await p.tap([100, 100])
  await p.eval("pad.remove()")
  await p.waitFor('window.__ichorEffects.status().audio.state === "suspended"')

  await p.eval("setSound(false); window.afterQuest = () => setSound(true)")
  await change("working", "back")
  await idle(p)
  await check(p, "!sounds.length", "Turning sound on after receipt does not revive the event")
  for (const mode of ["fail", "suspended", "late"]) {
    await p.eval(`window.mode = "${mode}"`)
    await change("judging", "judge")
    await p.waitFor(`resumes.includes("${mode}")`, { label: mode + " resume was exercised" })
    if (mode === "late") {
      await Bun.sleep(240)
      await p.eval("release()")
    }
    await idle(p)
    await check(p, "!sounds.length && !window.__ichorEffects.status().audio.played", mode + " resume schedules no sources")
    await p.eval("setSound(false)")
    await change("working", "back")
    await idle(p)
    await p.eval("setSound(true)")
  }
  await p.eval(`window.mode = "normal"; setSound(true, 35)
    const card = document.createElement("article")
    card.dataset.quest = "q3"
    card.style.cssText = "position:fixed;left:10px;top:10px;width:150px;height:70px"
    document.body.append(card)`)
  await change("judging", "judge")
  await idle(p)
  // One sub and three tones in the Angel sound, even with a second visible card.
  await check(p, `sounds.length === 4 && sounds.every(s => s.state === "running" && Math.abs(s.volume - .35 ** 1.6) < .0001)
    && window.__ichorEffects.status().audio.played === 1`, "City and card schedule one Angel sound at the chosen loudness")
  await p.eval("window.afterQuest = () => setSound(false)")
  await change("working", "back")
  await idle(p)
  await check(p, "sounds.length === 4", "Disabling sound before playback is respected")
}

try {
  await withPage({}, async p => {
    await p.setViewport({ width: 390, height: 844, scale: 1, mobile: true, touch: true })
    await p.cdp("Page.addScriptToEvaluateOnNewDocument", { source: observe })
    await history(p)
    await audio(p)
    for (const width of [360, 390, 1440]) await deferred(p, width)
  })
} finally { live.close() }
