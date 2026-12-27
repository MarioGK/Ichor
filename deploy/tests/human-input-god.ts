import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, RunTold } from "../../src/types.ts"

const dir = mkdtempSync("/tmp/ichor-human-input-god-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = "1"

try {
  const { save, savePeople } = await import("../../src/store.ts")
  const { buildTurn } = await import("../../src/god/prompt.ts")
  const { shortHash } = await import("../../src/god/shared.ts")
  const { GOD_RULES, FIX, DECIDE } = await import("../../src/prompts.ts")
  const { setOwnerTodo, todosDue } = await import("../../src/todos.ts")
  const folder = { on: false, skills: [] }
  const now = Date.now()
  save("user", { id: "owner", name: "Owner", role: "owner", email: "o@example.invalid", at: 1 })
  save("user", { id: "member", name: "Member", role: "guest", email: "m@example.invalid", at: 2 })

  function fixture(name: string) {
    const id = name.toLowerCase()
    save("project", { id, name, url: `https://example.invalid/${id}`, branch: "main", rule: "any",
      servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
    const p = savePeople(id, ["member"], [])!
    const q = save("quest", { id: id + "-export", project: id, n: 1, title: "Export reports",
      goal: "Export monthly reports", state: "push?", round: 1, at: 1 })
    const stuck = save("quest", { id: id + "-repair", project: id, n: 2, title: "Repair import",
      goal: "Restore imports", state: "stuck", round: 1, at: 2, help: { state: "looking", n: 1, total: 0, reasons: [] } })
    const prior = { project: id, from: "you", by: "owner", note: "done", ownerOnly: true } as const
    save("message", { ...prior, id: id + "-decision", at: 3, text: `PRIVATE_${id} Use CSV for monthly exports only.` })
    save("message", { ...prior, id: id + "-other", at: 4, text: "Use JSON for imports only." })
    save("message", { ...prior, id: id + "-chat", at: 5, questChat: q.id, text: `CHAT_${id} Keep the header row.` })
    const item = setOwnerTodo({ project: id, text: `TODO_${id} Restore the exporter` }, now)
    const pickup = todosDue(now + 1).find(m => m.todo?.id === item.id)!
    assert.ok(pickup)
    const wake = save("message", { id: `wake-${stuck.id}-1`, project: id, from: "you", text: "", at: now,
      note: "open", wake: { quest: stuck.id, n: 1 } })
    return { p, q, stuck, pickup, wake }
  }

  assert.match(GOD_RULES, /prior|previous|past|reuse|already answered/i)
  assert.match(GOD_RULES, /scope|same (?:decision|request|issue|case)/i)
  assert.match(GOD_RULES, /routine|technical|root cause/i)
  assert.match(GOD_RULES, /one (?:focused |specific |clear )?question|ask (?:only )?one|one focused|single focused/i)

  // Populate both workspaces before either project gets a turn.
  const projects = [fixture("Ichor"), fixture("Bryta")]
  for (const { p, q, stuck, pickup, wake } of projects) {
    const other = projects.find(x => x.p.id !== p.id)!.p.id
    const note: Message = { id: p.id + "-note", project: p.id, from: "you", by: "owner", ownerOnly: true,
      at: now + 2, note: "open", text: "Monthly export failed with a timeout. Fix the cause and retry." }
    function turn(m: Message, told?: RunTold, carry?: Parameters<typeof buildTurn>[5]) {
      const result = buildTurn(p, [m], "", folder, told, carry)
      assert.doesNotMatch(result.message, new RegExp(`(PRIVATE|CHAT|TODO)_${other}`))
      assert.doesNotMatch(result.message, /if unsure, ask|blocked or unsure|ask if ambiguous/i)
      return result
    }

    function conversation(m: Message) {
      const first = turn(m)
      assert.ok(first.full)
      const stale = { ...first.told, rules: "obsolete" }
      const updated = turn({ ...m, id: m.id + "-again" }, stale)
      assert.equal(updated.full, false)
      for (const t of [first, updated]) {
        assert.equal(t.told.rules, shortHash(GOD_RULES))
        assert.equal(t.message.split(GOD_RULES).length, 2)
      }
      const next = turn({ ...m, id: m.id + "-next" }, updated.told)
      assert.equal(next.full, false)
      assert.equal(next.told.rules, updated.told.rules)
      assert.ok(!next.message.includes(GOD_RULES))
      assert.match(next.message, /Same rules/)
      return { first, updated, next, stale }
    }

    const owner = conversation(note)
    assert.ok(owner.first.message.includes(note.text))
    assert.ok(owner.first.message.includes(`PRIVATE_${p.id} Use CSV for monthly exports only.`))
    assert.match(owner.first.message, /Use JSON for imports only/)
    assert.doesNotMatch(owner.first.message, /CHAT_/)
    assert.doesNotMatch(owner.next.message, /PRIVATE_/)
    for (const t of [owner.first, owner.next]) {
      assert.ok(t.message.includes(DECIDE))
      assert.match(t.message, /ready to update the repository.*push\|stop/)
    }
    const retry = turn(note, owner.next.told, { toolAsks: 1, refused: [{ path: "guide", error: "wrong path" }], fixableSave: true })
    assert.match(retry.message, /wrong path/)
    assert.match(retry.message, /Fix only what was not saved/)
    assert.match(retry.message, /Only if human input is still required.*asks:true/)

    const chat = { ...note, questChat: q.id, text: "Discuss weekly exports. We have no weekly format decision yet." }
    const discussion = conversation(chat)
    assert.ok(discussion.first.message.includes(`CHAT_${p.id}`))
    for (const t of [discussion.first, discussion.updated, discussion.next]) {
      assert.match(t.message, /Selected quest 1/)
      assert.match(t.message, /answer-only/)
      assert.match(t.message, /Only an explicit request in the current open note/)
      assert.match(t.message, /one focused question.*only if a missing owner decision or fact/)
      assert.doesNotMatch(t.message, /PRIVATE_|TODO_|Repair import/)
      assert.ok(!t.message.includes(DECIDE))
    }
    const member = { ...note, by: "member", ownerOnly: false, text: "Push quest 1." }
    assert.throws(() => turn({ ...member, questChat: q.id }), /Invalid quest chat/)
    const shared = conversation(member)
    for (const t of [shared.first, shared.updated, shared.next]) {
      assert.doesNotMatch(t.message, /PRIVATE_|CHAT_|TODO_/)
      assert.match(t.message, /only the owner decides/)
      assert.ok(!t.message.includes(DECIDE))
    }

    const work = turn(pickup)
    assert.ok(work.message.includes(`TODO_${p.id}`))
    assert.match(work.message, /Match an existing quest first/)
    assert.match(work.message, /If blocked, keep the to-do open/)
    assert.match(work.message, /only if the owner must supply a missing fact, decision or approval/)
    assert.match(work.message, /only the owner decides/)

    const recovery = turn(wake, undefined, { toolAsks: 1, readContents: "UNRELATED_FOLDER" })
    assert.equal(recovery.told.recoveryOnly, true)
    assert.ok(recovery.message.includes(FIX))
    assert.match(recovery.message, /read 00-start.md first/)
    assert.match(recovery.message, /only the fix JSON/)
    assert.doesNotMatch(recovery.message, /PRIVATE_|CHAT_|TODO_|UNRELATED_FOLDER|asks:true|Export reports/)
    assert.ok(!recovery.message.includes(GOD_RULES))
    assert.ok(turn(note, recovery.told).full)
    save("quest", { ...stuck, help: { ...stuck.help!, mustAsk: true } })
    const interrupted = turn(wake, owner.stale)
    assert.match(interrupted.message, /Only "ask" is allowed/)
    assert.deepEqual(interrupted.told, owner.stale)
    assert.ok(turn(note, interrupted.told).message.includes(GOD_RULES))
    console.log(p.name, "God rules, deltas, scoped context, approvals, private chat, pickups and recovery passed")
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
