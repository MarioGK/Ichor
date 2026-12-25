/**
 * Voice-to-text benchmark runner for Ichor.
 *
 * Modes:
 *   --mode before   Starts src/main.ts of --app with an empty ICHOR_HOME, ICHOR_EMPTY=1, and SPEECH_FILE,
 *                   signs in via /open/<key>, creates a workspace, uploads each whole WAV file to POST /media
 *                   one request at a time, and scores accuracy + end-of-speech latency.
 *   --mode after    Reserved for quest 18 task 5, which will play the same WAV files through the real page
 *                   via Chromium's fake microphone and record both tidied and "As I said it" text.
 *
 * Usage:
 *   bun deploy/voice/bench.ts --mode before --dir /tmp/ichor-voice-set --fake-proxy --out /tmp/fake-before.json
 *   bun deploy/voice/bench.ts --mode before --dir /tmp/ichor-voice-set --runs 2 --out deploy/voice/before.json
 *
 * Safety:
 *   - Never prints, copies, or writes the speech proxy address or token.
 *   - Strictly one transcription request at a time.
 *   - Refuses more than 2 runs against a real proxy to protect the shared STT service.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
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
  /** Milliseconds from end of speaking (Stop) until the first word appeared (may be <= 0 when streaming). */
  firstWordMs: number | null
  /** Milliseconds from end of speaking (Stop) until the final text settled. */
  lastWordMs: number
  /** Total HTTP or end-to-end settle time after Stop in ms. */
  responseMs: number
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
  medianLastWordMs: number
  meanLastWordMs: number
  maxLastWordMs: number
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
  proxy: "real" | "fake"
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

