/**
 * Reusable in-process fake TerraScale HTTP server implementing the exact `@terrascale/sdk` wire protocol
 * used by `src/store.ts` and `src/private-store.ts` (collections, transactions, query pagination, get, delete, SSE).
 * Lets tests seed documents and private rows (including `sessions`) in <1ms without `bun:sqlite`.
 */
import { createReadStream, createWriteStream, readFileSync } from "node:fs"
import { pipeline } from "node:stream/promises"
import { createHash } from "node:crypto"
import { collections } from "../src/schema.ts"

const PRIVATE_COLLECTION = "private_kv"
const SAFE_KEY = /^[A-Za-z0-9._-]{1,64}$/
const COLLECTION_OF = new Map<string, string>(
  Object.entries(collections).map(([kind, def]) => [kind, (def as { name: string }).name]),
)

export type FakeTsMutation = {
  op: "upsert" | "delete"
  collection: string
  id: string
  source: "transaction" | "delete" | "put"
  atMs: number
  count: number
  tx: number
}

export type FakeTsOptions = {
  objectDir?: string // Caller owns the temporary directory and its cleanup.
  apiKey?: string
  database?: string
  reconnectMs?: number
  intercept?: (path: string, respond: () => Promise<Response>) => Promise<Response>
  beforeCreate?: (collection: string, id: string) => Promise<Response | void>
  trackMutations?: boolean
  onMutation?: (event: FakeTsMutation) => void
}

export type FakeTs = {
  readonly url: string
  readonly apiKey: string
  readonly database: string
  readonly env: { TS_URL: string; TS_KEY: string; TS_DATABASE: string }
  seed: (kind: string, doc: Record<string, unknown>) => void
  seedPrivate: (ns: string, id: string, value: Record<string, unknown>) => void
  seedSession: (s: { token: string; user: string; email: string; via?: string; until?: number }) => void
  remove: (kind: string, id: string) => boolean
  get: <T = Record<string, unknown>>(kind: string, id: string) => T | undefined
  docs: <T = Record<string, unknown>>(kind: string) => T[]
  privateRows: <T = Record<string, unknown>>(ns: string) => T[]
  objectBytes: (bucket: string, key: string) => Uint8Array | undefined
  rawCollection: (name: string) => Map<string, Record<string, unknown>>
  txCount: () => number
  mutationCount: (collection: string, id: string) => number
  mutations: (collection?: string, id?: string) => FakeTsMutation[]
  disconnect: () => void
  close: () => Promise<void>
}

function collectionName(kindOrName: string): string {
  return COLLECTION_OF.get(kindOrName) ?? kindOrName
}

function privateDocId(ns: string, id: string): string {
  if (SAFE_KEY.test(id) && ns.length + id.length + 5 <= 120) return `${ns}__k_${id}`
  const hash = new Bun.CryptoHasher("sha256").update(`${ns}\0${id}`).digest("hex").slice(0, 40)
  return `${ns}__h_${hash}`
}

function stripRev(id: string, data: Record<string, unknown>): Record<string, unknown> {
  const { rev: _, ...rest } = data
  for (const k in rest) if (rest[k] === null && k !== "ssh") delete rest[k]
  return { ...rest, id }
}

