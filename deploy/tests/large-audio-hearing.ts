/**
 * Regression test for large (>25 MB) non-WAV audio attachments:
 * 1. Server `recorded()` registers pending `Media.hearing` immediately and `wakeLateVoice()` does not wipe it.
 * 2. A words-only recipient (`bringFilesWithSound`) waits for browser-split WAV pieces instead of delivering without words.
 * 3. Browser decode failure (`POST /media/<id>/words?failed=1`) clears `Media.hearing` and unblocks waiters immediately.
 * 4. Composer `runAttach()` keeps the tray entry `ready: false` until `runLargeAudioWords()` finishes.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { run as runServer } from "../../src/servers.ts"
import type { Server } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const TRANSCRIPT = "Deploy the new audio pipeline after tests pass."
const STT_TOKEN = "large-audio-test-token"

const root = process.env.ICHOR_LARGE_AUDIO_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-large-audio-test-")
  const stt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r): Promise<Response> {
      const p = new URL(r.url).pathname
      if (p !== "/audio/transcriptions") return new Response("not found", { status: 404 })
      if (r.headers.get("authorization") !== `Bearer ${STT_TOKEN}`) {
        return new Response("unauthorized", { status: 401 })
      }
      await r.formData()
      return Response.json({
        text: TRANSCRIPT,
        language: "en",
        segments: [
          {
            text: TRANSCRIPT,
            no_speech_prob: 0.01,
            avg_logprob: -0.1,
            compression_ratio: 1.0,
          },
        ],
      })
    },
  })

  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor-home`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${stt.port}`, token: STT_TOKEN }),
      ICHOR_LARGE_AUDIO_TEST_ROOT: tmp,
    },
  })

  let code = 1
  try {
    code = await child.exited
  } finally {
    stt.stop(true)
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(code)
}

const { openKey } = await import("../../src/auth.ts")
const { bringFilesWithSound } = await import("../../src/files.ts")
const { drop, keep } = await import("../../src/media.ts")
const { get, home } = await import("../../src/store.ts")
const { mediaWordsPiece, recorded, waitForWords, wakeLateVoice } = await import("../../src/voice.ts")
const { encodeWav, SAMPLE_RATE } = await import("../../src/wav.ts")

const ownerKey = readFileSync(`${home}/key`, "utf8").trim()
const ownerSetCookie = openKey(ownerKey)
need(ownerSetCookie, "Failed to create owner test session.")
const ownerCookie = ownerSetCookie.split(";")[0]!
const ownerMe: Me = { id: "owner", owner: true, session: "large-audio-test" }

// 27,522,000-byte MP3 (> 25 MB proxy limit, non-WAV).
const LARGE_MP3_BYTES = 27_522_000
const mp3 = new Uint8Array(LARGE_MP3_BYTES)
mp3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00])

// 0.5 s 16 kHz mono WAV piece with an audible 440 Hz tone (passes silence check).
const tone = new Float32Array(SAMPLE_RATE / 2)
for (let i = 0; i < tone.length; i++) {
  tone[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE)
}
const wavPiece = encodeWav(tone, SAMPLE_RATE)

// 1. Upload + recorded() registers pending Media.hearing and wakeLateVoice() keeps it pending.
const stored = await keep(mp3, { name: "long-voice.mp3", by: ownerMe.id, type: "audio/mpeg" })
need(stored.type === "audio/mpeg", `Expected audio/mpeg, got ${stored.type}`)
need(stored.size === LARGE_MP3_BYTES, `Expected ${LARGE_MP3_BYTES} bytes, got ${stored.size}`)

const afterRecorded = await recorded(stored, ownerMe, undefined, null)
need(typeof afterRecorded.hearing === "number", "recorded() must set Media.hearing for >25 MB non-WAV audio.")
need(typeof get("media", stored.id)?.hearing === "number", "Stored Media doc must keep hearing pending.")

wakeLateVoice()
await Bun.sleep(100)
need(typeof get("media", stored.id)?.hearing === "number", "wakeLateVoice() must not clear pending hearing for browser-split audio.")

// 2. Words-only route waits for browser-split pieces and receives the transcript.
const server: Server = { id: "s-large-audio", ssh: null, on: true }
let copyDone = false
const stubRun: typeof runServer = async (_server, _script, env = {}) => {
  copyDone = true
  return { ok: true, out: `@media_dir /tmp/ichor-media/${env.ID ?? "x"}\n`, err: "" }
}

let settled = false
const pendingBring = bringFilesWithSound(server, [stored.id], {
  model: "claudeAgent/claude-opus-5-6:medium",
  waitMs: 5_000,
  run: stubRun,
}).then(res => {
  settled = true
  return res
})

for (let i = 0; !copyDone && i < 500; i++) await Bun.sleep(10)
need(copyDone, "bringFilesWithSound did not copy the large MP3.")
await Bun.sleep(150)
need(!settled, "Words-only route must wait for pending browser-split transcription instead of proceeding without words.")

const pieceUrl = new URL(`http://127.0.0.1/media/${stored.id}/words?n=0&of=1&overlap=0`)
const pieceReq = new Request(pieceUrl.toString(), {
  method: "POST",
  headers: { cookie: ownerCookie, "content-type": "audio/wav" },
  body: wavPiece,
})
const pieceRes = await mediaWordsPiece(pieceReq, pieceUrl, stored.id, true, () => {})
need(pieceRes.ok, `Expected piece upload to succeed, got ${pieceRes.status}: ${await pieceRes.text()}`)

const brought = await pendingBring
need(brought.attachments.length === 0, "Words-only model must not receive a direct audio attachment.")
need(brought.went.length === 1 && brought.went[0]?.way === "words", `Expected went way=words, got ${JSON.stringify(brought.went)}`)
need(brought.text.includes(TRANSCRIPT), `Expected transcript in words-only prompt text, got: ${brought.text}`)
need(get("media", stored.id)?.hearing === undefined, "Media.hearing must clear once all pieces finish.")
need(get("media", stored.id)?.words?.includes(TRANSCRIPT), "Media.words must store the finished transcript.")

// 3. Browser decode failure (?failed=1) clears Media.hearing and unblocks waitForWords() right away.
const stored2 = await keep(mp3, { name: "corrupt-long.mp3", by: ownerMe.id, type: "audio/mpeg" })
const rec2 = await recorded(stored2, ownerMe, undefined, null)
need(typeof rec2.hearing === "number", "Second large MP3 must register pending hearing.")

const startedWait = Date.now()
const waiting = waitForWords(stored2.id, 5_000)
await Bun.sleep(50)

const failUrl = new URL(`http://127.0.0.1/media/${stored2.id}/words?failed=1`)
const failReq = new Request(failUrl.toString(), {
  method: "POST",
  headers: { cookie: ownerCookie },
})
const failRes = await mediaWordsPiece(failReq, failUrl, stored2.id, true, () => {})
need(failRes.ok, `Expected ?failed=1 to succeed, got ${failRes.status}: ${await failRes.text()}`)

const waited = await waiting
const elapsed = Date.now() - startedWait
need(waited === undefined, `Expected undefined words on decode failure, got ${JSON.stringify(waited)}`)
need(elapsed < 2_500, `Expected waitForWords() to unblock promptly after ?failed=1, took ${elapsed}ms`)
need(get("media", stored2.id)?.hearing === undefined, "Media.hearing must clear after ?failed=1.")

// 4. Composer holds ready=false while browser decoding/splitting runs and only marks ready=true afterward.
const composerSrc = readFileSync(`${import.meta.dir}/../../src/web/composer.tsx`, "utf8")
const runAttachStart = composerSrc.indexOf("function runAttach(")
const uploadStart = composerSrc.indexOf("function upload(", runAttachStart)
need(runAttachStart >= 0 && uploadStart > runAttachStart, "Could not locate runAttach() in src/web/composer.tsx.")
const runAttachBody = composerSrc.slice(runAttachStart, uploadStart)
const needsIdx = runAttachBody.indexOf("needsBrowserWords(")
const passthroughIdx = runAttachBody.indexOf("patch(chat, key, x)")
need(needsIdx >= 0 && passthroughIdx > needsIdx, "runAttach() must intercept needsBrowserWords() before passing ready=true through.")
need(runAttachBody.includes("ready: false") && runAttachBody.includes("runLargeAudioWords("), "runAttach() must keep ready=false while runLargeAudioWords() runs.")

const runLargeStart = composerSrc.indexOf("function runLargeAudioWords(")
need(runLargeStart >= 0 && runLargeStart < runAttachStart, "Could not locate runLargeAudioWords() in src/web/composer.tsx.")
const runLargeBody = composerSrc.slice(runLargeStart, runAttachStart)
need(runLargeBody.includes("ready: true") && runLargeBody.includes("clearLargeAudioHearing("), "runLargeAudioWords() must mark ready=true only after transcription settles and clear server hearing on failure.")

await Promise.all([drop(stored.id), drop(stored2.id)])
console.log("large-audio-hearing: ok")
