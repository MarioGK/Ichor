import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { spyOn } from "bun:test"
import type { Me } from "../../src/auth.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Undo } from "../../src/types.ts"
import { BALANCED } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-back-preview-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const store = await import("../../src/store.ts")
  assert.equal(store.state.kind, "memory")
  const git = await import("../../src/git.ts")
  const release = await import("../../src/takeback.ts")
  const engine = await import("../../src/engine/orders.ts")
  const { takeOut } = await import("../../src/engine/undo.ts")
  const { orders } = await import("../../src/orders/quest.ts")
  const { changesRoute } = await import("../../src/changes/route.ts")
  const { save, get } = store
  const owner: Me = { id: "owner", owner: true, session: "phone" }
  const guest: Me = { id: "guest", owner: false, session: "guest" }
  for (const id of ["owner", "other", "guest"]) save("user", {
    id, role: id === "guest" ? "guest" : "owner", name: id, email: id + "@example.invalid", at: 1,
  })
  const p = save("project", { id: "roads", name: "Roads", branch: "main", url: "https://example.invalid/roads",
    live: "https://example.invalid/live", push: "ask", rule: "any", servers: [], models: BALANCED })
  const base = "a".repeat(40), tip = "b".repeat(40), commit = "c".repeat(40)
  const quest = (n: number, patch: Partial<Kept> = {}) => save("quest", {
    id: "road-" + n, n, project: p.id, title: "Route " + n, goal: "Map route " + n, built: "Drivers can save routes.",
    state: "delivered", round: 1, at: n, pushed: n, base, tip, commit, ...patch,
  } as Kept) as Kept
  const q = quest(1, { pushed: 4 })
  const report = quest(2, { report: { short: "", text: "", suggests: [] }, commit: "2".repeat(40) })
  const missing = quest(3, { commit: undefined })
  const stopped = quest(4, { state: "stopped", commit: undefined })
  const current = (item = q) => get("quest", item.id) as Kept
  const decisions = (item = q) => current(item).events?.filter(e => e.decision) ?? []
  const request = (item: Kept, me?: Me, method = "GET") => {
    const url = new URL("https://example.invalid/changes/" + item.id + "/takeback-preview")
    return changesRoute(new Request(url, { method }), url, me)
  }
  const open = async (item = q, me = owner) => {
    const response = await request(item, me)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "no-store")
    return await response.json() as { undo: Undo; token?: string }
  }
  const send = async (text: string, item = q, me = owner) => orders.quest({ id: item.id, what: "back", text }, me)
  let main = commit, mode = "yes", data = false, mutations = 0
  const reads = spyOn(git, "git").mockImplementation(async (_, script, env, disposable) => {
    if (!disposable || /git (push|update-ref)\b/.test(script)) mutations++
    const file = Buffer.from(data ? "migrations/routes.sql" : "routes.css").toString("base64")
    const out = [`@main ${main}`, `@range ${base} ${env?.TIP || tip}`, "@landed", "@can " + mode,
      `@file 0 0 p${file} o d`, "@done"].join("\n")
    return { ready: true, ok: true, err: "", out: mode === "taken" ? `@main ${main}\n@taken ${main}` : mode === "wait" ? "" : out }
  })
  const posts = spyOn(engine, "post")
  const releases = spyOn(release, "takeBack").mockImplementation(async () => ({ back: "e".repeat(40) }))
  const saves = spyOn(store, "save"), quiet = spyOn(store, "saveQuiet")
  let changes = 0
  store.listen(() => { changes++ })
  const reset = () => { saves.mockClear(); quiet.mockClear(); changes = 0 }
  const unchanged = () => {
    assert.equal(changes, 0)
    assert.deepEqual([saves.mock.calls.length, quiet.mock.calls.length, decisions().length, mutations,
      posts.mock.calls.length, releases.mock.calls.length], [0, 0, 0, 0, 0, 0])
  }

  assert.equal((await request(q)).status, 401)
  assert.equal((await request(q, guest)).status, 404)
  assert.equal((await request(q, { ...guest, owner: true })).status, 404)
  assert.equal((await request(q, { ...owner, trying: true })).status, 404)
  assert.equal((await request(q, owner, "POST")).status, 405)
  for (const item of [report, missing, stopped]) assert.equal((await request(item, owner)).status, 404)
  unchanged()
  save("project", { ...p, archived: 1 })
  reset()
  assert.equal((await request(q, owner)).status, 404)
  unchanged()
  save("project", p)
  reset()
  assert.equal(reads.mock.calls.length, 0)
  for (mode of ["taken", "wait"]) assert.equal((await open()).token, undefined)
  mode = "yes"
  const first = await open()
  assert.ok(first.token)
  assert.equal(first.undo.found?.data, "no")
  assert.deepEqual(first.undo.found?.newer, [])
  await send("")
  await send("no")
  await assert.rejects(send("yes\n" + first.token, q, guest))
  await assert.rejects(send("yes\n" + first.token, q, { ...owner, id: "other" }))
  await assert.rejects(send("quest\n" + first.token))
  await assert.rejects(send("yes\nmissing"))
  const expiring = await open()
  const clock = spyOn(Date, "now").mockReturnValue(expiring.undo.at + 360_000)
  try { await assert.rejects(send("yes\n" + expiring.token)) } finally { clock.mockRestore() }
  main = "d".repeat(40)
  await assert.rejects(send("yes\n" + first.token))
  unchanged()

  const stale = await open()
  const later = quest(5, { commit: main, after: [1] })
  reset()
  await assert.rejects(send("yes\n" + stale.token, later))
  await assert.rejects(send("yes\n" + stale.token))
  data = true
  const dependent = await open()
  assert.equal(dependent.undo.found?.data, "yes")
  assert.deepEqual(dependent.undo.found?.newer.map(o => o.n), [5])
  unchanged()
  save("quest", { ...later, after: undefined })
  const retained = await open()
  save("quest", { ...current(later), built: "Drivers can export routes." })
  reset()
  await assert.rejects(send("yes\n" + retained.token))
  const unavailable = await open()
  mode = "wait"
  await assert.rejects(send("yes\n" + unavailable.token))
  unchanged()

  // An older shared delivery must stay unrecorded until the exact allowed action is accepted.
  const mate = quest(6, { tip: undefined, passed: "6".repeat(40) })
  reset()
  mode = "clash"
  const shared = await open()
  assert.ok(shared.token)
  assert.deepEqual(shared.undo.found?.with?.map(o => o.n), [6])
  await send("no")
  await assert.rejects(send("yes\n" + shared.token))
  assert.equal(current().train, undefined)
  assert.equal(current(mate).train, undefined)
  unchanged()
  console.log("Preview, cancellation, denied and stale requests: 0 saves, decisions, Git mutations, posts or releases.")

  mode = "yes"
  const queued = quest(7, { commit: "7".repeat(40) })
  await send("yes\n" + (await open(queued)).token, queued)
  quest(8, { commit: "8".repeat(40), after: [7] })
  await takeOut(current(queued))
  assert.equal(current(queued).undo?.state, "asks")
  assert.equal(releases.mock.calls.length, 0)
  const phone = await open(mate), desktop = await open(mate, { ...owner, session: "desktop" })
  assert.ok(phone.token && desktop.token && phone.token !== desktop.token)
  const attempts = await Promise.allSettled([send("yes\n" + phone.token, mate), send("yes\n" + desktop.token, mate)])
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1)
  await assert.rejects(send("yes\n" + phone.token, mate))
  assert.equal(current(mate).undo?.state, "taking")
  assert.equal(decisions(mate).length, 1)
  assert.equal(decisions(mate)[0]?.decision?.actor.id, owner.id)
  assert.ok(current().train && current(mate).train)
  await takeOut(current(mate))
  assert.equal(releases.mock.calls.length, 1)
  assert.equal(releases.mock.calls[0]?.[1].expectedMain, main)
  assert.equal(current(mate).undo?.state, "taken")
  assert.equal(posts.mock.calls.length, 0)

  mode = "clash"
  const follow = await open()
  await send("quest\n" + follow.token)
  await assert.rejects(send("quest\n" + follow.token))
  assert.equal(posts.mock.calls.length, 1)
  assert.ok(current().train?.made)
  assert.equal((await open()).token, undefined)
  assert.equal(decisions().length, 1)
  const legacy = quest(10, { undo: { state: "asks", at: 1, found: { main, can: "yes", data: "no", payments: "no", newer: [] } } })
  reset()
  await send("no", legacy)
  assert.equal(changes, 0)
  assert.equal(current(legacy).undo?.state, "asks")
  await send("yes", legacy)
  assert.equal(current(legacy).undo?.state, "taking")
  assert.equal(decisions(legacy).length, 1)
  console.log("Parallel confirmations admitted one reversal. One follow-up was posted. Legacy confirmation still works.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
