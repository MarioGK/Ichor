/** Two occupied slots, a waiting batch, and two unrelated candidates ready for the Angel. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-queue-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { prove, timing } = await import("../../src/proving.ts")
  const { queued } = await import("../../src/shop.ts")
  const { runIchorTypecheck, validIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  const { save, show } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const p = save("project", { id: "p", name: "Ichor", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "worker", on: true, ssh: null,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
  timing.slots = 2
  const tree = "f".repeat(40)
  const samples: number[] = [], orders: string[][] = [], waiting: number[] = []
  for (let i = 0; i < 3; i++) {
    let active = 0, peak = 0
    const order: string[] = []
    const full = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return { ok: true, out: `@commit-sha ${env.COMMIT}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
      const prefix = env.COVERAGE ? `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n` : ""
      order.push(env.COVERAGE ? env.CHECKOUT![0]! : env.CMD!)
      peak = Math.max(peak, ++active)
      if (order.length === 2) full.resolve()
      await release.promise
      await Bun.sleep(80)
      active--
      return { ok: true, err: "", out: prefix + `@commit ${env.CHECKOUT}\n@tree ${tree}\n@code 0\n@late 0\n@ms 80\n@size 0\n@all \n@proof-done\n` }
    }
    const wants = Array.from({ length: 12 }, (_, j) => ({ run: `test-${i}-${j}` }))
    const batch = prove(p, { on, commit: "a".repeat(40), wants })
    await full.promise
    const checks = ["b", "c"].map(async label => {
      const head = label.repeat(40)
      const result = await runIchorTypecheck(p, on, head, tree)
      assert("now" in result && validIchorTypecheck([result], head, tree))
    })
    await Bun.sleep(5)
    waiting.push(queued.get(on.id) ?? 0)
    const start = performance.now()
    release.resolve()
    await Promise.all(checks)
    samples.push(Math.round(performance.now() - start))
    const result = await batch
    assert("proofs" in result && result.proofs.every(pr => pr.state === "ok"))
    assert.deepEqual(result.proofs.map(pr => pr.what.run), wants.map(w => w.run))
    assert.equal(peak, 2)
    assert.equal(queued.get(on.id) ?? 0, 0)
    orders.push(order)
  }
  console.log("Both independent receipts ready (ms)", samples, "queue depths", waiting)
  console.log("Compiler positions", orders.map(order => [order.indexOf("b"), order.indexOf("c")]))
  for (const order of orders) {
    assert.equal(order.indexOf("b"), 2)
    assert.ok(order.indexOf("c") >= 4 && order.indexOf("c") <= 5)
  }
  assert.deepEqual(waiting, [12, 12, 12])

  timing.slots = undefined
  const { compilerFits, COMPILER_GB } = await import("../../src/compiler-capacity.ts")
  const { compilerHeadroom, reserve } = await import("../../src/servers.ts")
  const peak = 2_853_988 / 1024 ** 2
  assert.ok(COMPILER_GB >= peak + 0.25)
  assert.equal(compilerFits(2.4, 4, 0, []), false)
  assert.equal(compilerFits(2.99, 4.59, 0, []), false)
  assert.equal(compilerFits(3, 4.6, 0, []), true)
  assert.equal(compilerFits(5.99, 9.99, 1, []), false)
  assert.equal(compilerFits(6, 10, 1, []), true)
  assert.equal(compilerFits(3.3, 7.3, 1, [10]), true)
  assert.equal(compilerFits(3.3, 7.3, 1, [7.3]), false)
  assert.equal(compilerFits(3.2, 7.2, 1, [11]), false, "keep the growth margin even after a larger drop")
  assert.equal(compilerFits(5, 9, 2, [11, 11]), false, "one measured drop cannot pay twice")

  const load = { ...on.load!, cores: 4, totalGb: 8, load1: 2.4, freeGb: 4, at: Date.now() }
  const report = (freeGb: number, at = Date.now()) => show("server", { ...on, load: { ...load, freeGb, at } })
  assert.equal(compilerHeadroom(report(4)), 2.4)
  const limited = report(5)
  assert.equal(compilerHeadroom({ ...limited, load: { ...load, diskGb: 1 } }), undefined)
  assert.equal(compilerHeadroom({ ...limited, load: undefined }), undefined)
  const unreserve = reserve(on.id)
  assert.ok(compilerHeadroom(limited)! < COMPILER_GB)
  unreserve()
  assert.ok(compilerHeadroom(limited)! >= COMPILER_GB)

  const starts: string[] = []
  let gate = Promise.withResolvers<void>()
  byAgent.run = async (_, _script, env) => {
    if (env.COMMIT) return { ok: true, out: `@commit-sha ${env.COMMIT}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
    const label = env.COVERAGE ? env.CHECKOUT![0]! : env.CMD!
    starts.push(label)
    if (env.COVERAGE || label.startsWith("held-")) await gate.promise
    if (label === "a") throw new Error("lost connection")
    if (label === "b") return { ok: false, out: "", err: "It took too long." }
    if (label === "c") return { ok: true, out: "@proof-done\n", err: "" }
    const prefix = env.COVERAGE ? `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n` : ""
    return { ok: true, err: "", out: prefix + `@commit ${env.CHECKOUT}\n@tree ${tree}\n@code 0\n@late 0\n@ms 1\n@size 0\n@all \n@proof-done\n` }
  }
  const check = (label: string, server = on) => runIchorTypecheck(p, server, label.repeat(40), tree)
  report(5, Date.now() - 60_000)
  const blocked = ["a", "b", "c", "d"].map(label => check(label))
  await Bun.sleep(20)
  assert.equal(queued.get(on.id), 4)
  assert.deepEqual(starts, [])
  report(4)
  const ordinary = await prove(p, { on, commit: "e".repeat(40), wants: [{ run: "ordinary" }] })
  assert("proofs" in ordinary && ordinary.proofs[0]?.state === "ok")
  assert.deepEqual(starts, ["ordinary"])
  assert.equal(queued.get(on.id), 4)
  report(4.6)
  await Bun.sleep(2200)
  assert.deepEqual(starts, ["ordinary", "a"])
  assert.equal(queued.get(on.id), 3)
  gate.resolve()
  const results = await Promise.all(blocked)
  assert.deepEqual(results.map(r => "wait" in r), [true, true, true, false])
  assert.deepEqual(starts, ["ordinary", "a", "b", "c", "d"])
  assert(!queued.has(on.id))
  console.log("Stale then low memory, ordinary progress, FIFO after exception, timeout and incomplete reply", starts)

  const waitMs = timing.shopWaitMs
  timing.shopWaitMs = 30
  report(3)
  assert("wait" in await check("e"))
  assert(!queued.has(on.id))
  timing.shopWaitMs = waitMs

  // Three ordinary commands and two compilers fill five base slots. Both
  // polls have a spare core, but only the third compiler fits in 9.4 GB.
  const rental = save("server", { id: "rental", ssh: null, on: true,
    rented: { project: p.id, instance: "test", made: 1, state: "awake" },
    load: { ...load, at: Date.now(), cores: 7, load1: 0, totalGb: 13, freeGb: 12 } })
  starts.length = 0
  gate = Promise.withResolvers<void>()
  const held = prove(p, { on: rental, commit: "9".repeat(40), wants: [{ run: "held-1" }, { run: "held-2" }, { run: "held-3" }] })
  await Bun.sleep(20)
  assert.deepEqual(starts, ["held-1", "held-2", "held-3"])
  starts.length = 0
  const extra = ["1", "2", "3", "4"].map(label => check(label, rental))
  await Bun.sleep(20)
  assert.deepEqual(starts, ["1", "2"])
  await Bun.sleep(4300)
  assert.deepEqual(starts, ["1", "2", "3"])
  assert.equal(queued.get(rental.id), 1)
  report(5)
  const other = check("5")
  await Bun.sleep(20)
  assert.deepEqual(starts, ["1", "2", "3", "5"])
  gate.resolve()
  const receipts = await Promise.all([...extra, other])
  const finished = await held
  assert("proofs" in finished && finished.proofs.every(pr => pr.state === "ok"))
  assert.deepEqual(starts, ["1", "2", "3", "5", "4"])
  receipts.forEach((r, i) => assert("now" in r && validIchorTypecheck([r], String(i + 1).repeat(40), tree)))
  assert.equal(queued.size, 0)
  console.log("Extra slot, independent worker and final queued receipt", starts)

  // A separate retry slot skips the main workshop lock, not the memory charge.
  const worker = byAgent.run
  const attempts: string[] = []
  byAgent.run = async (server, script, env, ...rest) => {
    if (env.COVERAGE && env.CHECKOUT === "8".repeat(40)) {
      attempts.push(server.id + "/" + env.JOB)
      if (server.rented) return { ok: false, out: "", err: "disconnected" }
    }
    return worker(server, script, env, ...rest)
  }
  gate = Promise.withResolvers<void>()
  const primary = check("7")
  await Bun.sleep(20)
  const retry = check("8", rental)
  await Bun.sleep(20)
  assert.deepEqual(attempts, ["rental/light"])
  assert.equal(queued.get(on.id), 1)
  gate.resolve()
  const [first, second] = await Promise.all([primary, retry])
  assert("now" in first && validIchorTypecheck([first], "7".repeat(40), tree))
  assert("now" in second && validIchorTypecheck([second], "8".repeat(40), tree))
  assert.deepEqual(attempts, ["rental/light", "worker/light"])
  assert.equal(queued.size, 0)
  console.log("Retry shares compiler capacity", attempts)
} finally { rmSync(home, { recursive: true, force: true }) }
