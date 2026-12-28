/**
 * Tests resumable uploads (src/limits.ts, src/parts.ts, src/web/upload.ts):
 * - Shared limit parity (MOST in src/limits.ts === MOST in src/media.ts)
 * - Direct server rules: chunked flow, mode 0600, wrong offset, broken part, more bytes than announced,
 *   too large, lost finish answer (idempotent), 1-shot idempotency, cancel cleanup, SVG/HTML sniffing,
 *   another user's key isolation, guest removed mid-upload, unfinished upload count/bytes limits,
 *   rate limits (once per file vs per part), key traversal rejection, 24h sweep, real subprocess restart.
 * - Headless Chromium tests against a real parts() handler: monotonic byte progress, hash equality,
 *   too-large refusal before any request, cancel removes server files, offline -> online resume without
 *   resending confirmed parts, server restart (503) resume, lost answer at end (one document),
 *   429 backoff recovery, stalled part recovery, SVG/HTML rejection, signed-out (401) & removed-guest (403)
 *   & unreadable-file errors, and timing comparison for 1 MB and 40 MB (old vs new, normal and slowed).
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as access from "../../src/access.ts"
import type { Me } from "../../src/auth.ts"
import { ATTACHMENT_MAX_BYTES, MAX_OPEN, MAX_OPEN_BYTES, MOST as LIMIT_MOST, OPEN_TTL_MS, PART } from "../../src/limits.ts"
import { MOST as MEDIA_MOST, read as readMedia, serve, upload as oldUpload } from "../../src/media.ts"
import { parts, sweep } from "../../src/parts.ts"
import { all, home, newId, save, savePeople } from "../../src/store.ts"
import { active, send, UploadError } from "../../src/web/upload.ts"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "..", "..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

/** Builds a valid PNG-headered deterministic byte array of exact length `len` (>= 16). */
function makePngBytes(len: number, seed = 1): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(len))
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  buf.set(sig, 0)
  // Fill deterministically with a fast LCG so hashing catches any byte shift or corruption.
  let x = (seed * 2654435761) >>> 0
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let i = 8
  for (; i + 4 <= len; i += 4) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    view.setUint32(i, x, true)
  }
  for (; i < len; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    buf[i] = x & 0xff
  }
  return buf
}

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

const req = (path: string, method = "GET", body?: BodyInit | Uint8Array | null, headers?: Record<string, string>) =>
  new Request(`http://127.0.0.1${path}`, { method, body: (body ?? undefined) as BodyInit | undefined, headers })

// --- Seed workspace, users, and rooms ---

const owner: Me = { id: "owner", owner: true, session: "s-owner" }
const guest1: Me = { id: "guest-1", owner: false, session: "s-guest-1" }
const guest2: Me = { id: "guest-2", owner: false, session: "s-guest-2" }

const project = save("project", {
  id: "proj-up",
  name: "UploadTest",
  url: "https://example.com/repo.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" },
})

const memberProj = save("project", {
  id: "proj-member",
  name: "Upload Shared",
  url: "https://example.com/shared.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" },
  members: [guest1.id],
})

const otherProj = save("project", {
  id: "proj-other",
  name: "Other Shared",
  url: "https://example.com/other.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" },
  members: [guest2.id],
})

// --- 1. Limits parity ---

need(LIMIT_MOST === MEDIA_MOST, `limits.MOST (${LIMIT_MOST}) !== media.MOST (${MEDIA_MOST})`)
need(LIMIT_MOST === 50 * 1024 * 1024, `Expected MOST to be 50 MiB, got ${LIMIT_MOST}`)
need(PART > 0 && PART <= LIMIT_MOST, `Invalid PART size: ${PART}`)
console.log(`OK limits parity: MOST=${LIMIT_MOST} PART=${PART}`)

// --- 2. Direct server tests on src/parts.ts ---

const upDir = join(home, "media", "up")

// 2a. Full chunked upload + mode 0600 + hash equality + idempotent finish
{
  const data = makePngBytes(300_000, 11)
  const expectedHash = sha256(data)
  const beforeCount = all("media").length

  const beginRes = await parts(
    req(`/media/up?name=shot.png&size=${data.byteLength}&type=image/png&project=${project.id}`, "POST"),
    owner,
  )
  need(beginRes.status === 200, `begin failed: ${beginRes.status}`)
  const { key, at } = (await beginRes.json()) as { key: string; at: number }
  need(key.length >= 32, `key too short: ${key}`)
  need(at === 0, `expected at=0, got ${at}`)

  // Verify mode 0600 on both .part and .json files
  const partMode = statSync(join(upDir, `${key}.part`)).mode & 0o777
  const metaMode = statSync(join(upDir, `${key}.json`)).mode & 0o777
  need(partMode === 0o600, `expected .part mode 0600, got ${partMode.toString(8)}`)
  need(metaMode === 0o600, `expected .json mode 0600, got ${metaMode.toString(8)}`)

  // Part 1: 120 KB
  const p1 = await parts(req(`/media/up/${key}?at=0`, "PUT", data.subarray(0, 120_000)), owner)
  need(p1.status === 200, `p1 failed: ${p1.status}`)
  need(((await p1.json()) as { at: number }).at === 120_000, "p1 offset wrong")

  // Wrong offset returns 409 with exact right offset
  const wrongOff = await parts(req(`/media/up/${key}?at=0`, "PUT", data.subarray(0, 10_000)), owner)
  need(wrongOff.status === 409, `expected 409 on wrong offset, got ${wrongOff.status}`)
  const wrongOffBody = (await wrongOff.json()) as { at: number; size: number }
  need(wrongOffBody.at === 120_000 && wrongOffBody.size === data.byteLength, `wrong offset reply: ${JSON.stringify(wrongOffBody)}`)

  // Broken-off part (stream errors mid-part) keeps nothing from the broken part
  const brokenStream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(data.subarray(120_000, 150_000))
      c.error(new Error("connection reset"))
    },
  })
  const brokenRes = await parts(req(`/media/up/${key}?at=120000`, "PUT", brokenStream), owner)
  need(brokenRes.status === 400, `expected 400 on broken part, got ${brokenRes.status}`)
  const checkAfterBroken = await parts(req(`/media/up/${key}`, "GET"), owner)
  need(checkAfterBroken.status === 200, "GET after broken part failed")
  need(((await checkAfterBroken.json()) as { at: number }).at === 120_000, "broken part must not advance offset")
  need(statSync(join(upDir, `${key}.part`)).size === 120_000, "broken part must truncate file back to offset")

  // More bytes than announced (via Content-Length and via chunked stream)
  const overCl = await parts(
    req(`/media/up/${key}?at=120000`, "PUT", new Uint8Array(data.byteLength - 120_000 + 10)),
    owner,
  )
  need(overCl.status === 413, `expected 413 on >announced bytes, got ${overCl.status}`)

  const overStream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(data.subarray(120_000))
      c.enqueue(new Uint8Array([1, 2, 3, 4]))
      c.close()
    },
  })
  const overStreamRes = await parts(req(`/media/up/${key}?at=120000`, "PUT", overStream), owner)
  need(overStreamRes.status === 413, `expected 413 on chunked overflow, got ${overStreamRes.status}`)
  need(statSync(join(upDir, `${key}.part`)).size === 120_000, "chunked overflow must truncate back to offset")

  // Part 2: remainder
  const p2 = await parts(req(`/media/up/${key}?at=120000`, "PUT", data.subarray(120_000)), owner)
  need(p2.status === 200, `p2 failed: ${p2.status}`)
  need(((await p2.json()) as { at: number }).at === data.byteLength, "p2 offset wrong")

  // Finish twice (lost answer at end): must return same document and create only one
  const fin1 = await parts(req(`/media/up/${key}`, "POST"), owner)
  need(fin1.status === 200, `fin1 failed: ${fin1.status}`)
  const doc1 = (await fin1.json()) as { id: string; size: number; type: string; name: string }
  const fin2 = await parts(req(`/media/up/${key}`, "POST"), owner)
  need(fin2.status === 200, `fin2 failed: ${fin2.status}`)
  const doc2 = (await fin2.json()) as { id: string }
  need(doc1.id === doc2.id, `duplicate finish created second doc: ${doc1.id} vs ${doc2.id}`)
  need(all("media").length === beforeCount + 1, "expected exactly one stored media doc")
  need(!existsSync(join(upDir, `${key}.part`)), ".part file must be removed after finish")

  // Verify stored bytes hash matches original
  const stored = await readMedia(doc1.id)
  need(stored, "stored media not readable")
  need(sha256(stored.bytes) === expectedHash, "stored bytes hash mismatch")
  need(doc1.type === "image/png" && doc1.size === data.byteLength && doc1.name === "shot.png", "metadata mismatch")
}

