/** Exercise the real feed and receipt store without a running application or real accounts. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest, Question } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-answer-visibility-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER

try {
  const { get, save, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { setProjectRole } = await import("../../src/access.ts")
  const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  const { connect, docsFor, view } = await import("../../src/shared.ts")
  const { answerQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  setAnswerHandler(undefined)
  const owner = testOwnerSession()
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  function login(id: string, name: string) {
    const email = id + "@example.invalid", hash = newId()
    save("user", { id, name, email, role: "guest", at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  const name = "Alexandra " + "Fernandes".repeat(7)
  const actor = login("private-account", name), guest = login("visitor", "Visitor")
  const p = save("project", {
    id: "bay", name: "Bay", url: "https://example.invalid/p", branch: "main", rule: "any", servers: [],
    push: "ask", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }, members: [actor.id],
  })
  setProjectRole(owner, p.id, actor.id, "owner", 0)
  const prompt: Question = {
    id: "secret", n: 1, who: "leader", thread: "t", server: "s", at: 1, state: "open", kind: "asked",
    about: "keys", parts: [{ text: "API key?", choices: ["private-choice"] }],
  }
  const forged = [{ name: "Impostor", role: "global", action: "corrected", at: 1 }] as const
  const old = { ...prompt, id: "legacy", n: 2, state: "answered", by: "owner", answer: "Historical",
    answerAttribution: [...forged] } satisfies Question
  const hidden = { ...prompt, id: "closed", n: 3, state: "closed", ownerAction: "private-id",
    answerActions: ["private-id"], answerAttribution: [...forged],
    correction: { note: "private-note", text: "private-old", revision: 2 } } as unknown as Question
  const q = save("quest", { id: "q", project: p.id, n: 1, title: "Launch", goal: "Launch", round: 1,
    state: "planning", at: 1, questions: [{ ...prompt, answerAttribution: [...forged] }, old, hidden] })
  const read = () => get("quest", q.id)!
  const safe = (questions: Question[]) => {
    assert.doesNotMatch(JSON.stringify(questions), /private-|Impostor|ownerAction|answerActions|answerRevision|correction|value_hash/)
    assert.deepEqual(questions[0]!.parts[0]!.choices, [])
    assert.equal(questions[0]!.secret, true)
    for (const item of questions.slice(1)) assert.equal(item.answerAttribution, undefined)
  }
  const frames: string[] = [], scopedFrames: string[] = []
  const page = connect(owner, text => frames.push(text), () => {}, "")
  const scoped = connect(actor, text => scopedFrames.push(text), () => {}, "")
  const initial = (page.start.docs.quest as Quest[])[0]!.questions!
  safe(initial)
  assert.equal(initial[0]!.answerAttribution, undefined)
  assert.equal(initial[1]!.answer, "Historical")
  const open = (scoped.start.docs.quest as Quest[])[0]!.questions!
  safe(open)
  assert.deepEqual(open.map(x => x.id), [prompt.id])
  assert.equal(open[0]!.answerAttribution, undefined)
  assert.deepEqual(docsFor(guest).quest, [])
  const mark = page.mark()
  const text = "It is in the settings now"
  const target = { project: p.id, quest: q.id, question: prompt.id, text }
  const before = Date.now()
  const accept = () => runWithOwnerSocket(actor, "answer", target, () => answerQuestion(q.id, prompt.id, text, "owner"))
  assert.equal(accept().ok, true)
  const after = Date.now()
  const stored = read().questions![0]!
  assert.ok(stored.ownerAction)
  const frame = frames.map(line => JSON.parse(line)).find(f => f.kind === "quest")
  const updated: Question[] = (frame.doc ?? frame.set).questions
  safe(updated)
  assert.equal(updated[0]!.answer, text)
  const attribution = updated[0]!.answerAttribution!
  assert.equal(attribution.length, 1)
  const at = attribution[0]!.at
  assert.ok(at >= before && at <= after)
  assert.deepEqual(attribution, [{ name, role: "project", action: "answered", at }])
  assert.ok(!JSON.stringify(updated).includes(stored.ownerAction))
  assert.doesNotMatch(scopedFrames.join(""), /answerAttribution|answerActions|ownerAction|settings now|private-choice/)
  assert.ok(scopedFrames.some(line => {
    const f = JSON.parse(line)
    return f.kind === "quest" && (f.doc ? !f.doc.questions : f.drop?.includes("questions"))
  }))
  assert.equal(view(actor, "quest", read())!.questions, undefined)
  const wireQuestions = (quest: Quest) => JSON.parse(JSON.stringify(quest.questions))
  assert.deepEqual(wireQuestions(view(owner, "quest", read())!), updated)
  const api = forOwnerApi("quest", read())
  assert.doesNotMatch(JSON.stringify(api.questions), /answerAttribution|answerActions|ownerAction|correction|private-note/)
  assert.equal(api.questions![0]!.answer, text)
  page.off()
  const reconnect = connect(owner, () => {}, () => {}, mark)
  assert.ok("more" in reconnect.start)
  assert.deepEqual(wireQuestions((reconnect.start.docs.quest as Quest[])[0]!), updated)
  reconnect.off()

  setProjectRole(owner, p.id, actor.id, "member", get("project", p.id)!.peopleRev!)
  assert.throws(accept)
  assert.equal(docsFor(actor).quest[0]!.questions, undefined)
  scoped.off()
  save("user", { ...get("user", actor.id)!, name: "New name" })
  save("quest", { ...read(), state: "delivered", ended: Date.now() })
  save("project", { ...get("project", p.id)!, archived: Date.now() })
  assert.deepEqual(docsFor(actor).quest, [])
  assert.deepEqual(wireQuestions(docsFor(owner).quest[0]!), updated)
  for (const change of [{ answer: "Changed" }, { ownerAction: "private-wrong" }]) {
    const tampered = save("quest", { ...read(), questions: [{ ...stored, ...change, answerAttribution: [...forged] }] })
    const shown = forOwner("quest", tampered).questions!
    safe(shown)
    assert.equal(shown[0]!.answerAttribution, undefined)
  }
  console.log("Quest answer visibility passed for snapshots, live changes, reconnect, demotion, delivery and archive.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
