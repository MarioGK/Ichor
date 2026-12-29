/** Delivery wakes a stuck quest after admission has already run in the same tick. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-prerequisite-wake-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { engine, tick, haltEngine, drainEngine } = await import("../../src/quests.ts")
  const { all, get, remove, save } = await import("../../src/store.ts")
  const { deliver } = await import("../../src/engine/land.ts")
  const { admitLine } = await import("../../src/engine/line.ts")
  const { stuckTick } = await import("../../src/stuck.ts")
  const { spyOn } = await import("bun:test")
  const hear = await import("../../src/hear.ts")
  const { ended } = hear
  // Stop the infinite loop after one real wait, before it dispatches any work.
  const oneRound = async () => {
    const boundary = Error("Next admission")
    const stop = spyOn(hear, "ended").mockImplementation(async (...args) => {
      await ended(...args)
      throw boundary
    })
    try { await assert.rejects(engine(), e => e === boundary) }
    finally { stop.mockRestore() }
  }
  const { byAgent } = await import("../../src/servers.ts")
  const { writeQuest } = await import("../../src/engine/record.ts")
  const at = Date.now() - 62_400_000
  const p = save("project", { id: "p", name: "Fixture", url: "", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  save("server", { id: "worker", ssh: "worker.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 24, diskGb: 100 } })
  let commands = 0
  byAgent.run = async () => { commands++; throw Error("Unexpected worker command") }
  const saved = (n: number) => get("quest", "q" + n) as Kept
  const put = (n: number, extra: Partial<Kept>) => save("quest", {
    id: "q" + n, n, project: p.id, title: "Fixture", goal: "Finish work", at, round: 1, state: "asking", ...extra,
  } as Kept) as Kept
  const finish = (n: number) => {
    const going = save("quest", { ...saved(n), state: "going", pushed: Date.now() - 60_000 })
    const done = deliver(p, going)!
    save("quest", { ...done, closed: true, cleaned: true, cleanup: { at: Date.now(), tries: 1, left: [] } })
  }
  const delays: number[] = []
  const quiet = async () => {
    const timer = ended(1_500).then(() => "woken")
    for (let i = 0; i < 100; i++) writeQuest(saved(112), { why: "Same wait" })
    assert.equal(await Promise.race([timer, Bun.sleep(100).then(() => "quiet")]), "quiet")
  }
  for (const { groups, decision } of [{ groups: [[102], [111]] }, { groups: [[111], [102]] },
    { groups: [[102, 111]] }, { groups: [[102, 111]], decision: true }]) {
    put(102, {})
    put(111, {})
    const source = put(112, { state: "stuck", after: [102, 111], behind: [102, 111], began: at + 176_495, starts: 2,
      clock: { from: at + 3_600_418, again: 1 }, replanned: "Earlier plan",
      ...(decision && { questions: [{ id: "question", n: 1, who: "leader" as const, thread: "thread", server: "worker",
        at, state: "open" as const, about: "live" as const, kind: "asked" as const, parts: [{ text: "Release?", choices: [] }] }] }),
      help: { state: "waiting", after: 102, afterId: "q102", n: 2, total: 2, reasons: [] },
      events: [{ what: "stuck", at: at + 7_201_221, cause: "plans", why: "Not done in time for the second time." }] })
    const kept = save("task", { id: "sibling", quest: source.id, n: 1, state: "done", title: "Done", brief: "Keep", tries: 1,
      after: [], commit: "a".repeat(40) } as KeptTask)
    const part = save("task", { id: "part", quest: source.id, n: 3, role: "builder", state: "stuck", title: "Finish",
      brief: "Keep", tries: 2, after: [], why: "Not done in time." } as KeptTask)
    const left = new Set([102, 111])
    for (const group of groups) {
      const timer = ended(1_500)
      for (const n of group) { finish(n); left.delete(n) }
      const started = performance.now()
      await timer
      assert(performance.now() - started < 750, "Delivery waited for the polling timer")
      if (left.size || decision) tick()
      if (left.size) {
        assert.deepEqual(saved(112).behind, [...left])
        assert.equal(saved(112).state, "stuck")
        assert.equal(saved(112).help?.afterId, "q102")
        assert.deepEqual(get("task", part.id), part)
        await quiet()
        save("quest", JSON.parse(JSON.stringify(saved(112))))
        continue
      }
      if (decision) {
        const held = saved(112)
        assert.equal(held.state, "stuck")
        assert.deepEqual(held.behind, [])
        assert.equal(held.questions?.[0]?.state, "open")
        await quiet()
        assert.deepEqual(get("task", part.id), part)
        console.log("Both delivered. An open owner decision stayed protected. Status updates stayed quiet.")
        break
      }
      const round = oneRound()
      assert.equal(saved(112).state, "working")
      assert.equal(saved(112).resuming, true)
      const resumed = performance.now()
      await round
      const elapsed = Math.round(performance.now() - resumed)
      delays.push(elapsed)
      admitLine()
      const current = saved(112)
      assert.equal(current.resuming, undefined)
      assert.equal(current.behind, undefined)
      assert.equal(current.starts, 3)
      assert.equal(current.events?.filter(e => e.what === "resumed").length, 1)
      assert.deepEqual(get("task", kept.id), kept)
      assert.equal(get("task", part.id)?.state, "waiting")
      stuckTick(source)
      assert.equal(saved(112), current)
      await quiet()
      console.log("delivery order", JSON.stringify(groups), "resumptions 1, resume to next admission wait (ms)", elapsed)
    }
    await drainEngine()
    for (const t of all("task")) remove("task", t.id)
    for (const q of all("quest")) remove("quest", q.id)
    for (const m of all("message")) remove("message", m.id)
  }
  haltEngine()
  assert.equal(commands, 0)
  assert(delays.every(elapsed => elapsed < 750), "A synchronous resumption lost its wake and waited for polling")
} finally {
  rmSync(home, { recursive: true, force: true })
}
