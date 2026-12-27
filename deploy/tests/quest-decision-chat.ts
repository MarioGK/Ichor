import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-decision-chat-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = "1"

try {
  const { get, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { ownerWish, testOwnerSession } = await import("../owner-fixture.ts")
  const { revokeReceipt, verifiedOwnerNote } = await import("../../src/owner-action.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { setProjectRole } = await import("../../src/access.ts")
  const { live } = await import("../../src/auth.ts")
  const owner = testOwnerSession()
  const user = save("user", { ...get("user", owner.id)!, name: "Alex" })
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const p = save("project", { id: "decision-chat", name: "Chat", url: "https://example.invalid/repo",
    branch: "main", rule: "any", servers: [], push: "ask", models, members: ["sam", "lee"] })
  let seq = 0
  const make = (state: Quest["state"]) => save("quest", {
    id: "decision-" + ++seq, n: seq, project: p.id, title: "Review", goal: "Initial goal", state, round: 1,
    at: Date.now() - 100, plan: { summary: "First version", tests: [], risks: [], assumed: [] },
  })
  const steer = (q: Quest, m: Message, action: string, extra: Message[] = []) => {
    apply(p, [m, ...extra], {
      notes: [{ id: m.id, became: "steer", quest: q.n }],
      steer: [{ note: m.id, quest: q.n, do: action, text: "untrusted summary" }],
    }, { server: "local", thread: m.id, link: "", model: models.god, started: Date.now() })
    return get("quest", q.id)!
  }
  const decisions = (q: Quest) => q.events?.flatMap(e => e.decision ? [e.decision] : []) ?? []
  for (const [state, words, action, after] of [
    ["asking", "Approve the plan for", "go", "working"],
    ["asking", "Change", "change", "planning"],
    ["push?", "Release", "push", "pushing"],
    ["working", "Stop", "stop", "stopped"],
  ] as const) {
    const q = make(state)
    const text = words + " Q" + q.n + (action === "change" ? ": add CSV export" : "")
    const m = ownerWish(p, { text })
    const result = steer(q, m, action)
    assert.equal(result.state, after)
    assert.deepEqual(decisions(result), [{ actor: { id: owner.id, name: "Alex", role: "global" }, action }])
    if (action === "change") assert.ok(result.words?.includes(text))
    // Simulate interruption between the transition and note closure.
    save("message", m)
    assert.equal(decisions(steer(q, m, action)).length, 1)
    console.log(action, after, "one decision across replay")
  }

  for (const mode of ["quoted", "wrong action", "mixed", "edited", "forged", "revoked", "demoted", "retry", "stale", "wake"]) {
    const q = make("asking")
    const text = "Approve Q" + q.n
    const m = mode === "forged" ? wish(p, { text, by: owner.id }) : ownerWish(p, {
      text: mode === "quoted" ? '"' + text + '"' : mode === "wrong action" ? "Stop Q" + q.n : text,
    })
    const extra = mode === "mixed" ? [wish(p, { text: "hello", by: "sam" })] : []
    if (mode === "edited") save("message", { ...m, text: "Go Q" + q.n })
    if (mode === "revoked") revokeReceipt(m.ownerAction!)
    if (mode === "demoted") save("user", { ...user, role: "guest" })
    if (mode === "retry") save("message", { ...m, retrySeq: 1 })
    if (mode === "stale") save("quest", { ...q, plan: { ...q.plan!, summary: "Replacement plan" } })
    if (mode === "wake") save("message", { ...m, wake: { quest: q.id, n: q.n } })
    const result = steer(q, m, "go", extra)
    assert.equal(result.state, "asking", mode)
    assert.deepEqual(decisions(result), [], mode)
    if (mode === "demoted") save("user", user)
  }
  for (const stale of [false, true]) {
    const q = make("push?")
    const ask = save("message", { id: "confirm-" + q.n, project: p.id, from: "god", asks: true,
      text: "Should I release Q" + q.n + "?", at: Date.now() })
    const m = ownerWish(p, { text: "Yes", re: { message: ask.id, from: "god", text: ask.text } })
    if (stale) save("quest", { ...q, commit: "different" })
    assert.equal(steer(q, m, "push").state, stale ? "push?" : "pushing")
  }
  const pending = make("asking")
  const approve = ownerWish(p, { text: "Approve Q" + pending.n })
  const conflicting = ownerWish(p, { text: "Stop Q" + pending.n })
  steer(pending, approve, "go")
  const settled = steer(pending, conflicting, "stop")
  assert.equal(settled.state, "working")
  assert.equal(decisions(settled).length, 1)

  const rejected = make("asking")
  const reject = ownerWish(p, { text: "Reject Q" + rejected.n })
  assert.equal(decisions(steer(rejected, reject, "stop"))[0]?.action, "reject")
  const selected = make("planning")
  const addition = ownerWish(p, { text: "Add CSV export", questChat: selected.id })
  assert.equal(decisions(steer(selected, addition, "add"))[0]?.action, "say")
  const forbidden = ownerWish(p, { text: "Stop Q" + selected.n, questChat: selected.id })
  assert.equal(steer(selected, forbidden, "stop").state, "planning")

  const review = make("judging")
  const request = ownerWish(p, { text: "Add Safari coverage", questChat: review.id })
  const reopened = steer(review, request, "add")
  assert.equal(reopened.state, "working")
  assert.ok(reopened.notes?.includes(request.id))
  assert.deepEqual(decisions(reopened), [{ actor: { id: owner.id, name: "Alex", role: "global" }, action: "say" }])
  save("message", request)
  assert.deepEqual(steer(review, request, "add").events, reopened.events)

  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  for (const id of ["sam", "lee"]) {
    const q = make("working")
    const email = id + "@example.invalid"
    save("user", { id, email, name: id, role: "guest", at: 1 })
    if (id === "lee") setProjectRole(owner, p.id, id, "owner", 0)
    sessions.set(id, { hash: id, user: id, email, via: "ts", until: Date.now() + 60_000 })
    const mid = id === "sam" ? "a".repeat(24) : "b".repeat(24)
    await orders.say({ id: mid, project: p.id, text: "Pause Q" + q.n }, live(id)!)
    const m = get("message", mid)!
    assert.equal(verifiedOwnerNote(mid, p.id), false)
    assert.deepEqual(decisions(steer(q, m, "pause")), [
      { actor: { id, name: id, role: id === "sam" ? "member" : "project" }, action: "pause" },
    ])
  }
  console.log("Verified chat controls, scoped roles, confirmations, restricted refinement and refusal cases")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
