import assert from "node:assert/strict"
import { createElement, type ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { entry, inboxProjects, selectInbox } from "../../src/web/game/inbox-projects.ts"
import { InboxView, replyToGod, saveInboxProject } from "../../src/web/game/inbox.tsx"
import { NOW, project, quests } from "../made-up.ts"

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
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw Error("Blocked") } })
  saveInboxProject(me.id, river.id)
  assert.equal(entries(draw()).length, 4)
} finally {
  if (original) Object.defineProperty(globalThis, "localStorage", original)
  else Reflect.deleteProperty(globalThis, "localStorage")
}
console.log("Inbox project counts, combined filters, access, preferences and notification targets passed")
