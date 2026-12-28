// One Ichor and one Chromium with a looping microphone. Only the two proxies are fake.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { FakeTs } from "../fake-ts.ts"
import type { Message } from "../../src/types.ts"
import { encodeWav } from "../../src/web/voice/wav.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

function need(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why)
}

const chrome = findChromium() ?? Bun.which("chromium") ?? Bun.which("google-chrome") ?? Bun.which("chromium-browser")
if (!chrome) {
  console.log("Chromium is unavailable. Browser checks were skipped in dictation-place.ts.")
  process.exit(process.env.ICHOR_TEST === "1" ? 0 : 1)
}

const project = {
  id: "proj-atlas", name: "Atlas", url: "https://example.invalid/atlas.git",
  branch: "main", rule: "any", servers: [], push: "ask",
  models: Object.fromEntries(["god", "leader", "party", "judge", "helper"].map(role =>
    [role, "claudeAgent/claude-opus-5-6:medium"])),
}
const spoken = "orange lantern"
let away = false
let requests = 0
let gate: Promise<void> | undefined
const proxy = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 30,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === "/v1/messages") {
      const body = await req.json() as { messages: { content: string }[] }
      const text = /<transcript>\s*([\s\S]*?)\s*<\/transcript>/.exec(body.messages[0]!.content)?.[1] ?? ""
      return Response.json({ content: [{ type: "text", text }] })
    }
    if (path !== "/v1/audio/transcriptions") return new Response(null, { status: 404 })
    const file = (await req.formData()).get("file")
    if (!(file instanceof File) || file.size <= 44) return new Response(null, { status: 400 })
    requests++
    if (away) return new Response("away", { status: 503 })
    await gate
    return Response.json({
      text: spoken, language: "english",
      segments: [{ text: spoken, no_speech_prob: 0.02, avg_logprob: -0.18, compression_ratio: 1.1 }],
    })
  },
})

// page-kit takes a binary path. Forward its profile and debugging flags unchanged.
function microphone(home: string, bin: string) {
  const wav = join(home, "speech.wav")
  const samples = new Float32Array(48_000 * 4)
  for (let i = 0; i < samples.length; i++) {
    const t = i / 48_000
    const phase = 2 * Math.PI * 160 * t + 8 * Math.sin(2 * Math.PI * t)
    samples[i] = (0.14 + 0.08 * Math.sin(22 * t)) *
      (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(7 * phase))
  }
  writeFileSync(wav, encodeWav(samples, 48_000))
  const launcher = join(home, bin.includes("headless") ? "headless-shell" : "chrome")
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  writeFileSync(launcher, `#!/bin/sh
exec ${quote(bin)} --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture=${quote(wav)} "$@"
`, { mode: 0o700 })
  return launcher
}

const mic = ".say .write .voice-btn"
const send = ".say .write button.send"
const field = 'document.querySelector(".say textarea")'
const state = 'document.querySelector(".say .dictation")?.dataset.state'
const focused = `document.activeElement === ${field}`
const empty = `!${field}.value && !document.querySelector(".say .tray li")`
const frames = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))"
type Point = { x: number; y: number }
type Box = Point & { width: number; height: number }
type Pair = { mic: Box; send: Box }

function still(a: Box, b: Box, label: string, horizontal = false) {
  const keys = horizontal ? ["x"] as const : ["x", "y", "width", "height"] as const
  for (const k of keys) need(Math.abs(a[k] - b[k]) < 1, `${label} changed ${k} from ${a[k]} to ${b[k]}`)
}

