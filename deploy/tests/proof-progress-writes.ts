/** Independent command updates keep all progress without rewriting unchanged quests. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "proof-writes-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { testLanding } = await import("../../src/engine/land.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, listen, save } = await import("../../src/store.ts")
  const p = save("project", { id: "p", name: "Proof", url: "https://example.test/proof", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  save("server", { id: "own", on: true, ssh: null, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 80 } })
  const head = "a".repeat(40), tree = "b".repeat(40), nums = [1, 2, 3, 4]
  const j = { head, main: head, tree, newer: true, in: nums, there: [], later: [], subject: "", clash: new Map(), files: new Map() }
  const group = nums.map(n => {
    const id = "q" + n
    save("task", { id: "t" + n, quest: id, n: 1, title: id, brief: "", state: "done", after: [], tries: 1, commit: head,
      prove: [{ run: "first-" + n }, { run: "second-" + n }] })
    return save("quest", { id, project: p.id, n, title: id, goal: "", state: "pushing", round: 1, at: Date.now(), commit: head }) as Kept
  })
  let calls = 0
  byAgent.run = async (_, _script, env) => {
    if (!env.CMD) return { ok: true, out: `@commit-sha ${head}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
    calls++
    return { ok: true, out: `@commit ${head}\n@tree ${tree}\n@code 0\n@ms 7\n@late 0\n@size 0\n@all \n@proof-done\n`, err: "" }
  }
  for (const pass of [1, 2]) {
    const prior = new Map(group.map(q => [q.id, JSON.stringify(get("quest", q.id))]))
    const partial = new Set<string>()
    let writes = 0, duplicates = 0
    const stop = listen(change => {
      if (change.kind !== "quest" || !("doc" in change)) return
      const { id, proofs } = change.doc
      if (proofs?.filter(pr => pr.state === "ok").length === 1) partial.add(id)
      const saved = JSON.stringify(change.doc)
      if (prior.get(id) === saved) duplicates++
      prior.set(id, saved)
      writes++
    })
    assert(await testLanding(p, group.map(q => get("quest", q.id) as Kept), j, () => true))
    stop()
    console.log({ pass, writes, duplicates, partial: partial.size, calls })
    assert.equal(duplicates, 0, "unchanged members were saved again")
    if (pass === 1) assert.equal(partial.size, nums.length, "each member kept its first completed command before the second")
    assert.equal(calls, 8, "the second pass reuses all eight receipts")
    for (const q of group) {
      const current = get("quest", q.id) as Kept
      assert.deepEqual(current.tested, { commit: head, base: head, tree, with: nums })
      assert.deepEqual(current.proofs?.map(pr => pr.state), ["ok", "ok"])
      assert(current.proofs?.every(pr => pr.now?.out && pr.now.commit === head))
    }
  }
} finally { rmSync(home, { recursive: true, force: true }) }
