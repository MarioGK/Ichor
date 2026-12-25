/**
 * Voice-to-text benchmark runner for Ichor.
 *
 * Modes:
 *   --mode before   Starts src/main.ts of --app with an empty ICHOR_HOME, ICHOR_EMPTY=1, and SPEECH_FILE,
 *                   signs in via /open/<key>, creates a workspace, uploads each whole WAV file to POST /media
 *                   one request at a time, and scores accuracy + end-of-speech latency.
 *   --mode after    Starts src/main.ts with empty ICHOR_HOME, ICHOR_EMPTY=1 (no ICHOR_DEV), ICHOR_SERVERS=gamma,
 *                   workspaces Vesper + Sable, and SPEECH_FILE (via a local counting/gating wrapper enforcing
 *                   <= 2 concurrent requests to the real proxy). Plays each WAV file through the real page in
 *                   Chromium via --use-file-for-fake-audio-capture=<wav>%noloop (long 3-min recordings beside
 *                   short ones), measuring live first-word time, Stop-to-last-firm-word time, Stop-to-tidied
 *                   time, raw ("As I said it") vs tidied accuracy, fillers, made-up words, and proxy requests.
 *
 * Usage:
 *   bun deploy/voice/bench.ts --mode after --dir /tmp/ichor-voice-set --fake-proxy --out /tmp/fake-after.json
 *   bun deploy/voice/bench.ts --mode after --dir /tmp/ichor-voice-set --runs 1 --out deploy/voice/after.json
 *
 * Safety:
 *   - Never prints, copies, or writes the speech proxy address or token.
 *   - Enforces at most 2 concurrent requests to the real proxy across all lanes.
 *   - Refuses more than 2 runs against the real proxy (when not using --fake-proxy or --cache-proxy).
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, userInfo } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import {
  aggregateScores,
  scoreRecording,
  type AggregateScore,
  type Recording,
  type RecordingScore,
  type VoiceSet,
} from "./score.ts"

export type BenchMode = "before" | "after"

export type SampleResult = {
  id: string
  language: Recording["language"]
  silenceOrNoise: boolean
  audioDurationMs: number
  /** Offset in ms from WAV start to first spoken audio frame (null for silence/noise). */
  firstSpeechOffsetMs?: number | null
  /** Milliseconds from first spoken word until the first word appeared on the page (after mode). */
  firstWordFromSpeechMs?: number | null
  /** Milliseconds from end of speaking (Stop) until the first word appeared (<= 0 when words appear while speaking). */
  firstWordMs: number | null
  /** Milliseconds from Stop until the last firm word settled (after mode). */
  lastFirmWordMs?: number | null
  /** Milliseconds from Stop until deterministic rules text settled in the composer (after mode). */
  rulesTidiedMs?: number | null
  /** Milliseconds from end of speaking (Stop) until the final tidied text settled. */
  lastWordMs: number
  /** Total HTTP or end-to-end settle time after Stop in ms. */
  responseMs: number
  /** Whether /voice/right settled via "model", "rules", or "none" (silence/empty). */
  tidiedBy?: "model" | "rules" | "none"
  /** Exact number of requests sent to the upstream STT proxy for this recording. */
  proxyRequests?: number
  /** Confirmed that the server stored the uploaded audio recording. */
  stored: boolean
  /** Error string if transcription failed to return text. */
  error?: string
  /** Final text produced (tidied text in 'after', single transcript in 'before'). */
  text: string
  /** Optional "As I said it" raw transcript when distinct from `text` (populated by 'after'). */
  rawText?: string
  scores: RecordingScore
}

export type TimingSummary = {
  medianFirstWordMs: number | null
  meanFirstWordMs: number | null
  medianFirstWordFromSpeechMs?: number | null
  meanFirstWordFromSpeechMs?: number | null
  medianLastFirmWordMs?: number | null
  meanLastFirmWordMs?: number | null
  maxLastFirmWordMs?: number | null
  medianRulesTidiedMs?: number | null
  medianLastWordMs: number
  meanLastWordMs: number
  maxLastWordMs: number
  totalProxyRequests?: number
  maxProxyInFlight?: number
}

export type RunResult = {
  run: number
  startedAt: string
  durationMs: number
  summary: {
    wanted: AggregateScore
    literal: AggregateScore
    timing: TimingSummary
  }
  samples: SampleResult[]
}

export type BenchReport = {
  mode: BenchMode
  generatedAt: string
  appCommit: string
  proxy: "real" | "fake" | "cached"
  modelUsed?: boolean
  audio: {
    engine?: string
    voices?: Record<string, string>
    ichorCheck?: string
    sampleRate: number
    channels: number
    bitsPerSample: number
  }
  caveats: string[]
  runs: RunResult[]
  overall: {
    runs: number
    wanted: AggregateScore
    literal: AggregateScore
    timing: TimingSummary
  }
}

type ProxyController = {
  speechFileForLane: (laneId: string, homeDir: string) => string
  setLaneRec: (laneId: string, recId: string) => void
  getRecCount: (recId: string) => number
  resetRecCount: (recId: string) => void
  getMaxInFlight: () => number
  resetMaxInFlight: () => void
  stop: () => void
}

type RunContext = {
  appDir: string
  audioDir: string
  set: VoiceSet
  recordings: Recording[]
  speechFile: string
  proxyCtrl: ProxyController
  sequential: boolean
  fakeProxy: boolean
  useModel: boolean
  chromeBin?: string
}

// --- CLI parsing ---

