/** Vendored TerraScale SDK integrity and loopback transport behavior:
 * GET and safe-write reset replay, one-shot transaction sockets, regional
 * failover cooldown, collection/transaction CAS, transport diagnostics and
 * non-retryable 413. Uses only local 127.0.0.1 servers. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createClient } from "@terrascale/sdk"

const root = join(import.meta.dir, "../..")
const spec = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies["@terrascale/sdk"]
const vendor = /^\.\/vendor\/terrascale-sdk-([0-9a-f]{16})\.tgz$/.exec(spec ?? "")
assert(vendor, `Unexpected @terrascale/sdk vendoring spec: ${spec}`)
const archive = readFileSync(join(root, spec!))
assert.equal(createHash("sha256").update(archive).digest("hex").slice(0, 16), vendor[1], "Vendored filename must name its SHA-256 prefix")
type Lock = { packages: Record<string, unknown[]> }
const lock = Bun.JSONC.parse(readFileSync(join(root, "bun.lock"), "utf8")) as Lock
const entry = lock.packages["@terrascale/sdk"]!
assert.equal(entry[0], `terrascale@${spec}`, "Lock entry must point at the vendored SDK")
assert.equal(entry.at(-1), "sha512-" + createHash("sha512").update(archive).digest("base64"), "Lock integrity must match the vendored tarball")
const installed = JSON.parse(readFileSync(join(root, "node_modules/@terrascale/sdk/package.json"), "utf8")) as { name: string; version: string }
assert.equal(installed.name, "terrascale")
assert.equal(installed.version, "0.3.0-source.rbfb894d218b70f3f")

type Handler = (req: IncomingMessage, res: ServerResponse, body: string, url: URL) => Promise<void> | void

async function readBody(req: IncomingMessage) {
  let body = ""
  req.setEncoding("utf8")
  for await (const chunk of req) body += chunk
  return body
}

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  if (res.destroyed || res.writableEnded) return
  const text = JSON.stringify(value)
  res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), ...headers })
  res.end(text)
}

function kill(req: IncomingMessage, res: ServerResponse) {
  res.destroy()
  req.socket?.destroy()
}

async function listen(handler: Handler) {
  const errors: unknown[] = []
  const sockets = new Set<any>()
  const server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req)
      await handler(req, res, body, new URL(req.url ?? "/", "http://127.0.0.1"))
    })().catch(error => {
      errors.push(error)
      if (!res.destroyed) res.destroy()
    })
  })
  server.on("connection", socket => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    errors,
    async close() {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

const clientFor = (url: string, options: Record<string, unknown> = {}) => createClient({
  url, apiKey: "test-key", maxAttempts: 3, ...options,
})

// GET reset replay: one socket reset before headers, then the same read succeeds.
{
  let attempts = 0
  const server = await listen((req, res, _body, url) => {
    if (req.method !== "GET" || !url.pathname.endsWith("/rooms/documents/doc")) return json(res, 404, { code: "not_found" })
    if (++attempts === 1) return kill(req, res)
    json(res, 200, { id: "doc", collection: "rooms", data: { rev: 1, text: "ok" }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "v1" })
  })
  try {
    const result = await clientFor(server.url).db("main").collection("rooms").get("doc", { cache: "no-store" })
    assert.equal(result.ok, true)
    assert.equal(attempts, 2, "GET replay must retry once after a reset")
    assert.equal(result.data.data.rev, 1)
    assert.deepEqual(server.errors, [])
  } finally { await server.close() }
}

// Safe write reset replay: an unguarded, idempotent PUT is replayed after one pre-commit reset.
{
  let attempts = 0, commits = 0
  const server = await listen((req, res, body, url) => {
    if (req.method !== "PUT" || !url.pathname.endsWith("/rooms/documents/doc")) return json(res, 404, { code: "not_found" })
    if (++attempts === 1) return kill(req, res)
    commits++
    json(res, 200, { id: "doc", collection: "rooms", data: JSON.parse(body), createdAt: "2026-01-01T00:00:00Z", updatedAt: "v2" })
  })
  try {
    const result = await clientFor(server.url).db("main").collection("rooms").upsert("doc", { rev: 2, text: "safe" })
    assert.equal(result.ok, true)
    assert.equal(attempts, 2, "Safe PUT replay must retry once after a reset")
    assert.equal(commits, 1)
    assert.equal(result.data.updatedAt, "v2")
    assert.deepEqual(server.errors, [])
  } finally { await server.close() }
}

// Unsafe transaction reset: never replayed, and Bun gets a fresh connection.
{
  let attempts = 0, commits = 0
  const keepalive: Array<boolean | undefined> = []
  const server = await listen((req, res, body, url) => {
    if (req.method !== "POST" || !url.pathname.endsWith("/transactions")) return json(res, 404, { code: "not_found" })
    if (++attempts === 1) return kill(req, res)
    commits++
    json(res, 200, { results: JSON.parse(body).operations.map((op: any) => ({ op: op.op, collection: op.collection, id: op.id })) })
  })
  try {
    const client = clientFor(server.url, {
      fetch: async (input: any, init: any) => {
        keepalive.push(init?.keepalive)
        return fetch(input, init)
      },
    })
    const result = await client.db("main").transaction((tx: any) => {
      tx.create("rooms", { rev: 1, text: "one" }, { id: "doc" })
    }, { returnDocuments: false })
    assert.equal(result.ok, false)
    assert.equal(attempts, 1, "Transactions must not replay after a reset")
    assert.equal(commits, 0)
    assert.equal(result.error.outcomeUnknown, true)
    assert.equal(result.error.retryable, false)
    assert.deepEqual(keepalive, [false], "Bun writes on a one-shot connection unless explicitly idempotent")
    assert.deepEqual(server.errors, [])
  } finally { await server.close() }
}

// Regional failover: a failed pinned region stays cooled down after a recovery read.
{
  const state = { doc: { rev: 1, text: "initial" }, updatedAt: "v1" }
  const routes: string[] = []
  let regionalFailures = 0
  const handler = (label: "base" | "region"): Handler => (req, res, body, url) => {
    routes.push(`${label}:${req.method}`)
    if (!url.pathname.endsWith("/rooms/documents/mixed")) return json(res, 404, { code: "not_found" })
    if (req.method === "GET") {
      return json(res, 200, {
        id: "mixed", collection: "rooms", data: state.doc,
        createdAt: "2026-01-01T00:00:00Z", updatedAt: state.updatedAt,
      }, label === "base" ? { "x-terrascale-regions": "gru" } : {})
    }
    if (label === "region") {
      regionalFailures++
      return kill(req, res)
    }
    if (url.searchParams.get("expectedUpdatedAt") !== state.updatedAt) return json(res, 412, { error: { code: "precondition_failed", message: "stale" } })
    state.doc = JSON.parse(body)
    state.updatedAt = "v3"
    json(res, 200, {
      id: "mixed", collection: "rooms", data: state.doc,
      createdAt: "2026-01-01T00:00:00Z", updatedAt: state.updatedAt,
    }, { "x-terrascale-regions": "gru" })
  }
  const base = await listen(handler("base"))
  const region = await listen(handler("region"))
  try {
    const collection = clientFor(base.url, { regionUrls: { gru: region.url } }).db("main").collection("rooms")
    const before = await collection.get("mixed")
    assert.equal(before.ok, true)
    const reset = await collection.upsert("mixed", { rev: 3, text: "updated" }, { expectedUpdatedAt: before.data.updatedAt })
    assert.equal(reset.ok, false)
    assert.equal(reset.error.outcomeUnknown, true)
    assert.equal(reset.error.responseHeadersReceived, false)
    assert.ok(reset.error.elapsedMs !== undefined && reset.error.elapsedMs >= 0)
    assert.equal(reset.error.originHost, "127.0.0.1")
    const checked = await collection.get("mixed", { cache: "no-store" })
    assert.equal(checked.ok, true)
    const recovered = await collection.upsert("mixed", { rev: 3, text: "updated" }, { expectedUpdatedAt: checked.data.updatedAt })
    assert.equal(recovered.ok, true, "A recovery read must not immediately restore a failed region")
    assert.equal(regionalFailures, 1)
    assert.deepEqual(routes, ["base:GET", "region:PUT", "base:GET", "base:PUT"])
    assert.deepEqual(base.errors, [])
    assert.deepEqual(region.errors, [])
  } finally {
    await base.close()
    await region.close()
  }
}

// Collection CAS and atomic-write parsing.
{
  const state = { doc: { rev: 2, text: "v2" }, updatedAt: "v2" }
  let staleAttempts = 0, malformedAttempts = 0, mutations = 0
  const server = await listen((req, res, body, url) => {
    if (url.pathname.endsWith("/rooms/documents/malformed") && req.method === "PUT") {
      malformedAttempts++
      const text = "{not-json"
      res.writeHead(200, { "content-type": "application/json", "content-length": String(text.length) })
      res.end(text)
      return
    }
    if (!url.pathname.endsWith("/rooms/documents/mixed")) return json(res, 404, { code: "not_found" })
    if (req.method === "GET") {
      return json(res, 200, { id: "mixed", collection: "rooms", data: state.doc, createdAt: "2026-01-01T00:00:00Z", updatedAt: state.updatedAt })
    }
    if (url.searchParams.get("expectedUpdatedAt") !== state.updatedAt) {
      staleAttempts++
      return json(res, 412, { error: { code: "precondition_failed", message: "stale" } })
    }
    state.doc = JSON.parse(body)
    state.updatedAt = "v3"
    mutations++
    json(res, 200, { id: "mixed", collection: "rooms", data: state.doc, createdAt: "2026-01-01T00:00:00Z", updatedAt: state.updatedAt })
  })
  try {
    const collection = clientFor(server.url).db("main").collection("rooms")
    const stale = await collection.upsert("mixed", { rev: 99, text: "bad" }, { expectedUpdatedAt: "stale" })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.status, 412)
    assert.equal(stale.error.category, "conflict")
    assert.notEqual(stale.error.outcomeUnknown, true)
    assert.equal(staleAttempts, 1)
    const malformed = await collection.upsert("malformed", { rev: 1 }, { expectedUpdatedAt: "anything" })
    assert.equal(malformed.ok, false)
    assert.equal(malformed.error.kind, "parse")
    assert.equal(malformed.error.retryable, false)
    assert.equal(malformed.error.outcomeUnknown, true, "A garbled guarded write reply is an uncertain outcome")
    assert.equal(malformedAttempts, 1)
    const fresh = await collection.upsert("mixed", { rev: 3, text: "v3" }, { expectedUpdatedAt: "v2" })
    assert.equal(fresh.ok, true)
    assert.equal(mutations, 1)
    assert.deepEqual(server.errors, [])
  } finally { await server.close() }
}

// Transaction CAS: stale ifUpdatedAt rejects the whole batch and leaves data intact.
{
  let state: { doc: Record<string, unknown> | null; updatedAt: string } = { doc: { rev: 2, text: "v2" }, updatedAt: "v2" }
  let mutations = 0, staleBatches = 0, sawIfUpdatedAt = false
  const server = await listen((req, res, body, url) => {
    if (req.method !== "POST" || !url.pathname.endsWith("/transactions")) return json(res, 404, { code: "not_found" })
    const ops = JSON.parse(body).operations as any[]
    for (const op of ops) if ("ifUpdatedAt" in op) sawIfUpdatedAt = true
    if (ops.some(op => op.ifUpdatedAt !== undefined && op.ifUpdatedAt !== state.updatedAt)) {
      staleBatches++
      return json(res, 412, { error: { code: "precondition_failed", message: "stale transaction guard" } })
    }
    const results = ops.map(op => {
      if (op.op === "Delete") {
        if (state.doc !== null) mutations++
        state = { doc: null, updatedAt: "v3" }
        return { op: op.op, collection: op.collection, id: op.id }
      }
      if (op.op === "Create" && state.doc !== null) {
        json(res, 409, { error: { code: "conflict", message: "exists" } })
        return undefined
      }
      state = { doc: structuredClone(op.data), updatedAt: op.ifUpdatedAt === undefined ? state.updatedAt : "v3" }
      mutations++
      return { op: op.op, collection: op.collection, id: op.id, updatedAt: state.updatedAt }
    })
    json(res, 200, { results })
  })
  try {
    const db = clientFor(server.url).db("main")
    const collection = db.collection("rooms")
    const stale = await db.transaction((tx: any) => {
      tx.update(collection, "mixed", { rev: 3, text: "stale" }, { ifUpdatedAt: "v1" })
      tx.delete(collection, "mixed", { ifUpdatedAt: "v1" })
    })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.status, 412)
    assert.equal(stale.error.outcomeUnknown !== true, true)
    assert.equal(staleBatches, 1)
    assert.equal(sawIfUpdatedAt, true)
    assert.equal(mutations, 0, "A stale guarded transaction must not mutate anything")
    assert.deepEqual(state.doc, { rev: 2, text: "v2" })
    assert.equal(state.updatedAt, "v2")
    const fresh = await db.transaction((tx: any) => {
      tx.update(collection, "mixed", { rev: 3, text: "v3" }, { ifUpdatedAt: "v2" })
    }, { returnDocuments: false })
    assert.equal(fresh.ok, true)
    assert.equal(fresh.data.results[0]?.updatedAt, "v3")
    assert.equal(mutations, 1)
    assert.deepEqual(state.doc, { rev: 3, text: "v3" })
    assert.deepEqual(server.errors, [])
  } finally { await server.close() }
}

// Diagnostic fields: elapsed timing, header receipt flag, and hostname-only origin.
{
  const server = await listen(async (req, res, _body, url) => {
    if (url.pathname.endsWith("/rooms/documents/before")) return kill(req, res)
    if (url.pathname.endsWith("/rooms/documents/after")) {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" })
      res.write('{"id":"after",')
      res.socket?.destroy()
      return
    }
    if (url.pathname.endsWith("/rooms/documents/slow")) {
      await Bun.sleep(150)
      if (!res.destroyed) json(res, 200, { id: "slow" })
      return
    }
    json(res, 404, { code: "not_found" })
  })
  try {
    const collection = createClient({
      url: `http://user:secret@127.0.0.1:${server.port}/private`,
      apiKey: "test-key", maxAttempts: 1,
    }).db("main").collection("rooms")
    const before = await collection.get("before", { cache: "no-store" })
    const after = await collection.get("after", { cache: "no-store" })
    const slow = await createClient({
      url: `http://127.0.0.1:${server.port}/private`, apiKey: "test-key", maxAttempts: 1, timeoutMs: 40,
    }).db("main").collection("rooms").get("slow", { cache: "no-store" })
    assert.equal(before.ok, false)
    assert.equal(after.ok, false)
    assert.equal(slow.ok, false)
    assert.equal(before.error.kind, "network")
    assert.equal(before.error.responseHeadersReceived, false)
    assert.ok(before.error.elapsedMs !== undefined && before.error.elapsedMs >= 0)
    assert.equal(before.error.originHost, "127.0.0.1")
    assert.equal(after.error.kind, "network")
    assert.equal(after.error.responseHeadersReceived, true)
    assert.ok(after.error.elapsedMs !== undefined && after.error.elapsedMs >= 0)
    assert.equal(after.error.originHost, "127.0.0.1")
    assert.equal(slow.error.kind, "timeout")
    assert.equal(slow.error.responseHeadersReceived, false)
    assert.ok(slow.error.elapsedMs !== undefined && slow.error.elapsedMs >= 0)
    assert.equal(slow.error.originHost, "127.0.0.1")
    for (const error of [before.error, after.error, slow.error]) {
      assert.ok(error.elapsedMs !== undefined && error.elapsedMs >= 0)
      assert.equal(typeof error.responseHeadersReceived, "boolean")
      assert.equal(error.originHost, "127.0.0.1")
    }
    assert.doesNotMatch(JSON.stringify([before.error, after.error, slow.error].map(error => error.originHost)), /secret|\/private|:\d+|token=/)
    assert.deepEqual(server.errors, [])
  } finally {
    await Bun.sleep(180)
    await server.close()
  }
}

// Non-retryable 413: guarded writes and transactions stop after one attempt.
{
  let putAttempts = 0, txAttempts = 0
  const server = await listen((req, res, _body, url) => {
    if (req.method === "PUT") { putAttempts++; return json(res, 413, { error: { code: "payload_too_large", message: "too large" } }, { "x-request-id": "req-413" }) }
    if (req.method === "POST" && url.pathname.endsWith("/transactions")) { txAttempts++; return json(res, 413, { error: { code: "payload_too_large", message: "too large" } }, { "x-request-id": "req-413" }) }
    json(res, 404, { code: "not_found" })
  })
  try {
    const db = clientFor(server.url).db("main")
    const put = await db.collection("rooms").upsert("doc", { rev: 1 }, { expectedUpdatedAt: "v1" })
    const tx = await db.transaction((t: any) => { t.create("rooms", { rev: 1 }, { id: "tx" }) }, { returnDocuments: false })
    for (const result of [put, tx]) {
      assert.equal(result.ok, false)
      assert.equal(result.error.status, 413)
      assert.equal(result.error.category, "payload_too_large")
      assert.equal(result.error.code, "payload_too_large")
      assert.equal(result.error.retryable, false)
      assert.notEqual(result.error.outcomeUnknown, true)
      assert.equal(result.error.requestId, "req-413")
    }
    assert.equal(putAttempts, 1)
    assert.equal(txAttempts, 1)
    assert.deepEqual(server.errors, [])
  } finally { await server.close() }
}

console.log("TerraScale SDK vendoring, reset replay, failover, CAS, diagnostics and 413 checks passed.")
