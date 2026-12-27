// Real composer, worklet, IndexedDB, media store and resumable uploads. Only the
// microphone, speech proxy and network failures are simulated.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { findChromium, startIchor, withPage } from "../page-kit.ts"
import { encodeWav } from "../../src/wav.ts"

const chrome = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
if (!chrome) {
  console.log("Chromium unavailable, voice capture not proven")
  process.exit(process.env.ICHOR_TEST === "1" ? 0 : 1)
}

const key = "claudeAgent/claude-opus-5-6"
const project = {
  id: "proj-audio", name: "Audio", url: "https://example.invalid/audio.git",
  branch: "main", rule: "any", servers: [], push: "ask",
  models: Object.fromEntries(["god", "leader", "party", "judge", "helper"].map(role => [role, key + ":medium"])),
  voiceDelivery: { [key]: "audio" },
}
let stt = 0
const proxy = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    if (new URL(req.url).pathname !== "/v1/audio/transcriptions") return new Response(null, { status: 404 })
    stt++
    const text = "orange lantern"
    return Response.json({ text, language: "english", segments: [{ text, no_speech_prob: 0.02, avg_logprob: -0.18, compression_ratio: 1.1 }] })
  },
})

const hooks = `(() => {
  const count = key => sessionStorage[key] = String(1 + Number(sessionStorage[key] || 0))
  const original = window.fetch
  window.fetch = async (input, init) => {
    const path = new URL(input.url || input, location.href).pathname
    if (path === "/voice" || path === "/voice/right" || /^\\/media\\/[^/]+\\/words$/.test(path)) count("recognition")
    const res = await original(input, init)
    if (path.startsWith("/media/up/") && res.ok) {
      if (init?.method === "POST" && !sessionStorage.lost) {
        count("lost")
        throw Error("Simulate a lost finish response")
      }
      if (init?.method === "GET" && (await res.clone().json()).media?.skipVoiceSTT) count("resumed")
    }
    return res
  }
  const open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    const u = new URL(url, location.href)
    if (u.pathname === "/media" && method === "POST") this.capture = u.searchParams
    return open.call(this, method, url, ...rest)
  }
  XMLHttpRequest.prototype.send = function(body) {
    if (!this.capture) return send.call(this, body)
    const params = this.capture
    body.arrayBuffer().then(async bytes => {
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(".")
      const decoded = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(bytes)
      const attempts = JSON.parse(sessionStorage.attempts || "[]")
      attempts.push({ hash, take: params.get("take"), mode: params.get("voice"),
        peaks: params.get("peaks"), seconds: Number(params.get("seconds")), duration: decoded.duration,
        audible: decoded.getChannelData(0).some(x => Math.abs(x) > 0.01), type: body.type })
      sessionStorage.attempts = JSON.stringify(attempts)
      if (attempts.length <= 2) this.dispatchEvent(new Event("error"))
      else send.call(this, body)
    })
  }
})()`