// 2b. Too large and empty refused at begin with exact known sentences
{
  const bigRes = await parts(
    req(`/media/up?name=huge.mp4&size=${ATTACHMENT_MAX_BYTES + 1}&type=video/mp4&project=${project.id}`, "POST"),
    owner,
  )
  need(bigRes.status === 413, `expected 413 for >500MB, got ${bigRes.status}`)
  const bigBody = (await bigRes.json()) as { wrong: string }
  need(bigBody.wrong === "A file may be at most 500 MB.", `unexpected too-big sentence: ${bigBody.wrong}`)

  const emptyRes = await parts(
    req(`/media/up?name=empty.txt&size=0&type=text/plain&project=${project.id}`, "POST"),
    owner,
  )
  need(emptyRes.status === 400, `expected 400 for empty, got ${emptyRes.status}`)
}

// 2c. Key traversal and unguessable key validation
{
  for (const bad of ["../outside", "..%2Foutside", "a/b/c", "short", "bad.key.with.dots.1234567890123456"]) {
    const r = await parts(req(`/media/up/${bad}`, "GET"), owner)
    need(r.status === 404, `expected 404 for bad key ${bad}, got ${r.status}`)
  }
}

// 2d. Cancel deletes .part and .json completely
{
  const begin = await parts(req(`/media/up?name=del.png&size=10000&type=image/png&project=${project.id}`, "POST"), owner)
  const { key } = (await begin.json()) as { key: string }
  await parts(req(`/media/up/${key}?at=0`, "PUT", makePngBytes(4000, 2)), owner)
  need(existsSync(join(upDir, `${key}.part`)), "part should exist before cancel")
  const del = await parts(req(`/media/up/${key}`, "DELETE"), owner)
  need(del.status === 200, `delete failed: ${del.status}`)
  need(!existsSync(join(upDir, `${key}.part`)), ".part should be gone after cancel")
  need(!existsSync(join(upDir, `${key}.json`)), ".json should be gone after cancel")
  const after = await parts(req(`/media/up/${key}`, "GET"), owner)
  need(after.status === 404, "GET after cancel must be 404")
}

// 2e. SVG and HTML disguised with image names are safely classified by bytes and served only as attachment
{
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const html = new TextEncoder().encode("<!doctype html><html><body><script>alert(1)</script></body></html>")
  for (const [name, payload, wantKind] of [["photo.png", svg, "svg"], ["pic.jpg", html, "html"]] as const) {
    const b = await parts(req(`/media/up?name=${name}&size=${payload.byteLength}&type=image/png&project=${project.id}`, "POST"), owner)
    need(b.status === 200, `begin failed for ${name}`)
    const { key } = (await b.json()) as { key: string }
    const p = await parts(req(`/media/up/${key}?at=0`, "PUT", payload), owner)
    need(p.status === 200, `put failed for ${name}`)
    const f = await parts(req(`/media/up/${key}`, "POST"), owner)
    need(f.status === 200, `expected 200 for safely stored ${name}, got ${f.status}`)
    const doc = (await f.json()) as { id: string; name: string; type: string; size: number; by: string; at: number; kind?: string; odd?: string }
    need(doc.kind === wantKind, `expected kind=${wantKind} for disguised ${name}, got ${JSON.stringify(doc)}`)
    need(typeof doc.odd === "string" && doc.odd.includes("Named as a picture"), `expected disguise warning for ${name}, got ${JSON.stringify(doc)}`)
    need(!doc.type.startsWith("image/png") && !doc.type.startsWith("image/jpeg"), `disguised ${name} kept fake raster type ${doc.type}`)
    need(!existsSync(join(upDir, `${key}.part`)), `disguised ${name} must clean up .part file`)
    const served = await serve(doc as any, null)
    const ct = served.headers.get("content-type") ?? ""
    need(ct === "text/plain; charset=utf-8" || ct === "application/octet-stream", `disguised ${name} served with unsafe content-type ${ct}`)
    need(served.headers.get("x-content-type-options") === "nosniff", `disguised ${name} missing nosniff`)
    need((served.headers.get("content-security-policy") ?? "").includes("sandbox"), `disguised ${name} missing sandbox CSP`)
  }
}

