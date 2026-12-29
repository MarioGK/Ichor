/** A receipt is a response to an interrupted command. Every other result needs a new run. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildReceiptMatches, readBuildReceipt, sameWorker } from "../../src/build-receipt.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "build-receipt-"))
const done = join(home, "ichor/proofs/done")
try {
  Object.assign(process.env, { HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
  for (const key of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[key]
  const { interruptedBuild } = await import("../../src/engine/build-attempt.ts")
  const { readJoin } = await import("../../src/together.ts")
  const checkout = "a".repeat(40), tree = "b".repeat(40), main = "c".repeat(40)
  const started = Date.now() - 10_000, id = "shop"
  const server: Server = { id, on: true, ssh: null, rented: { instance: "rental", made: started - 3000, state: "awake", project: "x" } }
  const attempt = { commits: "1 " + checkout, join: `@main ${main}\n@head ${checkout} ${tree}\n@in 1`, server: id }
  const j = readJoin(attempt.join)!
  const q = { n: 1, state: "judging", project: "x", commit: checkout, trying: attempt, proofs: [{ state: "runs" }],
    events: [{ what: "step", step: "test", server: id, at: started }, { what: "waits", cause: "room", at: started + 1 },
      { what: "on", at: started + 2 }, { what: "step", step: "test", server: id, at: started + 3 }] } as Kept
  assert.deepEqual(interruptedBuild(q, j, server), { server: id, instance: "rental", started })
  for (const edit of [{ trying: undefined }, { trying: { ...attempt, commits: "1 " + main } },
      { trying: { ...attempt, server: "other" } }, { commit: main }, { state: "paused" }, { reviewTask: 3 },
      { events: [] }, { proofs: [] }, { events: [...q.events!, { what: "paused", at: started + 4 }] },
      { wait: { owner: true } }, { mainProofRetry: { commit: checkout, run: "again" } }]) {
    assert.equal(interruptedBuild({ ...q, ...edit } as Kept, j, server), undefined)
  }
  for (const edit of [{ head: main }, { tree: main }, { main: checkout }])
    assert.equal(interruptedBuild(q, { ...j, ...edit }, server), undefined)
  assert.equal(interruptedBuild(q, j, { ...server, rented: { ...server.rented!, made: started + 3 } }), undefined)
  assert(sameWorker(server, server))
  for (const edit of [{ id: "different" }, { on: false }, { ssh: "other" }, { only: "gods" as const },
      { rented: undefined }, { rented: { ...server.rented!, instance: "new" } }])
    assert.equal(sameWorker(server, { ...server, ...edit }), false)
  console.log("Checked the live worker, attempt, join, commit, main, previous starts, pauses and owner waits.")

  mkdirSync(done, { recursive: true })
  const key = "literal-" + "d".repeat(64), file = join(done, key)
  const spec = { key, checkout, tree, role: "now" as const, fileManifest: [] }
  const read = (script = readBuildReceipt, same = true) => {
    const child = Bun.spawnSync(["bash", "-c", script], { env: { HOME: home, PATH: process.env.PATH!,
      READ_PROOF: key, ROLE: "now", SAME_ATTEMPT: same ? "1" : "0", BASE: file } })
    assert.equal(child.exitCode, 0, child.stderr.toString())
    return child.stdout.toString()
  }
  const raw = `@prov 3\n@commit ${checkout}\n@tree ${tree}\n@code 1\n@late 0\n@ms 1500\n@size 3\n@all YWJj\n@proof-done\n`
  writeFileSync(file + ".lock", "")
  writeFileSync(file + ".e1", raw)
  const got = read()
  assert(buildReceiptMatches(got, spec, started), got)
  assert.equal(read(readBuildReceipt, false), "")
  assert(!buildReceiptMatches(got, spec))
  assert(!buildReceiptMatches(got, spec, Date.now() - 1000))
  for (const changed of [got.replace(key, "e".repeat(64)), got.replace(checkout, main), got.replace(tree, main),
      got.replace("@prov 3", "@prov 2"), got.replace("@code 1", "@code 0"), got.replace("@late 0", "@late 1"),
      got.replace("@ms 1500", "@ms 40000"), got.replace("@all YWJj", "@all ????"), got.replace("@size 3", "@size 4"),
      got.replace("@proof-done", ""), got + "@proof-done\n", got.replace("@tree", "@code 0\n@tree")])
    assert(!buildReceiptMatches(changed, spec, started), changed)

  // A saved cutoff is a finished answer only for the same attempt and the same limit. It is never a pass.
  const timed = raw.replace("@code 1\n@late 0", "@code \n@late 1"), capped = { ...spec, bounded: true, limitSec: 480 }
  const limited = (same = true, limit = "480") => {
    const child = Bun.spawnSync(["bash", "-c", readBuildReceipt], { env: { HOME: home, PATH: process.env.PATH!,
      READ_PROOF: key, ROLE: "now", SAME_ATTEMPT: same ? "1" : "0", READ_LIMIT: limit } })
    assert.equal(child.exitCode, 0, child.stderr.toString())
    return child.stdout.toString()
  }
  writeFileSync(file + ".480", timed)
  const cut = limited()
  assert(buildReceiptMatches(cut, capped, started), cut)
  assert.equal(limited(false), "")
  assert.equal(limited(true, "600"), "")
  assert.equal(limited(true, "../x"), "")
  for (const [changed, want, since] of [[cut, spec, started], [cut, { ...capped, limitSec: 600 }, started], [cut, { ...capped, role: "before" as const }, started],
      [cut, capped, undefined], [cut, capped, Date.now() - 1000], [cut.replace("@late 1", "@late 0"), capped, started],
      [cut.replace("@code ", "@code 0"), capped, started], [cut.replace(tree, main), capped, started]] as const)
    assert(!buildReceiptMatches(changed, want, since), changed)
  rmSync(file + ".480")

  const held = 'exec 9<"$BASE.lock"; flock -n 9\n'
  assert.equal(read(held + readBuildReceipt.replace("-w 18", "-w 0.1")), "@running " + key + "\n")
  assert.equal(read(held + "(sleep 0.2; flock -u 9) &\n" + readBuildReceipt), got)
  writeFileSync(file + ".e1.new", "partial")
  assert.equal(read(), "")
  rmSync(file + ".e1.new")
  utimesSync(file + ".e1", 1, 1)
  assert.equal(read(), "")
  rmSync(file + ".e1")
  writeFileSync(file + ".e0", raw.replace("@code 1", "@code 0"))
  assert(buildReceiptMatches(read(), spec))
  symlinkSync(file + ".e0", file + ".e1")
  rmSync(file + ".e0")
  assert.equal(read(), "")
  console.log("Verified real flock contention and teardown. Torn, stale, mismatched and expired receipts earned no credit.")
} finally { rmSync(home, { recursive: true, force: true }) }
