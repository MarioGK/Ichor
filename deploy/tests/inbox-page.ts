import assert from "node:assert/strict"
import { createElement, type ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { Message, Question, User } from "../../src/types.ts"
import { InboxView, replyToGod } from "../../src/web/game/inbox.tsx"
import { getQuestionDraft, setQuestionDraft } from "../../src/web/game/question.tsx"
import { attach, onClose, onGot, onHello } from "../../src/web/outbox.ts"
import { clock } from "../../src/web/ui.tsx"
import { NOW, project, quests } from "../made-up.ts"

const me: User = { id: "inbox-owner", name: "Owner", role: "owner", email: "", at: NOW }
const other = { ...project, id: "river", name: "River" }
const question: Question = {
  id: "choose", at: NOW - 720000, n: 1, who: "task", task: 2, thread: "private", server: "home",
  kind: "asked", about: "other", state: "open",
  parts: [{ text: "Which edition should we print for the school?", choices: ["Pocket", "Large print"] }],
}
const quest = { ...quests[0]!, id: "books", n: 54, project: project.id, title: "Print books", questions: [question] }
const message: Message = {
  id: "delivery", project: other.id, from: "god", asks: true, at: NOW - 60000,
  text: "When should we deliver?\n\nThe school closes early on Friday.",
  answers: ["Monday morning", "Tuesday afternoon", "Wednesday evening", "Thursday at noon"],
}
function need(id: string, at: number): Need {
  return { key: id, url: "/#inbox/" + id, kind: "question", title: "Short", body: "Clipped", answers: [], at }
}
const agent = { ...need(question.id, question.at), quest: quest.id, question: question.id }
const god: Need = { ...need(message.id, message.at), message: message.id, answers: [{ label: "Short", do: "say" }] }
type Props = ComponentProps<typeof InboxView>
const live: Props["live"] = {
  me, state: "open", wrong: "", project: [project, other], message: [message], quest: [quest],
}

function draw(over: Partial<Props> = {}) {
  const html = renderToStaticMarkup(createElement(InboxView, {
    live, needs: [god, agent], now: NOW, outbox: [], answer: () => true, reply: replyToGod, ...over,
  }))
  const clean = html.replace(/src="data:image\/svg\+xml[^"]*"/g, "")
  assert.doesNotMatch(clean, /https?:\/\/|t3:\/\/|t3\s*code|\b(thread|judge)\b/i)
  return html
}
const entries = (html: string) => [...html.matchAll(/data-entry="([^"]+)"/g)].map(m => m[1])
const full = draw()
assert.deepEqual(entries(full), ["choose", "delivery"])
for (const words of [
  "Every question that waits for your answer.", "The builder of task 2 asks", project.name,
  "Quest #54: Print books", "#w/lantern/quest/books", question.parts[0]!.text,
  clock(question.at) + " · 12 min", "The God of River asks", "#w/river/chat/delivery",
  "When should we deliver?", "The school closes early on Friday.", clock(message.at) + " · 1 min",
]) assert.ok(full.includes(words), words)
const buttons = [...full.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(m => m[1]!)
for (const choice of [...question.parts[0]!.choices, ...message.answers!]) {
  assert.ok(buttons.some(b => b.includes(choice)), choice)
}
assert.equal(full.match(/<textarea/g)?.length, 2)
const focused = draw({ focus: message.id })
assert.deepEqual(entries(focused), ["delivery", "choose"])
assert.match(focused, /data-entry="delivery" data-focused="true"/)
const gone = draw({ focus: "closed" })
assert.ok(gone.includes("That question is already answered."))
assert.deepEqual(entries(gone), entries(full))
const empty = draw({ needs: [] })
assert.ok(empty.includes("ib-empty") && empty.includes("Nothing waits for you."))
assert.ok(empty.includes("When an agent or a God asks something, it stands here."))
for (const role of ["guest", "member"] as const) {
  assert.equal(draw({ live: { ...live, me: { ...me, role } } }), "")
}
setQuestionDraft("god:" + message.id, "Keep my answer")
const offline = draw({ live: { ...live, state: "closed" } })
assert.ok(offline.includes("Answers wait for the connection.") && offline.includes("Keep my answer"))
assert.equal(getQuestionDraft("god:" + message.id), "Keep my answer")
assert.deepEqual(entries(offline), entries(full))
setQuestionDraft("god:" + message.id, "")

const pending = { id: "queued", person: me.id, chat: other.id, target: { project: other.id },
  text: "Monday", re: { message: message.id, who: "The God of River", text: message.text }, at: NOW }
assert.match(draw({ needs: [god], outbox: [pending] }), /Sending your answer/)
const refused = draw({ needs: [god], outbox: [{ ...pending, wrong: "Try a shorter answer." }] })
assert.ok(refused.includes("Try a shorter answer."))
assert.doesNotMatch(refused, /<textarea[^>]*disabled/)

const many = Array.from({ length: 40 }, (_, i) => ({ ...message, id: "m" + i, at: message.at + i }))
const crowded = draw({ needs: many.map(m => ({ ...need(m.id, m.at), message: m.id })),
  live: { ...live, message: many }, focus: "m39" })
assert.equal(entries(crowded).length, 30)
assert.equal(entries(crowded)[0], "m39")
assert.ok(crowded.includes("Show 10 more"))
function one(q: Question) {
  return draw({ needs: [agent], live: { ...live, quest: [{ ...quest, questions: [q] }] } })
}
const parts = one({ ...question, parts: [...question.parts, { text: "How many copies?", choices: [] }] })
assert.ok(parts.includes("How many copies?") && parts.includes("Answer for part 2") && parts.includes("Pocket"))
const secret = one({ ...question, about: "keys" })
assert.doesNotMatch(secret, /<textarea|<input/)
assert.ok(secret.includes("Open settings"))

// Observe the ordinary outbox at the socket boundary, without opening a socket.
const sent: object[] = []
attach(payload => { sent.push(payload); return true }, () => {})
onHello(me.id)
try {
  assert.equal(replyToGod(me.id, message, "The God of River", "Thursday at noon"), true)
  assert.equal(sent.length, 1)
  const wire = sent[0] as { id: string }
  assert.ok(wire.id)
  assert.deepEqual(wire, { id: wire.id, order: "say", project: other.id,
    text: "Thursday at noon", re: { message: message.id } })
  onGot(wire.id)
} finally {
  onClose()
}
console.log("Inbox page and God reply passed")
