/** Exercise the actual per-socket projections, including the marks used by returning pages. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Happened, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-decision-view-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = "1"

try {
  const { save, savePeople, get } = await import("../../src/store.ts")
  const { connect, docsFor, view } = await import("../../src/shared.ts")
  const { deleteQuest } = await import("../../src/engine/delete.ts")
  const { deletedQuests } = await import("../../src/deleted-quests.ts")
  const { forOwnerApi } = await import("../../src/owner-view.ts")
  const account = (id: string, name: string, owner = false) => {
    save("user", { id, name, email: id + "@example.invalid", role: owner ? "owner" : "guest", at: 1 })
    return { id, owner, session: "session-" + id }
  }
  const global = account("root", "Mira", true), local = account("local", "Sasha"), member = account("peer", "Robin")
  const outsider = account("away", "Pat"), guest = account("guest", "Lee")
  const model = "a/b:medium"
  for (const id of ["bay", "hill"]) save("project", {
    id, name: id, url: "https://example.invalid/" + id, branch: "main", servers: [], rule: "any", push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  savePeople("hill", [outsider.id], [])
  savePeople("bay", [local.id, member.id], [])
  savePeople("bay", [local.id, member.id], [], [local.id])
  // Supply the same historical snapshots even on revisions before the decision writer existed.
  const actors = [
    { name: "Mira", role: "global" },
    { name: "Sasha", role: "project" },
    { name: "Robin", role: "member" },
  ] as const
  assert.equal(new Set(actors.map(a => a.role)).size, 3)
  function event(at: number, what: Happened["what"], index: number, action: NonNullable<Happened["decision"]>["action"]) {
    const actor = { ...actors[index]!, id: "PRIVATE-account", email: "PRIVATE@example.invalid" }
    return { at, what, who: "PRIVATE-who", why: "PRIVATE-context", planId: "PRIVATE-plan", noVerdictFor: "PRIVATE-key",
      decision: { actor, action, confirmation: "PRIVATE-confirm", note: "PRIVATE-note" } } as Happened
  }
  const legacy: Happened = { at: 1, what: "go", who: "peer" }
  save("message", { id: "hidden", project: "bay", by: global.id, ownerOnly: true, from: "you", text: "PRIVATE-context", at: 1 })
  const unsafe = event(9, "decision", 0, "pause")
  unsafe.decision!.actor.name = "PRIVATE@example.invalid"
  const privateBuilds = { mainRefresh: [{ joined: "PRIVATE-joined" }], releaseBuilds: { commit: "PRIVATE-build" } }
  const q = save("quest", { ...privateBuilds, id: "launch", n: 1, project: "bay", title: "Launch", goal: "Prepare", by: "peer",
    notes: ["hidden"], state: "stopped", round: 1, at: 1, closed: true, events: [legacy, event(2, "go", 0, "go"),
      event(3, "decision", 1, "push"), event(4, "asks", 0, "go"), event(5, "answered", 0, "approveMissingVerdict"),
      event(6, "decision", 0, "approveMissingVerdict"), event(7, "added", 0, "change"), unsafe] })
  const open = (me: typeof global, since = "") => {
    const frames: string[] = []
    const socket = connect(me, text => frames.push(text), () => assert.fail("socket closed"), since)
    return { me, frames, ...socket }
  }
  const pages = [global, local, member, outsider, guest].map(me => open(me))
  const check = (events: Quest["events"], owner: boolean, updated: boolean) => {
    assert(events)
    assert.deepEqual(events[0], legacy)
    const visible = events.filter(e => e.decision)
    assert.deepEqual(visible.map(e => e.at), [2, 3, ...(owner ? [5, 6, 7] : []), ...(updated ? [8] : [])])
    assert.deepEqual(visible[0]?.decision, { actor: actors[0], action: "go" })
    assert.deepEqual(visible[1], { at: 3, what: "decision", decision: { actor: actors[1], action: "push" } })
    if (updated) assert.deepEqual(visible.at(-1)?.decision, { actor: actors[2], action: "pause" })
    assert.doesNotMatch(JSON.stringify(visible.map(e => e.decision)), /PRIVATE|@/)
    if (!owner) {
      assert.doesNotMatch(JSON.stringify(events), /PRIVATE|@|approveMissingVerdict|answered|asks/)
      assert(!events.some(e => e.what === "decision" && !e.decision))
    }
  }
  const marks = pages.map(p => p.mark())
  for (const p of pages) {
    const initial = p.start.docs.quest?.[0] as Quest | undefined
    assert.doesNotMatch(JSON.stringify(p.start.docs.quest ?? []), /PRIVATE-(?:build|joined)/)
    if (p.me === guest || p.me === outsider) assert.equal(initial, undefined)
    else check(initial?.events, p.me.owner, false)
  }
  check(forOwnerApi("quest", q).events, true, false)
  assert.doesNotMatch(JSON.stringify(forOwnerApi("quest", q)), /PRIVATE-(?:build|joined)/)
  assert.equal(q.events?.[1]?.decision?.actor.id, "PRIVATE-account")
  const next = save("quest", { ...q, events: [...q.events!, event(8, "paused", 2, "pause")] })
  for (const [i, p] of pages.entries()) {
    const returning = open(p.me, marks[i])
    assert("more" in returning.start)
    const delta = returning.start.docs.quest?.[0] as Quest | undefined
    const frame = p.frames.map(s => JSON.parse(s)).find(f => f.kind === "quest")
    if (p.me === guest || p.me === outsider) {
      assert.equal(frame, undefined)
      assert.equal(delta, undefined)
    } else {
      const events = (frame.doc ?? frame.set).events
      check(events, p.me.owner, true)
      assert.deepEqual(events, delta?.events)
      assert.deepEqual(events, view(p.me, "quest", next)?.events)
    }
    returning.off()
  }
  save("user", { ...get("user", local.id)!, name: "Renamed" })
  savePeople("bay", [member.id], [], [])
  assert(pages[1]!.frames.some(s => JSON.parse(s).gone === q.id))
  const revoked = open(local, marks[1])
  assert(!("more" in revoked.start))
  assert.deepEqual(revoked.start.docs.quest, [])
  check(docsFor(member).quest[0]?.events, false, true)
  const before = pages[2]!.mark()
  assert.equal(deleteQuest("bay", q.id, global.id).ok, true)
  assert.deepEqual(deletedQuests().get(q.id), { project: "bay", n: 1 })
  assert.equal(get("quest", q.id), undefined)
  assert(pages[2]!.frames.some(s => JSON.parse(s).gone === q.id))
  const back = open(member, before)
  // A reconnect reports removed documents explicitly. It omits unchanged lists.
  assert("more" in back.start && back.start.more)
  assert.equal(back.start.docs.quest, undefined)
  assert.deepEqual(back.start.gone.filter(item => item.kind === "quest"), [{ kind: "quest", id: q.id }])
  for (const p of [...pages, revoked, back]) {
    assert.deepEqual(docsFor(p.me).quest, [])
    p.off()
  }
  console.log("Quest decision visibility: snapshots, live updates, reconnect, revocation and deletion passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
