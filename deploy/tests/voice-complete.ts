/** Isolated speech proxy, real media operations and fake TerraScale, two separate processes across a restart. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const phase = process.env.ICHOR_VOICE_COMPLETE
if (!phase) {
  const root = mkdtempSync(join(tmpdir(), "ichor-voice-complete-"))
  const ts = fakeTs()
  try {
    for (const step of ["send", "resume"]) {
      const child = Bun.spawn([process.execPath, import.meta.path], {
        stdout: "inherit", stderr: "inherit",
        env: {
          PATH: process.env.PATH!, HOME: root, ICHOR_HOME: root, ICHOR_EMPTY: "1", ICHOR_TEST: "1",
          ...ts.env, SPEECH: '{"url":"https://speech.invalid"}', ICHOR_VOICE_COMPLETE: step,
        },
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
const { keep, read } = await import("../../src/media.ts")
const { decodeWav, encodeWav, SAMPLE_RATE } = await import("../../src/wav.ts")
const { PROXY_MAX_BYTES } = await import("../../src/speech.ts")
const { recorded, mediaWordsPiece, route, start, waitForWords, withText } = await import("../../src/voice.ts")
await openStore()
const me = { id: "owner", owner: true, session: "" }
const cookie = openKey(readFileSync(join(home, "key"), "utf8").trim())!.split(";")[0]!
const wav = (sample: number) => encodeWav(new Int16Array(8000).fill(sample))
const clip = (name: string, sample: number) => keep(wav(sample), { by: me.id, name, voiceDone: true })
const byName = (name: string) => all("media").find(m => m.name === name)!
const calls: number[] = []
const first = "First lighthouse " + "rolling waves ".repeat(1600) + "middle canyon"
const last = "final orchard"
const caption = "My edited caption"
const delayed = Promise.withResolvers<void>()
const interrupted = Promise.withResolvers<void>()
let largest = 0
let bad = false

// Read the actual PCM from each outgoing file. Naming a different file cannot change its answer.
const fetchStore = globalThis.fetch
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  if (!url.startsWith("https://speech.invalid/")) return fetchStore(input, init)
  const file = init?.body instanceof FormData && init.body.get("file")
  if (url !== "https://speech.invalid/audio/transcriptions" || !(file instanceof File) || file.size > PROXY_MAX_BYTES) {
    bad = true
    return new Response(null, { status: 400 })
  }
  largest = Math.max(largest, file.size)
  const bytes = new DataView(await file.arrayBuffer())
  const sample = bytes.getInt16(44, true)
  if (bytes.byteLength > 1024 * 1024) {
    if (bytes.getInt16(bytes.byteLength - 2, true) === 13000) {
      calls.push(13000)
      return Response.json({ text: last })
    }
    if (sample !== 11000 || bytes.getInt16(44 + 14 * 1024 * 1024, true) !== 12000) bad = true
  }
  calls.push(sample)
  const reply = (text: string) => Response.json({ text, language: "en" })
  switch (sample) {
    case 1000: await delayed.promise; return reply("Blue boat")
    case 2000: return reply("Green hill")
    case 3000: return reply("My password is test12345. " + first)
    case 4000: return reply(last)
    case 5000: return calls.filter(x => x === sample).length === 1 ? new Response(null, { status: 503 }) : reply("Retry succeeded")
    case 6000: return new Response(null, { status: 400 })
    case 7000:
      if (phase === "send") { interrupted.resolve(); await new Promise(() => {}) }
      return reply("After restart")
    case 8000: return reply(first)
    case 9000: return reply(last)
    case 10000: return reply("")
    case 11000: return reply(first)
  }
  bad = true
  return new Response(null, { status: 400 })
}) as unknown as typeof fetch

function post(path: string, sample: number) {
  const url = new URL(path, "https://ichor.invalid")
  const req = new Request(url, { method: "POST", headers: { cookie, "content-type": "audio/wav" }, body: wav(sample) })
  return { url, req }
}
async function browserPiece(id: string, n: number, sample: number) {
  const { url, req } = post(`/media/${id}/words?n=${n}&of=2`, sample)
  const res = await mediaWordsPiece(req, url, id, true, () => {})
  assert.equal(res.status, 200)
  return await res.json() as { done: boolean }
}
const wait = (id: string) => waitForWords(id, 10_000)
const done = (file: Awaited<ReturnType<typeof keep>>) => recorded(file, me, undefined, "done")

if (phase === "send") {
  const one = await clip("one.wav", 1000)
  const two = await clip("two.wav", 2000)
  await done(one)
  await done(one)
  assert.equal(withText(caption, [one.id], me), caption)
  assert.equal(get("media", one.id)?.words, undefined)
  await done(two)
  const media = [one.id, two.id]
  const text = withText(caption, media, me)
  save("message", { id: "sent", project: "test", from: "you", by: me.id, media, text, at: Date.now(), note: "done" })
  delayed.resolve()
  assert.deepEqual(await Promise.all(media.map(wait)), ["Blue boat", "Green hill"])
  await done(one)
  assert.deepEqual(calls, [1000, 2000])
  assert.equal(withText("Edited again", media, me), "Edited again")
  assert.deepEqual(all("message").map(m => m.text), [caption])

  // Final proxy pieces arrive out of order. Editing stays bounded while stored speech remains whole.
  const take = "a".repeat(24)
  for (const n of [1, 0]) {
    const { req, url } = post(`/voice?take=${take}&n=${n}&start=${8000 * n}`, n ? 4000 : 3000)
    const res = await route(req, url, true, () => {})
    assert.equal(res?.status, 200)
    const body = await res!.json() as { text: string }
    if (!n) assert.equal(body.text.length, 20_000)
  }
  const audio = encodeWav(new Int16Array(16000).fill(3000).fill(4000, 8000))
  const cached = await keep(audio, { by: me.id, voiceDone: true, name: "cached.wav", take })
  await done(cached)
  assert.equal(await wait(cached.id), `My password is (hidden). ${first} ${last}`)
  assert.deepEqual(calls, [1000, 2000, 4000, 3000])
  const mismatch = await keep(wav(2000), { by: me.id, voiceDone: true, name: "different.wav", take })
  await done(mismatch)
  assert.equal(await wait(mismatch.id), "Green hill")

  // Repeat real speech to 28 MiB at 16 kHz so even after resampling it must be split.
  const source = decodeWav(readFileSync(join(import.meta.dir, "../voice/live-en.wav")))
  const pcm = new Int16Array(14 * 1024 * 1024)
  for (let i = 0; i < pcm.length; i++) {
    const index = Math.floor(i * source.sampleRate / SAMPLE_RATE) % source.samples.length
    pcm[i] = Math.round(source.samples[index]! * 32767)
  }
  // Distinct samples identify the beginning, middle and end independently of filenames.
  pcm[0] = 11000
  pcm[7 * 1024 * 1024] = 12000
  pcm[pcm.length - 1] = 13000
  const long = await keep(encodeWav(pcm), { by: me.id, name: "long.wav", voiceDone: true })
  assert.ok(long.size > PROXY_MAX_BYTES)
  await done(long)
  assert.equal(await wait(long.id), first + " " + last)
  assert.deepEqual(calls.slice(-2), [11000, 13000])
  assert.ok(first.indexOf("middle canyon") > 20_000)
  console.log(`WAV ${long.size} bytes, largest proxy file ${largest} bytes, ${get("media", long.id)!.words!.length} characters through "${last}".`)

  const retry = await clip("retry.wav", 5000)
  await done(retry)
  assert.equal(await wait(retry.id), "Retry succeeded")
  assert.equal(calls.filter(x => x === 5000).length, 2)
  for (const sample of [6000, 10000]) {
    const missing = await clip(`missing-${sample}.wav`, sample)
    await done(missing)
    assert.equal(await wait(missing.id), undefined)
    assert.equal(withText(caption, [missing.id], me), caption)
    assert.equal(get("media", missing.id)?.words, undefined)
    assert.equal(get("media", missing.id)?.hearing, undefined)
    assert.deepEqual((await read(missing.id))?.bytes, wav(sample))
  }

  const mp3 = new Uint8Array(PROXY_MAX_BYTES + 1)
  mp3.set([73, 68, 51, 3, 0, 0, 0, 0, 0, 0, 255, 251, 144, 0])
  const browser = await keep(mp3, { name: "browser.mp3", type: "audio/mpeg", by: me.id })
  await done(browser)
  assert.equal((await browserPiece(browser.id, 1, 9000)).done, false)
  const pending = await clip("pending.wav", 7000)
  await done(pending)
  await Promise.race([interrupted.promise, Bun.sleep(5000)])
  assert.equal(calls.at(-1), 7000)
  assert.ok(get("media", pending.id)?.hearing)
  assert.ok(!bad)
  await settled()
  process.exit(0)
}

start(() => false)
assert.equal(await wait(byName("pending.wav").id), "After restart")
const browser = byName("browser.mp3")
assert.equal((await browserPiece(browser.id, 1, 9000)).done, false)
assert.equal((await browserPiece(browser.id, 0, 8000)).done, true)
assert.equal(await wait(browser.id), first + " " + last)
assert.deepEqual(calls, [7000, 8000])
assert.deepEqual(all("message").map(m => m.text), [caption])
assert.equal(byName("one.wav").words, "Blue boat")
assert.equal(byName("two.wav").words, "Green hill")
assert.equal(byName("long.wav").words, first + " " + last)
assert.ok(!bad)
await settled()
console.log("Completed recordings kept independent words across edits, delay, retry and restart. Missing words preserved audio. Browser pieces resumed in order.")
process.exit(0)