// 2f. Another person's key is completely inaccessible
{
  const b = await parts(req(`/media/up?name=mine.png&size=1024&type=image/png&project=${memberProj.id}`, "POST"), guest1)
  need(b.status === 200, `guest1 begin failed: ${b.status}`)
  const { key } = (await b.json()) as { key: string }
  for (const [method, path, body] of [
    ["GET", `/media/up/${key}`, undefined],
    ["PUT", `/media/up/${key}?at=0`, makePngBytes(512, 3)],
    ["POST", `/media/up/${key}`, undefined],
    ["DELETE", `/media/up/${key}`, undefined],
  ] as const) {
    const r = await parts(req(path, method, body), guest2)
    need(r.status === 404, `guest2 ${method} on guest1 key expected 404, got ${r.status}`)
    const rOwner = await parts(req(path, method, body), owner)
    need(rOwner.status === 404, `owner ${method} on guest1 key expected 404, got ${rOwner.status}`)
  }
  // Original owner of the key can still delete it
  const clean = await parts(req(`/media/up/${key}`, "DELETE"), guest1)
  need(clean.status === 200, "guest1 should still own their key")
}

// 2g. Member permissions: cannot upload to owner-only or other member's workspace; removed mid-upload gets nothing in
{
  const toProj = await parts(req(`/media/up?name=a.png&size=100&type=image/png&project=${project.id}`, "POST"), guest1)
  need(toProj.status === 403, `member to owner-only project expected 403, got ${toProj.status}`)
  const toOtherProj = await parts(req(`/media/up?name=a.png&size=100&type=image/png&project=${otherProj.id}`, "POST"), guest1)
  need(toOtherProj.status === 403, `member to other project expected 403, got ${toOtherProj.status}`)

  const data = makePngBytes(20_000, 7)
  const b = await parts(req(`/media/up?name=g.png&size=${data.byteLength}&type=image/png&project=${memberProj.id}`, "POST"), guest1)
  need(b.status === 200, "guest1 begin in own workspace failed")
  const { key } = (await b.json()) as { key: string }
  const p1 = await parts(req(`/media/up/${key}?at=0`, "PUT", data.subarray(0, 10_000)), guest1)
  need(p1.status === 200, "guest1 part 1 failed")

  // Remove guest1 from the workspace mid-upload
  access.removePerson(owner, memberProj.id, guest1.id)
  const p2 = await parts(req(`/media/up/${key}?at=10000`, "PUT", data.subarray(10_000)), guest1)
  need(p2.status === 403, `removed member PUT expected 403, got ${p2.status}`)
  const gCheck = await parts(req(`/media/up/${key}`, "GET"), guest1)
  need(gCheck.status === 403, `removed member GET expected 403, got ${gCheck.status}`)
  const finDenied = await parts(req(`/media/up/${key}`, "POST"), guest1)
  need(finDenied.status === 403, `removed member POST finish expected 403, got ${finDenied.status}`)
  need(statSync(join(upDir, `${key}.part`)).size === 10_000, "removed member must not write any bytes")
  await parts(req(`/media/up/${key}`, "DELETE"), guest1)

  // Restore guest1 membership for later tests
  savePeople(memberProj.id, [guest1.id], [])
}

// 2h. Unfinished upload limits (count and announced bytes) + 1-day sweep
{
  const quotaDir = join(home, "media", "up-quota")
  const quotaUser: Me = { id: "quota-u", owner: true, session: "s-quota" }
  const keys: string[] = []
  for (let i = 0; i < MAX_OPEN; i++) {
    const r = await parts(req(`/media/up?name=f${i}.png&size=1024&type=image/png&project=${project.id}`, "POST"), quotaUser, { dir: quotaDir })
    need(r.status === 200, `open #${i} failed: ${r.status}`)
    keys.push(((await r.json()) as { key: string }).key)
  }
  const overCount = await parts(req(`/media/up?name=extra.png&size=1024&type=image/png&project=${project.id}`, "POST"), quotaUser, { dir: quotaDir })
  need(overCount.status === 429, `expected 429 over MAX_OPEN, got ${overCount.status}`)
  // Delete all to test byte quota
  for (const k of keys) await parts(req(`/media/up/${k}`, "DELETE"), quotaUser, { dir: quotaDir })

  const bigKeys: string[] = []
  const chunk = 50 * 1024 * 1024
  const fits = Math.floor(MAX_OPEN_BYTES / chunk)
  for (let i = 0; i < fits; i++) {
    const r = await parts(req(`/media/up?name=b${i}.mp4&size=${chunk}&type=video/mp4&project=${project.id}`, "POST"), quotaUser, { dir: quotaDir })
    need(r.status === 200, `byte quota open #${i} failed: ${r.status}`)
    bigKeys.push(((await r.json()) as { key: string }).key)
  }
  const overBytes = await parts(req(`/media/up?name=b-over.mp4&size=1024&type=video/mp4&project=${project.id}`, "POST"), quotaUser, { dir: quotaDir })
  need(overBytes.status === 429, `expected 429 over MAX_OPEN_BYTES, got ${overBytes.status}`)

  // Test 1-day sweep: keep fresh, remove expired (>24h)
  const kept = await sweep(quotaDir, Date.now() + 1000, OPEN_TTL_MS)
  need(kept === 0, `sweep should not remove fresh uploads, removed ${kept}`)
  const expired = await sweep(quotaDir, Date.now() + OPEN_TTL_MS + 10_000, OPEN_TTL_MS)
  need(expired === bigKeys.length, `sweep should remove ${bigKeys.length} expired uploads, removed ${expired}`)
  need(readdirSync(quotaDir).length === 0, "quotaDir should be empty after 24h sweep")
}

