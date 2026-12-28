/** A stored original may be larger than anything we can give a model. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BringSoundOptions } from "../../src/files.ts"
import type { Media } from "../../src/types.ts"

if (!process.env.ICHOR_PROCESSING_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-processing-"))
  let code = 1
  try {
    code = await Bun.spawn([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH, HOME: home, ICHOR_HOME: home, ICHOR_PROCESSING_CHILD: "1",
        ICHOR_EMPTY: "1", ICHOR_TEST: "1", SPEECH: JSON.stringify({ url: "https://speech.invalid" }),
      },
      stdout: "inherit", stderr: "inherit",
    }).exited
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(code)
}

const { MOST } = await import("../../src/limits.ts")
assert.equal(MOST, 52_428_800)
const { get, save, home } = await import("../../src/store.ts")
const media = await import("../../src/media.ts")
const reads: string[] = [], copies: string[] = [], extracts: string[] = []
let proxyCalls = 0
const bodies = new Map<string, Uint8Array>()
const read: typeof media.read = async id => {
  reads.push(id)
  const doc = get("media", id), bytes = bodies.get(id)
  return doc && bytes ? { doc, bytes } : undefined
}
mock.module("../../src/media.ts", () => ({ ...media, read }))
globalThis.fetch = Object.assign(async () => {
  proxyCalls++
  return Response.json({ text: "unexpected transcription" })
}, { preconnect: fetch.preconnect }) as typeof fetch

const { bringFiles, bringFilesWithSound } = await import("../../src/files.ts")
const { bringFilm, handleFilm } = await import("../../src/film.ts")
const { recorded, wakeLateVoice } = await import("../../src/voice.ts")
const { view } = await import("../../src/view.ts")
const { transcribe, PROXY_MAX_BYTES } = await import("../../src/speech.ts")
const { decideSound } = await import("../../src/sound.ts")
const { readable } = await import("../../src/readable.ts")
const me = { id: "owner", owner: true, session: "" }
const server = { id: "local", ssh: null, on: true }
const model = "codex/gpt-5"
const opts: BringSoundOptions = {
  model, waitMs: 0,
  directSound: { decideSound, getHearing: () => ({ real: "heard", at: Date.now() }) },
  run: async (_server, _script, env) => {
    copies.push(env?.ID ?? "")
    return { ok: true, out: "@media_dir /files", err: "" }
  },
  view: async m => {
    extracts.push(m.id)
    return { kind: "text", text: "small document", missing: [] }
  },
}
function store(id: string, kind: Media["kind"], type: string, name: string, size = MOST + 1) {
  return save("media", { id, kind, name, type, size, by: me.id, at: Date.now() })
}
const sound = store("sound", "sound", "audio/wav", "a.wav")
const video = store("video", "video", "video/mp4", "b.mp4")
const program = store("program", "program", "application/octet-stream", "c.exe")
const pdf = store("document", "pdf", "application/pdf", "d.pdf", 524_288_000)
const zip = store("archive", "zip", "application/zip", "e.zip")
const reason = /only in Ichor.*50 MB/
for (const doc of [sound, video, program, pdf, zip]) {
  assert.match(await bringFiles(server, [doc.id], opts), reason)
  assert.match((await view(doc)).missing.join(" "), reason)
}
assert.match(await bringFilm(server, video, MOST * 2, opts.run), reason)
assert.equal((await handleFilm(new Request("https://example.invalid/film", { method: "POST" }), me, video.id)).status, 413)
assert.equal((await recorded(sound, me, undefined, "later")).hearing, undefined)
save("media", { ...sound, hearing: Date.now() })
wakeLateVoice()
assert.equal(get("media", sound.id)?.hearing, undefined)
await assert.rejects(transcribe(sound.id), reason)
const mp3 = store("mp3", "sound", "audio/mpeg", "f.mp3", PROXY_MAX_BYTES + 1)
await assert.rejects(transcribe(mp3.id), /25 MB/)
assert.equal((await bringFilesWithSound(server, undefined, opts)).text, "")
assert.match(await bringFiles(server, ["gone"], opts), /could not be read/)
await assert.rejects(bringFilesWithSound(server, [sound.id], opts), reason)
for (const mode of ["transcript", "audio"] as const) {
  const project = save("project", {
    id: mode, name: mode, url: "https://example.invalid/project", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, party: model, judge: model, helper: model, leader: model }, voiceDelivery: { [model]: mode },
  })
  await assert.rejects(bringFilesWithSound(server, [sound.id], { ...opts, project: project.id }), reason)
}
await assert.rejects(bringFilesWithSound(server, [mp3.id], { ...opts, project: "transcript" }), /25 MB/)
const route = "antigravity/gemini-4-neon"
const audio = get("project", "audio")!
save("project", { ...audio, voiceDelivery: { [model]: "audio", [route]: "audio" } })
await assert.rejects(bringFilesWithSound(server, [mp3.id], { ...opts, project: audio.id, model: route }), /20 MB/)
assert.deepEqual({ reads, copies, extracts, proxyCalls }, { reads: [], copies: [], extracts: [], proxyCalls: 0 })
console.log("Over limit", { reads, copies, extracts, proxyCalls })

const path = join(home, "oversize")
writeFileSync(path, "")
truncateSync(path, MOST + 1)
for (const kind of ["program", "pdf"] as const) {
  assert.match((await readable(path, kind, kind)).missing.join(" "), /too large.*50 MB/)
}

const edge = store("edge", "sound", "audio/wav", "edge.wav", MOST)
const wav = new Uint8Array(MOST)
const { encodeWav } = await import("../../src/wav.ts")
wav.set(encodeWav(new Int16Array(1), 16_000))
const header = new DataView(wav.buffer)
header.setUint32(4, MOST - 8, true)
header.setUint32(40, MOST - 44, true)
bodies.set(edge.id, wav)
const delivered = await bringFilesWithSound(server, [edge.id], opts)
assert.equal(delivered.attachments[0]?.sizeBytes, MOST)
assert.deepEqual(reads, [edge.id])
assert.deepEqual(copies, [edge.id])
save("media", { ...edge, size: MOST + 1 })
await assert.rejects(delivered.buildFallbackText(), reason)
assert.deepEqual(reads, [edge.id])
assert.equal(proxyCalls, 0)
console.log("Delivered bytes", delivered.attachments[0]?.sizeBytes, "extra reads on retry", reads.length - 1)

const short = store("short", "text", "text/plain", "note.txt", 5)
bodies.set(short.id, new TextEncoder().encode("hello"))
const mixed = await bringFilesWithSound(server, [pdf.id, short.id], opts)
assert.match(mixed.text, reason)
assert.match(mixed.text, /small document/)
assert.deepEqual(extracts, [short.id])
assert.deepEqual(copies, [edge.id, short.id])
bodies.set(short.id, new Uint8Array(MOST + 1))
assert.match(await bringFiles(server, [short.id], opts), reason)
assert.deepEqual(copies, [edge.id, short.id])
assert.deepEqual(extracts, [short.id])
console.log("Mixed delivery and actual byte guard", { copies, extracts })
