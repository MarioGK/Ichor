import assert from "node:assert/strict"
import type { ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"
import type { Need } from "../../src/needs.ts"
import type { Message, Quest, Question, User } from "../../src/types.ts"
import { answerImpact } from "../../src/web/game/inbox-impact.ts"
import { InboxImpact, InboxView, replyToGod, saveInboxProject } from "../../src/web/game/inbox.tsx"
import { inboxProjects, selectInbox } from "../../src/web/game/inbox-projects.ts"
import { getStoredPicks, setStoredPicks, getQuestionPartDrafts, questionDraftKey, setQuestionPartDrafts } from "../../src/web/game/question.tsx"
import { useLiveStore } from "../../src/web/live.ts"
import { NOW, project } from "../made-up.ts"

type Props = ComponentProps<typeof InboxView>
const owner: User = { id: "alex", name: "Alex", role: "owner", email: "", at: NOW }
const member: User = { ...owner, role: "member", id: "sam" }
const owned = { ...project, projectOwner: true }
const other = { ...project, id: "river", name: "River", projectOwner: false }
const ask: Question = { id: "edition", n: 1, at: NOW - 500, who: "leader", thread: "print", server: "home",
  state: "open", kind: "asked", about: "other", parts: [
    { text: "Which editions?", choices: ["Print", "Audio"], multi: true },
    { text: "Which cover?", choices: [] },
  ] }
const quest: Quest = { id: "books", n: 1, title: "Print books", goal: "Print books", round: 1,
  at: ask.at, project: owned.id, state: "planning", questions: [ask], may: [] }
const base = { title: "Books", body: "", answers: [], url: "/#inbox/edition" }
const agent: Need = { ...base, key: "books:question:edition", kind: "question", project: owned.id,
  quest: quest.id, question: ask.id, at: ask.at }
const decision: Need = { ...base, key: "review", kind: "owner", project: owned.id, at: NOW }
function message(id: string, at: number, project = owned.id): Message {
  return { id, project, at, from: "god", asks: true, text: "Which binding?", answers: ["Spiral", "Cloth"] }
}
function god(m: Message): Need {
  return { ...base, kind: "question", key: "ask:" + m.id, message: m.id, project: m.project, at: m.at }
}
function reminder(n: Need, until = NOW + 60_000): InboxSnooze {
  return { key: n.key, project: n.project!, at: n.at, trigger: { kind: "time", until } }
}
const local = message("binding", NOW - 100)
const foreign = message("private", NOW - 200, other.id)
const live: Props["live"] = { me: { ...owner, inboxSnoozes: [reminder(agent)] }, state: "open", wrong: "",
  project: [owned, other], quest: [quest], message: [local, foreign] }
const needs = [agent, god(local), decision, god(foreign)]
const before = useLiveStore.getState()
function draw(over: Partial<Props> = {}) {
  const props: Props = { live, needs, outbox: [], now: NOW, answer: () => true, reply: replyToGod, ...over }
  const snap = { ...before.snap, ...props.live, seen: true }
  useLiveStore.setState({ ...snap, snap, projectById: new Map(snap.project.map(p => [p.id, p])) })
  return renderToStaticMarkup(<InboxView {...props} />)
}
function groups(html: string) {
  const sections = html.split(/<h2[^>]*>Snoozed<\/h2>/)
  assert.ok(sections.length <= 2)
  const ids = sections.map(section => [...section.matchAll(/data-entry="([^"]+)"/g)].map(m => m[1]!))
  assert.equal(new Set(ids.flat()).size, ids.flat().length)
  return ids
}
const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
const saved = new Map<string, string>()
const draft = questionDraftKey(ask.id, owner.id)
try {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  } })
  setQuestionPartDrafts(draft, { 1: "Keep the lighthouse" })
  setStoredPicks(draft, { 0: ["Audio"] })
  const mixed = draw()
  assert.deepEqual(groups(mixed), [["private", "binding", "review"], ["edition"]])
  assert.match(mixed, /All projects \(4\)/)
  assert.match(mixed, /Lantern \(3\)/)
  assert.match(mixed, /Questions<\/span><span class="gk-tab-count"[^>]*>3</)
  assert.equal(mixed.match(/data-snoozed=/g)?.length, 3)
  assert.doesNotMatch(draw({ needs: [decision] }), /data-snoozed=/)
  const only = draw({ needs: [agent] })
  assert.deepEqual(groups(only), [[], ["edition"]])
  for (const text of ["Unresolved", "Return now", "Keep the lighthouse", "Send all answers", "Print", "Audio"])
    assert.ok(only.includes(text), text)
  assert.doesNotMatch(only, /Nothing waits for you/)
  for (const html of [draw({ now: NOW + 60_000 }), draw({ live: { ...live, me: owner } })]) {
    assert.deepEqual(groups(html), [["edition", "private", "binding", "review"]])
    assert.match(html, /Keep the lighthouse/)
    assert.doesNotMatch(html, /data-snoozed="true"/)
  }
  assert.deepEqual(getQuestionPartDrafts(draft), { 1: "Keep the lighthouse" })
  assert.deepEqual(getStoredPicks(draft), { 0: ["Audio"] })
  const offline = draw({ needs: [agent], live: { ...live, state: "closed" } })
  assert.match(offline, /<button[^>]*disabled[^>]*>(?:(?!<\/button>)[\s\S])*Return now/)
  const cleared = { ...owner, inboxSnoozes: JSON.parse("null") }
  assert.deepEqual(groups(draw({ needs: [agent], live: { ...live, me: cleared } })), [["edition"]])
  assert.deepEqual(groups(draw({ live: { ...live, me: { ...owner, inboxPriority: { river: 2 } } } })),
    [["private", "edition", "binding", "review"]])

  // Use the project-owner projection. A second blocker removes only the third link.
  const source = { ...quest, answerEligible: true,
    leader: { server: "home", thread: "print", started: ask.at, link: "", model: "fixture" } }
  const waiting = (n: number, answerEligible: boolean) => ({ ...quest, id: "next-" + n, n,
    questions: [], behind: [source.n], answerEligible })
  const initialLive = { ...live, quest: [source, waiting(2, true), waiting(3, true)] }
  for (const count of [3, 2]) {
    const latest = { ...live, quest: [source, waiting(2, true), waiting(3, count === 3)] }
    const impactQueue = inboxProjects(latest, [agent])
    const impact = answerImpact(agent, impactQueue, [])
    const expanded = renderToStaticMarkup(<InboxImpact quests={impact} defaultOpen />)
    assert.deepEqual([...expanded.matchAll(/class="ib-impact-link"[^>]*href="([^"]+)"/g)].map(m => m[1]),
      ["#w/lantern/quest/books", "#w/lantern/quest/next-2", "#w/lantern/quest/next-3"].slice(0, count))
    for (const snoozed of [true, false]) {
      const html = draw({ live: { ...initialLive, me: snoozed ? live.me : owner }, needs: [agent], impactQueue })
      assert.deepEqual(groups(html), snoozed ? [[], ["edition"]] : [["edition"]])
      assert.equal(html.match(/data-question="edition"/g)?.length, 1)
      assert.equal(html.match(/data-inbox-impact-toggle=/g)?.length, 1)
      assert.equal(html.match(/data-snoozed=/g)?.length, 1)
      assert.ok(html.includes("This answer unblocks " + count + " quests"))
      assert.ok(html.includes('data-snoozed="' + snoozed + '"'))
      assert.match(html, /Keep the lighthouse/)
      assert.match(html, /aria-pressed="true"/)
    }
  }
  const revoked = inboxProjects({ ...live, project: [other] }, [agent])
  assert.doesNotMatch(draw({ needs: [agent], impactQueue: revoked }), /data-entry=|data-snoozed=|Keep the lighthouse/)
  const switched = draw({ needs: [agent], live: { ...live, me: { ...owner, id: "another" } } })
  assert.deepEqual(groups(switched), [["edition"]])
  assert.doesNotMatch(switched, /Keep the lighthouse|Return now/)
  const settled = draw({ live: { ...live, quest: [{ ...quest, questions: [{ ...ask, state: "answered" }] }] },
    focus: agent.key })
  assert.deepEqual(groups(settled), [["private", "binding", "review"]])
  assert.match(settled, /That question is already answered/)
  assert.doesNotMatch(draw({ needs: [{ ...agent, at: ask.at + 1 }] }), /data-snoozed=/)
  assert.doesNotMatch(draw({ needs: [god(local)], live: { ...live, message: [{ ...local, asks: false }] } }), /data-snoozed=/)
  for (const bad of [{ ...agent, key: "other:question:edition" }, { ...agent, project: other.id },
    { ...agent, question: "obsolete" }, { ...god(local), at: local.at + 1 },
    { ...god(local), version: "obsolete" }]) {
    assert.doesNotMatch(draw({ needs: [bad] }), /data-snoozed=/)
  }
  for (const stale of [{ ...reminder(agent), project: other.id }, { ...reminder(agent), at: ask.at - 1 },
    { ...reminder(agent), key: "books:question:obsolete" }]) {
    const html = draw({ live: { ...live, me: { ...owner, inboxSnoozes: [stale] } }, needs: [agent] })
    assert.deepEqual(groups(html), [["edition"]])
    assert.match(html, /data-snoozed="false"/)
  }
  const scoped = { ...live, me: { ...member, inboxSnoozes: [reminder(god(local)), reminder(god(foreign))] } }
  const mine = draw({ live: scoped, focus: foreign.id })
  assert.deepEqual(groups(mine), [["edition"], ["binding"]])
  assert.equal(mine.match(/data-snoozed=/g)?.length, 2)
  assert.doesNotMatch(mine, /River|private|Keep the lighthouse|Project priorities/)
  assert.equal(draw({ live: { ...scoped, project: [other] } }), "")
  assert.deepEqual(groups(draw({ live: { ...scoped, quest: [{ ...quest, may: undefined }] } })), [[], ["binding"]])
  const pending = { id: "queued", person: member.id, chat: owned.id, target: { project: owned.id },
    text: "Spiral", re: { message: local.id, who: "God", text: local.text }, at: NOW }
  const queued = draw({ live: scoped, needs: [god(local)], outbox: [pending] })
  assert.match(queued, /Sending your answer/)
  assert.doesNotMatch(queued, /data-snoozed=/)
  assert.match(draw({ live: scoped, needs: [god(local)], outbox: [{ ...pending, wrong: "Retry" }] }), /Return now/)

  saveInboxProject(owner.id, other.id)
  assert.deepEqual(groups(draw()), [["private"]])
  assert.deepEqual(groups(draw({ focus: agent.key })), groups(mixed))
  assert.deepEqual(groups(draw()), [["private"]])
  saveInboxProject(owner.id, "")
  const queue = inboxProjects(live, needs)
  for (const kind of ["questions", "decisions"]) {
    const selection = selectInbox(queue, owned.id, kind, n => n.kind === "question")
    const filtered = draw({ needs: selection.visible })
    assert.deepEqual(groups(filtered), kind === "questions" ? [["binding"], ["edition"]] : [["review"]])
    assert.equal(filtered.match(/data-snoozed=/g)?.length ?? 0, kind === "questions" ? 2 : 0)
  }

  const many = Array.from({ length: 67 }, (_, i) => message("m" + i, NOW + i))
  const paged = { needs: many.map(god), live: { ...live, message: many,
    me: { ...owner, inboxSnoozes: many.slice(32).map(m => reminder(god(m))) } } }
  const initial = draw(paged)
  assert.deepEqual(groups(initial), [many.slice(0, 30), many.slice(32, 62)].map(list => list.map(m => m.id)))
  assert.match(initial, /Show 2 more/)
  assert.match(initial, /Show 5 more snoozed/)
  for (const focus of ["ask:m66", "m66"]) {
    const linked = draw({ ...paged, focus })
    assert.deepEqual(groups(linked)[1], ["m66", ...many.slice(32, 61).map(m => m.id)])
    assert.match(linked, /data-entry="m66" data-focused="true"/)
  }
} finally {
  setStoredPicks(draft, {})
  setQuestionPartDrafts(draft, {})
  useLiveStore.setState(before)
  if (storage) Object.defineProperty(globalThis, "localStorage", storage)
  else Reflect.deleteProperty(globalThis, "localStorage")
}
console.log("Inbox Snooze grouping, access, pagination, links, filters, early answer forms and drafts passed")
