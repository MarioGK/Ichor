/**
 * Unit, SSR, and static checks for voice messages on the page:
 * - peaks computation & normalization (64 ints 0..100)
 * - choosing 16 kHz mono WAV vs original browser blob (voice.whole)
 * - time formatting (visual & spoken)
 * - playback speed cycling & parsing (1x, 1.5x, 2x)
 * - delivery lines from Message.went and Run.went (plain model names, no raw errors, joined on quest page, Angel not Judge)
 * - words below player (voice message no duplicate, attached file folded, hearing status, empty words)
 * - model selector sound mark & details line
 * - browser-side WAV piece planning for non-WAV sound files > 25 MB (pieces < 4 MiB & <= 130 s)
 * - SSR rendering checks (preload="none", playsInline, role="slider", aria-valuetext, no <i> inside VoicePlayer)
 * - static checks: single getUserMedia call across src/, dark-only CSS, no "T3 Code" in models.tsx
 */
import { Glob } from "bun"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ModelList } from "../../src/model-list.ts"
import { MEDIA_PIECE_MAX } from "../../src/speech.ts"
import type { Media, Run, Went } from "../../src/types.ts"
import { formatModelSoundLine, ModelPick, type CatalogModel, type ModelsHook } from "../../src/web/models.tsx"
import {
  chooseRecording,
  computePeaks,
  formatClock,
  formatDurationClock,
  formatQuestWent,
  formatSpeed,
  formatWent,
  needsBrowserWords,
  nextSpeed,
  normalizePeaks,
  parseSpeed,
  PEAKS_COUNT,
  planWavPieces,
  PROXY_MAX_BYTES,
  SoundAttachment,
  SPEEDS,
  spokenSeconds,
  spokenTime,
  VoicePlayer,
  wordsState,
} from "../../src/web/voice-message.tsx"
import { serializeTrayFiles } from "../../src/web/chip.tsx"
import { decodeWav, encodeWav, SAMPLE_RATE } from "../../src/web/voice/wav.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// IndexedDB already restores an unfinished take. A second placeholder would block sending after reload.
{
  const take = { key: "take", name: "voice.wav", type: "audio/wav", size: 2000, part: 0, ready: false, takeId: "one" }
  const saved = serializeTrayFiles([
    { ...take, voicePending: true },
    { ...take, key: "ordinary", takeId: undefined },
    { ...take, key: "uploaded", ready: true, id: "stored", seconds: 1, peaks: [13, 44] },
  ])
  need(saved.length === 2 && saved[0]?.pending === true && saved[1]?.id === "stored" && saved[1]?.seconds === 1,
    `Reload must restore one copy per attachment: ${JSON.stringify(saved)}`)
}

function makeTone(seconds: number, amp = 0.5, freq = 220): Float32Array {
  const n = Math.round(seconds * SAMPLE_RATE)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE)
  }
  return out
}

// =========================================================================
// 1. Peaks computation & normalization
// =========================================================================
{
  need(computePeaks(new Float32Array(0)).length === 0, "empty samples must return []")

  const silent = new Float32Array(SAMPLE_RATE)
  const silentPeaks = computePeaks(silent)
  need(silentPeaks.length === PEAKS_COUNT, `expected ${PEAKS_COUNT} peaks, got ${silentPeaks.length}`)
  need(silentPeaks.every(p => p === 0), "silence peaks must all be 0")

  // Rising envelope: second half louder than first half
  const env = new Float32Array(SAMPLE_RATE * 2)
  for (let i = 0; i < env.length; i++) {
    const amp = i < env.length / 2 ? 0.2 : 0.9
    env[i] = amp * Math.sin((2 * Math.PI * 300 * i) / SAMPLE_RATE)
  }
  const envPeaks = computePeaks(env)
  need(envPeaks.length === 64, `expected 64 peaks, got ${envPeaks.length}`)
  need(envPeaks.every(p => Number.isInteger(p) && p >= 0 && p <= 100), "peaks must be integers in 0..100")
  need(envPeaks[4]! >= 15 && envPeaks[4]! <= 25, `quiet half peak out of range: ${envPeaks[4]}`)
  need(envPeaks[56]! >= 85 && envPeaks[56]! <= 95, `loud half peak out of range: ${envPeaks[56]}`)

  // Short buffer (< 64 samples)
  const tiny = computePeaks(new Float32Array([0, 0.5, -1, 0.25]))
  need(tiny.length === 4 && tiny[2] === 100 && tiny[1] === 50, `tiny peaks mismatch: ${JSON.stringify(tiny)}`)

  // normalizePeaks clamps, strips non-finite, caps at 64
  need(normalizePeaks(undefined) === undefined, "undefined peaks -> undefined")
  need(normalizePeaks([]) === undefined, "empty peaks -> undefined")
  const norm = normalizePeaks([-10, 0, 50.6, 140, Number.NaN, ...Array(80).fill(33)])
  need(norm && norm.length === 64, `normalizePeaks must cap at 64, got ${norm?.length}`)
  need(norm![0] === 0 && norm![2] === 51 && norm![3] === 100, `normalizePeaks clamping wrong: ${JSON.stringify(norm?.slice(0, 5))}`)
}

