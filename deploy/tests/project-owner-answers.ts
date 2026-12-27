import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Project, Quest, Question, Task } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-project-answers-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER

try {
  const { save, get, all, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { allow } = await import("../../src/allow.ts")
  const { orders } = await import("../../src/orders/answer.ts")
  const { orders: chat } = await import("../../src/orders/say.ts")
  const { recordQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  const { createAskRunner } = await import("../../src/ask-run.ts")
  const oa = await import("../../src/owner-action.ts")
  const global = testOwnerSession()
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  function signIn(id: string) {
    const email = id + "@example.invalid", hash = newId()
    save("user", { id, name: id, email, role: "guest", at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  const scoped = signIn("scoped"), member = signIn("member")
  const project = (id: string): Project => save("project", {
    id, name: id, url: "https://example.invalid/p", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }, members: [scoped.id, member.id],
  })
  const p = project("bryta"), ichor = project("ichor"), other = project("member-only"), outside = project("unrelated")
  removePerson(global, outside.id, scoped.id)
  const { view } = await import("../../src/shared.ts")
  const role = (value: "owner" | "member") => setProjectRole(global, p.id, scoped.id, value, get("project", p.id)!.peopleRev ?? 0)
  save("server", { id: "local", ssh: null, on: true })
  const wakes: string[] = [], sent: string[] = []
  // Exercise the real delivery runner and final transport guard, replacing only the external agent.
  const runner = createAskRunner<Quest, Task>({
    patient: async r => ({ state: "done", text: "done", link: r.link }),
    tellRun: async (r, body, keep, opts) => {
      const words = await body()
      assert.ok(typeof words === "string" && words && await opts?.guard?.())
      sent.push(words)
      keep({ ...r, started: Date.now() })
      return true
    },
    voiceTurn: async (_r, _project, _ids, format) => format(""), halt: async () => {}, settle: async () => {}, over: r => ({ ...r, ended: Date.now() }),
    fresh: q => get("quest", q.id), tasksOf: () => [], serverOf: r => get("server", r.server),
    wakeQuest() {}, wakeTask() {}, clearLook() {}, clearTaskWait() {}, branchOf: () => "main",
    hash: oa.contentHash, message: String, quietMs: 1000,
  })
  // Install the spy after the runner registers its own answer handler.
  setAnswerHandler((_, id) => wakes.push(id))
  let n = 0
  function ask(about: Question["about"], project = p.id, kind: Question["kind"] = "asked") {
    const id = "quest-" + ++n
    const leader = { thread: id, server: "local", link: "t3://" + id, model: "m", started: Date.now() }
    const q = save("quest", { id, project, n, title: id, goal: id, round: 1, state: "planning", at: 1, leader })
    const { question } = recordQuestion(q, { who: "leader", run: leader, kind, about, parts: [{ text: "Proceed?", choices: [] }] })
    return { quest: id, question: question.id }
  }
  type Target = ReturnType<typeof ask>
  function submit(me: Me, target: Target, text: string) {
    const input = { ...target, text }
    if (!me.owner) allow(me, "answer", input)
    return oa.runWithOwnerSocket(me, "answer", { ...input, project: get("quest", target.quest)!.project }, () => orders.answer(input))
  }
  const pending = ask("other"), sensitive = ask("delete")
  setProjectRole(global, ichor.id, scoped.id, "owner", 0)
  assert.equal(view(scoped, "project", get("project", ichor.id)!)?.projectOwner, true)
  assert.equal(view(scoped, "project", get("project", outside.id)!), undefined)
  assert.equal(view(scoped, "quest", get("quest", sensitive.quest)!)?.questions, undefined)
  assert.throws(() => submit(scoped, pending, "Yes"))
  role("owner")
  assert.throws(() => submit(member, pending, "Yes"))
  assert.throws(() => submit(scoped, ask("live", other.id), "Yes"))
  assert.throws(() => submit({ ...scoped, session: member.session }, pending, "Yes"))
  assert.throws(() => submit({ ...scoped, owner: true }, pending, "Yes"))
  assert.throws(() => allow(scoped, "answer", { ...pending, text: "Yes", project: p.id }))
  assert.throws(() => oa.runWithOwnerSocket(scoped, "say", { project: p.id, text: "Yes" }, () => {}))
  assert.throws(() => oa.runWithOwnerSocket(scoped, "answer", { ...pending, project: p.id, text: "No" },
    () => orders.answer({ ...pending, text: "Yes" })))

  async function race(target: Target, winner: Me, text: string) {
    const loser = winner === global ? scoped : global
    for (const actor of [global, scoped]) {
      const visible = view(actor, "quest", get("quest", target.quest)!)
      assert.ok(visible?.questions?.some(q => q.id === target.question && q.state === "open"))
    }
    // Both sockets pass dispatch while the question is open. Resume in both possible orders.
    const results = await Promise.allSettled([winner, loser].map(async me => {
      const input = { ...target, text: me === winner ? text : "No" }
      if (!me.owner) allow(me, "answer", input)
      await oa.runWithOwnerSocket(me, "answer", { ...input, project: p.id }, async () => {
        await Promise.resolve()
        orders.answer(input)
      })
    }))
    assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"])
    assert.throws(() => submit(winner, target, text))
    assert.equal(wakes.filter(id => id === target.question).length, 1)
    const read = () => get("quest", target.quest)!.questions![0]!
    const answer = read()
    assert.equal(answer.answer, text.trim())
    assert.ok(oa.validOwnerAnswer(target.quest, target.question))
    const receipts = privateTable<Record<string, unknown>>("owner_receipts").all().filter(r => r.question === target.question)
    assert.equal(receipts.length, 1)
    const receipt = receipts[0]!
    assert.equal(receipt.id, answer.ownerAction)
    assert.equal(receipt.actor, winner.id)
    assert.equal(receipt.project, p.id)
    assert.equal(receipt.quest, target.quest)
    assert.equal(receipt.value_hash, oa.contentHash(text.trim()))
    if (winner === scoped) {
      assert.equal(receipt.action, "project.answer")
      assert.equal(oa.directAnswerActor(answer.ownerAction!, get("quest", target.quest)!, answer, text.trim()), undefined)
      assert.equal(oa.verifiedQuestAnswer(target.quest, target.question), undefined)
    }
    const before = sent.length
    await runner.attend(p, { who: "leader", questId: target.quest })
    assert.equal(read().sent, true)
    assert.equal(sent.length, before + 1)
    assert.ok(sent[before]!.includes(text.trim()))
  }
  await race(pending, scoped, "  Proceed  ")
  await race(sensitive, global, "Delete the selected item")
  await race(ask("live"), global, "Release")
  await race(ask("money"), scoped, "Approve this estimate")
  await race(ask("delete"), scoped, "Delete this quest")
  const secret = ask("keys")
  assert.throws(() => submit(scoped, secret, "123456"))
  submit(scoped, secret, "go on without it!")
  assert.equal(get("quest", secret.quest)!.questions![0]!.answer, "Go on without it")
  assert.ok(oa.validOwnerAnswer(secret.quest, secret.question))
  const retry = ask("live", p.id, "approval")
  assert.throws(() => submit(scoped, retry, "Grant permission"))
  submit(scoped, retry, "try again!")
  assert.equal(get("quest", retry.quest)!.questions![0]!.answer, "Try again")

  // Run the permission race on the pre-feature code before loading the new reply helper.
  const { acceptProjectReply } = await import("../../src/project-answer.ts")
  const god = (to?: string) => save("message", { id: newId(), project: p.id, from: "god", asks: true, text: "Release?", at: Date.now(), to })
  function reply(me: Me, message: string, id = newId()) {
    const input = { id, project: p.id, text: "Yes", re: { message } }
    const send = () => chat.say(input, me)
    return me.owner ? oa.runWithOwnerSocket(me, "say", { project: p.id, text: input.text, replyTo: message }, send) : send()
  }
  const first = god(), mid = newId()
  await assert.rejects(reply(member, first.id))
  await reply(scoped, first.id, mid)
  await reply(scoped, first.id, mid)
  await assert.rejects(reply(global, first.id))
  assert.equal(get("message", mid)?.by, scoped.id)
  assert.equal(get("message", mid)?.projectAnswerTo, first.id)
  assert.equal(oa.verifiedOwnerNote(mid, p.id), false)
  assert.equal(all("message").filter(m => m.projectAnswerTo === first.id).length, 1)
  const second = god()
  await reply(global, second.id)
  await assert.rejects(reply(scoped, second.id))
  assert.equal(acceptProjectReply(member, p.id, god(member.id).id, "Yes", newId()), undefined)

  const stale = ask("live"), open = god()
  const delayed = oa.runWithOwnerSocket(scoped, "answer", { ...stale, project: p.id, text: "Yes" }, async () => {
    await Promise.resolve()
    orders.answer({ ...stale, text: "Yes" })
  })
  role("member")
  await assert.rejects(delayed)
  assert.throws(() => submit(scoped, stale, "Yes"))
  await assert.rejects(reply(scoped, open.id))
  await assert.rejects(reply(global, first.id))
  role("owner")
  const expired = sessions.get(scoped.session)!
  sessions.del(scoped.session)
  assert.throws(() => submit(scoped, stale, "Yes"))
  assert.throws(() => acceptProjectReply(scoped, p.id, open.id, "Yes", newId()))
  sessions.set(scoped.session, expired)
  removePerson(global, p.id, scoped.id)
  assert.throws(() => submit(scoped, stale, "Yes"))
  assert.throws(() => acceptProjectReply(scoped, p.id, open.id, "Yes", newId()))
  assert.equal(get("quest", stale.quest)!.questions![0]!.state, "open")
  console.log("Project answers passed authenticated races, receipt and delivery checks, God reply settlement and revocation.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
