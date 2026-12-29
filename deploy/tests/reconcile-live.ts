import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-reconcile-"))
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const { act } = await import("../../src/quests.ts")
  const live = await import("../../src/engine/live.ts")
  const { probe } = await import("../../src/going.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { save, get } = await import("../../src/store.ts")
  const p = save("project", { id: "release", name: "Release", url: "", live: "https://app.example.com/health", branch: "main",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const commit = "a".repeat(64), at = Date.now() - 2_000_000
  const why = "It is on main, but app.example.com does not answer after 30 minutes: HTTP 502"
  const timeout = (n: number, head = commit) => save("quest", {
    id: "q" + n, n, project: p.id, title: "Quest " + n, goal: "Goal " + n, at, round: 1,
    state: "stuck", pushed: at, commit: head, why, events: [{ what: "stuck", cause: "live", why, at: at + 1_800_000 }],
  })
  const verify: typeof import("../../src/git.ts").git = async (_, __, env) => {
    assert.ok(env?.COMMIT?.startsWith(env.RUN!))
    return { ready: true, ok: true, err: "", out: "@live " + env!.COMMIT }
  }
  const group = [6, 10, 17, 21].map(n => timeout(n))
  const stopped = save("quest", { ...timeout(22), state: "stopped" })
  const broken = save("quest", { ...timeout(23), broke: { at, saw: ["Sign-in failed"] } })
  const other = save("quest", { ...timeout(24), project: "elsewhere" })
  const unrelated = save("quest", { ...timeout(25), events: [{ what: "stuck", cause: "send", at }] })
  let reads = 0, pages = 0
  probe.running = async () => { reads++; return { commit } }
  trying.own = () => false
  trying.page = async () => {
    pages++
    return { at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] }
  }
  const show = () => console.log(group.map(q => {
    const cur = get("quest", q.id)!
    return [cur.n, cur.state, cur.goal, cur.events?.map(e => e.what)]
  }))
  show()
  // One member was retried by the owner while the others still show the timeout.
  await live.going(p, save("quest", { ...group[3]!, state: "going" }), verify)
  show()
  for (const q of group) {
    const done = get("quest", q.id)!
    assert.equal(done.state, "delivered", q.title)
    assert.equal(done.goal, q.goal)
    assert.deepEqual(done.events?.[0], q.events?.[0])
    await live.reconcileLive(p, done)
    assert.equal(get("quest", q.id)?.events?.filter(e => e.what === "delivered").length, 1)
  }
  for (const q of [stopped, broken, other, unrelated]) assert.deepEqual(get("quest", q.id), q)
  assert.deepEqual([reads, pages], [1, 1])

  // No owner retry, including after a restart with only stuck records.
  const pair = [timeout(30, "b".repeat(40)), timeout(31, "b".repeat(40))]
  probe.running = async () => { reads++; return { commit: "b".repeat(9) } }
  await Promise.all(pair.map(q => live.reconcileLive(p, q, verify)))
  assert.deepEqual(pair.map(q => get("quest", q.id)?.state), ["delivered", "delivered"])
  assert.deepEqual([reads, pages], [2, 2])

  const unverified = timeout(33, "c".repeat(40))
  probe.running = async () => ({ commit: unverified.commit! })
  await live.reconcileLive(p, unverified, async () => ({ ready: false, ok: false, err: "Offline", out: "" }))
  assert.deepEqual(get("quest", unverified.id), unverified, "A matching version still needs target history")
  const offline = timeout(32)
  probe.running = async () => ({ why: "Still unavailable" })
  await live.reconcileLive(p, offline)
  assert.deepEqual(get("quest", offline.id), offline)

  const pendingBack = timeout(34, "e".repeat(40))
  probe.running = async () => ({ commit: pendingBack.commit! })
  await live.reconcileLive(p, pendingBack, async (...args) => {
    save("project", { ...p, backCheck: { at, quests: [34], commit: "f".repeat(40), saw: ["Broken"] } })
    return verify(...args)
  })
  assert.equal(get("quest", pendingBack.id)?.state, "stuck", "A rollback started while Git was checking inclusion")
  save("project", p)

  const shared = "f8ee2915c615a4d510e4538e3a44bc2c80594240bb29b2c74a705528baa98ea8"
  const release = "a".repeat(64)
  let lookups = 0, included = false
  const check: typeof verify = async (_, __, env = {}) => {
    if (env.RUN) {
      assert.equal(env.RUN, release)
      return { ready: true, ok: true, err: "", out: ++lookups === 1 ? "@unknown" : `@live ${release}` }
    }
    assert.equal(env.RELEASE, release)
    assert.deepEqual(env.PREVIOUS?.split("\n"), [shared])
    return { ready: true, ok: true, err: "", out: included ? `@included ${shared}\n` : "" }
  }
  const { going, goingState } = live
  const app = save("project", { id: "app", name: "App", url: "", live: "https://app.example.com/health", branch: "main",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  probe.running = async () => ({ commit: release })
  trying.own = () => true
  trying.page = async () => ({ at: Date.now(), how: "browser", checks: [
    { what: "page", ok: true, saw: "Opened" }, { what: "signin", ok: true, saw: "Signed in" },
  ] })
  const q = save("quest", { id: "retry", n: 1, project: app.id, title: "Retry", goal: "Verify", at: 1,
    state: "going", round: 1, pushed: Date.now(), commit: "b".repeat(64) })
  await going(app, q, check)
  assert.equal(get("quest", q.id)?.state, "going")
  const poll = goingState.get(q.id)!
  poll.at -= 11_000
  await going(app, get("quest", q.id)!, check)
  assert.equal(get("quest", q.id)?.state, "delivered", "an unknown Git revision must be checked again")
  assert.equal(lookups, 2)

  const first = save("quest", { ...q, id: "23", n: 23, state: "stuck", commit: shared, pushed: 2,
    broke: { at: 3, saw: ["Page unavailable"] }, events: [{ at: 3, what: "stuck", cause: "live" }] })
  save("quest", { ...first, id: "31", n: 31 })
  save("quest", { ...first, id: "other", project: "elsewhere" })
  save("quest", { ...first, id: "unapproved", n: 32 })
  save("quest", { ...first, id: "active", state: "working" })
  save("quest", { ...first, id: "rollback", backWanted: true })
  save("quest", { ...first, id: "different", commit: "d".repeat(64) })
  const next = save("quest", { ...q, id: "next", n: 2, commit: release })
  await going(app, next, check)
  assert.equal(get("quest", "23")?.state, "stuck", "healthy release without ancestry proof")
  assert.equal(get("quest", "31")?.state, "stuck")
  // A disconnected worker can leave a plausible marker in partial output.
  // Neither recovery path may consume it or clear an earlier page warning.
  const { reconcileLive } = await import("../../src/engine/reconcile-live.ts")
  const orphan = save("quest", { ...first, id: "orphan", n: 35, events: [], broke: undefined })
  let lostReads = 0
  await reconcileLive(app, async () => {
    lostReads++
    return { ready: true, ok: true, lost: true, err: "", out: "@live " + shared }
  })
  included = true
  await going(app, save("quest", { ...next, id: "disconnected", n: 4 }), async (...args) => {
    const answer = await check(...args)
    if (!args[2]?.RELEASE) return answer
    lostReads++
    return { ...answer, lost: true }
  })
  assert.equal(lostReads, 2)
  assert.deepEqual(["orphan", "23", "31"].map(id => get("quest", id)?.state), ["stuck", "stuck", "stuck"])
  assert.deepEqual(get("quest", orphan.id), orphan)
  assert.deepEqual(get("quest", first.id), first)
  console.log("Lost Git results preserved the pending retry and both earlier page warnings.")
  await going(app, save("quest", { ...next, id: "confirmed", n: 3 }), check)
  for (const id of ["23", "31"]) {
    const done = get("quest", id)!
    assert.equal(done.state, "delivered")
    assert.equal(done.commit, shared)
    assert.equal(done.pushed, 2)
    assert.equal(done.broke, undefined)
    assert.deepEqual(done.events?.map(e => e.what), ["stuck", "resumed", "delivered"])
  }
  for (const id of ["other", "unapproved", "rollback", "different"]) assert.equal(get("quest", id)?.state, "stuck")
  assert.equal(get("quest", "active")?.state, "working")
  console.log("Retried unknown ancestry and reconciled only the approved shared release.")

  // A sibling's outstanding poll must not time out during a shared rollback.
  const takeback = await import("../../src/takeback.ts")
  const rollback = Promise.withResolvers<{ back: string }>()
  const head = "4".repeat(64), back = "5".repeat(64)
  mock.module("../../src/takeback.ts", () => ({ ...takeback, takeBack: () => rollback.promise, apart: async () => ({ head, files: [] }) }))
  const one = save("quest", { ...broken, id: "one", n: 40, commit: "6".repeat(64) })
  const two = save("quest", { ...one, id: "two", n: 41 })
  act(one, "again")
  act(two, "back")
  live.liveTiming.waitMs = 0
  trying.own = () => false
  probe.running = async () => ({ why: "Server unavailable" })
  const pollOne = going(p, get("quest", one.id)!)
  const takeBoth = going(p, get("quest", two.id)!)
  await pollOne
  rollback.resolve({ back })
  await takeBoth
  assert.deepEqual(get("project", p.id)?.backCheck?.quests, [40, 41])
  for (const id of [one.id, two.id]) {
    assert.equal(get("quest", id)?.state, "pushing", "The rolled-back quest must follow its own repair branch")
    assert.equal(get("quest", id)?.commit, head)
  }
  console.log("A late timeout left both rolled-back quests on their repair branches.")

  // The owner can request rollback while either the page or a proof is loading.
  for (const stage of ["page", "proof"]) {
    const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>()
    const hold = () => { entered.resolve(); return opened.promise }
    const race = save("project", { ...p, id: stage })
    const retry = save("quest", { ...one, project: race.id, id: "retry-" + stage,
      proofs: [{ id: "proof", what: { page: "/check" }, state: "none" }] })
    const undo = save("quest", { ...two, project: race.id, id: "undo-" + stage })
    probe.running = async () => ({ commit: retry.commit! })
    trying.page = async () => {
      if (stage === "page") await hold()
      return { at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] }
    }
    probe.page = async () => { if (stage === "proof") await hold(); return { status: 200 } }
    act(retry, "again")
    const healthy = going(race, get("quest", retry.id)!, verify)
    await entered.promise
    act(undo, "back")
    const reversing = going(race, get("quest", undo.id)!, verify)
    opened.resolve()
    await Promise.all([healthy, reversing])
    assert.equal(get("quest", retry.id)?.state, "pushing", "A late success cannot deliver a rollback sibling")
    assert.equal(get("quest", retry.id)?.proofs?.[0]?.state, "none", "The repair branch must not inherit a late page result from the reversed release")
    assert.deepEqual(get("project", race.id)?.backCheck?.quests, [40, 41])
    console.log("Shared rollback superseded a successful in-flight " + stage + " check.")
  }

  // A page check for the old address cannot confirm rollback at the new one.
  const old = get("project", p.id)!
  probe.running = async () => ({ commit: back })
  trying.page = async () => {
    save("project", { ...old, live: "https://new.example.com/health" })
    return { at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] }
  }
  await live.backTick(old)
  const changed = get("project", p.id)!
  assert.equal(changed.backCheck?.commit, back, "Changing the target keeps rollback verification pending")
  trying.page = async () => ({ at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] })
  await live.backTick(changed)
  assert.equal(get("project", p.id)?.backCheck, undefined)
  console.log("Only a page check at the current address confirmed rollback.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