// 2i. Rate limits: file brake counts once per file (guest can do 1 file with >10 parts, 11th file trips 429)
{
  const brakeGuest: Me = { id: "brake-g", owner: false, session: "s-brake" }
  savePeople(memberProj.id, [guest1.id, brakeGuest.id], [])
  const data = makePngBytes(12_000, 99)
  const b = await parts(req(`/media/up?name=manyparts.png&size=${data.byteLength}&type=image/png&project=${memberProj.id}`, "POST"), brakeGuest)
  need(b.status === 200, "brakeGuest begin failed")
  const { key } = (await b.json()) as { key: string }
  // 12 parts (> member's 10-file/min limit) must all succeed because parts have their own brake
  for (let off = 0; off < data.byteLength; off += 1000) {
    const p = await parts(req(`/media/up/${key}?at=${off}`, "PUT", data.subarray(off, off + 1000)), brakeGuest)
    need(p.status === 200, `part at ${off} failed with ${p.status}`)
  }
  const fin = await parts(req(`/media/up/${key}`, "POST"), brakeGuest)
  need(fin.status === 200, `finish failed: ${fin.status}`)
  // 9 more files succeed (total 10/min), 11th trips the per-file brake
  const tempKeys: string[] = []
  for (let i = 0; i < 9; i++) {
    const r = await parts(req(`/media/up?name=f${i}.png&size=100&type=image/png&project=${memberProj.id}`, "POST"), brakeGuest)
    need(r.status === 200, `file #${i + 2} should succeed, got ${r.status}`)
    tempKeys.push(((await r.json()) as { key: string }).key)
  }
  const eleventh = await parts(req(`/media/up?name=f11.png&size=100&type=image/png&project=${memberProj.id}`, "POST"), brakeGuest)
  need(eleventh.status === 429, `11th file for guest expected 429, got ${eleventh.status}`)
  need((await eleventh.json() as { code?: string }).code !== "open_limit", "rate limit confused with quota")
  for (const k of tempKeys) await parts(req(`/media/up/${k}`, "DELETE"), brakeGuest)
}

// 2j. Real OS process restart survival: start child 1, upload half, kill child 1, start child 2, finish & verify hash
{
  const restartHome = mkdtempSync(join(tmpdir(), "ichor-restart-test-"))
  const workerFile = join(restartHome, "worker.ts")
  writeFileSync(
    workerFile,
    `
import { parts } from ${JSON.stringify(join(REPO, "src/parts.ts"))}
import { read as readMedia } from ${JSON.stringify(join(REPO, "src/media.ts"))}
import { save } from ${JSON.stringify(join(REPO, "src/store.ts"))}

const owner = { id: "owner", owner: true, session: "s" }
save("project", {
  id: "proj-r",
  name: "Restart",
  url: "https://example.com/r.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" },
})

const port = Number(process.env.PORT)
Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(r) {
    const u = new URL(r.url)
    if (u.pathname === "/health") return new Response("ok")
    if (u.pathname.startsWith("/verify/")) {
      const got = await readMedia(u.pathname.slice(8))
      if (!got) return new Response("missing", { status: 404 })
      return new Response(got.bytes as unknown as BodyInit)
    }
    return parts(r, owner)
  },
})
`,
  )

  const spawnWorker = async (port: number) => {
    const proc = Bun.spawn([process.execPath, workerFile], {
      cwd: REPO,
      env: { PATH: process.env.PATH!, HOME: restartHome, ICHOR_HOME: join(restartHome, "ichor"), PORT: String(port) },
      stdout: "ignore",
      stderr: "pipe",
    })
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`)
        if (r.ok) return proc
      } catch {}
      await Bun.sleep(50)
    }
    proc.kill(9)
    throw new Error("restart worker failed to start")
  }

  let p1: ReturnType<typeof Bun.spawn> | undefined
  let p2: ReturnType<typeof Bun.spawn> | undefined
  try {
    const port = await freePort()
    const payload = makePngBytes(400_000, 77)
    const expectedHash = sha256(payload)

    p1 = await spawnWorker(port)
    const b = await fetch(`http://127.0.0.1:${port}/media/up?name=across.png&size=${payload.byteLength}&type=image/png&project=proj-r`, { method: "POST" })
    need(b.status === 200, "restart begin failed")
    const { key } = (await b.json()) as { key: string }
    const half = 200_000
    const u1 = await fetch(`http://127.0.0.1:${port}/media/up/${key}?at=0`, { method: "PUT", body: payload.subarray(0, half) })
    need(u1.status === 200, "restart part 1 failed")

    // Kill process 1 completely
    p1.kill(9)
    await p1.exited
    p1 = undefined

    // Start brand new process 2 on the same ICHOR_HOME
    p2 = await spawnWorker(port)
    const st = await fetch(`http://127.0.0.1:${port}/media/up/${key}`)
    need(st.status === 200, `GET after restart failed: ${st.status}`)
    need(((await st.json()) as { at: number }).at === half, "offset lost across process restart")

    const u2 = await fetch(`http://127.0.0.1:${port}/media/up/${key}?at=${half}`, { method: "PUT", body: payload.subarray(half) })
    need(u2.status === 200, "restart part 2 failed")
    const fin = await fetch(`http://127.0.0.1:${port}/media/up/${key}`, { method: "POST" })
    need(fin.status === 200, "restart finish failed")
    const doc = (await fin.json()) as { id: string }

    const verify = await fetch(`http://127.0.0.1:${port}/verify/${doc.id}`)
    need(verify.status === 200, "verify stored bytes after restart failed")
    const gotBytes = new Uint8Array(await verify.arrayBuffer())
    need(sha256(gotBytes) === expectedHash, "bytes corrupted across process restart")
  } finally {
    try { p1?.kill(9); await p1?.exited } catch {}
    try { p2?.kill(9); await p2?.exited } catch {}
    rmSync(restartHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

console.log("OK server rules & process-restart persistence tests")

// Headers can arrive before the connection drops or the user cancels a stalled JSON response.
{
  const original = globalThis.fetch
  let attempts = 0
  let aborted = false
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      attempts++
      const response = new Response()
      response.text = async () => {
        if (attempts === 1) throw new TypeError("Connection reset")
        upload.stop()
        aborted = !!init?.signal?.aborted
        throw new DOMException("Aborted", "AbortError")
      }
      return response
    }) as typeof fetch
    const upload = send(new Blob(["abc"]), {}, { chunked: true, retryBaseMs: 10 })
    const error = await upload.done.catch(e => e)
    need(attempts === 2, "A lost response body must retry")
    need(aborted, "Cancel must abort the response body after headers arrive")
    need(error instanceof UploadError && error.cancelled && !active(), "Cancel must release the active upload")
  } finally {
    globalThis.fetch = original
  }
  console.log("OK lost response body retried and cancelled after headers")
}