function parseArgs(argv: string[]) {
  let mode: BenchMode = "before"
  let appDir = resolve(import.meta.dir, "..", "..")
  let audioDir = "/tmp/ichor-voice-set"
  let setPath = join(import.meta.dir, "set.json")
  let outPath: string | undefined
  let mdPath: string | undefined
  let speechFile = process.env.SPEECH_FILE || join(homedir(), ".config/ichor/speech.json")
  let fakeProxy = false
  let cacheProxyDir: string | undefined
  let sequential = false
  let runs = 1
  let only: Set<string> | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]!
    }
    if (a === "--mode") {
      const m = next()
      if (m !== "before" && m !== "after") throw new Error(`--mode must be "before" or "after", got "${m}"`)
      mode = m
    } else if (a === "--app") appDir = resolve(next())
    else if (a === "--dir") audioDir = resolve(next())
    else if (a === "--set") setPath = resolve(next())
    else if (a === "--out") outPath = resolve(next())
    else if (a === "--md") mdPath = resolve(next())
    else if (a === "--speech") speechFile = resolve(next())
    else if (a === "--fake-proxy") fakeProxy = true
    else if (a === "--cache-proxy") cacheProxyDir = resolve(next())
    else if (a === "--sequential") sequential = true
    else if (a === "--runs") {
      const n = Number(next())
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --runs: ${n}`)
      runs = n
    } else if (a === "--only") {
      only = new Set(next().split(",").map(s => s.trim()).filter(Boolean))
    } else if (a === "-h" || a === "--help") {
      console.log("Usage: bun deploy/voice/bench.ts --mode before|after [--app <dir>] [--dir /tmp/ichor-voice-set] [--set deploy/voice/set.json] [--speech <path> | --fake-proxy] [--cache-proxy <outside-dir>] [--sequential] [--runs 1|2] [--out <file.json>] [--md <file.md>] [--only id1,id2]")
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }

  if (cacheProxyDir) {
    const rel = relative(appDir, cacheProxyDir)
    if (!rel.startsWith("..") && !rel.startsWith("/")) {
      throw new Error("Refusing --cache-proxy inside the repository; pick a folder under /tmp.")
    }
  }
  if (!fakeProxy && !cacheProxyDir && runs > 2) {
    throw new Error("Refusing more than 2 runs against the real shared STT proxy.")
  }
  return { mode, appDir, audioDir, setPath, outPath, mdPath, speechFile, fakeProxy, cacheProxyDir, sequential, runs, only }
}

// --- WAV & timing helpers ---

function wavInfo(buf: Uint8Array): { durationMs: number; firstSpeechOffsetMs: number | null } {
  if (buf.byteLength < 44) return { durationMs: 0, firstSpeechOffsetMs: null }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const sampleRate = view.getUint32(24, true)
  const channels = view.getUint16(22, true)
  const bits = view.getUint16(34, true)
  const byteRate = sampleRate * channels * (bits / 8)
  if (!byteRate) return { durationMs: 0, firstSpeechOffsetMs: null }

  let pos = 12
  let dataStart = 44
  let dataSize = buf.byteLength - 44
  while (pos + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf[pos]!, buf[pos + 1]!, buf[pos + 2]!, buf[pos + 3]!)
    const size = view.getUint32(pos + 4, true)
    if (id === "data") {
      dataStart = pos + 8
      dataSize = Math.min(size, buf.byteLength - dataStart)
      break
    }
    pos += 8 + size + (size & 1)
  }

  const durationMs = Math.round((dataSize / byteRate) * 1000)

  // Find first 20 ms frame clearly above silence/background floor (for first-spoken-word timing).
  let firstSpeechOffsetMs: number | null = null
  if (bits === 16 && channels === 1) {
    const frameSamples = Math.max(1, Math.round(sampleRate * 0.02))
    const totalSamples = Math.floor(dataSize / 2)
    // Estimate initial 120 ms floor (6 frames) so noisy recordings detect speech onset above noise.
    const floorFrames = Math.min(6, Math.floor(totalSamples / frameSamples))
    let floorSum = 0
    for (let f = 0; f < floorFrames; f++) {
      let sq = 0
      for (let i = 0; i < frameSamples; i++) {
        const s = view.getInt16(dataStart + (f * frameSamples + i) * 2, true) / 32768
        sq += s * s
      }
      floorSum += Math.sqrt(sq / frameSamples)
    }
    const noiseFloor = floorFrames > 0 ? floorSum / floorFrames : 0
    const threshold = Math.max(0.02, noiseFloor * 2.5)

    for (let start = 0; start + frameSamples <= totalSamples; start += frameSamples) {
      let sq = 0
      for (let i = 0; i < frameSamples; i++) {
        const s = view.getInt16(dataStart + (start + i) * 2, true) / 32768
        sq += s * s
      }
      if (Math.sqrt(sq / frameSamples) >= threshold) {
        firstSpeechOffsetMs = Math.round((start / sampleRate) * 1000)
        break
      }
    }
  }
  return { durationMs, firstSpeechOffsetMs }
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

function mean(values: number[]): number {
  return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0
}

function summarizeTiming(samples: readonly SampleResult[], maxProxyInFlight?: number): TimingSummary {
  const firsts = samples.map(s => s.firstWordMs).filter((v): v is number => v !== null)
  const firstFromSpeech = samples.map(s => s.firstWordFromSpeechMs).filter((v): v is number => typeof v === "number")
  const lastFirms = samples.map(s => s.lastFirmWordMs).filter((v): v is number => typeof v === "number")
  const rulesMs = samples.map(s => s.rulesTidiedMs).filter((v): v is number => typeof v === "number")
  const lasts = samples.map(s => s.lastWordMs)
  const reqCounts = samples.map(s => s.proxyRequests).filter((v): v is number => typeof v === "number")

  return {
    medianFirstWordMs: firsts.length ? median(firsts) : null,
    meanFirstWordMs: firsts.length ? mean(firsts) : null,
    ...(firstFromSpeech.length ? {
      medianFirstWordFromSpeechMs: median(firstFromSpeech),
      meanFirstWordFromSpeechMs: mean(firstFromSpeech),
    } : {}),
    ...(lastFirms.length ? {
      medianLastFirmWordMs: median(lastFirms),
      meanLastFirmWordMs: mean(lastFirms),
      maxLastFirmWordMs: Math.max(...lastFirms),
    } : {}),
    ...(rulesMs.length ? { medianRulesTidiedMs: median(rulesMs) } : {}),
    medianLastWordMs: median(lasts),
    meanLastWordMs: mean(lasts),
    maxLastWordMs: lasts.length ? Math.max(...lasts) : 0,
    ...(reqCounts.length ? { totalProxyRequests: reqCounts.reduce((a, b) => a + b, 0) } : {}),
    ...(maxProxyInFlight !== undefined ? { maxProxyInFlight } : {}),
  }
}

function gitCommit(dir: string): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  return r.exitCode === 0 ? r.stdout.toString().trim() : "unknown"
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
  for (const h of homes) {
    const base = join(h, ".cache", "ms-playwright")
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

// --- Local counting / gating proxy (wrapping real or fake STT) ---

/**
 * Local made-up OpenAI-compatible STT proxy for dry-run verification without touching the real proxy.
 * Supports both whole-file ('before') and piece-by-piece ('after') modes.
 */
function startFakeProxy(recordings: readonly Recording[]): ProxyController {
  const byId = new Map(recordings.map(r => [r.id, r]))
  const byFile = new Map(recordings.map(r => [`${r.id}.wav`, r]))
  const token = "fake-local-bench-token"
  const laneRec = new Map<string, string>()
  const counts = new Map<string, number>()
  let inFlight = 0
  let maxInFlight = 0

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const path = new URL(r.url).pathname
      if (r.method !== "POST" || !path.endsWith("/audio/transcriptions")) return new Response("Not found", { status: 404 })
      if (r.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 })

      const laneMatch = /^\/lane\/([^/]+)\//.exec(path)
      const laneId = laneMatch?.[1] ?? "default"
      const recId = laneRec.get(laneId)
      if (recId) counts.set(recId, (counts.get(recId) ?? 0) + 1)

      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      try {
        const form = await r.formData()
        const file = form.get("file")
        const name = file instanceof File ? file.name : ""
        const pieceMatch = /^piece-(\d+)\.wav$/.exec(name)
        const rec = recId ? byId.get(recId) : byFile.get(name)
        await Bun.sleep(25)
        if (!rec) return Response.json({ text: "", language: "english", segments: [] })
        if (rec.silenceOrNoise) {
          return Response.json({
            text: "Thank you.",
            language: "english",
            segments: [{ text: "Thank you.", no_speech_prob: 0.72, avg_logprob: -0.9, compression_ratio: 1.0 }],
          })
        }

        const mangle = (s: string) => s.replace(/\bIchor\b/g, "itcher").replace(/\bTerraScale\b/g, "terascale")
        if (pieceMatch) {
          const pieceIdx = Number(pieceMatch[1])
          const speechSegs = rec.segments.filter(s => s.voice !== "silence" && s.text.trim())
          const seg = speechSegs[pieceIdx]
          if (!seg) return Response.json({ text: "", language: rec.language === "pt" ? "portuguese" : "english", segments: [] })
          const text = mangle(seg.text)
          const lang = seg.voice === "pt" ? "portuguese" : "english"
          return Response.json({
            text,
            language: lang,
            segments: [{ text, no_speech_prob: 0.03, avg_logprob: -0.2, compression_ratio: 1.1 }],
          })
        }

        const text = mangle(rec.literal)
        return Response.json({ text })
      } finally {
        inFlight--
      }
    },
  })

  return {
    speechFileForLane(laneId: string, homeDir: string) {
      const p = join(homeDir, `fake-speech-${laneId}.json`)
      writeFileSync(p, JSON.stringify({ url: `http://127.0.0.1:${server.port}/lane/${encodeURIComponent(laneId)}/v1`, token, model: "whisper-large-v3-turbo" }), { mode: 0o600 })
      return p
    },
    setLaneRec(laneId: string, recId: string) { laneRec.set(laneId, recId) },
    getRecCount(recId: string) { return counts.get(recId) ?? 0 },
    resetRecCount(recId: string) { counts.set(recId, 0) },
    getMaxInFlight() { return maxInFlight },
    resetMaxInFlight() { maxInFlight = 0 },
    stop() { server.stop(true) },
  }
}

