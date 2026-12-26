/**
 * Real-browser Chromium verification for src/web/voice/ using Chromium's fake microphone
 * (--use-fake-device-for-media-stream + --use-file-for-fake-audio-capture) and Ichor's exact CSP:
 * 1. Speech with pauses (48 kHz WAV) -> pieces cut at pauses, sent at most 2 at a time
 * 2. Out-of-order server answers (n=1 finishes before n=0) -> texts stay in speaking order
 * 3. Reload mid-recording -> loses at most 1 s, resumes from IndexedDB for same person only,
 *    cuts & sends remaining audio, delivers text + WAV recording, forgets after taken(id)
 * 4. Silence + steady fan/car noise (48 kHz WAV) -> sends 0 requests to /voice, flags quiet: true
 * 5. Resource leak audit -> 0 live mic tracks, 0 open AudioContexts, 0 connected AudioNodes,
 *    0 active setIntervals, 0 active setTimeouts, 0 CSP/page errors afterward
 *
 * Usage: bun deploy/voice-engine-page.ts
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { decodeWav, encodeWav } from "../src/web/voice/wav.ts"

const REPO = resolve(import.meta.dir, "..")

// Exact CSP from src/main.ts (script-src 'self', no blob: or data: scripts).
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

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

function findChromium(): string | undefined {
  const homes = new Set<string>()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())

  // Prefer full chrome (--headless=new) for reliable --use-file-for-fake-audio-capture + AudioWorklet.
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

  for (const h of homes) {
    const base = join(h, ".cache", "ms-playwright")
    if (!existsSync(base)) continue
    let entries: string[]
    try { entries = readdirSync(base) } catch { continue }
    const dirs = entries
      .filter(d => d.startsWith("chromium"))
      .sort((a, b) => {
        const aFull = a.startsWith("chromium_headless_shell") ? 1 : 0
        const bFull = b.startsWith("chromium_headless_shell") ? 1 : 0
        if (aFull !== bFull) return aFull - bFull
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
      const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
      if (r.exitCode === 0) return bin
    } catch {}
  }
}

// --- Synthetic 48 kHz WAV generators for Chromium's fake microphone ---

function makeRng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function makeSpeech48(seconds: number, amp = 0.22, f0 = 155): Float32Array {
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

function makeSteadyNoise48(seconds: number, rms = 0.045, seed = 73): Float32Array {
  const rate = 48_000
  const rng = makeRng(seed)
  const n = Math.round(seconds * rate)
  const out = new Float32Array(n)
  let lp = 0
  let sumSq = 0
  for (let i = 0; i < n; i++) {
    const w = rng() * 2 - 1
    lp = lp * 0.96 + w * 0.04
    const v = lp * 3.0 + w * 0.35 + 0.1 * Math.sin(2 * Math.PI * 60 * (i / rate))
    out[i] = v
    sumSq += v * v
  }
  const gain = rms / (Math.sqrt(sumSq / n) || 1)
  for (let i = 0; i < n; i++) out[i] = out[i]! * gain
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

  close() { this.ws.close() }
}

// --- Instrumentation injected before page load to detect mic / AudioContext / AudioNode / timer leaks ---

const AUDIT_INIT_SCRIPT = `(() => {
  const audit = {
    tracks: [],
    contexts: [],
    connects: 0,
    disconnects: 0,
    intervals: new Set(),
    timeouts: new Set(),
    cspErrors: [],
  };
  window.__voiceAudit = audit;

  window.addEventListener("securitypolicyviolation", ev => {
    audit.cspErrors.push(ev.violatedDirective + ": " + ev.blockedURI);
  });

  const origSetInterval = window.setInterval.bind(window);
  const origClearInterval = window.clearInterval.bind(window);
  window.setInterval = function(fn, delay, ...args) {
    const id = origSetInterval(fn, delay, ...args);
    audit.intervals.add(id);
    return id;
  };
  window.clearInterval = function(id) {
    audit.intervals.delete(id);
    return origClearInterval(id);
  };

  const origSetTimeout = window.setTimeout.bind(window);
  const origClearTimeout = window.clearTimeout.bind(window);
  window.setTimeout = function(fn, delay, ...args) {
    let id;
    const wrapped = function(...a) {
      audit.timeouts.delete(id);
      if (typeof fn === "function") return fn.apply(this, a);
    };
    id = origSetTimeout(wrapped, delay, ...args);
    audit.timeouts.add(id);
    return id;
  };
  window.clearTimeout = function(id) {
    audit.timeouts.delete(id);
    return origClearTimeout(id);
  };

  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async function(constraints) {
      const stream = await origGUM(constraints);
      for (const t of stream.getTracks()) audit.tracks.push(t);
      return stream;
    };
  }

  const OrigAudioContext = window.AudioContext;
  if (OrigAudioContext) {
    window.AudioContext = function(...args) {
      const ctx = new OrigAudioContext(...args);
      audit.contexts.push(ctx);
      return ctx;
    };
    window.AudioContext.prototype = OrigAudioContext.prototype;
  }

  if (window.AudioNode && window.AudioNode.prototype) {
    const origConnect = window.AudioNode.prototype.connect;
    const origDisconnect = window.AudioNode.prototype.disconnect;
    window.AudioNode.prototype.connect = function(...args) {
      audit.connects++;
      return origConnect.apply(this, args);
    };
    window.AudioNode.prototype.disconnect = function(...args) {
      audit.disconnects++;
      return origDisconnect.apply(this, args);
    };
  }
})();`

type VoiceReq = {
  take: string
  n: number
  early: boolean
  lang: string | null
  project: string | null
  room: string | null
  bytes: number
  samples: number
  at: number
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
  return { proc, cdp }
}

async function main() {
  const chromeBin = findChromium()
  need(chromeBin, "Chromium not found under ~/.cache/ms-playwright")

  const tmp = mkdtempSync(join(tmpdir(), "ichor-voice-page-"))
  let server: ReturnType<typeof Bun.serve> | undefined
  let chrome1: { proc: ReturnType<typeof Bun.spawn>; cdp: CDP } | undefined
  let chrome2: { proc: ReturnType<typeof Bun.spawn>; cdp: CDP } | undefined

  try {
    // 1. Bundle a tiny test harness exposing src/web/voice/take.ts on window.__voice
    const harnessEntry = join(tmp, "harness-entry.ts")
    writeFileSync(
      harnessEntry,
      `import * as voice from ${JSON.stringify(join(REPO, "src/web/voice/take.ts"))};
(window as any).__voice = voice;
`,
    )
    const built = await Bun.build({ entrypoints: [harnessEntry], target: "browser", minify: false })
    need(built.success && built.outputs[0], "Failed to bundle voice engine harness")
    const harnessJs = await built.outputs[0]!.text()
    const workletJs = await Bun.file(join(REPO, "src/web/voice/worklet.js")).text()

    // 2. Build fake-mic 48 kHz WAVs
    // Speech WAV: 0.4 s silence + 3 utterances (1.5 s each) with 0.7 s pauses + trailing speech for reload test
    const speechAudio = concatF32(
      makeSilence48(0.4),
      makeSpeech48(1.5, 0.24, 150),
      makeSilence48(2.3),
      makeSpeech48(1.5, 0.24, 180),
      makeSilence48(2.3),
      makeSpeech48(1.5, 0.24, 165),
      makeSilence48(2.3),
      makeSpeech48(1.8, 0.24, 170),
      makeSilence48(2.3),
    )
    const speechWavPath = join(tmp, "speech-48k.wav")
    writeFileSync(speechWavPath, encodeWav(speechAudio, 48_000))

    // Silence + steady fan/car noise WAV (48 kHz)
    const noiseAudio = concatF32(
      makeSilence48(3.2),
      makeSteadyNoise48(5.0, 0.045, 73),
    )
    const noiseWavPath = join(tmp, "noise-48k.wav")
    writeFileSync(noiseWavPath, encodeWav(noiseAudio, 48_000))

    // 3. Controllable mock /voice + /voice-worklet.js + /live server with strict CSP
    const requests: VoiceReq[] = []
    let curInFlight = 0
    let maxInFlight = 0
    let delayMs = 40
    let outOfOrderMode = true
    let outOfOrderOccurred = false
    let releaseN0: (() => void) | null = null
    let n0Gate: Promise<void> | null = null
    const finishedOrder: number[] = []

    const resetServerTracking = (ooo: boolean) => {
      requests.length = 0
      finishedOrder.length = 0
      curInFlight = 0
      maxInFlight = 0
      outOfOrderMode = ooo
      outOfOrderOccurred = false
      releaseN0 = null
      n0Gate = ooo ? new Promise<void>(r => { releaseN0 = r }) : null
    }
    resetServerTracking(true)

    const httpPort = await freePort()
    const headers = (ct: string) => ({
      "content-type": ct,
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    })

    const PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Voice Engine Test</title></head>
<body><script type="module" src="/harness.js"></script></body></html>`

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: httpPort,
      async fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname === "/live") {
          return srv.upgrade(req, { data: undefined }) ? undefined : new Response("ws", { status: 400 })
        }
        if (url.pathname === "/") return new Response(PAGE_HTML, { headers: headers("text/html; charset=utf-8") })
        if (url.pathname === "/harness.js") return new Response(harnessJs, { headers: headers("application/javascript; charset=utf-8") })
        if (url.pathname === "/voice-worklet.js") return new Response(workletJs, { headers: headers("application/javascript; charset=utf-8") })
        if (url.pathname === "/voice" && req.method === "POST") {
          const take = url.searchParams.get("take") ?? ""
          const n = Number(url.searchParams.get("n") ?? "-1")
          const early = url.searchParams.get("early") === "1"
          const lang = url.searchParams.get("lang")
          const project = url.searchParams.get("project")
          const room = url.searchParams.get("room")
          const raw = new Uint8Array(await req.arrayBuffer())
          const dec = decodeWav(raw)
          need(dec.sampleRate === 16_000 && dec.channels === 1, `expected 16 kHz mono WAV, got ${dec.sampleRate} Hz ch=${dec.channels}`)
          need(raw.byteLength <= 700 * 1024, `WAV exceeded 700 KB: ${raw.byteLength}`)
          need(dec.samples.length >= 3200 && dec.samples.length <= 320_000, `WAV duration out of 0.2..20 s bounds: ${dec.samples.length}`)

          curInFlight++
          if (curInFlight > maxInFlight) maxInFlight = curInFlight
          requests.push({ take, n, early, lang, project, room, bytes: raw.byteLength, samples: dec.samples.length, at: Date.now() })
          try {
            if (!early && outOfOrderMode && n === 0 && n0Gate) {
              // Hold piece 0 until piece 1 finishes (up to 9 s) so piece 0 & 1 overlap and arrive out of order!
              await Promise.race([n0Gate, Bun.sleep(9_000)])
            } else if (!early && outOfOrderMode && n === 1) {
              await Bun.sleep(80)
              outOfOrderOccurred = true
              finishedOrder.push(n)
              releaseN0?.()
              return Response.json(
                { text: `Piece ${n}.`, lang: "pt" },
                { headers: headers("application/json; charset=utf-8") },
              )
            } else {
              await Bun.sleep(delayMs)
            }
            if (!early) finishedOrder.push(n)
            return Response.json(
              { text: early ? `Draft ${n}` : `Piece ${n}.`, lang: n % 2 === 0 ? "en" : "pt" },
              { headers: headers("application/json; charset=utf-8") },
            )
          } finally {
            curInFlight--
          }
        }
        return new Response("Not found", { status: 404, headers: headers("text/plain") })
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ hello: "test", docs: {}, speech: true }))
        },
        message() {},
      },
    })

    const baseUrl = `http://127.0.0.1:${httpPort}/`

    const checkNoLeaks = async (cdp: CDP, label: string) => {
      await Bun.sleep(150)
      const leaks = await cdp.eval<{
        liveTracks: number
        openContexts: number
        netConnects: number
        intervals: number
        timeouts: number
        cspErrors: string[]
      }>(`(() => {
        const a = window.__voiceAudit;
        return {
          liveTracks: a.tracks.filter(t => t.readyState === "live").length,
          openContexts: a.contexts.filter(c => c.state !== "closed").length,
          netConnects: a.connects - a.disconnects,
          // One belongs to the page: it asks whether the connection still lives.
          intervals: a.intervals.size - 1,
          timeouts: a.timeouts.size,
          cspErrors: a.cspErrors,
        };
      })()`)
      need(leaks.cspErrors.length === 0, `${label}: CSP violations: ${JSON.stringify(leaks.cspErrors)}`)
      need(leaks.liveTracks === 0, `${label}: leaked ${leaks.liveTracks} live microphone track(s)`)
      need(leaks.openContexts === 0, `${label}: leaked ${leaks.openContexts} open AudioContext(s)`)
      need(leaks.netConnects === 0, `${label}: unbalanced AudioNode connect/disconnect (${leaks.netConnects})`)
      need(leaks.intervals === 0, `${label}: leaked ${leaks.intervals} active setInterval(s)`)
      need(leaks.timeouts === 0, `${label}: leaked ${leaks.timeouts} active setTimeout(s)`)
    }

    const waitHarness = async (cdp: CDP) => {
      for (let i = 0; i < 60; i++) {
        const ok = await cdp.eval<boolean>(`Boolean(window.__voice && window.__voice.start)`)
        if (ok) return
        await Bun.sleep(50)
      }
      throw new Error("Harness did not load")
    }

    // =========================================================================
    // RUN 1: Speech with pauses, max-2 concurrency, out-of-order answers, reload recovery
    // =========================================================================
    chrome1 = await launchChrome(chromeBin, speechWavPath, join(tmp, "profile-1"))
    const cdp1 = chrome1.cdp
    const pageErrors1: string[] = []
    await cdp1.send("Page.enable")
    await cdp1.send("Runtime.enable")
    cdp1.on("Runtime.exceptionThrown", p => pageErrors1.push(p.exceptionDetails?.text ?? "exception"))
    await cdp1.send("Page.addScriptToEvaluateOnNewDocument", { source: AUDIT_INIT_SCRIPT })
    await cdp1.send("Page.navigate", { url: baseUrl })
    await waitHarness(cdp1)

    // --- 1A. Pause cuts, max 2 concurrent /voice, out-of-order answers stay in speaking order ---
    await cdp1.eval(`(async () => {
      window.__levels = [];
      window.__offLevel = window.__voice.level(l => window.__levels.push(l));
      await window.__voice.start({ field: "chat:p1", person: "owner", target: { project: "p1" } });
    })()`)

    // Let Chromium's fake mic play through 3 utterances + pauses (~7.2 s)
    for (let i = 0; i < 300; i++) {
      if (await cdp1.eval<boolean>(`(window.__voice.waiting("owner").find(x => x.field === "chat:p1")?.parts.length ?? 0) >= 2`)) break
      await Bun.sleep(100)
    }

    await cdp1.eval(`(() => {
      window.__voice.stop();
      window.__offLevel();
    })()`)

    // Wait for state === "done"
    let done1: any
    for (let i = 0; i < 60; i++) {
      done1 = await cdp1.eval(`(() => {
        const list = window.__voice.waiting("owner");
        const v = list.find(x => x.field === "chat:p1");
        if (!v) return null;
        return {
          id: v.id,
          state: v.state,
          whole: !!v.whole,
          parts: v.parts,
          hasRecording: v.recording instanceof Blob && v.recording.size > 0,
          recordingSize: v.recording ? v.recording.size : 0,
          name: v.name,
          why: v.why,
          levelPeak: Math.max(0, ...window.__levels),
          levelLast: window.__levels[window.__levels.length - 1] ?? -1,
        };
      })()`)
      if (done1?.state === "done") break
      await Bun.sleep(100)
    }

    need(done1?.state === "done", `Run 1A did not reach done: ${JSON.stringify(done1)}`)
    need(!done1.whole, "Run 1A unexpectedly fell back to whole: true (AudioWorklet should work in Chromium)")
    const realReqs1 = requests.filter(r => !r.early)
    const run1MaxInFlight = maxInFlight
    const run1FinishedOrder = [...finishedOrder]
    need(realReqs1.length >= 2, `Expected >= 2 pause-cut pieces sent to /voice, got ${realReqs1.length}`)
    need(run1MaxInFlight >= 2 && run1MaxInFlight <= 2, `Expected concurrency peak of 2, got ${run1MaxInFlight}`)
    need(outOfOrderOccurred && run1FinishedOrder[0] === 1 && run1FinishedOrder.includes(0), `Expected out-of-order server completion (1 before 0), got ${JSON.stringify(run1FinishedOrder)}`)
    need(done1.parts.length >= 2, `Expected >= 2 parts in Voice, got ${JSON.stringify(done1.parts)}`)
    // Verify strict speaking order (Piece 0., Piece 1., ...) even though piece 1 finished before piece 0!
    for (let i = 0; i < done1.parts.length; i++) {
      need(
        done1.parts[i].text === `Piece ${i}.` && done1.parts[i].firm === true,
        `Out-of-order text detected at index ${i}: ${JSON.stringify(done1.parts)}`,
      )
    }
    need(done1.hasRecording && done1.recordingSize > 0, "Recording Blob missing after Stop")
    need(done1.levelPeak > 0.1 && done1.levelLast === 0, `Level meter unexpected: peak=${done1.levelPeak} last=${done1.levelLast}`)

    // Mark taken and check zero leaked resources!
    await cdp1.eval(`window.__voice.taken(${JSON.stringify(done1.id)})`)
    await checkNoLeaks(cdp1, "Run 1A after taken()")

    // --- 1B. Reload mid-recording loses at most 1 s and text still comes ---
    resetServerTracking(false)
    const startedReloadAt = Date.now()
    await cdp1.eval(`window.__voice.start({ field: "chat:reload", person: "owner", target: { project: "p1" } })`)
    await Bun.sleep(3_200)
    const recordedSecBeforeReload = (Date.now() - startedReloadAt) / 1000

    // Reload the page WITHOUT calling stop()!
    const loadDone = new Promise<void>(resolve => {
      const off = cdp1.on("Page.loadEventFired", () => { off(); resolve() })
    })
    await cdp1.send("Page.reload")
    await loadDone
    await waitHarness(cdp1)

    // Verify another signed-in person never sees owner's unfinished take
    const otherTakes = await cdp1.eval<number>(`(async () => {
      window.__voice.waiting("other-person");
      await new Promise(r => setTimeout(r, 250));
      return window.__voice.waiting("other-person").length;
    })()`)
    need(otherTakes === 0, `Other person saw ${otherTakes} take(s) belonging to owner`)

    // Trigger resume for "owner" and wait until state === "done"
    await cdp1.eval(`window.__voice.waiting("owner")`)
    let resumed: any
    for (let i = 0; i < 80; i++) {
      resumed = await cdp1.eval(`(() => {
        const list = window.__voice.waiting("owner");
        const v = list.find(x => x.field === "chat:reload");
        if (!v) return null;
        return {
          id: v.id,
          state: v.state,
          resumed: !!v.resumed,
          seconds: v.seconds,
          parts: v.parts,
          hasRecording: v.recording instanceof Blob && v.recording.size > 0,
          recordingType: v.recording ? v.recording.type : "",
          recordingSize: v.recording ? v.recording.size : 0,
          name: v.name,
        };
      })()`)
      if (resumed?.state === "done") break
      await Bun.sleep(100)
    }

    need(resumed?.state === "done", `Reload recovery did not reach done: ${JSON.stringify(resumed)}`)
    need(resumed.resumed === true, "Recovered take must have resumed: true")
    need(resumed.parts.length >= 1 && resumed.parts[0].text.startsWith("Piece "), `Recovered take missing text: ${JSON.stringify(resumed.parts)}`)
    need(resumed.hasRecording && resumed.recordingType === "audio/wav", `Cut-off take should recover WAV recording: ${JSON.stringify(resumed)}`)
    const recoveredAudioSec = (resumed.recordingSize - 44) / (16_000 * 2)
    const lostSec = recordedSecBeforeReload - recoveredAudioSec
    need(
      lostSec <= 1.15 && recoveredAudioSec >= 1.8,
      `Reload lost too much audio: recorded=${recordedSecBeforeReload.toFixed(2)}s recovered=${recoveredAudioSec.toFixed(2)}s lost=${lostSec.toFixed(2)}s`,
    )

    // Remove via taken(id) and confirm reload does NOT bring it back
    await cdp1.eval(`window.__voice.taken(${JSON.stringify(resumed.id)})`)
    await checkNoLeaks(cdp1, "Run 1B after reload recovery + taken()")
    await Bun.sleep(150)

    const loadDone2 = new Promise<void>(resolve => {
      const off = cdp1.on("Page.loadEventFired", () => { off(); resolve() })
    })
    await cdp1.send("Page.reload")
    await loadDone2
    await waitHarness(cdp1)
    const afterTakenCount = await cdp1.eval<number>(`(async () => {
      window.__voice.waiting("owner");
      await new Promise(r => setTimeout(r, 250));
      return window.__voice.waiting("owner").length;
    })()`)
    need(afterTakenCount === 0, `Take returned after taken(id) + reload: count=${afterTakenCount}`)
    need(pageErrors1.length === 0, `Page errors in Run 1: ${JSON.stringify(pageErrors1)}`)

    // =========================================================================
    // RUN 2: Silence and steady noise send NOTHING to /voice
    // =========================================================================
    resetServerTracking(false)
    chrome2 = await launchChrome(chromeBin, noiseWavPath, join(tmp, "profile-2"))
    const cdp2 = chrome2.cdp
    const pageErrors2: string[] = []
    await cdp2.send("Page.enable")
    await cdp2.send("Runtime.enable")
    cdp2.on("Runtime.exceptionThrown", p => pageErrors2.push(p.exceptionDetails?.text ?? "exception"))
    await cdp2.send("Page.addScriptToEvaluateOnNewDocument", { source: AUDIT_INIT_SCRIPT })
    await cdp2.send("Page.navigate", { url: baseUrl })
    await waitHarness(cdp2)

    await cdp2.eval(`window.__voice.start({ field: "chat:noise", person: "owner", target: { project: "p1" } })`)
    // Record 6.2 s across both silence (3.2 s) and steady noise (3.0 s)
    await Bun.sleep(6_200)

    const quietCheck = await cdp2.eval<{ quiet: boolean; why?: string; state: string; whole: boolean; seconds: number; parts: number; reqs: number }>(`(() => {
      const v = window.__voice.waiting("owner").find(x => x.field === "chat:noise");
      return { quiet: !!v?.quiet, why: v?.why, state: v?.state ?? "missing", whole: !!v?.whole, seconds: v?.seconds ?? -1, parts: v?.parts?.length ?? 0, reqs: 0 };
    })()`)
    quietCheck.reqs = requests.length
    need(quietCheck.state === "on" && quietCheck.quiet === true && !!quietCheck.why, `Expected quiet: true after 5 s of silence/noise, got ${JSON.stringify(quietCheck)}`)

    await cdp2.eval(`window.__voice.stop()`)
    let done2: any
    for (let i = 0; i < 40; i++) {
      done2 = await cdp2.eval(`(() => {
        const v = window.__voice.waiting("owner").find(x => x.field === "chat:noise");
        return v ? { id: v.id, state: v.state, parts: v.parts } : null;
      })()`)
      if (done2?.state === "done") break
      await Bun.sleep(50)
    }
    need(done2?.state === "done", `Run 2 did not finish cleanly: ${JSON.stringify(done2)}`)
    need(requests.length === 0, `Silence and steady noise must send 0 /voice requests, got ${requests.length}`)
    need(done2.parts.length === 0, `Silence and steady noise must produce 0 parts, got ${JSON.stringify(done2.parts)}`)

    await cdp2.eval(`window.__voice.taken(${JSON.stringify(done2.id)})`)
    await checkNoLeaks(cdp2, "Run 2 after silence/noise + taken()")
    need(pageErrors2.length === 0, `Page errors in Run 2: ${JSON.stringify(pageErrors2)}`)

    // =========================================================================
    // RUN 3: what a sentence of ~10 s and three minutes of speech cost, and when words appear
    // =========================================================================
    resetServerTracking(false)
    delayMs = 400 // the real proxy answered in 0.33 to 0.54 s
    const sentence = [makeSpeech48(3.8, 0.24, 150), makeSilence48(0.6), makeSpeech48(3.4, 0.24, 175), makeSilence48(0.6), makeSpeech48(1.8, 0.24, 160)]
    const longAudio: Float32Array[] = [makeSilence48(0.4)]
    const cycle: [number, number][] = [[2.2, 0.6], [3.0, 0.7], [1.6, 0.9], [4.0, 0.6], [1.2, 0.8], [2.6, 1.0]]
    let spoken = 0
    let total = 0.4
    for (let i = 0; total < 180; i++) {
      const [say, pause] = cycle[i % cycle.length]!
      longAudio.push(makeSpeech48(say, 0.24, 145 + (i % 5) * 10), makeSilence48(pause))
      spoken += say
      total += say + pause
    }
    const measure = async (name: string, parts: Float32Array[], seconds: number) => {
      const wav = join(tmp, `${name}.wav`)
      writeFileSync(wav, encodeWav(concatF32(...parts, makeSilence48(8)), 48_000))
      const ch = await launchChrome(chromeBin, `${wav}%noloop`, join(tmp, `profile-${name}`))
      try {
        const cdp = ch.cdp
        await cdp.send("Page.enable")
        await cdp.send("Runtime.enable")
        await cdp.send("Page.navigate", { url: baseUrl })
        await waitHarness(cdp)
        const field = `chat:${name}`
        const get = `window.__voice.waiting("owner").find(x => x.field === ${JSON.stringify(field)})`
        await cdp.eval(`(async () => {
          await window.__voice.start({ field: ${JSON.stringify(field)}, person: "owner", target: { project: "p1" } });
          const began = performance.now();
          const look = setInterval(() => {
            if ((${get})?.parts.length) { window.__firstWords = performance.now() - began; clearInterval(look); }
          }, 50);
        })()`)
        const until = async (what: string, js: string, ms: number) => {
          for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await cdp.eval<boolean>(js)) return
          throw new Error(`Timed out: ${what}`)
        }
        await until(`${name} recorded`, `((${get})?.seconds ?? 0) >= ${Math.ceil(seconds)}`, (seconds + 30) * 1000)
        const stoppedAt = Date.now()
        await cdp.eval(`window.__voice.stop()`)
        await until(`${name} done`, `(${get})?.state === "done"`, 20_000)
        const doneMs = Date.now() - stoppedAt
        // The sound starts 0.4 s into the file.
        const firstWordsS = (await cdp.eval<number>(`window.__firstWords`)) / 1000 - 0.4
        const take = await cdp.eval<string>(`(${get}).id`)
        const mine = requests.filter(r => r.take === take)
        return { requests: mine.length, previews: mine.filter(r => r.early).length, firstWordsS: Number(firstWordsS.toFixed(1)), doneMs }
      } finally {
        ch.cdp.close()
        ch.proc.kill()
      }
    }
    const [ten, three] = await Promise.all([
      measure("ten", [makeSilence48(0.4), ...sentence], 11),
      measure("three-minutes", longAudio, total),
    ])
    console.log(`requests: 10 s sentence ${JSON.stringify(ten)}; ${total.toFixed(0)} s with ${spoken.toFixed(0)} s of speech ${JSON.stringify(three)}`)
    need(ten.requests <= 3, `A sentence of 10 s may cost at most 3 requests, cost ${ten.requests}`)
    need(three.requests <= Math.floor(spoken / 6), `Three minutes may cost at most one request per 6 s of speech (${Math.floor(spoken / 6)}), cost ${three.requests}`)
    for (const m of [ten, three]) {
      need(m.previews <= 1, `At most one preview, got ${m.previews}`)
      need(m.firstWordsS <= 4.5, `First words after ${m.firstWordsS} s`)
      need(m.doneMs <= 1_500, `Finished text ${m.doneMs} ms after Stop`)
    }

    console.log(
      `voice-engine-page passed: pieces=${realReqs1.length} maxInFlight=${run1MaxInFlight} ` +
      `serverOrder=${JSON.stringify(run1FinishedOrder)} ` +
      `reloadRecovered=${recoveredAudioSec.toFixed(2)}s/${recordedSecBeforeReload.toFixed(2)}s ` +
      `noiseSent=0 leaks=0`,
    )
  } finally {
    chrome1?.cdp.close()
    chrome2?.cdp.close()
    try { chrome1?.proc.kill() } catch {}
    try { chrome2?.proc.kill() } catch {}
    server?.stop(true)
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

await main()
