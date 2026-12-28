import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { ImpactQuest } from "../../src/answer-blockers.ts"
import type { Need } from "../../src/needs.ts"
import type { Quest, Question, Task, User } from "../../src/types.ts"
import { inboxProjects } from "../../src/web/game/inbox-projects.ts"
import { NOW, project } from "../made-up.ts"

assert.ok(existsSync(new URL("../../src/web/game/inbox-impact.ts", import.meta.url)),
  "Inbox cannot list the quests waiting solely on an answer")
const { answerImpact } = await import("../../src/web/game/inbox-impact.ts")
const { answerEligible } = await import("../../src/answer-blockers.ts")

const me: User = { id: "owner", role: "owner", at: NOW, name: "Owner", email: "" }
const leader = { thread: "planning", server: "fixture", model: "fixture", started: NOW, link: "" }
const ask: Question = { id: "first-q1", n: 1, who: "leader", thread: leader.thread, server: leader.server,
  at: NOW, parts: [{ text: "Which edition?", choices: [] }], about: "other", kind: "asked", state: "open" }
const first: Quest = { project: project.id, id: "first", n: 1, at: NOW, title: "Choose edition", goal: "Publish",
  round: 1, state: "planning", leader, questions: [ask], events: [{ what: "asks", at: NOW }] }
const need: Need = { key: "first:question:first-q1", kind: "question", at: NOW, project: project.id, quest: first.id,
  question: ask.id, title: first.title, body: first.goal, url: "/#inbox/first-q1", answers: [] }
function held(n: number): Quest {
  return { project: project.id, id: "held-" + n, n, at: NOW, round: 1, title: "Edition " + n, goal: "Build on quest 1",
    state: "planning", behind: [1], behindOwner: [1], wait: { key: "behind:1:o1", cause: "quest", n: 1, at: NOW },
    events: [{ what: "waits", at: NOW, cause: "quest" }] }
}
const second = held(2), third = held(3)
const other = { ...project, id: "river" }
const hidden = { ...held(4), project: "revoked" }
const duplicate = { ...first, id: "elsewhere", project: other.id }
const all = ["first", "held-2", "held-3"]
const two = all.slice(0, 2)
function ids(q: Quest = first, last: Quest = third, extra: Quest[] = [], tasks: Task[] = []) {
  const queue = inboxProjects({ me, project: [project, other], message: [],
    quest: [q, second, last, hidden, duplicate, { ...held(3), project: other.id, id: "remote" }, ...extra] }, [need])
  return answerImpact(need, queue, tasks).map(item => item.id)
}

assert.deepEqual(ids(), all)
third.after = [5]
assert.deepEqual(ids(), two, "even an invisible prerequisite blocks")
const prerequisite: Quest = { ...held(5), state: "posted", behind: undefined }
assert.deepEqual(ids(first, third, [prerequisite]), two)
assert.deepEqual(ids(first, third, [{ ...prerequisite, state: "delivered" }]), all)
delete third.after
assert.deepEqual(ids(), all)
assert.deepEqual(ids(first, third, [second]), all)
for (const change of [
  { after: [1] }, { state: "working" }, { state: "paused" }, { anyway: true }, { behind: [1, 6] },
  { behind: undefined }, { goal: "Unrelated work" }, { questions: [{ ...ask, id: "third-q1" }] },
  { wait: undefined }, { wait: { n: 2, at: NOW, key: "git", cause: "git" } },
  { events: [{ what: "waits", cause: "limit", at: NOW }] }, { events: [{ what: "on", at: NOW }] },
] satisfies Partial<Quest>[]) assert.deepEqual(ids(first, { ...third, ...change }), two)
for (const change of [
  { state: "stopped" }, { state: "delivered" }, { questions: [{ ...ask, state: "answered" }] },
  { questions: [ask, { ...ask, id: "first-q2" }] }, { leader: { ...leader, thread: "replacement" } },
  { after: [8] }, { events: [{ what: "waits", cause: "room", at: NOW }] },
] satisfies Partial<Quest>[]) assert.deepEqual(ids({ ...first, ...change }), [])
assert.deepEqual(ids(first, third, [{ ...first, id: "ambiguous" }]), [])
const building: Quest = { ...first, state: "working", leader: undefined, questions: [{ ...ask, who: "task", task: 1 }] }
const task: Task = { id: "first-1", quest: first.id, n: 1, after: [], title: "Build", brief: "", done_means: "",
  tries: 1, state: "running", run: leader }
assert.deepEqual(ids(building, third, [], [task]), ["first"])
assert.deepEqual(ids(building, third, [], [task, { ...task, id: "first-2", n: 2, state: "waiting", run: undefined }]), [])

function memberIds(owned: boolean, last: Quest) {
  const quest = [first, second, last].map((q): ImpactQuest => ({
    ...q, may: [], behindOwner: undefined, wait: undefined, answerEligible: answerEligible(q, []),
    questions: q.questions?.map(x => ({ ...x, thread: "", server: "" })),
  }))
  const queue = inboxProjects({ me: { ...me, role: "member" }, project: [{ ...project, projectOwner: owned }],
    message: [], quest: [...quest, held(4)] }, [need])
  return answerImpact(need, queue, []).map(q => q.id)
}
assert.deepEqual(memberIds(true, third), all)
const privateHold = { ...third, planHold: "private" }
assert.deepEqual(memberIds(true, privateHold), two)
assert.deepEqual(memberIds(false, third), [])
console.log("Inbox impact: exact IDs for 3 → 2 → 3, private holds, task waits, revocation and settlement")
