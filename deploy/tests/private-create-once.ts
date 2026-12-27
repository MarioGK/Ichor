import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const ns = "first_eta_test"
const key = "quest/53"
const a = { source: "a", minutes: { mid: 12, upper: 20 } }
const b = { source: "b", minutes: { mid: 30, upper: 45 } }
const role = process.argv[2]

if (role) {
  if (role === "memory") assert.equal(process.env.TS_KEY, "")
  else assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
  const { openPrivateStore, createPrivateOnce, privateTable, loadPrivate } = await import("../../src/private-store.ts")
  await openPrivateStore()
  const table = privateTable<typeof a>(ns)
  const create = (value: typeof a, id = key) => createPrivateOnce(ns, id, value)
  let winner: typeof a
  if (role === "memory") {
    const [first, second] = await Promise.all([create(a), create(b)])
    assert.deepEqual(first, a)
    assert.deepEqual(second, a)
    winner = first
  } else if (role === "reload") {
    const loaded = table.get(key)
    assert.ok(loaded)
    winner = await create(loaded.source === "a" ? b : a)
    assert.deepEqual(winner, loaded)
    table.set("ordinary", a)
    assert.deepEqual(await create(b, "ordinary"), a)
    assert.ok(table.del("ordinary"))
    assert.deepEqual(await create(b, "ordinary"), b)
    await loadPrivate()
    assert.deepEqual(table.get("ordinary"), b)
  } else if (role === "failure") {
    await assert.rejects(create(a, "retry"), /write refused/)
    assert.equal(table.has("retry"), false)
    winner = await create(b, "retry")
    assert.deepEqual(winner, b)
    assert.deepEqual(table.get("retry"), b)
  } else {
    assert.equal(table.has(key), false)
    winner = await create(role === "a" ? a : b)
  }
  if (role !== "failure") {
    assert.deepEqual(table.get(key), winner)
    const replay = await create(winner.source === "a" ? b : a)
    assert.deepEqual(replay, winner)
    replay.minutes.mid = -1
    assert.deepEqual(table.get(key), winner)
  }
  console.log(JSON.stringify(winner))
} else {
  const home = mkdtempSync(join(tmpdir(), "private-create-"))
  let arrivals = 0
  let refuse = true
  const gate = Promise.withResolvers<void>()
  const server = fakeTs({
    async beforeCreate(collection, id) {
      assert.equal(collection, "private_kv")
      if (id === ns + "__k_retry" && refuse) {
        refuse = false
        return Response.json({ error: { code: "forbidden", message: "write refused" } }, { status: 403 })
      }
      if (id.startsWith(ns + "__h_") && ++arrivals <= 2) {
        if (arrivals === 2) gate.resolve()
        await gate.promise
      }
    },
  })
  async function client(name: string) {
    const child = Bun.spawn([process.execPath, import.meta.path, name], {
      env: { HOME: home, ICHOR_HOME: join(home, name), PATH: process.env.PATH,
        ...(name === "memory" ? { TS_KEY: "" } : server.env) },
      stdout: "pipe", stderr: "inherit",
    })
    const timeout = setTimeout(() => child.kill(), 20_000)
    try {
      const output = await new Response(child.stdout).text()
      assert.equal(await child.exited, 0, name)
      return JSON.parse(output) as typeof a
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    const [left, right] = await Promise.all([client("a"), client("b")])
    assert.ok(arrivals >= 2)
    assert.deepEqual(left, right)
    assert.deepEqual(left, left.source === "a" ? a : b)
    assert.deepEqual(server.privateRows(ns), [left])
    assert.deepEqual(await client("reload"), left)
    assert.deepEqual(server.privateRows(ns), [left, b])
    assert.deepEqual(await client("failure"), b)
    assert.equal(refuse, false)
    assert.deepEqual(server.privateRows(ns), [left, b, b])
    assert.deepEqual(await client("memory"), a)
    console.log("private create-once passed competing processes, replay, reload, queued writes, retry and memory mode")
  } finally {
    gate.resolve()
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
}
