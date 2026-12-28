/** Exercise real store listeners and socket projections without a server or a database. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest } from "../../src/types.ts"
import type { Me } from "../../src/auth.ts"

const home = mkdtempSync("/tmp/ichor-arrival-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { createQuest, get, listen, save, savePeople } = await import("../../src/store.ts")
  // Register before the socket listener so a nested write could otherwise overtake creation.
  const stop = listen(c => {
    if (c.kind === "quest" && "doc" in c && c.doc.id === "nested" && c.doc.state === "posted")
      save("quest", { ...c.doc, state: "planning" })
  })
  const { connect } = await import("../../src/shared.ts")
  const { told } = await import("../../src/feed.ts")
  const { post } = await import("../../src/engine/orders.ts")
  const { questMoments } = await import("../../src/web/effects/happened.ts")
  for (const id of ["owner", "mem", "guest"]) save("user", {
    id, name: id, email: id + "@example.invalid", role: id === "owner" ? "owner" : "guest", at: 1,
  })
  const p = save("project", {
    id: "bay", name: "Bay", branch: "main", url: "https://example.invalid/bay", members: ["mem"],
    servers: [], push: "ask", rule: "any", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  type Frame = { kind: string; doc?: Quest; id?: string; set?: Partial<Quest>; created?: true; gone?: string }
  const owner = { id: "owner", owner: true, session: "test" }
  const member = { id: "mem", owner: false, session: "test" }
  function page(me: Me, since: string | null = "") {
    const frames: Frame[] = []
    const peer = connect(me, text => {
      const frame = JSON.parse(text)
      if (frame.kind === "quest") frames.push(frame)
    }, () => assert.fail("socket closed"), since)
    return { ...peer, frames, forId: (id: string) => frames.filter(f => (f.doc?.id ?? f.id ?? f.gone) === id) }
  }
  const delta = page(owner), full = page(owner, null), preview = page({ ...owner, trying: true })
  const mem = page(member), guest = page({ ...member, id: "guest" })
  const readers = [delta, full, preview, mem]
  const mark = delta.mark()
  const posted = post(p, { title: "Repair the lamp", goal: "Light the pier" }, { id: "nested", release: "test" })
  stop()
  assert.equal(delta.forId("nested")[0]?.created, true, "creation must precede a reentrant planning write")
  const planning: Quest = { ...posted, id: "direct", n: 2, state: "planning" }
  createQuest(planning)
  createQuest({ ...planning }) // repeated write of the same ID
  const history = save("quest", { ...posted, id: "history", n: 3 })
  for (const reader of readers) {
    const [first, second] = reader.forId("nested")
    assert.equal(first?.created, true)
    assert.equal(first?.doc?.state, "posted")
    assert.equal(second?.set?.state ?? second?.doc?.state, "planning")
    assert.equal(second?.created, undefined)
    assert.equal(reader.forId("direct").filter(f => f.created).length, 1)
    assert.equal(reader.forId("history")[0]?.doc?.id, history.id)
    assert.deepEqual(reader.frames.filter(f => f.created).map(f => f.doc?.id), ["nested", "direct"])
    for (const f of reader.frames) assert.ok(!("created" in (f.doc ?? f.set ?? {})))
  }
  assert.equal(guest.frames.length, 0)
  for (const reader of [delta, mem]) assert.equal(reader.forId("nested")[1]?.set?.state, "planning")
  assert.ok(!("created" in get("quest", planning.id)!))
  assert.ok(!("planHold" in mem.forId("nested")[0]!.doc!))
  const patch = JSON.parse(told("quest", planning, JSON.stringify({ ...planning, state: "posted" }), JSON.stringify(planning), true))
  assert.deepEqual(patch, { kind: "quest", id: planning.id, set: { state: "planning" }, created: true })
  const resumed = page(owner, mark), fresh = page(member)
  assert.ok("more" in resumed.start)
  for (const reader of [resumed, fresh]) {
    assert.ok(reader.start.docs.quest?.some(q => q.id === planning.id))
    assert.ok(!JSON.stringify(reader.start).includes('"created":'))
    reader.off()
  }

  savePeople(p.id, [], [])
  assert.equal(mem.forId("direct").at(-1)?.gone, "direct")
  const count = mem.frames.length
  createQuest({ ...planning, id: "private", n: 4 })
  assert.equal(mem.frames.length, count)
  savePeople(p.id, ["mem", "guest"], [])
  for (const reader of [mem, guest]) {
    assert.equal(reader.forId("private")[0]?.doc?.id, "private")
    assert.equal(reader.forId("private")[0]?.created, undefined)
    assert.equal(reader.forId("nested").at(-1)?.created, undefined)
  }
  for (const reader of [...readers, guest]) reader.off()

  const moments = (old: Quest | undefined, q: Quest, created: boolean) =>
    questMoments(old, q, [q], undefined, undefined, undefined, created)
  for (const state of ["posted", "planning", "delivered"] as const)
    assert.deepEqual(moments(undefined, { ...history, state }, false), [])
  assert.equal(moments(undefined, planning, true).filter(m => m.name === "posted").length, 1)
  assert.deepEqual(moments(planning, planning, true), [])
  assert.ok(!moments(posted, get("quest", posted.id)!, false).some(m => m.name === "posted"))
  console.log("One live arrival per authorized creation. Patches, history, reconnects and grants preserve provenance.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