// A cloud-backed file can stay pending while the user removes it from the draft.
{
  const pending = Promise.withResolvers<ArrayBuffer>()
  const file = new Blob(["abc"])
  file.slice = () => {
    const slice = new Blob(["abc"])
    slice.arrayBuffer = () => pending.promise
    return slice
  }
  const states: string[] = []
  const upload = send(file, {}, { onState: s => states.push(s.state) })
  need(active(), "The file read must hold the upload open")
  upload.stop()
  const error = await Promise.race([upload.done.catch(e => e), Bun.sleep(100)])
  need(error instanceof UploadError && error.cancelled && !active(), "Cancel must release an upload while the file read is pending")
  pending.resolve(new ArrayBuffer(3))
  await Bun.sleep(0)
  need(!states.length, "The cancelled read must not publish late progress or errors")
  console.log("OK cancel releases a pending file read and ignores its late result")
}

// --- 3. Headless Chromium browser tests + old vs new benchmarks ---

if (!findChromium()) {
  console.log("Chromium not found; skipping browser tests.")
  process.exit(0)
}

const tmpDir = mkdtempSync(join(tmpdir(), "ichor-upload-browser-"))
const harnessPath = join(tmpDir, "harness.ts")
writeFileSync(
  harnessPath,
  `
import { send, active, type UploadState, type UploadOptions } from ${JSON.stringify(join(REPO, "src/web/upload.ts"))}

function makePngBytes(len: number, seed: number): Uint8Array {
  const buf = new Uint8Array(len)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  let x = (seed * 2654435761) >>> 0
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let i = 8
  for (; i + 4 <= len; i += 4) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    view.setUint32(i, x, true)
  }
  for (; i < len; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    buf[i] = x & 0xff
  }
  return buf
}

async function shaHex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")
}

type RunResult = {
  ok: boolean
  media?: { id: string; size: number; type: string; name: string }
  error?: { message: string; retry: boolean; cancelled: boolean }
  states: UploadState[]
  ms: number
  hash?: string
  activeAfter: boolean
}

let activeHandle: { stop(): void } | undefined

async function runUpload(
  blob: Blob,
  target: { project?: string; name?: string },
  opts: Omit<UploadOptions, "onState"> = {},
): Promise<RunResult> {
  const states: UploadState[] = []
  const started = performance.now()
  const h = send(blob, target, {
    ...opts,
    onState: s => states.push(s),
  })
  activeHandle = h
  try {
    const media = await h.done
    return { ok: true, media, states, ms: performance.now() - started, activeAfter: active() }
  } catch (e: any) {
    return {
      ok: false,
      error: { message: e?.message ?? String(e), retry: !!e?.retry, cancelled: !!e?.cancelled },
      states,
      ms: performance.now() - started,
      activeAfter: active(),
    }
  } finally {
    if (activeHandle === h) activeHandle = undefined
  }
}

function oldXhrUpload(blob: Blob, name: string, project: string): Promise<{ id: string; ms: number }> {
  const started = performance.now()
  return new Promise((ok, fail) => {
    const x = new XMLHttpRequest()
    x.open("POST", "/media?name=" + encodeURIComponent(name) + "&project=" + encodeURIComponent(project))
    x.setRequestHeader("content-type", blob.type || "application/octet-stream")
    x.onerror = () => fail(new Error("old upload error"))
    x.onload = () => {
      if (x.status >= 300) return fail(new Error("old upload status " + x.status + ": " + x.responseText))
      const r = JSON.parse(x.responseText)
      ok({ id: r.id, ms: performance.now() - started })
    }
    x.send(blob)
  })
}

;(window as any).__up = {
  startPng(size: number, seed: number, target: any, opts?: any) {
    const bytes = makePngBytes(size, seed)
    const blob = new Blob([bytes as unknown as BlobPart], { type: "image/png" })
    const p = runUpload(blob, target, opts)
    return { promise: p, hashPromise: shaHex(bytes) }
  },
  async uploadPng(size: number, seed: number, target: any, opts?: any) {
    const bytes = makePngBytes(size, seed)
    const hash = await shaHex(bytes)
    const blob = new Blob([bytes as unknown as BlobPart], { type: "image/png" })
    const res = await runUpload(blob, target, opts)
    return { ...res, hash }
  },
  async uploadRaw(text: string, type: string, target: any, opts?: any) {
    const bytes = new TextEncoder().encode(text)
    const blob = new Blob([bytes], { type })
    return await runUpload(blob, target, opts)
  },
  async uploadHuge(size: number, type: string, name: string, target: any) {
    // Size rejection must precede reading the file or making any request.
    return await runUpload({ size, type, slice() { throw new Error("read oversized file") } } as unknown as Blob, { ...target, name })
  },
  async uploadUnreadable(target: any) {
    // Simulate a mobile File whose backing data was revoked by the OS.
    const fake: any = {
      size: 600_000,
      type: "image/png",
      slice() {
        return {
          arrayBuffer() {
            return Promise.reject(new DOMException("File could not be read", "NotReadableError"))
          },
        }
      },
    }
    return await runUpload(fake as Blob, target, { chunked: true, partSize: 200_000 })
  },
  stopActive() {
    activeHandle?.stop()
  },
  startBgPng(size: number, seed: number, target: any, opts?: any) {
    const bytes = makePngBytes(size, seed)
    const blob = new Blob([bytes as unknown as BlobPart], { type: "image/png" })
    ;(window as any).__bgResult = null
    ;(window as any).__bgHash = null
    void shaHex(bytes).then(h => { (window as any).__bgHash = h })
    void runUpload(blob, target, opts).then(r => { (window as any).__bgResult = r })
  },
  async benchOld(size: number, seed: number, project: string) {
    const bytes = makePngBytes(size, seed)
    const hash = await shaHex(bytes)
    const blob = new Blob([bytes as unknown as BlobPart], { type: "image/png" })
    const res = await oldXhrUpload(blob, "bench.png", project)
    return { ...res, hash }
  },
  async benchNew(size: number, seed: number, project: string) {
    const bytes = makePngBytes(size, seed)
    const hash = await shaHex(bytes)
    const blob = new Blob([bytes as unknown as BlobPart], { type: "image/png" })
    const res = await runUpload(blob, { project, name: "bench.png" })
    return { ...res, hash }
  },
}
`,
)

