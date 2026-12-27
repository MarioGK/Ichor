import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { AnswerAttribution, Question } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-answer-receipts-")
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "ada@example.invalid"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { all, get, save, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live, openKey, openTry, session } = await import("../../src/auth.ts")
  const { setProjectRole } = await import("../../src/access.ts")
  const oa = await import("../../src/owner-action.ts")
  const { answerQuestion, setAnswerHandler, markQuestionSent } = await import("../../src/ask.ts")
  const { ensureRepeatMessage, buildSettledRepeat } = await import("../../src/answer-repeat.ts")
  const { finishOrQueueCorrectionAfterSend, markCorrectionSent } = await import("../../src/answer-delivery.ts")
  const { applySettledCorrection } = await import("../../src/decide.ts")
  setAnswerHandler(undefined)
  const receipts = privateTable<{ id: string; actor: string; meta: string; at: number; value_hash: string; revoked: number }>("owner_receipts")
  const quest = (id: string) => get("quest", id)!
  const item = (id: string) => quest(id).questions![0]!
  const read = (id: string) => oa.verifiedAnswerAttribution(quest(id), item(id))
  const snapshot = () => ({
    quests: all("quest"), projects: all("project"), messages: all("message"), receipts: receipts.entries(),
    expected: all("quest").map(q => ({ id: q.id, records: read(q.id), links: item(q.id).answerActions })),
  })
  if (process.argv[2] === "restore") {
    const saved: ReturnType<typeof snapshot> = await Bun.stdin.json()
    for (const p of saved.projects) save("project", p)
    for (const q of saved.quests) save("quest", q)
    for (const m of saved.messages) save("message", m)
    for (const [id, r] of saved.receipts) receipts.set(id, r)
    assert.equal(all("user").length, 0)
    for (const { id, records, links } of saved.expected) {
      assert.deepEqual(read(id), records)
      assert.deepEqual(item(id).answerActions, links)
    }
    assert.deepEqual(item("repeat").answerActions!.map(id => receipts.get(id)!.actor), ["ada", "ada", "ada"])
    console.log("PASS accepted answer and correction history survived reload without sessions or profiles")
  } else {
    function signIn(id: string, name: string) {
      const hash = newId(), email = id + "@example.invalid"
      save("user", { id, name, email, role: id === "ada" ? "owner" : "guest", at: 1 })
      privateTable("sessions").set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 60_000 })
      return live(hash)!
    }
    const ada = signIn("ada", "Ada"), bo = signIn("bo", "Bo"), cy = signIn("cy", "Cy")
    for (const id of ["left", "right"]) {
      save("project", { id, name: id, url: "https://example.invalid", branch: "main", rule: "any",
        servers: [], push: "ask", members: ["bo", "cy"], models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
      setProjectRole(ada, id, "bo", "owner", 0)
      setProjectRole(ada, id, "cy", "owner", get("project", id)!.peopleRev!)
    }
    function ask(id: string, project = "left", n = 1) {
      const x: Question = { id: "item-" + id, n: 1, state: "open", kind: "asked", about: "other", who: "leader",
        at: 1, server: "local", thread: id, parts: [{ text: "How should the progress report be laid out?", choices: ["List", "Table"] }] }
      save("quest", { id, n, project, title: id, goal: id, state: "paused", at: 1, round: 1, questions: [x] })
      return x
    }
    const target = (id: string, text: string) => ({ quest: id, question: item(id).id, project: quest(id).project, text })
    const send = (id: string, text: string) => answerQuestion(id, item(id).id, text, "owner").ok
    const submit = (me: Me, id: string, text: string) =>
      oa.runWithOwnerSocket(me, "answer", target(id, text), () => send(id, text))
    function expected(id: string, index: number, actor: string, name: string, role: AnswerAttribution["role"],
      action: AnswerAttribution["action"], revision: number): AnswerAttribution {
      const r = receipts.get(item(id).answerActions![index]!)!
      assert.equal(r.actor, actor)
      const meta = JSON.parse(r.meta)
      assert.deepEqual([meta.account, meta.name, meta.role, meta.action, meta.revision], [actor, name, role, action, revision])
      return { name, role, action, at: r.at }
    }

    ask("one")
    ask("two", "right")
    assert.equal(submit(bo, "one", " "), false)
    assert.equal(item("one").answerActions, undefined)
    const race = await Promise.all([bo, cy].map(me => oa.runWithOwnerSocket(me, "answer", target("one", me.id), async () => {
      await Promise.resolve()
      return send("one", me.id)
    })))
    assert.deepEqual(race, [true, false])
    assert.equal(submit(ada, "one", "late"), false)
    assert.ok(submit(cy, "two", "Table"))
    assert.equal(receipts.all().length, 2)
    const first = expected("one", 0, "bo", "Bo", "project", "answered", 1)
    assert.deepEqual(read("one"), [first])
    assert.deepEqual(read("two"), [expected("two", 0, "cy", "Cy", "project", "answered", 1)])
    assert.ok(markQuestionSent("one", item("one").id))
    assert.equal(markQuestionSent("one", item("one").id), false)
    const original = quest("one"), x = item("one")
    for (const changed of [{ ...x, answer: "fake" }, { ...x, at: 2 }, { ...x, answerRevision: 2 },
      { ...x, answerActions: item("two").answerActions, ownerAction: item("two").ownerAction }]) {
      save("quest", { ...original, questions: [changed] })
      assert.deepEqual(read("one"), [])
    }
    save("quest", { ...original, questions: [x, x] })
    assert.deepEqual(read("one"), [])
    save("quest", original)
    const row = receipts.get(x.ownerAction!)!
    for (const changed of [{ ...row, meta: "{" }, { ...row, meta: '{"via":"socket"}' }, { ...row, actor: "cy" }]) {
      receipts.set(row.id, changed)
      assert.deepEqual(read("one"), [])
    }
    receipts.set(row.id, row)
    ask("stale", "left", 2)
    oa.runWithOwnerSocket(bo, "answer", target("stale", "List"), () => {
      setProjectRole(ada, "left", "bo", "member", get("project", "left")!.peopleRev!)
      assert.equal(send("stale", "List"), false)
    })
    signIn("bo", "Renamed")
    assert.deepEqual(read("one"), [first])
    assert.equal(item("stale").state, "open")
    assert.throws(() => submit(bo, "stale", "List"))
    const orphan = oa.runWithOwnerSocket(ada, "answer", target("stale", "List"),
      () => oa.ownerActionFor("stale", item("stale").id, "List"))
    assert.ok(orphan)
    assert.deepEqual(read("stale"), [])
    const stale = quest("stale")
    save("quest", { ...stale, questions: [{ ...item("stale"), state: "answered", by: "owner", answer: "List",
      answerRevision: 1, ownerAction: orphan, answerActions: [orphan] }] })
    assert.deepEqual(read("stale"), [])
    save("quest", stale)
    assert.ok(submit(ada, "stale", "List"))
    assert.deepEqual(read("stale"), [expected("stale", 0, "ada", "Ada", "global", "answered", 1)])

    const draft = ask("repeat", "left", 3)
    const auto = buildSettledRepeat(draft, { version: 1, decision: "report-layout-v1", source: "memory", sourceId: "layout",
      revision: "1", scope: "global", project: "left", quest: "repeat", parts: draft.parts, answer: "List", reason: "Saved" }, 2)
    save("quest", { ...quest("repeat"), questions: [auto] })
    const card = ensureRepeatMessage(quest("repeat"), auto)!
    assert.deepEqual(read("repeat"), [])
    assert.ok(submit(ada, "repeat", "Table"))
    const override = expected("repeat", 0, "ada", "Ada", "global", "corrected", 2)
    assert.deepEqual(read("repeat"), [override])
    assert.equal(finishOrQueueCorrectionAfterSend("repeat", draft.id, 1, true), "queued-correction")
    assert.equal(finishOrQueueCorrectionAfterSend("repeat", draft.id, 1, true), "unchanged")
    assert.ok(markCorrectionSent("repeat", draft.id, 2))
    assert.equal(markCorrectionSent("repeat", draft.id, 2), false)
    // A previous release may have retained just the authoritative current link.
    save("quest", { ...quest("repeat"), questions: [{ ...item("repeat"), answerActions: undefined }] })
    assert.deepEqual(read("repeat"), [override])
    const note = oa.runWithOwnerSocket(ada, "say", { project: "left", text: "List", replyTo: card.id }, () => {
      const id = newId()
      const ownerAction = oa.bindOwnerNote(id, "left", "List", card.id)
      return save("message", { id, ownerAction, from: "you", by: ada.id, project: "left", note: "open", at: Date.now(),
        text: "List", re: { message: card.id, from: "god", text: card.text } })
    })
    const reply = () => applySettledCorrection(get("project", "left")!, [note])
    assert.deepEqual(reply().notices, [])
    assert.deepEqual(reply().notices, [])
    const correction = expected("repeat", 1, "ada", "Ada", "global", "corrected", 3)
    assert.equal(submit(ada, "repeat", "List"), false)
    signIn("ada", "Ada New")
    assert.ok(submit(ada, "repeat", "Table"))
    const latest = expected("repeat", 2, "ada", "Ada New", "global", "corrected", 4)
    save("quest", { ...quest("repeat"), state: "delivered" })
    assert.deepEqual(read("repeat"), [override, correction, latest])
    const prior = receipts.get(item("repeat").answerActions![0]!)!
    receipts.set(prior.id, { ...prior, value_hash: oa.contentHash("wrong") })
    assert.deepEqual(read("repeat"), [correction, latest])
    receipts.set(prior.id, prior)
    oa.revokeReceipt(note.ownerAction!)
    assert.deepEqual(read("repeat"), [override, latest])
    const source = receipts.get(note.ownerAction!)!
    receipts.set(source.id, { ...source, revoked: 0 })
    assert.deepEqual(read("repeat"), [override, correction, latest])

    const key = readFileSync(home + "/key", "utf8").trim()
    const cookieMe = (cookie: string) => session(new Request("https://example.invalid", { headers: { cookie } }))!
    ask("key", "left", 4)
    assert.throws(() => submit(cookieMe(openTry().cookie), "key", "List"))
    assert.ok(submit(cookieMe(openKey(key)!), "key", "List"))
    assert.deepEqual(read("key"), [])
    ask("api", "left", 5)
    const req = new Request("https://example.invalid", { headers: { authorization: "Bearer " + key } })
    assert.ok(oa.runWithOwnerApi(req, "answer", target("api", "List"), () => send("api", "List")))
    assert.deepEqual(read("api"), [])
    ask("unverified", "left", 6)
    privateTable("sessions").set(cy.session, { hash: cy.session, user: cy.id, email: "", via: "ts", until: Date.now() + 60_000 })
    assert.ok(submit(cy, "unverified", "List"))
    assert.deepEqual(read("unverified"), [])
    const child = Bun.spawnSync([process.execPath, import.meta.path, "restore"], {
      stdin: Buffer.from(JSON.stringify(snapshot())), stdout: "inherit", stderr: "inherit",
    })
    assert.equal(child.exitCode, 0)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