async function layout(page: Page, label: string, recording = false) {
  await page.eval(frames)
  const pair = await page.eval<Pair>(`(() => {
    const m = document.querySelector("${mic}"), s = document.querySelector("${send}");
    if (!m || !s || s.previousElementSibling !== m)
      throw Error("The dictation button is not directly left of Send");
    if (document.querySelector(".voice-auto")) throw Error("The old dictation switch is still visible");
    if (m.ariaLabel !== "${recording ? "Stop dictation" : "Dictate"}") throw Error("Unexpected voice label " + m.ariaLabel);
    if (${recording} && (!window.pressedMic?.isConnected || m !== window.pressedMic || !m.matches(".voice-stop")))
      throw Error("Recording replaced the pressed button");
    if (${recording} && ![".voice-meter", ".voice-cancel"].every(sel => document.querySelector(".say .voice-bar " + sel)))
      throw Error("Recording strip is incomplete");
    const a = m.getBoundingClientRect(), b = s.getBoundingClientRect();
    const gap = b.left - a.right;
    if (gap < 6 || gap > 12 || Math.abs(a.top+a.height/2-b.top-b.height/2) >= 1)
      throw Error("Dictation and Send are misaligned or too far apart, gap " + gap);
    if (document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth)
      throw Error("The page scrolls sideways");
    for (const [button, r] of [[m,a],[s,b]]) {
      const style = getComputedStyle(button)
      if (style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.borderTopWidth !== "0px" || style.boxShadow !== "none")
        throw Error(button.ariaLabel + " should be an unframed icon: " + [style.backgroundColor, style.borderTopWidth, style.boxShadow])
      if (r.width < 44 || r.height < 44 || r.left < 0 || r.top < 0 || r.bottom > innerHeight || r.right > innerWidth)
        throw Error(button.ariaLabel + " is too small or outside the window " + JSON.stringify(r));
      if (!button.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2)) && !button.disabled)
        throw Error(button.ariaLabel + " is covered");
    }
    for (const el of document.querySelectorAll(".say *")) {
      if (el.contains(m) || el.contains(s) || m.contains(el) || s.contains(el)) continue;
      const r = el.getBoundingClientRect();
      // Scrolled-away message rows can extend past their visible scrollport.
      let { left, right, top, bottom } = r
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent)
        const box = parent.getBoundingClientRect()
        if (style.overflowX !== "visible") { left = Math.max(left, box.left); right = Math.min(right, box.right) }
        if (style.overflowY !== "visible") { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom) }
      }
      if (left < right && top < bottom && left < b.left && right > a.right && bottom > a.top && top < a.bottom &&
          getComputedStyle(el).visibility === "visible" && getComputedStyle(el).opacity !== "0")
        throw Error("Something stands between Dictate and Send: " + el.outerHTML.slice(0,120));
    }
    return { mic: a.toJSON(), send: b.toJSON() };
  })()`).catch(e => { throw new Error(`${label}: ${e.message}`) })
  return pair
}

class Input {
  constructor(readonly page: Page, readonly touch: boolean) {}

