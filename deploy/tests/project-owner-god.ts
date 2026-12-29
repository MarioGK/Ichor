/** The God uses the saved project role of whoever writes: in its prompt, across turns of one thread, and when it applies their words. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Message, Project, Question } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-project-owner-god-")
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER

const failed: string[] = []
let reset = () => {}
async function check(name: string, run: () => unknown) {
  reset()
  try {
    await run()
    console.log("ok   " + name)
  } catch (e) {
    failed.push(name)
    console.log("FAIL " + name + "\n     " + String(e instanceof Error ? e.message : e).split("\n").slice(0, 6).join("\n     "))
  }
}

try {
  const { all, get, save, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { invitePerson, setProjectRole, removePerson } = await import("../../src/access.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { orders: answers } = await import("../../src/orders/answer.ts")
  const { recordQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  const { buildTurn, apply } = await import("../../src/god.ts")
  const { noteLane } = await import("../../src/god/shared.ts")
  const { runWithOwnerSocket, validOwnerAnswer, verifiedAnswerAttribution, verifiedOwnerNote, verifiedQuestAnswer } = await import("../../src/owner-action.ts")
  setAnswerHandler(undefined)
  const global = testOwnerSession()
  save("user", { ...get("user", global.id)!, name: "Alex" })
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  function signIn(name: string): Me {
    const id = name.toLowerCase(), email = id + "@example.invalid", hash = newId()
    if (!get("user", id)) save("user", { id, name, email, role: "guest", at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  let kim = signIn("Kim")
  const sam = signIn("Sam"), lee = signIn("Lee")
  const model = "a/b:medium"
  const workspace = (id: string): Project => save("project", {
    id, name: id, url: "https://example.invalid/" + id, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model }, members: [kim.id, sam.id, lee.id],
  })
  workspace("garden")
  workspace("harbor")
  const now = (id = "garden") => get("project", id)!
  const role = (value: "owner" | "member", user = kim.id, id = "garden") => setProjectRole(global, id, user, value, now(id).peopleRev ?? 0)
  role("owner")
  // One failed check must not leave its role to the next.
  reset = () => {
    if (now().archived) save("project", { ...now(), archived: undefined })
    if (!now().members?.includes(kim.id)) invitePerson(global, "garden", kim.id + "@example.invalid", "member", now().peopleRev ?? 0)
    if (!now().owners?.includes(kim.id)) role("owner")
  }
  let n = 0
  function ask(id = "garden", about: Question["about"] = "other", text = "Choose a layout", choices = ["List", "Table"]) {
    const quest = id + "-" + ++n
    const leader = { thread: quest, server: "local", link: "", model, started: Date.now() }
    const q = save("quest", { id: quest, project: id, n, title: quest, goal: quest, round: 1, state: "planning", at: 1, leader })
    const { question } = recordQuestion(q, { who: "leader", run: leader, kind: "asked", about, parts: [{ text, choices }] })
    return { n, quest, question: question.id, card: "ask-" + question.id }
  }
  type Target = ReturnType<typeof ask>
  const read = (t: Target) => get("quest", t.quest)!.questions![0]!
  async function send(me: Me, text: string, message?: string, id = "garden"): Promise<Message> {
    const mid = newId(), input = { id: mid, project: id, text, ...(message && { re: { message } }) }
    await (me.owner ? runWithOwnerSocket(me, "say", { project: id, text, replyTo: message }, () => orders.say(input, me)) : orders.say(input, me))
    return get("message", mid)!
  }
  const folder = { on: false, skills: [] }
  const turn = (notes: Message[], told?: Parameters<typeof buildTurn>[4], id = "garden") => buildTurn(now(id), notes, "", folder, told)
  const run = () => ({ server: "local", thread: newId(), link: "", model, started: Date.now() })
  const said = (m: Message) => all("message").filter(x => x.from === "god" && x.id.includes(m.id)).map(x => x.text).join("\n")
  const settle = (t: Target, m: Message) => apply(now(), [m], {
    notes: [{ id: m.id, became: "steer", quest: t.n }], answer: [{ question: t.question, note: m.id }],
  }, run())

  let told: Parameters<typeof buildTurn>[4]
  await check("prompt names a saved project Owner as one, never as a member or as not the owner", async () => {
    ask()
    const built = turn([await send(kim, "Am I an owner here?")])
    told = built.told
    assert.match(built.message, /Kim \(project Owner\): Am I/)
    assert.doesNotMatch(built.message, /Kim \(member\)|this turn is not from the owner|only the owner decides/)
    assert.match(built.message, /"Kim" is a project Owner/)
  })
  await check("a continued thread hears of a demotion and of a new promotion", async () => {
    role("member")
    let built = turn([await send(kim, "And now?")], told)
    assert.equal(built.full, false)
    assert.match(built.message, /"Kim" is a Member/)
    assert.match(built.message, /Kim \(member\): And now/)
    assert.match(built.message, /only the owner decides/)
    role("owner")
    kim = signIn("Kim")
    built = turn([await send(kim, "After I came back?")], built.told)
    assert.equal(built.full, false)
    assert.match(built.message, /"Kim" is a project Owner/)
    assert.doesNotMatch(built.message, /only the owner decides/)
  })
  await check("the global owner's turn sees the same role in the chat", async () => {
    const built = turn([await send(global, "Who may answer?")])
    assert.match(built.message, /Kim \(project Owner\)/)
    assert.match(built.message, /Alex \(the owner\)/)
  })
  await check("ownership of one project says nothing about another", async () => {
    ask("harbor")
    const built = turn([await send(kim, "Am I an owner here?", undefined, "harbor")], undefined, "harbor")
    assert.match(built.message, /Kim \(member\)/)
    assert.match(built.message, /"Kim" is a Member/)
    assert.doesNotMatch(built.message, /project Owner\)/)
  })
  await check("a project Owner never shares a turn with a Member or another Owner", async () => {
    role("owner", lee.id)
    const mine = await send(kim, "Make it blue"), theirs = await send(sam, "Make it green"), other = await send(lee, "Make it red")
    assert.equal(new Set([mine, theirs, other].map(noteLane)).size, 3)
    assert.equal(noteLane(mine), noteLane(await send(kim, "Or teal")))
    role("member", lee.id)
  })

  await check("a project Owner's direct reply to an agent's question is the answer", async () => {
    const t = ask("garden", "money", "Approve this estimate?", [])
    const m = await send(kim, "Approve it", t.card)
    assert.equal(read(t).answer, "Approve it")
    assert.ok(validOwnerAnswer(t.quest, t.question))
    assert.deepEqual(verifiedAnswerAttribution(get("quest", t.quest)!, read(t)).map(({ name, role, action }) => ({ name, role, action })),
      [{ name: "Kim", role: "project", action: "answered" }])
    assert.equal(verifiedQuestAnswer(t.quest, t.question), undefined, "A scoped answer must not feed automatic answers")
    assert.equal(m.note, "done", "The God must not read an answer again as a wish")
    assert.equal(verifiedOwnerNote(m.id, "garden"), false, "A project Owner's note is not a global one")
    await orders.say({ id: m.id, project: "garden", text: "Approve it", re: { message: t.card } }, signIn("Kim"))
    assert.equal(read(t).answerActions?.length, 1, "A resend after a reconnect answered twice")
    role("member")
    assert.ok(validOwnerAnswer(t.quest, t.question), "A later demotion must keep an accepted answer")
  })
  await check("the first answer wins, and secrets and files are refused with the question open", async () => {
    const t = ask()
    runWithOwnerSocket(global, "answer", { project: "garden", quest: t.quest, question: t.question, text: "List" },
      () => answers.answer({ quest: t.quest, question: t.question, text: "List" }))
    await assert.rejects(send(kim, "Table", t.card))
    assert.equal(read(t).answer, "List")
    const secret = ask("garden", "keys", "What is the API key?", [])
    await assert.rejects(send(kim, "violet river meadow", secret.card))
    const cited = ask(), mid = newId()
    await assert.rejects(async () => orders.say({ id: mid, project: "garden", text: "Table", re: { message: cited.card },
      cites: [{ message: cited.card, text: "Choose a layout" }] }, kim))
    assert.equal(read(secret).state, "open")
    assert.equal(read(cited).state, "open")
    assert.equal(get("message", mid), undefined)
    assert.ok(!JSON.stringify(all("message")).includes("violet river meadow"))
  })
  await check("what a project Owner is refused in chat names their role and the way to do it", async () => {
    const t = ask(), m = await send(kim, "Take the table for the layout")
    settle(t, m)
    assert.equal(read(t).state, "open", "A model may not turn free words into an answer")
    assert.match(said(m), /project Owner/)
    assert.match(said(m), /Inbox/)
    assert.doesNotMatch(said(m), /Only the owner/)
  })

  for (const [name, act] of [
    ["demotion", () => role("member")],
    ["removal", () => removePerson(global, "garden", kim.id)],
    ["archival", () => save("project", { ...now(), archived: Date.now() })],
    ["sign-out", () => sessions.del(kim.session)],
  ] as const) await check(`${name} blocks a reply from a page that is still open`, async () => {
    const t = ask()
    act()
    await assert.rejects(send(kim, "Table", t.card))
    assert.equal(read(t).state, "open")
    if (name === "sign-out") kim = signIn("Kim")
  })
  await check("a Member gets no answer authority from a card's id, plain words or a claimed identity", async () => {
    const t = ask()
    await assert.rejects(send(sam, "Table", t.card))
    await assert.rejects(send({ ...sam, id: kim.id }, "Table", t.card))
    const plain = await send(sam, "Table")
    settle(t, plain)
    assert.match(said(plain), /Only the owner/)
    assert.equal(read(t).state, "open")
  })
  await check("one project's reply cannot answer another project's question", async () => {
    const t = ask("harbor")
    await assert.rejects(send(kim, "Table", t.card, "harbor"))
    await assert.rejects(send(kim, "Table", t.card))
    assert.equal(read(t).state, "open")
  })
  await check("release and plan decisions keep their own approval", async () => {
    role("owner", lee.id) // Kim has used up what one person may say in a minute.
    for (const [state, action] of [["push?", "push"], ["asking", "go"], ["working", "stop"]] as const) {
      const q = save("quest", { id: "gate-" + action, n: ++n, project: "garden", title: "Gate", goal: "Gate", state, round: 1, at: Date.now() - 100 })
      const m = await send(lee, (action === "push" ? "Release" : action === "go" ? "Approve" : "Stop") + " Q" + q.n)
      apply(now(), [m], { notes: [{ id: m.id, became: "steer", quest: q.n }], steer: [{ note: m.id, quest: q.n, do: action }] }, run())
      assert.equal(get("quest", q.id)!.state, state)
      assert.match(said(m), /project Owner/)
      const again = await send(lee, "Do it")
      apply(now(), [again], { notes: [{ id: again.id, became: "answer" }], steer: [{ note: "nobody", quest: q.n, do: action }] }, run())
      assert.equal(get("quest", q.id)!.state, state)
      assert.doesNotMatch(said(again), /Only the owner/, "A wrong note id told a project Owner that they are none")
    }
  })
} finally {
  rmSync(home, { recursive: true, force: true })
}
if (failed.length) {
  console.error(`${failed.length} failed: ${failed.join("; ")}`)
  process.exit(1)
}
console.log("The God follows the saved project role.")
