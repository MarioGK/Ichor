import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { formatDeadline } from "../../src/quest-deadline.ts"
import type { Quest } from "../../src/types.ts"
import { project } from "../made-up.ts"

const home = mkdtempSync("/tmp/ichor-alert-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, listen, remove, save, saveDeadline, saveDeadlineAlert, saveQuiet, show } = await import("../../src/store.ts")
  const { reconcileDeadlineAlerts: reconcile } = await import("../../src/deadline-alerts.ts")
  const { connect, docsFor, older, view } = await import("../../src/shared.ts")
  const { search } = await import("../../src/search.ts")
  const { deletedQuests } = await import("../../src/deleted-quests.ts")
  const minute = 60_000, now = Math.floor(Date.now() / minute) * minute
  const target = { at: now + 10 * minute, zone: "America/Sao_Paulo" }
  save("project", { ...project, members: ["member", "manager"], owners: ["manager"] })
  const base: Quest = { id: "release", project: project.id, n: 42, at: now, pushed: now, state: "going",
    title: "Release", goal: "", round: 1, priority: "high", events: [{ what: "posted", at: now }] }
  function history(duration: number) {
    for (const q of all("quest")) if (q.id.startsWith("history-")) remove("quest", q.id)
    for (let n = 1; n <= 6; n++) {
      const ended = now - n * 180 * minute, pushed = ended - duration * minute, at = pushed - minute
      save("quest", { ...base, id: `history-${duration}-${n}`, n, at, pushed, ended, state: "delivered",
        events: [{ what: "posted", at }, { what: "delivered", at: ended }] })
    }
  }
  history(22)
  save("quest", base)
  const read = () => get("quest", base.id)!
  const warnings = () => all("message").filter(m => m.notice?.kind === "warning")
  const owner = { id: "owner", owner: true, session: "" }
  const readers = [{ ...owner, trying: true as const }, ...["manager", "member"].map(id => ({ id, owner: false, session: "" }))]
  const frames: string[] = []
  const sockets = readers.map(me => connect(me, frame => frames.push(frame), () => {}, ""))
  const marks = sockets.map(s => s.mark())
  const stale = saveDeadline(base.id, 0, target)
  let writes = 0
  const off = listen(c => { if (c.kind === "quest" || c.kind === "message") writes++ })
  await Promise.all(Array.from({ length: 8 }, async () => { await Promise.resolve(); reconcile(now) }))
  const first = read(), alert = first.deadlineAlert!
  assert.equal(alert.episode, 1)
  assert.equal(alert.late, true)
  assert.ok(alert.forecastAt! > target.at)
  assert.equal(warnings().length, 1)
  const warning = warnings()[0]!
  assert.equal(warning.at, alert.warnedAt)
  assert.equal(warning.ownerOnly, true)
  assert.equal(warning.from, "god")
  assert.equal(warning.notice?.quest, base.id)
  assert.ok(warning.text.includes(formatDeadline(target)))
  assert.ok(warning.text.includes(formatDeadline({ ...target, at: alert.forecastAt! })))
  assert.equal(warning.asks, undefined)
  assert.equal(writes, 2)
  reconcile(now)
  assert.equal(writes, 2)
  assert.equal(saveDeadlineAlert(stale, alert), undefined)
  off()
  console.log(warning.id, warning.text, "writes after repeated observations", writes)

  for (const [i, me] of readers.entries()) {
    const resumed = connect(me, () => {}, () => {}, marks[i])
    const docs = docsFor(me)
    assert.ok(docs.quest.some(q => q.id === base.id))
    assert.equal(view(me, "message", warning), undefined)
    const visible = [docs, resumed.start, older(me, project.id, now + minute), search(me, { text: "forecast" })]
    assert.doesNotMatch(JSON.stringify(visible), /"deadline(?:Rev|Alert)?"|deadline-alert-|America\/Sao_Paulo/)
    resumed.off()
    sockets[i]!.off()
  }
  assert.doesNotMatch(frames.join(""), /"deadline(?:Rev|Alert)?"|deadline-alert-|America\/Sao_Paulo/)
  assert.equal(docsFor(owner).message.filter(m => m.id === warning.id).length, 1)

  for (const replace of [save, show, saveQuiet]) assert.deepEqual(replace("quest", stale).deadlineAlert, alert)
  // Only the quest reached disk. Recover its exact message even at a later clock step.
  remove("message", warning.id)
  reconcile(now + minute)
  assert.deepEqual(warnings(), [warning])
  // Only the message reached disk. Restore the same target revision without an observation.
  remove("quest", base.id)
  save("quest", base)
  saveDeadline(base.id, 0, target)
  reconcile(now + minute)
  assert.equal(read().deadlineAlert?.warnedAt, warning.at)
  assert.deepEqual(warnings(), [warning])
  for (const state of ["paused", "asking", "stuck"] as const) {
    save("quest", { ...base, state })
    reconcile(now)
    assert.deepEqual(JSON.parse(JSON.stringify(read().deadlineAlert)), { rev: 1, episode: 1, late: true, warnedAt: warning.at })
  }
  save("quest", base)
  history(22)
  reconcile(now)
  assert.deepEqual(warnings(), [warning])
  history(2)
  reconcile(now)
  assert.equal(read().deadlineAlert?.late, false)
  history(22)
  reconcile(now)
  assert.equal(read().deadlineAlert?.episode, 2)
  assert.equal(new Set(warnings().map(m => m.id)).size, 2)
  assert.deepEqual(read().events, base.events)
  assert.equal(read().priority, base.priority)
  console.log("Recovered both partial writes, then rearmed", warnings().map(m => m.id))

  const previous = read()
  assert.equal(saveDeadline(base.id, 1, { ...target, at: target.at + minute }).deadlineAlert, undefined)
  assert.equal(saveDeadlineAlert(previous, alert), undefined)
  reconcile(now)
  assert.equal(read().deadlineAlert?.rev, 2)
  assert.equal(read().deadlineAlert?.episode, 1)
  assert.equal(warnings().length, 3)
  saveDeadline(base.id, 2, null)
  for (const replace of [save, show, saveQuiet]) {
    const q = replace("quest", previous)
    assert.equal(q.deadline, null)
    assert.equal(q.deadlineAlert, undefined)
  }
  saveDeadline(base.id, 3, target)
  for (const state of ["stopped", "delivered"] as const) {
    save("quest", { ...base, state })
    reconcile(now)
    assert.equal(read().deadlineAlert, undefined)
  }
  save("quest", base)
  deletedQuests().set(base.id, { project: base.project, n: base.n })
  reconcile(now)
  assert.equal(read().deadlineAlert, undefined)
  assert.equal(warnings().length, 3)
  console.log("Private on initial, live and resumed feeds. Clear, replacement, terminal and deletion guards passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
