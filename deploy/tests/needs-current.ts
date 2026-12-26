import assert from "node:assert/strict"
import { openNeeds } from "../../src/needs.ts"
import type { Happened, Message, Project, Quest, User } from "../../src/types.ts"

const personal: Project = {
  id: "personal", name: "Personal", url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  fresh: [{ id: "first", at: 10 }, { id: "second", at: 20 }],
}
const shared: Project = {
  ...personal, id: "shared", name: "Shared", members: ["ann", "bob"],
  fresh: [{ id: "one", at: 15 }, { id: "two", at: 30 }],
}
const other: Project = { ...personal, id: "other", fresh: undefined }
const projects = [personal, shared, other, { ...other, id: "old", archived: 50 }]
const users: User[] = [
  { id: "mario", name: "Mario", email: "m@example.org", role: "owner", at: 1 },
  { id: "ann", name: "Ann", email: "a@example.org", role: "guest", at: 1 },
  { id: "bob", name: "Bob", email: "b@example.org", role: "guest", at: 1 },
]

const quest: Quest = {
  id: "q", project: personal.id, n: 2, at: 1, state: "working", round: 1, title: "Build", goal: "Build",
}
function key(events: Happened[], extra: Partial<Quest> = {}) {
  return openNeeds({ projects, users, messages: [], quests: [{ ...quest, events, ...extra }] })[0]?.key
}
const disk = (at: number): Happened => ({ what: "waits", cause: "owner", why: "The disk is full.", at })
const gap = 8 * 60 * 60_000
const start: Happened[] = [{ what: "go", at: 2 }, disk(3)]
const original = "q:owner:disk:2"
assert.equal(key(start), original)
assert.equal(key([...start, disk(2 * gap)]), original)
assert.equal(key([...start, { what: "step", at: 4 }, disk(2 * gap)]), original)
assert.equal(key([...start, { what: "on", at: gap }, disk(2 * gap - 1)]), original)
assert.equal(key([{ what: "go", at: 2 }, { what: "on", at: 4 }, disk(gap + 4)]), original)
assert.equal(key([...start, { what: "on", at: 4 }, disk(5), disk(gap + 6)]), original)
assert.equal(key(start, { why: "Permission denied" }), "q:owner:git-access:2")

const returned: Happened[] = [...start, { what: "on", at: 4 }, disk(gap + 4)]
const renewed = key(returned)
assert.ok(renewed?.startsWith(original + ":") && renewed.includes(String(gap + 4)), "renew at the return event")
const room: Happened = { what: "waits", cause: "room", at: gap + 5 }
assert.equal(key([...returned, room, disk(3 * gap)]), renewed)
assert.equal(key([...returned, room, { what: "on", at: 2 * gap }, disk(3 * gap - 1)]), renewed)
assert.notEqual(key([...returned, room, { what: "on", at: 2 * gap }, disk(3 * gap)]), renewed)
assert.equal(key([...returned, disk(3 * gap)]), renewed)
assert.equal(key([...returned, { what: "on", at: gap + 5 }, disk(gap + 6), disk(4 * gap)]), renewed)
assert.notEqual(key([...returned, { what: "on", at: gap + 5 }, disk(3 * gap)]), renewed)
assert.equal(key(returned, { behind: [1], behindStopped: [1] }), "q:owner:behind-stopped/1:2")
for (const what of ["stopped", "delivered", "stuck", "large"] as const) {
  assert.equal(key([...start, { what, at: 4 }]), undefined)
  assert.equal(key([...start, { what, at: 4 }, disk(gap + 4)]), renewed)
}

function ask(project: string, at: number, to = "mario"): Message {
  return { project, at, to, id: `${project}-${at}-${to}`, from: "god", asks: true, text: "Which colour?" }
}
const messages = [
  ask("other", 5), ask("old", 40),
  ...[19, 20, 21].map(at => ask("personal", at)),
  ...[29, 30, 31].flatMap(at => [ask("shared", at), ask("shared", at, "ann")]),
  ask("shared", 32, "bob"),
]
function questions(member?: string, by?: string) {
  const replies: Message[] = by ? [{ id: "reply", project: "shared", at: 33, from: "you", by, text: "Blue" }] : []
  return openNeeds({ projects, users, quests: [], messages: [...messages, ...replies], member }).map(n => n.message)
}
const elsewhere = ["other-5-mario", "personal-20-mario", "personal-21-mario"]
const owner = [...elsewhere, "shared-30-mario", "shared-31-mario"]
const ann = ["shared-30-ann", "shared-31-ann"]
assert.deepEqual(questions(), owner)
assert.deepEqual(questions("ann"), ann)
assert.deepEqual(questions(undefined, "ann"), owner)
assert.deepEqual(questions(undefined, "mario"), elsewhere)
assert.deepEqual(questions("ann", "mario"), ann)
assert.deepEqual(questions("ann", "bob"), ann)
assert.deepEqual(questions("ann", "ann"), [])
assert.deepEqual(questions("bob", "ann"), ["shared-32-bob"])

const note: Message = { id: "note", from: "you", project: "personal", text: "Check", at: 3, note: "open" }
const waiting = { ...ask("personal", 4), id: "waits-note", about: note.id }
assert.deepEqual(openNeeds({ projects, users, quests: [], messages: [
  note, waiting, { ...note, id: "failed", state: "failed" },
] }).map(n => n.key), ["note:failed", "note:note"])

function choices(text: string, answers: string[]) {
  const needs = openNeeds({ projects, users, quests: [], messages: [{ ...ask("personal", 21), text, answers }] })
  assert.equal(needs.length, 1)
  return needs[0]!.answers
}
const deletion = "May I delete the old database?"
const no = { label: "No", do: "say", text: "No", sourceIndex: 1 }
assert.deepEqual(choices(deletion, ["Yes, delete it", "No"]), [no])
assert.deepEqual(choices(deletion, ["Yes", "Yes, delete it"]), [])
assert.deepEqual(choices("Here is the context. ".repeat(30) + deletion, ["Yes", "No"]), [no])
const blue = { label: "Blue", do: "say", text: "Blue" }
const green = { label: "Green", do: "say", text: "Green" }
assert.deepEqual(choices("Which colour?", ["Blue", "Green"]), [blue, green])
assert.deepEqual(choices("Which colour?", [
  "Use the blue colour for the heading and delete the database", "Blue", " Blue ", "Green", "Red",
]), [{ ...blue, sourceIndex: 1 }, { ...green, sourceIndex: 3 }])
console.log("Owner wait cycles, fresh starts, recipient replies and quick answer indices passed.")
