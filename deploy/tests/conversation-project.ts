import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Quest, Run } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

// Separate processes so replay cannot use the writer's store or privacy caches.
const phase = process.argv[2]
if (!phase) {
  for (const order of ["east", "west"]) {
    const home = mkdtempSync("/tmp/ichor-conversation-")
    const ts = fakeTs()
    try {
      for (const step of ["write", "replay"]) {
        const child = Bun.spawn([process.execPath, import.meta.path, step, order], {
          env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" },
          stdout: "inherit", stderr: "inherit",
        })
        assert.equal(await child.exited, 0, step + " with " + order + " first")
      }
    } finally {
      await ts.close()
      rmSync(home, { recursive: true, force: true })
    }
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
const { all, get, save, savePeople, openStore, settled } = await import("../../src/store.ts")
const { applyStep } = await import("../../src/god/apply.ts")
const { fallbackAbout, settleNotes, wish } = await import("../../src/god/notes.ts")
const { buildTurn, formatNotes } = await import("../../src/god/prompt.ts")
const { say, resolveCites, resolveReply, view } = await import("../../src/shared.ts")
await openStore()
const owner = { id: "owner", owner: true, session: "" }
const guest = { id: "reader", owner: false, session: "" }
const run: Run = { started: 500, server: "local", thread: "test", model: "m", link: "" }
const steer = (m: Message, quest = 1) => ({
  notes: [{ id: m.id, became: "steer", quest }],
  steer: [{ note: m.id, do: "add", quest, text: m.text }], reply: "Updated.",
})
const east = "violet", west = "copper"
if (phase === "write") {
  save("user", { id: owner.id, name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
  save("user", { id: guest.id, name: "Reader", email: "reader@example.invalid", role: "guest", at: 1 })
  const p = save("project", { id: "east", name: "East", branch: "main", url: "", rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
  const other = save("project", { ...p, id: "west", name: "West" })
  const a: Quest = { id: east, n: 1, project: p.id, title: "Lantern", goal: "Light the room", at: 1, round: 1, state: "working" }
  const b: Quest = { ...a, id: west, project: other.id, title: "SECRET-WEST", goal: "SECRET-GOAL", notes: ["addition"] }
  for (const q of process.argv[3] === p.id ? [a, b] : [b, a]) save("quest", q)
  for (const q of [a, b]) {
    await say(owner, { id: "lookup-" + q.id, project: q.project, text: "Status Q1?", media: [] })
    const text = get("message", "status-lookup-" + q.id)!.text
    assert.equal(resolveReply(owner, { message: "status-lookup-" + q.id }, q.project)?.quest, q.id)
    assert(text.includes(q.title) && !text.includes(q === a ? b.title : a.title))
  }
  const duplicate = save("quest", { ...a, id: "duplicate", title: "Ambiguous" })
  const ambiguous = wish(p, { by: owner.id, text: "Improve Q1" })
  applyStep(p, [ambiguous], steer(ambiguous), run, false)
  assert.equal(get("message", ambiguous.id)?.note, "open")
  assert.equal(get("quest", east)?.better, undefined)
  save("quest", { ...duplicate, n: 8 })
  const shared = savePeople(p.id, [guest.id], [])!
  const secret = save("message", { id: "hidden", project: p.id, at: 10, from: "god", ownerOnly: true, text: "SECRET-OWNER" })
  const foreign = save("message", { ...secret, id: "remote", project: other.id, ownerOnly: false, text: b.goal, quest: west })
  for (const ref of [{ message: secret.id }, { message: foreign.id }, { quest: west }]) {
    assert.throws(() => resolveReply(guest, ref, p.id))
    await assert.rejects(resolveCites(guest, [{ ...ref, text: "SECRET" }], p.id))
  }
  await assert.rejects(say(owner, { project: p.id, media: [], text: "wrong", re: { quest: west } }))
  assert.equal(view(guest, "quest", b), undefined)
  const re = resolveReply(guest, { quest: east }, p.id)!
  const cites = await resolveCites(owner, [{ quest: east, text: a.goal }], p.id)
  assert.equal(cites?.[0]?.quest, east)
  for (const [i, bad] of [
    { re: { ...re, quest: west } }, { re: { ...re, project: other.id } },
    { re: { ...re, quest: "vanished" } }, { re: { ...re, message: secret.id } },
    { re: { from: "god" as const, message: secret.id, text: secret.text } },
    { cites: [{ ...cites![0]!, quest: west, text: b.goal }] }, { about: west },
  ].entries()) {
    const m = wish(shared, { id: "forged-" + i, by: guest.id, text: "Improve Q1", ...bad })
    assert(!formatNotes(shared, [m]).join("").includes("SECRET"))
    assert.equal(applyStep(shared, [m], steer(m), run, false).left.length, 1)
    applyStep(shared, [m], { notes: [{ id: m.id, became: "quest" }], quests: [{ title: "Wrong", goal: m.text, notes: [m.id] }] }, run, false)
    assert.equal(get("message", m.id)?.note, "open")
  }
  const addition = wish(shared, { id: "addition", by: owner.id, about: east, text: "Make the switch larger" })
  settleNotes(shared)
  assert.equal(get("message", addition.id)?.note, "open")
  assert(fallbackAbout(shared, addition))
  assert.equal(get("message", addition.id)?.quest, east)
  const local = wish(shared, { id: "reply", by: guest.id, re, text: "Make it warmer" })
  const context = buildTurn(shared, [local], "", { on: false, skills: [] }, undefined).message
  for (const marker of [b.title, b.goal, secret.text]) assert(!context.includes(marker))
  assert(context.includes(a.title))
  applyStep(shared, [local], { ...steer(local), steer: [{ note: foreign.id, quest: 1, do: "add" }] }, run, false)
  applyStep(shared, [local], steer(local, 99), run, false)
  applyStep(shared, [local], steer(local), { ...run, turn: { notes: [local.id], started: 500, reads: 1, saveRetries: 0,
    done: { quests: [{ n: 1, questId: west, title: b.title, notes: [local.id] }] }, refused: [] } }, false)
  assert.equal(get("message", local.id)?.note, "open")
  applyStep(shared, [local], steer(local, 0), run, false)
  assert.equal(get("message", local.id)?.quest, east)
  assert.equal(get("quest", east)?.better?.length, 2)
  save("quest", { ...get("quest", east)!, state: "delivered", ended: 400, campaign: { id: "light", name: "Lighting", order: 1 } })
  const follow = wish(shared, { id: "follow", by: owner.id, cites, text: "Add a night light" })
  const { turn } = applyStep(shared, [follow], steer(follow, 0), run, false)
  const made = get("quest", get("message", follow.id)!.quest!)!
  assert.equal(made.project, p.id)
  assert.equal(made.campaign?.id, "light")
  assert.match(made.goal, /Builds on quest 1/)
  assert.equal(turn.done.steers?.[0]?.resultId, made.id)
  save("project", { ...shared, god: { ...run, turn } })
  console.log(process.argv[3], "first — local status, member reply, citation, private sources, stale IDs and linked follow-up")
} else {
  const p = get("project", "east")!
  const m = get("message", "follow")!
  const result = m.quest
  assert(result && result !== east && result !== west)
  // Simulate the durable action reaching storage before the note closure.
  const open = save("message", { ...m, note: "open", quest: undefined, became: undefined })
  applyStep(p, [open], steer(open, 0), run, false)
  assert.equal(get("message", m.id)?.quest, result)
  for (const r of [p.god!, run]) applyStep(p, [m], steer(m, 0), r, false)
  assert.equal(get("message", m.id)?.quest, result)
  assert.deepEqual(all("quest").filter(q => q.notes?.includes(m.id)).map(q => q.id), [result])
  assert.equal(all("message").filter(x => x.id.startsWith("reply-follow-")).length, 1)
  assert.equal(all("quest").length, 4)
  assert.equal(get("quest", west)?.better, undefined)
  assert.equal(get("quest", west)?.campaign, undefined)
  console.log("Reopened store — one follow-up and one reply, foreign Q1 unchanged")
}
await settled()
process.exit(0)