  async box(selector: string) {
    return this.page.eval<Box>(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`)
  }

  async down(selector: string) {
    if (selector === mic) await this.page.eval(`void (window.pressedMic = document.querySelector("${mic}"))`)
    const r = await this.box(selector)
    const p = { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    if (this.touch) await this.page.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] })
    else await this.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...p, button: "left", buttons: 1, clickCount: 1 })
    return p
  }

  async up(p: Point) {
    if (this.touch) await this.page.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    else await this.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...p, button: "left", buttons: 0, clickCount: 1 })
  }

  async tap(selector: string) {
    const before = await this.box(selector)
    const hadFocus = selector === send && await this.page.eval<boolean>(focused)
    const p = await this.down(selector)
    await Bun.sleep(70)
    if (selector === send) {
      still(before, await this.box(send), "Send while pressed")
      need(await this.page.eval(focused) === hadFocus, "Pressing Send changed focus before release")
    }
    await this.up(p)
  }

  async write(text: string) {
    await this.page.eval(`${field}.focus(); ${field}.select()`)
    if (text) await this.page.cdp("Input.insertText", { text })
    else await this.page.press("Backspace")
    await this.page.waitFor(`${field}.value === ${JSON.stringify(text)}`)
    await this.page.eval(frames)
  }

  async speaking() {
    await this.page.waitFor(`${state} === "on" && !!document.querySelector(".say .voice-time")?.textContent?.match(/0:0[1-9]/)`,
      { label: "at least one second of recorded speech" })
  }

  async draft() {
    await this.page.waitFor(`${field}.value.toLowerCase().includes("${spoken}") &&
      !!document.querySelector('.say .tray .chip-sound[data-state="ready"]')`, { label: "spoken words and uploaded recording" })
    await this.page.eval(frames)
  }

  async removeFile() {
    await this.tap(".say .tray .chip-remove")
    await this.page.waitFor('!document.querySelector(".say .tray li")')
  }
}

async function sizes(page: Page, file: string) {
  for (const [width, height] of [[360,780], [390,844], [1440,900], [390,420]] as const) {
    const mobile = width !== 1440
    const input = new Input(page, mobile)
    const label = `${width}x${height}`
    await page.setViewport({ width, height, mobile })
    await page.waitFor(`innerWidth === ${width} && Math.abs(innerHeight - ${height}) <= 1`)
    const idle = await layout(page, label + " empty")
    await input.write("first line\nsecond line\nthird line")
    const written = await layout(page, label + " with text")
    for (const key of ["mic", "send"] as const) still(idle[key], written[key], label + " " + key, true)
    await page.chooseFiles('.say .write input[type=file]', [file])
    await page.waitFor('!!document.querySelector(\'.say .tray li[data-state="ready"]\')')
    await layout(page, label + " with file")
    await input.removeFile()
    const before = await layout(page, label + " before recording")
    await input.tap(mic)
    await page.waitFor(`${state} === "on"`)
    const active = await layout(page, label + " recording", true)
    for (const key of ["mic", "send"] as const) still(before[key], active[key], label + " " + key)
    await input.speaking()
    await input.tap(".say .voice-stop")
    await input.draft()
    need(await page.eval(`${field}.value.includes("first line")`), "Stop lost the written draft")
    await input.removeFile()
    await input.write("")
    console.log(label, "empty, written, attached and recording", JSON.stringify(active))
  }
}

async function gestures(input: Input) {
  const { page } = input
  // The legacy preference used to send even an initially empty draft on Stop.
  await input.tap(mic)
  await input.speaking()
  await input.tap(".say .voice-stop")
  await input.draft()
  await input.removeFile()
  await input.write("keep these words")
  for (const overSend of [false, true]) {
    const p = await input.down(mic)
    await input.speaking()
    const r = await input.box(send)
    const end = overSend ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : { x: p.x - 100, y: p.y }
    await page.cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [end] })
    await page.waitFor('!!document.querySelector(".say .dictation[data-sliding]")')
    await input.up(end)
    await page.waitFor(`${state} === "idle" && !!document.querySelector(".say .voice-undo")?.getClientRects().length`)
    need(await page.eval(`${field}.value === "keep these words" && !document.querySelector(".say .tray li")`),
      "Cancelling changed the draft")
  }
  await input.tap(".say .voice-undo button")
  await input.draft()
  need(await page.eval(`${field}.value.includes("keep these words")`), "Undo lost the written draft")
  await input.removeFile()
  await input.write("")
  const p = await input.down(mic)
  await input.speaking()
  await input.up(p)
  await input.draft()
  await input.removeFile()
  await input.write("")
}

// Count committed messages, including duplicates which the optimistic UI might hide.
async function sends(page: Page, ts: FakeTs, file: string) {
  const messages = () => ts.docs<Message>("message")
    .filter(m => m.from === "you" && m.project === project.id)
  const seen = new Set<string>()
  function unchanged() {
    need(messages().length === seen.size, "A message was sent twice or without a press on Send")
  }
  async function delivered(text: string, voice: boolean, extraFile = false) {
    await page.waitFor(empty, { label: "empty field and tray after Send" })
    const end = Date.now() + 10_000
    while (messages().length === seen.size && Date.now() < end) await Bun.sleep(50)
    const added = messages().filter(m => !seen.has(m.id))
    need(added.length === 1, `One press sent ${added.length} messages for "${text}"`)
    const m = added[0]!
    seen.add(m.id)
    if (!voice) need(m.text === text && !m.media?.length, "Wrong text message: " + JSON.stringify(m))
    else {
      for (const part of [text, away ? "" : spoken].filter(Boolean))
        need(m.text.toLowerCase().split(part).length === 2, `Expected "${part}" once in "${m.text}"`)
      need(m.media?.length === (extraFile ? 2 : 1), "Wrong attachment count: " + JSON.stringify(m))
      const rows = m.media.map(id => ts.get<{ voice?: boolean; name: string }>("media", id))
      need(rows.filter(row => row?.voice).length === 1, "Expected exactly one recording")
      if (extraFile) need(rows.some(row => row?.name === "note.txt"), "Missing the added file")
    }
    await page.eval(frames)
    unchanged()
    console.log("Delivered once", m.id, m.text, m.media ?? [])
  }

  unchanged()
  for (const touch of [true, false]) {
    await page.setViewport({ width: 390, height: 844, mobile: true, touch })
    const input = new Input(page, touch)
    for (const focus of [true, false]) {
      const text = `${touch ? "touch" : "mouse"} ${focus ? "focused" : "blurred"}`
      await input.write(text)
      if (!focus) await page.eval(`
        ${field}.blur()
        window.draftAtFocus = null
        ${field}.addEventListener("focus", e => { window.draftAtFocus = e.target.value }, { once: true })
      `)
      need(await page.eval(focused) === focus, "Wrong initial focus for " + text)
      await input.tap(send)
      await delivered(text, false)
      if (!focus) need(await page.eval("window.draftAtFocus") === text, "Send did not focus the draft before clearing it")
      need(await page.eval(focused), "Send left the empty field unfocused for " + text)
    }
  }

  await page.setViewport("phone")
  const input = new Input(page, true)

  // Once a recording is removed, its delayed cleanup must not swallow Send on the remaining text.
  await page.eval(`(() => {
    const original = window.fetch
    window.fetch = async (...args) => {
      if (args[0] !== "/voice/right") return original(...args)
      window.fetch = original
      const response = await original(...args)
      await new Promise(resolve => { window.finishCleanup = resolve })
      return response
    }
  })()`)
  await input.tap(mic)
  await input.speaking()
  await input.tap(".say .voice-stop")
  await input.draft()
  await page.waitFor('!!window.finishCleanup && document.querySelector(".say .voice-status")?.innerText.includes("Tidying")')
  await input.removeFile()
  await input.write("send only this")
  await input.tap(send)
  await page.eval("window.finishCleanup()")
  await delivered("send only this", false)

  for (const mode of ["slow", "empty", "finishing", "edited", "attachment", "away"]) {
    const text = mode === "empty" || mode === "away" ? "" : "written " + mode
    await input.write(text)
    away = mode === "away"
    const before = requests
    const changed = mode === "edited" || mode === "attachment"
    const slow = mode === "slow" || mode === "finishing" || changed
    const pending = Promise.withResolvers<void>()
    if (slow) gate = pending.promise
    try {
      await input.tap(mic)
      await input.speaking()
      if (mode === "finishing") {
        await input.tap(".say .voice-stop")
        await page.waitFor(`${state} === "ending"`)
      }
      if (slow) await page.eval(`${field}.blur()`)
      await input.tap(send)
      if (slow) {
        await page.waitFor(focused, { label: "field focused while speech is pending", timeout: 1500 })
        const end = Date.now() + 5000
        while (requests === before && Date.now() < end) await Bun.sleep(40)
        need(requests > before, "No speech request after Stop or Send")
        await page.waitFor(`${state} === "ending"`, { label: "finishing while speech is delayed" })
        if (mode === "edited") await input.write("revised draft")
        if (mode === "attachment") {
          await page.chooseFiles('.say .write input[type=file]', [file])
          await page.waitFor('document.querySelector(".say .tray")?.innerText.includes("note.txt")')
        }
        if (mode === "slow") {
          // Beyond the former 8s and 10s deadlines, within the 20s speech timeout.
          await Bun.sleep(12_000)
          unchanged()
          need(requests === before + 1, "Send started another transcription while the first was pending")
          need(await page.eval(`${state} === "ending" && ${field}.value === ${JSON.stringify(text)}`),
            "Send did not keep the draft while waiting for the last words")
        }
        await page.eval(frames)
        unchanged()
      }
    } finally {
      pending.resolve()
      gate = undefined
    }
    const expected = mode === "edited" ? "revised draft" : text
    if (changed) {
      await input.draft()
      await page.waitFor('document.querySelector(".say .voice-status")?.innerText.includes("press Send again")')
      need(await page.eval(`${field}.value.includes(${JSON.stringify(expected)})`), "Dictation replaced the draft")
      unchanged()
      await input.tap(send)
    }
    await delivered(expected, true, mode === "attachment")
    if (away) need(await page.eval(`(() => {
      const status = document.querySelector(".say .voice-status")
      return status?.getClientRects().length && /recording is safe/i.test(status.innerText)
    })()`), "The speech service was away and Send did not explain that the recording was kept")
    need(await page.eval(focused), "Voice Send left the empty field unfocused for " + mode)
    need(requests > before, "The microphone never reached the speech service for " + mode)
  }
  return unchanged
}

async function run(bin: string) {
  const app = await startIchor({
    docs: [{ kind: "project", id: project.id, doc: project }],
    env: {
      ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.com",
      SPEECH: JSON.stringify({ url: `${proxy.url.origin}/v1`, token: "test" }),
      MODEL_URL: proxy.url.origin, MODEL_KEY: "test",
    },
  })
  try {
    const file = join(app.home, "note.txt")
    writeFileSync(file, "a small attachment")
    await withPage({ chromeBin: microphone(app.home, bin), viewport: "phone" }, async page => {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: 'localStorage.setItem("ichor.voice.autoSend", "1"); window.legacySet = localStorage.getItem("ichor.voice.autoSend") === "1"',
      })
      await page.goto(`${app.url}/open/${app.key}`)
      await page.waitFor('!!document.querySelector(".rail")', { timeout: 30_000 })
      await page.eval('location.hash = "w/proj-atlas/chat"')
      await page.waitFor('!!document.querySelector(".gchat-head") && !!document.querySelector(".say .voice-btn")')
      await layout(page, "chat")
      need(await page.eval('window.legacySet'), "Legacy preference was not seeded")
      await sizes(page, file)
      await page.setViewport("phone")
      await page.eval(frames)
      await gestures(new Input(page, true))
      await page.eval('location.hash = "w/proj-atlas"')
      await page.waitFor('!!document.querySelector(".gchat .say .voice-btn")')
      await layout(page, "workspace home")
      const unchanged = await sends(page, app.ts, file)
      await page.eval('location.hash = "settings/voice"')
      await page.waitFor('!!document.querySelector(".st-main .voice-words-block")')
      need(await page.eval('!document.querySelector(".voice-auto")'), "Voice settings still show the old switch")
      unchanged()
    })
  } finally { await app.close() }
}

try {
  await run(chrome)
  console.log("PASS dictation placement, tap, hold, cancel, focus and one Send per message")
} finally { proxy.stop(true) }