/**
 * Thin local counting/gating reverse proxy around the real speech.json proxy.
 * - Never prints, logs, copies, or persists the real proxy URL or token.
 * - Hard-caps upstream concurrency to at most 2 requests at a time across all lanes.
 * - Optionally caches upstream responses (audio/prompt hash -> JSON body) outside the repo when --cache-proxy is passed.
 */
function startRealForwardProxy(realSpeechFile: string, cacheDir?: string): ProxyController {
  const cfg = JSON.parse(readFileSync(realSpeechFile, "utf8")) as { url?: string; token?: string; model?: string }
  if (!cfg.url || !/^https?:\/\//.test(cfg.url)) {
    throw new Error("Invalid SPEECH_FILE configuration (missing valid url).")
  }
  const upstreamUrl = `${cfg.url.replace(/\/+$/, "")}/audio/transcriptions`
  const upstreamToken = typeof cfg.token === "string" ? cfg.token : ""
  const upstreamModel = typeof cfg.model === "string" ? cfg.model : "whisper-large-v3-turbo"
  const localToken = `bench-local-${createHash("sha256").update(`${process.pid}-${Date.now()}-${Math.random()}`).digest("hex").slice(0, 24)}`

  if (cacheDir) mkdirSync(cacheDir, { recursive: true })

  const laneRec = new Map<string, string>()
  const counts = new Map<string, number>()

  // Strict max-2 upstream semaphore
  const MAX_UPSTREAM = 2
  let upstreamActive = 0
  let maxUpstream = 0
  const waiters: (() => void)[] = []
  const acquire = async () => {
    if (upstreamActive < MAX_UPSTREAM) {
      upstreamActive++
      if (upstreamActive > maxUpstream) maxUpstream = upstreamActive
      return
    }
    await new Promise<void>(r => waiters.push(r))
    upstreamActive++
    if (upstreamActive > maxUpstream) maxUpstream = upstreamActive
  }
  const release = () => {
    upstreamActive = Math.max(0, upstreamActive - 1)
    const next = waiters.shift()
    if (next) next()
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const path = new URL(r.url).pathname
      if (r.method !== "POST" || !path.endsWith("/audio/transcriptions")) return new Response("Not found", { status: 404 })
      if (r.headers.get("authorization") !== `Bearer ${localToken}`) return new Response("Unauthorized", { status: 401 })

      const laneMatch = /^\/lane\/([^/]+)\//.exec(path)
      const laneId = laneMatch?.[1] ?? "default"
      const recId = laneRec.get(laneId)
      if (recId) counts.set(recId, (counts.get(recId) ?? 0) + 1)

      const form = await r.formData()
      const file = form.get("file")
      const fileBytes = file instanceof File ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0)
      const fileName = file instanceof File ? file.name : "audio.wav"
      const fileType = file instanceof File && file.type ? file.type : "audio/wav"

      const model = String(form.get("model") ?? upstreamModel)
      const prompt = form.get("prompt")
      const language = form.get("language")
      const responseFormat = form.get("response_format")
      const temperature = form.get("temperature")

      let cachePath: string | undefined
      if (cacheDir) {
        const h = createHash("sha256")
        h.update(model).update("\0")
        h.update(String(prompt ?? "")).update("\0")
        h.update(String(language ?? "")).update("\0")
        h.update(String(responseFormat ?? "")).update("\0")
        h.update(String(temperature ?? "")).update("\0")
        h.update(fileBytes)
        cachePath = join(cacheDir, `${h.digest("hex")}.json`)
        if (existsSync(cachePath)) {
          const cached = JSON.parse(readFileSync(cachePath, "utf8")) as { status: number; body: string; ct: string }
          return new Response(cached.body, { status: cached.status, headers: { "content-type": cached.ct } })
        }
      }

      await acquire()
      try {
        const outForm = new FormData()
        outForm.set("model", model)
        if (typeof responseFormat === "string") outForm.set("response_format", responseFormat)
        if (typeof temperature === "string") outForm.set("temperature", temperature)
        if (typeof prompt === "string") outForm.set("prompt", prompt)
        if (typeof language === "string") outForm.set("language", language)
        outForm.set("file", new File([fileBytes], fileName, { type: fileType }))

        const headers: Record<string, string> = upstreamToken ? { authorization: `Bearer ${upstreamToken}` } : {}
        const res = await fetch(upstreamUrl, { method: "POST", body: outForm, headers, redirect: "error", signal: r.signal })
        const bodyText = await res.text()
        const ct = res.headers.get("content-type") ?? "application/json"
        const outHeaders: Record<string, string> = { "content-type": ct }
        const retryAfter = res.headers.get("retry-after")
        if (retryAfter) outHeaders["retry-after"] = retryAfter
        if (res.status === 429) {
          console.warn(`  [proxy:${laneId}] upstream HTTP 429${retryAfter ? ` (retry-after=${retryAfter})` : ""}`)
        }

        if (cachePath && res.ok) {
          writeFileSync(cachePath, JSON.stringify({ status: res.status, body: bodyText, ct }))
        }
        return new Response(bodyText, { status: res.status, headers: outHeaders })
      } finally {
        release()
      }
    },
  })

  return {
    speechFileForLane(laneId: string, homeDir: string) {
      const p = join(homeDir, `proxy-${laneId}.json`)
      writeFileSync(p, JSON.stringify({ url: `http://127.0.0.1:${server.port}/lane/${encodeURIComponent(laneId)}/v1`, token: localToken, model: upstreamModel }), { mode: 0o600 })
      return p
    },
    setLaneRec(laneId: string, recId: string) { laneRec.set(laneId, recId) },
    getRecCount(recId: string) { return counts.get(recId) ?? 0 },
    resetRecCount(recId: string) { counts.set(recId, 0) },
    getMaxInFlight() { return maxUpstream },
    resetMaxInFlight() { maxUpstream = 0 },
    stop() { server.stop(true) },
  }
}

