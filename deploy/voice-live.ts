/**
 * Manual live proof for Quest 38 (never part of `bun run check`).
 * Synthesizes one English and one Portuguese spoken recording via `deploy/voice/make.ts`,
 * sends each as sound to a hearing model and as words (via the real SPEECH proxy when set)
 * to a non-hearing model through real T3 Code on a throwaway project, asks a question that
 * can only be answered from the recording, settles every thread, and prints a table of results.
 * Never prints the proxy address or key.
 *
 * Usage:
 *   bun deploy/voice-live.ts [--sound-model antigravity/gemini-4-neon] [--words-model claudeAgent/claude-opus-5-6] [--voices /path/to/piper-models]
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import type { Server } from "../src/types.ts"

const realHome = (() => {
  try { return userInfo().homedir } catch { return homedir() }
})()
const homes = [...new Set([homedir(), realHome])]
const hasT3Runtime = (dir: string) => existsSync(join(dir, "userdata", "server-runtime.json"))

// Re-exec with an explicit OS environment so child shells (`bash -lc`) and `t3` see the real running T3 Code home
// and speech config even when the proof runner isolates HOME to an empty temporary directory, while Ichor's store
// stays completely isolated inside a throwaway directory.
if (process.env.ICHOR_VOICE_LIVE_RUN !== "1") {
  const work = mkdtempSync("/tmp/ichor-voice-live-")
  const ichorHome = join(work, "ichor")
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })

  const curT3 = join(homedir(), ".t3")
  const realT3 = join(realHome, ".t3")
  const useRealHome = !process.env.T3CODE_HOME && !hasT3Runtime(curT3) && hasT3Runtime(realT3)
  const t3Home = process.env.T3CODE_HOME ?? (useRealHome ? realT3 : curT3)

  let speechFile = process.env.SPEECH_FILE
  if (!process.env.SPEECH && !speechFile) {
    for (const h of homes) {
      const f = join(h, ".config", "ichor", "speech.json")
      if (existsSync(f)) { speechFile = f; break }
    }
  }

  const childEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) childEnv[k] = v
  }
  childEnv.ICHOR_VOICE_LIVE_RUN = "1"
  childEnv.ICHOR_VOICE_LIVE_WORK = work
  childEnv.ICHOR_HOME = ichorHome
  childEnv.ICHOR_EMPTY = "1"
  childEnv.T3CODE_HOME = t3Home
  if (useRealHome) childEnv.HOME = realHome
  if (speechFile) childEnv.SPEECH_FILE = speechFile

  const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2)], {
    cwd: process.cwd(),
    stdout: "inherit",
    stderr: "inherit",
    env: childEnv,
  })
  let code = 1
  try { code = await child.exited } finally { rmSync(work, { recursive: true, force: true }) }
  process.exit(code)
}

/** Finds piper / espeak-ng / uvx / nix bin dirs across /nix/store and standard user/system tool paths. */
function findTtsPathDirs(): string[] {
  const piperDirs: string[] = []
  const espeakDirs: string[] = []
  const uvDirs: string[] = []
  try {
    for (const entry of readdirSync("/nix/store")) {
      if (entry.endsWith(".drv")) continue
      const low = entry.toLowerCase()
      if (low.includes("piper")) {
        const bin = join("/nix/store", entry, "bin")
        if (existsSync(join(bin, "piper"))) piperDirs.push(bin)
      } else if (low.includes("espeak")) {
        const bin = join("/nix/store", entry, "bin")
        if (existsSync(join(bin, "espeak-ng"))) espeakDirs.push(bin)
      } else if (low.includes("-uv-")) {
        const bin = join("/nix/store", entry, "bin")
        if (existsSync(join(bin, "uvx"))) uvDirs.push(bin)
      }
    }
  } catch {}
  const standard = [
    ...homes.flatMap(h => [
      join(h, ".local", "bin"),
      join(h, ".cargo", "bin"),
      join(h, ".nix-profile", "bin"),
    ]),
    "/nix/var/nix/profiles/default/bin",
    "/run/current-system/sw/bin",
    "/usr/local/bin",
    "/usr/bin",
  ].filter(d => existsSync(d))
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of [...piperDirs, ...espeakDirs, ...uvDirs, ...standard]) {
    if (!seen.has(d)) { seen.add(d); out.push(d) }
  }
  return out
}

