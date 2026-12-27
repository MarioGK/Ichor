/** Uploaded bytes and pending jobs survive a real process restart against isolated storage. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { VoiceMedia } from "../../src/voice-intent.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.env.ICHOR_AUDIO_UPLOAD
if (!phase) {
  const root = mkdtempSync(join(tmpdir(), "ichor-audio-upload-"))
  const ts = fakeTs()
  try {
    for (const step of ["upload", "resume"]) {
      const child = Bun.spawn([process.execPath, import.meta.path], {
        stdout: "inherit", stderr: "inherit",
        env: { ...ts.env, PATH: process.env.PATH!, HOME: root, ICHOR_HOME: root, ICHOR_EMPTY: "1",
          ICHOR_TEST: "1", SPEECH: '{"url":"https://speech.invalid"}', ICHOR_AUDIO_UPLOAD: step },
      })
      assert.equal(await child.exited, 0, step)
    }
  } finally {
    await ts.close()
    rmSync(root, { recursive: true, force: true })
  }
  process.exit(0)
}

const { openKey } = await import("../../src/auth.ts")
const { all, get, home, openStore, save, settled } = await import("../../src/store.ts")
const { upload, read } = await import("../../src/media.ts")
const { parts } = await import("../../src/parts.ts")
const { encodeWav } = await import("../../src/wav.ts")
const { rememberPiece } = await import("../../src/voice-results.ts")
const voice = await import("../../src/voice.ts")
const { PROXY_MAX_BYTES, transcribe } = await import("../../src/speech.ts")
await openStore()
const me = { id: "owner", owner: true, session: "" }
const cookie = openKey(readFileSync(join(home, "key"), "utf8").trim())!.split(";")[0]!
const project = "harbor"
const model = "codex/example"
const take = "a".repeat(24)
const bytes = encodeWav(new Int16Array(16000).fill(9000))
const calls: string[] = []
const real = globalThis.fetch
globalThis.fetch = (async (input: Request | URL | string, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (!url.startsWith("https://speech.invalid/")) return real(input, init)
  calls.push(url)
  return Response.json({ text: "Spoken words", language: "en" })
}) as unknown as typeof fetch
const request = (path: string, method = "POST", body?: Uint8Array<ArrayBuffer>, type = "audio/wav") =>
  new Request("https://ichor.invalid" + path, { method, headers: { cookie, "content-type": type }, body })
const part = async (path: string, method = "POST", body?: Uint8Array<ArrayBuffer>) => {
  const res = await parts(request("/media/up" + path, method, body), me)
  assert.equal(res.status, 200, path)
  return res
}
async function check(m: VoiceMedia, original = bytes) {
  assert.equal(m.skipVoiceSTT, true, m.name)
  assert.equal(m.hearing, undefined)
  assert.equal(m.hearingParts, undefined)
  assert.equal(m.words, undefined)
  assert.equal(m.project, project)
  assert.equal(m.size, original.length)
  const stored = await read(m.id)
  assert.equal((stored?.doc as VoiceMedia).skipVoiceSTT, true)
  assert.ok(stored && Buffer.from(stored.bytes).equals(original))
  if (m.type === "audio/wav") {
    assert.equal(m.seconds, 1)
    assert.ok(m.peaks?.length)
  }
}

const query = "?project=harbor&name=resume.wav&size=" + bytes.length
const keyFile = join(home, "resume-key")
if (phase === "upload") {
  const p = save("project", {
    id: project, name: "Harbor", url: "https://example.invalid", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, helper: model, judge: model },
  })
  const begin = await (await part(query)).json() as { key: string }
  writeFileSync(keyFile, begin.key)
  await part("/" + begin.key + "?at=0", "PUT", bytes.slice(0, 500))
  const meta = { by: me.id, project, name: "voice.wav", take }
  const file = await upload(request("/media?voice=audio", "POST", bytes), { ...meta, voiceMode: "audio" })
  const direct = await voice.recorded(file, me, project, "audio")
  assert.equal(calls.length, 0, "Direct audio upload must skip the speech proxy")
  await check(direct)
  assert.equal(get("project", project)?.voiceDelivery, undefined)
  save("project", { ...p, voiceDelivery: { [model]: "audio", "other/example": "transcript" } })
  rememberPiece(me.id, project, take, 0, 0, bytes, "Cached words")
  const cached = await upload(request("/media", "POST", bytes), { ...meta, voiceDone: true })
  await check(await voice.recorded(cached, me, project, "done"))
  const ordinary = await upload(request("/media", "POST", bytes), { ...meta, name: "attached.wav" })
  await check(await voice.recorded(ordinary, me, project, null))
  const once = query + "&done=1&once=" + take
  const small = await (await part(once, "POST", bytes)).json() as VoiceMedia
  await check(small)
  assert.equal(((await (await part(once, "POST", bytes)).json()) as VoiceMedia).id, small.id)
  assert.equal((await parts(request("/media/up" + query + "&voice=audio"), { ...me, owner: false, id: "guest" })).status, 403)

  const large = new Uint8Array(PROXY_MAX_BYTES + 1)
  large.set([73, 68, 51, 3, 0, 0, 0, 0, 0, 0, 255, 251, 144, 0])
  const mp3 = await upload(request("/media", "POST", large, "audio/mpeg"), { ...meta, name: "large.mp3" })
  await check(await voice.recorded(mp3, me, project, null), large)
  const piece = request("/media/" + mp3.id + "/words?n=0&of=2", "POST", bytes)
  assert.equal((await voice.mediaWordsPiece(piece, new URL(piece.url), mp3.id, true, () => {})).status, 409)
  const caption = "Keep this caption"
  save("media", { ...file, voice: { by: me.id, since: Date.now(), text: "Stale words" }, hearing: Date.now() })
  assert.equal(voice.withText(caption, [file.id], me), caption)
  save("message", { id: "caption", project, from: "you", by: me.id, media: [file.id], text: caption, note: "done", at: Date.now() })
  voice.deliverText(file.id, "Late words")
  assert.deepEqual(all("message").map(m => m.text), [caption])
  save("media", { ...ordinary, hearing: Date.now() })
  assert.deepEqual(calls, [])
  console.log("Direct uploads, cached take and rejected large piece, proxy calls", calls.length)
} else {
  voice.start(() => false)
  const path = "/" + readFileSync(keyFile, "utf8")
  assert.equal(((await (await part(path, "GET")).json()) as { at: number }).at, 500)
  await part(path + "?at=500", "PUT", bytes.slice(500))
  const resumed = await (await part(path)).json() as VoiceMedia
  await check(resumed)
  assert.equal(((await (await part(path)).json()) as VoiceMedia).id, resumed.id)
  for (const m of all("media")) if (m.type === "audio/wav") {
    await check(m)
    await check(await voice.recorded(m, me, project, null))
  }
  assert.deepEqual(calls, [])
  console.log("Restart, resumed upload and repeated completion, proxy calls", calls.length)
  const dictation = request("/voice?project=harbor&take=" + take + "&n=0", "POST", bytes)
  const response = await voice.route(dictation, new URL(dictation.url), true, () => {})
  assert.equal(response?.status, 200)
  assert.equal(calls.length, 1)
  save("project", { ...get("project", project)!, voiceDelivery: { [model]: "transcript" } })
  assert.equal(await transcribe(resumed.id, { me, project }), "Spoken words")
  assert.equal(calls.length, 2)
  console.log("Explicit dictation and deliberate transcription after a preference change, proxy calls", calls.length)
}
await settled()
process.exit(0)
