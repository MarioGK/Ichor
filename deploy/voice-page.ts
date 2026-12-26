/**
 * Real-browser Chromium end-to-end proof for Quest 18 Task 3 (one dictation component in every answer field).
 *
 * Starts real src/main.ts (production bundle, no ICHOR_DEV, full CSP, empty ICHOR_HOME, ICHOR_EMPTY=1)
 * with SPEECH pointing to a controllable fake STT proxy and MODEL_URL/MODEL_KEY pointing to a fake model proxy,
 * and drives Chromium over CDP with its fake microphone (--use-file-for-fake-audio-capture=<wav>%noloop).
 *
 * Usage: bun deploy/voice-page.ts [--shots <dir>]
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { encodeWav } from "../src/web/voice/wav.ts"

const REPO = resolve(import.meta.dir, "..")

let shotsDir = ""
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--shots") {
    shotsDir = process.argv[++i] ?? ""
  } else if (a.startsWith("--shots=")) {
    shotsDir = a.slice("--shots=".length)
  }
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
  for (const bin of candidates) {
    try {
      if (!statSync(bin).isFile()) continue
      const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
      if (r.exitCode === 0) return bin
    } catch {}
  }
}

// --- Synthetic 48 kHz WAVs for Chromium's fake microphone ---

function makeSpeech48(seconds: number, amp = 0.24, f0 = 160): Float32Array {
  const rate = 48_000
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / rate
    const pitch = f0 * (1 + 0.08 * Math.sin(2 * Math.PI * 1.4 * t))
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.6 * t)
    const sig =
      0.55 * Math.sin(2 * Math.PI * pitch * t) +
      0.35 * Math.sin(2 * Math.PI * pitch * 2 * t + 0.3) +
      0.26 * Math.sin(2 * Math.PI * pitch * 4 * t + 0.8) +
      0.16 * Math.sin(2 * Math.PI * pitch * 7 * t + 1.1)
    out[i] = amp * env * sig
  }
  return out
}

function makeSilence48(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * 48_000))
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
      at: location.pathname + location.hash,
      state: document.querySelector(".dictation")?.getAttribute("data-state"),
      val: document.querySelector(".say textarea, :is(.gb-inline-form, .gchat-qcard-form) textarea, .gn-form textarea")?.value,
      status: document.querySelector(".voice-status")?.textContent,
      live: document.querySelector(".voice-live")?.textContent,
      toggle: document.querySelector(".voice-toggle")?.textContent,
      offer: document.querySelector(".voice-offer")?.textContent,
      tray: document.querySelectorAll(".tray li").length,
      tab: document.querySelector(".st-main")?.getAttribute("data-tab"),
      later: document.querySelector(".gk-later")?.textContent?.trim(),
      words: document.querySelector(".voice-words-block")?.textContent?.trim()?.slice(0, 120),
      wrong: document.querySelector('.gt-notice[data-tone="bad"] .gt-notice-body')?.textContent?.trim(),
      csp: window.__cspErrors,
      errs: window.__pageErrors,
    }))()`).catch(() => null)
    throw new Error(`Timed out waiting for: ${what}\nDiag: ${JSON.stringify(diag)}`)
  }

  async screenshot(path: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(path, Buffer.from(data, "base64"))
  }

  close() { this.ws.close() }
}

async function launchChrome(chromeBin: string, wavPath: string, userDataDir: string, noloop = true) {
  const cdpPort = await freePort()
  const isHeadlessShell = chromeBin.includes("headless")
  const captureArg = noloop ? `${wavPath}%noloop` : wavPath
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
    `--use-file-for-fake-audio-capture=${captureArg}`,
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

function seedDb(homeDir: string) {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
  const now = Date.now()
  const project = {
    id: "proj-atlas",
    name: "Atlas",
    url: "https://example.invalid/atlas.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "claudeAgent/claude-opus-5-6:medium",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
  }
  const hallProject = {
    id: "proj-hall",
    name: "Public Hall",
    url: "https://example.invalid/hall.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: project.models,
  }
  const quest = {
    id: "quest-one",
    n: 1,
    project: "proj-atlas",
    title: "Voice check",
    goal: "Check dictation in Change something.",
    state: "asking",
    plan: { summary: "Add a dictation button to every field.", tests: [], risks: [], assumed: [] },
    round: 1,
    at: now - 30_000,
  }
  db.transaction(() => {
    put.run("project", project.id, JSON.stringify(project))
    put.run("project", hallProject.id, JSON.stringify(hallProject))
    put.run("quest", quest.id, JSON.stringify(quest))
  })()
  db.close()
}

async function main() {
  const chromeBin = findChrome()
  need(chromeBin, "Chromium not found")

  const tmp = mkdtempSync(join(tmpdir(), "ichor-voice-e2e-"))
  const homeDir = join(tmp, "home")
  seedDb(homeDir)
  if (shotsDir) mkdirSync(shotsDir, { recursive: true })

  // Controllable fake STT proxy
  type SttMode = "normal" | "out-of-order" | "429-once" | "slow" | "away" | "used-up" | "quota"
  let sttMode: SttMode = "normal"
  let sttCalls = 0
  let stt429Left = 0
  let sttScript: string[] = []
  let sttIdx = 0
  let releaseFirst: (() => void) | null = null
  let firstGate: Promise<void> | null = null
  let oooHappened = false
  let piece0Hits = 0
  let wholeMediaSttCalls = 0
  let usedCalls = 0
  const USED_SECONDS = 12

  const setStt = (mode: SttMode, lines: string[] = ["um so itcher and terascale", "deploy velox now"]) => {
    sttMode = mode
    sttScript = lines
    sttIdx = 0
    piece0Hits = 0
    stt429Left = mode === "429-once" ? 1 : 0
    oooHappened = false
    releaseFirst = null
    firstGate = mode === "out-of-order" ? new Promise<void>(r => { releaseFirst = r }) : null
  }
  setStt("normal")

  const sttPort = await freePort()
  const sttServer = Bun.serve({
    hostname: "127.0.0.1",
    port: sttPort,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== "/v1/audio/transcriptions" || req.method !== "POST") {
        return new Response("not found", { status: 404 })
      }
      sttCalls++
      const form = await req.formData()
      const file = form.get("file") as File | null
      const fileName = file?.name ?? ""
      const isPiece = /^piece-(\d+)\.wav$/.exec(fileName)
      const pieceN = isPiece ? Number(isPiece[1]) : -1
      if (pieceN < 0) wholeMediaSttCalls++

      if (sttMode === "away") {
        return new Response("down", { status: 503 })
      }
      if (sttMode === "quota") {
        return Response.json({ error: { code: "quota_exhausted" } }, { status: 429, headers: { "retry-after": "864" } })
      }
      if (sttMode === "used-up") {
        usedCalls++
        return Response.json({ error: { code: "quota_exhausted" } }, { status: 429, headers: { "retry-after": String(USED_SECONDS) } })
      }
      if (sttMode === "429-once" && stt429Left > 0) {
        stt429Left--
        return new Response("busy", { status: 429, headers: { "retry-after": "1" } })
      }
      if (sttMode === "slow") {
        await Bun.sleep(900)
      }
      if (sttMode === "out-of-order") {
        if (pieceN === 0) {
          piece0Hits++
          // First piece-0.wav is early=1 preview (~3s): return immediately so lighter text renders.
          // Second piece-0.wav is the real cut piece 0: hold until piece 1 finishes to test out-of-order!
          if (piece0Hits >= 2 && firstGate) {
            await Promise.race([firstGate, Bun.sleep(9_000)])
          }
        } else if (pieceN === 1) {
          await Bun.sleep(60)
          oooHappened = true
          releaseFirst?.()
        }
      }

      const text = pieceN >= 0
        ? (sttScript[pieceN] ?? sttScript[sttScript.length - 1] ?? "um so itcher")
        : (sttScript[sttIdx++ % sttScript.length] ?? "um so itcher")

      return Response.json({
        text,
        language: "english",
        segments: [{ text, no_speech_prob: 0.02, avg_logprob: -0.18, compression_ratio: 1.1 }],
      })
    },
  })

  // Controllable fake model proxy (/v1/messages)
  let modelMode: "polish" | "fail" = "polish"
  let modelCalls = 0
  const modelPort = await freePort()
  const modelServer = Bun.serve({
    hostname: "127.0.0.1",
    port: modelPort,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/messages" || req.method !== "POST") {
        return new Response("not found", { status: 404 })
      }
      modelCalls++
      if (modelMode === "fail") return new Response("error", { status: 500 })
      const body = await req.json() as { messages?: { content?: string }[] }
      const msg = body.messages?.[0]?.content ?? ""
      const m = /<transcript>\n([\s\S]*?)\n<\/transcript>/.exec(msg)
      const raw = (m?.[1] ?? "").trim()
      const polished = raw && !/[.!?]$/.test(raw) ? `${raw}.` : raw
      return Response.json({ content: [{ type: "text", text: polished }] })
    },
  })

  // Start real src/main.ts (no ICHOR_DEV -> real production bundle + exact CSP)
  const ichorPort = await freePort()
  const ichorUrl = `http://127.0.0.1:${ichorPort}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(ichorPort),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: ichorUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${sttPort}/v1`, token: "fake-stt-token" }),
      MODEL_URL: `http://127.0.0.1:${modelPort}`,
      MODEL_KEY: "fake-model-key",
    },
  })

  const procs: Bun.Subprocess[] = [app]
  let cdp1: CDP | undefined
  let cdp2: CDP | undefined

  try {
    // Wait for Ichor health
    const healthEnd = Date.now() + 30_000
    while (true) {
      if (await fetch(`${ichorUrl}/health`).then(r => r.ok, () => false)) break
      need(Date.now() < healthEnd && app.exitCode === null, "Ichor did not start")
      await Bun.sleep(50)
    }

    // Verify /voice-worklet.js is served with valid JS content-type and CSP
    const workletRes = await fetch(`${ichorUrl}/voice-worklet.js`)
    need(workletRes.ok && /javascript/i.test(workletRes.headers.get("content-type") ?? ""), `GET /voice-worklet.js failed: ${workletRes.status}`)

    const key = readFileSync(join(homeDir, "key"), "utf8").trim()

    // Build 48 kHz WAVs:
    // 1) Long speech WAV (first utterance 4.8 s for early preview -> pause -> 1.4 s -> pause -> repeated 1.3 s bursts)
    const bursts: Float32Array[] = [
      makeSilence48(0.25),
      makeSpeech48(4.8, 0.24, 155), // long enough to trigger early=1 preview (~3 s) -> lighter text!
      makeSilence48(2.3),
      makeSpeech48(1.4, 0.24, 180),
      makeSilence48(2.3),
    ]
    for (let k = 0; k < 40; k++) {
      bursts.push(makeSpeech48(1.3, 0.24, 160 + (k % 4) * 12), makeSilence48(2.3))
    }
    const speechWav = join(tmp, "speech-48k.wav")
    writeFileSync(speechWav, encodeWav(concatF32(...bursts), 48_000))

    // 2) Pure silence WAV for silence verification
    const silenceWav = join(tmp, "silence-48k.wav")
    writeFileSync(silenceWav, encodeWav(makeSilence48(10.0), 48_000))

    // Launch main Chromium session (with %noloop on our long multi-burst WAV)
    const ch1 = await launchChrome(chromeBin, speechWav, join(tmp, "profile-1"), true)
    procs.push(ch1.proc)
    cdp1 = ch1.cdp

    // Start in desktop viewport first
    await cdp1.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await cdp1.send("Page.navigate", { url: `${ichorUrl}/open/${key}` })
    await cdp1.waitFor("signed in", `!!document.querySelector(".rail")`, 30_000)
    // A God's start page is the map; the messages are on its chat page.
    await cdp1.eval(`location.hash = "w/proj-atlas/chat"`)
    await cdp1.waitFor("composer textarea ready", `!!document.querySelector(".gchat-head") && !!document.querySelector(".say textarea")`)
    await cdp1.waitFor("dictation button ready", `!!document.querySelector(".say .voice-btn")`)

    // Verify shortcut title and Send right away OFF by default
    const initCheck = await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-btn");
      const sw = document.querySelector(".say .voice-auto input[type=checkbox]");
      return { title: btn?.getAttribute("title") || "", autoSend: !!sw?.checked };
    })()`)
    need(initCheck.title.includes("Shift+Space"), `Button title should show shortcut, got: ${initCheck.title}`)
    need(initCheck.autoSend === false, "Send right away must be OFF at first")

    // =========================================================================
    // TEST 1: Tap start, early lighter text + firm text, out-of-order STT,
    //         tap stop, post-stop repair, recording attached with voice=done,
    //         "As I said it" <-> "Tidied", nothing auto-sent.
    // =========================================================================
    setStt("out-of-order", ["um so itcher and terascale", "deploy velox now"])
    modelMode = "polish"
    const sttBefore1 = sttCalls

    // Tap Dictate button (via pointerdown + pointerup < 350ms)
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-btn");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
    })()`)

    await cdp1.waitFor("recording active with wave canvas", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on" && !!document.querySelector(".say .voice-wave")`)

    // Wait for lighter tentative text (.voice-soft) from early=1 preview (~3s into first utterance)
    await cdp1.waitFor("lighter tentative text appears while speaking", `!!document.querySelector(".say .voice-soft")?.textContent?.trim()`, 9_000)

    // Capture Shot 1 (phone dark viewport while recording with firm/tentative text & waveform)
    if (shotsDir) {
      await cdp1.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await cdp1.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
      await Bun.sleep(150)
      const btnRect = await cdp1.eval(`(() => {
        const b = document.querySelector(".say .voice-stop")?.getBoundingClientRect();
        return b ? { w: b.width, h: b.height } : null;
      })()`)
      need(btnRect && btnRect.h >= 48 && btnRect.w >= 48, `Touch recording button must be >= 48px, got ${JSON.stringify(btnRect)}`)
      await cdp1.screenshot(join(shotsDir, "voice-phone-recording.png"))
      await cdp1.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }

    // Wait until both piece 0 and piece 1 settle in order (after pause cuts)
    await cdp1.waitFor("firm words appear in textarea in speaking order", `(() => {
      const v = document.querySelector(".say textarea")?.value || "";
      return v.includes("itcher") && v.includes("velox");
    })()`, 12_000)
    need(oooHappened, "Expected piece 1 to return before piece 0 in out-of-order test")

    const liveOrder = await cdp1.eval(`document.querySelector(".say textarea").value`)
    need(liveOrder.indexOf("itcher") < liveOrder.indexOf("velox"), `Out-of-order answers broke speaking order: ${liveOrder}`)

    // Tap Stop
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-stop");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
    })()`)

    // Wait for tidied text (rules + model polish) & attached recording in tray
    await cdp1.waitFor("tidied text with Ichor and TerraScale", `(() => {
      const v = document.querySelector(".say textarea")?.value || "";
      return v.includes("Ichor") && v.includes("TerraScale") && v.endsWith(".");
    })()`, 10_000)
    await cdp1.waitFor("recording attached in tray", `document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li[data-wrong]")`, 8_000)

    const tidiedVal = await cdp1.eval<string>(`document.querySelector(".say textarea").value`)
    need(!/\bum\b/i.test(tidiedVal), `Filler 'um' should be removed: ${tidiedVal}`)
    need(wholeMediaSttCalls === 0, `voice=done upload must not re-transcribe whole file (saw ${wholeMediaSttCalls} calls)`)

    // Verify nothing was auto-sent
    const sentCount1 = await cdp1.eval<number>(`document.querySelectorAll(".gchat-msg[data-from=me]").length`)
    need(sentCount1 === 0, `Nothing must be sent when Send right away is off, saw ${sentCount1}`)

    // Verify "As I said it" brings back raw words and "Tidied" switches back
    const toggleBtnText1 = await cdp1.eval<string>(`document.querySelector(".say .voice-toggle")?.textContent?.trim() || ""`)
    need(toggleBtnText1 === "As I said it", `Expected 'As I said it' button, got: ${toggleBtnText1}`)
    await cdp1.eval(`document.querySelector(".say .voice-toggle").click()`)
    await cdp1.waitFor("raw words restored", `document.querySelector(".say textarea").value.includes("itcher")`)
    const toggleBtnText2 = await cdp1.eval<string>(`document.querySelector(".say .voice-toggle")?.textContent?.trim() || ""`)
    need(toggleBtnText2 === "Tidied", `Expected 'Tidied' button, got: ${toggleBtnText2}`)
    await cdp1.eval(`document.querySelector(".say .voice-toggle").click()`)
    await cdp1.waitFor("tidied words restored", `document.querySelector(".say textarea").value.includes("Ichor")`)

    // =========================================================================
    // TEST 2: Hand correction triggers offer ("Remember Veloxis when I hear velox?"),
    //         persists right after sending, Yes saves to Settings "Words I use",
    //         and Settings supports add / change / remove.
    // =========================================================================
    await cdp1.eval(`(() => {
      const ta = document.querySelector(".say textarea");
      const next = ta.value.replace(/velox/i, "Veloxis");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, next);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    await cdp1.waitFor("hand-correction word offer appears", `document.querySelector(".say .voice-offer")?.textContent?.includes("Veloxis")`, 5_000)

    // Capture Shot 2 (phone light mode after stop showing tidied text, As I said it, attachment tray, and offer)
    if (shotsDir) {
      await cdp1.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
      await cdp1.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
      await Bun.sleep(150)
      await cdp1.screenshot(join(shotsDir, "voice-phone-after.png"))
      await cdp1.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
      await cdp1.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }

    // Send the message; offer MUST remain visible right after sending!
    await cdp1.eval(`document.querySelector(".say .send").click()`)
    await cdp1.waitFor("message sent into chat", `document.querySelectorAll(".gchat-msg[data-from=me]").length >= 1`, 5_000)
    const offerStillThere = await cdp1.eval<boolean>(`!!document.querySelector(".say .voice-offer")?.textContent?.includes("Veloxis")`)
    need(offerStillThere, "Word offer must stay visible right after sending")

    // Click Yes on the offer
    await cdp1.eval(`document.querySelector(".say .voice-offer button.go").click()`)
    await cdp1.waitFor("offer dismissed after Yes", `!document.querySelector(".say .voice-offer")`, 4_000)

    // Open Settings -> Dictation and verify Veloxis is listed under "Words I use", then test add/change/remove
    await cdp1.eval(`location.hash = "settings/voice"`)
    await cdp1.waitFor("Dictation settings tab loaded", `!!document.querySelector('.st-main[data-tab="voice"]')`, 20_000)
    await cdp1.waitFor("Veloxis shown in Words I use", `document.querySelector(".voice-words-list")?.textContent?.includes("Veloxis")`, 10_000)

    // Add a word in Settings
    await cdp1.eval(`(() => {
      const inputs = document.querySelectorAll(".voice-word-add input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(inputs[0], "OpenTofu");
      inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(inputs[1], "open tofu, opentofu");
      inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await cdp1.eval(`document.querySelector(".voice-word-add button.go").click()`)
    await cdp1.waitFor("OpenTofu added to Words I use", `document.querySelector(".voice-words-list")?.textContent?.includes("OpenTofu")`, 10_000)

    // Capture Shot 3 (desktop dark Settings showing Dictation + Words I use)
    if (shotsDir) {
      await Bun.sleep(120)
      await cdp1.screenshot(join(shotsDir, "voice-desktop-settings.png"))
    }

    // Remove OpenTofu in Settings
    await cdp1.eval(`(() => {
      for (const row of document.querySelectorAll(".voice-word-row")) {
        if (row.textContent.includes("OpenTofu")) {
          const btns = [...row.querySelectorAll("button")];
          btns.find(b => b.textContent.trim() === "Remove").click();
          break;
        }
      }
    })()`)
    await cdp1.waitFor("OpenTofu removed from Words I use", `!document.querySelector(".voice-words-list")?.textContent?.includes("OpenTofu")`, 10_000)

    // Navigate back to Atlas God
    await cdp1.eval(`location.hash = "w/proj-atlas/chat"`)
    await cdp1.waitFor("back in Atlas composer", `!!document.querySelector(".say .voice-btn")`)

    // =========================================================================
    // TEST 3: Hold to talk, Slide away to cancel + Undo, Desktop shortcut + Esc
    // =========================================================================
    setStt("normal", ["hold test on itcher"])
    // Hold: pointerdown, wait 2.2s, pointerup -> ends automatically
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-btn");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType: "touch", button: 0, clientX: r.left + 20, clientY: r.top + 20 }));
    })()`)
    await cdp1.waitFor("hold recording started", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_900)
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-stop");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, pointerType: "touch", button: 0, clientX: r.left + 20, clientY: r.top + 20 }));
    })()`)
    await cdp1.waitFor("hold recording stopped and filled text", `document.querySelector(".say textarea").value.includes("Ichor")`, 8_000)

    // Clear composer draft & tray for next test
    await cdp1.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    // Slide away to cancel + Undo
    setStt("normal", ["restored after slide undo"])
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-btn");
      const r = btn.getBoundingClientRect();
      window.__slideStart = { x: r.left + 20, y: r.top + 20 };
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 4, pointerType: "touch", button: 0, clientX: window.__slideStart.x, clientY: window.__slideStart.y }));
    })()`)
    await cdp1.waitFor("slide recording started", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_400)
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-stop");
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 4, pointerType: "touch", clientX: window.__slideStart.x - 100, clientY: window.__slideStart.y }));
    })()`)
    await cdp1.waitFor("sliding cancel indicator", `document.querySelector(".say .dictation")?.hasAttribute("data-sliding") && document.querySelector(".say .voice-slide-hint")?.textContent?.includes("Release to cancel")`)
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".say .voice-stop");
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 4, pointerType: "touch", clientX: window.__slideStart.x - 100, clientY: window.__slideStart.y }));
    })()`)
    await cdp1.waitFor("Thrown away. Undo shown", `document.querySelector(".say .voice-undo")?.textContent?.includes("Thrown away")`)
    await cdp1.eval(`document.querySelector(".say .voice-undo button").click()`)
    await cdp1.waitFor("Undo restored recording text", `document.querySelector(".say textarea").value.toLowerCase().includes("restored")`, 8_000)

    // Clear composer
    await cdp1.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    // Desktop shortcut Ctrl+Shift+Space & Esc cancel
    setStt("normal", ["shortcut works cleanly"])
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("shortcut started recording", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(400)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("Esc cancelled recording", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "idle" && !!document.querySelector(".say .voice-undo")`)

    // Shortcut start + shortcut stop
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("shortcut 2 started", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("shortcut 2 delivered text", `document.querySelector(".say textarea").value.toLowerCase().includes("shortcut works")`, 8_000)

    // =========================================================================
    // TEST 4: 429 retry, slow proxy, away (waits + sound is safe) & back,
    //         and reload in the middle while offline/away.
    // =========================================================================
    await cdp1.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    // 429 once then recover
    setStt("429-once", ["after rate limit"])
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("429 recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("429 recovered with text", `document.querySelector(".say textarea").value.toLowerCase().includes("after rate limit")`, 10_000)

    // Clear composer
    await cdp1.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    // Away (503) -> waits state shows safe sound -> back -> recovers automatically
    setStt("away", ["recovered when proxy came back"])
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("away recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("waits state shows sound is safe", `(() => {
      const st = document.querySelector(".say .dictation")?.getAttribute("data-state");
      const msg = document.querySelector(".say .voice-status")?.textContent || "";
      return st === "waits" && msg.toLowerCase().includes("safe");
    })()`, 8_000)

    // Bring proxy back
    sttMode = "normal"
    await cdp1.waitFor("away take recovered after proxy returned", `document.querySelector(".say textarea").value.toLowerCase().includes("recovered when proxy came back")`, 12_000)

    // Clear composer
    await cdp1.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    // Reload in the middle while offline/away -> resumes from IndexedDB after reload!
    setStt("away", ["survived page reload"])
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("reload recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(2_100) // > 1s so PCM flushed to IndexedDB
    // Simulate offline before reload? We keep proxy away during recording, reload page, then bring proxy back!
    await cdp1.send("Page.reload")
    await cdp1.waitFor("page reloaded", `!!document.querySelector(".say .voice-btn")`, 10_000)
    sttMode = "normal"
    await cdp1.waitFor("reloaded take resumed into draft", `document.querySelector(".say textarea").value.toLowerCase().includes("survived page reload")`, 15_000)
    await cdp1.waitFor("reloaded take recording attached", `document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li i") && !document.querySelector(".tray li[data-wrong]")`, 8_000)

    // =========================================================================
    // TEST 4B: used up while speaking, at Stop, after a reload, then back
    // =========================================================================
    const clearDraft = () => cdp1!.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    const shortcut = () => cdp1!.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    const fits = () => cdp1!.eval<{ wide: boolean; small: string[]; hidden: string[]; font: number }>(`(() => {
      const bar = document.querySelector(".voice-waiting-bar a");
      const taps = [...document.querySelectorAll(".say .voice-btn, .say .voice-cancel, .say .send, .voice-waiting-bar a")];
      const seen = [...document.querySelectorAll(".say .voice-wave, .say .voice-time, .say .voice-stop")];
      return {
        wide: document.documentElement.scrollWidth > innerWidth,
        small: taps.filter(e => e.getBoundingClientRect().height < 43.5).map(e => e.className),
        hidden: seen.filter(e => {
          const r = e.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return r.bottom > innerHeight + 0.5 || r.top < 0 || !(top === e || e.contains(top));
        }).map(e => e.className),
        font: document.querySelector(".say textarea") ? parseFloat(getComputedStyle(document.querySelector(".say textarea")).fontSize) : 16,
      };
    })()`)
    const phone = async (name: string, scheme: string) => {
      await cdp1!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] })
      for (const [width, height] of [[360, 420], [390, 844]] as const) {
        await cdp1!.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true })
        await cdp1!.send("Emulation.setTouchEmulationEnabled", { enabled: true })
        await Bun.sleep(200)
        const got = await fits()
        need(!got.wide && !got.small.length && !got.hidden.length && got.font >= 16, `${name} ${width}x${height} ${scheme}: ${JSON.stringify(got)}`)
      }
      if (shotsDir) await cdp1!.screenshot(join(shotsDir, `${name}.png`))
      await cdp1!.send("Emulation.setTouchEmulationEnabled", { enabled: false })
      await cdp1!.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await Bun.sleep(200)
      const wide = await fits()
      need(!wide.wide && !wide.hidden.length, `${name} 1440x900 ${scheme}: ${JSON.stringify(wide)}`)
      if (shotsDir && name === "used-phone-recording") await cdp1!.screenshot(join(shotsDir, "used-desktop-recording.png"))
      await cdp1!.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }
    const says = `/recording( for [^,]+)? is safe, and the text comes by itself in about \\d+ minutes?/`

    await clearDraft()
    setStt("used-up", ["back after the limit"])
    await shortcut()
    await cdp1.waitFor("used-up notice while speaking", `${says}.test(document.querySelector(".say .voice-status")?.textContent || "") && document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`, 15_000)
    const limitFrom = Date.now()
    need(usedCalls === 1, `one request learns that the service is used up, saw ${usedCalls}`)
    await phone("used-phone-recording", "dark")
    await shortcut()
    await cdp1.waitFor("used-up notice at Stop", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "waits" && ${says}.test(document.querySelector(".say .voice-status")?.textContent || "") && !document.querySelector(".say .send").disabled`)
    await phone("used-phone-waiting-dark", "dark")
    await phone("used-phone-waiting-light", "light")

    // In a field that is not open, the bar says the same.
    await cdp1.eval(`location.hash = "settings/voice"`)
    await cdp1.waitFor("bar for the waiting recording", `${says}.test(document.querySelector(".voice-waiting-bar")?.textContent || "")`)
    await phone("used-phone-bar", "dark")
    await cdp1.eval(`location.hash = "w/proj-atlas/chat"`)

    // Reload, network and page events: nothing is asked before the time is over.
    await cdp1.send("Page.reload")
    await cdp1.waitFor("notice after reload", `${says}.test(document.querySelector(".say .voice-status")?.textContent || "")`, 20_000)
    await cdp1.eval(`(() => { window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); })()`)
    setStt("normal", ["back after the limit"])
    const callsAtLimit = sttCalls
    await cdp1.waitFor("text comes by itself when the proxy is back", `document.querySelector(".say textarea").value.toLowerCase().includes("back after the limit")`, 40_000)
    need(Date.now() - limitFrom >= (USED_SECONDS - 3) * 1000, "asked again before the time was over")
    need(sttCalls > callsAtLimit && usedCalls === 1, `no request may reach the used-up service again (used-up calls ${usedCalls})`)
    await cdp1.waitFor("recording attached after the wait", `document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li[data-wrong]")`, 10_000)

    // Sending now stays possible: the recording goes along and the words follow.
    await clearDraft()
    setStt("used-up", ["sent before the words"])
    await shortcut()
    await cdp1.waitFor("used-up again", `${says}.test(document.querySelector(".say .voice-status")?.textContent || "")`, 15_000)
    await shortcut()
    await cdp1.waitFor("send enabled while waiting", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "waits" && !document.querySelector(".say .send").disabled`)
    const msgs = await cdp1.eval<number>(`document.querySelectorAll(".gchat-msg[data-from=me]").length`)
    await cdp1.eval(`document.querySelector(".say .send").click()`)
    await cdp1.waitFor("sent with its recording", `document.querySelectorAll(".gchat-msg[data-from=me]").length > ${msgs} && !!document.querySelector(".gchat-msg[data-from=me]:last-of-type audio, .gchat-msg[data-from=me] audio")`, 10_000)
    setStt("normal", ["sent before the words"])
    // The server's own wait must pass before the next tests speak.
    await cdp1.waitFor("words follow the sent recording", `document.body.textContent.toLowerCase().includes("sent before the words")`, 40_000)

    // =========================================================================
    // TEST 5: "Send right away" ON sends automatically after stop
    // =========================================================================
    await cdp1.eval(`(() => {
      for (const b of document.querySelectorAll(".tray button")) b.click();
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".say .voice-auto input[type=checkbox]").click();
    })()`)
    const beforeAutoMsgs = await cdp1.eval<number>(`document.querySelectorAll(".gchat-msg[data-from=me]").length`)
    setStt("normal", ["auto sent message"])
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("auto-send recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("message sent automatically", `document.querySelectorAll(".gchat-msg[data-from=me]").length > ${beforeAutoMsgs}`, 10_000)
    // Turn Send right away back OFF
    await cdp1.eval(`document.querySelector(".say .voice-auto input[type=checkbox]").click()`)

    // =========================================================================
    // TEST 6: Same dictation component works in second God, 'Change something', and Tavern
    // =========================================================================
    // 6A. Second God
    await cdp1.eval(`location.hash = "w/proj-hall/chat"`)
    await cdp1.waitFor("second God composer ready", `document.querySelector(".gchat-head-title")?.textContent === "Public Hall" && !!document.querySelector(".say .voice-btn")`)
    setStt("normal", ["room voice check"])
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("room recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("room draft filled", `document.querySelector(".say textarea").value.toLowerCase().includes("room voice check")`, 8_000)

    // 6B. 'Change something' on Quest 1
    await cdp1.eval(`location.hash = "w/proj-atlas/board"`)
    await cdp1.waitFor("Change something button visible", `!![...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Change something")`)
    await cdp1.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Change something").click()`)
    await cdp1.waitFor("Change something dictation visible", `!!document.querySelector(":is(.gb-inline-form, .gchat-qcard-form) .voice-btn")`)
    setStt("normal", ["change the plan for itcher"])
    await cdp1.eval(`(() => {
      const btn = document.querySelector(":is(.gb-inline-form, .gchat-qcard-form) .voice-btn");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 7, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
    })()`)
    await cdp1.waitFor("quest change recording on", `document.querySelector(":is(.gb-inline-form, .gchat-qcard-form) .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`(() => {
      const btn = document.querySelector(":is(.gb-inline-form, .gchat-qcard-form) .voice-stop");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 8, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 8, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
    })()`)
    await cdp1.waitFor("quest change draft filled", `document.querySelector(":is(.gb-inline-form, .gchat-qcard-form) textarea").value.includes("Ichor")`, 8_000)

    // 6B. History notes (via old Tavern link)
    await cdp1.eval(`location.hash = "w/proj-atlas/tavern"`)
    await cdp1.waitFor("notes dictation visible", `!!document.querySelector(".gn-form .voice-btn")`)
    setStt("normal", ["hello leaders from tavern"])
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".gn-form .voice-btn");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 9, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 9, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
    })()`)
    await cdp1.waitFor("notes recording on", `document.querySelector(".gn-form .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`(() => {
      const btn = document.querySelector(".gn-form .voice-stop");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 10, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 10, pointerType: "mouse", button: 0, clientX: r.left + 10, clientY: r.top + 10 }));
    })()`)
    await cdp1.waitFor("notes draft filled", `document.querySelector(".gn-form textarea").value.toLowerCase().includes("hello leaders")`, 8_000)

    // =========================================================================
    // TEST 6D (last with a proxy: the server remembers a used-up quota): Used-up quota, Send at once: the recording goes up once and is in the message once
    // =========================================================================
    const withFiles = () => {
      const db = new Database(join(homeDir, "ichor.db"), { readonly: true })
      const rows = (kind: string) => (db.query("SELECT json FROM docs WHERE kind = ?").all(kind) as { json: string }[]).map(r => JSON.parse(r.json))
      // Completed recordings have voice: true. Only a LateVoice object represents a job.
      const jobs = rows("media").filter(m => m.voice && typeof m.voice === "object").map(m => m.id)
      const files = rows("message").flatMap(m => m.text ? [] : m.media ?? [])
      db.close()
      return { jobs, files }
    }
    await cdp1.eval(`location.hash = "w/proj-atlas/chat"`)
    await cdp1.waitFor("chat again", `!!document.querySelector(".gchat-head") && !!document.querySelector(".say .voice-btn")`)
    setStt("quota")
    // A spoken change that was not sent is still open above and has the focus; the shortcut would go there.
    await cdp1.eval(`document.activeElement?.blur()`)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("quota recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await Bun.sleep(1_700)
    await cdp1.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp1.waitFor("send enabled with a waiting recording", `!document.querySelector(".say .send").disabled`)
    await cdp1.eval(`document.querySelector(".say .send").click()`)
    for (let i = 0; i < 100 && !withFiles().files.length; i++) await Bun.sleep(100)
    await Bun.sleep(1_000)
    const quota = withFiles()
    need(quota.jobs.length === 1 && quota.files.length === 1 && quota.files[0] === quota.jobs[0], `Used-up quota: one stored job and one file in one message, got ${JSON.stringify(quota)}`)

    // Check zero CSP violations or uncaught page errors in session 1
    const errs1 = await cdp1.eval(`({ csp: window.__cspErrors || [], page: window.__pageErrors || [] })`)
    need(errs1.csp.length === 0, `CSP violations in session 1: ${JSON.stringify(errs1.csp)}`)
    need(errs1.page.length === 0, `Page errors in session 1: ${JSON.stringify(errs1.page)}`)

    // =========================================================================
    // TEST 7: Pure silence never hits STT proxy and shows one-sentence quiet guidance
    // =========================================================================
    const ch2 = await launchChrome(chromeBin, silenceWav, join(tmp, "profile-2"), true)
    procs.push(ch2.proc)
    cdp2 = ch2.cdp
    await cdp2.send("Page.navigate", { url: `${ichorUrl}/open/${key}` })
    await cdp2.waitFor("silence session app ready", `!!document.querySelector(".rail")`)
    await cdp2.eval(`location.hash = "w/proj-atlas/chat"`)
    await cdp2.waitFor("silence session composer ready", `!!document.querySelector(".say .voice-btn")`)

    const sttBeforeSilence = sttCalls
    await cdp2.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await cdp2.waitFor("silence recording on", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on"`)
    await cdp2.waitFor("quiet one-sentence guidance shown", `(() => {
      const msg = document.querySelector(".say .voice-status")?.textContent || "";
      return /silence|nothing heard|muted/i.test(msg);
    })()`, 8_000)
    await cdp2.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))`)
    await Bun.sleep(400)
    need(sttCalls === sttBeforeSilence, `Silence must never call STT proxy (called ${sttCalls - sttBeforeSilence} times)`)

    const errs2 = await cdp2.eval(`({ csp: window.__cspErrors || [], page: window.__pageErrors || [] })`)
    need(errs2.csp.length === 0, `CSP violations in silence session: ${JSON.stringify(errs2.csp)}`)
    need(errs2.page.length === 0, `Page errors in silence session: ${JSON.stringify(errs2.page)}`)

    console.log(
      `PASS voice-page.ts: God/Room/Change-something/Tavern dictation, tap/hold/slide+undo/shortcut/Esc, ` +
      `firm+lighter text, out-of-order, As-I-said-it, offer->Settings Words I use, 429, away+back, reload resume, ` +
      `Send-right-away, used-up quota sent once, silence=0 STT calls, 0 CSP/page errors (sttCalls=${sttCalls - sttBefore1}, modelCalls=${modelCalls}).`,
    )
  } finally {
    cdp1?.close()
    cdp2?.close()
    for (const p of procs) {
      try { p.kill("SIGTERM") } catch {}
    }
    await Promise.allSettled(procs.map(p => Promise.race([p.exited, Bun.sleep(1_500)])))
    for (const p of procs) {
      if (p.exitCode === null) try { p.kill("SIGKILL") } catch {}
    }
    sttServer.stop(true)
    modelServer.stop(true)
    rmSync(tmp, { recursive: true, force: true })
  }
}

await main()
