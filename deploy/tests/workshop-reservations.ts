/** Workshop admission across projects. Only Git replies are simulated. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-reservations-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { busy } = await import("../../src/quests.ts")
  const { all, get, save, remove } = await import("../../src/store.ts")
  const { landTick } = await import("../../src/engine/land.ts")
  const { landWaits, testTick, testing } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { began, queued, ownShopCandidate, takeOwnShop, takeShop, shopJobs, shopWait, takeReleaseShop } = await import("../../src/shop.ts")
  const { WAIT_SHOP } = await import("../../src/status.ts")
  const at = Date.now()
  const project = (id: string, servers: string[] = [], rule: Project["rule"] = servers.length ? "only" : "any") =>
    save("project", { id, name: id, url: "https://example.invalid/" + id, branch: "main", rule, servers, push: "alone",
      models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const server = (id: string, cores: number, rented?: Server["rented"]) => save("server", { id, on: true, ssh: null, rented,
    load: { at, online: true, cores, load1: 0, totalGb: 32, freeGb: 16, diskGb: 90 } })
  function quest(p: Project, n: number, state: "judging" | "pushing", previous?: string) {
    const commit = String(n).padStart(40, "0")
    const id = p.id + n
    const q: Kept = { id, project: p.id, n, state, title: "A check", goal: "Test", at: at + n, round: 1, commit,
      ...(previous && { trying: { server: previous, commits: n + " " + commit, join: "" } }) }
    save("quest", q)
    save("task", { id: "t-" + id, quest: id, n: 1, title: "Check", role: "builder", brief: "Check", state: "done",
      tries: 1, after: [], prove: [{ run: "bun test" }] })
    return q
  }
  const done = async (clean = false) => {
    for (let n = 0; n < 100 && (testing.size || busy.size); n++) await Bun.sleep(5)
    assert.equal(testing.size + busy.size, 0)
    for (const q of all("quest")) remove("quest", q.id)
    for (const t of all("task")) remove("task", t.id)
    if (clean) assert.equal(landWaits.size, 0, "temporary join priority survived its Git reply")
    landWaits.clear()
    assert.equal(shopJobs().length, 0)
  }
  const offline = async () => ({ ok: false, out: "", err: "Worker is offline." })
  byAgent.run = offline
  began.from = at - 60_000
  const delta = server("delta", 16), gamma = server("gamma", 8)
  const onlyDelta = project("only-delta", [delta.id])
  const onlyGamma = project("only-gamma", [gamma.id])
  const flexible = project("both")
  const first = takeShop(onlyDelta, "Q108")!
  landWaits.set(onlyDelta.id, at)
  for (let n = 1; n <= 11; n++) quest(onlyGamma, n, "judging")
  testTick(onlyGamma)
  console.log("Q108 on Delta, 11 waiting for Gamma", shopJobs().map(j => [j.server, j.what]))
  assert.deepEqual([...testing], [onlyGamma.id + 1], "an unrelated release held the free Gamma workshop")
  assert.equal(get("quest", onlyGamma.id + 2)?.why, WAIT_SHOP)
  first.leave()
  await done()

  // Register priority in the same tick, before the asynchronous join can ask
  // for a job. Repeated ticks, a lost Git reply and no longer pushing all matter.
  const gate = Promise.withResolvers<void>()
  byAgent.run = async (s, _script, vars) => {
    if (vars?.LIST) { assert.equal(s.id, delta.id); await gate.promise }
    return offline()
  }
  quest(onlyDelta, 12, "pushing")
  const blocked = quest(onlyDelta, 13, "judging")
  const free = quest(onlyGamma, 14, "judging")
  landTick(onlyDelta)
  for (let n = 0; n < 20; n++) { testTick(onlyDelta); testTick(onlyGamma) }
  assert.deepEqual([...testing], [free.id])
  assert.equal(get("quest", blocked.id)?.why, "A release check goes live first.")
  await Bun.sleep(10)
  assert.equal(takeShop(onlyDelta, "Later test"), undefined)
  gate.resolve()
  await done(true)
  byAgent.run = offline
  console.log("A joining release kept Delta through 20 fast ticks. Gamma still ran its own test.")

  // An earlier flexible release can move to Gamma so the next one still
  // has Delta. A younger claimant cannot jump the queue by returning first.
  landWaits.set(onlyDelta.id, at + 1)
  landWaits.set(flexible.id, at)
  const behind = project("also-delta", [delta.id])
  landWaits.set(behind.id, at + 2)
  assert.equal(takeReleaseShop(behind, "Third"), undefined)
  assert.equal(landWaits.get(behind.id), at + 2)
  assert.equal(takeShop(flexible, "Unrelated"), undefined)
  assert.equal(shopWait(flexible).wait, "A release check goes live first.")
  assert.equal(ownShopCandidate(flexible), undefined)
  assert.equal(takeOwnShop(flexible, "Stale probe", undefined, gamma.id), undefined)
  const { agentWorkshop } = await import("../../src/agent-workshop.ts")
  const blockedProof = await agentWorkshop(flexible, "Agent proof")
  assert.deepEqual(blockedProof, { wait: "A release check goes live first.", cause: "room" })
  const one = takeReleaseShop(flexible, "First")!
  const two = takeReleaseShop(onlyDelta, "Second")!
  assert.deepEqual([one.server.id, two.server.id], [gamma.id, delta.id])
  one.leave()
  assert.equal(takeReleaseShop(behind, "Third"), undefined)
  two.leave()
  const three = takeReleaseShop(behind, "Third")!
  assert.equal(three.server.id, delta.id)
  three.leave()
  assert.equal(landWaits.size, 0)
  console.log("Overlapping projects matched Gamma and Delta. First eligible request kept its place.")

  const rental = server("rental", 12, { instance: "fake", project: flexible.id, shop: true, made: at, state: "awake" })
  landWaits.set(onlyDelta.id, at)
  const held = takeShop(flexible, "Use other owned capacity")!
  assert.equal(held.server.id, gamma.id)
  landWaits.set(flexible.id, at + 1)
  began.from = Date.now()
  assert.equal(takeShop(flexible, "Resume on reserved rental", undefined, rental.id), undefined)
  assert.equal(takeShop(flexible, "Resume on reserved owned", undefined, delta.id), undefined)
  assert.equal(takeShop(flexible, "Rental only", "rented"), undefined)
  assert.equal(takeShop(onlyGamma, "Other project's rental", "rented"), undefined)
  held.leave()
  const resume = quest(flexible, 15, "judging", delta.id)
  const other = quest(flexible, 16, "judging")
  testTick(flexible)
  assert.deepEqual([...testing], [other.id])
  assert.equal(shopJobs()[0]?.server, rental.id)
  assert.equal((get("quest", resume.id) as Kept).trying?.server, delta.id)
  const priority = takeReleaseShop(onlyDelta, "Delta first")!
  assert.equal(priority.server.id, delta.id)
  priority.leave()
  await done()
  console.log("Restart did not steal the reserved workshop or move a saved attempt.")

  // The fullest eligible rental wins behind hot owned machines. An explicit
  // own-only request may still use a different server, without taking the rental.
  for (const s of [delta, gamma]) save("server", { ...s, load: { ...s.load!, load1: s.load!.cores } })
  landWaits.set(flexible.id, at)
  assert.equal(takeShop(flexible, "Reserved rental", "rented"), undefined)
  const owned = takeShop(flexible, "Eligible hot owned fallback", "own")!
  assert.ok(owned && !owned.server.rented)
  const leased = takeReleaseShop(flexible, "Uses only its own awake rental")!
  assert.equal(leased.server.id, rental.id)
  owned.leave()
  leased.leave()
  landWaits.set(flexible.id, at)
  queued.set(rental.id, 1)
  const queuedFallback = takeReleaseShop(flexible, "Queued rental is unavailable")!
  assert.notEqual(queuedFallback.server.id, rental.id)
  queuedFallback.leave()
  queued.clear()

  save("server", { ...rental, rented: { ...rental.rented!, drain: true } })
  const fallback = takeReleaseShop(flexible, "Draining rental")!
  assert.notEqual(fallback.server.id, rental.id)
  fallback.leave()
  remove("server", rental.id)
  save("server", delta)
  save("server", gamma)
  console.log("Owned-only requests left the reserved rental alone. Queued and draining rentals stayed excluded.")

  const missing = project("removed")
  landWaits.set(missing.id, at)
  remove("project", missing.id)
  landWaits.set(onlyDelta.id, at)
  save("project", { ...onlyDelta, archived: at })
  const reclaimed = takeShop(flexible, "Released reservations")!
  assert.equal(reclaimed.server.id, delta.id)
  reclaimed.leave()
  save("project", { ...onlyDelta, servers: [gamma.id] })
  const changed = takeReleaseShop(onlyDelta, "Changed rules while Git ran")!
  assert.equal(changed.server.id, gamma.id)
  changed.leave()
  landWaits.clear()
  const paused = quest(onlyGamma, 17, "pushing")
  landWaits.set(onlyGamma.id, at)
  save("quest", { ...paused, state: "paused" })
  landTick(onlyGamma)
  assert.equal(landWaits.size, 0)
  await done(true)
  console.log("Removed, archived and paused work held nothing. A changed allowlist was enforced at admission.")

  // Exhaust all three-project, three-server eligibility graphs. Maximize
  // admissions and keep the older request whenever room is insufficient.
  const { matchWorkshops } = await import("../../src/workshop-reservations.ts")
  const ids = ["first", "next", "last"]
  for (let mask = 0; mask < 512; mask++) {
    const choices = new Map(ids.map((id, i) => [id, ["a", "b", "c"].filter((_, j) => mask & (1 << (3 * i + j)))]))
    const placed = matchWorkshops(choices)
    const score = (set: Set<string>) => set.size * 8 + ids.reduce((n, id, i) => n + (set.has(id) ? 4 >> i : 0), 0)
    let best = 0
    function visit(i: number, used: Set<string>, matched: Set<string>) {
      const id = ids[i]
      if (!id) { best = Math.max(best, score(matched)); return }
      visit(i + 1, used, matched)
      for (const s of choices.get(id)!) if (!used.has(s)) visit(i + 1, new Set([...used, s]), new Set([...matched, id]))
    }
    visit(0, new Set(), new Set())
    for (const [s, id] of placed) assert.ok(choices.get(id)?.includes(s))
    assert.equal(new Set(placed.values()).size, placed.size)
    assert.equal(score(new Set(placed.values())), best, "eligibility graph " + mask)
  }
  console.log("All 512 three-project eligibility graphs matched maximum available workshops in age order.")
} finally { rmSync(home, { recursive: true, force: true }) }
