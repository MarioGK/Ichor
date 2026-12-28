/**
 * Proves TerraScale-only `src/store.ts` and `src/private-store.ts` without `bun:sqlite`, `ichor.db`, or an outbox table:
 * - Offline (no TS_KEY): pure in-memory store (`state.kind === "memory"`, `state.ok === true`, no `ichor.db` created).
 * - With TerraScale (real SDK against a local fake server): creates public collections + `private_kv`, coalesces rapid
 *   writes, flushes via transactions/deletes, survives a fresh restart with an empty `ICHOR_HOME`, isolates `private_kv`
 *   from `schema.ts`/listeners, and preserves arbitrary keys (URLs, composite `\0`, Unicode, >100 chars).
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collections, kinds } from "../../src/schema.ts"
import type { Change, Project } from "../../src/types.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }

// 1. Security invariant: private_kv must never be in schema.ts or kinds.
need(!("private_kv" in collections), "private_kv must not be in schema.ts collections")
need(!Object.values(collections).some(c => (c.name as string) === "private_kv"), "no public collection may be named private_kv")
need(!(kinds as string[]).includes("private_kv"), "private_kv must not be in kinds")

const runSub = async (env: Record<string, string>, code: string) => {
  const proc = Bun.spawn([process.execPath, "-e", code], {
    cwd: join(import.meta.dir, "../.."),
    env: { PATH: process.env.PATH!, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, codeOut] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (codeOut !== 0) throw new Error(`subprocess failed (${codeOut}):\n${err || out}`)
  return out
}

// 2. Offline / memory-only mode (no TS_KEY).
const memHome = mkdtempSync(join(tmpdir(), "ichor-store-mem-"))
try {
  await runSub({ HOME: memHome, ICHOR_HOME: memHome }, `
    import { readdirSync } from "node:fs"
    import * as store from "./src/store.ts"
    import { privateTable, openPrivateStore, settledPrivate } from "./src/private-store.ts"

    const need = (ok, what) => { if (!ok) throw new Error(what) }
    need(store.db === undefined, "db must be undefined without TS_KEY")
    need(store.state.kind === "memory", "expected state.kind === 'memory', got " + store.state.kind)
    need(store.state.ok === true, "expected state.ok === true in memory mode")
    await store.openStore()
    await openPrivateStore()
    await store.settled()
    await settledPrivate()

    const events = []
    const off = store.listen(c => events.push(c))

    // save, savePeople guard, saveQuiet, show, remove
    const models = { god: "a/b:c", leader: "a/b:c", party: "a/b:c", judge: "a/b:c", helper: "a/b:c" }
    store.save("project", { id: "p1", name: "One", url: "https://example.invalid/one.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    store.savePeople("p1", ["u1"], ["e@example.invalid"])
    store.save("project", { id: "p1", name: "Renamed", url: "https://example.invalid/one.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["evil"], expected: ["evil@x"] })
    need(store.get("project", "p1")?.name === "Renamed", "project name did not update")
    need(JSON.stringify(store.get("project", "p1")?.members) === '["u1"]', "save() must preserve members")
    need(JSON.stringify(store.get("project", "p1")?.expected) === '["e@example.invalid"]', "save() must preserve expected")

    const beforeQuiet = events.length
    store.saveQuiet("settings", { id: "main", note: "quiet" })
    need(events.length === beforeQuiet, "saveQuiet must not notify listeners")
    need(store.get("settings", "main")?.note === "quiet", "saveQuiet must store in memory")

    store.show("server", { id: "s1", ssh: null, on: true })
    need(events.length === beforeQuiet + 1, "show must notify listeners")
    need(store.get("server", "s1")?.on === true, "show must update memory")

    store.remove("server", "s1")
    need(store.get("server", "s1") === undefined, "remove must delete from memory")
    off()

    // privateTable CRUD, arbitrary keys, namespace validation, isolation
    let badNs = false
    try { privateTable("Bad-NS!") } catch { badNs = true }
    need(badNs, "invalid namespace must throw")

    const t = privateTable("sessions")
    const beforePriv = events.length
    const keys = [
      "simple_key.1-a",
      "https://example.com/a/b?x=1&y=2",
      "srv1\\02026-12-26",
      "a".repeat(180),
      "chave-ação-🚀",
      "__h_deadbeef",
    ]
    for (const [i, k] of keys.entries()) t.set(k, { i, k, nested: { ok: true, n: null } })
    need(t.all().length === keys.length, "privateTable.all length mismatch")
    need(t.entries().length === keys.length, "privateTable.entries length mismatch")
    for (const [i, k] of keys.entries()) {
      need(t.has(k), "missing key " + k)
      need(t.get(k)?.i === i && t.get(k)?.k === k, "value mismatch for " + k)
    }
    need(privateTable("sessions").get(keys[0])?.i === 0, "same namespace must share table")
    need(t.del(keys[0]) === true && t.del(keys[0]) === false, "del return value mismatch")
    need(t.delWhere((v) => v.i === 1 || v.i === 2) === 2, "delWhere count mismatch")
    t.clear()
    need(t.all().length === 0, "clear must empty table")
    need(events.length === beforePriv, "privateTable must never notify store listeners")

    const files = readdirSync(store.home)
    need(!files.some(f => f.startsWith("ichor.db")), "ichor.db must never be created: " + files.join(", "))
  `)
  need(!existsSync(join(memHome, "ichor.db")), "ichor.db must not exist after memory-mode run")
} finally {
  rmSync(memHome, { recursive: true, force: true })
}

// 3. TerraScale-backed mode using a real local fake TerraScale server.
const created = new Set<string>()
const docs = new Map<string, Map<string, Record<string, unknown>>>()
let txCount = 0
let failPoisonOnce = true

const col = (name: string) => {
  let m = docs.get(name)
  if (!m) { m = new Map(); docs.set(name, m) }
  return m
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url)
    const p = url.pathname
    // Collections create
    if (req.method === "POST" && p === "/databases/main/collections") {
      const body = await req.json() as { name: string }
      if (created.has(body.name)) return Response.json({ error: { code: "already_exists", message: "exists" } }, { status: 409 })
      created.add(body.name)
      col(body.name)
      return Response.json({ name: body.name, mode: "Hybrid", fields: [], indexes: [] }, { status: 201 })
    }
    // Transactions
    if (req.method === "POST" && p === "/databases/main/transactions") {
      txCount++
      const body = await req.json() as { operations: Array<{ op: string; collection: string; id: string; data?: Record<string, unknown> }> }
      if (failPoisonOnce && body.operations.some(o => o.id === "poison-doc")) {
        failPoisonOnce = false
        return Response.json({ error: { code: "validation_error", message: "poison rejected" } }, { status: 400 })
      }
      if (body.operations.some(o => o.id === "poison-doc") && body.operations.length === 1) {
        // Still allow retry on next attempt by rejecting once above, or simulate transient then accept.
      }
      for (const op of body.operations) {
        if (op.op === "Upsert" || op.op === "Create" || op.op === "Update") {
          col(op.collection).set(op.id, structuredClone(op.data ?? {}))
        } else if (op.op === "Delete") {
          col(op.collection).delete(op.id)
        }
      }
      return Response.json({ committed: true, operations: body.operations.length })
    }
    // Query / List documents
    const qMatch = /^\/databases\/main\/collections\/([^/]+)\/query$/.exec(p)
    const lMatch = /^\/databases\/main\/collections\/([^/]+)\/documents$/.exec(p)
    if ((req.method === "POST" && qMatch) || (req.method === "GET" && lMatch)) {
      const name = decodeURIComponent((qMatch ?? lMatch)![1]!)
      const items = [...col(name).entries()].map(([id, data]) => ({
        id,
        collection: name,
        data,
        createdAt: "2026-12-26T00:00:00Z",
        updatedAt: "2026-12-26T00:00:00Z",
      }))
      return Response.json({ items, nextCursor: null, hasMore: false })
    }
    // Single document operations
    const dMatch = /^\/databases\/main\/collections\/([^/]+)\/documents\/([^/]+)$/.exec(p)
    if (dMatch && (req.method === "GET" || req.method === "PUT")) {
      const name = decodeURIComponent(dMatch[1]!), id = decodeURIComponent(dMatch[2]!)
      const updatedAt = "2026-12-26T00:00:00Z"
      if (req.method === "PUT") {
        need(url.searchParams.get("expectedUpdatedAt") === updatedAt, "missing version check")
        col(name).set(id, await req.json() as Record<string, unknown>)
      }
      const data = col(name).get(id)
      return data ? Response.json({ id, collection: name, data, updatedAt })
        : Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 })
    }
    if (req.method === "DELETE" && dMatch) {
      const name = decodeURIComponent(dMatch[1]!), id = decodeURIComponent(dMatch[2]!)
      const existed = col(name).delete(id)
      if (!existed) return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 })
      return Response.json({ deleted: true, id })
    }
    // SSE events stream (keep open quietly)
    if (req.method === "GET" && p === "/databases/main/events") {
      return new Response("retry: 60000\n\n", {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })
    }
    return Response.json({ error: { code: "not_found", message: `${req.method} ${p}` } }, { status: 404 })
  },
})

const tsHome1 = mkdtempSync(join(tmpdir(), "ichor-store-ts1-"))
const tsHome2 = mkdtempSync(join(tmpdir(), "ichor-store-ts2-"))
const tsEnv = { TS_KEY: "test-key", TS_URL: `http://127.0.0.1:${server.port}`, TS_DATABASE: "main" }

try {
  col("projects").set("legacy", {
    rev: 1, name: "Legacy", url: "https://example.invalid/legacy.git",
    members: ["a", "b", "c"], expected: ["pending@example.invalid"],
  })

  col("projects").set("orphan", { ...col("projects").get("legacy"), members: ["a"], owners: ["b"] })
  // Writer process: creates collections, writes public + private docs (including coalescing, poison batch, saveQuiet, show, delete).
  await runSub({ HOME: tsHome1, ICHOR_HOME: tsHome1, ...tsEnv }, `
    import { readdirSync } from "node:fs"
    import * as store from "./src/store.ts"
    import { privateTable } from "./src/private-store.ts"

    const need = (ok, what) => { if (!ok) throw new Error(what) }
    need(store.db !== undefined, "db must be set when TS_KEY is set")
    need(store.state.kind === "terrascale", "expected state.kind === 'terrascale'")
    await store.openStore()

    const models = { god: "a/b:c", leader: "a/b:c", party: "a/b:c", judge: "a/b:c", helper: "a/b:c" }
    const legacy = store.get("project", "legacy")
    const rejoined = store.savePeople("orphan", legacy.members, legacy.expected)
    need(!rejoined.owners && rejoined.peopleRev === 1, "orphaned grant revived on re-entry")
    const forged = store.save("project", { ...legacy, id: "other", owners: ["a"], peopleRev: 9 })
    need(!forged.owners && !forged.peopleRev, "ordinary creation seeded ownership")
    need(legacy && !legacy.owners && legacy.peopleRev === undefined, "legacy access should need no migration")
    const changes = []
    const off = store.listen(c => { if (c.kind === "project" && c.doc?.id === "legacy") changes.push(c.doc) })
    const granted = store.savePeople("legacy", legacy.members, legacy.expected, ["a", "b", "a"], 0)
    need(granted.peopleRev === 1 && granted.owners.join() === "a,b", "two unique Owners at revision one")
    store.savePeople("legacy", legacy.members, legacy.expected, undefined, 1)
    const reordered = store.savePeople("legacy", legacy.members, legacy.expected, ["b", "a"], 1)
    need(reordered.peopleRev === 1 && changes.length === 1, "reordering the same Owners must not advance the revision or notify")
    let conflict = false
    try { store.savePeople("legacy", ["a"], [], [], 0) } catch (e) { conflict = /refresh/i.test(e.message) }
    need(conflict && store.get("project", "legacy") === granted, "competing revision must fail without writing")
    need(changes.length === 1 && changes[0] === granted, "only the effective change should notify once")
    off()

    const invite = store.savePeople("legacy", legacy.members, [], undefined, 1)
    need(invite.peopleRev === 2 && !invite.expected && invite.owners.join() === "a,b", "invitation change lost grants or revision")
    for (const replace of [store.save, store.saveQuiet, store.show]) {
      const saved = replace("project", { ...legacy, name: "Updated" })
      need(saved.name === "Updated" && saved.owners?.join() === "a,b" && saved.peopleRev === 2 && !saved.expected,
        replace.name + " restored stale access from before the grant")
    }

    // Coalesce rapid writes
    store.save("project", { id: "p1", name: "v1", url: "https://example.invalid/r.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    store.save("project", { id: "p1", name: "v2", url: "https://example.invalid/r.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    store.savePeople("p1", ["u1"], ["owner@example.invalid"], undefined, 0, { invite: "owner@example.invalid" })
    store.save("project", { id: "poison-doc", name: "poison", url: "https://example.invalid/p.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    store.saveQuiet("settings", { id: "main", secretNote: "s3cr3t" })
    store.show("server", { id: "ephemeral", ssh: null, on: true })
    store.save("server", { id: "gone-srv", ssh: "host", on: true })
    store.remove("server", "gone-srv")

    const auth = privateTable("auth_sessions")
    auth.set("tok1", { user: "u1", email: "a@example.com", until: 999 })
    auth.set("https://oauth.example/cb?a=1&b=2", { user: "u2", nested: { tags: ["x", "y"] } })
    auth.set("srv\\02026-12-26", { used: 42 })
    auth.set("long_" + "z".repeat(140), { ok: true })
    auth.set("delete-me", { temp: true })
    auth.del("delete-me")

    await store.settled(5000)
    const files = readdirSync(store.home)
    need(!files.some(f => f.startsWith("ichor.db")), "ichor.db must not be created with TS_KEY")
    process.exit(0)
  `)

  need(created.has("private_kv"), "private_kv collection was not created")
  need(created.has("projects"), "projects collection was not created")
  need(txCount >= 1, "expected at least one transaction flush")
  need(!col("servers").has("ephemeral"), "show() must not persist to TerraScale")
  need(!col("servers").has("gone-srv"), "removed server must not remain in TerraScale")
  need(col("projects").get("p1")?.name === "v2", "coalesced project write did not persist v2")
  need(col("projects").has("poison-doc"), "single-doc fallback should persist valid/retried docs")
  need(col("settings").get("main")?.secretNote === "s3cr3t", "saveQuiet must persist to TerraScale")
  need(col("private_kv").size === 4, `expected 4 private_kv docs, got ${col("private_kv").size}`)

  // Reader process: brand-new empty ICHOR_HOME loads everything from TerraScale alone.
  await runSub({ HOME: tsHome2, ICHOR_HOME: tsHome2, ...tsEnv }, `
    import { readdirSync } from "node:fs"
    import * as store from "./src/store.ts"
    import { privateTable } from "./src/private-store.ts"

    const need = (ok, what) => { if (!ok) throw new Error(what) }
    const auth = privateTable("auth_sessions")
    await store.openStore()

    need(store.get("project", "p1")?.name === "v2", "restarted store missing project v2")
    need(JSON.stringify(store.get("project", "p1")?.members) === '["u1"]', "restarted store missing members")
    need(store.get("project", "p1").expectedOwners?.join() === "owner@example.invalid", "restart lost pending Owner invitation")
    const both = store.get("project", "legacy")
    need(both.owners?.join() === "a,b" && both.peopleRev === 2 && both.members.join() === "a,b,c" && !both.expected,
      "fresh process lost Owners or restored invitation")
    need(!store.get("project", "p1").owners, "grants crossed projects")
    const revoked = store.savePeople("legacy", both.members, [], ["b"], 2)
    need(revoked.peopleRev === 3 && revoked.owners.join() === "b", "revocation must keep the other Owner")
    for (const replace of [store.save, store.saveQuiet, store.show]) {
      replace("project", { ...both, members: ["c"], expected: ["evil@example.invalid"], owners: ["a", "c"] })
      const p = store.get("project", "legacy")
      need(p.members.join() === "a,b,c" && !p.expected && p.owners?.join() === "b" && p.peopleRev === 3,
        replace.name + " forged access or revived a revoked grant")
    }
    const changes = []
    const off = store.listen(c => { if (c.kind === "project" && c.doc?.id === "legacy") changes.push(c.doc) })
    const removed = store.savePeople("legacy", ["a", "c"], [], undefined, 3)
    need(changes.length === 1 && changes[0] === removed && removed.members.join() === "a,c" && !removed.owners && removed.peopleRev === 4,
      "removal must publish membership and grant removal together")
    off()
    let rejected = false
    try { store.savePeople("legacy", both.members, [], ["b"], 4) } catch { rejected = true }
    need(rejected && store.get("project", "legacy") === removed, "cannot grant ownership on re-entry")
    const returned = store.savePeople("legacy", both.members, [], undefined, 4)
    need(!returned.owners && returned.peopleRev === 5, "re-entry revived ownership")
    store.save("project", both)
    need(store.get("settings", "main")?.secretNote === "s3cr3t", "restarted store missing quiet setting")
    need(store.get("server", "ephemeral") === undefined, "ephemeral show() leaked across restart")
    need(store.all("project").every(p => !("tok1" in p)), "private data leaked into projects")

    need(auth.all().length === 4, "expected 4 restored private entries, got " + auth.all().length)
    need(auth.get("tok1")?.user === "u1", "restored tok1 mismatch")
    need(auth.get("https://oauth.example/cb?a=1&b=2")?.nested?.tags?.[1] === "y", "restored URL key mismatch")
    need(auth.get("srv\\02026-12-26")?.used === 42, "restored composite key mismatch")
    need(auth.get("long_" + "z".repeat(140))?.ok === true, "restored long key mismatch")
    need(auth.get("delete-me") === undefined, "deleted private key reappeared")

    // Delete via delWhere & clear, flush, and verify persistence
    need(auth.delWhere(v => v.user === "u1") === 1, "delWhere should delete tok1")
    await store.settled(5000)
    const files = readdirSync(store.home)
    need(!files.some(f => f.startsWith("ichor.db")), "ichor.db must not be created on restart")
    process.exit(0)
  `)

  const final = col("projects").get("legacy")
  need(final?.peopleRev === 5 && !final.owners && JSON.stringify(final.members) === '["a","b","c"]',
    "stale save after re-entry persisted revoked grants")
  need(col("private_kv").size === 3, `expected 3 private_kv docs after delWhere, got ${col("private_kv").size}`)

  // Ensure our test types match what we expect.
  const _: { kind: "memory" | "terrascale" } = { kind: "memory" }
  const __: Change | undefined = undefined
  const ___: Project | undefined = undefined
  void _; void __; void ___
  console.log(`store test passed: memory mode, TerraScale sync, coalescing, poison fallback, private_kv isolation, restart reload (${txCount} tx).`)
} finally {
  server.stop(true)
  rmSync(tsHome1, { recursive: true, force: true })
  rmSync(tsHome2, { recursive: true, force: true })
}
