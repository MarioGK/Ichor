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
const transfers: { id: string; input: string }[] = []
const servers = await import("../../src/servers.ts")
const run: typeof servers.run = async (_server, _script, env, input) => {
  const id = env?.ID ?? ""
  transfers.push({ id, input: input ?? "" })
  return { ok: true, out: "@media_dir /media/" + id, err: "" }
}
mock.module("../../src/servers.ts", () => ({ ...servers, run }))
const t3 = await import("../../src/t3.ts")
const turns: { action: string; model: string; text: string; sound?: SoundSendOptions }[] = []
const uploads: string[] = []
let lost: Run | undefined
let visible = false
const lookups: string[] = []
function capture(action: string, model: string, text: string, sound?: SoundSendOptions) {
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
  send: async (r: Run, text: string, _opts: unknown, sound?: SoundSendOptions) => capture("send", r.model, text, sound),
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

const plan = (id: string, n: number) => save("quest", {
  id, n, project: p.id, title: "Recording " + n, goal: "Check this recording", media: [voice.id],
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
assert.ok("wait" in await launch(automatic.id))
visible = true
const adopted = await launch(automatic.id)
assert.ok("thread" in adopted && adopted.thread === lost.thread)
assert.equal(adopted.went?.[0]?.way, "sound")
assert.deepEqual(lookups, [worker.id, worker.id])
assert.equal(turns.length, 5)
assert.equal(uploads.length, 1)
console.log("Lost sound acknowledgment", { lookups, adopted: adopted.thread, uploads: uploads.length })
wish(current(), { text: "Switch model", media: [voice.id] })
await start()
assert.equal(turns[5]!.action, "start")
assert.equal(turns[5]!.model, neon)
assert.equal(turns[5]!.sound?.attachments[0]?.name, "voice.wav")
assert.deepEqual(transfers.slice(1).map(t => t.id), [voice.id, voice.id])
assert.equal(uploads.length, 2)
assert.deepEqual(requests, ["voice.wav"])
console.log("Automatic after reset and model switch", uploads)
process.exit(0)
