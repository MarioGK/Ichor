/**
 * Real-browser end-to-end proof for Quest 38 Task 2 (listen before sending, player in chat & quest page,
 * speed, seeking, two players, late words, failed upload & retry, reload survival, no connection,
 * 25-minute recording, many messages, long names, model hearing mark/details, phone 360/390/1440 px).
 *
 * Starts real src/main.ts (production bundle, full CSP, throwaway ICHOR_HOME, ICHOR_EMPTY=1)
 * with a controllable fake STT proxy and fake model proxy, and drives Chromium with its fake microphone
 * (--use-file-for-fake-audio-capture) across two browsers side by side (max 2 at once), plus WebKit when installed.
 *
 * Usage: bun deploy/voice-message-page.ts [--shots <dir>] [--hearing-follow-up]
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { computePeaks, decodeWav, encodeWav, SAMPLE_RATE } from "../src/web/voice/wav.ts"
import { fakeTs, type FakeTs } from "./fake-ts.ts"
import { webKitRecovery } from "./voice-message-webkit.ts"

const hearingFollowUp = process.argv.includes("--hearing-follow-up")
const longSentence = "Copper pelicans juggle seven velvet compasses."
const longWords = Array(500).fill(longSentence).join(" ")
const REPO = resolve(import.meta.dir, "..")

let shotsDir = join(homedir(), "ichor", "shots", "voice-message")
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--shots") shotsDir = process.argv[++i] ?? shotsDir
  else if (a.startsWith("--shots=")) shotsDir = a.slice("--shots=".length)
}

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

function findChrome(): string | undefined {
  const homes = new Set<string>()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())

  const subpaths = [
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome-linux/headless_shell",
  ]
  const candidates: string[] = []
  const envChrome = process.env.ICHOR_CHROME?.trim()
  if (envChrome && existsSync(envChrome)) candidates.push(envChrome)
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"]) {
    const p = Bun.which(name)
    if (p) candidates.push(p)
  }
  const bases = new Set([...homes].map(h => join(h, ".cache", "ms-playwright")))
  bases.add(process.env.PLAYWRIGHT_BROWSERS_PATH?.trim() || "/opt/browsers")
  for (const base of bases) {
    if (!existsSync(base)) continue
    let entries: string[]
    try { entries = readdirSync(base) } catch { continue }
    const dirs = entries
      .filter(d => d.startsWith("chromium"))
      .sort((a, b) => {
        const aShell = a.startsWith("chromium_headless_shell") ? 1 : 0
        const bShell = b.startsWith("chromium_headless_shell") ? 1 : 0
        if (aShell !== bShell) return aShell - bShell
        return b.localeCompare(a)
      })
    for (const d of dirs) {
      for (const sub of subpaths) {
        const bin = join(base, d, sub)
        if (existsSync(bin)) candidates.push(bin)
      }
    }
  }
  if (existsSync("/nix/store")) {
    try {
      const dirs = readdirSync("/nix/store").filter(d => d.includes("-chromium-")).sort().reverse()
      for (const d of dirs) {
        const bin = join("/nix/store", d, "bin", "chromium")
        if (existsSync(bin)) candidates.push(bin)
      }
    } catch {}
  }
  for (const bin of candidates) {
    try {
      if (!statSync(bin).isFile()) continue
      const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
      if (r.exitCode === 0) return bin
    } catch {}
  }
}

// --- Synthetic WAV generators ---

function makeSpeech(seconds: number, rate: number, amp = 0.28, f0 = 165): Float32Array {
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / rate
    const pitch = f0 * (1 + 0.08 * Math.sin(2 * Math.PI * 1.4 * t))
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t)
    const sig =
      0.55 * Math.sin(2 * Math.PI * pitch * t) +
      0.32 * Math.sin(2 * Math.PI * pitch * 2 * t + 0.3) +
      0.22 * Math.sin(2 * Math.PI * pitch * 4 * t + 0.8)
    out[i] = amp * env * sig
  }
  return out
}

function concatF32(...parts: Float32Array[]): Float32Array {
  let len = 0
  for (const p of parts) len += p.length
  const out = new Float32Array(len)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

// --- Minimal CDP client ---

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private listeners = new Map<string, Set<(params: any) => void>>()

  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      } else if (msg.method) {
        const ls = this.listeners.get(msg.method)
        if (ls) for (const fn of ls) fn(msg.params)
      }
    }
  }

  on(method: string, fn: (params: any) => void) {
    let set = this.listeners.get(method)
    if (!set) this.listeners.set(method, set = new Set())
    set.add(fn)
    return () => { set!.delete(fn) }
  }

  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WebSocket error"))
    })
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }

  async waitFor(what: string, expression: string, timeoutMs = 15_000): Promise<any> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const v = await this.eval(expression)
      if (v) return v
      await Bun.sleep(100)
    }
    const diag = await this.eval(`(() => ({
      hash: location.hash,
      state: document.querySelector(".dictation")?.getAttribute("data-state"),
      val: document.querySelector(".say textarea")?.value,
      status: document.querySelector(".voice-status")?.textContent,
      tray: document.querySelectorAll(".tray li").length,
      trayStates: [...document.querySelectorAll(".tray li")].map(e => ({ state: e.getAttribute("data-state"), wrong: e.getAttribute("data-wrong"), err: e.querySelector(".chip-error")?.textContent })),
      players: document.querySelectorAll(".vm-player").length,
      csp: window.__cspErrors,
      errs: window.__pageErrors,
    }))()`).catch(() => null)
    throw new Error(`Timed out waiting for: ${what}\nDiag: ${JSON.stringify(diag)}`)
  }

  async touch(selector: string, fraction = 0.5) {
    const point = await this.eval(`(() => {
      const el = document.querySelector('${selector}');
      el.scrollIntoView({block:"center", behavior:"instant"});
      const r = el.getBoundingClientRect();
      const x = r.left + r.width * ${fraction}, y = r.top + r.height / 2;
      if (!el.contains(document.elementFromPoint(x, y))) throw Error("Covered: " + el.className);
      return { x, y };
    })()`)
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] })
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }

  async reload() {
    // The old document already satisfies the tray and speed checks.
    await this.eval("window.__beforeReload = true")
    await this.send("Page.reload")
    await this.waitFor("new document", "!window.__beforeReload && document.readyState === 'complete'")
  }

  async screenshot(path: string) {
    mkdirSync(resolve(path, ".."), { recursive: true })
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(path, Buffer.from(data, "base64"))
  }

  close() { this.ws.close() }
}

async function launchChrome(chromeBin: string, wavPath: string, userDataDir: string) {
  const cdpPort = await freePort()
  const isHeadlessShell = chromeBin.includes("headless")
  const args = [
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${wavPath}`,
    "about:blank",
  ]
  const proc = Bun.spawn([chromeBin, ...args], { stdout: "pipe", stderr: "pipe" })

  let wsUrl = ""
  for (let i = 0; i < 80; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
      const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break }
    } catch {}
    await Bun.sleep(100)
  }
  need(wsUrl, "Chromium did not expose a CDP page target in time")
  const cdp = new CDP(wsUrl)
  await cdp.ready()
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("Network.enable")
  const scheme = process.argv.includes("--light") ? "light" : "dark"
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] })
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__cspErrors = [];
      window.__pageErrors = [];
      window.addEventListener("securitypolicyviolation", ev => {
        window.__cspErrors.push(ev.violatedDirective + ": " + ev.blockedURI);
      });
      window.addEventListener("error", ev => {
        window.__pageErrors.push(String(ev.message || ev.error || "error"));
      });
      window.addEventListener("unhandledrejection", ev => {
        window.__pageErrors.push(String(ev.reason || "rejection"));
      });
    })();`,
  })
  return { proc, cdp }
}

// --- Seed database, media files, model catalog ---

function seedAll(homeDir: string, ts: FakeTs) {
  mkdirSync(join(homeDir, "media"), { recursive: true, mode: 0o700 })
  const now = Date.now()

  // Two real 16 kHz mono WAVs for playback, seeking, speed, and two-player coordination
  const pcm1 = makeSpeech(4.0, SAMPLE_RATE, 0.32, 180)
  const wav1 = encodeWav(pcm1, SAMPLE_RATE)
  const peaks1 = computePeaks(pcm1)
  writeFileSync(join(homeDir, "media", "mv_sound_1"), wav1)

  const pcm2 = makeSpeech(3.5, SAMPLE_RATE, 0.28, 240)
  const wav2 = encodeWav(pcm2, SAMPLE_RATE)
  const peaks2 = computePeaks(pcm2)
  writeFileSync(join(homeDir, "media", "mv_words_2"), wav2)

  // Attached file WAV with long multi-line words (> 4 lines)
  writeFileSync(join(homeDir, "media", "mv_attach_3"), wav1)

  // Attached file currently hearing (Media.hearing set)
  writeFileSync(join(homeDir, "media", "mv_hearing_4"), wav2)

  // One spoken sentence every three seconds, including the last three.
  const probe = decodeWav(readFileSync(join(REPO, "src/hearing-probe.wav")))
  need(probe.sampleRate === SAMPLE_RATE && probe.samples.length <= SAMPLE_RATE * 3, "Unexpected speech fixture")
  const longPcm = new Float32Array(1500 * SAMPLE_RATE)
  for (let i = 0; i < longPcm.length; i += SAMPLE_RATE * 3) longPcm.set(probe.samples, i)
  const longWav = encodeWav(longPcm, SAMPLE_RATE)
  writeFileSync(join(homeDir, "media", "mv_long25_5"), longWav)

  // 200-char filename sound attachment
  writeFileSync(join(homeDir, "media", "mv_longname_6"), wav2)

  // Quest sound attachment
  writeFileSync(join(homeDir, "media", "mv_quest_7"), wav1)

  // Intentionally missing bytes on disk for mv_gone_8 -> 404 on Play!

  const longFileName = `${"quarterly_voice_summary_".repeat(8)}end.wav`
  need(longFileName.length === 199 || longFileName.length >= 190, `unexpected long name len: ${longFileName.length}`)

  const put = { run: (kind: string, id: string, json: string) => ts.seed(kind, { ...JSON.parse(json), id }) }

  const project = {
    id: "proj-atlas",
    name: "Atlas",
    url: "https://example.invalid/atlas.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "antigravity/gemini-4-neon:high",
      leader: "antigravity/gemini-4-neon:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "antigravity/gemini-4-neon:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
  }

  const quest = {
    id: "quest-voice-1",
    n: 1,
    project: "proj-atlas",
    title: "Voice playback check",
    goal: "Check voice player and Run.went on quest page.",
    media: ["mv_quest_7"],
    state: "working",
    round: 1,
    at: now - 300_000,
    leader: {
      server: "gamma",
      thread: "t-leader-1",
      link: "",
      model: "antigravity/gemini-4-neon:high",
      started: now - 250_000,
      ended: now - 200_000,
      went: [{ media: "mv_quest_7", way: "sound", model: "antigravity/gemini-4-neon:high", why: "Sent as sound" }],
    },
    judge: {
      server: "gamma",
      thread: "t-judge-1",
      link: "",
      model: "antigravity/gemini-4-neon:high",
      started: now - 100_000,
      ended: now - 50_000,
      went: [{ media: "mv_quest_7", way: "sound", model: "antigravity/gemini-4-neon:high", why: "Sent as sound" }],
    },
  }

  const task1 = {
    id: "task-voice-1",
    quest: "quest-voice-1",
    n: 1,
    title: "Build player",
    brief: "Build the player.",
    after: [],
    state: "done",
    tries: 1,
    run: {
      server: "gamma",
      thread: "t-task-1",
      link: "",
      model: "claudeAgent/claude-opus-5-6:medium",
      started: now - 180_000,
      ended: now - 120_000,
      went: [{ media: "mv_quest_7", way: "words", model: "claudeAgent/claude-opus-5-6:medium", why: "Model does not hear sound" }],
    },
  }

  const mediaDocs = [
    { id: "mv_sound_1", name: "voice-2026-12-25T10-00-00.wav", type: "audio/wav", size: wav1.byteLength, by: "owner", at: now - 120_000, project: "proj-atlas", kind: "sound", voice: true, words: "Send this directly as sound.", seconds: 4, peaks: peaks1 },
    { id: "mv_words_2", name: "voice-2026-12-25T10-01-00.wav", type: "audio/wav", size: wav2.byteLength, by: "owner", at: now - 110_000, project: "proj-atlas", kind: "sound", voice: true, words: "This model took the words.", seconds: 3.5, peaks: peaks2 },
    { id: "mv_attach_3", name: "standup-notes.wav", type: "audio/wav", size: wav1.byteLength, by: "owner", at: now - 100_000, project: "proj-atlas", kind: "sound", words: "Line one of the standup transcript.\nLine two discusses mobile audio seeking.\nLine three covers Safari inline playback.\nLine four verifies remembered speed.\nLine five ensures folding works after four lines.\nLine six holds the final verification detail.", seconds: 4, peaks: peaks1 },
    { id: "mv_hearing_4", name: "late-upload.wav", type: "audio/wav", size: wav2.byteLength, by: "owner", at: now - 90_000, project: "proj-atlas", kind: "sound", hearing: now - 5_000, seconds: 3.5 },
    { id: "mv_long25_5", name: "voice-2026-12-25T10-05-00.wav", type: "audio/wav", size: longWav.byteLength, by: "owner", at: now - 80_000, project: "proj-atlas", kind: "sound", voice: true, words: longWords, seconds: 1500, peaks: computePeaks(longPcm) },
    { id: "mv_longname_6", name: longFileName, type: "audio/wav", size: wav2.byteLength, by: "owner", at: now - 70_000, project: "proj-atlas", kind: "sound", words: "Long filename check.", seconds: 3.5, peaks: peaks2 },
    { id: "mv_quest_7", name: "quest-brief.wav", type: "audio/wav", size: wav1.byteLength, by: "owner", at: now - 260_000, project: "proj-atlas", kind: "sound", words: "Quest voice brief words.", seconds: 4, peaks: peaks1 },
    { id: "mv_gone_8", name: "missing-clip.wav", type: "audio/wav", size: 12_000, by: "owner", at: now - 60_000, project: "proj-atlas", kind: "sound", seconds: 5 },
  ]

  const messages: Record<string, unknown>[] = []
  // 26 filler messages to verify many-message chat scrolling & layout
  for (let i = 0; i < 26; i++) {
    messages.push({
      id: `m-fill-${String(i).padStart(2, "0")}`,
      project: "proj-atlas",
      from: i % 2 === 0 ? "you" : "god",
      ...(i % 2 === 0 ? { by: "owner" } : {}),
      text: `Earlier conversation message ${i + 1} keeping the stream busy.`,
      at: now - 500_000 + i * 5_000,
    })
  }
  messages.push(
    {
      id: "m-sound-1",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: "Send this directly as sound.",
      media: ["mv_sound_1"],
      at: now - 120_000,
      note: "done",
      became: { kind: "answer" },
      went: [{ media: "mv_sound_1", way: "sound", model: "antigravity/gemini-4-neon:high", why: "Sent as sound" }],
    },
    {
      id: "m-words-2",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: "This model took the words.",
      media: ["mv_words_2"],
      at: now - 110_000,
      note: "done",
      became: { kind: "answer" },
      went: [{ media: "mv_words_2", way: "words", model: "claudeAgent/claude-opus-5-6:medium", why: "Model does not hear sound" }],
    },
    {
      id: "m-attach-3",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: "Attached meeting recording",
      media: ["mv_attach_3"],
      at: now - 100_000,
      note: "done",
      became: { kind: "answer" },
      went: [{ media: "mv_attach_3", way: "words", model: "antigravity/gemini-4-neon:high", why: "Could not send sound; sent words instead" }],
    },
    {
      id: "m-hearing-4",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: "Still transcribing this clip",
      media: ["mv_hearing_4"],
      at: now - 90_000,
    },
    {
      id: "m-long25-5",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: longSentence,
      went: [{ media: "mv_long25_5", way: "words", model: "antigravity/gemini-4-neon:high", why: "Transcribed by the speech proxy" }],
      media: ["mv_long25_5"],
      at: now - 80_000,
    },
    {
      id: "m-longname-6",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: "Very long filename attachment",
      media: ["mv_longname_6"],
      at: now - 70_000,
    },
    {
      id: "m-gone-8",
      project: "proj-atlas",
      from: "you",
      by: "owner",
      text: "Missing recording check",
      media: ["mv_gone_8"],
      at: now - 60_000,
    },
  )

  put.run("user", "owner", JSON.stringify({ id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: now - 600_000 }))
  put.run("server", "gamma", JSON.stringify({ id: "gamma", ssh: null, on: true, load: { at: now, online: true, cores: 8, load1: 0.4, freeGb: 16, totalGb: 32 } }))
  put.run("project", project.id, JSON.stringify(project))
  put.run("quest", quest.id, JSON.stringify(quest))
  put.run("task", task1.id, JSON.stringify(task1))
  for (const m of mediaDocs) put.run("media", m.id, JSON.stringify(m))
  for (const msg of messages) put.run("message", String(msg.id), JSON.stringify(msg))

  // Keep the real picker free of cached hearing results.
  writeFileSync(join(homeDir, "models.json"), JSON.stringify({
    v: 1,
    servers: [{
      id: "gamma",
      at: now - 60_000,
      ok: true,
      more: 0,
      goodAt: now - 60_000,
      providers: [
        {
          id: "antigravity",
          driver: "antigravity",
          canRun: true,
          more: 0,
          models: [{
            id: "gemini-4-neon",
            key: "antigravity/gemini-4-neon",
            name: "Gemini Neon",
            maker: "Google",
            optionId: "thought_level",
            levels: ["low", "medium", "high"],
            level: "high",
            favorite: true,
          }],
        },
        {
          id: "claudeAgent",
          driver: "claudeAgent",
          canRun: true,
          more: 0,
          models: [{
            id: "claude-opus-5-6",
            key: "claudeAgent/claude-opus-5-6",
            name: "Claude Opus 5.6",
            maker: "Anthropic",
            optionId: "effort",
            levels: ["low", "medium", "high"],
            level: "medium",
            favorite: true, // the selector opens on what is in use and the favourites
          }],
        },
      ],
    }],
  }), { mode: 0o600 })
}

async function openPicker(cdp: CDP) {
  await cdp.eval(`document.querySelector(".mp-head-btn, .mp-trigger")?.click()`)
  await cdp.waitFor("model selector open with rows", `document.querySelectorAll(".mp-panel .mp-row").length >= 2`, 8_000)
  await cdp.eval(`document.querySelector('button[aria-label="Details for Gemini Neon"]').click()`)
  await cdp.waitFor("model details open", `!!document.querySelector(".mp-hist-box")`)
}

// Exercise the future hearing UI in a separate profile with synthetic catalog evidence only.
async function hearingPicker(cdp: CDP, url: string) {
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0] !== "/models") return response;
      const list = await response.json();
      for (const model of list.models) {
        const heard = model.key === "antigravity/gemini-4-neon";
        model.sound = {way: heard ? "sound" : "words", maker: heard, t3: heard,
          real: heard ? "heard" : "not", why: heard ? "Hears sound directly" : "Did not hear", at: Date.now()};
      }
      return Response.json(list);
    };
  })()` })
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await cdp.send("Page.navigate", { url })
  await cdp.waitFor("signed in", `location.hash.includes("proj-atlas") || !!document.querySelector(".say .voice-btn")`)
  await cdp.eval(`location.hash = "w/proj-atlas/chat"`)
  await cdp.waitFor("model selector", `!!document.querySelector(".mp-head-btn")`)
  await openPicker(cdp)
  const marks = await cdp.eval<string[]>(`[...document.querySelectorAll(".mp-sound-mark")].map(e => e.textContent.trim())`)
  need(marks.length === 1 && marks[0] === "Hears sound", `Model sound mark check failed: ${JSON.stringify(marks)}`)
  await cdp.waitFor("model sound details visible", `!!document.querySelector(".mp-sound-line") && document.querySelector(".mp-sound-retry")?.textContent.trim() === "Try again"`, 6_000)
  const soundDetail = await cdp.eval<string>(`document.querySelector(".mp-sound-line").textContent || ""`)
  need(soundDetail.includes("Maker says it hears sound") && soundDetail.includes("real try heard sound"), `Unexpected model sound detail: ${soundDetail}`)
  await cdp.screenshot(join(shotsDir, "desktop-1440-hearing-follow-up.png"))
  await cdp.eval('document.querySelector(".mp-sound-retry").click()')
  await cdp.waitFor("retry enabled after refused hearing check", `
    document.body.textContent.includes("Model hearing checks are off in empty mode.") &&
    document.querySelector(".mp-sound-retry:enabled")?.textContent.trim() === "Try again"`, 5_000)
}

async function main() {
  const startedAt = Date.now()
  const chromeBin = findChrome()
  need(chromeBin, "No Chromium browser found. Set ICHOR_CHROME or install Playwright Chromium.")

  const tmp = mkdtempSync(join(tmpdir(), "ichor-vm-page-"))
  const homeDir = join(tmp, "ichor-home")
  const ts = fakeTs()
  seedAll(homeDir, ts)

  // Continuous fake microphone WAV (speech bursts separated by short pauses)
  const mic48 = concatF32(
    new Float32Array(Math.round(0.3 * 48_000)),
    makeSpeech(1.5, 48_000, 0.25, 160),
    new Float32Array(Math.round(0.9 * 48_000)),
    makeSpeech(1.5, 48_000, 0.25, 185),
    new Float32Array(Math.round(0.9 * 48_000)),
  )
  const micWav = join(tmp, "mic.wav")
  writeFileSync(micWav, encodeWav(mic48, 48_000))

  // Fake STT proxy (controllable)
  // Startup resumes pending transcripts. Keep this one pending until the desktop sees it.
  let finishHearing!: () => void
  const hearing = new Promise<void>(resolve => { finishHearing = resolve })
  let sttText = "Listen before sending works cleanly"
  let sttMode: "normal" | "slow" = "normal"
  const sttServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/v1/audio/transcriptions" && req.method === "POST") {
        const file = (await req.formData()).get("file")
        if (file instanceof File && file.name === "late-upload.wav") {
          await hearing
          return Response.json({ text: "The standup moved to Thursday", language: "en" })
        }
        if (sttMode === "slow") {
          return Response.json({ error: { message: "temporarily busy" } }, { status: 503, headers: { "retry-after": "2" } })
        }
        return Response.json({ text: sttText, language: "en" })
      }
      return new Response("not found", { status: 404 })
    },
  })

  // Fake model proxy for /voice/right
  const modelServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/chat/completions" && req.method === "POST") {
        const body = await req.json().catch(() => ({})) as { messages?: { role?: string; content?: string }[] }
        const userText = body.messages?.find(m => m.role === "user")?.content ?? ""
        const text = userText.split("\n").at(-1)?.trim() || sttText
        return Response.json({ choices: [{ message: { content: text } }] })
      }
      return new Response("not found", { status: 404 })
    },
  })

  const ichorPort = await freePort()
  const ichorUrl = `http://127.0.0.1:${ichorPort}`
  const ichorProc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: homeDir,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_PORT: String(ichorPort),
      ICHOR_ORIGIN: ichorUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      ...ts.env,
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${sttServer.port}/v1` }),
      MODEL_URL: `http://127.0.0.1:${modelServer.port}/v1/chat/completions`,
      MODEL_KEY: "test-key",
    },
  })

  const procs: Bun.Subprocess[] = [ichorProc]
  const cdps: CDP[] = []

  try {
    for (let i = 0; i < 400; i++) {
      if (await fetch(`${ichorUrl}/health`).then(r => r.ok, () => false)) break
      need(ichorProc.exitCode === null, "src/main.ts exited prematurely")
      await Bun.sleep(50)
    }
    need(await fetch(`${ichorUrl}/health`).then(r => r.ok, () => false), "src/main.ts did not become healthy")
    const key = readFileSync(join(homeDir, "key"), "utf8").trim()

    if (hearingFollowUp) {
      const { proc, cdp } = await launchChrome(chromeBin, micWav, join(tmp, "profile-hearing"))
      procs.push(proc)
      cdps.push(cdp)
      await hearingPicker(cdp, `${ichorUrl}/open/${key}`)
      console.log("PASS isolated hearing follow-up with simulated model results, badge, details and Try again.")
      return
    }

    // Launch at most 2 browsers side by side: Phone (360/390) + Desktop (1440)
    const [phoneCh, deskCh] = await Promise.all([
      launchChrome(chromeBin, micWav, join(tmp, "profile-phone")),
      launchChrome(chromeBin, micWav, join(tmp, "profile-desktop")),
    ])
    procs.push(phoneCh.proc, deskCh.proc)
    cdps.push(phoneCh.cdp, deskCh.cdp)

    const runPhone = async (cdp: CDP) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true })
      await cdp.send("Page.navigate", { url: `${ichorUrl}/open/${key}` })
      await cdp.waitFor("phone chat ready", `location.hash.includes("proj-atlas") || !!document.querySelector(".say .voice-btn")`, 15_000)
      await cdp.eval(`location.hash = "w/proj-atlas/chat"`)
      await cdp.waitFor("phone composer ready", `!!document.querySelector(".say .voice-btn") && document.querySelectorAll(".vm-player").length >= 6`, 12_000)

      // 1. Tap to record -> Stop -> listen before sending in tray -> WAV + peaks + instant blob: playback
      sttText = "Listen before sending works cleanly"
      await cdp.touch(".say .voice-btn")
      await cdp.waitFor("phone tap recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
      await Bun.sleep(1_700)
      await cdp.touch(".say .voice-stop")
      await cdp.waitFor("tray sound player ready", `!!document.querySelector(".tray .chip-sound .vm-play") && document.querySelector(".tray .chip-sound")?.getAttribute("data-state") === "ready"`, 10_000)

      const trayCheck = await cdp.eval(`(() => {
        const chip = document.querySelector(".tray .chip-sound");
        const audio = chip?.querySelector("audio");
        const bars = chip?.querySelectorAll(".vm-bar").length ?? 0;
        const playR = chip?.querySelector(".vm-play")?.getBoundingClientRect();
        const remR = chip?.querySelector(".chip-remove")?.getBoundingClientRect();
        const speedR = chip?.querySelector(".vm-speed")?.getBoundingClientRect();
        const sliderR = chip?.querySelector(".vm-slider")?.getBoundingClientRect();
        return {
          src: audio?.getAttribute("src") || "",
          preload: audio?.getAttribute("preload") || "",
          bars,
          playH: playR?.height ?? 0,
          remH: remR?.height ?? 0,
          speedH: speedR?.height ?? 0,
          sliderH: sliderR?.height ?? 0,
          text: document.querySelector(".say textarea")?.value || "",
        };
      })()`)
      need(trayCheck.src.startsWith("blob:"), `Tray player must play from local blob: URL before/after upload, got ${trayCheck.src}`)
      need(trayCheck.preload === "none", `Tray audio must use preload=none, got ${trayCheck.preload}`)
      need(trayCheck.bars === 64, `Expected 64 peaks in tray player, got ${trayCheck.bars}`)
      need(trayCheck.playH >= 43.5 && trayCheck.remH >= 43.5 && trayCheck.speedH >= 43.5 && trayCheck.sliderH >= 43.5, `Tray touch targets < 44px: ${JSON.stringify(trayCheck)}`)

      // Play in tray before sending
      await cdp.eval(`document.querySelector(".tray .chip-sound .vm-play").click()`)
      await cdp.waitFor("tray player playing", `document.querySelector(".tray .chip-sound .vm-player")?.getAttribute("data-playing") === "true"`, 5_000)
      await cdp.waitFor("preview clock advances", `document.querySelector(".tray audio")?.currentTime > 0.05`)
      await cdp.screenshot(join(shotsDir, "phone-390-tray-player.png"))
      await cdp.eval(`document.querySelector(".tray .chip-sound .vm-play").click()`)

      // 2. Reload before sending -> ready sound player survives reload in tray!
      await cdp.reload()
      await cdp.waitFor("tray player survived reload", `!!document.querySelector(".tray .chip-sound .vm-play") && (document.querySelector(".say textarea")?.value || "").toLowerCase().includes("listen before sending")`, 12_000)

      // 3. Remove recording keeps the words in the textarea!
      await cdp.eval(`document.querySelector(".tray .chip-sound .chip-remove").click()`)
      await cdp.waitFor("tray removed", `document.querySelectorAll(".tray .chip-sound").length === 0`)
      const wordsKept = await cdp.eval<string>(`document.querySelector(".say textarea").value`)
      need(wordsKept.toLowerCase().includes("listen before sending"), `Removing recording lost words: ${wordsKept}`)

      // Clear draft
      await cdp.eval(`(() => {
        const ta = document.querySelector(".say textarea");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`)

      // 4. Hold to record (>= 450 ms) + failed upload -> survives reload -> click Try again -> succeeds!
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/media?*", requestStage: "Request" }] })
      let failMediaCount = 2
      const offFetch = cdp.on("Fetch.requestPaused", async ev => {
        if (failMediaCount > 0 && ev.request.method === "POST") {
          failMediaCount--
          await cdp.send("Fetch.fulfillRequest", {
            requestId: ev.requestId,
            responseCode: 500,
            responseHeaders: [{ name: "content-type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ wrong: "Temporary upload failure." })).toString("base64"),
          }).catch(() => {})
        } else {
          await cdp.send("Fetch.continueRequest", { requestId: ev.requestId }).catch(() => {})
        }
      })

      sttText = "Survived failed upload and reload"
      await cdp.eval(`(() => {
        const btn = document.querySelector(".say .voice-btn");
        const r = btn.getBoundingClientRect();
        btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: r.left + 12, clientY: r.top + 12 }));
      })()`)
      await cdp.waitFor("hold recording active", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
      await Bun.sleep(1_600)
      await cdp.eval(`(() => {
        const btn = document.querySelector(".say .voice-stop");
        const r = btn.getBoundingClientRect();
        btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: r.left + 12, clientY: r.top + 12 }));
      })()`)
      await cdp.waitFor("failed upload shows Try again in tray", `document.querySelector(".tray .chip-sound")?.getAttribute("data-wrong") === "true" && !!document.querySelector(".tray .chip-sound .chip-retry")`, 12_000)

      // Reload while upload is failed: recording survives via IndexedDB, fails once more, then Try again succeeds!
      await cdp.reload()
      await cdp.waitFor("reloaded failed recording shows Try again", `document.querySelector(".tray .chip-sound")?.getAttribute("data-wrong") === "true" && !!document.querySelector(".tray .chip-sound .chip-retry") && (document.querySelector(".say textarea")?.value || "").toLowerCase().includes("survived failed upload")`, 15_000)
      await cdp.touch(".tray .chip-sound .chip-retry")
      await cdp.waitFor("retry upload succeeded", `document.querySelector(".tray .chip-sound")?.getAttribute("data-state") === "ready"`, 10_000)
      offFetch()
      await cdp.send("Fetch.disable")

      need(failMediaCount === 0, "Expected both the initial upload and reload to fail")
      // Send in one tap!
      const beforeMsgs = await cdp.eval<number>(`document.querySelectorAll(".gchat-msg[data-from=me]").length`)
      await cdp.touch(".say .send")
      await cdp.waitFor("voice message sent to chat", `document.querySelectorAll(".gchat-msg[data-from=me]").length > ${beforeMsgs}`, 10_000)

      await cdp.waitFor("retried recording and words together", `[...document.querySelectorAll(".gchat-msg[data-from=me]")]
        .some(row => row.querySelector(".vm-player") && row.textContent.toLowerCase().includes("survived failed upload"))`)
      // 4b. Send while words are still waiting (voice=later): playable in tray before upload, 1-tap Send, late words arrive!
      sttMode = "slow"
      sttText = "Late words arrived after send"
      await cdp.touch(".say .voice-btn")
      await cdp.waitFor("late recording active", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
      await Bun.sleep(1_600)
      await cdp.touch(".say .voice-stop")
      await cdp.waitFor("pending recording playable in tray before upload", `document.querySelector(".tray .chip-sound")?.getAttribute("data-state") === "pending" && (document.querySelector(".tray .chip-sound audio")?.getAttribute("src") || "").startsWith("blob:")`, 10_000)
      const earlierMedia = await cdp.eval<string[]>(`[...document.querySelectorAll(".gchat-msg [data-media-id]")].map(el => el.dataset.mediaId)`)
      const beforeLateMsgs = await cdp.eval<number>(`document.querySelectorAll(".gchat-msg[data-from=me]").length`)
      await cdp.touch(".say .send")
      await cdp.waitFor("late voice message sent in one tap", `document.querySelectorAll(".gchat-msg[data-from=me]").length > ${beforeLateMsgs}`, 10_000)
      const lateId = await cdp.waitFor("pending player on the new message", `
        [...document.querySelectorAll(".gchat-msg[data-from=me] [data-media-id]")]
          .find(el => !${JSON.stringify(earlierMedia)}.includes(el.dataset.mediaId) &&
            el.querySelector(".vm-words-status")?.textContent.includes("Writing down the words"))?.dataset.mediaId`)
      sttMode = "normal"
      await cdp.waitFor("late words arrived once beside the correct player", `(() => {
        const card = document.querySelector('[data-media-id="${lateId}"]');
        const row = card?.closest(".gchat-msg");
        const phrase = "late words arrived after send";
        return row && !card.querySelector(".vm-words-status") &&
          row.textContent.toLowerCase().includes(phrase) &&
          [...document.querySelectorAll(".gchat-msg")].map(m => m.textContent).join(" ").toLowerCase().split(phrase).length === 2;
      })()`, 40_000)

      // 5. Touch seek on chat player + 360px, 390px, open keyboard (390x420), and light-preference dark-only check
      for (const [w, h, label] of [[360, 640, "360x640"], [390, 844, "390x844"], [390, 420, "390x420-keyboard"]] as const) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: true })
        const long = '[data-media-id="mv_long25_5"]'
        if (h === 420) await cdp.touch(".say textarea")
        await Bun.sleep(150)
        if (h !== 420) {
          await cdp.touch(long + " .vm-play")
          await cdp.waitFor("actual 25-minute audio playing", `(() => {
            const audio = document.querySelector('${long} audio');
            return !audio.paused && audio.duration === 1500 && audio.currentTime > 0.05;
          })()`)
          await cdp.touch(long + " .vm-speed")
          const fraction = w === 360 ? 0.9 : 0.97
          await cdp.touch(long + " .vm-slider", fraction)
          await cdp.waitFor("waveform moved playback near the end", `(() => {
            const audio = document.querySelector('${long} audio');
            return !audio.seeking && !audio.paused && audio.playbackRate === ${w === 360 ? 1.5 : 2} &&
              Math.abs(audio.currentTime - ${1500 * fraction}) < 25;
          })()`)
          const position = await cdp.eval<number>(`document.querySelector('${long} audio').currentTime`)
          await cdp.waitFor("playback continues after seek", `document.querySelector('${long} audio').currentTime > ${position + 0.2}`)
          await cdp.touch(long + " .vm-play")
          await cdp.screenshot(join(shotsDir, `phone-${w}-seek.png`))
        }
        const layout = await cdp.eval(`(() => {
          const wide = document.documentElement.scrollWidth > innerWidth + 1;
          const ta = document.querySelector(".say textarea");
          const font = ta ? parseFloat(getComputedStyle(ta).fontSize) : 16;
          const sendBtn = document.querySelector(".say .send")?.getBoundingClientRect();
          const sendCovered = sendBtn ? (sendBtn.bottom > innerHeight + 1 || sendBtn.top < 0) : true;
          const smallBtns = [...document.querySelectorAll(".vm-play, .vm-speed, .vm-slider, .fc-media-dl")]
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height < 43.5; })
            .map(el => el.className);
          return { wide, font, sendCovered, smallBtns, focused: document.activeElement === ta };
        })()`)
        if (h === 420) need(layout.focused, "Keyboard simulation lost composer focus")
        need(!layout.wide, `Horizontal overflow at ${label}: ${JSON.stringify(layout)}`)
        need(layout.font >= 16, `Textarea font < 16px at ${label}: ${layout.font}`)
        need(!layout.sendCovered, `Send button covered at ${label}: ${JSON.stringify(layout)}`)
        need(layout.smallBtns.length === 0, `Small touch targets at ${label}: ${JSON.stringify(layout.smallBtns)}`)
      }

      // Emulate prefers-color-scheme: light -> Ichor stays dark!
      const darkBg = await cdp.eval<string>(`getComputedStyle(document.body).backgroundColor`)
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
      await Bun.sleep(120)
      const bg = await cdp.eval<string>(`getComputedStyle(document.body).backgroundColor`)
      need(bg === darkBg && bg.startsWith("rgb(") && bg.match(/\d+/g)?.every(n => Number(n) < 32), `Ichor must stay dark even on light preference, got ${bg}`)

      // 6. Offline / no connection check (keeps UI intact without page errors)
      await cdp.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
      await Bun.sleep(250)
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
      await Bun.sleep(200)

      await cdp.screenshot(join(shotsDir, "phone-390-chat.png"))

      // Pause decoding *before* the first /words request. The uploaded file is
      // already stored, but a queued Send must not release until its words exist.
      sttText = "The western gate closes at sunset"
      const beforeLarge = await cdp.eval<number>(`document.querySelectorAll(".gchat-msg[data-from=me]").length`)
      await cdp.eval(`(() => {
        const original = OfflineAudioContext.prototype.decodeAudioData;
        OfflineAudioContext.prototype.decodeAudioData = function() {
          OfflineAudioContext.prototype.decodeAudioData = original;
          return new Promise(resolve => {
            window.finishDecode = () => {
              const buffer = this.createBuffer(1, 16000, 16000);
              const data = buffer.getChannelData(0);
              for (let i = 0; i < data.length; i++) data[i] = 0.3 * Math.sin(i * 0.1);
              resolve(buffer);
            };
          });
        };
        const transfer = new DataTransfer();
        const bytes = new Uint8Array(26 * 1024 * 1024);
        bytes.set([73,68,51,3,0,0,0,0,0,0,255,251,144,0]);
        transfer.items.add(new File([bytes], "meeting.mp3", {type: "audio/mpeg"}));
        window.dispatchEvent(new ClipboardEvent("paste", {clipboardData: transfer}));
      })()`)
      await cdp.waitFor("large sound in tray", `!!document.querySelector(".tray .chip-sound")`)
      await cdp.eval(`document.querySelector(".say .send").click()`)
      await cdp.waitFor("large audio decode paused", `!!window.finishDecode`, 60_000)
      need(await cdp.eval<boolean>(`document.querySelector('.tray .chip-sound[data-state="uploading"]') != null &&
        document.querySelectorAll(".gchat-msg[data-from=me]").length === ${beforeLarge}`), "Queued Send released before the first words request")
      await cdp.eval(`window.finishDecode()`)
      await cdp.waitFor("one large attachment sent with complete words", `
        document.querySelectorAll(".gchat-msg[data-from=me]").length === ${beforeLarge + 1} &&
        [...document.querySelectorAll(".gchat-msg[data-from=me] .vm-words")].some(el => el.textContent.toLowerCase().includes("western gate closes at sunset"))`, 30_000)

      const errs = await cdp.eval(`({ csp: window.__cspErrors || [], page: window.__pageErrors || [] })`)
      need(errs.csp.length === 0 && errs.page.length === 0, `Phone errors: ${JSON.stringify(errs)}`)
    }

    const runDesktop = async (cdp: CDP) => {
      // Resource Timing may publish the entry after playback has already started.
      const requests: string[] = []
      const stopListening = cdp.on("Network.requestWillBeSent", ({ request }) => {
        if (new URL(request.url).pathname === "/media/mv_sound_1") requests.push(request.url)
      })
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await cdp.send("Page.navigate", { url: `${ichorUrl}/open/${key}` })
      await cdp.waitFor("desktop chat ready", `location.hash.includes("proj-atlas") || !!document.querySelector(".say .voice-btn")`, 15_000)
      await cdp.eval(`location.hash = "w/proj-atlas/chat"`)
      await cdp.waitFor("desktop players rendered", `document.querySelectorAll(".vm-player").length >= 6`, 12_000)

      // 1. preload="none": verify /media/mv_sound_1 was NOT requested before Play!
      need(requests.length === 0, `preload=none violated: /media/mv_sound_1 fetched before Play: ${JSON.stringify(requests)}`)

      // 2. Play first player -> starts playing, fetches audio on Play, time updates
      await cdp.eval(`document.querySelector('[data-media-id="mv_sound_1"] .vm-play').click()`)
      await cdp.waitFor("player 1 playing", `document.querySelector('[data-media-id="mv_sound_1"] .vm-player')?.getAttribute("data-playing") === "true"`, 6_000)
      const deadline = Date.now() + 6_000
      while (!requests.length && Date.now() < deadline) await Bun.sleep(25)
      stopListening()
      need(requests.length >= 1, "Audio should load when Play is clicked")

      // 3. Two players: playing second stops first!
      await cdp.eval(`document.querySelector('[data-media-id="mv_words_2"] .vm-play').click()`)
      await cdp.waitFor("player 2 playing and player 1 stopped", `
        document.querySelector('[data-media-id="mv_words_2"] .vm-player')?.getAttribute("data-playing") === "true" &&
        document.querySelector('[data-media-id="mv_sound_1"] .vm-player')?.getAttribute("data-playing") !== "true"
      `, 6_000)
      await cdp.eval(`document.querySelector('[data-media-id="mv_words_2"] .vm-play').click()`)

      // 4. Seek by mouse click AND keyboard arrows with role=slider and spoken aria-valuetext
      const seekCheck = await cdp.eval(`(async () => {
        const sl = document.querySelector('[data-media-id="mv_sound_1"] .vm-slider');
        const r = sl.getBoundingClientRect();
        sl.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + r.width * 0.5, clientY: r.top + r.height / 2 }));
        sl.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + r.width * 0.5, clientY: r.top + r.height / 2 }));
        await new Promise(requestAnimationFrame);
        return { role: sl.getAttribute("role"), afterMouse: sl.getAttribute("aria-valuetext") || "", now: Number(sl.getAttribute("aria-valuenow")) };
      })()`)
      need(seekCheck.role === "slider" && seekCheck.now >= 1 && seekCheck.afterMouse.includes("of"), `Mouse seek failed: ${JSON.stringify(seekCheck)}`)

      await cdp.eval(`(() => {
        const sl = document.querySelector('[data-media-id="mv_sound_1"] .vm-slider');
        sl.focus();
        sl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      })()`)
      const afterKey = await cdp.eval<number>(`Number(document.querySelector('[data-media-id="mv_sound_1"] .vm-slider').getAttribute("aria-valuenow"))`)
      need(afterKey > seekCheck.now, `ArrowRight keyboard seek did not advance (${seekCheck.now} -> ${afterKey})`)

      // 5. Speed button cycles 1x -> 1.5x -> 2x and persists across reload!
      await cdp.eval(`document.querySelector('[data-media-id="mv_sound_1"] .vm-speed').click()`)
      await cdp.waitFor("speed is 1.5x", `document.querySelector('[data-media-id="mv_sound_1"] .vm-speed')?.textContent?.trim() === "1.5x"`)
      await cdp.eval(`document.querySelector('[data-media-id="mv_sound_1"] .vm-speed').click()`)
      await cdp.waitFor("speed is 2x", `document.querySelector('[data-media-id="mv_sound_1"] .vm-speed')?.textContent?.trim() === "2x"`)
      await cdp.reload()
      await cdp.waitFor("speed 2x remembered after reload", `document.querySelector('[data-media-id="mv_sound_1"] .vm-speed')?.textContent?.trim() === "2x"`, 12_000)
      // Cycle back to 1x
      await cdp.eval(`document.querySelector('[data-media-id="mv_sound_1"] .vm-speed').click()`)
      await cdp.waitFor("speed back to 1x", `document.querySelector('[data-media-id="mv_sound_1"] .vm-speed')?.textContent?.trim() === "1x"`)

      // 6. Verify Message.went lines, voice message non-duplication, folded attached words, hearing status, 25-min player, missing file error
      const chatChecks = await cdp.eval(`(() => {
        const allText = document.body.textContent || "";
        const m1 = document.querySelector('[data-media-id="mv_sound_1"]');
        const m3 = document.querySelector('[data-media-id="mv_attach_3"]');
        const m4 = document.querySelector('[data-media-id="mv_hearing_4"]');
        const m5 = document.querySelector('[data-media-id="mv_long25_5"]');
        const m6 = document.querySelector('[data-media-id="mv_longname_6"]');
        return {
          wentSound: allText.includes("Gemini Neon got the sound"),
          wentWords: allText.includes("Claude Opus 5.6 got the words: it does not take sound"),
          wentFail: allText.includes("Gemini Neon got the words: sending the sound failed"),
          m1NoDupWords: !m1?.querySelector(".vm-words-box") && !m1?.querySelector(".vm-words-status"),
          m3Folded: m3?.querySelector(".vm-words")?.getAttribute("data-folded") === "true" && !!m3?.querySelector(".vm-words-toggle"),
          m4Hearing: (m4?.querySelector(".vm-words-status")?.textContent || "").includes("Writing down the words"),
          m5Time25: (m5?.querySelector(".vm-time")?.textContent || "").includes("25:00"),
          m6Present: !!m6,
          wide: document.documentElement.scrollWidth > innerWidth + 1,
        };
      })()`)
      finishHearing()
      need(chatChecks.wentSound && chatChecks.wentWords && chatChecks.wentFail, `Message.went lines missing: ${JSON.stringify(chatChecks)}`)
      need(chatChecks.m1NoDupWords, "Voice message must not duplicate words below player")
      need(chatChecks.m3Folded, "Long attached sound words must fold after ~4 lines")
      need(chatChecks.m4Hearing, "Media.hearing must show Writing down the words…")
      need(chatChecks.m5Time25, "25-minute recording must display 25:00")
      need(chatChecks.m6Present && !chatChecks.wide, `Long filename or layout check failed: ${JSON.stringify(chatChecks)}`)

      await cdp.waitFor("recovered attached speech", `document.querySelector('[data-media-id="mv_hearing_4"] .vm-words')?.textContent.toLowerCase().includes("standup moved to thursday")`)
      const long = '[data-media-id="mv_long25_5"]'
      need(await cdp.eval(`document.querySelector('${long}').closest(".gchat-msg").querySelector(".vm-went")?.textContent === "Gemini Neon got the words via the speech proxy"`), "Proxy line missing")
      need(await cdp.eval(`document.querySelector('${long} .vm-words')?.dataset.folded === "true"`), "Long voice transcript missing or unfolded")
      await cdp.eval(`document.querySelector('${long} .vm-words-toggle').click()`)
      await cdp.waitFor("complete expanded transcript", `document.querySelector('${long} .vm-words-toggle')?.getAttribute("aria-expanded") === "true" &&
        document.querySelector('${long} .vm-words:not([data-folded])')?.textContent === ${JSON.stringify(longWords)}`)
      await cdp.eval(`document.querySelector('${long} .vm-words-toggle').click()`)
      await cdp.waitFor("long transcript folded again", `document.querySelector('${long} .vm-words')?.dataset.folded === "true"`)

      // Expand folded words -> Show less
      await cdp.eval(`document.querySelector('[data-media-id="mv_attach_3"] .vm-words-toggle').click()`)
      await cdp.waitFor("words expanded", `document.querySelector('[data-media-id="mv_attach_3"] .vm-words')?.getAttribute("data-folded") === null`)

      // Missing file shows clear error on Play
      await cdp.eval(`document.querySelector('[data-media-id="mv_gone_8"] .vm-play').click()`)
      await cdp.waitFor("missing file error shown", `!!document.querySelector('[data-media-id="mv_gone_8"] .vm-error')?.textContent?.trim()`, 8_000)

      await cdp.screenshot(join(shotsDir, "desktop-1440-chat.png"))

      await openPicker(cdp)
      need(await cdp.eval(`fetch("/models").then(r => r.json()).then(list =>
        list.models.length >= 2 && list.models.every(model => model.sound?.way === "words" && model.sound.real !== "heard"))`), "Unverified model claimed direct hearing")
      need(!await cdp.eval(`document.querySelector(".mp-sound-mark") !== null`),
        "An untested model was marked as hearing sound")
      await cdp.screenshot(join(shotsDir, "desktop-1440-models.png"))
      await cdp.eval(`document.querySelector(".mp-close")?.click()`)

      // 8. Quest page: sound player + joined Run.went line below file!
      await cdp.eval(`location.hash = "w/proj-atlas/quest/quest-voice-1"`)
      await cdp.waitFor("quest page sound attachment ready", `!!document.querySelector('[data-media-id="mv_quest_7"] .vm-play')`, 10_000)
      const questWent = await cdp.eval<string>(`document.querySelector('[data-media-id="mv_quest_7"] .vm-went')?.textContent || ""`)
      need(
        questWent.includes("Leader and Angel: Gemini Neon got the sound") && questWent.includes("Part #1: Claude Opus 5.6 got the words: it does not take sound"),
        `Quest Run.went line mismatch: ${questWent}`,
      )
      await cdp.screenshot(join(shotsDir, "desktop-1440-quest.png"))

      const errs = await cdp.eval(`({ csp: window.__cspErrors || [], page: window.__pageErrors || [] })`)
      need(errs.csp.length === 0 && errs.page.length === 0, `Desktop errors: ${JSON.stringify(errs)}`)
    }

    await Promise.all([runPhone(phoneCh.cdp), runDesktop(deskCh.cdp)])

    for (const cdp of cdps.splice(0)) cdp.close()
    for (const proc of [phoneCh.proc, deskCh.proc]) proc.kill("SIGTERM")
    await Promise.race([Promise.all([phoneCh.proc.exited, deskCh.proc.exited]), Bun.sleep(1500)])
    const webkitNote = await webKitRecovery(`${ichorUrl}/open/${key}`)

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
    console.log(
      `PASS voice-message-page.ts in ${elapsed}s (360, 390, 390x420 simulated keyboard, 1440): ` +
      `tap/hold record, listen before sending (blob: WAV + 64 peaks), reload before sending, remove keeps words, ` +
      `failed upload -> Try again -> reload survival, play/pause, preload=none, speed 1x/1.5x/2x remembered, ` +
      `mouse/touch/keyboard seek with role=slider & spoken time, two players stop each other, missing file error, ` +
      `folded words, Media.hearing, 25-min player, long name, many messages, Message.went, Quest Run.went, ` +
      `Untested model selector, 0 CSP/page errors. Shots: ${shotsDir}. ` +
      `WebKit: ${webkitNote} ` +
      `Real iPhone not tried (unproven on device: microphone permission prompt, playback with mute switch on, locked screen, incoming call).`,
    )
  } finally {
    finishHearing()
    for (const c of cdps) c.close()
    for (const p of procs) {
      if (p.exitCode === null) try { p.kill("SIGTERM") } catch {}
    }
    await Promise.allSettled(procs.map(p => Promise.race([p.exited, Bun.sleep(1_500)])))
    for (const p of procs) {
      if (p.exitCode === null) try { p.kill("SIGKILL") } catch {}
    }
    sttServer.stop(true)
    modelServer.stop(true)
    ts.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

await main()