/** Starts a local fake TerraScale HTTP server on an ephemeral loopback port. */
export function fakeTs(opts: FakeTsOptions = {}): FakeTs {
  const apiKey = opts.apiKey ?? "fake-ts-key"
  const database = opts.database ?? "main"
  const base = `/databases/${encodeURIComponent(database)}`
  const created = new Set<string>()
  const store = new Map<string, Map<string, Record<string, unknown>>>()
  const buckets = new Map<string, Map<string, { bytes: Uint8Array | string; size: number; type: string; sha256: string }>>()
  const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const enc = new TextEncoder()
  const versions = new WeakMap<object, string>()
  let lastVersion = 0
  function version(data: object) {
    if (!versions.has(data)) versions.set(data, new Date(lastVersion = Math.max(Date.now(), lastVersion + 1)).toISOString())
    return versions.get(data)!
  }
  let lastRev = 0
  let seq = 0
  let txs = 0
  const trackingMutations = Boolean(opts.trackMutations || opts.onMutation)
  const mutationCounts = new Map<string, number>()
  const mutationLog: FakeTsMutation[] = []

  const recordMutation = (
    op: "upsert" | "delete",
    collection: string,
    id: string,
    source: "transaction" | "delete" | "put",
    tx: number,
  ) => {
    if (!trackingMutations) return
    const key = `${collection}\0${id}`
    const count = (mutationCounts.get(key) ?? 0) + 1
    mutationCounts.set(key, count)
    const event: FakeTsMutation = { op, collection, id, source, atMs: performance.now(), count, tx }
    mutationLog.push(event)
    opts.onMutation?.(event)
  }

  const nextRev = () => (lastRev = Math.max(Date.now() * 1000, lastRev + 1))

  const col = (name: string) => {
    let m = store.get(name)
    if (!m) {
      m = new Map()
      store.set(name, m)
    }
    return m
  }

  const broadcast = (eventType: "upsert" | "delete", collection: string, documentId: string, document?: Record<string, unknown>) => {
    if (!subscribers.size) return
    const id = ++seq
    const payload = JSON.stringify({
      seq: id,
      eventType,
      database,
      collection,
      documentId,
      ...(document ? { document } : {}),
      timestamp: new Date().toISOString(),
    })
    const frame = enc.encode(`id: ${id}\nevent: ${eventType}\ndata: ${payload}\n\n`)
    for (const c of [...subscribers]) {
      try { c.enqueue(frame) } catch { subscribers.delete(c) }
    }
  }

  type WireFilter = { op?: string; field?: string; value?: unknown; children?: WireFilter[]; child?: WireFilter }
  const matchesFilter = (id: string, data: Record<string, unknown>, f: WireFilter | undefined): boolean => {
    if (!f || !f.op) return true
    const op = f.op.toLowerCase()
    if (op === "and") return (f.children ?? []).every(c => matchesFilter(id, data, c))
    if (op === "or") return (f.children ?? []).some(c => matchesFilter(id, data, c))
    if (op === "not") return !matchesFilter(id, data, f.child ?? f.children?.[0])
    const actual = f.field === "id" ? id : f.field ? data[f.field] : undefined
    switch (op) {
      case "eq": return actual === f.value
      case "neq": return actual !== f.value
      case "gt": return typeof actual === "number" && typeof f.value === "number" && actual > f.value
      case "gte": return typeof actual === "number" && typeof f.value === "number" && actual >= f.value
      case "lt": return typeof actual === "number" && typeof f.value === "number" && actual < f.value
      case "lte": return typeof actual === "number" && typeof f.value === "number" && actual <= f.value
      case "in": return Array.isArray(f.value) && f.value.includes(actual)
      case "notin": return Array.isArray(f.value) && !f.value.includes(actual)
      default: return true
    }
  }

  const pageOf = (name: string, limitRaw: unknown, cursorRaw: unknown, where?: WireFilter) => {
    const all = [...col(name).entries()].filter(([id, data]) => matchesFilter(id, data, where))
    const limit = typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 500
    const offset = typeof cursorRaw === "string" && /^\d+$/.test(cursorRaw) ? Number(cursorRaw) : 0
    const slice = all.slice(offset, offset + limit)
    const nextOffset = offset + slice.length
    const hasMore = nextOffset < all.length
    const nowIso = new Date().toISOString()
    const items = slice.map(([id, data]) => ({
      id,
      collection: name,
      data,
      createdAt: nowIso,
      updatedAt: version(data),
    }))
    return {
      items,
      nextCursor: hasMore ? String(nextOffset) : null,
      hasMore,
      total: all.length,
      limit,
      offset,
    }
  }

  function disconnect() {
    for (const c of [...subscribers]) {
      subscribers.delete(c)
      try { c.close() } catch {}
    }
  }

  const server = Bun.serve({
    ...(opts.objectDir && { maxRequestBodySize: 512 * 1024 * 1024 }),
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(req) {
      return opts.intercept ? opts.intercept(new URL(req.url).pathname, () => handler.fetch(req)) : handler.fetch(req)
    },
  })

  const handler = {
    async fetch(req: Request) {
      const url = new URL(req.url)
      const p = url.pathname

      if (req.method === "POST" && p === `${base}/collections/bulk/create`) {
        const body = await req.json() as { collections: { name: string }[]; skipExisting?: boolean }
        const existing = body.collections.filter(c => created.has(c.name))
        if (existing.length && !body.skipExisting) return Response.json({ code: "collection_exists" }, { status: 409 })
        const added = body.collections.filter(c => !created.has(c.name))
        for (const { name } of added) { created.add(name); col(name) }
        return Response.json({ created: added, existing }, { status: 201 })
      }

      if (req.method === "POST" && p === `${base}/collections`) {
        const body = await req.json() as { name: string }
        if (created.has(body.name)) {
          return Response.json({ error: { code: "already_exists", message: "exists" } }, { status: 409 })
        }
        created.add(body.name)
        col(body.name)
        return Response.json({ name: body.name, mode: "Hybrid", fields: [], indexes: [] }, { status: 201 })
      }

      if (req.method === "POST" && p === `${base}/transactions`) {
        txs++
        const body = await req.json() as {
          returnDocuments?: boolean
          operations: Array<{ op: string; collection: string; id: string; ifUpdatedAt?: string; data?: Record<string, unknown> }>
        }
        for (const op of body.operations) {
          if (op.op !== "Create" || !opts.beforeCreate) continue
          const failure = await opts.beforeCreate(op.collection, op.id)
          if (failure) return failure
        }
        // Preflight the entire transaction without yielding between the check and commit.
        const present = new Map<string, boolean>()
        for (const op of body.operations) {
          const key = JSON.stringify([op.collection, op.id])
          if (op.ifUpdatedAt !== undefined) {
            const current = col(op.collection).get(op.id)
            if (!current || version(current) !== op.ifUpdatedAt) {
              return Response.json({ error: { code: "conflict", message: "revision changed" } }, { status: 412 })
            }
          }
          if (op.op === "Create" && (present.get(key) ?? col(op.collection).has(op.id))) {
            return Response.json({ error: { code: "conflict", message: "Document already exists" } }, { status: 409 })
          }
          present.set(key, op.op !== "Delete")
        }
        const stored = body.operations.map(op => structuredClone(op.data ?? {}))
        const results = body.operations.map(({ op, collection, id }, i) => {
          const data = stored[i]!
          const now = new Date().toISOString()
          return op === "Delete" || body.returnDocuments === false ? { op, collection, id }
            : { op, collection, id, document: { id, collection, data, createdAt: now, updatedAt: version(data) } }
        })
        for (const [i, op] of body.operations.entries()) {
          if (op.op === "Upsert" || op.op === "Create" || op.op === "Update") {
            const copy = stored[i]!
            col(op.collection).set(op.id, copy)
            recordMutation("upsert", op.collection, op.id, "transaction", txs)
            broadcast("upsert", op.collection, op.id, copy)
          } else if (op.op === "Delete") {
            if (col(op.collection).delete(op.id)) {
              recordMutation("delete", op.collection, op.id, "transaction", txs)
              broadcast("delete", op.collection, op.id)
            }
          }
        }
        return Response.json({ results })
      }

      const prefix = `${base}/collections/`
      if (p.startsWith(prefix)) {
        const rest = p.slice(prefix.length)
        const parts = rest.split("/")
        const name = decodeURIComponent(parts[0] ?? "")

        if (req.method === "POST" && parts.length === 2 && parts[1] === "query") {
          const body = await req.json().catch(() => ({})) as { limit?: unknown; cursor?: unknown; where?: WireFilter }
          return Response.json(pageOf(name, body.limit, body.cursor, body.where))
        }

        if (req.method === "GET" && parts.length === 2 && parts[1] === "documents") {
          const limParam = url.searchParams.get("limit")
          const limit = limParam ? Number(limParam) : undefined
          const whereParam = url.searchParams.get("where")
          const where = whereParam ? JSON.parse(whereParam) as WireFilter : undefined
          return Response.json(pageOf(name, limit, url.searchParams.get("cursor"), where))
        }

        if (parts.length === 3 && parts[1] === "documents") {
          const id = decodeURIComponent(parts[2]!)
          if (req.method === "GET") {
            const data = col(name).get(id)
            if (!data) return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 })
            const nowIso = new Date().toISOString()
            return Response.json({ id, collection: name, data, createdAt: nowIso, updatedAt: version(data) })
          }
          const data = req.method === "PUT" ? await req.json() as Record<string, unknown> : undefined
          const expected = url.searchParams.get("expectedUpdatedAt")
          const current = col(name).get(id)
          if (expected !== null && (!current || expected !== version(current))) {
            return Response.json({ error: { code: "conflict", message: "revision changed" } }, { status: 412 })
          }
          if (data) {
            col(name).set(id, data)
            recordMutation("upsert", name, id, "put", 0)
            broadcast("upsert", name, id, data)
            return Response.json({ id, collection: name, data, updatedAt: version(data) })
          }
          if (req.method === "DELETE") {
            if (!col(name).delete(id)) {
              return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 })
            }
            recordMutation("delete", name, id, "delete", 0)
            broadcast("delete", name, id)
            return Response.json({ deleted: true, id })
          }
        }
      }

      // TerraScale Files (/buckets and /buckets/:name/objects/:key)
      if (p === "/buckets" && req.method === "POST") {
        const body = await req.json() as { name: string }
        if (buckets.has(body.name)) return Response.json({ error: { code: "already_exists", message: "exists" } }, { status: 409 })
        buckets.set(body.name, new Map())
        return Response.json({ name: body.name }, { status: 201 })
      }
      if (p === "/buckets" && req.method === "GET") {
        return Response.json({ items: [...buckets.keys()].map(name => ({ name })), nextCursor: null, hasMore: false })
      }
      if (p.startsWith("/buckets/")) {
        const rest = p.slice("/buckets/".length).split("/")
        const bName = decodeURIComponent(rest[0] ?? "")
        const b = buckets.get(bName)
        if (!b) return Response.json({ error: { code: "not_found", message: "bucket missing" } }, { status: 404 })
        if (rest.length === 1 && req.method === "DELETE") {
          buckets.delete(bName)
          return Response.json({ deleted: true })
        }
        if (rest.length === 2 && rest[1] === "objects" && req.method === "GET") {
          return Response.json({ items: [...b.entries()].map(([key, o]) => ({ key, size: o.size, contentType: o.type, sha256: o.sha256 })), nextCursor: null, hasMore: false })
        }
        if (rest.length >= 3 && rest[1] === "objects") {
          const key = rest.slice(2).map(decodeURIComponent).join("/")
          if (req.method === "PUT") {
            const type = req.headers.get("content-type") ?? "application/octet-stream"
            let bytes: Uint8Array | string, size = 0
            const hash = createHash("sha256")
            if (opts.objectDir && req.body) {
              bytes = opts.objectDir + "/" + crypto.randomUUID()
              await pipeline(req.body as unknown as AsyncIterable<Uint8Array>, createWriteStream(bytes))
              for await (const chunk of createReadStream(bytes)) {
                size += chunk.length
                hash.update(chunk)
              }
            } else {
              bytes = new Uint8Array(await req.arrayBuffer())
              size = bytes.byteLength
              hash.update(bytes)
            }
            const sha256 = hash.digest("hex")
            b.set(key, { bytes, size, type, sha256 })
            return Response.json({ key, size, contentType: type, etag: `"${sha256.slice(0, 16)}"`, sha256 }, { status: 200 })
          }
          const obj = b.get(key)
          if (!obj) return Response.json({ error: { code: "not_found", message: "object missing" } }, { status: 404 })
          if (req.method === "DELETE") {
            b.delete(key)
            return Response.json({ deleted: true, key })
          }
          const baseHeaders = {
            "content-type": obj.type,
            "x-terrascale-sha256": obj.sha256,
            etag: `"${obj.sha256.slice(0, 16)}"`,
          }
          if (req.method === "HEAD") {
            return new Response(null, { status: 200, headers: { ...baseHeaders, "content-length": String(obj.size) } })
          }
          if (req.method === "GET") {
            const rm = req.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/)
            if (rm && (rm[1] || rm[2])) {
              const size = obj.size
              const start = rm[1] ? Number(rm[1]) : Math.max(0, size - Number(rm[2]))
              const end = rm[1] && rm[2] ? Math.min(Number(rm[2]), size - 1) : size - 1
              if (start > end || start >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } })
              const slice = typeof obj.bytes === "string" ? Bun.file(obj.bytes).slice(start, end + 1) : obj.bytes.subarray(start, end + 1)
              return new Response(slice as BodyInit, {
                status: 206,
                headers: { ...baseHeaders, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}` },
              })
            }
            return new Response(typeof obj.bytes === "string" ? Bun.file(obj.bytes) : obj.bytes as BodyInit, { status: 200, headers: { ...baseHeaders, "content-length": String(obj.size) } })
          }
        }
      }

      if (req.method === "GET" && p === `${base}/events`) {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c
            subscribers.add(c)
            c.enqueue(enc.encode(`retry: ${opts.reconnectMs ?? 60000}\n\n`))
            req.signal.addEventListener("abort", () => {
              subscribers.delete(c)
              try { c.close() } catch {}
            }, { once: true })
          },
          cancel() {
            if (ctrl) subscribers.delete(ctrl)
          },
        })
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        })
      }

      return Response.json({ error: { code: "not_found", message: `${req.method} ${p}` } }, { status: 404 })
    },
  }

  const url = `http://127.0.0.1:${server.port}`

  return {
    url,
    apiKey,
    database,
    env: { TS_URL: url, TS_KEY: apiKey, TS_DATABASE: database },
    seed(kind, doc) {
      const name = collectionName(kind)
      const { id, ...rest } = structuredClone(doc) as { id: string } & Record<string, unknown>
      const stored = { ...rest, rev: nextRev() }
      col(name).set(id, stored)
      broadcast("upsert", name, id, stored)
    },
    seedPrivate(ns, id, value) {
      const docId = privateDocId(ns, id)
      const stored = { ns, k: id, v: structuredClone(value), rev: nextRev() }
      col(PRIVATE_COLLECTION).set(docId, stored)
      broadcast("upsert", PRIVATE_COLLECTION, docId, stored)
    },
    seedSession(s) {
      const hash = createHash("sha256").update(s.token).digest("hex")
      const until = s.until ?? Date.now() + 7 * 86_400_000
      const docId = privateDocId("sessions", hash)
      const stored = { ns: "sessions", k: hash, v: { hash, user: s.user, email: s.email, via: s.via ?? "ts", until }, rev: nextRev() }
      col(PRIVATE_COLLECTION).set(docId, stored)
      broadcast("upsert", PRIVATE_COLLECTION, docId, stored)
    },
    remove(kind, id) {
      const name = collectionName(kind)
      const ok = col(name).delete(id)
      if (ok) broadcast("delete", name, id)
      return ok
    },
    get<T = Record<string, unknown>>(kind: string, id: string) {
      const data = col(collectionName(kind)).get(id)
      return data ? stripRev(id, data) as T : undefined
    },
    docs<T = Record<string, unknown>>(kind: string) {
      return [...col(collectionName(kind)).entries()].map(([id, data]) => stripRev(id, data) as T)
    },
    privateRows<T = Record<string, unknown>>(ns: string) {
      const out: T[] = []
      for (const data of col(PRIVATE_COLLECTION).values()) {
        if (data.ns === ns && data.v && typeof data.v === "object") out.push(structuredClone(data.v) as T)
      }
      return out
    },
    objectBytes: (bucket, key) => {
      const bytes = buckets.get(bucket)?.get(key)?.bytes
      return typeof bytes === "string" ? readFileSync(bytes) : bytes?.slice()
    },
    rawCollection: name => col(name),
    txCount: () => txs,
    mutationCount(collection, id) {
      return mutationCounts.get(`${collectionName(collection)}\0${id}`) ?? 0
    },
    mutations(collection, id) {
      const targetCol = collection !== undefined ? collectionName(collection) : undefined
      return mutationLog.filter(m =>
        (targetCol === undefined || m.collection === targetCol)
        && (id === undefined || m.id === id),
      )
    },
    disconnect,
    async close() {
      disconnect()
      await server.stop(true)
    },
  }
}
