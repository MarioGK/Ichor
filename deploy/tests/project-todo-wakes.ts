import { deepStrictEqual, doesNotMatch, equal, match, throws } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { liveProof } from "../../src/live-proof.ts"
import type { Todo } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-project-todo-wakes-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  await import("../../src/god.ts")
  const { all, get, remove, save, savePeople } = await import("../../src/store.ts")
  const { formatTodoPromptLine, setOwnerTodo, todosDue, todoWakeId } = await import("../legacy-todos.ts")
  const { view } = await import("../../src/shared.ts")
  const now = Date.UTC(2026, 11, 26)
  const project = (id: string) => save("project", {
    id, name: id, url: "https://example.invalid/project.git", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" },
  })
  const a = project("alpha"), b = project("beta")
  const quest = (project: string, title: string) => save("quest", {
    id: project + "-one", project, title, goal: title, n: 1, state: "working", round: 1, at: now,
  })
  const qa = quest(a.id, "Local report"), qb = quest(b.id, "Private beta report")
  const todo = (id: string, fields: Partial<Todo>) => save("todo", {
    id, project: a.id, text: id, by: "god", state: "open", at: now, changed: now, order: 1, ...fields,
  })
  const current = (t: Todo) => get("todo", t.id)!
  const scans = async () => (await Promise.all([1, 2, 3].map(() => Promise.resolve().then(() => todosDue(now))))).flat()
  function reopen() {
    for (const kind of ["project", "quest", "todo", "message"] as const) {
      const docs = all(kind)
      for (const doc of docs) remove(kind, doc.id)
      for (const doc of docs.reverse()) save(kind, JSON.parse(JSON.stringify(doc)))
    }
  }

  throws(() => setOwnerTodo({ project: a.id, text: "Wrong project", when: { after: qb.id } }, now), /this workspace/)
  const source = save("message", { id: "source", project: b.id, from: "you", text: "Private beta words", at: now })
  const after = todo("after", { when: { after: qa.id }, from: source.id })
  const tracked = todo("tracked", { when: { with: qa.id } })
  const other = todo("other", { project: b.id, when: { after: qb.id } })
  const crossed = [
    todo("wrong-after", { when: { after: qb.id } }),
    todo("wrong-with", { when: { with: qb.id } }),
    todo("wrong-live", { due: { why: "live", at: now, quest: qb.id } }),
    todo("wrong-stop", { due: { why: "stopped", at: now, quest: qb.id } }),
    todo("stale", { due: { why: "live", at: now, quest: "absent" } }),
  ]
  for (const t of crossed) doesNotMatch(formatTodoPromptLine(t, "UTC"), /quest 1|is live|was delivered|was answered|was stopped/)
  deepStrictEqual(await scans(), [])
  save("quest", { ...qa, state: "delivered", ended: now })
  const live = await scans()
  equal(live.length, 1)
  equal(live[0]!.id, todoWakeId(after.id, `live:${qa.id}`))
  match(live[0]!.text, /was delivered/)
  equal(current(tracked).closed, "Quest 1 was delivered")
  match(formatTodoPromptLine(current(after), "UTC"), /quest 1 was delivered/)
  doesNotMatch(live[0]!.text, /Private beta/)
  equal(current(tracked).state, "done")
  deepStrictEqual(current(other), other)
  deepStrictEqual(get("quest", qb.id), qb)

  // Interrupt both sides of a write. The first note survived without its pointer.
  save("todo", after)
  const pending = todo("pending", { when: { after: qa.id }, due: { at: now, why: "live", quest: qa.id } })
  reopen()
  deepStrictEqual((await scans()).map(m => m.id), [todoWakeId(pending.id, `live:${qa.id}`)])
  equal(current(after).due?.note, live[0]!.id)
  save("quest", { ...qb, state: "stopped", ended: now })
  const stop = await scans()
  deepStrictEqual(stop.map(m => m.id), [todoWakeId(other.id, `stopped:${qb.id}:${now}`)])
  const foreign = stop[0]!
  equal(foreign.todo?.why, "stopped")
  const before = JSON.stringify([current(other), foreign])
  const wrongNote = todo("wrong-note", { due: { at: now, why: "stopped", quest: qa.id, note: foreign.id } })
  setOwnerTodo({ id: wrongNote.id, state: "done" }, now)

  for (const kind of ["quest", "steer", "answer", "same"] as const) {
    const pickup = kind === "same"
    const note = pickup ? todoWakeId(kind, `pickup:${kind}`) : "wake-" + kind
    todo(kind, { by: "you", pickup: pickup || undefined, due: { why: "now", at: now, note } })
    save("message", {
      id: note, project: a.id, from: "you", text: kind, at: now, todo: { id: kind, why: "now" }, note: "done",
      became: kind === "answer" ? { kind } : { kind, quest: qb.id },
    })
    if (kind === "answer") save("message", {
      id: `reply-${note}-1`, project: b.id, from: "god", text: "Private beta reply", at: now, asks: false,
    })
  }
  const crossedWake = todo("crossed-wake", { due: { at: now, why: "now", note: "foreign-answer" } })
  save("message", {
    id: "foreign-answer", project: b.id, from: "you", text: "Private answer", at: now, note: "done",
    todo: { id: crossedWake.id, why: "now" }, became: { kind: "dropped", why: "Private reason" },
  })
  const collision = todo("collision", { by: "you", pickup: true })
  const occupied = save("message", {
    id: todoWakeId(collision.id, `pickup:${collision.id}`), project: b.id, from: "you", text: "Private pickup",
    at: now, note: "open", todo: { id: collision.id, why: "now" },
  })
  reopen()
  deepStrictEqual(await scans(), [])
  for (const t of crossed) deepStrictEqual(current(t), t)
  for (const id of ["quest", "steer", "answer", "same"]) {
    equal(get("todo", id)?.state, "open")
    equal(get("todo", id)?.when, undefined)
  }
  deepStrictEqual(current(crossedWake), crossedWake)
  deepStrictEqual(current(collision), collision)
  deepStrictEqual(get("message", occupied.id), occupied)
  equal(JSON.stringify([current(other), get("message", foreign.id)]), before)

  // Only beta's own delivery can supersede its pending stop wake.
  const delivered = save("quest", { ...qb, state: "delivered", ended: now })
  deepStrictEqual((await scans()).map(m => m.id), [todoWakeId(other.id, `live:${qb.id}`)])
  equal(get("message", foreign.id)?.note, "done")
  equal(current(other).due?.why, "live")
  deepStrictEqual(get("quest", qb.id), delivered)
  for (const t of crossed) deepStrictEqual(current(t), t)
  const lost = todo("lost", { when: { after: "missing" } })
  deepStrictEqual((await scans()).map(m => m.id), [todoWakeId(lost.id, "stopped:missing:0")])
  reopen()
  deepStrictEqual(await scans(), [])

  // Delivery remains the single trigger even for reports and previous targets.
  const target = "https://app.example.invalid/health", commit = "a".repeat(40)
  save("project", { ...a, live: target })
  for (const [n, outcome] of [[2, "is live"], [3, "was delivered"], [4, "was answered"]] as const) {
    const q = save("quest", { ...qa, n, id: "wake-" + n, state: "delivered", ended: now, commit,
      liveProof: liveProof(commit, now, n === 3 ? target + "?old" : target),
      ...(n === 4 && { report: { text: "Findings", short: "Results", suggests: [] } }) })
    const watch = todo("watch-" + n, { when: { with: q.id } })
    const follow = todo("follow-" + n, { when: { after: q.id } })
    const wakes = await scans()
    equal(wakes.length, 1)
    equal(wakes[0]!.id, todoWakeId(follow.id, `live:${q.id}`))
    equal(current(follow).due?.why, "live")
    equal(current(follow).due?.at, now)
    equal(current(watch).closed, `Quest ${n} ${outcome}`)
    match(wakes[0]!.text, new RegExp(outcome))
    match(formatTodoPromptLine(current(follow), "UTC"), new RegExp(outcome))
    deepStrictEqual(await scans(), [])
  }
  const user = save("user", { id: "member", name: "Member", email: "member@test.invalid", role: "guest", at: now })
  savePeople(a.id, [user.id], [])
  const me = { id: user.id, owner: false, session: "member" }
  equal(view(me, "quest", qa)?.id, qa.id)
  equal(view(me, "quest", qb), undefined)
  equal(view(me, "todo", current(after)), undefined)
  equal(view(me, "message", live[0]!), undefined)
  console.log("Two Q1s, local delivery and stop, crossed links, serialized replay and member privacy passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
