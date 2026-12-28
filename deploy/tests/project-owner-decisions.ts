import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { needsYou, openNeeds } from "../../src/needs.ts"
import type { Message, Project, Quest, Question, User } from "../../src/types.ts"
import { activeAnswer, beginAnswer, endAnswer } from "../../src/web/answer-session.ts"
import { counts } from "../../src/web/counts.ts"
import { buildChatStream } from "../../src/web/game/chat/stream.tsx"
import { InboxView, replyToGod } from "../../src/web/game/inbox.tsx"
import { useLiveStore } from "../../src/web/live.ts"
import { canSee, parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { NOW, project, quests } from "../made-up.ts"

const me: User = { id: "co", name: "Sam", email: "", at: NOW, role: "member" }
const guest: User = { ...me, role: "guest" }
const globalOwner: User = { ...me, id: "global", role: "owner" }
const owned: Project = { ...project, id: "owned", projectOwner: true, fresh: [], live: "https://example.org" }
const other: Project = { ...owned, id: "other", projectOwner: false }
const revoked = { ...owned, projectOwner: false }
const question: Question = {
  id: "delete", at: NOW, n: 1, who: "task", task: 1, thread: "", server: "",
  state: "open", kind: "asked", about: "delete",
  parts: [{ text: "Remove the old copy?", choices: ["Remove copy", "Keep copy"] }],
}
const q: Quest = { ...quests.find(item => item.state === "working")!, id: "q", project: owned.id, state: "working", events: [], behind: [], behindStopped: [],
  may: ["push", "change", "say"], questions: [question], wants: undefined, help: undefined }
const ready: Quest = { ...q, id: "release", state: "push?", questions: [] }
const pending: Message = { id: "pending", at: NOW, from: "god", project: owned.id,
  text: "Approve spending?", asks: true, answers: ["Approve purchase", "Decline purchase"] }
const incoming = { ...pending, id: "incoming", text: "Publish now?", at: NOW + 1 }
const direct = { ...pending, id: "direct", project: other.id, to: me.id }
const input = {
  member: me.id, projects: [owned, other], users: [me, globalOwner], tasks: [],
  quests: [q, ready, { ...q, project: other.id, id: "unrelated" }, { ...ready, project: other.id, id: "blocked" }],
  messages: [pending, { ...pending, id: "private", ownerOnly: true }, { ...pending, id: "not-mine", to: "someone" },
    { ...pending, id: "unrelated", project: other.id }, direct],
}
const needs = openNeeds(input)
assert.ok(needs.some(n => n.question === question.id), "Scoped pending sensitive question is missing")
assert.equal(needsYou(q), true)
assert.equal(needs.length, 4)
assert.equal(openNeeds({ ...input, quests: [{ ...ready, may: [] }], messages: [] }).length, 0)
assert.equal(openNeeds({ ...input, projects: [{ ...owned, archived: NOW }], messages: [pending] }).length, 0)
const directUrl = needs.find(n => n.message === direct.id)?.url
assert.equal(directUrl, "/#w/other/chat/direct")
const directRoute = parseRoute(directUrl.slice(1))
assert.equal(directRoute.quest, direct.id)
assert.equal(resolveRouteName(directRoute, false, { project: true }, true), "workspace-chat")
assert.equal(resolveRouteName(directRoute, false, { project: false }, true), "home")
assert.equal(resolveRouteName(directRoute, true, { project: true }), "home")
assert.equal(needs.find(n => n.message === "pending")?.url, "/#inbox/pending")
const { canAnswerQuest, hasInbox, inboxNeeds, openGodQuestion, questionVersion } = await import("../../src/web/decisions.ts")
const { getQuestionDraft, setQuestionDraft, questionDraftKey } = await import("../../src/web/game/question.tsx")
const all = { ...input, messages: [...input.messages, incoming] }
const scope = counts({ ...all, owner: false }).forProject(owned.id)
assert.equal(scope.needsYou, 4)
assert.equal(inboxNeeds(me, all.projects, openNeeds(all)).length, 4)
assert.deepEqual(openNeeds({ ...all, projects: [revoked, other] }).map(n => n.message), ["direct"])
assert.equal(hasInbox(me, [revoked, other]), false)
assert.equal(canSee("inbox", false, true), false)
assert.equal(canSee("folder", false, true, true), false)
assert.equal(canSee("inbox", true, false, true), false)
const route = parseRoute("#inbox/pending")
assert.equal(resolveRouteName(route, false, { project: false, scopedInbox: hasInbox(me, all.projects) }, true), "inbox-entry")
assert.equal(resolveRouteName(route, false, { project: false, scopedInbox: false }, true), "home")
assert.ok(scope.needs.some(n => n.quest === q.id && n.question === question.id && n.title.includes(question.parts[0]!.text)))
assert.ok(scope.needs.some(n => n.message === incoming.id))
const settled: Message = { id: "accepted", project: owned.id, at: NOW + 2, from: "you",
  by: "former-owner", text: "Decline purchase", projectAnswerTo: pending.id, re: { message: pending.id, from: "god", text: pending.text } }
const messages = [...all.messages, settled]
for (const member of [me.id, undefined]) {
  const remaining = openNeeds({ ...all, messages, member })
  assert.ok(!remaining.some(n => n.message === pending.id))
  assert.ok(remaining.some(n => n.message === incoming.id))
}
const chat = buildChatStream({ ...all, messages, meId: me.id, mine: undefined, focus: pending.id })
assert.ok(chat.stream.some(row => row.kind === "msg" && row.message.id === incoming.id && row.needsAnswer))
assert.ok(!chat.stream.some(row => row.kind === "msg" && row.message.id === pending.id && row.needsAnswer))
assert.equal(openGodQuestion(me, [owned], all.users, messages, pending), false)
assert.equal(openGodQuestion(me, [owned], all.users, messages, incoming), true)
assert.equal(openGodQuestion(me, [revoked], all.users, messages, incoming), false)
assert.equal(openGodQuestion(me, [other], all.users, messages, direct), true)
assert.equal(openGodQuestion(globalOwner, [other], all.users, messages, direct), false)
assert.equal(openGodQuestion(guest, [other], all.users, messages, direct), false)
assert.equal(canAnswerQuest(guest, owned, q, question.id), false)
assert.notEqual(questionVersion(incoming), questionVersion({ ...incoming, answers: ["Different"] }))
assert.equal(canAnswerQuest(me, owned, q, question.id), true)
assert.equal(canAnswerQuest(me, revoked, q, question.id), false)
assert.equal(canAnswerQuest(me, owned, { ...q, questions: [] }, question.id), false)
assert.equal(canAnswerQuest(me, other, q, question.id), false)
const key = questionDraftKey(question.id, me.id)
setQuestionDraft(key, "Keep my draft")
assert.equal(getQuestionDraft(questionDraftKey(question.id, globalOwner.id)), "")
const update = (place: Project) => {
  const project = [place, other]
  const snap = { ...useLiveStore.getState().snap, project, me, seen: true, state: "open" as const,
    quest: all.quests, message: all.messages, user: all.users }
  useLiveStore.setState({ ...snap, snap, projectById: new Map(project.map(p => [p.id, p])) })
}
update(owned)
const render = () => renderToStaticMarkup(createElement(InboxView, {
  live: useLiveStore.getState().snap, needs: openNeeds(all), now: NOW, outbox: [], answer: () => false, reply: replyToGod,
}))
const markup = render()
for (const word of ["Remove copy", "Keep my draft", "Approve purchase", "Publish now?", 'data-move="push"']) assert.ok(markup.includes(word), word)
assert.doesNotMatch(markup, /Reject quest|data-move="stop"|data-entry="(private|direct|unrelated)"/)
const secret = { ...pending, id: "credential", text: "Please paste your API key." }
const secretInput = { ...input, quests: [], messages: [secret] }
const secretNeeds = openNeeds(secretInput)
assert.deepEqual(secretNeeds[0]?.answers, [])
const safe = renderToStaticMarkup(createElement(InboxView, {
  live: { ...useLiveStore.getState().snap, message: [secret] }, needs: secretNeeds,
  now: NOW, outbox: [], answer: () => false, reply: replyToGod,
}))
assert.match(safe, /Reply choices/)
assert.doesNotMatch(safe, /<textarea|Approve purchase|Open settings/)
beginAnswer(key, {} as HTMLElement)
update(revoked)
assert.equal(activeAnswer(), undefined)
assert.equal(render(), "")
assert.equal(getQuestionDraft(key), "Keep my draft")
endAnswer(key)

// A disconnect before acknowledgement must not replay the decision after demotion.
const { attach, onHello, onClose, queuedReply, removeQueued } = await import("../../src/web/outbox.ts")
const wire: object[] = []
let place = owned
attach(payload => { wire.push(payload); return true }, () => {}, item =>
  item.re?.question === questionVersion(incoming) && openGodQuestion(me, [place], all.users, all.messages, incoming) ? "open" : "stale")
onHello(me.id)
try {
  assert.equal(replyToGod(me.id, incoming, "God", "Decline purchase"), true)
  const id = queuedReply(me.id, owned.id, incoming.id)!.id
  assert.deepEqual(wire, [{ order: "say", id, project: owned.id, text: "Decline purchase", re: { message: incoming.id } }])
  onClose()
  place = revoked
  onHello(me.id)
  assert.equal(wire.length, 1)
  assert.equal(queuedReply(me.id, owned.id, incoming.id), undefined)
  removeQueued(id)
} finally {
  onClose()
}
console.log("Scoped Inbox, Project Owner, Member and guest chat access, targeted settlement, stale answers, revocation and account drafts passed.")
