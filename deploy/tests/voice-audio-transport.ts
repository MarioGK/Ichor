/** Reuse parity's isolated home, fake T3 CLI and loopback MCP server. */
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
const { AudioUnavailable, TranscriptUnavailable } = await import("../../src/transcript-unavailable.ts")

assert.ok(AudioUnavailable, "Audio without transcription must hold an incomplete turn")
const { transportFixture: { srv, proj, mkThread, mkRun, st, closeFixture } } = await import("./voice-send-parity.ts")
const { save } = await import("../../src/store.ts")
const { keep, read } = await import("../../src/media.ts")
const { encodeWav } = await import("../../src/wav.ts")
const { bringFilesWithSound } = await import("../../src/files.ts")
const { decideSound, MiB } = await import("../../src/sound.ts")
const { setHearingRecord, getHearing } = await import("../../src/hearing.ts")
const t3 = await import("../../src/t3.ts")

const originalFetch = globalThis.fetch
let speech = 0, fallback = 0
process.env.SPEECH = JSON.stringify({ url: "https://speech.invalid" })
globalThis.fetch = new Proxy(originalFetch, {
  async apply() {
    speech++
    return Response.json({ text: "unexpected transcription" })
  },
})

try {
  const model = "codex/gpt-6.3-astra:medium"
  const project = save("project", { ...proj, voiceDelivery: { "codex/gpt-6.3-astra": "audio" } })
  const typed = "Keep these exact typed words."
  const bytes = [encodeWav(new Int16Array(640).fill(400)), encodeWav(new Int16Array(960).fill(-800))]
  const [a, b] = await Promise.all(bytes.map((data, i) => keep(data, {
    name: `voice-${i}.wav`, type: "audio/wav", by: "owner", project: project.id,
  })))
  assert(a && b)
  save("media", { ...a, words: typed })
  const ids = [a.id, b.id]
  const opts = { project: project.id, model, noteText: typed, directSound: { decideSound, getHearing } }
  let copies = 0
  const failCopy = async () => { copies++; throw new Error("private transfer details") }
  const blocked = (files = ids) => assert.rejects(bringFilesWithSound(srv, files, { ...opts, run: failCopy }), AudioUnavailable)
  await blocked()
  setHearingRecord(srv.id, model, { real: "heard", at: Date.now() - 31 * 86_400_000 })
  await blocked()
  setHearingRecord(srv.id, model, { real: "not", at: Date.now() })
  await blocked()
  setHearingRecord(srv.id, model, { real: "heard", at: Date.now() })
  await assert.rejects(bringFilesWithSound(srv, ids, { ...opts, directSound: undefined }), AudioUnavailable)
  await blocked([a.id, "missing"])
  await blocked(Array(9).fill(a.id))
  await blocked(Array(11).fill(a.id))
  for (const bad of [{ name: "bad.bin" }, { type: "audio/nonsense" }, { size: b.size + 1 }, { size: 51 * MiB }]) {
    save("media", { ...b, ...bad })
    await blocked()
  }
  save("media", b)
  assert.equal(copies, 0, "preflight the entire batch before the first copy")
  await blocked()
  assert.equal(copies, 1)
  const uncached = await bringFilesWithSound(srv, [b.id], opts)
  assert.equal(uncached.audioRequired, true)
  await assert.rejects(uncached.buildFallbackText(), AudioUnavailable)
  save("media", { ...b, words: "PRIVATE".repeat(12_000) })
  const brought = await bringFilesWithSound(srv, ids, opts)
  assert.equal(brought.audioRequired, true)
  assert.deepEqual(brought.went.map(w => w.way), ["sound", "sound"])
  assert.doesNotMatch(brought.text, /PRIVATE|transcript|words already|Keep these/)
  await assert.rejects(brought.buildFallbackText(), AudioUnavailable)
  const sound = { ...brought, buildFallback: async () => { fallback++; return "never" } }
  const message = typed + "\n" + brought.text
  const run = mkRun(mkThread("required").threadId)
  const send = () => t3.send(run, message, { guard: () => true, answers: true }, sound)
  const launch = (guard?: () => boolean) => t3.start(srv, project, {
    title: "[Q4][T4][BUILDER] Required audio", branch: "ichor/required-launch", base: "origin/main", model, message, sound, guard,
  })
  const att = sound.attachments[0]!
  for (const attachments of [[], [{ ...att, name: "bad\n.wav" }], Array(2).fill({ ...att, sizeBytes: 26 * MiB })]) {
    await assert.rejects(t3.send(run, message, srv, { ...sound, attachments }), AudioUnavailable)
  }
  assert.equal(st.authCalls, 0)
  writeFileSync(att.path, new Uint8Array(att.sizeBytes))
  await assert.rejects(send(), AudioUnavailable)
  writeFileSync(att.path, bytes[0]!)
  st.failUpload = true
  await assert.rejects(send(), AudioUnavailable)
  await assert.rejects(launch(), AudioUnavailable)
  await assert.rejects(launch(() => true), AudioUnavailable)
  assert.equal(st.mcpLaunchCalls + st.mcpSendCalls, 0)
  st.failUpload = false
  const reject = () => Response.json({ jsonrpc: "2.0", id: 500, error: { code: -32602, message: "invalid attachment" } })
  st.mcpSendHandler = st.mcpLaunchHandler = reject
  await assert.rejects(send(), (e: unknown) => e instanceof TranscriptUnavailable && /saved/.test(e.message) && !/transcript only/i.test(e.message))
  await assert.rejects(launch(), AudioUnavailable)
  const outgoing: Record<string, unknown>[] = []
  const lost = () => new Response("timeout", { status: 502 })
  st.mcpSendHandler = (args, thread) => {
    outgoing.push(args)
    thread!.runCount++
    thread!.messages.push({ role: "user", text: String(args.message) })
    return lost()
  }
  st.mcpLaunchHandler = args => {
    outgoing.push(args)
    mkThread("accepted", { projectId: String(args.projectId), title: String(args.title), branch: "ichor/required-launch" })
    return lost()
  }
  await send()
  assert.equal((await launch()).thread, "accepted")
  assert.equal(st.mcpLaunchCalls, 2)
  assert.equal(st.mcpSendCalls, 2)
  assert.equal(outgoing.length, 2)
  for (const args of outgoing) {
    assert.equal(String(args.message).split(typed).length, 2)
    assert.doesNotMatch(String(args.message), /PRIVATE|transcript\.txt/)
    assert.deepEqual((args.attachments as { id: string }[]).map(x => st.uploads.get(x.id)), bytes)
  }
  st.mcpSendHandler = undefined
  await send()
  assert.equal(st.mcpSendCalls, 3)
  st.mcpSendHandler = lost
  await assert.rejects(send(), t3.SoundDeliveryUnknown)
  assert.equal(st.mcpSendCalls, 4)
  assert.equal(st.cliSendCalls + st.cliStartCalls + fallback + speech, 0)
  assert.deepEqual((await read(a.id))?.bytes, bytes[0])
  assert.deepEqual((await read(b.id))?.bytes, bytes[1])
  console.log("PASS: required audio, complete original uploads, typed text once, no STT or fallback, lost replies reconciled")
} finally {
  globalThis.fetch = originalFetch
  closeFixture()
}
