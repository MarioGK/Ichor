/** Exercise real disk files and streaming downloads with at most one part per request. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, renameSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Me } from "../../src/auth.ts"
import type { Media } from "../../src/types.ts"

const childKey = process.argv[2]
const home = childKey ? process.env.ICHOR_HOME! : mkdtempSync(join(process.env.ICHOR_HOME ?? tmpdir(), "boundaries-"))
process.env.ICHOR_HOME = home
process.env.TS_KEY = ""
const { parts, sweep } = await import("../../src/parts.ts")
const { read, serve, upload, keep, drop, TooBig } = await import("../../src/media.ts")
const { all, listen, terrascale } = await import("../../src/store.ts")
assert.equal(terrascale, undefined)

const limit = 524288000, part = 2097152, legacy = 52428800
const me: Me = { id: "owner", owner: true, session: "s" }
const other: Me = { id: "second", owner: true, session: "t" }
const dir = join(home, "media", "up")
let now = Date.now()
function request(path: string, method: string, body?: BodyInit, length?: number, user = me) {
  return parts(new Request("http://local/media/up" + path, {
    method, body, headers: length === undefined ? undefined : { "content-length": String(length) },
  }), user, { now: () => now })
}
const begin = (size: number, user = me) =>
  request(`?size=${size}&name=data.txt&type=text/plain`, "POST", undefined, undefined, user)
async function ok(r: Response) {
  const data = await r.json() as { key: string; at: number; part: number; wrong?: string }
  assert.equal(r.status, 200, JSON.stringify(data))
  return data
}
async function quota(r: Response) {
  assert.equal(r.status, 429)
  assert.equal((await r.json() as { code?: string }).code, "open_limit")
}
async function cancel(key: string, user = me) {
  await ok(await request("/" + key, "DELETE", undefined, undefined, user))
}

async function reservations() {
  // This first request also runs against the original server, without importing new constants.
  const full = await ok(await begin(limit))
  assert.equal(full.part, part)
  await quota(await begin(1))
  const independent = await ok(await begin(limit, other))
  assert.equal((await request("/" + full.key, "DELETE", undefined, undefined, other)).status, 404)
  await cancel(independent.key, other)
  await cancel(full.key)
  const large = await begin(limit + 1)
  assert.equal(large.status, 413)
  assert.match(await large.text(), /500 MB/)

  const pair = await Promise.all([begin(limit / 2 + 1), begin(limit / 2 + 1)])
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 429])
  await quota(pair.find(r => !r.ok)!)
  const winner = await ok(pair.find(r => r.ok)!)
  const rest = await ok(await begin(limit / 2 - 1))
  await quota(await begin(1))
  await cancel(winner.key)
  await cancel(rest.key)
  for (let i = 0; i < 16; i++) await ok(await begin(1))
  await quota(await begin(1))
  now += 86400000
  assert.equal(await sweep(dir, now), 0)
  assert.equal(await sweep(dir, ++now), 16)
  now = Date.now()
  const tiny = await ok(await begin(1))
  const path = "/" + tiny.key + "?at=0"
  assert.equal((await request(path, "PUT", undefined, 2)).status, 413)
  assert.equal((await request(path, "PUT", new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(1, 2)); c.close() },
  }))).status, 413)
  assert.equal((await ok(await request("/" + tiny.key, "GET"))).at, 0)
  await cancel(tiny.key)
  console.log("OK 500 MiB per person, concurrent reservations, isolation, 16 slots, 24h expiry, cancellation and overflow")
}

function block(index: number, size = part) {
  const bytes = new Uint8Array(size).fill(65 + index % 26)
  bytes.set(new TextEncoder().encode(String(index)))
  return bytes
}

async function transfer(size: number) {
  const { key } = await ok(await begin(size))
  const path = "/" + key
  const original = createHash("sha256")
  const before = all("media").length
  for (let at = 0; at < size; at += part) {
    const data = block(at / part, Math.min(part, size - at))
    original.update(data)
    if (at === 0) {
      // A different process commits part zero and exits with a broken second request.
      const child = Bun.spawnSync([process.execPath, import.meta.path, key], { env: process.env })
      assert.equal(child.exitCode, 0, child.stderr.toString())
      assert.equal((await ok(await request(path, "GET"))).at, part)
      assert.equal(statSync(join(dir, key + ".part")).size, part)
      assert.equal((await request(path + "?at=0", "PUT", data)).status, 409)
      continue
    }
    const result = await ok(await request(path + "?at=" + at, "PUT", data))
    assert.equal(result.at, at + data.length)
  }
  if (size === limit) {
    // Make the receipt directory unavailable only after the document is published.
    const off = listen(change => {
      if (change.kind === "media") renameSync(dir, dir + ".offline")
    })
    const unavailable = await request(path, "POST")
    off()
    assert.equal(unavailable.status, 503)
    renameSync(dir + ".offline", dir)
    assert.equal(statSync(join(dir, key + ".part")).size, size)
    await quota(await begin(1))
  }
  const first = await request(path, "POST")
  assert.equal(first.status, 200)
  await first.body?.cancel() // Lost reply.
  const replay = await request(path, "POST")
  assert.equal(replay.status, 200)
  const doc = await replay.json() as Media
  assert.equal(all("media").length, before + 1)
  assert.equal(doc.size, size)
  assert.equal(statSync(join(home, "media", doc.id)).size, size)
  assert.equal(await read(doc.id), undefined)
  const download = await serve(doc, null, true)
  assert.equal(download.status, 200)
  const actual = createHash("sha256")
  let received = 0
  const reader = download.body!.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    actual.update(value)
    received += value.byteLength
  }
  assert.equal(received, size)
  const digest = original.digest("hex")
  assert.equal(actual.digest("hex"), digest)
  const range = await serve(doc, `bytes=${part - 8}-${part + 7}`)
  assert.equal(range.status, 206)
  assert.equal(range.headers.get("content-range"), `bytes ${part - 8}-${part + 7}/${size}`)
  assert.equal(await range.text(), "AAAAAAAA1BBBBBBB")
  await cancel((await ok(await begin(limit))).key)
  await drop(doc.id)
  console.log(`OK restart, replay, range and ${received} downloaded bytes SHA-256 ${digest}`)
}

async function direct() {
  const meta = { name: "direct.txt", by: me.id }
  const headers = { "content-length": String(legacy + 1) }
  await assert.rejects(upload(new Request("http://local/media", { method: "POST", headers }), meta), TooBig)
  let left = legacy + 1
  const body = new ReadableStream({
    pull(c) {
      if (!left) return c.close()
      const chunk = new Uint8Array(Math.min(left, part))
      left -= chunk.length
      c.enqueue(chunk)
    },
  })
  await assert.rejects(upload(new Request("http://local/media", { method: "POST", body }), meta), TooBig)
  await assert.rejects(keep(new Uint8Array(legacy + 1), meta), TooBig)
  console.log("OK direct declared and streamed uploads and keep still limited to 50 MiB")
}

if (childKey) {
  await ok(await request("/" + childKey + "?at=0", "PUT", block(0)))
  const partial = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(block(1, 512)); c.close() },
  })
  const broken = await request("/" + childKey + "?at=" + part, "PUT", partial, part)
  assert.equal(broken.status, 400)
} else {
  try {
    await reservations()
    await direct()
    await transfer(limit - 1)
    await transfer(limit)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
