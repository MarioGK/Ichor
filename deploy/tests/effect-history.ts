/** The real quest board and sound chain against a fake live connection. */
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Board sound history not proven here. Chromium is unavailable.")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

const live = await fakeLive({
  user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 }],
  project: [god("Lantern")],
  leader: [leader("Ash", "Lantern")],
  quest: [
    ...[3, 4, 5].map(n => quest(n, "Lantern", "working", { hero: "Ash", round: 2 })),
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
  window.WebSocket = class extends WebSocket {
    set onmessage(fn) {
      super.onmessage = e => {
        const m = JSON.parse(e.data)
        fn.call(this, e)
        received.push(m)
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
    sounds.push({ type: this.type, state: this.context.state, volume: window.output?.gain.value })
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
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node.matches?.("#effect, .quest-reaction-overlay")) scenes.push(node.dataset.name)
      if (node.className === "back-lights") scenes.push("return lights")
    }
  }).observe(document, { childList: true, subtree: true })
`
const idle = (p: Page) => p.waitFor(`(() => {
  const s = window.__ichorEffects.status()
  return !s.playing && !s.queued && !s.audio.active && s.audio.state !== "running" &&
    !document.querySelector("#effect, .quest-reaction-overlay, .back-lights")
})()`, { timeout: 15000, label: "no canvas, queue or active audio" })

async function check(p: Page, expression: string, label: string) {
  if (!await p.eval(expression)) {
    const details = await p.eval(`({ scenes, sounds, resumes, status: window.__ichorEffects.status() })`)
    throw new Error(label + " " + JSON.stringify(details))
  }
  console.log(label)
}

async function audio(p: Page) {
  await p.goto(live.url + "/#w/Lantern/board")
  await p.waitFor(`!!document.querySelector('.gb-row[data-quest="q3"]')`)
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
  // A slow device resume intentionally drops the cue, as tested above.
  // Start the two-card check with the real output running at the chosen volume.
  await p.eval("window.output.context.resume()")
  await p.waitFor('window.__ichorEffects.status().audio.state === "running"')
  await change("judging", "judge")
  await idle(p)
  // Board review plays the contextual Angel cue (scene 3): swipe, impact and two high tones.
  await check(p, `sounds.map(s => s.type).join() === "triangle,sine,triangle,sine,sine" &&
    sounds.every(s => s.state === "running" && Math.abs(s.volume - .35 ** 1.6) < .0001)
    && window.__ichorEffects.status().audio.played === 1`, "Two cards schedule one Angel sound at the chosen loudness")
  await p.eval("window.afterQuest = () => setSound(false)")
  await change("working", "back")
  await idle(p)
  await check(p, "sounds.length === 5 && window.__ichorEffects.status().audio.played === 1", "Disabling sound before playback is respected")
}

async function history(p: Page) {
  await p.goto(live.url + "/#w/Lantern/chat")
  await p.waitFor('!!document.querySelector(".gchat [data-quest=q4]") && document.hasFocus()')
  await p.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  await p.eval(`Object.defineProperty(document, "hidden", { configurable: true, value: true })
    document.dispatchEvent(new Event("visibilitychange"))`)
  const ended = Date.now()
  live.change("quest", "q4", { state: "delivered", ended })
  live.change("user", "me", { feast: ended })
  live.change("quest", "q5", { state: "delivered", ended: ended + 1 })
  await p.waitFor('received.some(m => m.kind === "quest" && m.doc.id === "q5")')
  await check(p, "!scenes.length && !sounds.length", "Hidden updates stay quiet")
  await p.eval('delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))')
  await p.waitFor('document.querySelector("canvas.quest-reaction-overlay[data-still][data-name=delivered][data-quest-id=q5]")?.width')
  await idle(p)
  const count = await p.eval<number>("received.filter(m => m.hello).length")
  live.cut()
  await p.waitFor(`received.filter(m => m.hello).length > ${count}`)
  await Bun.sleep(900)
  await check(p, 'scenes.join() === "delivered" && !sounds.length', "Only the unseen delivery replayed, once across reconnect")
}

try {
  await withPage({}, async p => {
    await p.setViewport({ width: 390, height: 844, scale: 1, mobile: true, touch: true })
    await p.cdp("Page.addScriptToEvaluateOnNewDocument", { source: observe })
    await audio(p)
  })
  await withPage({}, async p => {
    await p.setViewport({ width: 390, height: 844, scale: 1, mobile: true, touch: true })
    await p.cdp("Page.addScriptToEvaluateOnNewDocument", { source: observe })
    await history(p)
  })
} finally { live.close() }