// --- Ichor server lifecycle & session setup ---

async function startIchor(appDir: string, speechFile: string, ichorHome: string, opts: { useModel: boolean }) {
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: ichorHome,
    ICHOR_HOME: ichorHome,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_PORT: String(port),
    ICHOR_ORIGIN: baseUrl,
    ICHOR_OWNER: "bench@example.invalid",
    ICHOR_EMPTY: "1",
    ICHOR_SERVERS: "gamma",
    SPEECH_FILE: speechFile,
  }
  if (opts.useModel && process.env.MODEL_URL && process.env.MODEL_KEY) {
    env.MODEL_URL = process.env.MODEL_URL
    env.MODEL_KEY = process.env.MODEL_KEY
  }

  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: appDir,
    stdout: "pipe",
    stderr: "pipe",
    env,
  })

  let stderrTail = ""
  const readStderr = (async () => {
    for await (const chunk of app.stderr as unknown as AsyncIterable<Uint8Array>) {
      stderrTail = (stderrTail + new TextDecoder().decode(chunk)).slice(-4000)
    }
  })()

  const healthEnd = Date.now() + 30_000
  while (true) {
    if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) break
    if (app.exitCode !== null) {
      await readStderr
      throw new Error(`Ichor exited early (code ${app.exitCode}): ${stderrTail}`)
    }
    if (Date.now() >= healthEnd) {
      app.kill()
      throw new Error(`Ichor did not become healthy in time. ${stderrTail}`)
    }
    await Bun.sleep(50)
  }

  const keyPath = join(ichorHome, "key")
  const key = readFileSync(keyPath, "utf8").trim()
  const openRes = await fetch(`${baseUrl}/open/${key}`, { redirect: "manual" })
  const cookie = openRes.headers.getSetCookie().find(c => c.startsWith("ichor="))?.split(";")[0] ?? ""
  if (!cookie) {
    app.kill()
    throw new Error("Could not open owner session via /open/<key>.")
  }

  const told: Record<string, unknown>[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: baseUrl } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data)) as Record<string, unknown>) }
  const until = async <T>(what: string, find: (m: Record<string, unknown>) => T): Promise<NonNullable<T>> => {
    for (const end = Date.now() + 5_000; Date.now() < end; await Bun.sleep(10)) {
      for (const m of told) {
        const hit = find(m)
        if (hit) return hit as NonNullable<T>
      }
    }
    throw new Error(what)
  }

  const hello = await until("Live socket did not greet.", m => ("docs" in m ? m : undefined))
  if (hello.speech !== true) {
    ws.close()
    app.kill()
    throw new Error("Ichor started with speech=false; check SPEECH_FILE.")
  }

  // Create Vesper (active workspace) and Sable (another God) alongside server gamma so Ichor's natural vocabulary matches set.json.
  ws.send(JSON.stringify({ order: "project", url: "https://example.invalid/voice-bench.git", name: "Vesper" }))
  const vesper = await until("Could not create Vesper workspace.", m =>
    m.kind === "project" && (m.doc as { name?: string })?.name === "Vesper" ? (m.doc as { id: string }) : undefined,
  )
  ws.send(JSON.stringify({ order: "project", url: "https://example.invalid/sable.git", name: "Sable" }))
  await until("Could not create Sable workspace.", m =>
    m.kind === "project" && (m.doc as { name?: string })?.name === "Sable" ? (m.doc as { id: string }) : undefined,
  )
  ws.close()

  return {
    port,
    baseUrl,
    key,
    cookie,
    projectId: vesper.id,
    stop: async () => {
      app.kill()
      await app.exited
      await readStderr
    },
  }
}

// --- Minimal CDP client for real-page Chromium playback ---

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()

  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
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

  async waitFor(what: string, expression: string, timeoutMs = 20_000): Promise<any> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const v = await this.eval(expression)
      if (v) return v
      await Bun.sleep(50)
    }
    const diag = await this.eval(`(() => ({
      state: document.querySelector(".say .dictation")?.getAttribute("data-state"),
      val: (document.querySelector(".say textarea")?.value || "").slice(0, 120),
      live: (document.querySelector(".say .voice-live")?.textContent || "").slice(0, 120),
      status: document.querySelector(".say .voice-status")?.textContent || "",
      tray: document.querySelectorAll(".tray li").length,
      bench: window.__bench,
    }))()`).catch(() => null)
    throw new Error(`Timed out waiting for: ${what}\nDiag: ${JSON.stringify(diag)}`)
  }

  close() { this.ws.close() }
}

