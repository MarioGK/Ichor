import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { createElement, type ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { getQuestionDraft, questionDraftKey, setQuestionDraft } from "../../src/web/game/question.tsx"
import { useLiveStore } from "../../src/web/live.ts"
import { NOW, project, quests } from "../made-up.ts"

assert.ok(existsSync(new URL("../../src/web/game/inbox-projects.ts", import.meta.url)),
  "Inbox project filtering is missing")
assert.ok(existsSync(new URL("../../src/web/game/inbox-project-picker.tsx", import.meta.url)),
  "Inbox project picker is missing")
const { entry, inboxProjects, selectInbox } = await import("../../src/web/game/inbox-projects.ts")
const { InboxView, reconcileInboxProject, replyToGod, saveInboxProject } = await import("../../src/web/game/inbox.tsx")

const me: User = { id: "owner", role: "owner", at: NOW, name: "Owner", email: "" }
const river = { ...project, id: "river", name: "River" }
const quiet = { ...project, id: "quiet", name: "Quiet" }
const archived = { ...project, id: "old", name: "Archived project", archived: NOW }
const quest: Quest = { ...quests[0]!, id: "books", project: project.id, state: "stuck",
  help: { state: "asked", n: 1, reasons: [], total: 1, question: "Which edition?" } }
const message: Message = { id: "delivery", project: river.id, from: "god", asks: true, at: NOW, text: "When?" }
type Props = ComponentProps<typeof InboxView>
const live: Props["live"] = { me, state: "open", wrong: "", project: [project, river, quiet, archived],
  quest: [quest], message: [message] }
function need(key: string, fields: Partial<Need> = {}): Need {
  return { key, at: NOW, kind: "money", title: key, body: key, url: "/#inbox/" + key, answers: [], ...fields }
}
const help = need("help", { kind: "stuck", quest: quest.id })
const god = need("ask:delivery", { kind: "question", message: message.id })
const decision = need("decision", { project: project.id })
const needs = [decision, god, help, need("global"), need("private", { project: "gone" }), need("old", { project: archived.id })]
const queue = inboxProjects(live, needs)
assert.deepEqual(queue.options, [
  { id: "", name: "All projects", count: 4 },
  { id: project.id, name: project.name, count: 2 },
  { id: river.id, name: river.name, count: 1 },
  { id: quiet.id, name: quiet.name, count: 0 },
])
const question = (n: Need) => n === help || n.kind === "question"
const scoped = selectInbox(queue, project.id, "questions", question)
assert.deepEqual([scoped.questions, scoped.decisions, scoped.visible], [1, 1, [help]])
assert.deepEqual(selectInbox(queue, project.id, "decisions", question).visible, [decision])
assert.deepEqual(selectInbox(queue, "", "decisions", question).visible.map(entry), ["decision", "global"])
for (const focus of [god.key, message.id]) {
  const link = selectInbox(queue, project.id, "decisions", question, focus, true)
  assert.deepEqual([link.project, link.selected, link.visible[0]], ["", "all", god])
  assert.deepEqual(selectInbox(queue, project.id, "decisions", question, focus).visible, [decision])
}
assert.equal(selectInbox(queue, project.id, "questions", question, "private", true).project, project.id)
const revoked = { ...live, project: [project, quiet] }
const reduced = inboxProjects(revoked, needs)
assert.equal(selectInbox(reduced, river.id, "all", question).project, "")
assert.deepEqual(reduced.options.map(o => o.count), [3, 2, 0])

const member: User = { ...me, id: "co", role: "member" }
const owned = { ...river, projectOwner: true }
const empty = { ...quiet, projectOwner: true }
const shared = { ...project, projectOwner: false, name: "Membership only" }
const release: Quest = { ...quest, id: "release", project: river.id, state: "push?", may: ["push"], help: undefined }
const ready = need("publish", { kind: "ready", project: river.id, quest: release.id })
const ask = { ...god, project: river.id }
const hidden = { ...message, id: "hidden", project: shared.id, text: "Other workspace question" }
const secret = { ...message, id: "secret", ownerOnly: true, text: "Private approval" }
const mixed: Props["live"] = { ...live, me: member,
  project: [shared, owned, empty, { ...archived, projectOwner: true }],
  quest: [release], message: [message, hidden, secret] }
const pending = [ask, ready, ...needs, { ...ask, message: hidden.id, project: shared.id },
  { ...ask, message: secret.id }, { ...ask, project: empty.id }, { ...ready, project: empty.id },
  { ...decision, project: owned.id }]
const ownedQueue = inboxProjects(mixed, pending)
assert.deepEqual(ownedQueue.options, [
  { id: "", name: "All projects", count: 2 },
  { id: owned.id, name: owned.name, count: 2 },
  { id: empty.id, name: empty.name, count: 0 },
])
assert.deepEqual(ownedQueue.eligible, [ask, ready])
assert.deepEqual(selectInbox(ownedQueue, owned.id, "decisions", question).visible, [ready])
for (const q of [{ ...release, may: undefined }, { ...release, may: [] }, { ...release, state: "working" as const }]) {
  assert.deepEqual(inboxProjects({ ...mixed, quest: [q] }, pending).eligible, [ask])
}
const asking: Quest = { ...release, state: "working", may: [], questions: [{
  id: "edition", state: "open", n: 1, at: NOW, thread: "", server: "", who: "task", task: 1,
  kind: "asked", about: "other", parts: [{ text: "Which edition?", choices: [] }],
}] }
const agent = need("agent", { kind: "question", project: owned.id, quest: asking.id, question: "edition" })
assert.deepEqual(inboxProjects({ ...mixed, quest: [asking] }, [agent]).eligible, [agent])
for (const q of [{ ...asking, may: undefined }, { ...asking, questions: [] }, { ...asking, project: empty.id }]) {
  const stale = inboxProjects({ ...mixed, quest: [q] }, [agent])
  assert.deepEqual(stale.eligible, [])
  assert.equal(selectInbox(stale, empty.id, "all", question, agent.question, true).target, undefined)
}
const demoted = { ...mixed, project: [shared, river, empty] }
const lost = inboxProjects(demoted, pending)
assert.deepEqual(lost.options.map(o => [o.id, o.count]), [["", 0], [empty.id, 0]])
for (const focus of [message.id, ask.key, ready.key]) {
  const stale = selectInbox(lost, owned.id, "questions", question, focus, true)
  assert.deepEqual([stale.target, stale.project, stale.visible], [undefined, "", []])
}
const lastLost = { ...mixed, project: [shared, river, quiet] }

function draw(over: Partial<Props> = {}) {
  return renderToStaticMarkup(createElement(InboxView, {
    live, needs, now: NOW, outbox: [], answer: () => true, reply: replyToGod, ...over,
  }))
}
const entries = (html: string) => [...html.matchAll(/data-entry="([^"]+)"/g)].map(m => m[1])
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
const saved = new Map<string, string>()
try {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  } })
  saveInboxProject(me.id, project.id)
  assert.deepEqual([...saved.values()], [project.id])
  const html = draw()
  assert.deepEqual(entries(html), ["help", "decision"])
  assert.match(html, /ib-filters/)
  assert.doesNotMatch(html, /data-entry="help"[^>]*data-decision/)
  assert.equal(entries(draw({ focus: god.key }))[0], message.id)
  assert.deepEqual(entries(draw()), ["help", "decision"])
  assert.equal(entries(draw({ live: { ...live, me: { ...me, id: "other" } } })).length, 4)
  for (const role of ["guest", "member"] as const) {
    assert.equal(draw({ live: { ...live, me: { ...me, role } } }), "")
  }
  saveInboxProject(me.id, quiet.id)
  assert.match(draw(), /Nothing waits in this project/)
  saveInboxProject(me.id, river.id)
  assert.deepEqual(entries(draw({ live: { ...live, state: "closed" } })), [message.id])
  assert.deepEqual(entries(draw({ live: revoked, focus: message.id })), ["help", "decision", "global"])
  saveInboxProject(me.id, "unknown")
  assert.equal(entries(draw()).length, 4)
  saveInboxProject(me.id, "")
  assert.equal(saved.size, 0)
  assert.match(draw({ needs: [] }), /Nothing waits for you/)
  const before = useLiveStore.getState()
  const draft = "god:" + message.id
  const mine = questionDraftKey(draft, member.id)
  const theirs = questionDraftKey(draft, me.id)
  try {
    saveInboxProject(me.id, quiet.id)
    saveInboxProject(member.id, owned.id)
    setQuestionDraft(mine, "My unsent reply")
    setQuestionDraft(theirs, "Another person's reply")
    const snap = { ...before.snap, ...mixed, seen: true }
    useLiveStore.setState({ ...snap, snap, projectById: new Map(mixed.project.map(p => [p.id, p])) })
    const markup = draw({ live: mixed, needs: pending, focus: hidden.id })
    assert.deepEqual(entries(markup), [message.id, ready.key])
    assert.match(markup, /My unsent reply/)
    assert.doesNotMatch(markup, /Membership only|Other workspace question|Private approval|Archived project|Another person/)
    const offline = draw({ live: { ...demoted, state: "closed" }, needs: pending, focus: message.id })
    assert.deepEqual(entries(offline), [])
    assert.doesNotMatch(offline, /River|My unsent reply/)
    assert.equal(reconcileInboxProject(member.id, owned.id, lost.projects, false), owned.id)
    assert.equal(saved.get("inbox-project:" + member.id), owned.id)
    assert.equal(reconcileInboxProject(member.id, owned.id, ownedQueue.projects, true), owned.id)
    assert.equal(reconcileInboxProject(member.id, owned.id, lost.projects, true), "")
    assert.equal(saved.has("inbox-project:" + member.id), false)
    assert.equal(saved.get("inbox-project:" + me.id), quiet.id)
    assert.equal(draw({ live: lastLost, needs: pending, focus: message.id }), "")
    assert.equal(getQuestionDraft(mine), "My unsent reply")
    assert.equal(getQuestionDraft(theirs), "Another person's reply")
  } finally {
    useLiveStore.setState(before)
    setQuestionDraft(mine, "")
    setQuestionDraft(theirs, "")
  }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw Error("Blocked") } })
  saveInboxProject(me.id, river.id)
  assert.equal(entries(draw()).length, 4)
} finally {
  if (original) Object.defineProperty(globalThis, "localStorage", original)
  else Reflect.deleteProperty(globalThis, "localStorage")
}
console.log("Inbox project counts, combined filters, access, preferences and notification targets passed")
