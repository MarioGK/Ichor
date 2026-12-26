import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-refinement-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { removePerson } = await import("../../src/access.ts")
  const { improve } = await import("../../src/same.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { buildsOnNumbers } = await import("../../src/quests.ts")
  for (const role of ["owner", "guest"] as const) {
    save("user", { id: role, role, name: role, email: role + "@example.invalid", at: 1 })
  }
  const run: Run = { started: Date.now(), thread: "t", link: "", server: "s", model: "" }
  const original = "Check checkout in Chrome."
  const update = "Update Q42 to also cover Safari"
  let serial = 0
  function setup() {
    const id = "city" + ++serial
    const p = save("project", { id, name: id, branch: "main", url: "https://example.invalid/p", push: "ask", models: {}, members: ["guest"] } as Project)
    const base = save("quest", { id: id + "-42", project: id, n: 42, state: "planning", at: 1, round: 1,
      title: "Checkout", goal: original, words: [original], by: "guest" })
    const q = improve(base, { text: "Cover Firefox.", by: "guest" })
    const current = () => get("quest", q.id)!
    const quests = () => all("quest").filter(o => o.project === p.id)
    const send = (text = update, extra: Partial<Parameters<typeof wish>[1]> = {}) => wish(p, { text, by: "owner", ...extra })
    const reply = (quest = q.id) => ({ from: "quest" as const, quest, text: "Checkout" })
    return { p, q, current, quests, send, reply }
  }
  const proposal = (m: Message) => ({
    reply: "Created a new quest.",
    notes: [{ id: m.id, became: "quest" }],
    quests: [{ title: "Ocean", goal: "Map the coast", notes: [m.id] }],
  })
  const outcome = (m: Message) => get("message", m.id)?.became
  const failures: unknown[] = []
  for (const mode of ["number", "reply"]) {
    const { p, q, current, quests, send, reply } = setup()
    const m = mode === "number" ? send() : send("also cover Safari", { re: reply() })
    const show = (when: string) => console.log(JSON.stringify({ mode, when, count: quests().length,
      quests: quests().map(({ n, goal, wish, by, better }) => ({ n, goal, wish, by, better })) }))
    show("before")
    try {
      try { apply(p, [m], proposal(m), run) } finally { show("after") }
      assert.deepEqual(quests().map(o => o.n), [42])
      const now = current()
      assert.equal(now.by, "guest")
      assert.equal(now.wish, original)
      assert.equal(now.better?.length, 2)
      assert.deepEqual(now.better?.[0], q.better?.[0])
      assert.equal(now.better?.[1]?.by, "owner")
      assert.deepEqual(now.better?.[1]?.notes, [m.id])
      assert.equal(now.better?.[1]?.words.split("\n")[0], m.text)
      assert.equal(now.goal.match(/Safari/g)?.length, 1)
      assert.match(now.goal, /Firefox/)
      assert.ok(now.goal.includes(original))
      assert.equal(outcome(m)?.quest, q.id)
      assert.equal(outcome(m)?.kind, "steer")
      apply(p, [m], proposal(m), run)
      const again = send("also cover Safari", { re: reply() })
      apply(p, [again], proposal(again), run)
      assert.equal(outcome(again)?.kind, "same")
      assert.equal(outcome(again)?.quest, q.id)
      assert.equal(quests().length, 1)
      assert.deepEqual(current().better, now.better)
      assert.equal(current().goal, now.goal)
    } catch (error) { failures.push(error) } finally { show("replay") }
  }
  if (failures.length) throw new AggregateError(failures, "Q42 refinement failed")

  {
    const { p, q, current, quests, send } = setup()
    const m = send(update, { media: ["screen"] })
    const other = save("quest", { ...q, id: "other", n: 87 })
    const a = proposal(m)
    apply(p, [m], { ...a, quests: [...a.quests, ...a.quests],
      notes: [...a.notes, ...a.notes, { id: m.id, became: "steer", quest: 87 }],
      steer: [{ quest: 87, do: "add", note: m.id, text: "Model invention" }] }, run)
    assert.deepEqual(get("quest", other.id), other)
    assert.equal(current().better?.length, 2)
    assert.deepEqual(current().media, ["screen"])
    assert.equal(current().events?.filter(e => e.what === "added").length, 2)
    assert.equal(quests().length, 2)
    const turn = { started: run.started, reads: 1, saveRetries: 0, refused: [], notes: [m.id],
      done: { steers: [{ quest: 42, do: "add", text: update, notes: [m.id] }] } }
    apply(p, [m], { notes: [{ id: m.id, became: "steer", quest: 87 }] }, { ...run, turn })
    assert.deepEqual(get("quest", other.id), other)
    assert.equal(current().better?.length, 2)
  }
  for (const interrupted of [true, false]) {
    const { p, q, current, quests, send } = setup()
    const m = send()
    if (interrupted) improve(q, { text: m.text, by: m.by, notes: [m.id] })
    const turn = { started: run.started, reads: 0, saveRetries: 0, refused: [], notes: [m.id], done: {}, asked: true,
      held: [{ title: "Ocean", goal: "Map the coast", words: [m.text], notes: [m.id], near: 42 }] }
    apply(p, [m], { notes: proposal(m).notes }, { ...run, turn })
    assert.equal(outcome(m)?.quest, q.id)
    assert.equal(current().better?.length, 2)
    assert.equal(quests().length, 1)
  }
  for (const text of ["Update Q42 to also cover Firefox", "Update Q42 to also check checkout in Chrome"]) {
    const { p, q, current, send, quests } = setup()
    const m = send(text)
    apply(p, [m], proposal(m), run)
    assert.equal(outcome(m)?.kind, "same")
    assert.equal(quests().length, 1)
    assert.deepEqual(current().better, q.better)
  }
  for (const reason of ["missing", "foreign", "conflict", "ambiguous"]) {
    const { p, q, send, quests, reply } = setup()
    const foreign = setup()
    const other = save("quest", { ...q, id: p.id + "-80", n: 80 })
    const m = reason === "missing" ? send("Update Q999 to also cover Safari")
      : reason === "foreign" ? send("also cover Safari", { re: reply(foreign.q.id) })
      : reason === "conflict" ? send(update, { re: reply(other.id) })
      : send("Update Q42 or Q80 to also cover Safari")
    const before = quests()
    apply(p, [m], proposal(m), run)
    assert.deepEqual(quests(), before)
    assert.deepEqual(foreign.current(), foreign.q)
    const question = all("message").find(r => r.from === "god" && r.project === p.id)
    assert.ok(question?.asks && question.text.includes("?") && !question.text.includes("Created"), reason)
    assert.equal(outcome(m)?.kind, "answer")
  }
  {
    const { p, q, send, current, quests } = setup()
    const denied = send(update, { by: "guest" })
    apply(p, [denied], { ...proposal(denied), notes: [...proposal(denied).notes, { id: denied.id, became: "steer", quest: 42 }],
      steer: [{ note: denied.id, quest: 42, do: "stop" }] }, run)
    assert.equal(outcome(denied)?.kind, "answer")
    assert.deepEqual(quests(), [q])
    const member = send(update, { by: "guest" })
    removePerson(p.id, "guest")
    apply(p, [member], proposal(member), run)
    assert.deepEqual(quests(), [q])
    const answer = send()
    apply(p, [answer], { ...proposal(answer), notes: [{ id: answer.id, became: "answer" }] }, run)
    assert.equal(outcome(answer)?.kind, "answer")
    assert.deepEqual(current(), q)
    const unknown = send(update, { by: "missing-user" })
    apply(p, [unknown], proposal(unknown), run)
    assert.deepEqual(quests(), [q])
    const automated = send(update, { habit: "routine" })
    apply(p, [automated], proposal(automated), run)
    assert.equal(outcome(automated)?.kind, "quest")
    assert.deepEqual(current(), q)
  }
  {
    const { p, current, send } = setup()
    const m = save("message", { ...send(), ownerOnly: true })
    apply(p, [m], proposal(m), run)
    assert.match(current().goal, /Safari/)
    assert.doesNotMatch(publicQuest(current()).goal, /Safari/)
  }
  {
    const { p, q, send, current, quests, reply } = setup()
    const a = send(), b = send("also cover Edge", { about: q.id }), c = send("Map the coast")
    const batch = [a, b, c]
    apply(p, batch, { notes: batch.flatMap(m => proposal(m).notes), quests: batch.flatMap(m => proposal(m).quests) }, run)
    assert.equal(quests().length, 2)
    assert.deepEqual(current().better?.slice(1).map(b => b.notes), [[a.id], [b.id]])
    assert.equal(outcome(c)?.kind, "quest")
    const separate = send("Create a separate quest to cover Safari", { re: reply() })
    apply(p, [separate], proposal(separate), run)
    assert.equal(quests().length, 3)
    assert.notEqual(outcome(separate)?.quest, q.id)
    assert.equal(current().better?.length, 3)
  }
  {
    const { p, q, send, quests } = setup()
    const m = send("Build Reports with independent parts.")
    apply(p, [m], { notes: proposal(m).notes, quests: ["Export", "Import"].map(title => ({
      title, goal: title, campaign: "Reports", notes: [m.id],
    })) }, run)
    const parts = quests().filter(o => o.id !== q.id)
    assert.equal(parts.length, 2)
    assert.ok(parts[0]?.campaign && parts[0].campaign.id === parts[1]?.campaign?.id)
  }
  for (const state of ["judging", "delivered", "stopped"] as const) {
    const { p, q, send, current, quests } = setup()
    const m = send()
    save("quest", { ...q, state })
    apply(p, [m], proposal(m), run)
    apply(p, [m], proposal(m), run)
    assert.equal(quests().length, 2)
    assert.equal(current().state, state)
    assert.deepEqual(current().better, q.better)
    const follow = quests().find(o => o.id !== q.id)!
    assert.equal(outcome(m)?.quest, follow.id)
    assert.ok(buildsOnNumbers(follow).includes(42))
    assert.match(follow.goal, /Safari/)
    if (state === "stopped") assert.match(follow.goal, /stopped/)

    const repeated = send()
    apply(p, [repeated], proposal(repeated), run)
    console.log(JSON.stringify({ state, repeat: outcome(repeated), count: quests().length,
      quests: quests().map(({ n, goal, wish, by, better }) => ({ n, goal, wish, by, better })) }))
    assert.equal(quests().length, 2, "Repeating the request must reuse the linked follow-up")
    assert.equal(outcome(repeated)?.kind, "same")
    assert.equal(outcome(repeated)?.quest, follow.id)
    assert.equal(get("quest", follow.id)?.goal, follow.goal)
    assert.deepEqual(current().better, q.better)
  }
} finally { rmSync(home, { recursive: true, force: true }) }