export type RunContext = {
  appDir: string
  audioDir: string
  set: VoiceSet
  recordings: Recording[]
  baseUrl: string
  port: number
  cookie: string
  projectId: string
  ichorHome: string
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
    else if (a === "--runs") {
      const n = Number(next())
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --runs: ${n}`)
      runs = n
    } else if (a === "--only") {
      only = new Set(next().split(",").map(s => s.trim()).filter(Boolean))
    } else if (a === "-h" || a === "--help") {
      console.log("Usage: bun deploy/voice/bench.ts --mode before|after [--app <dir>] [--dir /tmp/ichor-voice-set] [--set deploy/voice/set.json] [--speech <path> | --fake-proxy] [--runs 1|2] [--out <file.json>] [--md <file.md>] [--only id1,id2]")
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }

  if (!fakeProxy && runs > 2) {
    throw new Error("Refusing more than 2 runs against the real shared STT proxy.")
  }
  return { mode, appDir, audioDir, setPath, outPath, mdPath, speechFile, fakeProxy, runs, only }
}

// --- Helpers ---

function wavDurationMs(buf: Uint8Array): number {
  if (buf.byteLength < 44) return 0
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const sampleRate = view.getUint32(24, true)
  const channels = view.getUint16(22, true)
  const bits = view.getUint16(34, true)
  const byteRate = sampleRate * channels * (bits / 8)
  if (!byteRate) return 0
  // Find data chunk size cleanly.
  let pos = 12
  while (pos + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf[pos]!, buf[pos + 1]!, buf[pos + 2]!, buf[pos + 3]!)
    const size = view.getUint32(pos + 4, true)
    if (id === "data") return Math.round((Math.min(size, buf.byteLength - (pos + 8)) / byteRate) * 1000)
    pos += 8 + size + (size & 1)
  }
  return Math.round(((buf.byteLength - 44) / byteRate) * 1000)
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

function summarizeTiming(samples: readonly SampleResult[]): TimingSummary {
  const firsts = samples.map(s => s.firstWordMs).filter((v): v is number => v !== null)
  const lasts = samples.map(s => s.lastWordMs)
  const mean = (xs: number[]) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0
  return {
    medianFirstWordMs: firsts.length ? median(firsts) : null,
    meanFirstWordMs: firsts.length ? mean(firsts) : null,
    medianLastWordMs: median(lasts),
    meanLastWordMs: mean(lasts),
    maxLastWordMs: lasts.length ? Math.max(...lasts) : 0,
  }
}

function gitCommit(dir: string): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  return r.exitCode === 0 ? r.stdout.toString().trim() : "unknown"
}

function pickFreePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port!
  probe.stop(true)
  return port
}

/** Local made-up OpenAI-compatible STT proxy for dry-run verification without touching the real proxy. */
function startFakeProxy(recordings: readonly Recording[], homeDir: string) {
  const byFile = new Map(recordings.map(r => [`${r.id}.wav`, r]))
  const token = "fake-local-bench-token"
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const path = new URL(r.url).pathname
      if (r.method !== "POST" || !path.endsWith("/audio/transcriptions")) return new Response("Not found", { status: 404 })
      if (r.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 })
      const form = await r.formData()
      const file = form.get("file")
      const name = file instanceof File ? file.name : ""
      const rec = byFile.get(name)
      await Bun.sleep(20)
      if (!rec) return Response.json({ text: "" })
      if (rec.silenceOrNoise) return Response.json({ text: "Thank you." })
      // Mimic typical unprompted Whisper mistakes ("Ichor" -> "itcher", "TerraScale" -> "terascale").
      const text = rec.literal.replace(/\bIchor\b/g, "itcher").replace(/\bTerraScale\b/g, "terascale")
      return Response.json({ text })
    },
  })
  const speechFile = join(homeDir, "fake-speech.json")
  writeFileSync(speechFile, JSON.stringify({ url: `http://127.0.0.1:${server.port}/v1`, token, model: "whisper-large-v3-turbo" }), { mode: 0o600 })
  return { speechFile, stop: () => server.stop(true) }
}

// --- Ichor server lifecycle & session setup ---

async function startIchor(appDir: string, speechFile: string, ichorHome: string) {
  const port = pickFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: appDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: ichorHome,
      ICHOR_HOME: ichorHome,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_PORT: String(port),
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "bench@example.invalid",
      ICHOR_EMPTY: "1",
      SPEECH_FILE: speechFile,
    },
  })

  // Drain stderr quietly (surface errors only if server exits unexpectedly).
  let stderrTail = ""
  const readStderr = (async () => {
    for await (const chunk of app.stderr as unknown as AsyncIterable<Uint8Array>) {
      stderrTail = (stderrTail + new TextDecoder().decode(chunk)).slice(-4000)
    }
  })()

  for (let i = 0; ; i++) {
    if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) break
    if (app.exitCode !== null) {
      await readStderr
      throw new Error(`Ichor exited early (code ${app.exitCode}): ${stderrTail}`)
    }
    if (i > 400) {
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

  // Open live socket to confirm speech is enabled and create a clean workspace.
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

  ws.send(JSON.stringify({ order: "project", url: "https://example.invalid/voice-bench.git", name: "Vesper" }))
  const project = await until("Could not create benchmark workspace.", m =>
    m.kind === "project" && m.doc && typeof (m.doc as { id?: unknown }).id === "string" ? (m.doc as { id: string }) : undefined,
  )
  ws.close()

  return {
    port,
    baseUrl,
    cookie,
    projectId: project.id,
    stop: async () => {
      app.kill()
      await app.exited
      await readStderr
    },
  }
}

// --- Mode runners ---

/**
 * BEFORE mode: matches src/web/composer.tsx (Mic) before quest 18.
 * Uploads each complete WAV file to POST /media one request at a time and measures end-of-speech latency.
 */
