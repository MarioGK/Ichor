import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Message } from "../../src/types.ts"
import { CHAT_PAGE } from "../../src/chat-history.ts"

const home = mkdtempSync("/tmp/ichor-answer-privacy-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER

try {
  const { save, get, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  const { connect, docsFor, older, say, view } = await import("../../src/shared.ts")
  const global = testOwnerSession()
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  function account(id: string, name: string) {
    const hash = newId(), email = id + "@example.invalid"
    save("user", { id, name, email, role: "guest", at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  const pat = account("pat", "Pat Lee"), sam = account("sam", "Sam Kay"), outside = account("out", "Alex")
  const project = "bay"
  const p = save("project", {
    id: project, name: "Bay", url: "https://example.invalid/p", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }, members: [pat.id, sam.id],
  })
  save("project", { ...p, id: "lake", name: "Lake", members: [outside.id] })
  setProjectRole(global, project, pat.id, "owner", 0)
  const ask = (fields: Partial<Message> = {}) => save("message", {
    id: newId(), project, from: "god", asks: true, text: "Which color?", at: Date.now() - 100, ...fields,
  })
  async function reply(me: Me, q: Message) {
    const id = newId(), text = "Green"
    const send = () => say(me, { id, project, text, re: { message: q.id }, media: [] })
    await (me.owner ? runWithOwnerSocket(me, "say", { project, text, replyTo: q.id }, send) : send())
    return get("message", id)!
  }
  const frames: { kind: string; doc?: Message; gone?: string }[] = []
  const socket = connect(pat, text => frames.push(JSON.parse(text)), assert.fail, "")
  const offline = connect(sam, assert.fail, assert.fail, "")
  const mark = offline.mark()
  offline.off()
  const shared = ask(), answer = await reply(pat, shared)
  const label = { name: "Pat Lee", role: "project-owner" }
  assert.deepEqual(frames.find(f => f.doc?.id === answer.id)?.doc?.conversationAnswer, label)
  const replay = connect(sam, () => {}, assert.fail, mark)
  assert.ok("more" in replay.start)
  const delta = replay.start.docs.message?.filter(m => m.id === answer.id) as Message[]
  assert.equal(delta.length, 1)
  assert.deepEqual(delta[0]?.conversationAnswer, label)
  assert.equal(delta[0]?.projectAnswerTo, undefined)
  replay.off()

  const directed = await reply(sam, ask({ to: sam.id }))
  const own = await reply(global, ask())
  const notice = ask({ ownerOnly: true, notice: { kind: "request" }, text: "Private wording" })
  const privateReply = await reply(global, notice)
  for (const me of [global, pat, sam]) {
    const snapshot = docsFor(me).message
    for (const list of [snapshot, older(me, project, Number.MAX_SAFE_INTEGER)]) {
      const find = (m: Message) => list.find(x => x.id === m.id)
      assert.deepEqual(find(answer)?.conversationAnswer, label)
      assert.equal(find(answer)?.projectAnswerTo, me === sam ? undefined : shared.id)
      assert.deepEqual(find(directed)?.conversationAnswer, { name: "Sam Kay", role: "member" })
      assert.equal(find(own)?.conversationAnswer?.role, "global-owner")
      assert.equal(!!find(privateReply), me.owner)
      assert.equal(!!find(notice), me.owner)
      assert.doesNotMatch(JSON.stringify(list), /ownerAction|@example.invalid|value_hash/)
      if (!me.owner) assert.doesNotMatch(JSON.stringify(list), /Private wording/)
    }
  }
  for (const projectMessage of [forOwner("message", own), forOwnerApi("message", own), view(global, "message", own)!]) {
    assert.equal(projectMessage.conversationAnswer?.role, "global-owner")
    assert.equal(projectMessage.ownerAction, undefined)
  }
  assert.equal(view(outside, "message", answer), undefined)
  assert.throws(() => older(outside, project, Number.MAX_SAFE_INTEGER))
  assert.equal(docsFor(outside).message.length, 0)

  // An explicit settlement survives without a display field. A quote by itself proves nothing.
  const historical = { ...answer }
  delete historical.conversationAnswer
  save("message", historical)
  assert.deepEqual(view(sam, "message", historical)?.conversationAnswer, label)
  const ambiguous = save("message", { ...historical, id: newId(), projectAnswerTo: undefined, by: sam.id })
  const foreign = ask({ project: "lake" })
  // The answer itself is unchanged. The question now cites a different workspace.
  const previousMark = socket.mark()
  frames.length = 0
  save("message", { ...shared, re: { message: foreign.id, project: foreign.project, from: "god", text: "Elsewhere" } })
  assert.equal(view(sam, "message", get("message", shared.id)!), undefined)
  assert.equal(view(sam, "message", answer)?.conversationAnswer, undefined)
  assert.ok(frames.some(f => f.doc?.id === answer.id && !f.doc.conversationAnswer))
  const refreshed = connect(pat, () => {}, assert.fail, previousMark)
  assert.ok(!("more" in refreshed.start))
  refreshed.off()
  save("message", shared)
  assert.deepEqual(view(sam, "message", historical)?.conversationAnswer, label)
  const crossed = save("message", { ...answer, id: newId(), projectAnswerTo: foreign.id, re: { ...answer.re!, message: foreign.id } })
  assert.equal(view(sam, "message", crossed), undefined)
  const unrelated = save("message", { ...answer, id: newId(), re: undefined, projectAnswerTo: undefined })
  for (const m of [ambiguous, crossed, unrelated]) {
    assert.equal(forOwnerApi("message", m).conversationAnswer, undefined)
    assert.equal(forOwner("message", m).conversationAnswer, undefined)
    assert.equal(view(sam, "message", m)?.conversationAnswer, undefined)
  }
  save("message", answer)
  for (const name of ["account@example.invalid", "token=abcdef1234567890"]) {
    const unsafe = save("message", { ...answer, conversationAnswer: { name, role: "project-owner" } })
    for (const m of [view(sam, "message", unsafe), forOwnerApi("message", unsafe)]) {
      assert.doesNotMatch(JSON.stringify(m), /@example.invalid|abcdef1234567890/)
    }
  }
  const sensitive = save("message", { ...answer, text: "token=abcdef1234567890" })
  assert.doesNotMatch(JSON.stringify(view(sam, "message", sensitive)), /abcdef1234567890/)
  save("message", answer)

  socket.off()
  const at = Date.now() + 1000
  for (let i = 0; i < CHAT_PAGE; i++) save("message", { id: newId(), project, from: "god", at: at + i, text: "Later" })
  const history = () => older(pat, project, at, answer.id).find(m => m.id === answer.id)
  frames.length = 0
  let page = connect(pat, text => frames.push(JSON.parse(text)), assert.fail, "")
  assert.ok(!page.start.docs.message?.some(m => m.id === answer.id))
  assert.equal(history()?.projectAnswerTo, shared.id)
  save("message", { ...shared, ownerOnly: true })
  assert.ok(frames.some(f => f.gone === answer.id))
  save("message", shared)
  page.off()
  page = connect(pat, text => frames.push(JSON.parse(text)), assert.fail, "")
  frames.length = 0
  const before = page.mark()
  setProjectRole(global, project, pat.id, "member", get("project", project)!.peopleRev!)
  const demoted = frames.find(f => f.doc?.id === answer.id)?.doc
  assert.deepEqual(demoted?.conversationAnswer, label)
  assert.equal(demoted?.projectAnswerTo, undefined)
  assert.equal(history()?.projectAnswerTo, undefined)
  const returned = connect(pat, () => {}, assert.fail, before)
  assert.ok(!("more" in returned.start))
  returned.off()
  removePerson(global, project, pat.id)
  assert.ok(frames.some(f => f.gone === answer.id))
  assert.equal(view(pat, "message", answer), undefined)
  assert.throws(history)
  assert.deepEqual(view(sam, "message", answer)?.conversationAnswer, label)
  page.off()
  console.log("Conversation answer visibility, history, replay and revocation passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
