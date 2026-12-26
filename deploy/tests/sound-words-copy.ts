/**
 * Regression test for skipping unnecessary audio transfers in bringFilesWithSound()
 * when directSound routing already determines a words-only route:
 * - Known non-hearing model with pending words makes zero audio copies, receives
 *   arriving words, and times out promptly when words remain missing.
 * - Untested (unknown) model makes zero audio copies while still scheduling a probe.
 * - Hearing model still copies its recording with exact bytes, enforces batch caps
 *   without copying rejected files, respects forceWords, and handles copy failure.
 * - Mixed non-audio and words-only audio preserves ordering while copying only non-audio.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { run as runServer } from "../../src/servers.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

const root = process.env.ICHOR_SOUND_WORDS_COPY_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-sound-words-copy-")
  mkdirSync(join(tmp, "ichor-home"), { recursive: true, mode: 0o700 })
  mkdirSync(join(tmp, "t3"), { recursive: true, mode: 0o700 })

  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: join(tmp, "ichor-home"),
      T3CODE_HOME: join(tmp, "t3"),
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      ICHOR_SOUND_WORDS_COPY_ROOT: tmp,
      __NIXOS_SET_ENVIRONMENT_DONE: "1",
      ...(process.env.USER ? { USER: process.env.USER } : {}),
    },
  })
  let code = 1
  try {
    code = await child.exited
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(code)
}

const { openStore, save, get } = await import("../../src/store.ts")
const { keep } = await import("../../src/media.ts")
const { encodeWav, SAMPLE_RATE } = await import("../../src/wav.ts")
const { run: realRun } = await import("../../src/servers.ts")
const { getHearing, setHearingRecord } = await import("../../src/hearing.ts")
const { decideSound, MAX_ATTACHMENTS_PER_MESSAGE } = await import("../../src/sound.ts")
const { bringFilesWithSound } = await import("../../src/files.ts")

await openStore()

function makeToneWav(seconds: number): Uint8Array {
  const n = Math.round(SAMPLE_RATE * seconds)
  const samples = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * 0.25 * 32767)
  }
  return encodeWav(samples, SAMPLE_RATE)
}

function parseRels(input?: string): string[] {
  if (!input) return []
  return input
    .split("\n")
    .filter(l => l.startsWith("FILE "))
    .map(l => l.slice("FILE ".length))
}

const server = save("server", {
  id: "local",
  ssh: null,
  on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 50 },
})

const NON_HEARING_MODEL = "claudeAgent/claude-opus-5-6:medium"
const HEARING_MODEL = "antigravity/gemini-4-neon:high"
const UNKNOWN_MODEL = "antigravity/untested-model:medium"

setHearingRecord(server.id, NON_HEARING_MODEL, {
  t3: false,
  maker: false,
  real: "not",
  at: Date.now(),
  ms: 210,
  why: "Did not hear the test recording",
})
setHearingRecord(server.id, HEARING_MODEL, {
  t3: true,
  maker: true,
  real: "heard",
  at: Date.now(),
  ms: 240,
  why: "Heard the test recording",
})
setHearingRecord(server.id, UNKNOWN_MODEL, {
  t3: true,
  maker: true,
  real: "unknown",
})

type RunCall = { id: string; rels: string[] }
const runCalls: RunCall[] = []
const spyRun: typeof runServer = async (srv, script, env, input, timeoutMs) => {
  runCalls.push({ id: env?.ID ?? "", rels: parseRels(input) })
  return realRun(srv, script, env, input, timeoutMs)
}

const probed: string[] = []
const directSound = {
  decideSound,
  getHearing,
  scheduleProbe: (_s: typeof server | undefined, modelStr: string) => {
    probed.push(modelStr)
  },
}

// 1. Known non-hearing model with pending words that arrive while waiting -> zero audio copies.
const lateDoc = await keep(makeToneWav(0.8), { name: "late.wav", by: "owner", project: "p1", type: "audio/wav" })
save("media", { ...lateDoc, hearing: Date.now() })
setTimeout(() => {
  const cur = get("media", lateDoc.id)
  if (cur) save("media", { ...cur, words: "Arrived while waiting.", hearing: undefined })
}, 80)

runCalls.length = 0
const lateRes = await bringFilesWithSound(server, [lateDoc.id], {
  model: NON_HEARING_MODEL,
  noteText: "",
  waitMs: 3_000,
  directSound,
  run: spyRun,
})
need(runCalls.length === 0, `Known non-hearing model must not transfer audio before waiting, got ${JSON.stringify(runCalls)}`)
need(!existsSync(join(root, "ichor", "media", lateDoc.id)), "Non-hearing route must not copy recording onto server")
need(lateRes.attachments.length === 0, `Non-hearing route must not attach sound: ${JSON.stringify(lateRes.attachments)}`)
need(
  lateRes.went.length === 1
    && lateRes.went[0]?.media === lateDoc.id
    && lateRes.went[0]?.way === "words"
    && lateRes.went[0]?.why === "Model does not hear sound",
  `Unexpected arriving-words went entry: ${JSON.stringify(lateRes.went)}`,
)
need(
  lateRes.text.includes("Arrived while waiting.") && lateRes.text.includes("words only — Model does not hear sound"),
  `Arriving words missing from non-hearing output: ${lateRes.text}`,
)

// 2. Known non-hearing model with pending words that never arrive -> zero audio copies and prompt timeout.
const missingDoc = await keep(makeToneWav(0.8), { name: "stuck-late.wav", by: "owner", project: "p1", type: "audio/wav" })
save("media", { ...missingDoc, hearing: Date.now() })

runCalls.length = 0
const waitStart = Date.now()
const timeoutRes = await bringFilesWithSound(server, [missingDoc.id], {
  model: NON_HEARING_MODEL,
  noteText: "",
  waitMs: 150,
  directSound,
  run: spyRun,
})
const waitElapsed = Date.now() - waitStart
need(runCalls.length === 0, `Timed-out words-only route must not transfer audio, got ${JSON.stringify(runCalls)}`)
need(waitElapsed >= 120 && waitElapsed < 2_000, `Expected wait to finish near timeout, took ${waitElapsed}ms`)
need(timeoutRes.attachments.length === 0, "Timed-out words-only route must not attach sound")
need(
  timeoutRes.went.length === 1
    && timeoutRes.went[0]?.media === missingDoc.id
    && timeoutRes.went[0]?.way === "none"
    && timeoutRes.went[0]?.why === "Words are missing",
  `Unexpected missing-words went entry: ${JSON.stringify(timeoutRes.went)}`,
)
need(
  timeoutRes.text.includes("words are missing") && timeoutRes.text.includes("no sound or words sent"),
  `Missing words output incorrect: ${timeoutRes.text}`,
)

// 3. Untested (unknown) model makes zero audio copies and still schedules a hearing probe.
const unknownDoc = await keep(makeToneWav(0.5), { name: "unknown-model.wav", by: "owner", project: "p1", type: "audio/wav" })
save("media", { ...unknownDoc, words: "Probe scheduled in background." })

runCalls.length = 0
probed.length = 0
const unknownRes = await bringFilesWithSound(server, [unknownDoc.id], {
  model: UNKNOWN_MODEL,
  noteText: "",
  directSound,
  run: spyRun,
})
need(runCalls.length === 0, `Untested model must not copy audio before probe result, got ${JSON.stringify(runCalls)}`)
need(probed.length === 1 && probed[0] === UNKNOWN_MODEL, `Expected one hearing probe for ${UNKNOWN_MODEL}, got ${JSON.stringify(probed)}`)
need(
  unknownRes.attachments.length === 0
    && unknownRes.went[0]?.way === "words"
    && unknownRes.went[0]?.why === "Model has not been tested for sound yet"
    && unknownRes.text.includes("Probe scheduled in background."),
  `Untested model route broke: ${JSON.stringify(unknownRes)}`,
)

// 4. Mixed non-audio + words-only audio preserves order and copies only the non-audio file.
const noteDoc = await keep(new TextEncoder().encode("Companion text note."), { name: "note.txt", by: "owner", project: "p1", type: "text/plain" })
runCalls.length = 0
const mixedRes = await bringFilesWithSound(server, [lateDoc.id, noteDoc.id], {
  model: NON_HEARING_MODEL,
  noteText: "",
  directSound,
  run: spyRun,
})
need(
  runCalls.length === 1 && runCalls[0]?.id === noteDoc.id,
  `Expected only non-audio file to copy in mixed message, got ${JSON.stringify(runCalls)}`,
)
const idxAudio = mixedRes.text.indexOf("late.wav")
const idxNote = mixedRes.text.indexOf("note.txt")
need(idxAudio >= 0 && idxNote > idxAudio, `Mixed media ordering broke:\n${mixedRes.text}`)
need(mixedRes.text.includes("Companion text note."), `Non-audio excerpt missing:\n${mixedRes.text}`)

// 5. Hearing model still copies its recording with exact SHA-256 bytes, respects forceWords, and handles copy failure.
const heardBytes = makeToneWav(0.8)
const heardSha = sha256(heardBytes)
const heardDoc = await keep(heardBytes, { name: "heard.wav", by: "owner", project: "p1", type: "audio/wav" })
save("media", { ...heardDoc, words: "Direct sound delivery works." })

runCalls.length = 0
const heardRes = await bringFilesWithSound(server, [heardDoc.id], {
  model: HEARING_MODEL,
  noteText: "",
  directSound,
  run: spyRun,
})
need(
  runCalls.length === 1 && runCalls[0]?.id === heardDoc.id && runCalls[0]?.rels.join(",") === "heard.wav",
  `Hearing model must copy its recording once, got ${JSON.stringify(runCalls)}`,
)
need(
  heardRes.attachments.length === 1
    && heardRes.attachments[0]?.name === "heard.wav"
    && heardRes.attachments[0]?.sizeBytes === heardBytes.byteLength,
  `Hearing model missing sound attachment: ${JSON.stringify(heardRes.attachments)}`,
)
const copiedPath = heardRes.attachments[0]!.path
need(existsSync(copiedPath) && sha256(readFileSync(copiedPath)) === heardSha, `Copied recording SHA-256 mismatch at ${copiedPath}`)
need(
  heardRes.went.length === 1
    && heardRes.went[0]?.way === "sound"
    && heardRes.went[0]?.why === "Sent as sound"
    && heardRes.text.includes("sent as sound")
    && heardRes.text.includes("Direct sound delivery works."),
  `Hearing model output unexpected: ${JSON.stringify(heardRes)}`,
)

runCalls.length = 0
const forcedRes = await bringFilesWithSound(server, [heardDoc.id], {
  model: HEARING_MODEL,
  noteText: "",
  forceWords: true,
  directSound,
  run: spyRun,
})
need(runCalls.length === 0, `forceWords must skip audio transfer, got ${JSON.stringify(runCalls)}`)
need(
  forcedRes.attachments.length === 0
    && forcedRes.went[0]?.way === "words"
    && forcedRes.went[0]?.why === "Previous sound attempt failed; sending words",
  `forceWords decision unexpected: ${JSON.stringify(forcedRes)}`,
)

let failAttempts = 0
const failRes = await bringFilesWithSound(server, [heardDoc.id], {
  model: HEARING_MODEL,
  noteText: "",
  directSound,
  run: async () => {
    failAttempts++
    return { ok: false, out: "", err: "Transfer failed." }
  },
})
need(failAttempts === 1, `Expected one transfer attempt on hearing copy failure, got ${failAttempts}`)
need(
  failRes.attachments.length === 0
    && failRes.went.length === 1
    && failRes.went[0]?.way === "words"
    && failRes.went[0]?.why === "Could not copy audio to server; sent words instead"
    && failRes.text.includes("Direct sound delivery works."),
  `Copy failure fallback broke: ${JSON.stringify(failRes)}`,
)

// 6. Per-message attachment count limit copies only the allowed 8 recordings and skips the 9th.
const batchIds: string[] = []
for (let i = 0; i < MAX_ATTACHMENTS_PER_MESSAGE + 1; i++) {
  const doc = await keep(makeToneWav(0.1), { name: `clip-${i}.wav`, by: "owner", project: "p1", type: "audio/wav" })
  save("media", { ...doc, words: `Clip number ${i}.` })
  batchIds.push(doc.id)
}
const stubCalls: string[] = []
const stubRun: typeof runServer = async (_srv, _script, env = {}) => {
  const id = env.ID ?? ""
  stubCalls.push(id)
  return { ok: true, out: `@media_dir /tmp/stub-media/${id}\n`, err: "" }
}
const batchRes = await bringFilesWithSound(server, batchIds, {
  model: HEARING_MODEL,
  noteText: "",
  directSound,
  run: stubRun,
})
need(
  stubCalls.length === MAX_ATTACHMENTS_PER_MESSAGE
    && !stubCalls.includes(batchIds[MAX_ATTACHMENTS_PER_MESSAGE]!),
  `Expected exactly ${MAX_ATTACHMENTS_PER_MESSAGE} audio copies under batch cap, got ${JSON.stringify(stubCalls)}`,
)
need(batchRes.attachments.length === MAX_ATTACHMENTS_PER_MESSAGE, `Expected ${MAX_ATTACHMENTS_PER_MESSAGE} attachments, got ${batchRes.attachments.length}`)
need(
  batchRes.went.length === MAX_ATTACHMENTS_PER_MESSAGE + 1
    && batchRes.went.slice(0, MAX_ATTACHMENTS_PER_MESSAGE).every(w => w.way === "sound")
    && batchRes.went[MAX_ATTACHMENTS_PER_MESSAGE]?.way === "words"
    && batchRes.went[MAX_ATTACHMENTS_PER_MESSAGE]?.why === "Too many sound files in one message",
  `Batch cap went entries unexpected: ${JSON.stringify(batchRes.went)}`,
)

console.log("sound-words-copy: ok")