async function runBefore(ctx: RunContext): Promise<SampleResult[]> {
  const results: SampleResult[] = []
  for (const rec of ctx.recordings) {
    const wavPath = join(ctx.audioDir, `${rec.id}.wav`)
    if (!existsSync(wavPath)) {
      throw new Error(`Missing WAV file ${wavPath}. Run "bun deploy/voice/make.ts --out ${ctx.audioDir}" first.`)
    }
    const bytes = new Uint8Array(readFileSync(wavPath))
    const audioDurationMs = wavDurationMs(bytes)
    const uploadUrl = `${ctx.baseUrl}/media?name=${encodeURIComponent(`${rec.id}.wav`)}&project=${encodeURIComponent(ctx.projectId)}`

    const t0 = performance.now()
    const res = await fetch(uploadUrl, {
      method: "POST",
      body: bytes,
      headers: {
        cookie: ctx.cookie,
        origin: ctx.baseUrl,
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
    // Before quest 18, no words appear while speaking: the whole transcript returns in one HTTP response after Stop.
    const firstWordMs = text.trim() ? elapsedMs : null

    results.push({
      id: rec.id,
      language: rec.language,
      silenceOrNoise: !!rec.silenceOrNoise,
      audioDurationMs,
      firstWordMs,
      lastWordMs: elapsedMs,
      responseMs: elapsedMs,
      stored,
      ...(error ? { error } : {}),
      text,
      scores,
    })

    const pct = rec.silenceOrNoise
      ? `made-up=${scores.wanted.madeUpWords}`
      : `WER=${(scores.wanted.wer * 100).toFixed(1)}% names=${scores.wanted.namesRight}/${scores.wanted.namesSpoken} fillers=${scores.wanted.fillersLeft}`
    console.log(`  ${rec.id.padEnd(24)} ${(audioDurationMs / 1000).toFixed(1).padStart(5)}s  ${String(elapsedMs).padStart(5)}ms  ${pct}${error ? `  ERR: ${error}` : ""}`)
  }
  return results
}

/**
 * AFTER mode hook (reserved for quest 18 task 5).
 *
 * Task 5 replaces this stub to drive the real Ichor web page in headless Chromium with
 * `--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>`,
 * recording:
 *   - `firstWordMs`: ms relative to end of speaking (Stop) when the first provisional word appeared (<= 0 when live).
 *   - `lastWordMs`: ms after Stop until the final tidied text settled in the composer.
 *   - `text`: final tidied text shown in the composer.
 *   - `rawText`: text restored by tapping "As I said it", scored against `rec.literal`.
 */
async function runAfter(_ctx: RunContext): Promise<SampleResult[]> {
  throw new Error("Mode 'after' is implemented by quest 18 task 5 (real-page Chromium fake-microphone playback). Run with --mode before for the baseline.")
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
    lines.push("| Recording | Lang | Audio | WER (wanted) | WER (literal) | Names | Fillers left | Added | Made-up | First ms | Last ms |")
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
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
      const firstVals = copies.map(c => c.firstWordMs).filter((v): v is number => v !== null)
      const firstMs = firstVals.length ? String(Math.round(avg(firstVals))) : "—"
      const lastMs = String(Math.round(avg(copies.map(c => c.lastWordMs))))
      lines.push(`| ${id} | ${first.language} | ${(first.audioDurationMs / 1000).toFixed(1)}s | ${wWer} | ${lWer} | ${namesCell} | ${fillersCell} | ${addedCell} | ${madeUpCell} | ${firstMs} | ${lastMs} |`)
    }
  }

  lines.push("")
  lines.push("| Run | WER (wanted) | WER (literal) | Names right | Fillers left | Words added | Made-up (silence/noise) | Median first ms | Median last ms | Max last ms |")
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
  for (const r of report.runs) {
    const w = r.summary.wanted
    const l = r.summary.literal
    const t = r.summary.timing
    lines.push(`| Run ${r.run} | ${fmtPct(w.wer)} | ${fmtPct(l.wer)} | ${w.namesRight}/${w.namesSpoken} (${fmtPct(w.nameRate)}) | ${w.fillersLeft} | ${w.wordsAdded} | ${w.madeUpWords} | ${t.medianFirstWordMs ?? "—"} | ${t.medianLastWordMs} | ${t.maxLastWordMs} |`)
  }
  if (report.runs.length > 1) {
    const w = report.overall.wanted
    const l = report.overall.literal
    const t = report.overall.timing
    lines.push(`| **Combined (${report.runs.length} runs)** | **${fmtPct(w.wer)}** | **${fmtPct(l.wer)}** | **${w.namesRight}/${w.namesSpoken} (${fmtPct(w.nameRate)})** | **${w.fillersLeft}** | **${w.wordsAdded}** | **${w.madeUpWords}** | **${t.medianFirstWordMs ?? "—"}** | **${t.medianLastWordMs}** | **${t.maxLastWordMs}** |`)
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

  const ichorHome = mkdtempSync("/tmp/ichor-voice-bench-")
  let fake: { speechFile: string; stop: () => void } | undefined
  let server: Awaited<ReturnType<typeof startIchor>> | undefined

  try {
    let speechFile = args.speechFile
    if (args.fakeProxy) {
      fake = startFakeProxy(recordings, ichorHome)
      speechFile = fake.speechFile
    } else if (!existsSync(speechFile)) {
      throw new Error(`Speech config file not found. Pass --fake-proxy for a dry run, or point SPEECH_FILE / --speech at the proxy config.`)
    }

    console.log(`Starting Ichor (${args.mode}, ${args.fakeProxy ? "fake" : "real"} proxy)...`)
    server = await startIchor(args.appDir, speechFile, ichorHome)

    const ctx: RunContext = {
      appDir: args.appDir,
      audioDir: args.audioDir,
      set,
      recordings,
      baseUrl: server.baseUrl,
      port: server.port,
      cookie: server.cookie,
      projectId: server.projectId,
      ichorHome,
    }

    const runs: RunResult[] = []
    for (let r = 1; r <= args.runs; r++) {
      console.log(`\nRun ${r}/${args.runs} (${recordings.length} recordings, 1 request at a time):`)
      const startedAt = new Date().toISOString()
      const t0 = Date.now()
      const samples = args.mode === "before" ? await runBefore(ctx) : await runAfter(ctx)
      const durationMs = Date.now() - t0
      runs.push({
        run: r,
        startedAt,
        durationMs,
        summary: {
          wanted: aggregateScores(samples.map(s => s.scores.wanted)),
          literal: aggregateScores(samples.map(s => s.scores.literal)),
          timing: summarizeTiming(samples),
        },
        samples,
      })
    }

    const allSamples = runs.flatMap(r => r.samples)
    const report: BenchReport = {
      mode: args.mode,
      generatedAt: new Date().toISOString(),
      appCommit: gitCommit(args.appDir),
      proxy: args.fakeProxy ? "fake" : "real",
      audio: {
        engine: manifest?.engine,
        voices: manifest?.voices,
        ichorCheck: manifest?.ichorCheck,
        sampleRate: manifest?.sampleRate ?? 16_000,
        channels: manifest?.channels ?? 1,
        bitsPerSample: manifest?.bitsPerSample ?? 16,
      },
      caveats: [
        "Synthetic voices articulate more clearly than a human speaking on a phone, with steadier pacing and cleaner pronunciation, so real phone dictation will have higher error rates than these numbers show.",
        "Synthetic steady and babble noise approximate room and crowd interference, not real mobile microphone AGC, wind, packet loss, or handset distortion.",
      ],
      runs,
      overall: {
        runs: runs.length,
        wanted: aggregateScores(allSamples.map(s => s.scores.wanted)),
        literal: aggregateScores(allSamples.map(s => s.scores.literal)),
        timing: summarizeTiming(allSamples),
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
    await server?.stop().catch(() => {})
    fake?.stop()
    rmSync(ichorHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
