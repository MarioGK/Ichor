import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Quest, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-quest-chat-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { fallbackAbout } = await import("../../src/god/notes.ts")
  const p = save("project", { id: "chat", name: "Chat", branch: "main", models: {} } as Project)
  const peer = save("project", { ...p, id: "peer", name: "Peer" })
  save("user", { id: "owner", name: "Owner", role: "owner", email: "owner@example.invalid", at: 1 })
  const quest = (n: number, state: Quest["state"], project = p.id) => save("quest", {
    id: "internal-" + n, n, state, project, title: "Search " + n, goal: "Find items", at: 1, round: 1, events: [],
  } as Quest)
  const q = quest(1, "working"), other = quest(2, "posted"), live = quest(3, "delivered"), foreign = quest(4, "posted", peer.id)
  let seq = 0
  const send = (text: string, questChat = q.id, extra: Partial<Message> = {}) => save("message", {
    id: "chat-note-" + ++seq, project: p.id, at: Date.now(), from: "you", by: "owner", text,
    note: "open", ownerOnly: true, questChat, ...extra,
  })
  const run = (): Run => ({ thread: "chat", link: "", server: "", model: "", started: Date.now() })
  const change = (m: Message, target = q) => ({
    notes: [{ id: m.id, became: "steer:add", quest: target.n }],
    steer: [{ note: m.id, quest: target.n, do: "add", text: "Invented model work" }], reply: "Done!",
  })
  const reply = (m: Message) => {
    const replies = all("message").filter(r => r.id.startsWith("reply-" + m.id + "-"))
    assert.equal(replies.length, 1)
    const r = replies[0]!
    assert.equal(r.questChat, m.questChat)
    assert.equal(r.ownerOnly, true)
    assert.equal(r.from, "god")
    assert.equal(get("message", m.id)?.note, "done")
    return r
  }
  const state = () => structuredClone([all("quest"), all("task"), all("project"), all("todo"), all("schedule"), all("habit")])
  const before = state()
  for (const text of ["Could you add filters?", "Add filters if possible", "Implement filters later",
    "‘Implement filters’", "Brainstorm ways to add filters", "Make a plan for filters", "Yes", "Apply it",
    "Add filters for discussion only", "Change the layout for brainstorming only",
    "Implement filters on Q2", "Delete quest 1", "Add filters? Let's discuss first."]) {
    const m = send(text)
    applyStep(p, [m], change(m), run(), true)
    assert.equal(reply(m).asks, true, text)
    assert.equal(get("message", m.id)?.became?.kind, "answer")
    assert.deepEqual(state(), before, text)
  }
  const talk = send("What else could we try?", q.id, { about: other.id })
  assert.equal(fallbackAbout(p, talk), false)
  const attack = applyStep(p, [talk], {
    ...change(talk), quests: [{ notes: [talk.id], title: "Injected", goal: "Other work", first: true }],
    steer: ["pause", "go", "delete", "push", "first", "stop"].map(doWhat => ({ do: doWhat, quest: 1, note: talk.id })),
    answer: [{ question: "open", note: talk.id }], save: [{ file: "notes", text: "bad" }], read: ["notes"],
    remember: ["bad"], todo: [{ text: "bad" }], tell: [{ god: peer.name, text: "bad" }],
    routines: [{ when: "every day at 9", text: "bad" }], schedule: [{ name: "learn", run: true }],
  }, run(), true)
  assert.equal(attack.follow, undefined)
  assert.equal(attack.newlySaved, false)
  assert.deepEqual(attack.turn.done, {})
  assert.doesNotMatch(reply(talk).text, /Done!/)
  assert.ok(all("message").every(m => m.project === p.id && m.ownerOnly && m.questChat === q.id))

  const ask = send("Which layout?")
  const answer = { notes: [{ id: ask.id, became: "answer" }], asks: true, answers: ["Grid", "List"], reply: "Grid or list?" }
  assert.deepEqual(applyStep(p, [ask], { ...answer, reply: "" }, run(), true).left, [ask])
  assert.deepEqual(applyStep(p, [ask], answer, run(), true).left, [])
  assert.deepEqual(reply(ask).answers, ["Grid", "List"])
  assert.equal(reply(ask).text, answer.reply)
  for (const id of ["missing", foreign.id]) {
    const m = send("Implement filters", id)
    applyStep(p, [m], change(m), run(), true)
    assert.match(reply(m).text, /no longer available/)
  }
  const wrong = send("Implement filters")
  applyStep(p, [wrong], change(wrong, other), run(), true)
  assert.equal(reply(wrong).asks, true)
  const staleTurn = send("Implement filters")
  applyStep(p, [staleTurn], change(staleTurn), { ...run(), turn: { ...attack.turn, notes: [talk.id] } }, true)
  assert.equal(get("message", staleTurn.id)?.note, "open")
  save("project", { ...p, archived: Date.now() })
  applyStep(p, [staleTurn], change(staleTurn), run(), true)
  save("project", p)
  const stale = send("Implement filters")
  save("message", { ...stale, questChat: other.id })
  applyStep(p, [stale], change(stale), run(), true)
  const unknown = send("Implement filters", q.id, { by: "unknown" })
  applyStep(p, [unknown], change(unknown), run(), true)
  const mixed = send("Implement filters")
  applyStep(p, [mixed, unknown], change(mixed), run(), true)
  applyStep(p, [mixed], { ...change(mixed), steer: change(unknown).steer }, run(), true)
  assert.equal(reply(mixed).asks, true)
  assert.deepEqual(state(), before)

  const edit = send("Please implement keyboard navigation now.")
  const step = applyStep(p, [edit], change(edit), run(), true)
  assert.equal(step.turn.done.steers?.[0]?.questId, q.id)
  assert.equal(step.turn.done.steers?.[0]?.resultId, q.id)
  applyStep(p, [edit], change(edit), { ...run(), turn: step.turn }, true)
  assert.equal(get("quest", q.id)?.better?.length, 1)
  assert.equal(get("quest", q.id)?.better?.[0]?.words, edit.text)
  assert.doesNotMatch(get("quest", q.id)!.goal, /Invented/)
  assert.equal(get("message", edit.id)?.became?.quest, q.id)
  assert.deepEqual(get("quest", other.id), other)
  assert.equal(all("quest").length, 4)
  reply(edit)

  const next = send("Add search filters now", live.id)
  const follow = applyStep(p, [next], change(next, live), run(), true)
  save("message", next) // interrupted between recording the follow-up and closing the note
  applyStep(p, [next], change(next, live), run(), true)
  reply(next)
  assert.equal(all("quest").length, 5)
  assert.equal(get("quest", live.id)?.goal, live.goal)
  const linked = all("quest").find(x => x.notes?.includes(next.id))!
  assert.equal(follow.turn.done.quests?.[0]?.questId, linked.id)
  assert.match(linked.goal, /Builds on quest 3/)
  assert.equal(get("message", next.id)?.became?.quest, linked.id)

  const plain = send("Hello", q.id, { questChat: undefined, ownerOnly: undefined })
  applyStep(p, [plain], { notes: [{ id: plain.id, became: "answer" }], reply: "Hello!" }, run(), true)
  assert.equal(get("message", plain.id)?.became?.kind, "answer")
  const ordinary = all("message").find(r => r.text === "Hello!")
  assert.ok(ordinary && !ordinary.ownerOnly && !ordinary.questChat)
  console.log("Quest Chat: discussion, privacy, retry, scope, refinement, follow-up and ordinary answers")
} finally {
  rmSync(home, { recursive: true, force: true })
}