/** Finds an existing /tmp/ichor-voice-models-* directory that already holds both EN and PT Piper voice models. */
function findCachedVoicesDir(): string | undefined {
  for (const root of ["/tmp", ...homes.map(h => join(h, ".cache", "ichor"))]) {
    try {
      for (const entry of readdirSync(root)) {
        if (!entry.startsWith("ichor-voice-models")) continue
        const dir = join(root, entry)
        if (
          existsSync(join(dir, "en_US-lessac-medium.onnx"))
          && existsSync(join(dir, "en_US-lessac-medium.onnx.json"))
          && existsSync(join(dir, "pt_BR-faber-medium.onnx"))
          && existsSync(join(dir, "pt_BR-faber-medium.onnx.json"))
        ) {
          return dir
        }
      }
    } catch {}
  }
  return undefined
}

function parseArgs(argv: string[]) {
  let soundModel = "antigravity/gemini-4-neon"
  let wordsModel = "claudeAgent/claude-opus-5-6"
  let soundModelExplicit = false
  let wordsModelExplicit = false
  let voicesDir: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]!
    }
    if (a === "--sound-model") { soundModel = next(); soundModelExplicit = true }
    else if (a === "--words-model") { wordsModel = next(); wordsModelExplicit = true }
    else if (a === "--voices") voicesDir = next()
    else if (a === "-h" || a === "--help") {
      console.log("Usage: bun deploy/voice-live.ts [--sound-model provider/model] [--words-model provider/model] [--voices <dir>]")
      process.exit(0)
    }
  }
  return { soundModel, wordsModel, soundModelExplicit, wordsModelExplicit, voicesDir }
}

const args = parseArgs(process.argv.slice(2))
const work = process.env.ICHOR_VOICE_LIVE_WORK!
const audioDir = join(work, "audio")
mkdirSync(audioDir, { recursive: true, mode: 0o700 })

const { openStore, save, get } = await import("../src/store.ts")
const { keep } = await import("../src/media.ts")
const { speech, transcribe, VoiceRetryError } = await import("../src/speech.ts")
const { makerHearing, probeModel, readServerHearing } = await import("../src/hearing.ts")
const { bringFilesWithSound } = await import("../src/files.ts")
const t3 = await import("../src/t3.ts")

type Row = {
  lang: string
  model: string
  way: string
  wordsMs: string
  answerMs: string
  answer: string
}

type LiveCase = {
  id: string
  lang: "en" | "pt"
  sentence: string
  question: string
  wavBytes?: Uint8Array
  unavailableWhy?: string
}

const CASES: readonly LiveCase[] = [
  {
    id: "live-en",
    lang: "en",
    sentence: "The emerald submarine docked at pier forty two before sunrise.",
    question: "Where did the submarine dock and what color was it? Answer in one short sentence using only what was spoken. Do not use any tools.",
  },
  {
    id: "live-pt",
    lang: "pt",
    sentence: "O farol dourado acendeu na ilha dezenove durante a tempestade.",
    question: "Em qual ilha o farol acendeu e de que cor ele era? Responda em uma frase curta usando apenas o que foi falado. Não use nenhuma ferramenta.",
  },
]

async function waitDone(run: { server: string; thread: string; link: string; model: string; started: number }, timeoutMs = 90_000): Promise<string> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const l = await t3.look(run)
    if (l.state === "done") return l.text.replace(/\s+/g, " ").trim()
    if (l.state === "failed") return `FAILED: ${l.why ?? "unknown"}`
    await Bun.sleep(1_500)
  }
  return "TIMEOUT"
}

const settledRuns: { server: string; thread: string }[] = []
let server: Server | undefined

