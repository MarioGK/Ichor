import assert from "node:assert/strict"
import { removePerson, setProjectRole } from "../../src/access.ts"
import { member, seen } from "../../src/member.ts"
import { openNeeds } from "../../src/needs.ts"
import { all, db, save } from "../../src/store.ts"
import type { Docs, Quest, User } from "../../src/types.ts"
import { answerImpact } from "../../src/web/game/inbox-impact.ts"
import { inboxProjects } from "../../src/web/game/inbox-projects.ts"
import { NOW, project } from "../made-up.ts"

assert.equal(db, undefined, "Use only the in-memory fixture store")
const owner = save("user", { id: "owner", name: "Owner", role: "owner", email: "", at: NOW })
const admin = { id: owner.id, owner: true, session: "fixture" }
function participant(id: string): User {
  return { ...save("user", { id, name: id, role: "guest", email: "", at: NOW }), role: "member" }
}
const sam = participant("Sam"), pat = participant("Pat")
const harbor = save("project", { ...project, id: "harbor", name: "Harbor", members: [sam.id, pat.id] })
setProjectRole(admin, harbor.id, sam.id, "owner", 0)

function seed(id: string) {
  const leader = { thread: "private-thread-" + id, server: "fixture", model: "fixture", started: NOW, link: "" }
  const source = save("quest", {
    id: id + "-1", project: id, n: 1, at: NOW, round: 1, title: id + " edition", goal: "Publish",
    state: "planning", leader, questions: [{ id: id + "-ask", n: 1, who: "leader", thread: leader.thread,
      server: leader.server, at: NOW, parts: [{ text: "Which edition?", choices: [] }],
      about: "other", kind: "asked", state: "open" }],
    events: [{ what: "asks", at: NOW }],
  })
  const held = (n: number) => save("quest", {
    id: id + "-" + n, project: id, n, at: NOW, round: 1, title: id + " volume " + n, goal: "Build on quest 1",
    state: "planning", behind: [1], behindOwner: [1], wait: { key: "behind:1:o1", cause: "quest", n: 1, at: NOW },
    events: [{ what: "waits", at: NOW, cause: "quest" }],
  })
  return [source, held(2), held(3)]
}
const visible = seed(harbor.id)
save("message", { id: "direct", project: harbor.id, from: "god", to: pat.id, asks: true, at: NOW, text: "Which colour?" })

function view(me: User) {
  const scope = me.role === "owner" ? undefined : seen(me)
  function rows<K extends "project" | "quest" | "message">(kind: K): Docs[K][] {
    return all(kind).flatMap(doc => {
      const row = scope ? member(scope, kind, doc) : doc
      return row ? [row as Docs[K]] : []
    })
  }
  const projects = rows("project"), quests = rows("quest"), messages = rows("message")
  const needs = openNeeds({ projects, quests, messages, users: all("user"), member: scope?.me.id })
  const queue = inboxProjects({ me, project: projects, quest: quests, message: messages }, needs)
  const impacts = queue.eligible.map(need => ({
    key: need.key, ...details(answerImpact(need, queue, [])),
  }))
  return { queue, needs, quests, impacts }
}
function details(quests: Quest[]) {
  return { count: quests.length, list: quests.map(({ id, title }) => ({ id, title })) }
}
const before = view(sam)
const card = before.queue.eligible[0]!
assert.deepEqual(before.impacts, [{ key: "harbor-1:question:harbor-ask", ...details(visible) }])
assert.deepEqual(view(owner).impacts, before.impacts)
assert.deepEqual(view(pat).needs.map(n => n.message), ["direct"])
assert.deepEqual(view(pat).impacts, [])
assert.doesNotMatch(JSON.stringify(view(pat).quests), /answerEligible|harbor-ask/)

save("project", { ...project, id: "quarry", name: "Quarry" })
const hidden = seed("quarry")
const expanded = view(sam)
assert.deepEqual(expanded.impacts, before.impacts)
assert.deepEqual(expanded.queue.options, before.queue.options)
assert.doesNotMatch(JSON.stringify(expanded.quests), /quarry|private-thread|behindOwner|behind:1:o1/i)
const global = view(owner)
assert.equal(global.impacts.length, 2)
for (const group of [visible, hidden]) {
  const need = global.queue.eligible.find(n => n.quest === group[0]!.id)!
  assert.deepEqual(details(answerImpact(need, global.queue, [])), details(group))
  if (group === hidden) assert.deepEqual(answerImpact(need, expanded.queue, []), [])
}
console.log("Colliding Q1–Q3 in two projects", JSON.stringify({ global: global.impacts, scoped: expanded.impacts }))

const held = { ...visible[2]!, planHold: "private-blocker-reason" }
save("quest", held)
const blocked = view(sam)
assert.deepEqual(blocked.impacts, [{ key: card.key, ...details(visible.slice(0, 2)) }])
assert.doesNotMatch(JSON.stringify(blocked.quests), /planHold|private-blocker-reason|behindOwner|behind:1:o1|private-thread/)
console.log("Private hold", JSON.stringify(blocked.impacts))
save("quest", visible[2]!)

function revoked(label: string, remaining: number) {
  const current = view(sam)
  assert.equal(current.quests.length, remaining)
  assert.doesNotMatch(JSON.stringify(current.quests), /answerEligible|harbor-ask/)
  assert.deepEqual(current.impacts, [])
  assert.deepEqual(answerImpact(card, current.queue, []), [])
  console.log(label, JSON.stringify(current.impacts))
}
save("project", { ...harbor, archived: NOW })
revoked("Archived", 0)
assert.deepEqual(view(owner).impacts, global.impacts.filter(i => i.key.startsWith("quarry-")))
save("project", harbor)
assert.deepEqual(view(sam).impacts, before.impacts)
setProjectRole(admin, harbor.id, sam.id, "member", 1)
revoked("Demoted", 3)
setProjectRole(admin, harbor.id, sam.id, "owner", 2)
assert.deepEqual(view(sam).impacts, before.impacts)
removePerson(admin, harbor.id, sam.id, 3)
revoked("Removed", 0)
