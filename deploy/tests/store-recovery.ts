/** Each case gets fresh module singletons, a private home and its own fakeTs.
 * Restart against that same fixture to distinguish local visibility from durability. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"
import { storeFaults, type Operation } from "../store-faults.ts"

async function child(args: string[], env: Record<string, string>, ms: number) {
  const home = mkdtempSync(join(tmpdir(), "ichor-recovery-"))
  try {
    const proc = Bun.spawn([process.execPath, import.meta.path, ...args], {
      env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", ...env },
      stdout: "inherit", stderr: "inherit",
    })
    const timer = setTimeout(() => proc.kill("SIGKILL"), ms)
    try { assert.equal(await proc.exited, 0, args.join(" ")) }
    finally { clearTimeout(timer) }
  } finally { rmSync(home, { recursive: true, force: true }) }
}

const [side, scenario, snapshot] = process.argv.slice(2)
if (!side) {
  const cases = ["offline", "reset", "lost", "late", "mixed", "write", "delayed", "read", "remote"]
    .flatMap(name => ["main", "private"].map(queue => [queue, name]))
  cases.unshift(["main", "worker"], ["main", "refused"])
  const failures: unknown[] = []
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let args; (args = cases.shift());) {
      try { await child(args, {}, 27_000) }
      catch (error) { failures.push(error) }
    }
  }))
  if (failures.length) throw new AggregateError(failures, "Store recovery")
  process.exit(0)
}

const secret = side === "private"
const ns = "recovery"
const collection = secret ? "private_kv" : "rooms"
const key = (id: string) => secret ? ns + "__k_" + id : id
const value = (id: string, name: string) => ({ id, name, members: [], gods: [] })
type Snapshot = Record<string, string | null>
async function open() {
  const store = await import("../../src/store.ts")
  const { privateTable, settledPrivate } = await import("../../src/private-store.ts")
  const table = privateTable<ReturnType<typeof value>>(ns)
  await store.openStore()
  const local = (id: string) => secret ? table.get(id) : store.get("room", id)
  return { store, table, settledPrivate, local }
}
if (scenario === "reload") {
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(process.env.TS_KEY, "fake-ts-key")
  const { local, store, table } = await open()
  for (const [id, name] of Object.entries(JSON.parse(snapshot!) as Snapshot)) {
    assert.deepEqual(local(id), name === null ? undefined : value(id, name))
  }
  assert.equal(secret ? store.all("room").length : table.all().length, 0)
  process.exit(0)
}

async function until(label: string, check: () => boolean, ms = 5000) {
  const end = performance.now() + ms
  while (!check()) {
    assert.ok(performance.now() < end, side + " " + scenario + " waiting for " + label)
    await Bun.sleep(5)
  }
}

const driver = await storeFaults()
const { hooks, ts, attempts, committed } = driver
Object.assign(process.env, driver.env)
const { store, table, settledPrivate, local } = await open()
const rows = ts.rawCollection(collection)
const raw = (id: string) => rows.get(key(id))
const touches = (id: string, op?: Operation["op"]) => (x: Operation) =>
  x.collection === collection && x.id === key(id) && (!op || x.op === op)
const effects = (id: string) => committed.filter(touches(id))
const tries = (id: string) => attempts.filter(batch => batch.some(touches(id)))
const expected: Snapshot = {}
const events: unknown[] = []
store.listen(change => { events.push(change) })
function write(id: string, name: string | null) {
  expected[id] = name
  const before = events.length
  if (name === null) {
    if (secret) assert.ok(table.del(id))
    else store.remove("room", id)
  } else if (secret) table.set(id, value(id, name))
  else store.save("room", value(id, name))
  assert.deepEqual(local(id), name === null ? undefined : value(id, name))
  assert.equal(events.length, before + (secret ? 0 : 1))
}
const drain = secret ? settledPrivate : store.settled
async function pending() {
  const start = performance.now()
  await drain(120)
  const elapsed = performance.now() - start
  assert.ok(elapsed >= 105 && elapsed < 500, "pending drain took " + elapsed + "ms")
}
async function independent() {
  const began = performance.now()
  write("other", "healthy")
  await until("unrelated write", () => !!raw("other"), 250)
  assert.ok(performance.now() - began < 250, "unrelated storage arrival exceeded 250 ms")
}
async function seed(...ids: string[]) {
  for (const id of ids) write(id, "seed")
  await drain(2000)
  for (const id of ids) assert.ok(raw(id))
  attempts.length = committed.length = 0
}
async function verify() {
  const began = performance.now()
  await drain(8000)
  assert.ok(performance.now() - began < 7900, "queue still pending after recovery")
  await Bun.sleep(100)
  for (const [id, name] of Object.entries(expected)) {
    const doc = name === null ? undefined : value(id, name)
    assert.deepEqual(local(id), doc)
    if (!doc) assert.equal(raw(id), undefined)
    else {
      const rev = raw(id)?.rev
      assert.ok(typeof rev === "number" && rev > 0)
      assert.deepEqual(raw(id), secret ? { ns, k: id, v: doc, rev } : { name, members: [], gods: [], rev })
    }
    assert.deepEqual(ts.get("room", id), secret ? undefined : doc)
  }
  if (secret) {
    assert.deepEqual(events, [])
    assert.deepEqual(ts.privateRows(ns).map(x => x.id).sort(), Object.keys(expected).filter(id => expected[id] !== null).sort())
  }
  await child([side!, "reload", JSON.stringify(expected)], ts.env, 4000)
}

async function recovery() {
  const gate = Promise.withResolvers<void>()
  if (scenario === "offline") {
    hooks.before = () => "unavailable"
    write("bad", "first")
    await until("outage", () => !!tries("bad").length)
    write("bad", "second")
    write("bad", "last")
    await pending()
    await Bun.sleep(850)
    assert.equal(rows.size, 0)
    assert.ok(attempts.length <= 20, "retry loop while unavailable")
    hooks.before = undefined
    await verify()
    assert.equal(effects("bad").length, 1)
  } else if (scenario === "late") {
    await seed("edited", "gone")
    // Lose the connection before the server executes the SDK requests.
    const delayed: (() => Promise<Response>)[] = []
    hooks.before = (ops, send) => {
      if (!ops.some(x => x.op === "Upsert")) return
      delayed.push(send)
      return "reset"
    }
    write("edited", "stale")
    write("gone", "stale")
    await until("both delayed requests", () => delayed.length === 2)
    hooks.before = undefined
    write("edited", "latest")
    write("gone", null)
    await drain()
    assert.equal(store.state.ok, true)
    for (const send of delayed) {
      const late = await send()
      assert.equal(late.status, 412)
      await late.text()
    }
    await verify()
  } else if (scenario === "reset" || scenario === "lost") {
    await seed("gone")
    const counts = { bad: 0, gone: 0 }
    hooks[scenario === "lost" ? "after" : "before"] = ops => {
      for (const id of ["bad", "gone"] as const) {
        if (ops.some(touches(id, id === "gone" ? "Delete" : "Upsert")) &&
            ++counts[id] <= (scenario === "lost" ? 1 : 3)) return "reset"
      }
    }
    write("bad", "recover")
    write("gone", null)
    await Bun.sleep(80)
    await independent()
    await verify()
    for (const id of ["bad", "gone"] as const) {
      assert.ok(counts[id] >= (scenario === "lost" ? 1 : 4))
      assert.deepEqual(effects(id).map(x => x.op), [id === "gone" ? "Delete" : "Upsert"])
      assert.ok(tries(id).length < 25)
    }
  } else if (scenario === "mixed") {
    await seed("gone", "blocked")
    hooks.before = ops => {
      if (ops.some(touches("bad", "Upsert")) || ops.some(touches("blocked", "Delete"))) return "reject"
    }
    write("good", "accepted")
    write("gone", null)
    write("blocked", null)
    await until("rejected delete", () => !!tries("blocked").length)
    write("bad", "invalid")
    write("peer", "accepted")
    await until("batch isolation", () => !!raw("peer") && !raw("gone") && !!tries("bad").length)
    await independent()
    await pending()
    assert.ok(raw("blocked") && !raw("bad"))
    assert.ok(tries("bad").length < 15 && tries("blocked").length < 15)
    // Replace rejected revisions while the original operations are still refused.
    write("blocked", "recreated")
    hooks.before = ops => ops.some(x => touches("bad")(x) &&
      (secret ? (x.data?.v as { name?: string })?.name : x.data?.name) === "invalid") ? "reject" : undefined
    write("bad", "corrected")
    await verify()
    for (const id of ["good", "gone", "peer", "blocked", "bad"]) assert.equal(effects(id).length, 1, id)
  } else if (scenario === "write") {
    hooks.before = async ops => {
      if (ops.some(touches("bad", "Upsert"))) await gate.promise
      return undefined
    }
    write("bad", "in flight")
    await until("held put", () => !!tries("bad").length)
    write("bad", null)
    await independent()
    await pending()
    assert.equal(tries("bad").length, 1, "delete raced the outstanding put")
    gate.resolve()
    await verify()
    assert.deepEqual(effects("bad").map(x => x.op), ["Upsert", "Delete"])
  } else if (scenario === "delayed") {
    await seed("gone")
    hooks.after = async ops => {
      if (ops.some(touches("gone", "Delete"))) await gate.promise
      return undefined
    }
    write("gone", null)
    await until("committed delete", () => !raw("gone"))
    write("gone", "intermediate")
    write("gone", "recreated")
    await independent()
    await pending()
    assert.equal(raw("gone"), undefined, "same key overtook the outstanding delete")
    gate.resolve()
    await verify()
    assert.deepEqual(effects("gone").map(x => x.op), ["Delete", "Upsert"])
  } else if (scenario === "read") {
    hooks.before = async ops => {
      if (ops.some(touches("bad", "Get"))) await gate.promise
      return undefined
    }
    hooks.after = ops => ops.some(touches("bad", "Upsert")) ? "reset" : undefined
    write("bad", "lost reply")
    await until("reconciliation read", () => tries("bad").some(batch => batch.some(touches("bad", "Get"))))
    await independent()
    await pending()
    assert.equal(effects("bad").length, 1)
    gate.resolve()
    await verify()
    assert.equal(effects("bad").length, 1)
  } else if (scenario === "remote") {
    await seed("gone")
    const remoteRev = Date.now() * 1000 + 1_000_000_000
    hooks.after = ops => {
      for (const id of ["bad", "gone"]) {
        if (!ops.some(touches(id, id === "gone" ? "Delete" : "Upsert")) || effects(id).length !== 1) continue
        rows.set(key(id), secret ? { ns, k: id, v: value(id, "remote"), rev: remoteRev }
          : { name: "remote", members: [], gods: [], rev: remoteRev })
        expected[id] = "remote"
        return "reset"
      }
    }
    write("bad", "older")
    write("gone", null)
    await verify()
    for (const id of ["bad", "gone"]) {
      assert.equal(raw(id)?.rev, remoteRev)
      assert.equal(effects(id).length, 1)
    }
  } else throw Error("Unknown scenario")
}

async function worker() {
  await import("../../src/quests.ts")
  const { workerSlot } = await import("../../src/engine/worker-start.ts")
  const p: Project = { id: "p", name: "Test", url: "https://example.invalid/p", branch: "main",
    servers: [], rule: "only", push: "ask", models: { god: "", party: "", leader: "", helper: "", judge: "" } }
  const q: Kept = { id: "q", project: p.id, n: 1, title: "Plan", goal: "Plan", state: "planning", at: 1, round: 1 }
  store.save("project", p)
  store.save("server", { id: "fixture", ssh: null, on: true })
  store.save("quest", q)
  await store.settled()
  const slot = workerSlot(p, q)
  const start = slot.submission({ server: "fixture", model: "fixture", title: "Plan", branch: "test", base: "main", had: 0 }, () => true)
  const intent = () => ts.get<Kept>("quest", q.id)?.workerStart
  const quest = (x: Operation) => x.collection === "quests" && x.id === q.id && x.op === "Upsert"
  if (scenario === "refused") {
    hooks.before = ops => {
      if (ops.some(quest)) return "reject"
      if (ops.some(touches("bad"))) return "reset"
    }
    write("bad", "unknown")
    await until("ambiguous transaction", () => !!tries("bad").length)
    const submission = start.beforeSubmit()
    assert.ok(slot.pending()?.token)
    await Promise.all([
      assert.rejects(submission, /storage/i),
      assert.rejects(store.confirmWrite("quest", q.id)),
      assert.rejects(store.confirmWrite("room", "bad")),
    ])
    assert.ok(attempts.some(batch => batch.some(quest)) && tries("bad").length)
    assert.ok(attempts.length < 120, "unbounded refused or ambiguous retries")
    assert.equal(start.submitted(), false)
    assert.equal(intent(), undefined)
    assert.equal(raw("bad"), undefined)
    return
  }
  const first = Promise.withResolvers<void>(), latest = Promise.withResolvers<void>()
  hooks.after = async ops => {
    if (ops.some(quest)) await first.promise
    return undefined
  }
  const submission = start.beforeSubmit()
  let confirmed = false
  const barrier = store.confirmWrite("quest", q.id).then(() => { confirmed = true })
  await until("first identity", () => !!intent())
  const token = slot.pending()!.token
  assert.equal(intent()?.token, token)
  hooks.before = async ops => {
    if (ops.some(quest)) await latest.promise
    return undefined
  }
  store.save("quest", { ...store.get("quest", q.id)!, title: "intermediate" })
  store.save("quest", { ...store.get("quest", q.id)!, title: "latest" })
  first.resolve()
  await until("replacement", () => attempts.some(batch => batch.some(x => quest(x) && x.data?.title === "latest")))
  await pending()
  assert.equal(confirmed, false)
  assert.equal(start.submitted(), false)
  assert.equal(ts.get("quest", q.id)?.title, "Plan")
  latest.resolve()
  await Promise.all([submission, barrier])
  assert.ok(start.submitted() && confirmed)
  assert.equal(intent()?.token, token)
  assert.equal(intent()?.phase, "submit")
  assert.deepEqual(committed.filter(quest).map(x => x.data?.title), ["Plan", "Plan", "latest"])
  assert.equal(ts.get("quest", q.id)?.title, "latest")
}

try {
  if (scenario === "worker" || scenario === "refused") await worker()
  else await recovery()
  assert.deepEqual(driver.errors, [])
  console.log(side, scenario, attempts.length, "requests,", committed.length, "committed operations")
} finally {
  await driver.close()
}
process.exit(0)