try {
  const app = await startIchor({
    docs: [{ kind: "project", id: project.id, doc: project }],
    env: {
      ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.com",
      SPEECH: JSON.stringify({ url: proxy.url.origin + "/v1", token: "test" }),
      MODEL_URL: proxy.url.origin, MODEL_KEY: "test",
    },
  })
  try {
    const wav = join(app.home, "speech.wav")
    const tone = new Float32Array(48000 * 5)
    for (let i = 0; i < tone.length; i++) {
      const t = i / 48000
      const phase = 2 * Math.PI * 160 * t + 8 * Math.sin(2 * Math.PI * t)
      tone[i] = (0.14 + 0.08 * Math.sin(22 * t)) *
        (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(7 * phase))
    }
    writeFileSync(wav, encodeWav(tone, 48000))
    const launcher = join(app.home, chrome.includes("headless") ? "headless-shell" : "chrome")
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
    writeFileSync(launcher, `#!/bin/sh
exec ${quote(chrome)} --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture=${quote(wav)} "$@"
`, { mode: 0o700 })
    await withPage({ chromeBin: launcher, viewport: "phone" }, async page => {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: hooks })
      await page.goto(app.url + "/open/" + app.key)
      await page.waitFor('!!document.querySelector(".rail")', { timeout: 30000 })
      await page.eval('location.hash = "w/proj-audio/chat"')
      const field = 'document.querySelector(".say textarea")'
      const record = '.say [aria-label="Record voice message"]'
      const dictate = '.say [aria-label="Dictate"]'
      const retry = '.say .voice-status button'
      const ready = 'document.querySelectorAll(\'.say .chip-sound[data-state="ready"]\').length'
      const tap = async (selector: string) => {
        const point = await page.waitFor<{ x: number; y: number }>(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)})
          if (!el || el.disabled) return false
          const r = el.getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`, { label: selector })
        await page.tap(point)
      }
      await page.waitFor(`!!${field}`)
      await page.eval(field + ".focus()")
      await page.cdp("Input.insertText", { text: "Typed draft" })
      await page.waitFor(`!!document.querySelector('${dictate}')`)
      if (!await page.eval(`!!document.querySelector('${record}')`)) {
        throw Error("Audio without transcription offers Dictate but no separate Record voice message control")
      }
      await tap(record)
      await page.waitFor('document.querySelector(".say .voice-time")?.textContent === "0:01"')
      await tap(".say .voice-cancel")
      await page.waitFor('!!document.querySelector(".say .voice-undo")')
      if (await page.eval("!!sessionStorage.attempts")) throw Error("Cancelled recording uploaded")
      await tap(record)
      await page.waitFor('document.querySelector(".say .voice-time")?.textContent === "0:04"')
      await page.eval('void Object.defineProperty(navigator, "onLine", { configurable: true, value: false })')
      await tap('.say [aria-label="Stop voice message"]')
      await page.waitFor('!!document.querySelector(\'.say .dictation[data-state="waits"]\')')
      if (await page.eval("!!sessionStorage.attempts")) throw Error("Uploaded while offline")
      await page.eval('delete navigator.onLine; window.dispatchEvent(new Event("online"))')
      await page.waitFor(`!!document.querySelector("${retry}")`)
      await page.reload()
      await page.waitFor(`!!document.querySelector("${retry}")`)
      await tap(retry)
      await page.waitFor(ready + " === 1")
      if (!await page.eval(`(() => {
        const a = JSON.parse(sessionStorage.attempts)
        return a.length === 3 && a.every(x => x.take && x.take === a[0].take && x.hash === a[0].hash &&
          x.mode === "audio" && x.type === "audio/wav" && x.audible && x.duration > 3 &&
          Math.abs(x.seconds - x.duration) < 0.02 && x.peaks.split(",").length === 64)
      })()`)) throw Error("Recording metadata or original bytes lost: " + await page.eval("sessionStorage.attempts"))

      // A non-decodable MP3 fixture fails the upload if the browser tries to split it.
      const file = join(app.home, "long.mp3")
      const bytes = new Uint8Array(26 * 1024 * 1024)
      bytes.set([73, 68, 51])
      writeFileSync(file, bytes)
      await page.chooseFiles('.say .write input[type="file"]', [file])
      await page.waitFor(ready + " === 2 && !!sessionStorage.resumed", { timeout: 45000 })
      if (stt || await page.eval(`!!sessionStorage.recognition || ${field}.value !== "Typed draft"`)) {
        throw Error("Unexpected transcription or draft change")
      }
      console.log("PASS identical playable WAV across offline stop, failure, reload and retry, resumed 26 MiB audio, typed draft intact, zero recognition calls")
      await tap(dictate)
      await page.waitFor('document.querySelector(".say .voice-time")?.textContent === "0:01"')
      await tap('.say [aria-label="Stop dictation"]')
      await page.waitFor(`${field}.value.toLowerCase().includes("orange lantern")`)
      if (!stt) throw Error("Explicit dictation never reached the proxy")
      console.log("PASS explicit Dictate inserted orange lantern")
    })
  } finally { await app.close() }
} finally { proxy.stop(true) }