try {
  // 1. Synthesize English and Portuguese WAVs with deploy/voice/make.ts
  const setFile = join(work, "set.json")
  writeFileSync(setFile, JSON.stringify({
    version: 1,
    seed: 382026,
    names: [],
    recordings: CASES.map(c => ({
      id: c.id,
      description: `Live voice proof (${c.lang})`,
      language: c.lang,
      noise: { kind: "none" },
      segments: [{ voice: c.lang, text: c.sentence, pauseAfterMs: 300 }],
      literal: c.sentence,
      wanted: c.sentence,
      names: [],
      fillers: [],
    })),
  }, null, 2))

  const makeCmd = [process.execPath, join(import.meta.dir, "voice", "make.ts"), "--set", setFile, "--out", audioDir]
  const voicesDir = args.voicesDir ?? findCachedVoicesDir()
  if (voicesDir) makeCmd.push("--voices", voicesDir)
  const ttsDirs = findTtsPathDirs()
  const nixExtra = "experimental-features = nix-command flakes"
  const makeEnv: Record<string, string | undefined> = {
    ...process.env,
    PATH: ttsDirs.length ? `${ttsDirs.join(":")}:${process.env.PATH ?? ""}` : process.env.PATH,
    NIX_CONFIG: process.env.NIX_CONFIG ? `${process.env.NIX_CONFIG}\n${nixExtra}` : nixExtra,
  }
  const mk = Bun.spawnSync(makeCmd, { cwd: join(import.meta.dir, ".."), env: makeEnv, stdout: "inherit", stderr: "pipe" })
  const mkErr = mk.stderr.toString()
  if (mkErr) process.stderr.write(mkErr)

  let activeCases: LiveCase[]
  if (mk.exitCode === 0) {
    activeCases = CASES.map(c => {
      const wavPath = join(audioDir, `${c.id}.wav`)
      if (!existsSync(wavPath)) throw new Error(`Missing synthesized WAV: ${wavPath}`)
      return { ...c, wavBytes: new Uint8Array(readFileSync(wavPath)) }
    })
  } else if (/No synthetic TTS engine found/i.test(mkErr)) {
    const probePath = new URL("../src/hearing-probe.wav", import.meta.url)
    console.log("No synthetic TTS engine on this host; using committed English Piper WAV (src/hearing-probe.wav) and marking Portuguese not proven.")
    activeCases = [
      {
        id: "live-en",
        lang: "en",
        sentence: "Copper pelicans juggle seven velvet compasses.",
        question: "What animal and what object are mentioned, and how many? Answer in one short sentence using only what was spoken. Do not use any tools.",
        wavBytes: new Uint8Array(readFileSync(probePath)),
      },
      {
        ...CASES[1]!,
        unavailableWhy: "No synthetic TTS engine (piper/espeak-ng/nix/uv) on this host",
      },
    ]
  } else {
    throw new Error(`deploy/voice/make.ts exited with ${mk.exitCode}`)
  }

  // 2. Throwaway git repo and Ichor workspace
  const bareRepo = join(work, "bare.git")
  const seedRepo = join(work, "seed")
  const gi = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `
    git init -q --bare "${bareRepo}"
    git init -q "${seedRepo}"
    git -C "${seedRepo}" checkout -q -b main
    echo "voice live proof" > "${seedRepo}/README.md"
    git -C "${seedRepo}" -c user.name=Proof -c user.email=proof@localhost add README.md
    git -C "${seedRepo}" -c user.name=Proof -c user.email=proof@localhost commit -q -m init
    git -C "${seedRepo}" remote add origin "${bareRepo}"
    git -C "${seedRepo}" push -q origin main
  `], { stdout: "pipe", stderr: "pipe" })
  if (gi.exitCode !== 0) throw new Error(`git init failed: ${gi.stderr.toString()}`)

  await openStore()
  server = save("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 50 },
  })
  const proj = save("project", {
    id: "voice-live-proof",
    name: "Voice Live Proof",
    url: bareRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: args.soundModel,
      leader: args.soundModel,
      party: args.wordsModel,
      judge: args.wordsModel,
      helper: args.wordsModel,
    },
  })

  // 3. Verify running T3 Code server, read cache flags, and run real hearing probes for both models
  const effectiveT3Home = process.env.T3CODE_HOME ?? join(homedir(), ".t3")
  if (!hasT3Runtime(effectiveT3Home)) {
    throw new Error(`No running T3 Code server found at ${effectiveT3Home}; deploy/voice-live.ts requires a running T3 Code server.`)
  }
  const cacheRead = await readServerHearing(server)
  let soundModel = args.soundModel
  let wordsModel = args.wordsModel
  if (!args.soundModelExplicit && cacheRead.flags.size && !cacheRead.flags.has(soundModel)) {
    const keys = [...cacheRead.flags.keys()]
    const pick = keys.find(k => cacheRead.flags.get(k) === true && k.startsWith("antigravity/gemini"))
      ?? keys.find(k => cacheRead.flags.get(k) === true && makerHearing(k)?.yes === true)
    if (pick) soundModel = pick
  }
  if (!args.wordsModelExplicit && cacheRead.flags.size && !cacheRead.flags.has(wordsModel)) {
    const keys = [...cacheRead.flags.keys()]
    const pick = keys.find(k => k.startsWith("claudeAgent/") && makerHearing(k)?.yes === false)
      ?? keys.find(k => makerHearing(k)?.yes === false)
    if (pick) wordsModel = pick
  }

  const [soundProbe, wordsProbe] = [
    await probeModel(server, soundModel, { force: true }),
    await probeModel(server, wordsModel, { force: true }),
  ]
  const fmtProbe = (p: { real: string; ms?: number; why?: string }) =>
    `${p.real} (${p.ms ?? "-"} ms${p.real === "unknown" && p.why ? `, ${p.why}` : ""})`
  console.log(`Probes: ${soundModel} => ${fmtProbe(soundProbe)}, ${wordsModel} => ${fmtProbe(wordsProbe)}`)

  // Store the WAV files in throwaway Ichor media store
  const mediaByCase = new Map<string, string>()
  for (const c of activeCases) {
    if (!c.wavBytes) continue
    const doc = await keep(c.wavBytes, { name: `${c.id}.wav`, by: "owner", project: proj.id, type: "audio/wav" })
    mediaByCase.set(c.id, doc.id)
  }

  const runSoundCase = async (c: LiveCase): Promise<Row> => {
    if (c.unavailableWhy || !mediaByCase.has(c.id)) {
      return { lang: c.lang, model: soundModel, way: "not proven", wordsMs: "-", answerMs: "-", answer: c.unavailableWhy ?? "Missing audio" }
    }
    const mid = mediaByCase.get(c.id)!
    const brought = await bringFilesWithSound(server!, [mid], { model: soundModel, noteText: "" })
    if (brought.attachments.length !== 1 || brought.went[0]?.way !== "sound") throw new Error(`${c.lang}: no direct sound route`)
    const t0 = Date.now()
    const run = await t3.start(server!, proj, {
      title: `[VOICE-LIVE][SOUND][${c.lang.toUpperCase()}]`,
      model: soundModel,
      base: "origin/main",
      branch: `ichor/vl-sound-${c.lang}-${Date.now().toString(36)}`,
      message: `${c.question}\n\nAttached files:\n${brought.text}`,
      sound: { attachments: brought.attachments, buildFallback: async () => {
        throw new Error(`${c.lang}: sound upload failed, so direct hearing was not proven`)
      } },
    })
    settledRuns.push(run)
    const answer = await waitDone(run)
    return {
      lang: c.lang,
      model: soundModel,
      way: brought.went[0]?.way ?? "unknown",
      wordsMs: "-",
      answerMs: String(Date.now() - t0),
      answer: answer.slice(0, 140),
    }
  }

  const runWordsCasesSequential = async (): Promise<Row[]> => {
    const rows: Row[] = []
    const hasProxy = speech()
    for (const c of activeCases) {
      if (c.unavailableWhy || !mediaByCase.has(c.id)) {
        rows.push({ lang: c.lang, model: wordsModel, way: "not proven", wordsMs: "-", answerMs: "-", answer: c.unavailableWhy ?? "Missing audio" })
        continue
      }
      if (!hasProxy) {
        rows.push({
          lang: c.lang,
          model: wordsModel,
          way: "not proven",
          wordsMs: "-",
          answerMs: "-",
          answer: "SPEECH proxy is not configured",
        })
        continue
      }
      // Never let the parallel sound turn see the proxy transcript.
      const { id: mid } = await keep(c.wavBytes!, { name: `${c.id}.wav`, by: "owner", project: proj.id, type: "audio/wav" })
      const tw0 = Date.now()
      let words: string
      try {
        words = await transcribe(mid, { project: proj.id })
      } catch (e) {
        if (e instanceof VoiceRetryError) {
          rows.push({
            lang: c.lang,
            model: wordsModel,
            way: "not proven",
            wordsMs: "-",
            answerMs: "-",
            answer: `STT proxy temporarily unavailable (HTTP ${e.status})`,
          })
          continue
        }
        throw e
      }
      const wordsMs = Date.now() - tw0
      const cur = get("media", mid)
      if (cur) save("media", { ...cur, words })
      const brought = await bringFilesWithSound(server!, [mid], { model: wordsModel, noteText: "" })
      if (brought.attachments.length || brought.went[0]?.way !== "words") throw new Error(`${c.lang}: no proxy words delivered`)
      const ta0 = Date.now()
      const run = await t3.start(server!, proj, {
        title: `[VOICE-LIVE][WORDS][${c.lang.toUpperCase()}]`,
        model: wordsModel,
        base: "origin/main",
        branch: `ichor/vl-words-${c.lang}-${Date.now().toString(36)}`,
        message: `${c.question}\n${c.lang === "pt" ? "Use a transcrição abaixo como fonte." : "Use the transcript below as your source."}\n\n${brought.text}`,
      })
      settledRuns.push(run)
      const answer = await waitDone(run)
      rows.push({
        lang: c.lang,
        model: wordsModel,
        way: brought.went[0]?.way ?? "words",
        wordsMs: String(wordsMs),
        answerMs: String(Date.now() - ta0),
        answer: answer.slice(0, 140),
      })
    }
    return rows
  }

  // Run sound cases side by side with the sequential proxy cases (never competing on the same proxy slot).
  const results = await Promise.allSettled([
    runSoundCase(activeCases[0]!),
    runSoundCase(activeCases[1]!),
    runWordsCasesSequential(),
  ])

  // Finish all calls before settling their threads, even if one route failed.
  const value = <T>(r: PromiseSettledResult<T>): T => {
    if (r.status === "rejected") throw r.reason
    return r.value
  }
  const wordsRows = value(results[2])
  const table = [value(results[0]), wordsRows[0]!, value(results[1]), wordsRows[1]!]
  console.log("\n| Lang | Model | Way | Time to words (ms) | Time to answer (ms) | Answer |")
  console.log("| --- | --- | --- | ---: | ---: | --- |")
  for (const r of table) {
    console.log(`| ${r.lang} | ${r.model} | ${r.way} | ${r.wordsMs} | ${r.answerMs} | ${r.answer.replace(/\|/g, "\\|")} |`)
  }
  for (const [i, row] of table.entries()) {
    const route = i % 2 === 0 ? "sound" : "words"
    const correct = row.lang === "en"
      ? /\bemerald\b/i.test(row.answer) && /\b(?:42|forty[ -]two)\b/i.test(row.answer)
      : /\bdourad[oa]\b/i.test(row.answer) && /\b(?:19|dezenove|dezanove)\b/i.test(row.answer)
    if (row.way !== route || !correct || /^FAILED:/.test(row.answer)) {
      throw new Error(`${row.lang} ${route} was not proven. See the answer above.`)
    }
  }
} finally {
  for (const r of settledRuns) {
    await t3.settle(r, server).catch(() => {})
  }
}