// =========================================================================
// 2. Choosing 16 kHz mono WAV vs original browser blob
// =========================================================================
{
  const since = Date.parse("2026-12-25T15:00:00.000Z")
  const pcm = makeTone(1.5, 0.4)
  const webmBlob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])], { type: "audio/webm;codecs=opus" })

  // Worklet ran (whole: false): MUST produce 16 kHz mono WAV + seconds + 64 peaks even when webm exists
  const chosenWav = chooseRecording({ whole: false, pcm, media: webmBlob, mediaType: "audio/webm", since, seconds: 1 })
  need(chosenWav.blob && chosenWav.type === "audio/wav", `expected audio/wav, got ${chosenWav.type}`)
  need(chosenWav.name === "voice-2026-12-25T15-00-00.wav", `unexpected wav name: ${chosenWav.name}`)
  need(chosenWav.seconds === 1.5, `expected exact 1.5s, got ${chosenWav.seconds}`)
  need(chosenWav.peaks?.length === 64, `expected 64 peaks, got ${chosenWav.peaks?.length}`)
  const wavBytes = new Uint8Array(await chosenWav.blob.arrayBuffer())
  const dec = decodeWav(wavBytes)
  need(dec.sampleRate === 16_000 && dec.channels === 1 && dec.samples.length === pcm.length, "chosen WAV must be 16 kHz mono")

  // Worklet unavailable (whole: true): MUST send original browser blob
  const chosenOrig = chooseRecording({ whole: true, pcm, media: webmBlob, mediaType: "audio/webm;codecs=opus", since, seconds: 2 })
  need(chosenOrig.blob && chosenOrig.type === "audio/webm", `expected audio/webm for whole fallback, got ${chosenOrig.type}`)
  need(chosenOrig.name === "voice-2026-12-25T15-00-00.webm", `unexpected fallback name: ${chosenOrig.name}`)
  need(chosenOrig.peaks === undefined, "whole fallback must not invent peaks")
  need(chosenOrig.seconds === 2, `expected seconds=2 on fallback, got ${chosenOrig.seconds}`)

  // Safari mp4 fallback
  const mp4Blob = new Blob([new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])], { type: "audio/mp4" })
  const chosenMp4 = chooseRecording({ whole: true, media: mp4Blob, mediaType: "audio/mp4", since })
  need(chosenMp4.name?.endsWith(".m4a") && chosenMp4.type === "audio/mp4", `unexpected mp4 fallback: ${JSON.stringify(chosenMp4)}`)

  // Empty inputs -> {}
  const empty = chooseRecording({ whole: false, since })
  need(!empty.blob && !empty.name, "empty recording should return empty object")
}

