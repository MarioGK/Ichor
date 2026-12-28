/** Proves the three TerraScale store stability fixes:
 * (a) Bun keep-alive is disabled on mutations (new TCP socket for POST /transactions after GET).
 * (b) A single transient ECONNRESET on pre-write freshRead GET retries cleanly without logging
 *     unconfirmed writes or duplicating writes; mutations stay maxAttempts: 1.
 * (c) Seeded updatedAt from load()/loadPrivate() skips pre-write GET and issues guarded PUT directly,
 *     and terraStorage's version cache refreshes on LRU reads with cap 4096. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer, type Socket } from "node:net"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@terrascale/sdk"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-store-keepalive-"))

// --- (a) Real loopback node:net HTTP server verifying TCP socket reuse vs new socket for POST ---
async function testKeepaliveSockets(terraFetch: (input: string, init?: RequestInit) => Promise<Response>) {
  let nextConn = 0
  const seen: { conn: number; method: string; path: string; connectionHeader: string; auth: string }[] = []
  let failFirstGet = false
  let failedOnce = false
  const sockets = new Set<Socket>()

  const server = createServer(socket => {
    const connId = ++nextConn
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    let buf = ""
    socket.setEncoding("utf8")
    socket.on("data", chunk => {
      buf += chunk
      for (;;) {
        const end = buf.indexOf("\r\n\r\n")
        if (end < 0) return
        const head = buf.slice(0, end)
        const lines = head.split("\r\n")
        const [method = "", path = ""] = (lines[0] ?? "").split(" ")
        const headers = new Map<string, string>()
        for (let i = 1; i < lines.length; i++) {
          const idx = lines[i]!.indexOf(":")
          if (idx > 0) headers.set(lines[i]!.slice(0, idx).toLowerCase(), lines[i]!.slice(idx + 1).trim())
        }
        const len = Number(headers.get("content-length") ?? "0")
        const total = end + 4 + len
        if (buf.length < total) return
        buf = buf.slice(total)

        seen.push({
          conn: connId,
          method,
          path,
          connectionHeader: (headers.get("connection") ?? "").toLowerCase(),
          auth: headers.get("authorization") ?? "",
        })

        if (failFirstGet && !failedOnce && method === "GET") {
          failedOnce = true
          socket.resetAndDestroy()
          return
        }

        const body = path.includes("/transactions")
          ? JSON.stringify({ results: [{ op: "Create", collection: "rooms", id: "r1" }] })
          : JSON.stringify({ id: "r1", collection: "rooms", data: { rev: 10 }, updatedAt: "v10" })
        const keep = (headers.get("connection") ?? "").toLowerCase() !== "close"
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: ${keep ? "keep-alive" : "close"}\r\n\r\n${body}`,
        )
        if (!keep) socket.end()
      }
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // Direct check of terraFetch preserving headers/signal and setting keepalive: false on mutations
    const captured: { method?: string; keepalive?: boolean; auth?: string; signal?: AbortSignal | null }[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      captured.push({ method: init?.method, keepalive: init?.keepalive, auth: h.get("authorization") ?? undefined, signal: init?.signal })
      return Response.json({ ok: true })
    }) as typeof fetch
    try {
      const ac = new AbortController()
      await terraFetch(`${baseUrl}/get`, { method: "GET", headers: { authorization: "Bearer g" }, signal: ac.signal })
      await terraFetch(`${baseUrl}/events`, { method: "GET", headers: { accept: "text/event-stream" }, signal: ac.signal })
      await terraFetch(`${baseUrl}/head`, { method: "HEAD" })
      for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
        await terraFetch(`${baseUrl}/${m.toLowerCase()}`, { method: m, headers: { authorization: `Bearer ${m}` }, signal: ac.signal })
      }
      assert.equal(captured[0]!.keepalive, false, "non-SSE GET must set keepalive: false")
      assert.equal(captured[0]!.auth, "Bearer g")
      assert.equal(captured[0]!.signal, ac.signal)
      assert.equal(captured[1]!.keepalive, undefined, "SSE GET must not force keepalive: false")
      assert.equal(captured[2]!.keepalive, undefined, "HEAD should not force keepalive: false")
      for (let i = 3; i < 7; i++) {
        assert.equal(captured[i]!.keepalive, false, `${captured[i]!.method} must set keepalive: false`)
        assert.equal(captured[i]!.auth, `Bearer ${captured[i]!.method}`)
        assert.equal(captured[i]!.signal, ac.signal)
      }
    } finally {
      globalThis.fetch = origFetch
    }

    // Real TCP socket check via SDK createClient({ fetch: terraFetch })
    const client = createClient({ url: baseUrl, apiKey: "test-key", fetch: terraFetch })
    const db = client.db("main")
    const g1 = await db.collection("rooms").get("r1", { cache: "no-store", headers: {} })
    assert.ok(g1.ok, "first GET succeeded")
    const g2 = await db.collection("rooms").get("r1", { cache: "no-store", headers: {} })
    assert.ok(g2.ok, "second GET succeeded")
    const tx = await db.transaction(t => { t.create("rooms", { rev: 10 }, { id: "r1" }) }, { returnDocuments: false, maxAttempts: 1 })
    assert.ok(tx.ok, "POST /transactions succeeded")

    assert.equal(seen.length, 3)
    const [req1, req2, req3] = seen
    assert.equal(req1!.method, "GET")
    assert.equal(req2!.method, "GET")
    assert.equal(req3!.method, "POST")
    assert.ok(req3!.path.endsWith("/transactions"))
    assert.equal(req3!.auth, "Bearer test-key")
    assert.notEqual(req2!.conn, req1!.conn, "non-SSE GET requests must not reuse stale pooled sockets")
    assert.notEqual(req3!.conn, req2!.conn, "POST /transactions must open a new TCP socket (keepalive: false)")

    // Verify (b): single ECONNRESET on terraStorage.read() GET retries cleanly with no error
    const { terraStorage } = await import("../../src/write-queue.ts")
    const storage = terraStorage(db)
    seen.length = 0
    failFirstGet = true
    failedOnce = false
    const readRes = await storage.read({ key: "room r1", collection: "rooms", id: "r1", rev: 10, json: null })
    assert.ok("value" in readRes && readRes.value?.updatedAt === "v10", "transient ECONNRESET on GET must retry and succeed")
    assert.equal(seen.length, 2, "GET should be sent exactly twice (initial reset + 1 retry)")
    assert.equal(seen[0]!.method, "GET")
    assert.equal(seen[1]!.method, "GET")

    // Verify mutation ECONNRESET is NOT retried by terraStorage.send
    let mutCount = 0
    const orig = globalThis.fetch
    globalThis.fetch = (async () => {
      mutCount++
      const err = Object.assign(new Error("socket reset"), { code: "ECONNRESET" })
      throw err
    }) as unknown as typeof fetch
    try {
      const sendErr = await storage.send([{ key: "room r2", collection: "rooms", id: "r2", rev: 1, json: '{"rev":1}' }], null)
      assert.ok(sendErr, "mutation error returned")
      assert.equal(mutCount, 1, "mutation must NEVER be auto-retried on ECONNRESET")
    } finally {
      globalThis.fetch = orig
    }

    // Verify LRU refresh and cap of 4096 in terraStorage version cache
    for (let i = 0; i < 4096; i++) storage.seedVersion?.(`k${i}`, i + 1, `at-${i}`)
    // Touch k0 so it becomes most recently used
    assert.equal(storage.version?.("k0", 1), "at-0")
    // Insert one more entry; k1 (oldest untouched) must be evicted, k0 must survive
    storage.seedVersion?.("k4096", 4097, "at-4096")
    assert.equal(storage.version?.("k0", 1), "at-0", "LRU-refreshed entry must survive eviction")
    assert.equal(storage.version?.("k1", 2), undefined, "least recently used entry must be evicted at cap 4096")
    assert.equal(storage.version?.("k4096", 4097), "at-4096")
    // Older seedVersion must not overwrite newer version
    storage.seedVersion?.("k4096", 10, "stale")
    assert.equal(storage.version?.("k4096", 4097), "at-4096", "older seedVersion must not overwrite newer rev")
    // Stale base lookup returns undefined
    assert.equal(storage.version?.("k4096", 999), undefined)

    console.log("Loopback socket keepalive, GET ECONNRESET retry, mutation maxAttempts=1, and LRU 4096 cache passed.")
  } finally {
    for (const s of sockets) s.destroy()
    server.close()
  }
}

// --- (b)+(c) Real store.ts + loopback HTTP proxy + fakeTs: pre-write GET retry + seeded updatedAt skips pre-write GET ---
async function testSeededVersionsAndResetNoLog() {
  const requests: { method: string; path: string; expectedUpdatedAt: string | null; status?: number }[] = []
  let failNextGet = false
  let delayPrivateQuery = true
  const ts = fakeTs({})
  // Seed one public room, one private_kv row, and an active owner-waiting quest + pre-existing owner_reports row (mirrors live Q124)
  ts.seed("room", { id: "seeded-pub", name: "before", members: [], gods: [], rev: 100 })
  ts.seedPrivate("ns", "seeded-priv", { name: "before" })
  ts.seed("project", { id: "p-req", name: "Requester", url: "https://example.invalid/req", branch: "main", rule: "any" })
  ts.seed("project", { id: "p-work", name: "Target", url: "https://example.invalid/work", branch: "main", rule: "any" })
  ts.seed("quest", {
    id: "q-owner-wait", project: "p-work", n: 124, state: "working", title: "Owner wait", goal: "Goal",
    round: 1, at: Date.now() - 60_000, by: "p-req",
    wait: { n: 1, key: "owner:other", cause: "owner", at: Date.now() - 30_000 },
  })
  ts.seedPrivate("owner_reports", "q-owner-wait", { reason: "other", episode: "existing-ep-124" })

  const proxy = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET"
    const rawUrl = req.url ?? "/"
    const url = new URL(rawUrl, "http://127.0.0.1")
    const path = url.pathname
    const entry: { method: string; path: string; expectedUpdatedAt: string | null; status?: number } = {
      method, path, expectedUpdatedAt: url.searchParams.get("expectedUpdatedAt"),
    }
    requests.push(entry)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = chunks.length ? Buffer.concat(chunks) : undefined

    if (failNextGet && method === "GET" && path.includes("/documents/")) {
      failNextGet = false
      res.destroy()
      req.socket?.destroy()
      return
    }
    if (delayPrivateQuery && method === "POST" && path.includes("/private_kv/query")) {
      delayPrivateQuery = false
      await Bun.sleep(100)
    }
    const upstream = await fetch(ts.env.TS_URL + rawUrl, {
      method, body, redirect: "error",
      headers: { "content-type": "application/json", authorization: "Bearer " + ts.env.TS_KEY },
    })
    entry.status = upstream.status
    const type = upstream.headers.get("content-type") ?? "application/json"
    if (type.startsWith("text/event-stream")) {
      res.writeHead(200, { "content-type": type })
      const reader = upstream.body!.getReader()
      res.on("close", () => void reader.cancel())
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        res.write(next.value)
      }
      res.end()
      return
    }
    const reply = await upstream.text()
    res.writeHead(upstream.status, { "content-type": type, connection: "close" })
    res.end(reply)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  const proxyPort = (proxy.address() as { port: number }).port

  Object.assign(process.env, ts.env, { TS_URL: `http://127.0.0.1:${proxyPort}`, ICHOR_HOME: home })
  const errors: string[] = []
  const origError = console.error
  console.error = (...args) => { errors.push(args.join(" ")) }
  try {
    // Import quests.ts BEFORE openStore() so the top-level reportQuest listener is active during startup.
    await import("../../src/quests.ts")
    const store = await import("../../src/store.ts")
    const { privateTable, privateWritesPending } = await import("../../src/private-store.ts")
    await store.openStore()
    await store.settled()

    assert.equal(store.state.ok, true, "store must remain healthy after openStore() with pre-existing owner_reports")
    assert.equal(privateWritesPending(), false, "private write queue must have zero stuck writes after openStore()")
    assert.deepEqual(
      requests.filter(r => r.status === 409),
      [],
      "openStore() must not trigger HTTP 409 on pre-existing private_kv rows",
    )
    assert.equal(
      privateTable<{ reason: string; episode: string }>("owner_reports").get("q-owner-wait")?.episode,
      "existing-ep-124",
      "existing owner_reports episode must be preserved across restart",
    )

    // Also test direct terraFetch via module export
    await testKeepaliveSockets(store.terraFetch)

    // (c) Edit the seeded public doc and private doc — MUST skip pre-write GET and issue guarded PUT directly
    requests.length = 0
    store.save("room", { id: "seeded-pub", name: "after", members: [], gods: [] })
    const table = privateTable<{ name: string }>("ns")
    table.set("seeded-priv", { name: "after" })
    await store.settled()

    const pubGets = requests.filter(r => r.method === "GET" && r.path.endsWith("/rooms/documents/seeded-pub"))
    const pubPuts = requests.filter(r => r.method === "PUT" && r.path.endsWith("/rooms/documents/seeded-pub"))
    const privGets = requests.filter(r => r.method === "GET" && r.path.endsWith("/private_kv/documents/ns__k_seeded-priv"))
    const privPuts = requests.filter(r => r.method === "PUT" && r.path.endsWith("/private_kv/documents/ns__k_seeded-priv"))
    assert.equal(pubGets.length, 0, "seeded public doc must skip pre-write GET")
    assert.equal(pubPuts.length, 1, "seeded public doc must issue exactly one PUT")
    assert.ok(pubPuts[0]!.expectedUpdatedAt, "public PUT must carry expectedUpdatedAt guard")
    assert.equal(privGets.length, 0, "seeded private doc must skip pre-write GET")
    assert.equal(privPuts.length, 1, "seeded private doc must issue exactly one PUT")
    assert.ok(privPuts[0]!.expectedUpdatedAt, "private PUT must carry expectedUpdatedAt guard")

    // (b) Trigger a real pre-write GET against a fresh writeQueue backed by terraStorage(store.db!)
    // and reset the TCP socket on the first GET. Must retry cleanly with zero unconfirmed-write logs
    // and issue exactly one PUT.
    const { terraStorage, writeQueue } = await import("../../src/write-queue.ts")
    const currentRev = store.documentRevision("room", "seeded-pub")
    const cleanLogs: string[] = []
    const q = writeQueue((failed, reason, pending) => {
      if (failed) cleanLogs.push(`TerraScale has unconfirmed writes in the public store. class=${reason} pending=${pending}`)
    })
    q.start(terraStorage(store.db!))
    requests.length = 0
    failNextGet = true
    const nextRev = currentRev + 1
    q.enqueue({
      key: "room seeded-pub", collection: "rooms", id: "seeded-pub", rev: nextRev,
      json: JSON.stringify({ name: "after-reset", members: [], gods: [], rev: nextRev }),
    }, currentRev)
    const deadline = Date.now() + 2000
    while (q.size > 0 && Date.now() < deadline) await Bun.sleep(10)
    assert.equal(q.size, 0, "queue drained after retried pre-write GET")
    assert.deepEqual(cleanLogs, [], "zero unconfirmed-write logs on transient GET ECONNRESET")
    const qGets = requests.filter(r => r.method === "GET" && r.path.endsWith("/rooms/documents/seeded-pub"))
    const qPuts = requests.filter(r => r.method === "PUT" && r.path.endsWith("/rooms/documents/seeded-pub"))
    assert.equal(qGets.length, 2, "pre-write GET retried once")
    assert.equal(qPuts.length, 1, "write sent exactly once after GET retry succeeded")
    assert.deepEqual(errors.filter(e => e.includes("unconfirmed writes")), [], "store must not log unconfirmed writes")

    console.log("Seeded updatedAt skip-GET and pre-write GET ECONNRESET zero-log retry passed.")
  } finally {
    console.error = origError
    proxy.close()
    proxy.closeAllConnections()
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
}

await testSeededVersionsAndResetNoLog()
process.exit(0)
