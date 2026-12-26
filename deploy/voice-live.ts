/**
 * Manual live proof for Quest 38 (never part of `bun run check`).
 * Uses committed English and Portuguese Piper recordings twice,
 * sends each as sound to a hearing model and as words (via the real SPEECH proxy when set)
 * to a non-hearing model through real T3 Code on a throwaway project, asks a question that
 * can only be answered from the recording, settles every thread, and prints a table of results.
 * Never prints the proxy address or key.
 *
 * Usage:
 *   bun deploy/voice-live.ts [--sound-model antigravity/gemini-4-neon] [--words-model claudeAgent/claude-opus-5-6]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import { liveCandidates, selectLiveModel } from "./voice/live-models.ts"
import { hide } from "../src/secret.ts"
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
  // The proof runner mounts a private /tmp. The separate T3 server must also
  // be able to fetch bare.git when it provisions a worktree.
  const work = mkdtempSync(join(homedir(), "ichor-voice-live-"))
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
  delete childEnv.TS_KEY
  delete childEnv.TS_KEY_FILE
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

function parseArgs(argv: string[]) {
  let soundModel = "antigravity/gemini-4-neon"
  let wordsModel = "claudeAgent/claude-opus-5-6"
  let soundModelExplicit = false
  let wordsModelExplicit = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]!
    }
    if (a === "--sound-model") { soundModel = next(); soundModelExplicit = true }
    else if (a === "--words-model") { wordsModel = next(); wordsModelExplicit = true }
    else if (a === "-h" || a === "--help") {
      console.log("Usage: bun deploy/voice-live.ts [--sound-model provider/model] [--words-model provider/model]")
      process.exit(0)
    }
  }
  return { soundModel, wordsModel, soundModelExplicit, wordsModelExplicit }
}

const args = parseArgs(process.argv.slice(2))
const work = process.env.ICHOR_VOICE_LIVE_WORK!
const { openStore, save } = await import("../src/store.ts")
const { keep } = await import("../src/media.ts")
const { speech, transcribe, VoiceRetryError } = await import("../src/speech.ts")
const { getHearing, makerHearing, probeModel, readServerHearing, scheduleProbe } = await import("../src/hearing.ts")
const { decideSound } = await import("../src/sound.ts")
const { bringFilesWithSound } = await import("../src/files.ts")
const t3 = await import("../src/t3.ts")

type LiveCase = {
  id: string
  lang: "en" | "pt"
  question: string
}

const CASES: readonly LiveCase[] = [
  {
    id: "live-en",
    lang: "en",
    // Piper en_US-lessac-medium: The emerald submarine docked at pier forty two before sunrise.
    question: "Where did the submarine dock and what color was it? Answer in one short sentence using only what was spoken. Do not use any tools.",
  },
  {
    id: "live-pt",
    lang: "pt",
    // Piper pt_BR-faber-medium: O farol dourado acendeu na ilha dezenove durante a tempestade.
    question: "Em qual ilha o farol acendeu e de que cor ele era? Responda em uma frase curta usando apenas o que foi falado. Não use nenhuma ferramenta.",
  },
]

async function waitDone(run: { server: string; thread: string; link: string; model: string; started: number }, timeoutMs = 90_000): Promise<string | null> {
  const { limitHit } = await import("../src/models.ts")
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const l = await t3.look(run)
    if (limitHit(l)) return null
    if (l.state === "done") return l.text.replace(/\s+/g, " ").trim()
    if (l.state === "failed") return `FAILED: ${l.why ?? "unknown"}`
    await Bun.sleep(1_500)
  }
  return "TIMEOUT"
}

const settledRuns: { server: string; thread: string }[] = []
let server: Server | undefined

try {
  // Throwaway git repo and Ichor workspace
  const bareRepo = join(work, "bare.git")
  const seedRepo = join(work, "seed")
  const gi = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `
    bareRepo=$1
    seedRepo=$2
    git init -q --bare "$bareRepo"
    git init -q "$seedRepo"
    git -C "$seedRepo" checkout -q -b main
    echo "voice live proof" > "$seedRepo/README.md"
    git -C "$seedRepo" -c user.name=Proof -c user.email=proof@localhost add README.md
    git -C "$seedRepo" -c user.name=Proof -c user.email=proof@localhost commit -q -m init
    git -C "$seedRepo" remote add origin "$bareRepo"
    git -C "$seedRepo" push -q origin main
  `, "voice-live", bareRepo, seedRepo], { stdout: "pipe", stderr: "pipe" })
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

  // Verify running T3 Code server, read cache flags, and run real hearing probes for both models
  const effectiveT3Home = process.env.T3CODE_HOME ?? join(homedir(), ".t3")
  if (!hasT3Runtime(effectiveT3Home)) {
    throw new Error(`Sound and words not proven. No running T3 Code server found at ${effectiveT3Home}; deploy/voice-live.ts requires a running T3 Code server.`)
  }
  // Register the shared project before the first sound and words deliveries race to add it.
  await t3.ready(server, proj)
  const { refreshModels } = await import("../src/catalog.ts")
  const [cache, catalog] = await Promise.all([readServerHearing(server), refreshModels()])
  const candidates = (preferred: string, explicit: boolean, sound: boolean) =>
    liveCandidates(preferred, explicit, sound, !!process.env.ICHOR_RENTED, catalog, cache.flags, key => makerHearing(key)?.yes)

  async function probe(model: string) {
    let result = await probeModel(server!, model, { force: true })
    if (result.real === "unknown" && /reach server|did not answer|too long/i.test(result.why ?? "")) {
      console.log(`${model}: ${result.why}. Retrying once in 2 seconds.`)
      await Bun.sleep(2_000)
      result = await probeModel(server!, model, { force: true, timeoutMs: 30_000 })
    }
    console.log(`${model}: ${result.real} (${result.ms ?? "-"} ms, ${result.why ?? "-"})`)
    return result
  }

  const soundModel = await selectLiveModel(candidates(args.soundModel, args.soundModelExplicit, true), "heard", probe)
  const wordsModel = await selectLiveModel(candidates(args.wordsModel, args.wordsModelExplicit, false), "not", probe)
  const fixtures = CASES.map(c => ({ ...c, bytes: readFileSync(join(import.meta.dir, "voice", c.id + ".wav")) }))

  async function deliver(c: typeof fixtures[number], way: "sound" | "words", round: number) {
    const sound = way === "sound"
    const model = sound ? soundModel : wordsModel
    let wordsMs = "-"
    let answerMs = "-"
    let answer = ""
    let correct = false
    try {
      if (model === null) {
        console.log(`| ${round} | ${c.lang} | - | ${way} | - | - | not measured | all probes at limit |`)
        return undefined
      }
      if (!model) throw new Error(`No available model passed the ${way} route probe on this server`)
      // Separate media IDs prevent the direct turn from seeing a proxy transcript.
      const doc = await keep(c.bytes, { name: c.id + ".wav", by: "owner", project: proj.id, type: "audio/wav" })
      if (!sound) {
        if (!speech()) throw new Error("SPEECH proxy is not configured")
        const before = Date.now()
        const hear = () => transcribe(doc.id, { project: proj.id })
        const words = await hear().catch(async e => {
          if (!(e instanceof VoiceRetryError) || e.status !== 503 || e.retry > 3) throw e
          await Bun.sleep(e.retry * 1000)
          return hear()
        })
        wordsMs = String(Date.now() - before)
        if (!words.trim()) throw new Error("Empty proxy transcript")
        save("media", { ...doc, words })
      }
      const brought = await bringFilesWithSound(server!, [doc.id], {
        model,
        noteText: "",
        directSound: { decideSound, getHearing, scheduleProbe },
      })
      if (brought.attachments.length !== (sound ? 1 : 0) || brought.went[0]?.way !== way) {
        throw new Error(brought.went[0]?.why ?? "Missing delivery route")
      }
      const source = sound ? "Attached files:" : c.lang === "pt"
        ? "Use a transcrição abaixo como fonte." : "Use the transcript below as your source."
      const start = Date.now()
      const run = await t3.start(server!, proj, {
        title: `[VOICE-LIVE][${round}][${way}][${c.lang}]`,
        model,
        base: "origin/main",
        branch: `ichor/vl-${way}-${c.lang}-${start.toString(36)}`,
        message: `${c.question}\n\n${source}\n${brought.text}`,
        sound: sound ? {
          attachments: brought.attachments,
          buildFallback: async () => { throw new Error("Sound upload failed") },
        } : undefined,
      })
      settledRuns.push(run)
      const result = await waitDone(run)
      if (result === null) {
        console.log(`| ${round} | ${c.lang} | ${model} | ${way} | ${wordsMs} | - | not measured | model at limit |`)
        return undefined
      }
      answer = result
      answerMs = String(Date.now() - start)
      correct = !/^FAILED:/.test(answer) && (c.lang === "en"
        ? /\bemerald\b/i.test(answer) && /\b(?:42|forty[ -]two)\b/i.test(answer)
        : /\bdourad[oa]\b/i.test(answer) && /\b(?:19|dezenove|dezanove)\b/i.test(answer))
    } catch (e) {
      answer = e instanceof Error ? e.message : "Delivery failed"
    }
    const detail = hide(answer).replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 300)
    console.log(`| ${round} | ${c.lang} | ${model ?? "-"} | ${way} | ${wordsMs} | ${answerMs} | ${correct ? "correct" : "not proven"} | ${detail} |`)
    return correct
  }

  console.log("| Run | Lang | Model | Way | Words (ms) | Answer (ms) | Result | Answer or reason |")
  console.log("| --- | --- | --- | --- | ---: | ---: | --- | --- |")
  let failures = 0
  for (const round of [1, 2]) {
    for (const c of fixtures) {
      const results = await Promise.all([deliver(c, "sound", round), deliver(c, "words", round)])
      failures += results.filter(ok => ok === false).length
    }
  }
  if (failures) throw new Error(`${failures} of 8 voice deliveries not proven. See the results above.`)
} finally {
  for (const r of settledRuns) {
    await t3.settle(r, server).catch(() => {})
  }
}
