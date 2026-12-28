import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Quest } from "../../src/types.ts"
import { project } from "../made-up.ts"

const dir = mkdtempSync("/tmp/ichor-template-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.HOME = process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = "1"
try {
  const { all, listen, save, savePeople, state } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { orders } = await import("../../src/orders/brainstorm.ts")
  assert.equal(state.kind, "memory")
  const owner: Me = { id: "owner", owner: true, session: "" }
  const member: Me = { id: "member", owner: false, session: "" }
  const p = save("project", { ...project, members: [member.id] })
  const other = save("project", { ...project, id: "second", name: "OtherWorkspace" })
  const archived = save("project", { ...project, id: "old", name: "Archive", archived: 123 })
  let n = 0
  function delivered(id: string, patch: Partial<Kept> = {}) {
    return save("quest", { id, n: ++n, project: p.id, title: "Release", goal: "Publish the SDK.",
      state: "delivered", at: 1, round: 1, ...patch })
  }
  const brief = "Prepare the next SDK release."
  const checks = ["Install the package in a clean project.", "Build the sample app."]
  const wish = brief + "\n\nProof required\n- " + checks.join("\n- ")
  const reply = save("message", { id: "private", project: p.id, from: "you", ownerOnly: true, text: "PRIVATE_REPLY", at: 2 })
  const proofs = [{ id: "proof", state: "ok" as const, what: { run: "EXECUTION", why: "PROOF_DESCRIPTION" }, why: "OUTCOME" }]
  const sdk = delivered("SDK-42", {
    wish, goal: "AMENDED_GOAL with PREVIOUS_ANSWER", words: [wish, "PRIVATE_WORDS"], media: ["MEDIA"],
    posting: { notes: 0 }, notes: [reply.id], better: [{ at: 2, text: "AMENDMENT", words: reply.text, notes: [reply.id] }],
    questions: [{ id: "question", n: 1, at: 2, server: "SERVER", thread: "THREAD", who: "leader", kind: "approval",
      about: "live", parts: [{ text: "PROMPT", choices: [] }], state: "answered", answer: "PREVIOUS_ANSWER",
      correction: { note: reply.id, text: "CORRECTION", revision: 2 }, answerActions: ["RECEIPT"] }],
    events: [{ at: 3, what: "decision", decision: { action: "push", actor: { role: "global", id: "owner", name: "APPROVER" } } }],
    proofs, evidence: ["EVIDENCE"], asked: [{ of: 1, what: "PROMISE", there: true, saw: "OBSERVATION" }],
    report: { short: "SHORT", text: "REPORT", suggests: [] }, built: "BUILT", commit: "COMMIT", pushed: 3, anyway: true,
  })
  const ordinary = delivered("ordinary", { notes: ["public"], questions: sdk.questions })
  save("message", { id: "public", project: p.id, from: "you", text: "PUBLIC_NOTE", at: 1 })
  function task(q: Quest, number: number, done_means: string, why: string) {
    const t: KeptTask = { id: q.id + "-" + number, quest: q.id, n: number, title: "TITLE", brief: "TASK_BRIEF",
      done_means, prove: [{ run: "COMMAND", why }, { page: "PAGE" }, { picture: "PICTURE" }],
      agentProve: [{ why: "AGENT_RESULT", run: "AGENT_COMMAND" }], proofs, result: "RESULT", summary: "SUMMARY",
      notes: ["TASK_NOTE"], after: [], state: "done", tries: 1 }
    save("task", t)
  }
  task(sdk, 1, "EXTRA_CRITERION", "EXTRA_DESCRIPTION")
  task(ordinary, 2, "Run examples.", "Check the output.")
  task(ordinary, 1, "Install SDK.", "Run examples.")
  task(ordinary, 3, "Access 127.0.0.1", "Use OtherWorkspace.")
  task(ordinary, 4, "Use PREVIOUS_ANSWER.", "CORRECTION")
  task(ordinary, 5, "stdout: PRIVATE_OUTPUT", "Approval: GRANTED")
  const legacy = delivered("legacy-1", { goal: "Write docs." })
  const foreign = delivered("foreign", { project: other.id })
  save("message", { ...reply, id: "reverse", became: { kind: "quest", quest: "reverse-only" } })
  const denied = [
    delivered("reverse-only"), delivered("no-original", { better: sdk.better }),
    delivered("missing-note", { notes: ["gone"] }), delivered("owner-only", { notes: [reply.id] }),
    delivered("masked", { title: "To-do [PRIVATE]", goal: "To-do [PRIVATE]" }),
    delivered("unsafe", { goal: "Use 192.168.1.2" }), delivered("hidden", { goal: "Use (hidden)" }),
    delivered("ambiguous", { goal: "Improved. These newer words win over everything below that says otherwise:\n- ANSWER" }),
    delivered("archived", { project: archived.id }),
    delivered("working", { state: "working" }), delivered("taken", { undo: { state: "taken", at: 3 } }),
    delivered("bringing", { undo: { state: "bringing", at: 4 } }), delivered("pending", { backWanted: true }),
  ]
  const request = (quest: string, me = member, project = p.id) =>
    orders.brainstorm({ action: "template", ticket: "request", project, quest }, me)
  const expected = (brief: string, checks: string[]) => ({ brainstorm: { ticket: "request", output: JSON.stringify({ brief, checks }) } })
  const reject = (quest: string, me = member, project = p.id) =>
    assert.rejects(request(quest, me, project), { message: "This quest is unavailable as a template." })
  const snapshot = () => JSON.stringify([all("project"), all("quest"), all("task"), all("message"), all("todo"), all("user"),
    ...["planning", "plan_launch", "plan_release"].map(ns => privateTable(ns).entries())])
  const before = snapshot()
  let writes = 0
  const stop = listen(() => { writes++ })
  assert.deepEqual(await request(sdk.id), expected(brief, checks))
  assert.deepEqual(await request(sdk.id, owner), expected(brief, checks))
  assert.deepEqual(await request(ordinary.id), expected(ordinary.goal, ["Install SDK.", "Run examples.", "Check the output."]))
  assert.deepEqual(await request(legacy.id), expected(legacy.goal, []))
  for (const q of denied) await reject(q.id, owner, q.project)
  assert.deepEqual(await request(foreign.id, owner, other.id), expected(foreign.goal, []))
  await reject(foreign.id, member, other.id)
  await reject(foreign.id, owner, p.id)
  await reject(sdk.id, owner, other.id)
  await reject(sdk.id, owner, p.id.toUpperCase())
  await reject(sdk.id.toLowerCase())
  await reject("Q1")
  await reject(sdk.id, { ...member, id: "outsider" })
  await reject(sdk.id, { ...owner, trying: true })
  assert.equal(snapshot(), before)
  assert.equal(writes, 0)
  stop()
  savePeople(p.id, [], [])
  const revoked = snapshot()
  await reject(sdk.id)
  assert.equal(snapshot(), revoked)
  console.log("Exact SDK template, ordered task criteria, empty legacy checks, source privacy, revocation and unchanged records passed.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