const BENCH_OBSERVER_SCRIPT = `(() => {
  const b = {
    recOnAt: null,
    firstWordAt: null,
    stopAt: null,
    voiceDoneAt: null,
    rulesAppliedAt: null,
    tidiedAt: null,
    tidiedBy: "none",
    rightStarted: false,
    rightDone: false,
    wordsLoaded: false,
    voicePosts: 0,
    cspErrors: [],
    pageErrors: [],
  };
  window.__bench = b;

  window.addEventListener("securitypolicyviolation", ev => {
    b.cspErrors.push(ev.violatedDirective + ": " + ev.blockedURI);
  });
  window.addEventListener("error", ev => {
    b.pageErrors.push(String(ev.message || ev.error || "error"));
  });
  window.addEventListener("unhandledrejection", ev => {
    b.pageErrors.push(String(ev.reason || "rejection"));
  });

  const origFetch = window.fetch.bind(window);
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/voice/right")) b.rightStarted = true;
    else if (/\\/voice(?:\\?|$)/.test(url) && (init?.method === "POST" || (input instanceof Request && input.method === "POST"))) {
      b.voicePosts++;
    }
    const res = await origFetch(input, init);
    if (url.includes("/voice/words") && res.ok) b.wordsLoaded = true;
    if (url.includes("/voice/right")) {
      try {
        const clone = res.clone();
        const data = await clone.json();
        if (data && (data.by === "model" || data.by === "rules")) b.tidiedBy = data.by;
      } catch {}
      // Let React flush the microtask + state update cleanly.
      setTimeout(() => {
        b.rightDone = true;
        b.tidiedAt = performance.now();
      }, 0);
    }
    return res;
  };

  function sample() {
    const now = performance.now();
    const d = document.querySelector(".say .dictation");
    const st = d ? d.getAttribute("data-state") : null;
    if (st === "on" && b.recOnAt === null) b.recOnAt = now;
    if (b.recOnAt !== null && b.firstWordAt === null) {
      const live = document.querySelector(".say .voice-live")?.textContent?.trim() || "";
      const ta = document.querySelector(".say textarea")?.value?.trim() || "";
      if (live || ta) b.firstWordAt = now;
    }
    if (b.stopAt !== null && (st === "done" || st === "idle") && b.voiceDoneAt === null) {
      b.voiceDoneAt = now;
      b.rulesAppliedAt = now;
    }
  }

  setInterval(sample, 15);
})();`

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
    `--use-file-for-fake-audio-capture=${wavPath}%noloop`,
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
  if (!wsUrl) {
    proc.kill()
    throw new Error("Chromium did not expose a CDP page target in time")
  }
  const cdp = new CDP(wsUrl)
  await cdp.ready()
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: BENCH_OBSERVER_SCRIPT })
  return { proc, cdp }
}

// --- Mode runners ---

/**
 * BEFORE mode: matches src/web/composer.tsx (Mic) before quest 18.
 * Uploads each complete WAV file to POST /media one request at a time and measures end-of-speech latency.
 */