// Server state hooks so browser tests can inject 503 restarts, 429s, lost finish answers, stalls, and count bytes.
type Faults = {
  requests: number
  putBytes: number
  putCalls: number
  deleteCalls: number
  stoppingLeft: number
  rateLimitLeft: number
  dropFirstFinish: boolean
  droppedFinishOnce: boolean
  stallNextPutMs: number
  delayPutMs: number
  force401: boolean
  activeUser: Me
  onPut?: (offset: number) => void
}

const faults: Faults = {
  requests: 0,
  putBytes: 0,
  putCalls: 0,
  deleteCalls: 0,
  stoppingLeft: 0,
  rateLimitLeft: 0,
  dropFirstFinish: false,
  droppedFinishOnce: false,
  stallNextPutMs: 0,
  delayPutMs: 0,
  force401: false,
  activeUser: owner,
}

const resetFaults = () => {
  faults.requests = 0
  faults.putBytes = 0
  faults.putCalls = 0
  faults.deleteCalls = 0
  faults.stoppingLeft = 0
  faults.rateLimitLeft = 0
  faults.dropFirstFinish = false
  faults.droppedFinishOnce = false
  faults.stallNextPutMs = 0
  faults.delayPutMs = 0
  faults.force401 = false
  faults.activeUser = owner
  faults.onPut = undefined
}

const browserUpDir = join(home, "media", "up-browser")
mkdirSync(browserUpDir, { recursive: true, mode: 0o700 })

const modServer = await serveModule({
  entry: harnessPath,
  title: "Upload Test",
  async fetch(r, url) {
    if (url.pathname === "/media" && r.method === "POST") {
      faults.requests++
      const q = url.searchParams
      const file = await oldUpload(r, {
        name: q.get("name") ?? "file",
        by: faults.activeUser.id,
        project: q.get("project") ?? undefined,
      })
      return Response.json(file)
    }

    if (url.pathname === "/media/up" || url.pathname.startsWith("/media/up/")) {
      faults.requests++
      if (faults.force401) return Response.json({ wrong: "Sign in first." }, { status: 401 })

      if (r.method === "DELETE") faults.deleteCalls++

      if (r.method === "PUT") {
        faults.putCalls++
        const cl = Number(r.headers.get("content-length") ?? 0)
        faults.putBytes += cl
        faults.onPut?.(Number(url.searchParams.get("at") ?? 0))

        if (faults.stallNextPutMs > 0) {
          const wait = faults.stallNextPutMs
          faults.stallNextPutMs = 0
          await Bun.sleep(wait)
        }
        if (faults.delayPutMs > 0) {
          await Bun.sleep(faults.delayPutMs)
        }
      }

      if (faults.stoppingLeft > 0) {
        faults.stoppingLeft--
        return parts(r, faults.activeUser, { stopping: true, dir: browserUpDir })
      }
      if (faults.rateLimitLeft > 0 && r.method === "PUT") {
        faults.rateLimitLeft--
        return Response.json({ wrong: "That was too much at once. Wait a moment." }, { status: 429, headers: { "retry-after": "1" } })
      }

      const isFinish =
        (r.method === "POST" && url.pathname.startsWith("/media/up/")) ||
        (r.method === "POST" && url.pathname === "/media/up" && url.searchParams.get("done") === "1")
      const res = await parts(r, faults.activeUser, { dir: browserUpDir })

      if (isFinish && faults.dropFirstFinish && !faults.droppedFinishOnce && res.status === 200) {
        // Simulate a lost response AFTER the server already stored the document!
        faults.droppedFinishOnce = true
        return Response.json({ wrong: "Ichor is restarting." }, { status: 503, headers: { "retry-after": "0" } })
      }
      return res
    }
  },
})

const timings: Array<{ label: string; oldMs: number; newMs: number; newReqs: number }> = []