// =========================================================================
// 3. Times (visual & spoken)
// =========================================================================
{
  need(formatClock(undefined) === "0:00", "undefined -> 0:00")
  need(formatClock(-4) === "0:00", "negative -> 0:00")
  need(formatClock(Number.NaN) === "0:00", "NaN -> 0:00")
  need(formatClock(0) === "0:00", "0 -> 0:00")
  need(formatClock(5.9) === "0:05", "5.9 -> 0:05")
  need(formatClock(65) === "1:05", "65 -> 1:05")
  need(formatClock(1500) === "25:00", "1500 (25 min) -> 25:00")
  need(formatClock(3661) === "1:01:01", "3661 -> 1:01:01")

  need(formatDurationClock(0) === "0:00", "duration 0 -> 0:00")
  need(formatDurationClock(0.4) === "0:01", "sub-second non-zero duration -> 0:01")
  need(formatDurationClock(1500) === "25:00", "25 min duration -> 25:00")

  need(spokenSeconds(0) === "0 seconds", `spokenSeconds(0): ${spokenSeconds(0)}`)
  need(spokenSeconds(1) === "1 second", `spokenSeconds(1): ${spokenSeconds(1)}`)
  need(spokenSeconds(65) === "1 minute 5 seconds", `spokenSeconds(65): ${spokenSeconds(65)}`)
  need(spokenSeconds(120) === "2 minutes", `spokenSeconds(120): ${spokenSeconds(120)}`)
  need(spokenSeconds(3661) === "1 hour 1 minute 1 second", `spokenSeconds(3661): ${spokenSeconds(3661)}`)
  need(spokenTime(15, 1500) === "15 seconds of 25 minutes", `spokenTime: ${spokenTime(15, 1500)}`)
  need(spokenTime(5) === "5 seconds", `spokenTime without total: ${spokenTime(5)}`)
}

// =========================================================================
// 4. Playback speed (1x, 1.5x, 2x)
// =========================================================================
{
  need(SPEEDS.join(",") === "1,1.5,2", `unexpected SPEEDS: ${SPEEDS}`)
  need(nextSpeed(1) === 1.5 && nextSpeed(1.5) === 2 && nextSpeed(2) === 1, "speed cycle failed")
  need(parseSpeed("1") === 1 && parseSpeed("1.5") === 1.5 && parseSpeed("2") === 2, "parseSpeed valid failed")
  need(parseSpeed("3") === 1 && parseSpeed(null) === 1 && parseSpeed("fast") === 1, "parseSpeed invalid must default to 1")
  need(formatSpeed(1) === "1x" && formatSpeed(1.5) === "1.5x" && formatSpeed(2) === "2x", "formatSpeed failed")
}

