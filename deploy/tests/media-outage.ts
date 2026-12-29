/**
 * Real local Ichor routes against delayed and failing TerraScale metadata/Files reads.
 * Proves bounded retryable 503 responses stay separate from 404 missing files, recovery retries work,
 * live member/owner checks stay intact, and successful range/content-security headers are unchanged.
 * Uses only loopback fake storage, throwaway sessions and no live credentials.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"

const MEDIA_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox"
const META_MARKER = "RAW-META-502-MARKER"
const FILE_MARKER = "RAW-FILES-502-MARKER"

type Fault = { kind: "status"; status: number; code: string; message: string } | { kind: "delay"; ms: number }
const metadataFaults = new Map<string, Fault>()
const filesFaults = new Map<string, Fault>()
const reads = { metadata: new Map<string, number>(), files: new Map<string, number>() }

type PendingDelay = { timer: ReturnType<typeof setTimeout>; resolve: () => void }
const delays = new Set<PendingDelay>()
function wait(ms: number) {
  return new Promise<void>(resolve => {
    const entry: PendingDelay = {
      timer: setTimeout(() => { delays.delete(entry); resolve() }, ms),
      resolve,
    }
    delays.add(entry)
  })
}
function releaseDelays() {
  for (const d of delays) {
    clearTimeout(d.timer)
    d.resolve()
  }
  delays.clear()
}

const ts = fakeTs({
  intercept(path, respond) {
    const meta = path.match(/\/collections\/media\/documents\/([^/]+)$/)?.[1]
    if (meta) {
      const id = decodeURIComponent(meta)
      reads.metadata.set(id, (reads.metadata.get(id) ?? 0) + 1)
      const fault = metadataFaults.get(id)
      if (fault?.kind === "delay") return wait(fault.ms).then(() => respond())
      if (fault?.kind === "status") {
        return Promise.resolve(Response.json({ error: { code: fault.code, message: fault.message } }, { status: fault.status }))
      }
    }
    const file = path.match(/^\/buckets\/ichor_media\/objects\/([^/]+)$/)?.[1]
    if (file) {
      const id = decodeURIComponent(file)
      reads.files.set(id, (reads.files.get(id) ?? 0) + 1)
      const fault = filesFaults.get(id)
      if (fault?.kind === "delay") return wait(fault.ms).then(() => respond())
      if (fault?.kind === "status") {
        return Promise.resolve(Response.json({ error: { code: fault.code, message: fault.message } }, { status: fault.status }))
      }
    }
    return respond()
  },
})

const now = Date.now()
const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
ts.seed("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
ts.seed("user", { id: "mem", name: "Member", email: "mem@example.invalid", role: "guest", at: 1 })
ts.seed("project", { id: "p1", name: "One", url: "https://example.invalid/one.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["mem"] })
ts.seed("project", { id: "p2", name: "Two", url: "https://example.invalid/two.git", branch: "main", rule: "any", servers: [], push: "ask", models })
const memberToken = "member-session-token-example"
ts.seedSession({ user: "mem", email: "mem@example.invalid", token: memberToken })

const okBytes = "proofok-value-0123456789"
const foreignBytes = "private-foreign-proof-value"
const faultBytes = "recovered-proof-value"
const seeded: Array<{ id: string; body: string; project: string; by: string }> = [
  { id: "proofok", body: okBytes, project: "p1", by: "ichor" },
  { id: "proofforeign", body: foreignBytes, project: "p2", by: "ichor" },
  { id: "proofmeta502", body: faultBytes, project: "p1", by: "ichor" },
  { id: "proofmetaslow", body: faultBytes, project: "p1", by: "ichor" },
  { id: "prooffiles502", body: faultBytes, project: "p1", by: "ichor" },
  { id: "prooffileslow", body: faultBytes, project: "p1", by: "ichor" },
  { id: "proofmissingobject", body: faultBytes, project: "p1", by: "ichor" },
]
for (const m of seeded) {
  ts.seed("media", { id: m.id, name: `${m.id}.txt`, type: "text/plain", size: m.body.length, by: m.by, project: m.project, at: now })
}
// A lazy media row whose metadata read is a collection/outage 404, never a document 404.
ts.seed("media", { id: "proofcollection", name: "proofcollection.txt", type: "text/plain", size: 5, by: "ichor", project: "p1", at: now })

const bucket = await fetch(`${ts.url}/buckets`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "ichor_media" }),
})
assert.ok(bucket.ok || bucket.status === 409, "create local fake bucket")
for (const m of seeded) {
  if (m.id === "proofmissingobject") continue
  const put = await fetch(`${ts.url}/buckets/ichor_media/objects/${encodeURIComponent(m.id)}`, {
    method: "PUT", headers: { "content-type": "text/plain" }, body: m.body,
  })
  assert.ok(put.ok, `seed fake object ${m.id}`)
}

const home = mkdtempSync(join(tmpdir(), "ichor-media-outage-"))
const port = await freePort()
const origin = `http://127.0.0.1:${port}`
const child = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: join(import.meta.dir, "..", ".."),
  env: {
    PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home,
    ICHOR_EMPTY: "1", ICHOR_HOST: "127.0.0.1", ICHOR_PORT: String(port),
    ICHOR_ORIGIN: origin, ICHOR_OWNER: "owner@example.invalid", ICHOR_TEST: "1",
    ...ts.env,
  },
  stdout: "pipe", stderr: "pipe",
})
const stderrText = child.stderr && typeof child.stderr !== "number"
  ? new Response(child.stderr).text()
  : Promise.resolve("")

const failures: string[] = []
function check(ok: unknown, message: string) {
  if (!ok) {
    failures.push(message)
    console.error("FAIL", message)
  }
}

let key = ""
let ownerCookie = ""
const mediaIds = seeded.map(m => m.id).concat(["proofabsent", "proofcollection"])
type Reply = { status: number; headers: Headers; body: string; ms: number; error?: string; secret?: string }
async function request(path: string, headers: Record<string, string> = {}, timeoutMs = 8_000): Promise<Reply> {
  const started = performance.now()
  try {
    const response = await fetch(origin + path, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) })
    const body = await response.text()
    const secret = key && body.includes(key) ? "owner key leaked" : undefined
    return { status: response.status, headers: response.headers, body, ms: performance.now() - started, secret }
  } catch (e) {
    return { status: 0, headers: new Headers(), body: "", ms: performance.now() - started, error: String(e) }
  }
}
try {
  let healthy = false
  const until = Date.now() + 45_000
  while (Date.now() < until) {
    if (child.exitCode !== null) break
    if (await fetch(`${origin}/health`).then(r => r.ok, () => false)) { healthy = true; break }
    await Bun.sleep(25)
  }
  if (!healthy) throw new Error("Ichor did not become healthy")
  key = readFileSync(join(home, "key"), "utf8").trim()
  const opened = await fetch(`${origin}/open/${key}`, { redirect: "manual" })
  ownerCookie = opened.headers.getSetCookie().map(c => c.split(";")[0]).join("; ")
  assert.ok(ownerCookie, "owner cookie")
  const auth = { authorization: `Bearer ${key}` }
  const member = { cookie: `ichor=${memberToken}` }

  const unavailable = (res: Reply, label: string, maxMs = 8_000) => {
    check(res.status === 503, `${label}: expected 503, got ${res.status}${res.error ? ` (${res.error})` : ""} body=${JSON.stringify(res.body.slice(0, 120))}`)
    check(/^[1-9]\d*$/.test(res.headers.get("retry-after") ?? ""), `${label}: missing positive Retry-After header`)
    check(res.headers.get("cache-control") === "no-store", `${label}: 503 must not be cached`)
    check(!res.secret, `${label}: ${res.secret}`)
    check(!res.body.includes(META_MARKER) && !res.body.includes(FILE_MARKER), `${label}: raw storage error leaked`)
    check(!mediaIds.some(id => res.body.includes(id)), `${label}: media id leaked in 503 body`)
    check(res.ms < maxMs, `${label}: took ${Math.round(res.ms)}ms, expected under ${maxMs}ms`)
  }

  // Live authentication and scope checks happen before media storage access.
  check((await request("/api/media/proofok")).status === 401, "GET /api/media without bearer must be 401")
  check((await request("/api/media/proofok", { authorization: "Bearer not-the-key" })).status === 401, "GET /api/media wrong bearer must be 401")
  check((await request("/api/media/proofok", { ...auth, origin: "https://elsewhere.invalid" })).status === 403, "GET /api/media wrong origin must be 403")
  check((await request("/media/proofok")).status === 401, "GET /media without session must be 401")
  const foreignMember = await request("/media/proofforeign", member)
  check(foreignMember.status === 404 && !foreignMember.body.includes("private-foreign-proof-value"), "member must not read another workspace media")
  const missingProject = await request("/api/media/proofok?project=absent", auth)
  check(missingProject.status === 404 && missingProject.body.includes("There is no such workspace"), "API project scope must still resolve")

  // Transient metadata 502 across the API, browser and view routes is retryable, not missing.
  metadataFaults.set("proofmeta502", { kind: "status", status: 502, code: "service_unavailable", message: META_MARKER })
  const [metaApi, metaPage, metaView] = await Promise.all([
    request("/api/media/proofmeta502", auth),
    request("/media/proofmeta502", { cookie: ownerCookie }),
    request("/media/proofmeta502/view", { cookie: ownerCookie }),
  ])
  unavailable(metaApi, "metadata 502 /api/media")
  unavailable(metaPage, "metadata 502 /media")
  unavailable(metaView, "metadata 502 /media/view")
  metadataFaults.delete("proofmeta502")
  const metaRecovered = await request("/api/media/proofmeta502", auth)
  check(metaRecovered.status === 200 && metaRecovered.body === faultBytes, "metadata retry after 502 must recover")

  // Slow metadata reads are bounded, share the in-flight read, and return retryable unavailable.
  metadataFaults.set("proofmetaslow", { kind: "delay", ms: 6_000 })
  const [slowMetaApi, slowMetaPage] = await Promise.all([
    request("/api/media/proofmetaslow", auth, 4_000),
    request("/media/proofmetaslow", { cookie: ownerCookie }, 4_000),
  ])
  unavailable(slowMetaApi, "slow metadata /api/media", 3_500)
  unavailable(slowMetaPage, "slow metadata /media", 3_500)
  check((reads.metadata.get("proofmetaslow") ?? 0) === 1, "concurrent slow metadata reads must share one lookup")
  metadataFaults.delete("proofmetaslow")
  releaseDelays()
  const slowMetaRecovered = await request("/media/proofmetaslow", { cookie: ownerCookie })
  check(slowMetaRecovered.status === 200 && slowMetaRecovered.body === faultBytes, "slow metadata must recover on the next request")

  // TerraScale Files 502 is retryable unavailable instead of a bad request or missing document.
  filesFaults.set("prooffiles502", { kind: "status", status: 502, code: "service_unavailable", message: FILE_MARKER })
  const [filesApi, filesPage] = await Promise.all([
    request("/api/media/prooffiles502", auth),
    request("/media/prooffiles502", { cookie: ownerCookie }),
  ])
  unavailable(filesApi, "Files 502 /api/media")
  unavailable(filesPage, "Files 502 /media")
  filesFaults.delete("prooffiles502")
  const filesRecovered = await request("/api/media/prooffiles502", auth)
  check(filesRecovered.status === 200 && filesRecovered.body === faultBytes, "Files retry after 502 must recover")

  // Slow Files reads are bounded well below the server request timeout and return retryable unavailable.
  filesFaults.set("prooffileslow", { kind: "delay", ms: 6_000 })
  const [slowFilesApi, slowFilesPage] = await Promise.all([
    request("/api/media/prooffileslow", auth, 4_000),
    request("/media/prooffileslow", { cookie: ownerCookie }, 4_000),
  ])
  unavailable(slowFilesApi, "slow Files /api/media", 3_500)
  unavailable(slowFilesPage, "slow Files /media", 3_500)
  filesFaults.delete("prooffileslow")
  releaseDelays()
  const slowFilesRecovered = await request("/api/media/prooffileslow", auth)
  check(slowFilesRecovered.status === 200 && slowFilesRecovered.body === faultBytes, "slow Files must recover on the next request")

  // Only a document-specific 404 or missing object is 404; collection/outage 404 stays retryable.
  const absent = await request("/api/media/proofabsent", auth)
  check(absent.status === 404 && absent.body.includes("Nothing here"), "missing metadata document must be 404")
  const malformed = await request("/api/media/bad%5Cid", auth)
  check(malformed.status === 404 && malformed.body.includes("Nothing here"), "malformed media id must be 404, not retryable 503")
  metadataFaults.set("proofcollection", { kind: "status", status: 404, code: "collection_not_found", message: META_MARKER })
  const collection = await request("/api/media/proofcollection", auth)
  unavailable(collection, "collection 404 /api/media")
  metadataFaults.delete("proofcollection")
  const missingObject = await request("/api/media/proofmissingobject", auth)
  check(missingObject.status === 404 && missingObject.body.includes("This file is gone"), "missing object after metadata must be 404")

  // Successful responses keep bytes, permissions, Range, download and content-security headers.
  const okApi = await request("/api/media/proofok", auth)
  check(okApi.status === 200 && okApi.body === okBytes, "GET /api/media success bytes")
  check(okApi.headers.get("content-type") === "text/plain; charset=utf-8", "GET /api/media content-type")
  check(okApi.headers.get("content-security-policy") === MEDIA_CSP, "GET /api/media CSP")
  check(okApi.headers.get("x-content-type-options") === "nosniff", "GET /api/media nosniff")
  check((okApi.headers.get("content-disposition") ?? "").startsWith("inline;"), "GET /api/media inline disposition")
  const downloaded = await request("/api/media/proofok?download=1", auth)
  check(downloaded.status === 200 && (downloaded.headers.get("content-disposition") ?? "").startsWith("attachment;"), "download=1 must force attachment")
  const ranged = await request("/api/media/proofok", { ...auth, range: "bytes=1-4" })
  check(ranged.status === 206 && ranged.headers.get("content-range") === `bytes 1-4/${okBytes.length}` && ranged.body === okBytes.slice(1, 5), "GET /api/media Range support")
  check(ranged.headers.get("content-security-policy") === MEDIA_CSP && ranged.headers.get("x-content-type-options") === "nosniff", "Range response security headers")
  const ownerPage = await request("/media/proofok", { cookie: ownerCookie })
  check(ownerPage.status === 200 && ownerPage.body === okBytes, "owner /media success bytes")
  const memberPage = await request("/media/proofok", member)
  check(memberPage.status === 200 && memberPage.body === okBytes, "workspace member /media success bytes")
  const ownerForeign = await request("/media/proofforeign", { cookie: ownerCookie })
  check(ownerForeign.status === 200 && ownerForeign.body === foreignBytes, "owner may still read foreign workspace media")
  const view = await request("/media/proofok/view", { cookie: ownerCookie })
  check(view.status === 200 && view.headers.get("cache-control") === "no-store" && view.body.includes(okBytes), "GET /media/view success and no-store")
} finally {
  releaseDelays()
  if (child.exitCode === null) child.kill("SIGKILL")
  await child.exited
  const stderr = await stderrText
  check(!stderr.includes(META_MARKER) && !stderr.includes(FILE_MARKER), "raw storage error text must not reach logs")
  if (key) check(!stderr.includes(key), "owner key must not reach logs")
  await ts.close()
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

if (failures.length) {
  console.error(`Media outage checks failed: ${failures.length}`)
  process.exit(1)
}
console.log("Media outage checks passed: bounded 503 retryable metadata/Files failures, 404 missing, recovery, live permissions, Range and security headers.")
