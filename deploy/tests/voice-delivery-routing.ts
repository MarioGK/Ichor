/** Real God and agent dispatch, with isolated storage and fake server, proxy and T3 boundaries. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SoundSendOptions } from "../../src/t3.ts"
import type { Project, Run, Server } from "../../src/types.ts"

if (!process.env.ICHOR_ROUTING_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-routing-"))
  let code = 1
  try {
    code = await Bun.spawn([process.execPath, import.meta.path], {
      env: { HOME: home, ICHOR_HOME: join(home, "data"), ICHOR_ROUTING_CHILD: "1", ICHOR_EMPTY: "1", ICHOR_TEST: "1", PATH: process.env.PATH },
      stdout: "inherit", stderr: "inherit",
    }).exited
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(code)
}

const { save, get, all } = await import("../../src/store.ts")
const { encodeWav, SAMPLE_RATE } = await import("../../src/wav.ts")
const bytes = encodeWav(Int16Array.from({ length: SAMPLE_RATE }, (_, i) => 8000 * Math.sin(i / 6)), SAMPLE_RATE)
const opus = "claudeAgent/claude-opus-5-6:medium"
const neon = "antigravity/gemini-4-neon:high"
const mapped = "opencode/cliproxy/gemini-4-neon-high"
const load = { online: true, at: Date.now(), cores: 8, load1: 0, freeGb: 48, totalGb: 64, diskGb: 100 }
const god = save("server", { id: "beta-gods", only: "gods", ssh: null, on: true, load })
const worker = save("server", { id: "worker", ssh: null, on: true, load })
const p = save("project", {
  id: "routing", name: "Routing", url: "https://example.invalid/project", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: opus, leader: neon, party: neon, helper: neon, judge: neon },
  allowed: { leader: [opus] },
  voiceDelivery: { "claudeAgent/claude-opus-5-6": "transcript", [mapped]: "transcript" },
})
const current = () => get("project", p.id)!
let rejectCopy = ""
const transfers: { id: string; input: string }[] = []
const servers = await import("../../src/servers.ts")
const run: typeof servers.run = async (_server, _script, env, input) => {
  const id = env?.ID ?? ""
  transfers.push({ id, input: input ?? "" })
  if (rejectCopy === id) return { ok: false, out: "", err: "copy refused" }
  return { ok: true, out: "@media_dir /media/" + id, err: "" }
}
mock.module("../../src/servers.ts", () => ({ ...servers, run }))
const t3 = await import("../../src/t3.ts")
const turns: { action: string; model: string; text: string; sound?: SoundSendOptions }[] = []
const uploads: string[] = []
let failure: Error | undefined
let late: { text: string; branch?: string } | undefined
let answers = false
let lost: Run | undefined
let visible = false
const lookups: string[] = []
function capture(action: string, model: string, text: string, sound?: SoundSendOptions) {
  if (failure) throw failure
  turns.push({ action, model, text, sound })
  for (const attachment of sound?.attachments ?? []) uploads.push(attachment.path)
}
mock.module("../../src/t3.ts", () => ({
  ...t3,
  start: async (s: Server, _p: Project, x: Parameters<typeof t3.start>[2]) => {
    if (x.questId) {
      assert.ok(x.guard?.())
      await x.beforeSubmit!()
      assert.ok(x.guard?.())
    }
    capture("start", x.model, x.message, x.sound)
    const run = { thread: "thread-" + turns.length, server: s.id, model: x.model, started: Date.now(), link: "fake", branch: x.branch }
    if (x.questId === "automatic") {
      lost = run
      throw new t3.WorkerStartUnknown()
    }
    return run
  },
  findWorkerStart: async (s: Server) => {
    lookups.push(s.id)
    return visible ? lost : null
  },
  look: async () => ({ state: "done", text: "", runCount: 1 }),
  refresh: async () => true,
  send: async (r: Run, text: string, opts?: import("../../src/t3.ts").SendOpts, sound?: SoundSendOptions) => {
    if (opts?.guard) assert(await opts.guard(1))
    answers = !!opts?.answers
    if (failure instanceof t3.SoundDeliveryUnknown) late = { text, branch: r.branch }
    capture("send", r.model, text, sound)
  },
  fetchMessages: async () => late
    ? { ok: true, data: { thread: { runCount: 2, link: "fake", branch: late.branch }, messages: [{ role: "user", text: late.text }] } }
    : { ok: false },
}))
const homes = await import("../../src/gods-home.ts")
mock.module("../../src/gods-home.ts", () => ({ ...homes, placeGod: () => god, staysAt: () => true }))
const home = await import("../../src/home.ts")
mock.module("../../src/home.ts", () => ({ ...home, snapshotFor: async () => ({ on: false, skills: [] }) }))
const local = await import("../../src/home/local.ts")
mock.module("../../src/home/local.ts", () => ({ ...local, localInstructions: async () => undefined }))

const requests: string[] = []
const words = "Paint the lighthouse door blue."
process.env.SPEECH = JSON.stringify({ url: "https://speech.invalid" })
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  assert.equal(url, "https://speech.invalid/audio/transcriptions")
  assert(init?.body instanceof FormData)
  const file = init.body.get("file")
  assert(file instanceof File)
  requests.push(file.name)
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(bytes))
  return Response.json({ text: words })
}) as typeof fetch

const { keep, read } = await import("../../src/media.ts")
const { setHearingRecord } = await import("../../src/hearing.ts")
const { starting } = await import("../../src/god/start.ts")
const { wish } = await import("../../src/god/notes.ts")
const { agent, bringWithSound, bring } = await import("../../src/engine/threads.ts")
const { orders } = await import("../../src/orders/note-retry.ts")
for (const s of [worker, god]) for (const model of [opus, neon, mapped])
  setHearingRecord(s.id, model, { real: "heard", at: Date.now(), t3: true })

const meta = { project: p.id, by: "owner" }
const clip = (name: string, voiceDone = false) => keep(bytes, { ...meta, name, type: "audio/wav", voiceDone })
const voice = await clip("voice.wav", true)
const note = await keep(new TextEncoder().encode("Checklist"), { ...meta, name: "list.txt", type: "text/plain" })
const first = wish(p, { text: "Keep this caption", media: [voice.id, note.id] })
const start = () => starting(current(), current())
const finish = (id: string) => {
  save("message", { ...get("message", id)!, note: "done" })
  save("project", { ...current(), reading: undefined })
}
await start()
assert.equal(turns.length, 1)
assert.equal(turns[0]!.action, "start")
assert.equal(turns[0]!.model, opus)
assert.match(turns[0]!.text, /Keep this caption/)
assert.match(turns[0]!.text, /list\.txt/)
assert(turns[0]!.text.includes(words))
assert.match(get("message", first.id)!.went![0]!.why ?? "", /Transcript only/)
assert.deepEqual(requests, ["voice.wav"])
assert.deepEqual(transfers.map(t => t.id), [note.id])
assert(!transfers[0]!.input.includes(Buffer.from(bytes).toString("base64")))
finish(first.id)

const attached = await clip("attached.wav")
save("media", { ...attached, words: "Already transcribed." })
const next = wish(current(), { text: "Also check this", media: [attached.id] })
await start()
assert.equal(turns[1]!.action, "send")
assert.match(turns[1]!.text, /Already transcribed\./)
assert.match(turns[1]!.text, /Also check this/)
finish(next.id)

// Pending speech on an attached sound with a legacy MIME type must not
// start another proxy request, even when two recipients need the words.
const pending = await clip("pending.wav")
const legacy = save("media", { ...pending, type: "application/octet-stream", kind: "sound", hearing: Date.now() })
const waiting = [god, worker].map(s => bringWithSound(s, [legacy.id], { project: p.id, model: opus, waitMs: 2000 }))
await Bun.sleep(10)
save("media", { ...legacy, hearing: undefined, words: "Completed in the background." })
for (const result of await Promise.all(waiting)) {
  assert.match(result.text, /Completed in the background/)
  assert.equal(result.attachments.length, 0)
}
assert.deepEqual(requests, ["voice.wav"])

const missing = await clip("missing.wav")
delete process.env.SPEECH
const failed = wish(current(), { text: "Recover this message", media: [missing.id] })
await start()
await start()
assert.equal(turns.length, 2)
assert.equal(get("message", failed.id)?.state, "failed")
assert.deepEqual(get("message", failed.id)?.media, [missing.id])
assert(all("message").some(m => m.text.includes("speech proxy and retry")))
await assert.rejects(bring(worker, [missing.id], p.id, opus), /Transcript only/)
save("media", { ...missing, voice: { by: "owner", since: Date.now(), text: "Recovered late words" } })
orders["note.retry"]({ project: p.id, id: failed.id, retrySeq: 0 }, { id: "owner", owner: true, session: "" })
await start()
assert.equal(turns.length, 3)
assert.match(turns[2]!.text, /Recovered late words/)
assert.match(turns[2]!.text, /Recover this message/)
finish(failed.id)

const plan = (id: string, n: number, recording = voice.id) => save("quest", {
  id, n, project: p.id, title: "Recording " + n, goal: "Check this recording", media: [recording],
  state: "planning", round: 1, at: Date.now(),
})
const launch = (id?: string) => agent(p, "leader", id, {
  title: "Leader", branch: "voice-" + id, base: "origin/main", model: opus, media: [voice.id],
  message: files => "Check this recording\n" + files,
})
assert.ok("wait" in await launch(), "An unbound worker cannot receive the recording")
assert.equal(turns.length, 3)
const transcript = await launch(plan("transcript", 1).id)
assert.ok("thread" in transcript, JSON.stringify(transcript))
assert.equal(transcript.server, worker.id)
assert.equal(transcript.went?.[0]?.way, "words")
assert.equal(turns[3]!.model, opus)
assert(turns[3]!.text.includes(words))
const proxied = await bringWithSound({ ...worker, proxied: true }, [voice.id], { project: p.id, model: neon })
assert.equal(proxied.went[0]?.model, mapped)
assert.equal(proxied.attachments.length, 0)
assert.equal(transfers.length, 1)
assert(turns.every(t => !t.sound))
assert.deepEqual(uploads, [])
assert.deepEqual(requests, ["voice.wav"])
assert.deepEqual(Buffer.from((await read(voice.id))!.bytes), Buffer.from(bytes))
assert.deepEqual(get("media", voice.id)?.peaks, voice.peaks)
console.log("Transcript only", turns.map(t => [t.action, t.model]), { requests, uploads: uploads.length, transfers: transfers.map(t => t.id) })

// A fresh attempt with the old project snapshot must still see the reset.
save("project", { ...current(), voiceDelivery: undefined })
const automatic = plan("automatic", 2)
const pendingStart = await launch(automatic.id)
assert.ok("wait" in pendingStart && lost, JSON.stringify(pendingStart))
assert.equal(turns[4]!.sound?.attachments[0]?.name, "voice.wav")
assert(transfers[1]!.input.includes(Buffer.from(bytes).toString("base64")))
// A lost acknowledgment cannot authorize another upload, even after a
// preference change. Reconcile the original thread and its recorded route.
save("project", { ...current(), voiceDelivery: p.voiceDelivery, models: { ...p.models, god: neon } })
const realNow = Date.now
let clock = realNow()
Date.now = () => clock
const adopted = await (async () => {
  try {
    assert.ok("wait" in await launch(automatic.id))
    visible = true
    // An unresolved submitted intent keeps its original owner and backs off
    // for two seconds. A tick just before that deadline must do no work.
    clock += 1_999
    assert.ok("wait" in await launch(automatic.id))
    assert.deepEqual(lookups, [worker.id])
    clock++
    return await launch(automatic.id)
  } finally {
    Date.now = realNow
  }
})()
assert.ok("thread" in adopted && adopted.thread === lost.thread)
assert.equal(adopted.went?.[0]?.way, "sound")
assert.deepEqual(lookups, [worker.id, worker.id])
assert.equal(turns.length, 5)
assert.equal(uploads.length, 1)
console.log("Lost sound acknowledgment", { lookups, adopted: adopted.thread, uploads: uploads.length })
const switched = wish(current(), { text: "Switch model", media: [voice.id] })
await start()
assert.equal(turns[5]!.action, "start")
assert.equal(turns[5]!.model, neon)
assert.equal(turns[5]!.sound?.attachments[0]?.name, "voice.wav")
assert.deepEqual(transfers.slice(1).map(t => t.id), [voice.id, voice.id])
assert.equal(uploads.length, 2)
assert.deepEqual(requests, ["voice.wav"])
console.log("Automatic after reset and model switch", uploads)
finish(switched.id)
process.env.SPEECH = JSON.stringify({ url: "https://speech.invalid" })

const { AudioUnavailable } = await import("../../src/transcript-unavailable.ts")
const direct = { ...p.voiceDelivery, "antigravity/gemini-4-neon": "audio" as const }
save("project", { ...current(), voiceDelivery: direct })
const raw = await clip("original.wav")
const typed = "Keep my accompanying text"
const cached = "CACHED SPEECH MUST NOT APPEAR"
save("media", { ...raw, words: cached })
const assertDirect = (caption: string, id = raw.id) => {
  const turn = turns.at(-1)!
  assert(turn.text.includes(caption))
  assert(!turn.text.includes(cached))
  assert.equal(turn.sound?.audioRequired, true)
  assert.equal(turn.sound?.attachments.length, 1)
  const attachment = turn.sound!.attachments[0]!
  assert.equal(attachment.sizeBytes, bytes.length)
  assert(attachment.path.includes(id))
  const copy = transfers.findLast(t => t.id === id)!
  assert(copy.input.includes(Buffer.from(bytes).toString("base64")))
  assert.deepEqual(requests, ["voice.wav"])
}
const owner = { id: "owner", owner: true, session: "" }
const retry = (id: string, retrySeq = 0) => orders["note.retry"]({ project: p.id, id, retrySeq }, owner)
const directNote = wish(current(), { text: typed, media: [raw.id] })
await start()
assert.equal(turns.at(-1)!.action, "send")
assertDirect(typed)
finish(directNote.id)

const attempts = turns.length
const unspoken = await clip("never-transcribed.wav")
const waitingNote = wish(current(), { text: "Saved until verified", media: [unspoken.id] })
for (const [i, evidence] of [
  { real: "heard", at: Date.now() - 31 * 86400000 },
  { real: "heard", at: Date.now() + 86400000 },
  { real: "heard" },
  { real: "unknown", retryAfter: Date.now() + 86400000 },
  { real: "not", at: Date.now() },
].entries()) {
  if (i) retry(waitingNote.id, i - 1)
  setHearingRecord(god.id, neon, evidence as import("../../src/hearing.ts").HearingRecord)
  await start()
  assert.equal(get("message", waitingNote.id)?.state, "failed")
  assert.deepEqual(get("message", waitingNote.id)?.media, [unspoken.id])
  assert.equal(turns.length, attempts)
}
setHearingRecord(god.id, neon, { real: "heard", at: Date.now(), t3: true })
rejectCopy = unspoken.id
retry(waitingNote.id, 4)
await start()
assert.equal(turns.length, attempts)
assert.equal(get("message", waitingNote.id)?.state, "failed")
rejectCopy = ""
retry(waitingNote.id, 5)
await start()
assertDirect("Saved until verified", unspoken.id)
finish(waitingNote.id)

// The same recording is available after a confirmed transport refusal. A model
// change and explicit retry rebuild the message using the new recipient.
failure = new AudioUnavailable("The transport refused the audio.")
const rejected = wish(current(), { text: "Keep on refusal", media: [raw.id] })
await start()
failure = undefined
await start()
assert.equal(turns.length, attempts + 1)
assert.equal(get("message", rejected.id)?.state, "failed")
assert.deepEqual(Buffer.from((await read(raw.id))!.bytes), Buffer.from(bytes))
save("project", { ...current(), models: p.models })
retry(rejected.id)
await start()
assert.equal(turns.at(-1)!.model, opus)
assert(!turns.at(-1)!.sound)
assert(turns.at(-1)!.text.includes(cached))
assert(turns.at(-1)!.text.includes("Keep on refusal"))
finish(rejected.id)
save("project", { ...current(), models: { ...p.models, god: neon } })
const freshNote = wish(current(), { text: "Direct start", media: [raw.id] })
await start()
assert.equal(turns.at(-1)!.action, "start")
assertDirect("Direct start")
finish(freshNote.id)

failure = new t3.SoundDeliveryUnknown("lost-send")
const ambiguous = wish(current(), { text: "Once only", media: [raw.id] })
const count = turns.length
await start()
failure = undefined
assert.equal(get("message", ambiguous.id)?.state, "failed")
const arrived = late
late = undefined
retry(ambiguous.id)
await start()
assert.equal(get("message", ambiguous.id)?.state, "failed")
late = arrived
retry(ambiguous.id, 1)
await start()
assert.deepEqual(current().reading, [ambiguous.id])
assert.equal(turns.length, count)
finish(ambiguous.id)

// Even an old project snapshot and a previous failure must use today's mapped route.
save("server", { ...worker, proxied: true })
save("project", { ...current(), voiceDelivery: { ...direct, [mapped]: "audio" } })
const mappedRun = await agent(p, "leader", plan("routing-plan", 3, raw.id).id, {
  title: "Leader", branch: "mapped", base: "origin/main", model: neon, media: [raw.id], forceWords: true,
  message: files => typed + "\n" + files,
})
assert("thread" in mappedRun && mappedRun.went?.[0]?.model === mapped)
assertDirect(typed)
setHearingRecord(worker.id, mapped, { real: "not", at: Date.now() })
await assert.rejects(bringWithSound({ ...worker, proxied: true }, [raw.id], { project: p.id, model: neon }), AudioUnavailable)
save("server", worker)

const { attend } = await import("../../src/engine/turn.ts")
const { recordQuestion, setAnswerHandler } = await import("../../src/ask.ts")
const { ownerAnswer } = await import("../owner-fixture.ts")
setAnswerHandler(undefined)
const leader = { thread: "steer", server: worker.id, model: neon, started: Date.now(), link: "fake", heard: 0 }
const q = save("quest", { id: "steering", project: p.id, n: 4, title: "Sound", goal: "Check", round: 1, state: "planning",
  at: Date.now(), leader, words: [typed], media: [raw.id] })
const step = () => attend(current(), { who: "leader", questId: q.id })
await step()
assertDirect(typed)
assert.equal(get("quest", q.id)?.leader?.heard, 1)
const after = get("quest", q.id)!
const { question } = recordQuestion(after, { who: "leader", kind: "asked", about: "other", parts: [{ text: "Which?", choices: [] }], run: after.leader! })
save("quest", { ...get("quest", q.id)!, words: [typed, "Also listen"] })
assert(ownerAnswer(q.id, question.id, "The second one").ok)
const { act, add } = await import("../../src/engine/orders.ts")
const beforeAnswer = turns.length
failure = new AudioUnavailable("The audio was refused.")
await step()
failure = undefined
assert.equal(get("quest", q.id)?.state, "stuck")
assert(!get("quest", q.id)?.questions?.[0]?.sent)
assert.equal(get("quest", q.id)?.leader?.heard, 1)
act(get("quest", q.id)!, "again")
await step()
assert.equal(turns.length, beforeAnswer + 1)
assert(answers)
assertDirect("The second one")
assert(turns.at(-1)!.text.includes("Also listen"))
assert.equal(get("quest", q.id)?.leader?.heard, 2)
assert(get("quest", q.id)?.questions?.[0]?.sent)

// A recording without a caption must advance the stamp even when the next
// recording has the same empty caption. Do not replay the previous recording.
for (const name of ["one.wav", "two.wav"]) {
  const extra = await clip(name)
  const paused = save("quest", { ...get("quest", q.id)!, state: "paused", before: "planning" })
  const next = add(paused, "", [extra.id])
  save("quest", { ...next, state: "planning", before: undefined })
  const n: number = turns.length
  await step()
  assertDirect("See the attached files.", extra.id)
  await step()
  assert.equal(turns.length, n + 1)
}
const { retryVoice } = await import("../../src/engine/voice-hold.ts")
const finalClip = await clip("late.wav")
const paused = save("quest", { ...get("quest", q.id)!, state: "paused", before: "planning" })
save("quest", { ...add(paused, "Keep this last change", [finalClip.id]), state: "planning", before: undefined })
const beforeLost = turns.length
failure = new t3.SoundDeliveryUnknown("lost-steer")
await step()
failure = undefined
assert.equal(get("quest", q.id)?.state, "stuck")
const savedReply = late
late = { text: "Unrelated newer turn" }
await retryVoice(get("quest", q.id)!)
assert.equal(get("quest", q.id)?.state, "stuck")
late = savedReply
await retryVoice(get("quest", q.id)!)
assert.equal(get("quest", q.id)?.state, "planning")
assert.equal(get("quest", q.id)?.leader?.heard, 5)
await step()
assert.equal(turns.length, beforeLost)
assert.deepEqual(requests, ["voice.wav"])
// A lost reply in private quest chat must recover in that chat without another send.
const chat = { by: owner.id, questChat: q.id, media: [raw.id] }
const opening = wish(current(), { ...chat, text: "Private recording" })
await start()
assertDirect("Private recording")
finish(opening.id)
const privateNote = wish(current(), { ...chat, text: "Private retry" })
const beforeRetry = turns.length
failure = new t3.SoundDeliveryUnknown("lost-chat")
await start()
failure = undefined
assert.equal(get("message", "missed-" + privateNote.id)?.questChat, q.id)
retry(privateNote.id)
await start()
assert.deepEqual(current().reading, [privateNote.id])
assert.equal(current().god?.told?.questChat, q.id)
assert.equal(turns.length, beforeRetry)
assert.deepEqual(requests, ["voice.wav"])
console.log("Direct audio, original bytes, late confirmation, mapped Leader and guarded answer", { turns: turns.length, additionalSTT: requests.length - 1 })
process.exit(0)
