/**
 * Regression tests for the default proxy path and the verified engine route:
 * - Without a verified route, bringFilesWithSound() selects words for every recording and attached sound file,
 *   including cached heard, unknown, uncached and negative model records, retry turns and agent handoffs.
 * - Zero direct sound attachments, zero raw audio copies to the recipient, zero exposed audio paths,
 *   and zero background hearing probes (with ICHOR_EMPTY unset).
 * - Keeps original audio intact in Ichor for playback; preserves mixed media, ordering, access controls,
 *   waitForWords(), complete transcript files, and exact went reasons
 *   ('Transcribed by the speech proxy' / 'Words are missing').
 * - Oversized transcript whose transcript file copy fails reports unavailable delivery (way='none',
 *   'Words are missing') without inlining oversized or truncated words, while other files remain intact.
 * - Legacy bringFiles() outside voice delivery remains intact, and isolated direct routing works only
 *   when explicitly supplied via opts.directSound.
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { run as runServer } from "../../src/servers.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

const PROXY_REASON = "Transcribed by the speech proxy"
const MISSING_REASON = "Words are missing"

const root = process.env.ICHOR_VOICE_PROXY_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-voice-proxy-test-")
  const binDir = join(tmp, "bin")
  mkdirSync(binDir, { recursive: true })
  mkdirSync(join(tmp, "ichor-home"), { recursive: true, mode: 0o700 })
  mkdirSync(join(tmp, "t3"), { recursive: true, mode: 0o700 })

  const childEnv: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH!}`,
    HOME: tmp,
    ICHOR_HOME: join(tmp, "ichor-home"),
    T3CODE_HOME: join(tmp, "t3"),
    ICHOR_TEST: "1",
    ICHOR_VOICE_PROXY_TEST_ROOT: tmp,
    __NIXOS_SET_ENVIRONMENT_DONE: "1",
    ...(process.env.USER ? { USER: process.env.USER } : {}),
  }
  // Explicitly omit ICHOR_EMPTY so any unintended scheduleProbe() call would execute and be caught.

  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "inherit",
    stderr: "inherit",
    env: childEnv,
  })
  let code = 1
  try {
    code = await child.exited
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(code)
}

const binDir = join(root, "bin")
const ichorHome = process.env.ICHOR_HOME!
const t3CallsLog = join(root, "t3-calls.log")

// Fake t3 CLI that logs any invocation (e.g. from an unexpected background hearing probe).
writeFileSync(join(binDir, "t3"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${t3CallsLog}"
echo "unexpected t3 invocation in voice proxy regression" >&2
exit 1
`)
chmodSync(join(binDir, "t3"), 0o755)

const { openStore, save, get } = await import("../../src/store.ts")
const { keep } = await import("../../src/media.ts")
const { encodeWav, SAMPLE_RATE } = await import("../../src/wav.ts")
const { run: realRun } = await import("../../src/servers.ts")
const { getHearing, setHearingRecord } = await import("../../src/hearing.ts")
const { decideSound } = await import("../../src/sound.ts")
const { bringFiles, bringFilesWithSound } = await import("../../src/files.ts")

await openStore()

function makeToneWav(seconds: number): Uint8Array {
  const n = Math.round(SAMPLE_RATE * seconds)
  const samples = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * 0.25 * 32767)
  }
  return encodeWav(samples, SAMPLE_RATE)
}

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

const FAKE_MP3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0])

const server = save("server", {
  id: "local",
  ssh: null,
  on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 50 },
})

const HEARD_MODEL = "antigravity/gemini-4-neon:high"
const UNKNOWN_MODEL = "antigravity/untested-model:medium"
const UNCACHED_MODEL = "antigravity/brand-new-model:medium"
const NEGATIVE_MODEL = "claudeAgent/claude-opus-5-6:medium"

// Seed cached heard, unknown, and negative hearing records.
setHearingRecord(server.id, HEARD_MODEL, {
  t3: true,
  maker: true,
  real: "heard",
  at: Date.now(),
  ms: 350,
  why: "Heard the test recording",
})
setHearingRecord(server.id, UNKNOWN_MODEL, {
  t3: true,
  maker: true,
  real: "unknown",
})
setHearingRecord(server.id, NEGATIVE_MODEL, {
  t3: false,
  maker: false,
  real: "not",
  at: Date.now(),
  ms: 420,
  why: "Did not hear the test recording",
})

type RunCall = { id: string; rels: string[] }
const runCalls: RunCall[] = []

function parseRels(input?: string): string[] {
  if (!input) return []
  return input
    .split("\n")
    .filter(l => l.startsWith("FILE "))
    .map(l => l.slice("FILE ".length))
}

const spyRun: typeof runServer = async (srv, script, env, input, timeoutMs) => {
  runCalls.push({ id: env?.ID ?? "", rels: parseRels(input) })
  return realRun(srv, script, env, input, timeoutMs)
}

function assertNoProbes(stage: string) {
  const probeFile = join(root!, "ichor", "media", "ichor-hearing-probe", "probe.wav")
  need(!existsSync(probeFile), `Unexpected hearing probe audio copied during ${stage}: ${probeFile}`)
  need(!existsSync(t3CallsLog), `Unexpected t3 probe invocation during ${stage}: ${existsSync(t3CallsLog) ? readFileSync(t3CallsLog, "utf8") : ""}`)
}

const enc = new TextEncoder()
const STT_TOKEN = "voice-proxy-route-token"
const sttCalls: string[] = []
const sttServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname !== "/audio/transcriptions") return new Response("not found", { status: 404 })
    if (req.headers.get("authorization") !== `Bearer ${STT_TOKEN}`) return new Response("unauthorized", { status: 401 })
    const form = await req.formData()
    const file = form.get("file") as File | null
    if (!file) return new Response("missing file", { status: 400 })
    sttCalls.push(file.name)
    return Response.json({ text: `Proxy heard ${file.name}.` })
  },
})

try {
  // =========================================================================
  // 1. Cached heard model + mixed media + retry turn + agent handoff
  // =========================================================================
  const voiceBytes = makeToneWav(0.8)
  const voiceSha = sha256(voiceBytes)
  const voiceDoc = await keep(voiceBytes, { name: "voice-note.wav", by: "owner", project: "p1", type: "audio/wav", voiceDone: true })
  save("media", { ...voiceDoc, words: "Launch the lighthouse relay at dawn." })

  const attachAudioDoc = await keep(FAKE_MP3, { name: "briefing.mp3", by: "owner", project: "p1", type: "audio/mpeg" })
  save("media", { ...attachAudioDoc, words: "Attached briefing notes for the second shift." })

  const pngDoc = await keep(TINY_PNG, { name: "diagram.png", by: "owner", project: "p1", type: "image/png" })
  const txtDoc = await keep(enc.encode("Project checklist alpha-99."), { name: "notes.txt", by: "owner", project: "p1", type: "text/plain" })

  runCalls.length = 0
  const mixed = await bringFilesWithSound(
    server,
    ["../escape", voiceDoc.id, pngDoc.id, txtDoc.id, attachAudioDoc.id],
    { model: HEARD_MODEL, noteText: "", run: spyRun },
  )

  need(mixed.attachments.length === 0, `Production must never attach direct sound for cached heard model: ${JSON.stringify(mixed.attachments)}`)
  need(
    runCalls.map(c => c.id).sort().join(",") === [pngDoc.id, txtDoc.id].sort().join(","),
    `Expected copies only for non-audio attachments, got ${JSON.stringify(runCalls)}`,
  )
  need(!existsSync(join(root, "ichor", "media", voiceDoc.id)), "Raw voice recording must not be copied to recipient")
  need(!existsSync(join(root, "ichor", "media", attachAudioDoc.id)), "Attached audio file must not be copied to recipient")
  need(existsSync(join(ichorHome, "media", voiceDoc.id)) && sha256(readFileSync(join(ichorHome, "media", voiceDoc.id))) === voiceSha, "Original voice recording must stay intact in Ichor for playback")
  need(existsSync(join(ichorHome, "media", attachAudioDoc.id)), "Original attached audio must stay intact in Ichor for playback")
  need(existsSync(join(root, "ichor", "media", pngDoc.id, "diagram.png")), "Non-audio PNG attachment must still be copied")
  need(existsSync(join(root, "ichor", "media", txtDoc.id, "notes.txt")), "Non-audio text attachment must still be copied")

  // Verify ordering, no audio paths leaked, no false copy errors, and exact proxy reason.
  const idxVoice = mixed.text.indexOf("voice-note.wav")
  const idxPng = mixed.text.indexOf("diagram.png")
  const idxTxt = mixed.text.indexOf("notes.txt")
  const idxMp3 = mixed.text.indexOf("briefing.mp3")
  need(idxVoice >= 0 && idxPng > idxVoice && idxTxt > idxPng && idxMp3 > idxTxt, `Ordering broke in mixed media output:\n${mixed.text}`)
  need(!mixed.text.includes("../escape"), `Invalid media ID leaked into output:\n${mixed.text}`)
  need(!mixed.text.includes(`/ichor/media/${voiceDoc.id}`) && !mixed.text.includes(`/ichor/media/${attachAudioDoc.id}`), `Audio path exposed in words-only prompt:\n${mixed.text}`)
  need(!mixed.text.includes("could not copy audio to server"), `Words-only prompt falsely reported copy failure:\n${mixed.text}`)
  need(mixed.text.includes("Launch the lighthouse relay at dawn.") && mixed.text.includes("Attached briefing notes for the second shift."), `Missing transcripts:\n${mixed.text}`)
  need(mixed.text.includes("Project checklist alpha-99."), `Non-audio text excerpt missing:\n${mixed.text}`)
  need(
    mixed.went.length === 2
      && mixed.went[0]?.media === voiceDoc.id && mixed.went[0]?.way === "words" && mixed.went[0]?.model === HEARD_MODEL && mixed.went[0]?.why === PROXY_REASON
      && mixed.went[1]?.media === attachAudioDoc.id && mixed.went[1]?.way === "words" && mixed.went[1]?.model === HEARD_MODEL && mixed.went[1]?.why === PROXY_REASON,
    `Unexpected mixed went entries: ${JSON.stringify(mixed.went)}`,
  )

  // Retry turn (forceWords=true) and agent handoff (dedup exact noteText vs caption-only noteText).
  runCalls.length = 0
  const retryTurn = await bringFilesWithSound(server, [voiceDoc.id], { model: HEARD_MODEL, noteText: "", forceWords: true, run: spyRun })
  need(retryTurn.attachments.length === 0 && runCalls.length === 0, `Retry turn must not copy or attach audio: ${JSON.stringify({ retryTurn, runCalls })}`)
  need(retryTurn.went[0]?.way === "words" && retryTurn.went[0]?.why === PROXY_REASON, `Retry turn must keep exact proxy reason: ${JSON.stringify(retryTurn.went)}`)

  const handoffDedup = await bringFilesWithSound(server, [voiceDoc.id], { model: HEARD_MODEL, noteText: "Launch the lighthouse relay at dawn.", run: spyRun })
  need(handoffDedup.attachments.length === 0 && runCalls.length === 0, "Agent handoff must not copy or attach audio")
  need(handoffDedup.text.includes("words already in the message") && handoffDedup.went[0]?.way === "words" && handoffDedup.went[0]?.why === PROXY_REASON, `Unexpected handoff dedup: ${JSON.stringify(handoffDedup)}`)

  const handoffCaption = await bringFilesWithSound(server, [voiceDoc.id], { model: HEARD_MODEL, noteText: "Handle this voice note.", run: spyRun })
  need(handoffCaption.text.includes("Launch the lighthouse relay at dawn.") && handoffCaption.went[0]?.why === PROXY_REASON, `Caption hid transcript during handoff: ${JSON.stringify(handoffCaption)}`)

  const shortClip = await keep(voiceBytes, { name: "short.wav", by: "owner", project: "p1", type: "audio/wav" })
  save("media", { ...shortClip, words: "go" })
  for (const noteText of ["ongoing", "cargo", "goal", "go2", "𐐀go"]) {
    const short = await bringFilesWithSound(server, [shortClip.id], { model: HEARD_MODEL, noteText, run: spyRun })
    need(short.text.includes('"go"') && short.went[0]?.way === "words", `Caption hid speech: ${noteText}: ${short.text}`)
  }
  const repeated = await bringFilesWithSound(server, [shortClip.id], { model: HEARD_MODEL, noteText: "Ongoing: GO!", run: spyRun })
  need(repeated.text.includes("words already in the message"), "Missed a complete word after a partial match")

  const { withText } = await import("../../src/voice.ts")
  save("media", { ...shortClip, voice: { by: "owner", since: Date.now(), text: "go" } })
  need(withText("ongoing", [shortClip.id], { id: "owner", owner: true }) === "ongoing\n\ngo", "Caption hid deferred speech")

  // =========================================================================
  // 2. Cached unknown, uncached & negative models: zero probes, delayed words, missing transcript, on-demand proxy
  // =========================================================================
  delete process.env.SPEECH
  const delayedDoc = await keep(makeToneWav(0.6), { name: "delayed.wav", by: "owner", project: "p1", type: "audio/wav" })
  save("media", { ...delayedDoc, hearing: Date.now() })
  setTimeout(() => {
    const cur = get("media", delayedDoc.id)
    if (cur) save("media", { ...cur, words: "Delayed words arrived safely.", hearing: undefined })
  }, 80)

  const missingDoc = await keep(makeToneWav(0.6), { name: "missing.wav", by: "owner", project: "p1", type: "audio/wav" })
  save("media", { ...missingDoc, hearing: Date.now() })

  runCalls.length = 0
  const unknownRes = await bringFilesWithSound(server, [delayedDoc.id, missingDoc.id], {
    model: UNKNOWN_MODEL,
    noteText: "",
    waitMs: 600,
    run: spyRun,
  })
  need(unknownRes.attachments.length === 0 && runCalls.length === 0, `Unknown model must not attach or copy raw audio: ${JSON.stringify({ unknownRes, runCalls })}`)
  need(unknownRes.text.includes("Delayed words arrived safely."), `waitForWords failed for delayed audio:\n${unknownRes.text}`)
  need(unknownRes.text.includes("no sound or words sent") && unknownRes.text.includes("words are missing"), `Missing transcript must be reported honestly:\n${unknownRes.text}`)
  need(
    unknownRes.went.length === 2
      && unknownRes.went[0]?.media === delayedDoc.id && unknownRes.went[0]?.way === "words" && unknownRes.went[0]?.why === PROXY_REASON
      && unknownRes.went[1]?.media === missingDoc.id && unknownRes.went[1]?.way === "none" && unknownRes.went[1]?.why === MISSING_REASON,
    `Unexpected unknown-model went entries: ${JSON.stringify(unknownRes.went)}`,
  )

  const uncachedRes = await bringFilesWithSound(server, [voiceDoc.id], { model: UNCACHED_MODEL, noteText: "", run: spyRun })
  need(uncachedRes.attachments.length === 0 && runCalls.length === 0 && uncachedRes.went[0]?.way === "words" && uncachedRes.went[0]?.why === PROXY_REASON, `Uncached model failed proxy route: ${JSON.stringify(uncachedRes)}`)

  const negRes = await bringFilesWithSound(server, [voiceDoc.id, missingDoc.id], { model: NEGATIVE_MODEL, noteText: "", waitMs: 50, run: spyRun })
  need(negRes.attachments.length === 0 && runCalls.length === 0, "Negative model must not attach or copy raw audio")
  need(
    negRes.went.length === 2
      && negRes.went[0]?.way === "words" && negRes.went[0]?.why === PROXY_REASON
      && negRes.went[1]?.way === "none" && negRes.went[1]?.why === MISSING_REASON,
    `Unexpected negative-model went entries: ${JSON.stringify(negRes.went)}`,
  )

  // On-demand transcription through the owner's speech proxy when Media.words is absent and SPEECH is set.
  process.env.SPEECH = JSON.stringify({ url: `http://127.0.0.1:${sttServer.port}`, token: STT_TOKEN })
  const onDemandDoc = await keep(makeToneWav(0.6), { name: "on-demand.wav", by: "owner", project: "p1", type: "audio/wav" })
  const onDemandRes = await bringFilesWithSound(server, [onDemandDoc.id], { model: HEARD_MODEL, noteText: "", run: spyRun })
  need(onDemandRes.attachments.length === 0 && runCalls.length === 0, "On-demand proxy delivery must not copy or attach raw audio")
  need(sttCalls.includes("on-demand.wav") && onDemandRes.text.includes("Proxy heard on-demand.wav."), `On-demand proxy transcription missing: ${JSON.stringify(onDemandRes)}`)
  need(onDemandRes.went[0]?.way === "words" && onDemandRes.went[0]?.why === PROXY_REASON, `On-demand proxy went wrong: ${JSON.stringify(onDemandRes.went)}`)
  delete process.env.SPEECH

  // Wait briefly so any unintended background probe would surface before asserting zero probes.
  await Bun.sleep(150)
  assertNoProbes("production delivery across heard, unknown, uncached and negative models")

  // =========================================================================
  // 3. Oversized transcript (>60,000 chars): complete file on success, honest unavailable on copy failure
  // =========================================================================
  const oversizedHead = "HEAD_MARKER_7741 "
  const oversizedTail = " TAIL_MARKER_9982_COMPLETE."
  const oversizedWords = `${oversizedHead}${"Detailed voice specification sentence. ".repeat(1_800)}${oversizedTail}`
  need(oversizedWords.length > 65_000, `Expected >65,000 char transcript, got ${oversizedWords.length}`)

  const hugeDoc = await keep(makeToneWav(0.5), { name: "huge-memo.wav", by: "owner", project: "p1", type: "audio/wav" })
  save("media", { ...hugeDoc, words: oversizedWords })
  const smallDoc = await keep(makeToneWav(0.5), { name: "small-note.wav", by: "owner", project: "p1", type: "audio/wav" })
  save("media", { ...smallDoc, words: "Short companion note." })
  const companionDoc = await keep(enc.encode("Companion document stays intact."), { name: "companion.txt", by: "owner", project: "p1", type: "text/plain" })

  // 3a. Successful transcript file copy preserves complete transcript without copying raw audio.
  runCalls.length = 0
  const hugeOk = await bringFilesWithSound(server, [hugeDoc.id, companionDoc.id], { model: HEARD_MODEL, noteText: "", run: spyRun })
  need(hugeOk.attachments.length === 0, "Oversized production delivery must not attach direct sound")
  need(
    runCalls.some(c => c.id === `${hugeDoc.id}-words` && c.rels.length === 1 && c.rels[0] === "transcript.txt"),
    `Expected transcript.txt bundle copy for oversized transcript, got ${JSON.stringify(runCalls)}`,
  )
  need(!runCalls.some(c => c.id === hugeDoc.id), `Raw audio must never be copied for oversized transcript: ${JSON.stringify(runCalls)}`)
  const transcriptPath = hugeOk.text.match(/ at (\/[^\n]+?\/transcript\.txt)\)/)?.[1]
  need(transcriptPath && existsSync(transcriptPath), `Missing transcript.txt path in output:\n${hugeOk.text}`)
  need(readFileSync(transcriptPath, "utf8") === oversizedWords, "Copied transcript.txt did not preserve the complete transcript")
  need((statSync(transcriptPath).mode & 0o777) === 0o600, `transcript.txt must keep 0600 permissions, got ${(statSync(transcriptPath).mode & 0o777).toString(8)}`)
  need(!hugeOk.text.includes(`/ichor/media/${hugeDoc.id}/`), `Raw audio path exposed alongside transcript file:\n${hugeOk.text}`)
  need(hugeOk.went.length === 1 && hugeOk.went[0]?.way === "words" && hugeOk.went[0]?.why === PROXY_REASON, `Oversized success went wrong: ${JSON.stringify(hugeOk.went)}`)
  need(hugeOk.text.includes("Companion document stays intact."), "Companion file missing alongside oversized transcript")

  // 3b. Failed transcript file copy must NOT inline truncated/oversized words or claim successful delivery.
  const failCalls: RunCall[] = []
  const failTranscriptRun: typeof runServer = async (srv, script, env, input, timeoutMs) => {
    const id = env?.ID ?? ""
    failCalls.push({ id, rels: parseRels(input) })
    if (id === `${hugeDoc.id}-words`) {
      return { ok: false, out: "", err: "No space left on device" }
    }
    return realRun(srv, script, env, input, timeoutMs)
  }

  const hugeFail = await bringFilesWithSound(server, [hugeDoc.id, smallDoc.id, companionDoc.id], {
    model: HEARD_MODEL,
    noteText: "",
    run: failTranscriptRun,
  })
  need(hugeFail.attachments.length === 0, "Failed oversized transcript delivery must not attach sound")
  need(!failCalls.some(c => c.id === hugeDoc.id || c.id === smallDoc.id), `Raw audio must not be copied when transcript copy fails: ${JSON.stringify(failCalls)}`)
  need(failCalls.some(c => c.id === `${hugeDoc.id}-words`), `Expected attempted transcript file copy for ${hugeDoc.id}-words`)
  need(
    hugeFail.went.length === 2
      && hugeFail.went[0]?.media === hugeDoc.id && hugeFail.went[0]?.way === "none" && hugeFail.went[0]?.why === MISSING_REASON
      && hugeFail.went[1]?.media === smallDoc.id && hugeFail.went[1]?.way === "words" && hugeFail.went[1]?.why === PROXY_REASON,
    `Failed oversized transcript must report way='none'/'Words are missing' without harming other audio: ${JSON.stringify(hugeFail.went)}`,
  )
  need(!hugeFail.text.includes(oversizedHead) && !hugeFail.text.includes(oversizedTail), `Failed oversized transcript leaked inlined/truncated words:\n${hugeFail.text.slice(0, 500)}`)
  need(!hugeFail.text.includes("transcript.txt"), `Failed oversized transcript referenced non-existent transcript.txt:\n${hugeFail.text}`)
  need(hugeFail.text.includes("no sound or words sent") && hugeFail.text.includes("words are missing"), `Failed oversized transcript missing honest unavailable line:\n${hugeFail.text}`)
  need(hugeFail.text.length < 10_000, `Prompt grew unexpectedly on failed oversized copy: len=${hugeFail.text.length}`)
  need(hugeFail.text.includes("Short companion note.") && hugeFail.text.includes("Companion document stays intact."), `Other files were damaged after oversized copy failure:\n${hugeFail.text}`)
  need(get("media", hugeDoc.id)?.words === oversizedWords, "Stored full transcript in Ichor must stay intact after copy failure")

  // 3c. Oversized transcript with no server available also reports unavailable delivery without truncation.
  const noServerOversized = await bringFilesWithSound(undefined, [hugeDoc.id], { model: HEARD_MODEL, noteText: "" })
  need(
    noServerOversized.attachments.length === 0
      && noServerOversized.went.length === 1
      && noServerOversized.went[0]?.way === "none"
      && noServerOversized.went[0]?.why === MISSING_REASON
      && !noServerOversized.text.includes(oversizedHead)
      && !noServerOversized.text.includes(oversizedTail),
    `Oversized transcript without server must report unavailable delivery: ${JSON.stringify(noServerOversized)}`,
  )

  // =========================================================================
  // 4. Legacy bringFiles() outside voice delivery keeps copying audio files as before
  // =========================================================================
  const legacyOut = await bringFiles(server, [voiceDoc.id, pngDoc.id])
  const expectedLegacyVoice = `- ${join(root, "ichor", "media", voiceDoc.id, "voice-note.wav")} (audio/wav)`
  const expectedLegacyPng = `- ${join(root, "ichor", "media", pngDoc.id, "diagram.png")} (image/png)`
  need(legacyOut === `${expectedLegacyVoice}\n${expectedLegacyPng}`, `Legacy bringFiles() changed:\n  got:  ${JSON.stringify(legacyOut)}\n  want: ${JSON.stringify(`${expectedLegacyVoice}\n${expectedLegacyPng}`)}`)

  // =========================================================================
  // 5. Explicit internal directSound hook preserves isolated direct-routing & fallback behavior
  // =========================================================================
  const probedModels: string[] = []
  const directSound = {
    decideSound,
    getHearing,
    scheduleProbe: (_s: typeof server | undefined, modelStr: string) => {
      probedModels.push(modelStr)
    },
  }

  const directHeard = await bringFilesWithSound(server, [voiceDoc.id], {
    model: HEARD_MODEL,
    noteText: "",
    directSound,
  })
  need(directHeard.attachments.length === 1 && directHeard.went[0]?.way === "sound", `Isolated directSound route failed for heard model: ${JSON.stringify(directHeard)}`)
  const directFallback = await directHeard.buildFallbackText()
  need(directHeard.went.at(0)?.way === "words" && directFallback.includes("Launch the lighthouse relay at dawn."), `Isolated directSound fallback failed: ${JSON.stringify({ went: directHeard.went, directFallback })}`)

  const directUnknown = await bringFilesWithSound(server, [voiceDoc.id], {
    model: UNKNOWN_MODEL,
    noteText: "",
    directSound,
  })
  need(directUnknown.attachments.length === 0 && directUnknown.went[0]?.way === "words", `Isolated directSound unknown model should fall back to words: ${JSON.stringify(directUnknown)}`)
  need(probedModels.length === 1 && probedModels[0] === UNKNOWN_MODEL, `Isolated directSound should invoke injected scheduleProbe once, got ${JSON.stringify(probedModels)}`)

  const { bringWithSound, bring } = await import("../../src/engine/threads.ts")
  const route = (model: string, forceWords = false, target = server) =>
    bringWithSound(target, [voiceDoc.id], { model, noteText: "", forceWords, run: spyRun })
  const direct = await route(HEARD_MODEL)
  need(direct.attachments.length === 1 && direct.went[0]?.way === "sound", "Confirmed hearing must route the original recording")
  need((await direct.buildFallbackText()).includes("Launch the lighthouse"), "Proxy fallback lost the words")
  for (const fallback of [await route(UNKNOWN_MODEL), await route(HEARD_MODEL, true),
    await route(HEARD_MODEL, false, { ...server, id: "elsewhere" }), await route(HEARD_MODEL, false, { ...server, proxied: true })]) {
    need(fallback.attachments.length === 0 && fallback.text.includes("Launch the lighthouse"), "Unverified destination must get words")
  }
  setHearingRecord(server.id, HEARD_MODEL, { real: "heard", at: Date.now() - 31 * 86_400_000 })
  need((await route(HEARD_MODEL)).attachments.length === 0, "Stale evidence must not send audio")
  const legacy = await bring(server, [voiceDoc.id])
  need(legacy.includes("Launch the lighthouse") && !legacy.includes("/media/"), "Text-only replies must not expose raw recording paths")
  assertNoProbes("full regression suite")
  console.log("voice-proxy-route: ok")
} finally {
  sttServer.stop(true)
}

// Engine imports hold long-lived timers. All synthetic requests and cleanup have completed.
process.exit(0)