// =========================================================================
// 5. Small line from Message.went and Run.went
// =========================================================================
{
  const catalogModels: CatalogModel[] = [
    { key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", levels: ["low", "high"], servers: [{ id: "g", can: true }], star: true },
    { key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", levels: ["medium", "high"], servers: [{ id: "g", can: true }], star: false },
  ]

  // Before anything went -> empty string
  need(formatWent(undefined, catalogModels) === "", "undefined went must show nothing")
  need(formatWent([], catalogModels) === "", "empty went must show nothing")

  // Direct sound
  const s1 = formatWent([{ media: "m1", way: "sound", model: "antigravity/gemini-4-neon:high", why: "Sent as sound" }], catalogModels)
  need(s1 === "Gemini Neon got the sound", `unexpected sound line: ${s1}`)

  // Model does not take sound
  const s2 = formatWent([{ media: "m1", way: "words", model: "claudeAgent/claude-opus-5-6:medium", why: "Model does not hear sound" }], catalogModels)
  need(s2 === "Claude Opus 5.6 got the words: it does not take sound", `unexpected words line: ${s2}`)

  // Sending sound failed (with and without model)
  const s3 = formatWent([{ media: "m1", way: "words", model: "", why: "Could not send sound; sent words instead" }], catalogModels)
  need(s3 === "Got the words: sending the sound failed", `unexpected failed line: ${s3}`)
  const s4 = formatWent([{ media: "m1", way: "words", model: "antigravity/gemini-4-neon:high", why: "Previous sound attempt failed; sending words" }], catalogModels)
  need(s4 === "Gemini Neon got the words: sending the sound failed", `unexpected model failed line: ${s4}`)

  const proxy: Went = { media: "m1", way: "words", model: "", why: "Transcribed by the speech proxy" }
  need(formatWent([proxy]) === "Got the words via the speech proxy", "proxy delivery missing")
  need(formatWent([{ ...proxy, model: "antigravity/gemini-4-neon" }], catalogModels) === "Gemini Neon got the words via the speech proxy", "named proxy delivery missing")
  need(formatWent([{ ...proxy, why: proxy.why + " (internal)" }]) === "Got the words", "only label the exact proxy reason")

  // Raw error strings must NEVER leak through
  const sRaw = formatWent([{ media: "m1", way: "words", model: "claudeAgent/claude-opus-5-6", why: "ECONNREFUSED 127.0.0.1:9999 stack trace" }], catalogModels)
  need(!sRaw.includes("ECONNREFUSED") && !sRaw.includes("127.0.0.1"), `raw error leaked: ${sRaw}`)
  need(sRaw === "Claude Opus 5.6 got the words", `unexpected raw fallback: ${sRaw}`)

  // Untested, size limit, format, none
  need(
    formatWent([{ media: "m1", way: "words", model: "antigravity/gemini-4-neon", why: "Model has not been tested for sound yet" }], catalogModels)
      === "Gemini Neon got the words: it has not been tested for sound yet",
    "untested wording mismatch",
  )
  need(
    formatWent([{ media: "m1", way: "words", model: "antigravity/gemini-4-neon", why: "Audio file is over 20 MB" }], catalogModels)
      === "Gemini Neon got the words: the recording is too large for direct sound",
    "size wording mismatch",
  )
  need(
    formatWent([{ media: "m1", way: "none", model: "claudeAgent/claude-opus-5-6", why: "Words are missing" }], catalogModels)
      === "Claude Opus 5.6 got no sound or words: words are missing",
    "none wording mismatch",
  )

  // Duplicate identical entries on one message collapse to one sentence
  const dup: Went[] = [
    { media: "m1", way: "sound", model: "antigravity/gemini-4-neon:high" },
    { media: "m2", way: "sound", model: "antigravity/gemini-4-neon:high" },
  ]
  need(formatWent(dup, catalogModels) === "Gemini Neon got the sound", "identical entries must deduplicate")

  // Quest page Run.went: joined when same, separate when different, Angel not Judge, empty before anything went
  const mkRun = (went?: Went[]): Run => ({ server: "g", thread: "t", link: "", model: "", started: 1, ...(went ? { went } : {}) })
  need(formatQuestWent("m1", [{ who: "Leader", run: mkRun() }], catalogModels) === "", "quest with no went must show nothing")

  const joined = formatQuestWent(
    "m1",
    [
      { who: "Leader", run: mkRun([{ media: "m1", way: "sound", model: "antigravity/gemini-4-neon:high" }]) },
      { who: "Part #1", run: mkRun([{ media: "m1", way: "sound", model: "antigravity/gemini-4-neon:medium" }]) },
      { who: "Judge", run: mkRun([{ media: "m1", way: "sound", model: "antigravity/gemini-4-neon:high" }]) },
    ],
    catalogModels,
  )
  need(joined === "Leader, Part #1 and Angel: Gemini Neon got the sound", `quest joined mismatch: ${joined}`)
  need(!joined.includes("Judge"), "quest went line must say Angel, never Judge")

  const split = formatQuestWent(
    "m1",
    [
      { who: "Leader", run: mkRun([{ media: "m1", way: "sound", model: "antigravity/gemini-4-neon:high" }]) },
      { who: "Angel", run: mkRun([{ media: "m1", way: "words", model: "claudeAgent/claude-opus-5-6:high", why: "Model does not hear sound" }]) },
      { who: "Part #2", run: mkRun([{ media: "m-other", way: "sound", model: "antigravity/gemini-4-neon:high" }]) },
    ],
    catalogModels,
  )
  need(
    split === "Leader: Gemini Neon got the sound · Angel: Claude Opus 5.6 got the words: it does not take sound",
    `quest split mismatch: ${split}`,
  )
}

// =========================================================================
// 6. Words below player (wordsState)
// =========================================================================
{
  const words = "Olá, vamos entregar amanhã."
  const clip = { voice: true, words }
  for (const caption of ["Meeting notes", "Olá, vamos entregar", "Olá, vamos entregar hoje."]) {
    const view = wordsState(clip, caption)
    need(view.kind === "words" && view.text === words, `Caption hid the recording: ${caption}`)
  }
  need(wordsState(clip, "Notes: OLÁ,  vamos\n entregar amanhã.").kind === "none", "complete normalized transcript repeated")
  need(wordsState({ voice: true, words: "go" }, "ongoing").kind === "words", "part of another word hid speech")
  need(wordsState({ voice: true }, "Caption").kind === "empty", "caption masked missing speech")
  const late = { by: "u1", since: 42 }
  need(wordsState({ voice: late }, "Caption").kind === "hearing", "caption masked pending speech")
  const recovered = wordsState({ voice: { ...late, text: words } }, "Caption")
  need(recovered.kind === "words" && recovered.text === words, "late speech missing")
  need(wordsState({ voice: late, words, hearing: 42 }, words).kind === "none", "stale pending state hid recovery")
  const prefix = "Meeting notes. ".repeat(1500)
  const complete = prefix + "Final decision was Friday."
  const long = wordsState({ voice: true, words: complete }, prefix.slice(0, 20_000))
  need(long.kind === "words" && long.fold && long.text === complete, "long transcript lost its tail")
  need(wordsState({ voice: true, words: complete }, complete).kind === "none", "complete long transcript repeated")

  need(wordsState({ voice: true, words: "Hello world" }, "Hello world").kind === "none", "voice message must not duplicate words")
  need(wordsState({ voice: true, words: "Hello world" }, "Edited hello world").kind === "none", "edited voice message must not duplicate words")

  // Late voice after server delivered text into message -> never duplicate
  need(wordsState({ words: "Sent before the words" }, "Sent before the words").kind === "none", "delivered late voice must not duplicate words")

  // Hearing in progress -> "Writing down the words…"
  const h1 = wordsState({ hearing: Date.now() }, "")
  need(h1.kind === "hearing" && h1.text === "Writing down the words…", `unexpected hearing state: ${JSON.stringify(h1)}`)
  const h2 = wordsState({ voice: { by: "u1", since: Date.now() } }, "")
  need(h2.kind === "hearing" && h2.text === "Writing down the words…", `unexpected late voice state: ${JSON.stringify(h2)}`)

  // Attached sound file with short words -> shown, not folded
  const wShort = wordsState({ words: "Short spoken note." }, "Please check this recording")
  need(wShort.kind === "words" && !wShort.fold && wShort.text === "Short spoken note.", `short attached words failed: ${JSON.stringify(wShort)}`)

  // Attached sound file with > 4 lines -> folded
  const wLong = wordsState({ words: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6" }, "Meeting audio")
  need(wLong.kind === "words" && wLong.fold, `long attached words should fold: ${JSON.stringify(wLong)}`)

  // Ended without words -> clear one-line state
  const wEmpty = wordsState({}, "Attached silence")
  need(wEmpty.kind === "empty" && wEmpty.text.length > 0, `empty words state failed: ${JSON.stringify(wEmpty)}`)
}

// =========================================================================
// 7. Model sound details line (formatModelSoundLine)
// =========================================================================
{
  const fmt = (at: number) => `t=${at}`
  need(formatModelSoundLine(undefined, fmt) === "", "undefined sound -> empty")
  const l1 = formatModelSoundLine({ way: "sound", why: "Hears sound directly", maker: true, real: "heard", at: 100 }, fmt)
  need(l1 === "Maker says it hears sound; real try heard sound (t=100).", `unexpected l1: ${l1}`)
  const l2 = formatModelSoundLine({ way: "words", why: "Did not hear", maker: false, real: "not", at: 200 }, fmt)
  need(l2 === "Maker says text only; real try did not hear sound (t=200).", `unexpected l2: ${l2}`)
  const l3 = formatModelSoundLine({ way: "words", why: "Not tested", maker: true, real: "unknown" }, fmt)
  need(l3 === "Maker says it hears sound; not tried yet.", `unexpected l3: ${l3}`)
  const l4 = formatModelSoundLine({ way: "words", why: "Not tested" }, fmt)
  need(l4 === "Maker does not say; not tried yet.", `unexpected l4: ${l4}`)
}

// =========================================================================
// 8. Non-WAV > 25 MB browser piece planning
// =========================================================================
{
  need(needsBrowserWords({ size: PROXY_MAX_BYTES + 1, type: "audio/mpeg", kind: "sound" }) === true, "25 MB+ mp3 needs browser words")
  need(needsBrowserWords({ size: PROXY_MAX_BYTES + 1, type: "audio/mp4", kind: "sound" }) === true, "25 MB+ m4a needs browser words")
  need(needsBrowserWords({ size: PROXY_MAX_BYTES + 1, type: "audio/wav", kind: "sound" }) === false, "25 MB+ wav is cut on server")
  need(needsBrowserWords({ size: PROXY_MAX_BYTES, type: "audio/mpeg", kind: "sound" }) === false, "exactly 25 MB stays on server")
  need(needsBrowserWords({ size: PROXY_MAX_BYTES + 1, type: "application/pdf", kind: "pdf" }) === false, "non-audio must return false")

  // 30 s -> 1 piece, no overlap
  const p30 = planWavPieces(30 * SAMPLE_RATE)
  need(p30.length === 1 && !p30[0]!.overlapped && p30[0]!.start === 0 && p30[0]!.end === 30 * SAMPLE_RATE, "30s plan wrong")

  // 5 min -> 3 pieces, overlap on n > 0, each encoded WAV strictly under MEDIA_PIECE_MAX (4 MiB) & 130 s
  const p5m = planWavPieces(300 * SAMPLE_RATE)
  need(p5m.length === 3, `5m should be 3 pieces, got ${p5m.length}`)
  need(!p5m[0]!.overlapped && p5m[1]!.overlapped && p5m[2]!.overlapped, "overlap flags wrong")
  for (const piece of p5m) {
    const samples = piece.end - piece.start
    const wavBytesLen = 44 + samples * 2
    need(wavBytesLen <= MEDIA_PIECE_MAX, `piece ${piece.n} exceeds MEDIA_PIECE_MAX: ${wavBytesLen}`)
    need(samples / SAMPLE_RATE <= 130, `piece ${piece.n} exceeds 130s: ${samples / SAMPLE_RATE}`)
  }

  // Verify actual encoded piece size for a full 120.6 s overlapped slice
  const fullSlice = encodeWav(new Float32Array(p5m[1]!.end - p5m[1]!.start), SAMPLE_RATE)
  need(fullSlice.byteLength <= MEDIA_PIECE_MAX, `encoded piece bytes too big: ${fullSlice.byteLength}`)

  // Tiny 0.05 s trailing tail after 120 s merges cleanly into previous piece
  const pTinyTail = planWavPieces(120 * SAMPLE_RATE + Math.round(0.05 * SAMPLE_RATE))
  need(pTinyTail.length === 1, `tiny tail should merge into previous piece, got ${pTinyTail.length}`)

  // 25 min recording -> 13 pieces, all <= 200
  const p25m = planWavPieces(1500 * SAMPLE_RATE)
  need(p25m.length === 13 && p25m.at(-1)!.end === 1500 * SAMPLE_RATE, `25m plan wrong: ${p25m.length}`)
}

// =========================================================================
// 9. SSR rendering checks (VoicePlayer, SoundAttachment, ModelPick)
// =========================================================================
{
  const peaks = Array.from({ length: 64 }, (_, i) => Math.round((i / 63) * 100))
  const htmlPeaks = renderToStaticMarkup(createElement(VoicePlayer, {
    src: "/media/m1",
    name: "voice-2026-12-25T15-00-00.wav",
    seconds: 1500,
    peaks,
  }))
  need(htmlPeaks.includes('preload="none"'), "VoicePlayer must set preload=none")
  need(/playsinline/i.test(htmlPeaks), "VoicePlayer must set playsInline")
  need(htmlPeaks.includes('role="slider"'), "VoicePlayer must render role=slider")
  need(htmlPeaks.includes('aria-valuetext="0 seconds of 25 minutes"'), `missing spoken aria-valuetext: ${htmlPeaks}`)
  need(htmlPeaks.includes("0:00 / 25:00"), "VoicePlayer must show elapsed / whole length")
  need(htmlPeaks.includes(">1x<"), "VoicePlayer must show 1x speed button")
  need((htmlPeaks.match(/class="vm-bar"/g)?.length ?? 0) === 64, "VoicePlayer must draw 64 waveform bars")
  need(!/<i[\s>]/.test(htmlPeaks), "VoicePlayer must not render <i> tags (keeps voice-page.ts tray check clean)")

  const htmlPlain = renderToStaticMarkup(createElement(VoicePlayer, {
    src: "/media/m2",
    name: "clip.mp3",
    seconds: 42,
  }))
  need(htmlPlain.includes('class="vm-track"'), "VoicePlayer without peaks must render plain progress line")
  need(!htmlPlain.includes('class="vm-bar"'), "VoicePlayer without peaks must not render waveform bars")

  // SoundAttachment: voice message does not duplicate text; attached file shows folded words; hearing shows status
  const voiceMedia: Media = { id: "mv1", name: "voice-2026-12-25T15-00-00.wav", type: "audio/wav", size: 64_000, by: "u1", at: 1, kind: "sound", voice: true, words: "Ship it now.", seconds: 2, peaks }
  const htmlVoiceAtt = renderToStaticMarkup(createElement(SoundAttachment, { id: "mv1", media: voiceMedia, messageText: "Ship it now." }))
  need(!htmlVoiceAtt.includes("vm-words-box") && !htmlVoiceAtt.includes("vm-words-status"), "voice message attachment must not repeat message text")
  need(htmlVoiceAtt.includes('data-download="true"'), "SoundAttachment must keep Download link")

  const fileMedia: Media = { id: "mf1", name: "meeting.mp3", type: "audio/mpeg", size: 500_000, by: "u1", at: 1, kind: "sound", words: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6", seconds: 90 }
  const htmlFileAtt = renderToStaticMarkup(createElement(SoundAttachment, { id: "mf1", media: fileMedia, messageText: "Listen to this", wentLine: "Leader and Angel: Gemini Neon got the sound" }))
  need(htmlFileAtt.includes('data-folded="true"') && htmlFileAtt.includes("Show more"), "long attached sound words must fold with Show more")
  need(htmlFileAtt.includes("Leader and Angel: Gemini Neon got the sound"), "wentLine must appear below quest sound file")

  const hearingMedia: Media = { id: "mh1", name: "note.wav", type: "audio/wav", size: 12_000, by: "u1", at: 1, kind: "sound", hearing: 12345 }
  const htmlHearing = renderToStaticMarkup(createElement(SoundAttachment, { id: "mh1", media: hearingMedia }))
  need(htmlHearing.includes("Writing down the words…"), "hearing state must show Writing down the words…")

  // ModelPick SSR: "Hears sound" mark appears ONLY for sound.way === "sound"
  const list: ModelList = {
    at: 1000,
    servers: [{ id: "g", at: 1000, ok: true, more: 0 }],
    models: [
      { key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", levels: ["high"], level: "high", servers: [{ id: "g", can: true }], star: true, sound: { way: "sound", why: "Hears sound directly", maker: true, real: "heard", at: 1000 } },
      { key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", levels: ["medium"], level: "medium", servers: [{ id: "g", can: true }], star: false, sound: { way: "words", why: "Did not hear", maker: false, real: "not", at: 1000 } },
    ],
  }
  const cat: ModelsHook = { list, models: list.models, servers: list.servers, at: list.at, loading: false, refreshing: false, error: "", refresh: async () => {} }
  const htmlPick = renderToStaticMarkup(createElement(ModelPick, {
    value: "antigravity/gemini-4-neon:high",
    onPick: () => {},
    label: "God",
    catalog: cat,
    history: {},
    defaultOpen: true,
  }))
  need((htmlPick.match(/Hears sound/g)?.length ?? 0) === 1, `expected exactly one "Hears sound" mark in ModelPick SSR, got: ${htmlPick.match(/Hears sound/g)?.length ?? 0}`)
}

// =========================================================================
// 10. Static audits across src/
// =========================================================================
{
  const gumFiles: string[] = []
  for (const f of new Glob("src/**/*.{ts,tsx,js}").scanSync(REPO)) {
    const text = readFileSync(join(REPO, f), "utf8")
    if (/\bgetUserMedia\s*\(/.test(text)) gumFiles.push(f)
  }
  need(gumFiles.length === 1 && gumFiles[0] === "src/web/voice/take.ts", `getUserMedia must only exist in src/web/voice/take.ts, found: ${gumFiles.join(", ")}`)

  const css = readFileSync(join(REPO, "src/web/voice-message.css"), "utf8")
  need(!/prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light/.test(css), "voice-message.css must be dark-only")

  const modelsSrc = readFileSync(join(REPO, "src/web/models.tsx"), "utf8")
  need(!/\bT3 Code\b/i.test(modelsSrc), "models.tsx must never mention T3 Code")
}

console.log("PASS voice-message.ts: peaks, WAV/original choice, times, speed, went lines, words state, model sound mark, large-audio pieces, SSR, and single getUserMedia.")
