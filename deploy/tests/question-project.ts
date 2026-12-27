import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Message, Project, Quest, Task } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-question-project-"))
process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = join(home, "t3")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { all, get, save, savePeople } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { ownerWish, ownerAnswer, testOwnerSession } = await import("../owner-fixture.ts")
  const { answerQuestion, recordQuestion, setAnswerHandler, ensureOpenMessages } = await import("../../src/ask.ts")
  const { runWithOwnerSocket, validOwnerAnswer, revokeReceipt } = await import("../../src/owner-action.ts")
  const { consumeDeletion } = await import("../../src/god/delete-quest.ts")
  const { createAskRunner } = await import("../../src/ask-run.ts")
  const { say, view } = await import("../../src/shared.ts")
  const { removePerson } = await import("../../src/access.ts")
  setAnswerHandler(undefined)
  const receipts = privateTable<Record<string, unknown>>("owner_receipts")
  const snapshot = () => ({
    projects: all("project"), quests: all("quest"), messages: all("message"), users: all("user"), receipts: receipts.entries(),
  })
  const left = "zeta-copper", right = "river-elm"
  const quest = (id: string) => get("quest", id)!
  const first = (id: string) => quest(id).questions![0]!
  const reply = (m: Message) => ({ message: m.id, project: m.project, from: m.from, text: m.text })

  if (process.argv[2] === "restore") {
    // The isolated store has no remote database. Restore both document and private rows in a new process.
    const saved: ReturnType<typeof snapshot> = await Bun.stdin.json()
    for (const p of saved.projects) save("project", p)
    for (const u of saved.users) save("user", u)
    for (const q of saved.quests) save("quest", q)
    for (const m of saved.messages) save("message", m)
    for (const [id, row] of saved.receipts) receipts.set(id, row)
    const a = get("project", "a")!, b = get("project", "b")!
    const sent: string[][] = []
    const runner = createAskRunner<Quest, Task>({
      patient: async () => ({ state: "busy", text: "", link: "" }),
      tellRun: async (run, words, keep, opts) => {
        const text = await words()
        if (typeof text !== "string" || !text || !await opts?.guard?.()) return false
        sent.push([run.thread, text])
        keep({ ...run, started: Date.now() })
        return true
      },
      voiceTurn: async (_r, _project, _ids, format) => format(""), halt: async () => {}, settle: async () => {}, over: r => r,
      fresh: q => get("quest", q.id), tasksOf: () => [], serverOf: r => ({ id: r.server, on: true, ssh: null }),
      wakeQuest() {}, wakeTask() {}, clearLook() {}, clearTaskWait() {},
      branchOf: () => "main", hash: s => s, message: String, quietMs: 1000,
    })
    const target = { who: "leader" as const, questId: left }
    const receipt = first(left).ownerAction
    assert.ok(receipt && validOwnerAnswer(left, first(left).id))
    await runner.attend(b, target)
    assert.deepEqual(sent, [])
    runner.tickQuest(quest(left))
    await runner.attend(a, target)
    await runner.attend(a, target)
    assert.deepEqual(sent, [["thread-a", "copper only"]])
    assert.equal(first(left).ownerAction, receipt)
    assert.equal(first(left).sent, true)
    assert.equal(first(right).state, "open")
    const note = get("message", "remove-right")!
    assert.ok(consumeDeletion(b, note))
    assert.ok(consumeDeletion(b, note))
    assert.equal(get("quest", right), undefined)
    assert.equal(quest(left).project, a.id)
    assert.deepEqual(all("message").filter(m => m.text === "Deleted quest 1.").map(m => m.project), [b.id])
    console.log("PASS restart preserved the receipt, one delivery to thread-a, one deletion confirmation in b")
  } else {
    const me = testOwnerSession()
    function make(id: string, key: string) {
      const p = save("project", { id, name: id, url: "https://example.invalid", branch: "main", rule: "any",
        servers: [], push: "ask", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
      const run = { server: "offline", thread: "thread-" + id, started: 1, model: "m", link: "" }
      const q = save("quest", { id: key, project: id, n: 1, title: key, goal: key, state: "planning", round: 1, at: 1, leader: run })
      const request = { who: "leader" as const, run, kind: "asked" as const, about: "other" as const, parts: [{ text: "Which?", choices: [] }] }
      const rec = recordQuestion(q, request)
      assert.equal(recordQuestion(q, request).question.id, rec.question.id)
      return p
    }
    const a = make("a", left), b = make("b", right)
    const askA = get("message", "ask-" + first(left).id)!, askB = get("message", "ask-" + first(right).id)!
    const submit = (id: string, m: Message) => answerQuestion(id, first(id).id, m.text, "owner", undefined, m.id)
    const wrong = ownerWish(a, { text: "foreign", re: reply(askB) })
    assert.equal(submit(left, wrong).ok, false)
    assert.equal(submit(right, wrong).ok, false)
    assert.equal(ownerAnswer(left, first(right).id, "wrong").ok, false)
    assert.equal(runWithOwnerSocket(me, "answer", { project: b.id, quest: left, question: first(left).id, text: "wrong" },
      () => answerQuestion(left, first(left).id, "wrong", "owner")).ok, false)
    const member = { id: "member", owner: false, session: "member-session" }
    privateTable<Record<string, unknown>>("sessions").set(member.session, {
      hash: member.session, user: member.id, email: "m@example.invalid", via: "ts", until: Date.now() + 60_000,
    })
    save("user", { id: member.id, role: "guest", name: "M", email: "m@example.invalid", at: 1 })
    savePeople(a.id, [member.id], [])
    const personal = save("message", { id: "personal", project: a.id, from: "god", to: member.id, asks: true, text: "Tea?", at: 2 })
    const response = { id: "tea", project: a.id, text: "Yes", media: [], re: { message: personal.id } }
    assert.equal(view(member, "message", askB), undefined)
    assert.equal(view(member, "message", { ...askA, id: "private", ownerOnly: true }), undefined)
    await say(member, response)
    assert.equal(get("message", response.id)?.re?.message, personal.id)
    assert.equal(submit(left, get("message", response.id)!).ok, false)
    removePerson(me, a.id, member.id)
    assert.equal(view(member, "message", personal), undefined)
    await assert.rejects(say(member, { ...response, id: "after-removal" }))
    const revoked = ownerWish(a, { text: "expired", re: reply(askA) })
    revokeReceipt(revoked.ownerAction!)
    assert.equal(submit(left, revoked).ok, false)

    const stale = ownerWish(b, { text: "Delete this quest", re: reply(askB) })
    save("message", { ...askB, text: "Changed confirmation" })
    consumeDeletion(b, stale)
    assert.ok(quest(right))
    save("message", askB)
    for (const m of [ownerWish(b, { text: "> Delete quest 1" }), ownerWish(b, { text: "Delete quest 1", re: reply(askA) }),
      save("message", { ...stale, id: "forged", by: member.id, text: "Delete quest 1" })]) {
      consumeDeletion(b, m, [1])
      assert.ok(quest(right))
    }
    const mismatched = ownerWish(a, { text: "different question", re: reply(askA) })
    const before = quest(left)
    const second = { ...first(left), n: 2, id: "separate-request", thread: "separate-thread" }
    save("quest", { ...before, questions: [...before.questions!, second] })
    assert.equal(answerQuestion(left, second.id, mismatched.text, "owner", undefined, mismatched.id).ok, false)
    save("quest", before)
    const answer = ownerWish(a, { text: "copper only", re: reply(askA) })
    const outcomes = await Promise.all([left, right, left].map(id => Promise.resolve().then(() => submit(id, answer).ok)))
    assert.deepEqual(outcomes, [true, false, false])
    const original = quest(left), item = first(left)
    for (const change of [{ thread: "thread-b" }, { answerRevision: 7 }]) {
      save("quest", { ...original, questions: [{ ...item, ...change }] })
      assert.equal(validOwnerAnswer(left, item.id), false)
    }
    save("quest", original)
    const foreign = quest(right)
    save("quest", { ...foreign, questions: [{ ...item, id: first(right).id }] })
    assert.equal(validOwnerAnswer(right, first(right).id), false)
    save("quest", { ...foreign, leader: undefined })
    ensureOpenMessages(quest(right))
    ownerWish(b, { id: "remove-right", text: "Delete quest 1" })
    const child = Bun.spawnSync([process.execPath, import.meta.path, "restore"], {
      stdin: Buffer.from(JSON.stringify(snapshot())), stdout: "inherit", stderr: "inherit",
    })
    assert.equal(child.exitCode, 0)
    save("quest", { ...foreign, leader: undefined })
    assert.ok(ownerAnswer(right, first(right).id, "Reject and delete this quest").ok)
    assert.equal(ownerAnswer(right, askB.question!, "Reject and delete this quest").ok, false)
    assert.equal(get("quest", right), undefined)
    assert.equal(first(left).answer, "copper only")
    console.log("PASS simultaneous Q1 requests, revoked access, stale confirmations and duplicate direct answers")
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
