import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Quest, QuestHelp } from "../../src/types.ts"
import { checkWaitChain, resolveWaitDependency } from "../../src/wait-chain.ts"

const home = mkdtempSync("/tmp/ichor-project-recovery-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { all, get, save } = await import("../../src/store.ts")
  const stuck = await import("../../src/stuck.ts")
  const { view } = await import("../../src/shared.ts")
  const lookup = { byId: (id: string) => get("quest", id), all: () => all("quest") }
  const project = (id: string, members: string[] = []) => save("project", {
    id, name: id, url: `${home}/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", members,
    models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  const quest = (p: Project, n: number, extra: Partial<Quest> = {}) => save("quest", {
    id: `${p.id}-q${n}`, project: p.id, n, title: `${p.id} private title`, goal: "Recover", round: 1,
    at: Date.now(), state: "stuck", ...extra,
  })
  const wait = (fields: Partial<QuestHelp>): QuestHelp => ({ state: "waiting", n: 1, total: 1, reasons: [], ...fields })
  const current = (q: Quest) => get("quest", q.id)!
  const reload = (q: Quest) => save("quest", JSON.parse(JSON.stringify(current(q))))

  for (const foreignFirst of [true, false]) {
    const a = project("local-" + foreignFirst)
    const b = project("foreign-" + foreignFirst)
    const put = (p: Project) => quest(p, 1, { state: p === a ? "working" : "delivered" })
    const first = put(foreignFirst ? b : a)
    const local = foreignFirst ? put(a) : first
    const foreign = foreignFirst ? first : put(b)
    const waiting = reload(quest(a, 2, { help: wait({ after: 1 }) }))
    assert.equal(resolveWaitDependency(waiting, lookup)?.id, local.id)
    stuck.stuckTick(waiting)
    assert.deepEqual(current(waiting), waiting)
    for (const afterId of [foreign.id, "gone"]) {
      const broken = quest(a, 3, { help: wait({ after: 1, afterId }) })
      assert.equal(resolveWaitDependency(broken, lookup), undefined)
      stuck.stuckTick(broken)
      assert.notEqual(current(broken).state, "stuck")
    }
    const cycle = quest(a, 4, { help: wait({ after: 1, afterId: waiting.id }) })
    assert.equal(resolveWaitDependency(cycle, lookup)?.id, waiting.id)
    assert.equal(checkWaitChain(waiting, cycle, lookup).ok, false)
    save("quest", { ...local, state: "stopped" })
    stuck.stuckTick(reload(waiting))
    assert.notEqual(current(waiting).state, "stuck")
    assert.deepEqual(current(foreign), foreign)
    quest(a, 1, { id: a.id + "-duplicate", state: "working" })
    const ambiguous = quest(a, 5, { help: wait({ after: 1 }) })
    assert.equal(resolveWaitDependency(ambiguous, lookup), undefined)
    stuck.stuckTick(ambiguous)
    assert.notEqual(current(ambiguous).state, "stuck")
  }

  const member = { id: "reader", owner: false, session: "session" }
  const app = project("app", [member.id])
  const ichor = project("ichor")
  const remote = quest(ichor, 1, { state: "working" })
  const missing = quest(app, 2, { help: wait({ after: 1 }) })
  assert.equal(resolveWaitDependency(missing, lookup), undefined)
  stuck.stuckTick(missing)
  assert.notEqual(current(missing).state, "stuck")

  for (const state of ["delivered", "stopped"] as const) {
    const q = quest(app, state === "delivered" ? 3 : 4, {
      help: wait({ after: 1, afterId: remote.id, forIchor: true }),
    })
    save("quest", { ...remote, state: "working", fault: q.id })
    assert.equal(resolveWaitDependency(reload(q), lookup)?.id, remote.id)
    stuck.stuckTick(q)
    assert.equal(current(q).help?.state, "waiting")
    save("quest", { ...current(remote), state })
    stuck.stuckTick(reload(q))
    if (state === "delivered") assert.notEqual(current(q).state, "stuck")
    else assert.equal(current(q).help?.state, "asked")
  }
  for (const afterId of [remote.id, undefined]) {
    const invalid = quest(app, afterId ? 5 : 6, { help: wait({ after: 1, afterId, forIchor: true }) })
    assert.equal(resolveWaitDependency(invalid, lookup), undefined)
    stuck.stuckTick(invalid)
    assert.equal(current(invalid).help?.state, "asked")
  }

  const target = quest(ichor, 7, { help: wait({ state: "looking" }) })
  stuck.stuckTick(target)
  const note = get("message", stuck.wakeNoteId(target.id, 1))!
  assert.ok(stuck.isWakeActive(note))
  assert.ok(view(member, "quest", missing))
  assert.equal(view(member, "quest", target), undefined)
  assert.equal(view(member, "message", note), undefined)
  const answer = { fix: { do: "wait", minutes: 1 } }
  stuck.applyWakeAnswer(app, note, answer)
  assert.equal(await stuck.writeWakeFiles(undefined, app, note), "")
  assert.deepEqual(await stuck.buildWakeFiles(app, target, note.id, { skipRemote: true }), [])
  for (const stale of [
    { ...note, project: app.id }, { ...note, id: "wrong" }, { ...note, by: member.id },
    { ...note, quest: missing.id },
    { ...note, wake: { quest: target.id, n: 2 } },
  ]) {
    assert.equal(stuck.isWakeActive(stale), false)
    assert.doesNotMatch(stuck.formatWakeNote(stale, "/private"), /private|00-start/)
    stuck.applyWakeAnswer(ichor, stale, answer)
  }
  save("message", { ...note, project: app.id, missed: 3 })
  stuck.stuckTick(target)
  stuck.applyWakeAnswer(app, get("message", note.id)!, answer)
  stuck.applyWakeAnswer(ichor, note, answer)
  assert.deepEqual(await stuck.buildWakeFiles(ichor, target, note.id, { skipRemote: true }), [])
  assert.deepEqual(current(target), target)
  assert.equal(get("message", stuck.fixChatId(target.id, 1)), undefined)
  save("message", note)
  assert.ok(stuck.applyWakeAnswer(ichor, note, answer).ok)
  assert.deepEqual(await stuck.buildWakeFiles(ichor, target, note.id, { skipRemote: true }), [])
  const timed = reload(target)
  assert.ok(timed.help?.until && timed.help.until > Date.now())
  stuck.stuckTick(timed)
  assert.deepEqual(current(timed), timed)
  const expired = save("quest", { ...timed, help: wait({ until: Date.now() - 1 }) })
  stuck.stuckTick({ ...expired, project: app.id })
  assert.deepEqual(current(expired), expired)
  stuck.stuckTick(expired)
  assert.notEqual(current(expired).state, "stuck")
  console.log("Project waits, saved repair links, restricted recovery and timed retries passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