try {
  await withPage({ viewport: "phone" }, async page => {
    await page.goto(modServer.url)
    await page.waitFor("Boolean(window.__up)")

    // 3a. Too large (500 MiB + 1 byte) refused BEFORE a single request is made
    {
      resetFaults()
      const res = await page.eval<any>(
        `window.__up.uploadHuge(524288001, "video/mp4", "clip.mp4", { project: ${JSON.stringify(project.id)} })`,
      )
      need(!res.ok, "500 MiB + 1 byte upload must fail")
      need(faults.requests === 0, `expected 0 requests for oversized file, got ${faults.requests}`)
      need(
        res.error.message.includes("500 MB"),
        `unexpected too-large message: ${res.error.message}`,
      )
      need(res.error.retry === false, "too-large failure must have retry: false")
      need(res.states.length === 1 && res.states[0].state === "failed" && res.states[0].retry === false, "failed state mismatch")
      need(res.activeAfter === false, "active() must be false after failure")
    }
    console.log("OK browser: too large (500 MiB + 1 byte) refused before any request")

    // 3b. Progress (monotonic real bytes) + hash equality
    {
      resetFaults()
      const res = await page.eval<any>(
        `window.__up.uploadPng(900_000, 12, { project: ${JSON.stringify(project.id)}, name: "prog.png" }, { chunked: true, partSize: 250_000 })`,
      )
      need(res.ok, `chunked upload failed: ${JSON.stringify(res)}`)
      let prevSent = 0
      let sawUp = false
      let sawStoring = false
      for (const s of res.states) {
        need(s.sent >= prevSent, `progress jumped backward: ${prevSent} -> ${s.sent}`)
        prevSent = s.sent
        if (s.state === "up") sawUp = true
        if (s.state === "storing") sawStoring = true
      }
      need(sawUp && sawStoring, `expected up & storing states, got ${res.states.map((s: any) => s.state).join(",")}`)
      need(prevSent === 900_000, `expected final sent=900000, got ${prevSent}`)
      const stored = await readMedia(res.media.id)
      need(stored && sha256(stored.bytes) === res.hash, "stored hash mismatch in progress test")
      need(res.activeAfter === false, "active() must be false after done")
    }
    console.log("OK browser: monotonic byte progress + hash equality")

    // 3c. Cancel stops at once and removes the file on the server
    {
      resetFaults()
      const beforeFiles = new Set(readdirSync(browserUpDir))
      faults.delayPutMs = 400
      await page.eval(
        `window.__up.startBgPng(1_000_000, 21, { project: ${JSON.stringify(project.id)}, name: "cancel.png" }, { chunked: true, partSize: 250_000 })`,
      )
      // Wait until at least one PUT has started
      const startWait = Date.now()
      while (faults.putCalls < 1 && Date.now() - startWait < 5000) await Bun.sleep(20)
      need(faults.putCalls >= 1, "cancel test never started putting")

      await page.eval(`window.__up.stopActive()`)
      const res = await page.waitFor<any>(`window.__bgResult`, { timeout: 5000, label: "cancel result" })
      need(!res.ok && res.error.cancelled === true, `expected cancelled error, got ${JSON.stringify(res)}`)
      // Wait briefly for keepalive DELETE to complete and verify no new .part or .json files remain
      const leftover = () => readdirSync(browserUpDir).filter(f => !beforeFiles.has(f))
      const delWait = Date.now()
      while (leftover().length > 0 && Date.now() - delWait < 3000) await Bun.sleep(30)
      need(faults.deleteCalls >= 1, "cancel must send DELETE to server")
      need(leftover().length === 0, `server still has files after cancel: ${leftover().join(", ")}`)
      need(!readdirSync(browserUpDir).some(f => f.endsWith(".part")), "no .part files should remain after cancel")
    }
    console.log("OK browser: cancel stops immediately and removes server files")

    // 3d. Offline in the middle and online again resumes without sending everything again
    {
      resetFaults()
      const total = 1_000_000
      const partSize = 250_000
      let wentOffline = false
      faults.delayPutMs = 80
      faults.onPut = off => {
        // Trigger offline right after part 2 (offset 250_000 -> 500_000) begins or when part 3 starts
        if (off === 500_000 && !wentOffline) {
          wentOffline = true
          void page.setNetwork("offline")
        }
      }

      await page.eval(
        `window.__up.startBgPng(${total}, 33, { project: ${JSON.stringify(project.id)}, name: "offline.png" }, { chunked: true, partSize: ${partSize}, retryBaseMs: 50, retryMaxMs: 200 })`,
      )

      // Wait for browser to go offline and enter "wait" state
      const t0 = Date.now()
      while (!wentOffline && Date.now() - t0 < 8000) await Bun.sleep(20)
      need(wentOffline, "offline trigger never fired")
      await Bun.sleep(250)
      await page.setNetwork("online")

      const res = await page.waitFor<any>(`window.__bgResult`, { timeout: 10_000, label: "offline resume result" })
      const expectedHash = await page.waitFor<string>(`window.__bgHash`, { timeout: 5000 })
      need(res.ok, `offline resume failed: ${JSON.stringify(res)}`)
      const sawWait = res.states.some((s: any) => s.state === "wait")
      need(sawWait, `expected wait state during offline, got ${res.states.map((s: any) => s.state).join(",")}`)
      // Progress must never jump backward
      let prev = 0
      for (const s of res.states) {
        need(s.sent >= prev, `offline resume progress jumped backward: ${prev} -> ${s.sent}`)
        prev = s.sent
      }
      // Must NOT resend the first 500 KB that were already confirmed!
      need(faults.putBytes <= total + partSize, `too many bytes resent after offline: ${faults.putBytes} vs ${total}`)
      const stored = await readMedia(res.media.id)
      need(stored && sha256(stored.bytes) === expectedHash, "stored hash mismatch after offline resume")
    }
    console.log(`OK browser: offline -> online resumed cleanly (PUT bytes=${faults.putBytes} for 1,000,000 B file)`)

    // 3e. Server restarts in the middle (503) -> asks GET and resumes
    {
      resetFaults()
      const total = 800_000
      const partSize = 200_000
      let injected = false
      faults.onPut = off => {
        if (off === 400_000 && !injected) {
          injected = true
          faults.stoppingLeft = 2
        }
      }
      const res = await page.eval<any>(
        `window.__up.uploadPng(${total}, 44, { project: ${JSON.stringify(project.id)}, name: "restart.png" }, { chunked: true, partSize: ${partSize}, retryBaseMs: 40, retryMaxMs: 120 })`,
      )
      need(res.ok, `server-restart resume failed: ${JSON.stringify(res)}`)
      need(res.states.some((s: any) => s.state === "wait"), "expected wait state during 503 restart")
      const stored = await readMedia(res.media.id)
      need(stored && sha256(stored.bytes) === res.hash, "stored hash mismatch after 503 restart")
    }
    console.log("OK browser: server restart (503) resume")

    // 3f. Lost answer at the end gives one document (never a duplicate)
    {
      resetFaults()
      faults.dropFirstFinish = true
      const beforeDocs = all("media").length
      const res = await page.eval<any>(
        `window.__up.uploadPng(500_000, 55, { project: ${JSON.stringify(project.id)}, name: "lost-end.png" }, { chunked: true, partSize: 250_000, retryBaseMs: 30, retryMaxMs: 100 })`,
      )
      need(res.ok, `lost-answer recovery failed: ${JSON.stringify(res)}`)
      need(faults.droppedFinishOnce, "lost finish fault did not fire")
      need(all("media").length === beforeDocs + 1, `expected 1 media doc, got ${all("media").length - beforeDocs}`)
      const stored = await readMedia(res.media.id)
      need(stored && sha256(stored.bytes) === res.hash, "stored hash mismatch after lost finish answer")
    }
    console.log("OK browser: lost finish answer recovers same single document")

    // 3g. 429 rate-limit + stalled part recovery
    {
      resetFaults()
      faults.rateLimitLeft = 1
      faults.stallNextPutMs = 600
      const res = await page.eval<any>(
        `window.__up.uploadPng(400_000, 66, { project: ${JSON.stringify(project.id)}, name: "stall429.png" }, { chunked: true, partSize: 200_000, stallMs: 180, retryBaseMs: 30, retryMaxMs: 150 })`,
      )
      need(res.ok, `429+stall recovery failed: ${JSON.stringify(res)}`)
      const stored = await readMedia(res.media.id)
      need(stored && sha256(stored.bytes) === res.hash, "stored hash mismatch after 429+stall")
    }
    console.log("OK browser: 429 and stalled part recovery")

    // 3h. Disguised SVG/HTML, signed out (401), guest removed mid-upload (403), and unreadable file
    {
      resetFaults()
      const svgRes = await page.eval<any>(
        `window.__up.uploadRaw('<svg xmlns="http://www.w3.org/2000/svg"></svg>', "image/png", { project: ${JSON.stringify(project.id)}, name: "fake.png" })`,
      )
      need(svgRes.ok && svgRes.media?.kind === "svg" && /Named as a picture/i.test(svgRes.media?.odd ?? ""), `SVG not safely classified: ${JSON.stringify(svgRes)}`)

      const htmlRes = await page.eval<any>(
        `window.__up.uploadRaw('<!doctype html><html><script>alert(1)</script></html>', "image/jpeg", { project: ${JSON.stringify(project.id)}, name: "fake.jpg" })`,
      )
      need(htmlRes.ok && htmlRes.media?.kind === "html" && /Named as a picture/i.test(htmlRes.media?.odd ?? ""), `HTML not safely classified: ${JSON.stringify(htmlRes)}`)

      resetFaults()
      faults.force401 = true
      const unauth = await page.eval<any>(
        `window.__up.uploadPng(100_000, 7, { project: ${JSON.stringify(project.id)}, name: "u.png" })`,
      )
      need(!unauth.ok && unauth.error.retry === false && /sign in/i.test(unauth.error.message), `401 error mismatch: ${JSON.stringify(unauth)}`)

      // Member removed mid-upload in browser
      resetFaults()
      faults.activeUser = guest1
      let kicked = false
      faults.onPut = off => {
        if (off === 0 && !kicked) {
          kicked = true
          access.removePerson(owner, memberProj.id, guest1.id)
        }
      }
      const beforeGuestDocs = all("media").length
      const kickedRes = await page.eval<any>(
        `window.__up.uploadPng(500_000, 8, { project: ${JSON.stringify(memberProj.id)}, name: "kicked.png" }, { chunked: true, partSize: 250_000 })`,
      )
      need(!kickedRes.ok && kickedRes.error.retry === false && /no longer belong to this workspace/i.test(kickedRes.error.message), `kicked member mismatch: ${JSON.stringify(kickedRes)}`)
      need(all("media").length === beforeGuestDocs, "kicked member must not store a file")
      savePeople(memberProj.id, [guest1.id], [])

      // Unreadable phone file
      resetFaults()
      const unreadable = await page.eval<any>(
        `window.__up.uploadUnreadable({ project: ${JSON.stringify(project.id)}, name: "gone.png" })`,
      )
      need(!unreadable.ok && unreadable.error.retry === false && /no longer read/i.test(unreadable.error.message), `unreadable file mismatch: ${JSON.stringify(unreadable)}`)
      await Bun.sleep(100)
      need(faults.deleteCalls >= 1, "unreadable file should cancel server key")

      // 1-shot small file with lost answer recovers same single document with no duplicate
      resetFaults()
      faults.dropFirstFinish = true
      const beforeOneShot = all("media").length
      const oneShotRes = await page.eval<any>(
        `window.__up.uploadPng(80_000, 71, { project: ${JSON.stringify(project.id)}, name: "oneshot.png" }, { retryBaseMs: 30, retryMaxMs: 100 })`,
      )
      need(oneShotRes.ok, `1-shot lost answer recovery failed: ${JSON.stringify(oneShotRes)}`)
      need(faults.droppedFinishOnce, "1-shot lost finish fault did not fire")
      need(all("media").length === beforeOneShot + 1, "1-shot lost answer must store only one document")
      const oneShotStored = await readMedia(oneShotRes.media.id)
      need(oneShotStored && sha256(oneShotStored.bytes) === oneShotRes.hash, "1-shot hash mismatch")

      // Long outage exceeds maxWaitMs -> plain message with retry: true
      resetFaults()
      faults.stoppingLeft = 50
      const exhausted = await page.eval<any>(
        `window.__up.uploadPng(100_000, 72, { project: ${JSON.stringify(project.id)}, name: "timeout.png" }, { maxWaitMs: 180, retryBaseMs: 30, retryMaxMs: 60 })`,
      )
      need(!exhausted.ok && exhausted.error.retry === true && /try again/i.test(exhausted.error.message), `exhausted retry mismatch: ${JSON.stringify(exhausted)}`)
    }
    console.log("OK browser: SVG/HTML, 401 signed-out, 403 removed guest, unreadable file")

    // 3i. Timing comparison: 1 MB and 40 MB through old POST /media vs new upload.ts + parts.ts, normal and slowed
    const ONE_MB = 1024 * 1024
    const FORTY_MB = 40 * 1024 * 1024

    async function bench(label: string, bytes: number, network: "online" | { latency: number; upload: number; download: number }) {
      await page.setNetwork(network)
      try {
        resetFaults()
        const oldRes = await page.eval<{ id: string; ms: number; hash: string }>(
          `window.__up.benchOld(${bytes}, 101, ${JSON.stringify(project.id)})`,
        )
        const oldStored = await readMedia(oldRes.id)
        need(oldStored && sha256(oldStored.bytes) === oldRes.hash, `bench old hash mismatch (${label})`)

        resetFaults()
        const newRes = await page.eval<any>(
          `window.__up.benchNew(${bytes}, 102, ${JSON.stringify(project.id)})`,
        )
        need(newRes.ok, `bench new failed (${label}): ${JSON.stringify(newRes)}`)
        const newReqs = faults.requests
        if (bytes <= PART) need(newReqs === 1, `expected 1 request for ${label}, got ${newReqs}`)
        const newStored = await readMedia(newRes.media.id)
        need(newStored && sha256(newStored.bytes) === newRes.hash, `bench new hash mismatch (${label})`)

        timings.push({ label, oldMs: Math.round(oldRes.ms), newMs: Math.round(newRes.ms), newReqs })
      } finally {
        await page.setNetwork("online")
      }
    }

    await bench("1 MB (local)", ONE_MB, "online")
    await bench("1 MB (slow: 2 MB/s, 60ms RTT)", ONE_MB, { latency: 60, upload: 2 * 1024 * 1024, download: 2 * 1024 * 1024 })
    await bench("40 MB (local)", FORTY_MB, "online")
    await bench("40 MB (slow: 12 MB/s, 40ms RTT)", FORTY_MB, { latency: 40, upload: 12 * 1024 * 1024, download: 12 * 1024 * 1024 })
  })
} finally {
  modServer.close()
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

console.log("\nUpload timing report (same machine, Chromium -> Bun):")
for (const t of timings) {
  console.log(`  ${t.label.padEnd(34)} old=${String(t.oldMs).padStart(5)} ms   new=${String(t.newMs).padStart(5)} ms   new_requests=${t.newReqs}`)
}
console.log("ALL UPLOAD TESTS PASSED")
