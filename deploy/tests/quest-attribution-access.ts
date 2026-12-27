/** Exercise the actual snapshot, preview, field delta and reconnect boundaries in an isolated store. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-attribution-access-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, savePeople, remove, get } = await import("../../src/store.ts")
  const { connect, docsFor, view } = await import("../../src/shared.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { forOwnerApi } = await import("../../src/owner-view.ts")
  const { moves } = await import("../../src/rights.ts")
  const { search } = await import("../../src/search.ts")
  function person(id: string, owner = false): Me {
    save("user", { id, role: owner ? "owner" : "guest", name: id + " Name", email: id + "@example.invalid", at: 1 })
    return { id, owner, session: "session-" + id }
  }
  const owner = person("global", true), lead = person("lead"), member = person("member"), guest = person("guest")
  const author = person("author"), outsider = person("outsider")
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  const project = (id: string, members: string[]) => save("project", { id, name: id, members, models,
    url: "https://example.invalid/repo", branch: "main", rule: "any", servers: [], push: "ask" })
  const team = [lead.id, member.id, author.id]
  project("harbor", team)
  savePeople("harbor", team, [], [lead.id])
  project("quarry", [outsider.id])
  const first = save("message", { id: "initial", project: "harbor", from: "you", by: member.id, text: "Paint", at: 101 })
  const change = save("message", { ...first, id: "shared", by: author.id, text: "Polish", at: 301 })
  const secret = save("message", { ...first, id: "private-source", by: owner.id, ownerOnly: true, questChat: "pier",
    text: "PRIVATE_WORDS", at: 987654321 })
  const remote = save("message", { ...first, id: "remote-source", project: "quarry", by: outsider.id, text: "REMOTE_WORDS" })
  const base: Quest = { id: "pier", project: "harbor", n: 1, state: "asking", round: 1, title: "Pier", goal: "Paint",
    at: 201, by: member.id, notes: [first.id], report: { short: "Overview", text: "FULL_REPORT", suggests: [] } }
  const q = save("quest", { ...base, posting: { notes: 1, creator: lead.id },
    better: [{ text: change.text, words: change.text, at: 401, notes: [change.id] },
      { text: secret.text, words: secret.text, at: secret.at + 1, notes: [secret.id] }] } as Kept)
  const other = save("quest", { ...base, project: remote.project, id: "remote-quest", notes: [remote.id], by: outsider.id })
  const cut = save("quest", { ...base, id: "cut", n: 2, at: 501, state: "delivered", notes: undefined,
    part: { from: q.id, goal: "Trim", words: 1 } })
  const unknown = save("quest", { ...base, id: "unknown", n: 3, notes: ["missing"], by: "missing-account" })
  const only = save("quest", { ...base, id: "single", n: 4, wished: first.at })
  const hidden = /PRIVATE_WORDS|private-source|987654321|REMOTE_WORDS|remote-source|remote-quest|outsider|global@example|FULL_REPORT|"posting"/
  const requester = { role: "requester", by: member.id, at: first.at }
  const creator = { role: "creator", by: lead.id, at: q.at }
  const contributor = { role: "contributor", by: author.id, at: 401 }
  const visible = [requester, creator, contributor]
  const privateRow = { role: "contributor", by: owner.id, at: secret.at + 1 }
  function page(me: Me, since?: string) {
    const frames: string[] = []
    const socket = connect(me, text => frames.push(text), () => assert.fail("socket closed"), since)
    const initial = JSON.parse(JSON.stringify(socket.start))
    const read = (id = q.id): Quest | undefined => initial.docs.quest?.find((x: Quest) => x.id === id)
    function latest(id = q.id) {
      const frame = frames.map(s => JSON.parse(s)).reverse().find(f => f.kind === "quest" && (f.id ?? f.doc?.id ?? f.gone) === id)
      assert(frame, "missing quest update " + id)
      return frame
    }
    return { ...socket, frames, initial, read, latest }
  }
  const global = page(owner, ""), ordinary = page(member, ""), manager = page(lead), unrelated = page(guest)
  assert.deepEqual(global.read()?.attribution, [...visible, privateRow])
  assert.equal(view(owner, "quest", { ...unknown, attribution: [{ role: "creator", by: lead.id, at: unknown.at }] })?.attribution, undefined)
  assert.deepEqual(global.read(other.id)?.attribution, [{ ...requester, by: outsider.id }])
  assert.doesNotMatch(JSON.stringify(global.initial), /"posting"|FULL_REPORT/)
  assert.doesNotMatch(JSON.stringify(forOwnerApi("quest", q)), /"posting"|"attribution"/)
  assert.equal(publicQuest(q).attribution, undefined)
  assert.equal(get("quest", q.id)?.attribution, undefined)
  assert.deepEqual(unrelated.initial.docs.quest, [])
  for (const [me, client] of [[member, ordinary], [lead, manager]] as const) {
    assert.deepEqual(client.read()?.attribution, visible)
    assert.deepEqual(client.read(cut.id)?.attribution, visible)
    assert.deepEqual(client.read()?.may, moves(q, me.id, me === lead))
    assert.equal(client.read(other.id), undefined)
    assert.equal(view(me, "quest", other), undefined)
    assert.equal(client.read(unknown.id)?.attribution, undefined)
    assert.doesNotMatch(JSON.stringify(client.initial), hidden)
    assert.deepEqual(search(me, { project: q.project, text: secret.text }), [])
  }
  const ownerMark = global.mark()
  save("message", { ...first, ownerOnly: true })
  const last = ordinary.latest(only.id)
  if (last.doc) assert.equal(last.doc.attribution, undefined)
  else assert(last.drop.includes("attribution"))
  assert.equal(manager.latest(only.id).doc.wished, undefined)
  assert.doesNotMatch(JSON.stringify(manager.latest(only.id)), /"initial"/)
  assert.deepEqual(view(owner, "quest", only)?.attribution, [requester])
  remove("message", first.id)
  const ownerReturn = page(owner, ownerMark)
  assert(ownerReturn.read(only.id))
  assert.equal(ownerReturn.read(only.id)?.attribution, undefined)
  ownerReturn.off()
  save("message", first)
  assert.deepEqual(manager.latest(only.id).doc.attribution, [requester])
  const before = ordinary.mark()
  save("message", { ...change, ownerOnly: true })
  const patch = ordinary.latest()
  assert.deepEqual((patch.doc ?? patch.set).attribution, [requester, creator])
  assert.deepEqual(manager.latest().doc.attribution, [requester, creator])
  assert.deepEqual(manager.latest(cut.id).doc.attribution, [requester, creator])
  const returned = page(member, before)
  assert.deepEqual(returned.read()?.attribution, [requester, creator])
  assert.doesNotMatch(JSON.stringify(returned.initial), hidden)
  returned.off()
  save("message", change)
  assert.deepEqual(manager.latest().doc.attribution, visible)
  savePeople("harbor", [member.id, lead.id], [], [lead.id])
  assert.deepEqual(manager.latest().doc.attribution, [requester, creator])
  assert.deepEqual(view(owner, "quest", q)?.attribution, [...visible, privateRow])
  remove("user", author.id)
  const update = global.latest()
  assert.deepEqual((update.doc ?? update.set).attribution, [requester, creator, privateRow])
  const mark = ordinary.mark()
  savePeople("harbor", [lead.id], [], [lead.id])
  assert.equal(ordinary.latest().gone, q.id)
  assert.equal(view(member, "quest", q), undefined)
  assert.deepEqual(docsFor(member).quest, [])
  const revoked = page(member, mark)
  assert.deepEqual(revoked.initial.docs.quest, [])
  ordinary.frames.length = 0
  save("quest", { ...q, state: "delivered" })
  for (const client of [ordinary, unrelated, revoked]) assert.doesNotMatch(client.frames.join(""), /"attribution"|"pier"|"cut"/)
  assert.doesNotMatch(manager.frames.join(""), hidden)
  for (const client of [global, ordinary, manager, unrelated, revoked]) client.off()
  console.log("Quest attribution access passed for owner, project Owner, Member, guest and revoked sockets")
} finally {
  rmSync(home, { recursive: true, force: true })
}
