import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Message, Quest, Run } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const levels = ["critical", "high", "normal", "low"] as const
const titles = ["Restore checkout", "Repair invoices", "Translate navigation", "Polish banners"]

// Only the local TerraScale fixture survives between the two processes.
if (!process.env.PRIORITY_PHASE) {
  const ts = fakeTs()
  const root = mkdtempSync("/tmp/ichor-god-priority-")
  try {
    for (const phase of ["write", "reload"]) {
      const home = join(root, phase)
      const child = Bun.spawn([process.execPath, import.meta.path], {
        env: { ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_DEV: "1", PRIORITY_PHASE: phase, PATH: process.env.PATH },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(await child.exited, 0, phase)
    }
  } finally {
    await ts.close()
    rmSync(root, { recursive: true, force: true })
  }
} else {
  const { all, get, save, openStore, settled, listen, savePeople } = await import("../../src/store.ts")
  await openStore()
  const { apply, buildTurn, wish } = await import("../../src/god.ts")
  const { ownerWish } = await import("../owner-fixture.ts")
  const { ended } = await import("../../src/hear.ts")
  const { WAIT_PLACE } = await import("../../src/status.ts")
  const { setOwnerTodo, todosDue } = await import("../../src/todos.ts")
  const run: Run = { server: "local", thread: "test", link: "", model: "a/b", started: Date.now() }
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  const project = { id: "alpha", name: "Alpha", branch: "main", url: "https://example.invalid/a", servers: [], models, push: "ask", rule: "any" } as const
  const p = get("project", project.id) ?? save("project", { ...project, servers: [] })
  const current = (id: string) => get("quest", id)!
  const steer = (m: Message, quest: number, priority: unknown, priorityReason: unknown) => ({
    notes: [{ id: m.id, became: "steer", quest }],
    steer: [{ quest, do: "priority", priority, priorityReason }],
    reply: "Priority changed.",
  })
  function verify() {
    for (const [i, level] of levels.entries()) {
      const created = all("quest").find(q => q.title === titles[i])!
      assert.equal(created.priority, level)
      assert.equal(created.priorityReason, "Creation " + level)
      assert.equal(created.first, undefined)
      const waiting = current("waiting-" + i)
      assert.equal(waiting.priority, level)
      assert.equal(waiting.priorityReason, "Waiting " + level)
      assert.equal(waiting.why, WAIT_PLACE)
      assert.equal(waiting.state, "working")
      assert.equal(waiting.words, undefined)
    }
    assert.equal(current("legacy").priority, undefined)
    assert.equal(current("legacy").priorityReason, undefined)
    assert.equal(current("legacy").first?.at, 1)
    assert.equal(current("foreign").priority, undefined)
  }

  if (process.env.PRIORITY_PHASE === "write") {
    const other = save("project", { ...p, id: "beta", name: "Beta" })
    const seed = (id: string, n: number, project = p.id) => save("quest", {
      id, n, project, at: 1, state: "working", round: 1, title: id, goal: id, why: WAIT_PLACE,
      ...(id === "legacy" && { first: { at: 1, with: [] } }),
    })
    seed("legacy", 1)
    const foreign = seed("foreign", 2, other.id)
    const waiting = levels.map((_, i) => seed("waiting-" + i, i + 3))
    for (const [i, priority] of levels.entries()) {
      const title = titles[i]!
      const m = ownerWish(p, { text: title })
      const seen: Quest[] = []
      const off = listen(c => { if (c.kind === "quest" && "doc" in c && c.doc.title === title) seen.push(c.doc) })
      const answer = { notes: [{ id: m.id, became: "quest" }],
        quests: [{ title, goal: title, notes: [m.id], priority, priorityReason: "Creation " + priority }] }
      apply(p, [m], answer, run)
      off()
      assert.equal(seen[0]?.state, "posted")
      assert.equal(seen[0]?.priority, priority, "the initial record already has the decision")
      apply(p, [m], answer, run)
      assert.equal(all("quest").filter(q => q.title === title).length, 1)
    }

    async function change(q: Quest, level: string, why: string, wakes: boolean) {
      const m = ownerWish(p, { text: `Set quest ${q.n} to ${level}` })
      // Arm only after wish() has emitted its own wake.
      const tick = ended(2_000).then(() => true)
      const answer = steer(m, q.n, level, why)
      apply(p, [m], answer, run)
      assert.equal(await Promise.race([tick, Bun.sleep(wakes ? 600 : 100).then(() => false)]), wakes, why)
      assert.equal(current(q.id).priority, level)
      assert.equal(current(q.id).priorityReason, why)
      return () => apply(p, [m], answer, run)
    }
    const reset = waiting[2]!
    await change(reset, "normal", "No urgency", false)
    const replay = await change(reset, "critical", "Incident", true)
    await change(reset, "low", "Resolved", true)
    await change(reset, "low", "Updated reason", false)
    await change(reset, "low", "Updated reason", false)
    for (const [i, level] of levels.entries()) await change(waiting[i]!, level, "Waiting " + level, true)
    replay()
    verify()

    const prompt = buildTurn(p, [ownerWish(p, { text: "Explain the queue" })], "", { on: false, skills: [] }, undefined)
    for (const part of ["urgency", "importance", "owner instructions", '"do":"priority"', "priority normal]", "priority high — Waiting high"]) {
      assert(prompt.message.includes(part), part)
    }
    const q = waiting[1]!
    const before = current(q.id)
    for (const [level, reason] of [["urgent", "Deadline"], [["high"], "Deadline"], ["low", " "], ["normal", undefined],
      ["critical", 123], ["low", "x".repeat(161)], ["critical", "line\nbreak"], ["low", "sk-live-abcdefghijklmnopqrst"]]) {
      const m = ownerWish(p, { text: "Change the priority" })
      apply(p, [m], steer(m, q.n, level, reason), run)
      assert.equal(current(q.id), before)
    }
    const invalid = ownerWish(p, { text: "Index catalogs" })
    apply(p, [invalid], { notes: [{ id: invalid.id, became: "quest" }],
      quests: [{ title: invalid.text, goal: invalid.text, notes: [invalid.id], priority: "high" }] }, run)
    const fallback = all("quest").find(x => x.title === invalid.text)!
    assert.equal(fallback.priority, undefined)
    assert.equal(fallback.first, undefined)
    const wrong = ownerWish(p, { text: "Change priority", re: { from: "god", quest: q.id, text: q.title } })
    apply(p, [wrong], steer(wrong, foreign.n, "critical", "Foreign"), run)
    assert.equal(current(q.id), before, "no reply fallback to a different quest")
    for (const id of ["guest", "member"]) save("user", { id, name: id, role: "guest", at: 1, email: id + "@example.invalid" })
    savePeople(p.id, ["member"], [])
    const text = "Set priority"
    for (const m of [wish(p, { text, by: "guest" }), wish(p, { text, by: "member" }), wish(p, { text, by: other.id, hops: 1 }),
      wish(p, { text, habit: "routine" }), wish(p, { text, by: "owner" }), ownerWish(other, { text })]) {
      const answer = steer(m, q.n, "critical", "Unauthorized")
      apply(p, [m], { ...answer, steer: [...answer.steer, { quest: q.n, do: "first" }] }, run)
      assert.equal(current(q.id), before)
    }
    const now = Date.now()
    const item = setOwnerTodo({ project: p.id, text: "Archive receipts" }, now)
    const wake = todosDue(now + 1).find(m => m.todo?.id === item.id)!
    apply(p, [wake], { notes: [{ id: wake.id, became: "quest" }],
      quests: [{ title: item.text, goal: item.text, notes: [wake.id], first: true, priority: "critical", priorityReason: "Pickup" }] },
      { ...run, started: now + 2 })
    const picked = all("quest").find(x => x.title === item.text)!
    assert.equal(picked.priority, undefined)
    assert.equal(picked.priorityReason, undefined)
    assert.equal(picked.first, undefined)
    verify()
    await settled()
    console.log("Creation, waiting changes, wake timing, replay, invalid input and owner boundaries passed.")
  } else {
    verify()
    const old = all("message").find(m => m.text === "Set quest 5 to critical")!
    apply(p, [old], steer(old, 5, "critical", "Incident"), run)
    verify()
    console.log("Fresh process reloaded all four creation and steering decisions and the legacy quest.")
  }
  process.exit(0)
}