async function runBefore(ctx: RunContext): Promise<SampleResult[]> {
  const ichorHome = mkdtempSync("/tmp/ichor-voice-before-")
  let server: Awaited<ReturnType<typeof startIchor>> | undefined
  try {
    const laneSpeech = ctx.proxyCtrl.speechFileForLane("before", ichorHome)
    server = await startIchor(ctx.appDir, laneSpeech, ichorHome, { useModel: false })
    const results: SampleResult[] = []

    for (const rec of ctx.recordings) {
      const wavPath = join(ctx.audioDir, `${rec.id}.wav`)
      if (!existsSync(wavPath)) {
        throw new Error(`Missing WAV file ${wavPath}. Run "bun deploy/voice/make.ts --out ${ctx.audioDir}" first.`)
      }
      ctx.proxyCtrl.setLaneRec("before", rec.id)
      ctx.proxyCtrl.resetRecCount(rec.id)
      const bytes = new Uint8Array(readFileSync(wavPath))
      const { durationMs: audioDurationMs } = wavInfo(bytes)
      const uploadUrl = `${server.baseUrl}/media?name=${encodeURIComponent(`${rec.id}.wav`)}&project=${encodeURIComponent(server.projectId)}`

      const t0 = performance.now()
      const res = await fetch(uploadUrl, {
        method: "POST",
        body: bytes,
        headers: {
          cookie: server.cookie,
          origin: server.baseUrl,
          "content-type": "audio/wav",
        },
      })
      const elapsedMs = Math.round(performance.now() - t0)

      let body: { id?: unknown; text?: unknown; wrong?: unknown } = {}
      try { body = await res.json() as typeof body } catch {}

      const stored = res.ok && typeof body.id === "string"
      const hasText = typeof body.text === "string"
      const text = hasText ? (body.text as string) : ""
      const error = !res.ok
        ? `HTTP ${res.status}: ${typeof body.wrong === "string" ? body.wrong : "upload failed"}`
        : !hasText
          ? "transcription failed (no text returned)"
          : undefined

      const scores = scoreRecording(rec, { wanted: text, literal: text })
      const firstWordMs = text.trim() ? elapsedMs : null
      const proxyRequests = ctx.proxyCtrl.getRecCount(rec.id)

      results.push({
        id: rec.id,
        language: rec.language,
        silenceOrNoise: !!rec.silenceOrNoise,
        audioDurationMs,
        firstWordMs,
        lastWordMs: elapsedMs,
        responseMs: elapsedMs,
        proxyRequests,
        stored,
        ...(error ? { error } : {}),
        text,
        scores,
      })

      const pct = rec.silenceOrNoise
        ? `made-up=${scores.wanted.madeUpWords}`
        : `WER=${(scores.wanted.wer * 100).toFixed(1)}% names=${scores.wanted.namesRight}/${scores.wanted.namesSpoken} fillers=${scores.wanted.fillersLeft}`
      console.log(`  ${rec.id.padEnd(24)} ${(audioDurationMs / 1000).toFixed(1).padStart(5)}s  ${String(elapsedMs).padStart(5)}ms  req=${proxyRequests}  ${pct}${error ? `  ERR: ${error}` : ""}`)
    }
    return results
  } finally {
    await server?.stop().catch(() => {})
    rmSync(ichorHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

/**
 * Plays a single WAV file through the real Ichor page in Chromium using its fake microphone
 * and measures live first-word latency, Stop->last-firm-word latency, Stop->tidied latency,
 * raw ("As I said it") vs tidied scores, and exact upstream proxy request count.
 */
async function measureOneAfter(
  rec: Recording,
  laneId: string,
  server: Awaited<ReturnType<typeof startIchor>>,
  ctx: RunContext,
): Promise<SampleResult> {
  const wavPath = join(ctx.audioDir, `${rec.id}.wav`)
  if (!existsSync(wavPath)) {
    throw new Error(`Missing WAV file ${wavPath}. Run "bun deploy/voice/make.ts --out ${ctx.audioDir}" first.`)
  }
  const bytes = new Uint8Array(readFileSync(wavPath))
  const { durationMs: audioDurationMs, firstSpeechOffsetMs } = wavInfo(bytes)

  ctx.proxyCtrl.setLaneRec(laneId, rec.id)
  ctx.proxyCtrl.resetRecCount(rec.id)

  const profileDir = mkdtempSync("/tmp/ichor-voice-chrome-")
  let chrome: { proc: ReturnType<typeof Bun.spawn>; cdp: CDP } | undefined

  try {
    chrome = await launchChrome(ctx.chromeBin!, wavPath, profileDir)
    const { cdp } = chrome

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await cdp.send("Page.navigate", { url: `${server.baseUrl}/open/${server.key}` })
    await cdp.waitFor("composer ready", `!!document.querySelector(".say .voice-btn") && !!document.querySelector(".say textarea")`)
    // Navigate explicitly to Vesper so workspace vocabulary is active and wait for live session + GET /voice/words.
    await cdp.eval(`location.hash = ${JSON.stringify(`w/${server.projectId}`)}`)
    await cdp.waitFor("Vesper workspace and vocabulary loaded", `location.hash.includes(${JSON.stringify(server.projectId)}) && window.__bench.wordsLoaded === true && !!document.querySelector(".say .voice-btn")`, 10_000)
    await Bun.sleep(150)

    // Tap Dictate
    await cdp.eval(`(() => {
      const btn = document.querySelector(".say .voice-btn");
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + 12, clientY: r.top + 12 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + 12, clientY: r.top + 12 }));
    })()`)

    await cdp.waitFor("recording active", `document.querySelector(".say .dictation")?.getAttribute("data-state") === "on" && window.__bench.recOnAt !== null`, 10_000)

    // Wait for the WAV file to finish playing in real time (+ 300 ms cushion for worklet buffering / trailing silence).
    const startWall = Date.now()
    const targetPlayMs = audioDurationMs + 300
    while (Date.now() - startWall < targetPlayMs) {
      await Bun.sleep(Math.min(500, targetPlayMs - (Date.now() - startWall)))
    }

    // Tap Stop and mark exact Stop time
    await cdp.eval(`(() => {
      window.__bench.stopAt = performance.now();
      const btn = document.querySelector(".say .voice-stop");
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "mouse", button: 0, clientX: r.left + 12, clientY: r.top + 12 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "mouse", button: 0, clientX: r.left + 12, clientY: r.top + 12 }));
    })()`)

    // Wait for engine to finish transcribing all pieces ("done", "idle" after taken(), or "failed")
    await cdp.waitFor("dictation settled", `(() => {
      const st = document.querySelector(".say .dictation")?.getAttribute("data-state");
      return window.__bench.voiceDoneAt !== null || st === "done" || st === "idle" || st === "failed";
    })()`, 90_000)

    // Wait for /voice/right (if triggered) to settle and recording attachment to complete
    await cdp.waitFor("tidying settled", `(!window.__bench.rightStarted || window.__bench.rightDone) && !(document.querySelector(".say .voice-status")?.textContent || "").includes("Tidying")`, 12_000)
    await cdp.waitFor("recording attached", `document.querySelectorAll(".tray li").length >= 1 && !document.querySelector(".tray li i")`, 15_000).catch(() => {})

    // Extract tidied text, raw ("As I said it") text, timing marks, and attachment state
    const extracted = await cdp.eval<{
      state: string
      text: string
      rawText: string
      stored: boolean
      status: string
      bench: {
        recOnAt: number | null
        firstWordAt: number | null
        stopAt: number | null
        voiceDoneAt: number | null
        rulesAppliedAt: number | null
        tidiedAt: number | null
        tidiedBy: "model" | "rules" | "none"
        rightStarted: boolean
        rightDone: boolean
        voicePosts: number
        cspErrors: string[]
        pageErrors: string[]
      }
    }>(`(async () => {
      const ta = document.querySelector(".say textarea");
      const text = (ta?.value || "").trim();
      let rawText = text;
      const toggle = document.querySelector(".say .voice-toggle");
      if (toggle && toggle.textContent?.trim() === "As I said it") {
        toggle.click();
        await new Promise(r => setTimeout(r, 30));
        rawText = (ta?.value || "").trim();
        const toggleBack = document.querySelector(".say .voice-toggle");
        if (toggleBack && toggleBack.textContent?.trim() === "Tidied") {
          toggleBack.click();
          await new Promise(r => setTimeout(r, 30));
        }
      }
      const trayItems = [...document.querySelectorAll(".tray li")];
      const stored = trayItems.length >= 1 && trayItems.every(li => !li.hasAttribute("data-wrong") && !li.querySelector("i"));
      return {
        state: document.querySelector(".say .dictation")?.getAttribute("data-state") || "",
        text,
        rawText,
        stored,
        status: document.querySelector(".say .voice-status")?.textContent?.trim() || "",
        bench: window.__bench,
      };
    })()`)

    const b = extracted.bench
    if (b.cspErrors.length) throw new Error(`CSP violation during ${rec.id}: ${b.cspErrors.join("; ")}`)
    if (b.pageErrors.length) throw new Error(`Page error during ${rec.id}: ${b.pageErrors.join("; ")}`)

    const stopAt = b.stopAt ?? b.voiceDoneAt ?? 0
    const recOnAt = b.recOnAt ?? 0
    const voiceDoneAt = b.voiceDoneAt ?? stopAt
    const rulesAt = b.rulesAppliedAt ?? voiceDoneAt
    const tidiedAt = b.rightStarted && b.tidiedAt !== null ? b.tidiedAt : rulesAt

    const firstWordMs = b.firstWordAt !== null ? Math.round(b.firstWordAt - stopAt) : null
    const firstWordFromSpeechMs =
      !rec.silenceOrNoise && b.firstWordAt !== null && firstSpeechOffsetMs !== null
        ? Math.max(0, Math.round(b.firstWordAt - (recOnAt + firstSpeechOffsetMs)))
        : null
    const lastFirmWordMs = Math.max(0, Math.round(voiceDoneAt - stopAt))
    const rulesTidiedMs = Math.max(0, Math.round(rulesAt - stopAt))
    const lastWordMs = Math.max(0, Math.round(tidiedAt - stopAt))
    const proxyRequests = ctx.proxyCtrl.getRecCount(rec.id)

    const scores = scoreRecording(rec, { wanted: extracted.text, literal: extracted.rawText })
    const error = extracted.state === "failed" ? (extracted.status || "dictation failed") : undefined

    const sample: SampleResult = {
      id: rec.id,
      language: rec.language,
      silenceOrNoise: !!rec.silenceOrNoise,
      audioDurationMs,
      firstSpeechOffsetMs: rec.silenceOrNoise ? null : firstSpeechOffsetMs,
      firstWordFromSpeechMs,
      firstWordMs,
      lastFirmWordMs,
      rulesTidiedMs,
      lastWordMs,
      responseMs: lastWordMs,
      tidiedBy: extracted.text ? b.tidiedBy : "none",
      proxyRequests,
      stored: extracted.stored,
      ...(error ? { error } : {}),
      text: extracted.text,
      rawText: extracted.rawText,
      scores,
    }

    const pct = rec.silenceOrNoise
      ? `made-up=${scores.wanted.madeUpWords}`
      : `wWER=${(scores.wanted.wer * 100).toFixed(1)}% lWER=${(scores.literal.wer * 100).toFixed(1)}% names=${scores.wanted.namesRight}/${scores.wanted.namesSpoken} fillers=${scores.wanted.fillersLeft}`
    const firstLabel = firstWordFromSpeechMs !== null ? `${firstWordFromSpeechMs}ms` : "—"
    console.log(`  [${laneId}] ${rec.id.padEnd(24)} ${(audioDurationMs / 1000).toFixed(1).padStart(5)}s  first=${firstLabel.padStart(6)}  firm=${String(lastFirmWordMs).padStart(4)}ms  tidy=${String(lastWordMs).padStart(4)}ms  req=${String(proxyRequests).padStart(2)}  ${pct}${error ? `  ERR: ${error}` : ""}`)

    return sample
  } finally {
    chrome?.cdp.close()
    try { chrome?.proc.kill() } catch {}
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

/**
 * AFTER mode: plays long recordings (3 min) beside the short ones in separate lanes (each with its own
 * clean Ichor server and Chromium instance), sharing the strict max-2 upstream proxy gate.
 */
async function runAfter(ctx: RunContext): Promise<SampleResult[]> {
  if (!ctx.chromeBin) throw new Error("Chromium binary not found for --mode after.")

  // Partition into parallel lanes: each >= 60 s recording gets its own lane, all short ones share one lane.
  const longRecs: Recording[] = []
  const shortRecs: Recording[] = []
  for (const rec of ctx.recordings) {
    const wavPath = join(ctx.audioDir, `${rec.id}.wav`)
    if (!existsSync(wavPath)) {
      throw new Error(`Missing WAV file ${wavPath}. Run "bun deploy/voice/make.ts --out ${ctx.audioDir}" first.`)
    }
    const { durationMs } = wavInfo(new Uint8Array(readFileSync(wavPath)))
    if (!ctx.sequential && durationMs >= 60_000) longRecs.push(rec)
    else shortRecs.push(rec)
  }

  // Schedule at most 2 parallel lanes so long 3-min recordings play beside the short ones
  // without crowding the shared 4-concurrency STT proxy.
  const lanes: { id: string; recs: Recording[] }[] = []
  if (ctx.sequential || longRecs.length === 0) {
    lanes.push({ id: "main", recs: [...shortRecs, ...longRecs] })
  } else {
    // Lane 1: first long recording (plus any 3rd+ long recordings); Lane 2: short recordings + second long recording.
    const lane1: Recording[] = [longRecs[0]!, ...longRecs.slice(2)]
    const lane2: Recording[] = [...shortRecs, ...(longRecs[1] ? [longRecs[1]] : [])]
    lanes.push({ id: "long", recs: lane1 })
    if (lane2.length) lanes.push({ id: "short", recs: lane2 })
  }

  const byId = new Map<string, SampleResult>()

  await Promise.all(lanes.map(async lane => {
    const laneHome = mkdtempSync(`/tmp/ichor-voice-after-${lane.id}-`)
    let server: Awaited<ReturnType<typeof startIchor>> | undefined
    try {
      const laneSpeech = ctx.proxyCtrl.speechFileForLane(lane.id, laneHome)
      server = await startIchor(ctx.appDir, laneSpeech, laneHome, { useModel: ctx.useModel })
      for (let i = 0; i < lane.recs.length; i++) {
        const rec = lane.recs[i]!
        // Pace short recordings gently when running beside a 3-min recording against the real shared proxy
        // so combined RPM stays below the shared proxy's rate limit while keeping long & short in parallel.
        if (i > 0 && lane.id === "short" && !ctx.sequential && !ctx.fakeProxy) {
          await Bun.sleep(8_000)
        }
        const res = await measureOneAfter(rec, lane.id, server, ctx)
        byId.set(rec.id, res)
      }
    } finally {
      await server?.stop().catch(() => {})
      rmSync(laneHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }))

  // Return samples in the canonical order of set.json
  return ctx.recordings.map(r => byId.get(r.id)!)
}

// --- Markdown table formatting ---

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

export function formatMarkdownTable(report: BenchReport): string {
  const lines: string[] = []
  lines.push(`### Voice Benchmark (${report.mode}, ${report.proxy} proxy, ${report.runs.length} ${report.runs.length === 1 ? "run" : "runs"})`)
  lines.push("")

  if (report.runs.length > 0) {
    lines.push("| Recording | Lang | Audio | WER (wanted) | WER (literal) | Names | Fillers left | Added | Made-up | First (speech) ms | Firm ms | Tidied ms | Reqs |")
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    const ids = report.runs[0]!.samples.map(s => s.id)
    for (const id of ids) {
      const copies = report.runs.map(r => r.samples.find(s => s.id === id)!).filter(Boolean)
      const first = copies[0]!
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
      const fmtNum = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1)
      const wWer = first.silenceOrNoise ? "—" : fmtPct(avg(copies.map(c => c.scores.wanted.wer)))
      const lWer = first.silenceOrNoise ? "—" : fmtPct(avg(copies.map(c => c.scores.literal.wer)))
      const avgNamesRight = avg(copies.map(c => c.scores.wanted.namesRight))
      const namesSpoken = first.scores.wanted.namesSpoken
      const namesCell = namesSpoken > 0 ? `${fmtNum(avgNamesRight)}/${namesSpoken}` : "—"
      const fillersCell = first.silenceOrNoise ? "—" : fmtNum(avg(copies.map(c => c.scores.wanted.fillersLeft)))
      const addedCell = fmtNum(avg(copies.map(c => c.scores.wanted.wordsAdded)))
      const madeUpCell = first.silenceOrNoise ? fmtNum(avg(copies.map(c => c.scores.wanted.madeUpWords))) : "—"
      const firstSpeechVals = copies.map(c => c.firstWordFromSpeechMs).filter((v): v is number => typeof v === "number")
      const firstVals = copies.map(c => c.firstWordMs).filter((v): v is number => v !== null)
      const firstMs = firstSpeechVals.length
        ? String(Math.round(avg(firstSpeechVals)))
        : firstVals.length
          ? String(Math.round(avg(firstVals)))
          : "—"
      const firmVals = copies.map(c => c.lastFirmWordMs).filter((v): v is number => typeof v === "number")
      const firmMs = firmVals.length ? String(Math.round(avg(firmVals))) : "—"
      const lastMs = String(Math.round(avg(copies.map(c => c.lastWordMs))))
      const reqVals = copies.map(c => c.proxyRequests).filter((v): v is number => typeof v === "number")
      const reqCell = reqVals.length ? fmtNum(avg(reqVals)) : "—"
      lines.push(`| ${id} | ${first.language} | ${(first.audioDurationMs / 1000).toFixed(1)}s | ${wWer} | ${lWer} | ${namesCell} | ${fillersCell} | ${addedCell} | ${madeUpCell} | ${firstMs} | ${firmMs} | ${lastMs} | ${reqCell} |`)
    }
  }

  lines.push("")
  lines.push("| Run | WER (wanted) | WER (literal) | Names right | Fillers left | Words added | Made-up | Median first (speech) ms | Median firm ms | Median tidied ms | Max tidied ms | Proxy reqs |")
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
  for (const r of report.runs) {
    const w = r.summary.wanted
    const l = r.summary.literal
    const t = r.summary.timing
    lines.push(`| Run ${r.run} | ${fmtPct(w.wer)} | ${fmtPct(l.wer)} | ${w.namesRight}/${w.namesSpoken} (${fmtPct(w.nameRate)}) | ${w.fillersLeft} | ${w.wordsAdded} | ${w.madeUpWords} | ${t.medianFirstWordFromSpeechMs ?? t.medianFirstWordMs ?? "—"} | ${t.medianLastFirmWordMs ?? "—"} | ${t.medianLastWordMs} | ${t.maxLastWordMs} | ${t.totalProxyRequests ?? "—"} |`)
  }
  if (report.runs.length > 1) {
    const w = report.overall.wanted
    const l = report.overall.literal
    const t = report.overall.timing
    lines.push(`| **Combined (${report.runs.length} runs)** | **${fmtPct(w.wer)}** | **${fmtPct(l.wer)}** | **${w.namesRight}/${w.namesSpoken} (${fmtPct(w.nameRate)})** | **${w.fillersLeft}** | **${w.wordsAdded}** | **${w.madeUpWords}** | **${t.medianFirstWordFromSpeechMs ?? t.medianFirstWordMs ?? "—"}** | **${t.medianLastFirmWordMs ?? "—"}** | **${t.medianLastWordMs}** | **${t.maxLastWordMs}** | **${t.totalProxyRequests ?? "—"}** |`)
  }
  lines.push("")
  lines.push(`> Caveat: ${report.caveats.join(" ")}`)
  return lines.join("\n")
}

// --- Main ---

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  const set = JSON.parse(readFileSync(args.setPath, "utf8")) as VoiceSet
  const recordings = args.only ? set.recordings.filter(r => args.only!.has(r.id)) : set.recordings
  if (!recordings.length) throw new Error("No recordings matched.")

  const manifestPath = join(args.audioDir, "manifest.json")
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8")) as {
        engine?: string
        voices?: Record<string, string>
        ichorCheck?: string
        sampleRate?: number
        channels?: number
        bitsPerSample?: number
      }
    : undefined

  let proxyCtrl: ProxyController | undefined
  try {
    if (args.fakeProxy) {
      proxyCtrl = startFakeProxy(recordings)
    } else {
      if (!existsSync(args.speechFile)) {
        throw new Error("Speech config file not found. Pass --fake-proxy for a dry run, or point SPEECH_FILE / --speech at the proxy config.")
      }
      proxyCtrl = startRealForwardProxy(args.speechFile, args.cacheProxyDir)
    }

    const chromeBin = args.mode === "after" ? findChrome() : undefined
    if (args.mode === "after" && !chromeBin) {
      throw new Error("Chromium binary not found for --mode after.")
    }

    const useModel = Boolean(process.env.MODEL_URL && process.env.MODEL_KEY)
    const proxyKind = args.fakeProxy ? "fake" : args.cacheProxyDir ? "cached" : "real"
    console.log(`Starting benchmark (${args.mode}, ${proxyKind} proxy, model=${useModel ? "on" : "rules-only"})...`)

    const ctx: RunContext = {
      appDir: args.appDir,
      audioDir: args.audioDir,
      set,
      recordings,
      speechFile: args.speechFile,
      proxyCtrl,
      sequential: args.sequential,
      fakeProxy: args.fakeProxy,
      useModel,
      chromeBin,
    }

    const runs: RunResult[] = []
    let overallMaxInFlight = 0
    for (let r = 1; r <= args.runs; r++) {
      console.log(`\nRun ${r}/${args.runs} (${recordings.length} recordings, ${args.mode === "after" && !args.sequential ? "long beside short, max 2 upstream" : "sequential"}):`)
      proxyCtrl.resetMaxInFlight()
      const startedAt = new Date().toISOString()
      const t0 = Date.now()
      const samples = args.mode === "before" ? await runBefore(ctx) : await runAfter(ctx)
      const durationMs = Date.now() - t0
      const runMaxInFlight = proxyCtrl.getMaxInFlight()
      if (runMaxInFlight > overallMaxInFlight) overallMaxInFlight = runMaxInFlight
      runs.push({
        run: r,
        startedAt,
        durationMs,
        summary: {
          wanted: aggregateScores(samples.map(s => s.scores.wanted)),
          literal: aggregateScores(samples.map(s => s.scores.literal)),
          timing: summarizeTiming(samples, runMaxInFlight),
        },
        samples,
      })
    }

    const allSamples = runs.flatMap(r => r.samples)
    const caveats = [
      "Synthetic voices articulate more clearly than a human speaking on a phone, with steadier pacing and cleaner pronunciation, so real phone dictation will have higher error rates than these numbers show.",
      "Synthetic steady and babble noise approximate room and crowd interference, not real mobile microphone AGC, wind, packet loss, or handset distortion.",
    ]
    if (args.mode === "after" && !useModel) {
      caveats.push("MODEL_URL and MODEL_KEY were not set on this machine, so post-stop cleanup ran deterministic rules only (no real fast model was measured).")
    }

    const report: BenchReport = {
      mode: args.mode,
      generatedAt: new Date().toISOString(),
      appCommit: gitCommit(args.appDir),
      proxy: proxyKind,
      ...(args.mode === "after" ? { modelUsed: useModel } : {}),
      audio: {
        engine: manifest?.engine,
        voices: manifest?.voices,
        ichorCheck: manifest?.ichorCheck,
        sampleRate: manifest?.sampleRate ?? 16_000,
        channels: manifest?.channels ?? 1,
        bitsPerSample: manifest?.bitsPerSample ?? 16,
      },
      caveats,
      runs,
      overall: {
        runs: runs.length,
        wanted: aggregateScores(allSamples.map(s => s.scores.wanted)),
        literal: aggregateScores(allSamples.map(s => s.scores.literal)),
        timing: summarizeTiming(allSamples, overallMaxInFlight),
      },
    }

    const table = formatMarkdownTable(report)
    console.log(`\n${table}\n`)

    if (args.outPath) {
      mkdirSync(dirname(args.outPath), { recursive: true })
      writeFileSync(args.outPath, `${JSON.stringify(report, null, 2)}\n`)
      console.log(`Wrote JSON report to ${args.outPath}`)
    }
    if (args.mdPath) {
      mkdirSync(dirname(args.mdPath), { recursive: true })
      writeFileSync(args.mdPath, `${table}\n`)
      console.log(`Wrote Markdown table to ${args.mdPath}`)
    }
  } finally {
    proxyCtrl?.stop()
  }
}
