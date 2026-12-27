/**
 * Checks for built-in schedules (src/schedules.ts, src/care.ts, src/threads.ts, src/suggest.ts, src/main.ts):
 * - defaults made once when missing (memory 03:00, learn 03:30, threads every 360m, all off)
 * - zones and DST clock changes (America/Sao_Paulo, Europe/Berlin spring forward & fall back)
 * - change of time updates `from` so earlier slots never fire immediately
 * - off/on behavior and saving only when something changed
 * - restart in a slot repeats nothing; "Nothing to do" counts as done and is said so
 * - waiting reasons (quest building, God in a turn, no own server room), 6-hour fallback, skip at next slot
 * - failed once retries once more in the same slot (and stops after 2 failures)
 * - "Care at night" off for a workspace: only Run now runs there
 * - one run at a time per workspace; threads never waits for care
 * - routine pruning to at most 40 newest per kind and workspace
 * - runNow("habit:<id>") with new id and open-note guard; takeBack dispatch
 * - Suggest minimal branches for "rule" and "skill"
 * - live server: guest gets no schedules and is refused schedule, schedule.run, server.quiet; owner orders validate strictly; memory.add sets said:true
 */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { freePort } from "../side.ts"
import { fakeTs } from "../fake-ts.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(got: T, want: T, what: string) {
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}

const fixtureChild = process.argv[2] === "--saved-threads-fixture"
const tmp = mkdtempSync("/tmp/ichor-schedules-test-")
process.env.HOME = tmp
process.env.ICHOR_HOME = `${tmp}/ichor`
process.env.T3CODE_HOME = `${tmp}/t3`
if (!fixtureChild) delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch {}
})

if (fixtureChild) {
  const phase = process.argv[3]!
  const now = Number(process.argv[4])
  const { all, get, openStore, settled } = await import("../../src/store.ts")
  await openStore()
  const schedules = await import("../../src/schedules.ts")
  schedules.scheduleHooks.clearThreads = async () => ({ changes: ["Cleaned one."] })
  const threadsSchedule = () => get("schedule", "threads")
  const runs = () => all("routine").filter(r => r.kind === "threads")
  const check = (on: boolean) => {
    const s = threadsSchedule()
    need(s, `${phase}: threads schedule was removed`)
    need(s.on === on, `${phase}: expected threads on=${on}, got ${JSON.stringify(s)}`)
    need("every" in s.when && s.when.every === 30, `${phase}: saved 30-minute interval was not kept: ${JSON.stringify(s.when)}`)
    need(all("schedule").length === 3, `${phase}: initialization created or lost a built-in schedule: ${JSON.stringify(all("schedule").map(s => s.id))}`)
  }
  schedules.ensureDefaults(now)
  check(phase !== "paused" && phase !== "paused-restart")
  await schedules.look(now)
  if (phase === "enabled-early") {
    need(runs().length === 0, `early look dispatched ${runs().length} routines`)
    need(threadsSchedule()?.next === Date.parse("2026-12-20T00:30:00Z"), `early look changed next: ${JSON.stringify(threadsSchedule())}`)
    await schedules.look(now + 10 * 60_000)
    need(runs().length === 0, "second early look dispatched a routine")
  } else if (phase === "enabled-due") {
    need(runs().length === 1, `due look should create exactly one routine, got ${runs().length}`)
    need(runs()[0]!.slot === Date.parse("2026-12-20T00:30:00Z"), `wrong slot on routine: ${JSON.stringify(runs()[0])}`)
    need(threadsSchedule()?.next === Date.parse("2026-12-20T01:00:00Z"), `next 30-minute slot missing: ${JSON.stringify(threadsSchedule())}`)
  } else if (phase === "enabled-restart") {
    need(runs().length === 1, `restart repeated or lost the routine: ${runs().length}`)
    need(threadsSchedule()?.slot === Date.parse("2026-12-20T00:30:00Z"), `restart lost the due slot: ${JSON.stringify(threadsSchedule())}`)
  } else if (phase === "paused" || phase === "paused-restart") {
    need(runs().length === 0, `paused schedule dispatched ${runs().length} routines`)
    need(threadsSchedule()?.next === undefined, `paused schedule got next: ${JSON.stringify(threadsSchedule())}`)
  } else {
    throw new Error(`Unknown saved schedule fixture phase: ${phase}`)
  }
  check(phase !== "paused" && phase !== "paused-restart")
  await settled()
  process.exit(0)
}

const store = await import("../../src/store.ts")
const care = await import("../../src/care.ts")
const schedules = await import("../../src/schedules.ts")
const habits = await import("../../src/habits.ts")
const suggest = await import("../../src/suggest.ts")
const memberMod = await import("../../src/member.ts")
const searchMod = await import("../../src/search.ts")
const sharedMod = await import("../../src/shared.ts")
import type { Project, Routine } from "../../src/types.ts"

const { all, get, listen, newId, remove, save, savePeople, show } = store
const models: Project["models"] = {
  god: "a/b:low",
  leader: "a/b:low",
  party: "a/b:low",
  judge: "a/b:low",
  helper: "a/b:low",
}
const ONLINE_LOAD = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const FULL_LOAD = () => ({ at: Date.now(), online: true, cores: 8, load1: 99, freeGb: 1, totalGb: 32, diskGb: 100 })

save("server", { id: "alpha", ssh: null, on: true })
show("server", { id: "alpha", ssh: null, on: true, load: ONLINE_LOAD() })

// 1. Defaults made once when missing.
{
  const t0 = Date.parse("2026-04-01T01:00:00Z")
  // Seed a habit with America/Sao_Paulo so defaultZone() picks it up.
  const seedProj = save("project", {
    id: "p-seed", name: "Seed", url: "https://example.invalid/seed.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const seedHab = habits.setHabit({ project: seedProj.id, text: "Check", tz: "America/Sao_Paulo", when: { days: [1], at: "08:00" } }, "owner-1", t0)

  const defs = schedules.ensureDefaults(t0)
  need(defs.length === 3, `Expected 3 defaults, got ${defs.length}`)
  need(defs.every(s => !s.on && s.next === undefined && s.slot === undefined), "Missing schedules must stay off until the owner opts in")
  await schedules.look(t0 + 86_400_000)
  need(!all("routine").length && all("schedule").every(s => !s.on && s.next === undefined), "An empty store scheduled automatic work")
  for (const s of defs) schedules.setSchedule({ id: s.id, on: true }, t0)
  const mem = get("schedule", "memory")!
  const lrn = get("schedule", "learn")!
  const thr = get("schedule", "threads")!
  need(mem.on && mem.tz === "America/Sao_Paulo" && "at" in mem.when && mem.when.at === "03:00" && mem.when.days.length === 7, `Bad memory default: ${JSON.stringify(mem)}`)
  need(lrn.on && lrn.tz === "America/Sao_Paulo" && "at" in lrn.when && lrn.when.at === "03:30" && lrn.when.days.length === 7, `Bad learn default: ${JSON.stringify(lrn)}`)
  need(thr.on && thr.tz === "America/Sao_Paulo" && "every" in thr.when && thr.when.every === 360 && thr.when.days.length === 7, `Bad threads default: ${JSON.stringify(thr)}`)
  need(mem.from === t0 && mem.next === Date.parse("2026-04-01T06:00:00Z"), `Sao Paulo 03:00 mismatch: ${JSON.stringify(mem)}`)
  need(lrn.from === t0 && lrn.next === Date.parse("2026-04-01T06:30:00Z"), `Sao Paulo 03:30 mismatch: ${JSON.stringify(lrn)}`)

  // Calling ensureDefaults again must not overwrite changes.
  schedules.setSchedule({ id: "memory", tz: "UTC" }, t0 + 1000)
  schedules.ensureDefaults(t0 + 2000)
  need(get("schedule", "memory")!.tz === "UTC", "ensureDefaults overwrote existing schedule.")

  habits.removeHabit(seedHab.id)
  remove("project", seedProj.id)
}

// 2. Zones and DST clock changes (Europe/Berlin spring forward & fall back).
{
  let badZone = false
  try { schedules.setSchedule({ id: "memory", tz: "Mars/Olympus" }) } catch { badZone = true }
  need(badZone, "Invalid time zone must be refused.")

  // Spring forward: 2026-03-29 02:30 does not exist in Europe/Berlin -> runs at 03:00 CEST = 01:00Z.
  const beforeSpring = Date.parse("2026-03-29T00:00:00Z")
  const s1 = schedules.setSchedule({ id: "memory", on: true, tz: "Europe/Berlin", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "02:30" } }, beforeSpring)
  need(s1.next === Date.parse("2026-03-29T01:00:00Z"), `Spring-forward next mismatch: ${s1.next && new Date(s1.next).toISOString()}`)
  schedules.setSchedule({ id: "learn", on: false }, beforeSpring)
  schedules.setSchedule({ id: "threads", on: false }, beforeSpring)

  await schedules.look(Date.parse("2026-03-29T01:00:00Z"))
  const afterSpring = get("schedule", "memory")!
  need(afterSpring.slot === Date.parse("2026-03-29T01:00:00Z"), "Spring slot did not activate.")
  need(afterSpring.next === Date.parse("2026-03-30T00:30:00Z"), `Post-spring next mismatch: ${afterSpring.next && new Date(afterSpring.next).toISOString()}`)

  // Fall back: 2026-10-25 02:30 happens twice (00:30Z CEST and 01:30Z CET) -> runs ONCE.
  const beforeFall = Date.parse("2026-10-25T00:00:00Z")
  schedules.setSchedule({ id: "memory", on: false }, beforeFall - 1000)
  const s2 = schedules.setSchedule({ id: "memory", on: true, tz: "Europe/Berlin", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "02:30" } }, beforeFall)
  need(s2.next === Date.parse("2026-10-25T00:30:00Z"), `Fall-back next mismatch: ${s2.next && new Date(s2.next).toISOString()}`)
  await schedules.look(Date.parse("2026-10-25T00:30:00Z"))
  const fall1 = get("schedule", "memory")!
  need(fall1.slot === Date.parse("2026-10-25T00:30:00Z") && fall1.next === Date.parse("2026-10-26T01:30:00Z"), `Fall-back first slot wrong: ${JSON.stringify(fall1)}`)
  // At second 02:30 (01:30Z), must NOT open a second slot or save again!
  let saves = 0
  const offListen = listen(c => { if (c.kind === "schedule" && "doc" in c && c.doc.id === "memory") saves++ })
  await schedules.look(Date.parse("2026-10-25T01:30:00Z"))
  offListen()
  need(saves === 0 && get("schedule", "memory")!.slot === Date.parse("2026-10-25T00:30:00Z"), `Fall-back fired twice or saved unnecessarily (saves=${saves}).`)
}

// 3. Change of time & off/on: `from` prevents retroactive immediate run; off never runs or saves.
{
  const p = save("project", {
    id: "p-main", name: "Main", url: "https://example.invalid/main.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
    memory: [
      { id: "m1", text: "Note one about tests", at: 1 },
      { id: "m2", text: "Note two about tests", at: 2 },
    ],
  })

  let beginCalls = 0
  const origBegin = schedules.scheduleHooks.begin
  const origThreads = schedules.scheduleHooks.clearThreads
  schedules.scheduleHooks.begin = (proj, kind, opts) => {
    beginCalls++
    const at = opts?.at ?? Date.now()
    const r = save("routine", { id: newId(), project: proj.id, kind, state: "running", at })
    const done = Promise.resolve(save("routine", { ...r, state: "done", ended: at + 10, changes: ["Joined 2 notes"] }))
    return { routine: r, done }
  }

  try {
    // At 02:50 UTC, change memory to 02:30 UTC -> from = 02:50, next = tomorrow 02:30 -> look(02:55) does NOT run!
    const t0250 = Date.parse("2026-11-02T02:50:00Z")
    const changed = schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "02:30" } }, t0250)
    need(changed.from === t0250 && changed.next === Date.parse("2026-11-03T02:30:00Z") && changed.slot === undefined, `Change of time wrong: ${JSON.stringify(changed)}`)
    await schedules.look(Date.parse("2026-11-02T02:55:00Z"))
    eq(beginCalls, 0, "Changing time to earlier today must not start a run at once")

    // Turn off -> next cleared, look() never runs and never saves.
    const turnedOff = schedules.setSchedule({ id: "memory", on: false }, Date.parse("2026-11-02T03:00:00Z"))
    need(!turnedOff.on && turnedOff.next === undefined, "Turning off must clear next.")
    let offSaves = 0
    const offL = listen(c => { if (c.kind === "schedule" && "doc" in c && c.doc.id === "memory") offSaves++ })
    await schedules.look(Date.parse("2026-11-04T03:00:00Z"))
    offL()
    eq(beginCalls, 0, "Off schedule must not run")
    eq(offSaves, 0, "Off schedule must not save")

    // Turn back on at 04:00 -> from = 04:00, next = tomorrow 02:30 -> look(04:05) does NOT run.
    const turnedOn = schedules.setSchedule({ id: "memory", on: true }, Date.parse("2026-11-04T04:00:00Z"))
    need(turnedOn.from === Date.parse("2026-11-04T04:00:00Z") && turnedOn.next === Date.parse("2026-11-05T02:30:00Z"), "Turning on must reckon from now.")
    await schedules.look(Date.parse("2026-11-04T04:05:00Z"))
    eq(beginCalls, 0, "Turning on must not run earlier slot")

    // 4. Restart in a slot repeats nothing, and saves nothing when unchanged.
    const slotApr5 = Date.parse("2026-11-05T02:30:00Z")
    await schedules.look(slotApr5)
    eq(beginCalls, 1, "Expected 1 run at slot")
    const afterApr5 = get("schedule", "memory")!
    need(afterApr5.slot === slotApr5 && afterApr5.last === slotApr5 && afterApr5.said === "Joined 2 notes", `Bad post-run schedule: ${JSON.stringify(afterApr5)}`)

    let repeatSaves = 0
    const repL = listen(c => { if (c.kind === "schedule" && "doc" in c && c.doc.id === "memory") repeatSaves++ })
    await schedules.look(slotApr5 + 10 * 60_000)
    await schedules.look(slotApr5 + 30 * 60_000)
    repL()
    eq(beginCalls, 1, "Restart/repeat in slot must not run again")
    eq(repeatSaves, 0, "Restart/repeat in slot must not save")

    // 5. "Nothing to do" counts as done and is said so.
    const pEmpty = save("project", {
      id: "p-empty", name: "Empty", url: "https://example.invalid/empty.git", branch: "main",
      rule: "any", servers: [], push: "ask", models, memory: [],
    })
    const slotApr6 = Date.parse("2026-11-06T02:30:00Z")
    // Also remove p-main's memory so only "nothing to do" happens.
    save("project", { ...p, memory: [] })
    await schedules.look(slotApr6)
    eq(beginCalls, 1, "Nothing to do must not start an agent")
    const emptyRoutines = all("routine").filter(r => r.project === pEmpty.id && r.kind === "tidy" && r.at >= slotApr6)
    need(emptyRoutines.length === 1 && emptyRoutines[0]!.state === "done", `Nothing to do must save a done routine: ${JSON.stringify(emptyRoutines)}`)
    need(get("schedule", "memory")!.said === "Nothing to do.", `Expected 'Nothing to do.', got: ${get("schedule", "memory")!.said}`)
    // Calling look again in the same slot repeats nothing.
    await schedules.look(slotApr6 + 5 * 60_000)
    need(all("routine").filter(r => r.project === pEmpty.id && r.kind === "tidy" && r.at >= slotApr6).length === 1, "Nothing to do repeated in same slot.")
    remove("project", pEmpty.id)
    save("project", p)

    // 6. Waiting (quest, God turn, no server room), 6 hours fallback, and skipped with reason.
    const slotApr7 = Date.parse("2026-11-07T02:30:00Z")
    const q12 = save("quest", { id: "q-12", n: 12, project: p.id, title: "Big work", goal: "Build", state: "working", round: 1, at: slotApr7 - 60_000 })
    await schedules.look(slotApr7)
    eq(beginCalls, 1, "Must wait while Quest 12 is being built")
    const wait1 = get("schedule", "memory")!.places?.[p.id]?.waits
    need(wait1?.since === slotApr7 && wait1?.why === "Quest 12 is being built", `Bad quest wait: ${JSON.stringify(wait1)}`)

    // Calling look again with same reason must NOT save!
    let waitSaves = 0
    const waitL = listen(c => { if (c.kind === "schedule" && "doc" in c && c.doc.id === "memory") waitSaves++ })
    await schedules.look(slotApr7 + 5 * 60_000)
    waitL()
    eq(waitSaves, 0, "Unchanged wait must not save")

    // Still waits at 5h 55m.
    await schedules.look(slotApr7 + 5 * 60 * 60_000 + 55 * 60_000)
    eq(beginCalls, 1, "Must still wait before 6 hours")

    // At 6 hours, if God IS in a turn, still waits (and updates reason, keeping `since`).
    save("project", { ...p, god: { server: "alpha", thread: "t-god", link: "", model: "a/b:low", started: slotApr7 } })
    await schedules.look(slotApr7 + 6 * 60 * 60_000)
    eq(beginCalls, 1, "Must not run after 6h while God is in a turn")
    const waitGod = get("schedule", "memory")!.places?.[p.id]?.waits
    need(waitGod?.since === slotApr7 && waitGod?.why === "The God is in a turn", `Bad God wait: ${JSON.stringify(waitGod)}`)

    // God ends turn, but own server is full -> waits with "No own server has room".
    save("project", { ...p, god: { server: "alpha", thread: "t-god", link: "", model: "a/b:low", started: slotApr7, ended: slotApr7 + 6 * 60 * 60_000 } })
    show("server", { id: "alpha", ssh: null, on: true, load: FULL_LOAD() })
    await schedules.look(slotApr7 + 6 * 60 * 60_000 + 5 * 60_000)
    eq(beginCalls, 1, "Must not run after 6h while no own server has room")
    const waitRoom = get("schedule", "memory")!.places?.[p.id]?.waits
    need(waitRoom?.since === slotApr7 && waitRoom?.why === "No own server has room", `Bad room wait: ${JSON.stringify(waitRoom)}`)

    // Own server has room again -> runs anyway at 6h+10m EVEN THOUGH Quest 12 is still being built!
    show("server", { id: "alpha", ssh: null, on: true, load: ONLINE_LOAD() })
    await schedules.look(slotApr7 + 6 * 60 * 60_000 + 10 * 60_000)
    eq(beginCalls, 2, "Expected 6-hour fallback run")
    need(!get("schedule", "memory")!.places?.[p.id]?.waits, "Wait must be cleared after 6h fallback run.")

    // Skipped with reason when next slot arrives first!
    const slotApr8 = Date.parse("2026-11-08T02:30:00Z")
    const slotApr9 = Date.parse("2026-11-09T02:30:00Z")
    save("project", { ...p, god: { server: "alpha", thread: "t-god-stuck", link: "", model: "a/b:low", started: slotApr8 } })
    await schedules.look(slotApr8)
    need(get("schedule", "memory")!.places?.[p.id]?.waits?.why === "The God is in a turn", "Expected God turn wait on Apr 8.")
    await schedules.look(slotApr8 + 10 * 60 * 60_000)
    eq(beginCalls, 2, "Must not run while God is in a turn")
    need(!get("schedule", "memory")!.places?.[p.id]?.skipped, "Must not skip before next slot arrives.")
    await schedules.look(slotApr9)
    const apr9Place = get("schedule", "memory")!.places?.[p.id]
    need(apr9Place?.skipped?.at === slotApr9 && apr9Place?.skipped?.why === "The God is in a turn", `Expected skip on Apr 9, got ${JSON.stringify(apr9Place)}`)
    need(apr9Place?.waits?.since === slotApr9 && apr9Place?.waits?.why === "The God is in a turn", `Expected new Apr 9 wait alongside skip, got ${JSON.stringify(apr9Place)}`)
    // Clean up quest & god turn.
    save("quest", { ...q12, state: "delivered", ended: slotApr9 })
    save("project", p)

    // 7. Failed once: retried once more in the same slot, stops after 2 failures.
    const long = "workspace".repeat(28)
    const shortened = long.slice(0, 199) + "…"
    const failed = "Failed: " + long.slice(0, 191) + "…"
    let failAttempts = 0
    schedules.scheduleHooks.begin = (proj, kind, opts) => {
      failAttempts++
      const at = opts?.at ?? Date.now()
      const r = save("routine", { id: newId(), project: proj.id, kind, state: "running", at })
      const done = Promise.resolve(save("routine", { ...r, state: "failed", ended: at + 5, why: failAttempts === 1 ? long : "boom #2" }))
      return { routine: r, done }
    }
    const slotApr10 = Date.parse("2026-11-10T02:30:00Z")
    await schedules.look(slotApr10)
    eq(failAttempts, 1, "Expected 1st attempt")
    eq(get("schedule", "memory")!.said, failed, "Long care failure includes its label within 200 characters")
    await schedules.look(slotApr10 + 5 * 60_000)
    eq(failAttempts, 2, "Expected 2nd (retry) attempt")
    eq(get("schedule", "memory")!.said, "Failed: boom #2", "Short care failure")
    await schedules.look(slotApr10 + 10 * 60_000)
    eq(failAttempts, 2, "Must not retry a 3rd time in the same slot")

    // 8. One run at a time per workspace; threads never waits for care.
    const slotApr11 = Date.parse("2026-11-11T03:00:00Z")
    schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } }, slotApr11 - 60_000)
    schedules.setSchedule({ id: "learn", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } }, slotApr11 - 60_000)
    schedules.setSchedule({ id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 60 } }, slotApr11 - 60_000)
    save("quest", { id: "q-ended", n: 20, project: p.id, title: "Ended", goal: "Done", state: "delivered", round: 1, at: slotApr11 - 120_000, ended: slotApr11 - 10_000 })

    let maxConcurrentInProj = 0
    let activeInProj = 0
    let careStartedResolve!: () => void
    let releaseCare!: () => void
    const careStarted = new Promise<void>(r => { careStartedResolve = r })
    const careGate = new Promise<void>(r => { releaseCare = r })
    let threadsRanWhileCareBlocked = false

    schedules.scheduleHooks.begin = (proj, kind, opts) => {
      const at = opts?.at ?? Date.now()
      const r = save("routine", { id: newId(), project: proj.id, kind, state: "running", at })
      activeInProj++
      if (activeInProj > maxConcurrentInProj) maxConcurrentInProj = activeInProj
      const done = (async () => {
        if (kind === "tidy") {
          careStartedResolve()
          await careGate
        }
        activeInProj--
        return save("routine", { ...r, state: "done", ended: at + 10, changes: [kind === "tidy" ? long : `Ran ${kind}`] })
      })()
      return { routine: r, done }
    }
    schedules.scheduleHooks.clearThreads = async () => {
      await careStarted
      threadsRanWhileCareBlocked = activeInProj === 1
      releaseCare()
      return { changes: ["Settled 0 threads"] }
    }

    await schedules.look(slotApr11)
    need(maxConcurrentInProj === 1, `Expected at most 1 care run at a time per workspace, saw ${maxConcurrentInProj}`)
    eq(get("schedule", "memory")!.said, shortened, "Long care change")
    need(threadsRanWhileCareBlocked, "Threads job waited for care instead of running independently.")
    need(get("schedule", "threads")!.said === "Settled 0 threads", `Bad threads said: ${get("schedule", "threads")!.said}`)

    // 8b. "Care at night" off for one workspace: nothing by itself, no wait and no skip, and Run now still works.
    const pOff = save("project", { ...p, id: "p-care-off", name: "Care off", url: "https://example.invalid/care-off.git", care: false })
    await schedules.look(Date.parse("2026-11-12T03:00:00Z"))
    const offRuns = () => all("routine").filter(r => r.project === pOff.id)
    need(!offRuns().length, `Care ran by itself although it is off: ${JSON.stringify(offRuns())}`)
    for (const id of ["memory", "learn"] as const) {
      need(!get("schedule", id)!.places?.[pOff.id], `${id} must not say that a workspace with care off waits or was skipped.`)
    }
    schedules.runNow("memory", pOff.id)
    eq(offRuns().length, 1, "Run now must still work with care off")
    await Bun.sleep(5)
    remove("project", pOff.id)

    // A timed or manual failure must retain every thread saved before the error.
    const savedThreads = [{ server: "alpha", thread: "settled", title: "Quest 12" }]
    let failedId = ""
    schedules.scheduleHooks.clearThreads = async r => {
      failedId = r.id
      save("routine", { ...r, threads: savedThreads })
      throw new Error(long)
    }
    function checkFailure(id: string) {
      const run = get("routine", id)!
      eq(run.state, "failed", "Thread cleanup failed")
      eq(run.why, long, "History keeps the full reason")
      eq(JSON.stringify(run.threads), JSON.stringify(savedThreads), "Failure keeps saved threads")
      eq(get("schedule", "threads")!.said, failed, "Long thread failure includes its label within 200 characters")
    }
    await schedules.look(Date.parse("2026-11-12T04:00:00Z"))
    checkFailure(failedId)
    const manual = schedules.runNow("threads") as Routine
    await Promise.resolve() // Let runNow handle the already rejected hook.
    checkFailure(manual.id)

    const exact = "x".repeat(200)
    const cases: [Partial<Routine>, string][] = [
      [{ changes: ["Settled two", "Left one"] }, "Settled two; Left one"],
      [{ changes: [exact] }, exact],
      [{ changes: [long] }, shortened],
      [{ changes: ["First", "Second", long, "Last"] }, "First; Second"],
      [{ changes: ["First", "x".repeat(193), "Last"] }, "First; " + "x".repeat(193)],
      [{ changes: [], why: long }, shortened],
      [{ why: "Nothing left." }, "Nothing left."],
    ]
    for (const [result, expected] of cases) {
      schedules.scheduleHooks.clearThreads = async () => result
      const run = schedules.runNow("threads") as Routine
      await Promise.resolve()
      const detail = get("routine", run.id)!
      eq(detail.state, "done", "Thread cleanup finished")
      eq(JSON.stringify(detail.changes), JSON.stringify(result.changes), "History keeps every change")
      eq(detail.why, result.why, "History keeps the full note")
      eq(get("schedule", "threads")!.said, expected, "Thread summary")
    }

    // 9. Prune routines to at most 40 newest per kind and workspace.
    for (let i = 0; i < 45; i++) {
      save("routine", { id: `r-prune-${i}`, project: p.id, kind: "tidy", state: "done", at: 1_000 + i, ended: 1_000 + i })
    }
    care.pruneRoutines(p.id, "tidy")
    const leftTidy = all("routine").filter(r => r.project === p.id && r.kind === "tidy")
    need(leftTidy.length === 40, `Expected 40 routines kept after pruning, got ${leftTidy.length}`)
    need(!get("routine", "r-prune-0"), "Oldest routine should have been pruned.")

    // 10. runNow("habit:<id>") sends wish with new id and refuses while last one is open.
    const h = habits.setHabit({ project: p.id, text: "Run check now", tz: "UTC", when: { days: [1], at: "08:00" } }, "owner-1", slotApr11)
    const sentMsg = schedules.runNow(`habit:${h.id}`) as { id: string; habit?: string; note?: string }
    need(sentMsg.habit === h.id && sentMsg.note === "open", `Bad runNow habit message: ${JSON.stringify(sentMsg)}`)
    let refusedOpen = false
    try { schedules.runNow(`habit:${h.id}`) } catch { refusedOpen = true }
    need(refusedOpen, "runNow('habit:<id>') must refuse while the last run is still open.")
    save("message", { ...get("message", sentMsg.id)!, note: "done", became: { kind: "answer" } })
    const sentMsg2 = schedules.runNow(`habit:${h.id}`) as { id: string }
    need(sentMsg2.id !== sentMsg.id, "runNow('habit:<id>') must send with a new id.")

    // 11. takeBack dispatches tidy to care.undo and threads to takeBackThreads.
    const rThreads = save("routine", { id: "r-thr-tb", project: "", kind: "threads", state: "done", at: slotApr11, ended: slotApr11 })
    let thrErr = ""
    try { await schedules.takeBack(rThreads.id) } catch (e) { thrErr = e instanceof Error ? e.message : String(e) }
    need(/no settled threads/i.test(thrErr) && /do not come back/i.test(thrErr), `Expected takeBackThreads empty error, got: ${thrErr}`)
  } finally {
    schedules.scheduleHooks.begin = origBegin
    schedules.scheduleHooks.clearThreads = origThreads
  }
}

// 12. Suggest minimal branches for "rule" and "skill".
{
  const p = get("project", "p-main")!
  const ruleS = { key: suggest.keyOf({ kind: "rule", place: "memory", old: "Always test" }), kind: "rule" as const, place: "memory", old: "Always test", text: "Always run bun run check", why: "Clearer", state: "open" as const }
  const skillS = { key: suggest.keyOf({ kind: "skill", name: "check-first" }), kind: "skill" as const, name: "check-first", description: "Run checks first", text: "Run bun run check", from: ["Q1"], why: "Proved twice", state: "open" as const }
  need(ruleS.key.startsWith("rule:") && skillS.key.startsWith("skill:"), "Bad rule/skill keys.")
  need(suggest.plainText(ruleS).includes("Always test") && suggest.careLine(ruleS).includes("memory") && suggest.promptLine(ruleS).includes("rule"), "Bad rule suggest formatting.")
  need(suggest.plainText(skillS).includes("check-first") && suggest.careLine(skillS).includes("check-first") && suggest.promptLine(skillS).includes("skill"), "Bad skill suggest formatting.")
  const mRule = save("message", { id: "m-s-rule", project: p.id, from: "god", asks: false, at: Date.now(), text: suggest.plainText(ruleS), suggest: ruleS })
  const mSkill = save("message", { id: "m-s-skill", project: p.id, from: "god", asks: false, at: Date.now(), text: suggest.plainText(skillS), suggest: skillS })
  // "rule" checks that the old words are still there (refuses cleanly here because "Always test" is not in memory); "skill" is not implemented yet.
  let ruleErr = ""
  try { suggest.answer(mRule.id, "do") } catch (e) { ruleErr = e instanceof Error ? e.message : String(e) }
  need(/no longer there/i.test(ruleErr), `Expected missing-old-words refusal for ${mRule.id}, got: ${ruleErr}`)
  need(suggest.answer(mRule.id, "no").suggest?.state === "no", `Declining ${mRule.id} should work.`)

  let skillErr = ""
  try { suggest.answer(mSkill.id, "do") } catch (e) { skillErr = e instanceof Error ? e.message : String(e) }
  need(/turned off/i.test(skillErr), `Expected folder-off refusal for ${mSkill.id}, got: ${skillErr}`)
  need(suggest.answer(mSkill.id, "no").suggest?.state === "no", `Declining ${mSkill.id} should work.`)
}

// 12b. A saved 30-minute threads schedule keeps its interval and enabled or paused state through initialization and restart.
{
  const t0 = Date.parse("2026-12-20T00:00:00Z")
  const every30 = { days: [0, 1, 2, 3, 4, 5, 6], every: 30 }
  const activeTs = fakeTs()
  const pausedTs = fakeTs()
  const runFixture = async (ts: ReturnType<typeof fakeTs>, phase: string, now: number) => {
    const res = Bun.spawn([process.execPath, import.meta.path, "--saved-threads-fixture", phase, String(now)], {
      env: { ...process.env, ...ts.env },
      stdout: "inherit", stderr: "inherit",
    })
    const code = await res.exited
    need(code === 0, `Saved schedule fixture ${phase} exited with ${code}`)
  }
  const scheduleDoc = (ts: ReturnType<typeof fakeTs>) =>
    ts.docs("schedule").find(d => d.id === "threads") as { on?: boolean; when?: { every?: number }; next?: number; slot?: number } | undefined
  const routineDocs = (ts: ReturnType<typeof fakeTs>) =>
    ts.docs("routine").filter(d => d.kind === "threads") as { state?: string; slot?: number }[]
  try {
    activeTs.seed("schedule", { id: "threads", on: true, tz: "UTC", when: every30, from: t0, next: t0 + 30 * 60_000 })
    await runFixture(activeTs, "enabled-early", t0 + 5 * 60_000)
    need(routineDocs(activeTs).length === 0, "Saved enabled schedule dispatched before its slot.")
    need(scheduleDoc(activeTs)?.on === true && scheduleDoc(activeTs)?.when?.every === 30, `Initialization did not keep the saved 30-minute enabled schedule: ${JSON.stringify(scheduleDoc(activeTs))}`)
    need(scheduleDoc(activeTs)?.next === t0 + 30 * 60_000, `Initialization changed the saved next slot: ${JSON.stringify(scheduleDoc(activeTs))}`)

    await runFixture(activeTs, "enabled-due", t0 + 30 * 60_000)
    need(routineDocs(activeTs).length === 1 && routineDocs(activeTs)[0]!.state === "done", `Due slot did not create exactly one done routine: ${JSON.stringify(routineDocs(activeTs))}`)
    need(scheduleDoc(activeTs)?.next === t0 + 60 * 60_000, `Due slot did not advance by 30 minutes: ${JSON.stringify(scheduleDoc(activeTs))}`)

    await runFixture(activeTs, "enabled-restart", t0 + 32 * 60_000)
    need(routineDocs(activeTs).length === 1, `Restart created a duplicate routine: ${JSON.stringify(routineDocs(activeTs))}`)
    need(scheduleDoc(activeTs)?.on === true && scheduleDoc(activeTs)?.when?.every === 30, `Restart lost the saved 30-minute enabled schedule: ${JSON.stringify(scheduleDoc(activeTs))}`)
    need(scheduleDoc(activeTs)?.next === t0 + 60 * 60_000, `Restart changed the next 30-minute slot: ${JSON.stringify(scheduleDoc(activeTs))}`)

    pausedTs.seed("schedule", { id: "threads", on: false, tz: "UTC", when: every30, from: t0 })
    await runFixture(pausedTs, "paused", t0 + 2 * 60 * 60_000)
    await runFixture(pausedTs, "paused-restart", t0 + 3 * 60 * 60_000)
    need(routineDocs(pausedTs).length === 0, `Paused schedule dispatched a routine: ${JSON.stringify(routineDocs(pausedTs))}`)
    need(scheduleDoc(pausedTs)?.on === false && scheduleDoc(pausedTs)?.when?.every === 30, `Paused 30-minute schedule changed across initialization and restart: ${JSON.stringify(scheduleDoc(pausedTs))}`)
  } finally {
    await activeTs.close()
    await pausedTs.close()
  }
}

// 13. member() hides schedule, routine and habit documents from workspace members, and live server enforces owner-only orders + server.quiet + memory.add said:true.
{
  const pMain = get("project", "p-main")!
  savePeople("p-main", ["u-guest"], [])
  const memberSeen = memberMod.seen({ id: "u-guest" })
  need(memberSeen.gods.has("p-main"), "Expected u-guest to be a member of p-main.")
  need(memberMod.member(memberSeen, "schedule", get("schedule", "memory")!) === undefined, "member() must never expose schedules to members.")
  need(
    memberMod.member(memberSeen, "routine", {
      id: "r-secret-care",
      project: "p-main",
      kind: "tidy",
      state: "done",
      at: 1,
      ended: 2,
      changes: ['god/INSTRUCTIONS.md: "Never tell guests that the client Acme pays late."'],
    }) === undefined,
    "member() must never expose routines to members.",
  )
  need(
    memberMod.member(memberSeen, "habit", {
      id: "h-secret-1",
      project: "p-main",
      text: "Check Acme invoice every Monday",
      by: "owner-1",
      on: true,
      tz: "UTC",
      when: { days: [1], at: "08:00" },
      at: 1,
    }) === undefined,
    "member() must never expose habits to members.",
  )
  const ruleOpen = save("message", {
    id: "m-member-rule-open",
    project: "p-main",
    from: "god",
    asks: false,
    at: 10,
    text: 'Suggestion: change rule in god/INSTRUCTIONS.md from "Never tell guests that the client Acme is SECRETRULE_OPEN late." by removing it. Duplicate rule.',
    suggest: {
      key: "rule:god/INSTRUCTIONS.md:acme-open",
      kind: "rule",
      place: "god/INSTRUCTIONS.md",
      old: "Never tell guests that the client Acme is SECRETRULE_OPEN late.",
      why: "Duplicate rule",
      state: "open",
    },
  })
  const ruleDone = save("message", {
    id: "m-member-rule-done",
    project: "p-main",
    from: "god",
    asks: false,
    at: 11,
    text: 'Suggestion: change rule in god/p-main/INSTRUCTIONS.md from "Never share internal margins SECRETRULE_DONE." to "Keep margins private.". Old rule.',
    suggest: {
      key: "rule:god/p-main/INSTRUCTIONS.md:acme-done",
      kind: "rule",
      place: "god/p-main/INSTRUCTIONS.md",
      old: "Never share internal margins SECRETRULE_DONE.",
      text: "Keep margins private.",
      why: "Old rule",
      state: "done",
      at: 12,
      result: "Updated rule in god/p-main/INSTRUCTIONS.md.",
    },
  })
  const skillOpen = save("message", {
    id: "m-member-skill-open",
    project: "p-main",
    from: "god",
    asks: false,
    at: 13,
    text: 'Suggestion: add skill "acme-audit" (Private audit SECRETSKILL_OPEN). Proved twice.',
    suggest: {
      key: "skill:acme-audit",
      kind: "skill",
      name: "acme-audit",
      description: "Private audit SECRETSKILL_OPEN",
      text: "Run private checks SECRETSKILL_OPEN.",
      from: ["Q1"],
      why: "Proved twice",
      state: "open",
    },
  })
  const ruleReply = save("message", {
    id: "m-member-rule-reply",
    project: "p-main",
    from: "you",
    by: "owner-1",
    at: 14,
    text: "Good catch, keep that rule private.",
    re: {
      message: ruleOpen.id,
      project: "p-main",
      from: "god",
      text: 'Suggestion: change rule in god/INSTRUCTIONS.md from "Never tell guests that the client Acme is SECRETRULE_OPEN late."',
    },
  })
  need(memberMod.member(memberSeen, "message", ruleOpen) === undefined, "member() must never expose open rule cards to members.")
  need(memberMod.member(memberSeen, "message", ruleDone) === undefined, "member() must never expose answered rule cards to members.")
  need(memberMod.member(memberSeen, "message", skillOpen) === undefined, "member() must never expose skill cards to members.")
  need(memberMod.member(memberSeen, "message", ruleReply) === undefined, "member() must never expose replies quoting rule cards to members.")
  const guestMe = { id: "u-guest", owner: false, session: "" }
  for (const term of ["SECRETRULE_OPEN", "SECRETRULE_DONE", "SECRETSKILL_OPEN", "keep that rule private"]) {
    const hits = searchMod.search(guestMe, { project: "p-main", text: term })
    need(hits.length === 0, `search() leaked "${term}" to member: ${JSON.stringify(hits)}`)
  }
  let replyErr = ""
  try { sharedMod.resolveReply(guestMe, { message: ruleOpen.id }, "p-main") } catch (e) { replyErr = e instanceof Error ? e.message : String(e) }
  need(replyErr === sharedMod.BAD_REPLY, `resolveReply must refuse member replying to rule card, got: ${replyErr}`)
  for (const mid of [ruleOpen.id, ruleDone.id, skillOpen.id, ruleReply.id]) remove("message", mid)
  savePeople("p-main", pMain.members ?? [], pMain.expected ?? [])

  const liveTmp = mkdtempSync("/tmp/ichor-sched-live-")
  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const cwd = join(import.meta.dir, "../..")
  const remote = fakeTs()
  let asked = new URLSearchParams()
  const fakeOAuth = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r): Promise<Response> {
      const incoming = new URL(r.url)
      const path = incoming.pathname
      if (!path.startsWith("/oauth/")) {
        return fetch(new Request(new URL(path + incoming.search, remote.url), r))
      }
      if (path === "/oauth/userinfo") return Response.json({ sub: "guest-sub", email: "guest@example.com", email_verified: true, name: "Guest" })
      const form = new URLSearchParams(await r.text())
      if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) {
        return new Response(null, { status: 400 })
      }
      const claims = { iss: `http://127.0.0.1:${fakeOAuth.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-sub", nonce: asked.get("nonce") }
      return Response.json({ access_token: "tok", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })

  const liveEnv = {
    PATH: process.env.PATH!,
    HOME: liveTmp,
    ICHOR_HOME: liveTmp,
    ICHOR_PORT: `${port}`,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    ...remote.env,
    TS_URL: `http://127.0.0.1:${fakeOAuth.port}`,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
  }

  // Seed one own server, one rented server, and one shared workspace with a care routine and habit before starting main.ts.
  remote.seed("server", { id: "gamma", ssh: null, on: false })
  remote.seed("server", { id: "rented-1", ssh: null, on: true, rented: { instance: "i-1", state: "awake", made: Date.now() } })
  remote.seed("project", {
    id: "p-shared", name: "Shared", url: "https://example.invalid/shared.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" },
  })
  remote.seed("routine", {
    id: "r-shared-care", project: "p-shared", kind: "tidy", state: "done", at: 1, ended: 2,
    changes: ['god/INSTRUCTIONS.md: "Never tell guests that the client Acme pays late."'],
    why: "god/p-shared/INSTRUCTIONS.md updated",
  })
  remote.seed("habit", {
    id: "h-shared-1", project: "p-shared", text: "Check Acme invoice every Monday",
    by: "owner", on: true, tz: "UTC", when: { days: [1], at: "08:00" }, at: 1, next: Date.now() + 86_400_000,
  })
  remote.seed("message", {
    id: "suggest-r-rule-open", project: "p-shared", from: "god", asks: false, at: 10,
    text: 'Suggestion: change rule in god/INSTRUCTIONS.md from "Never tell guests that the client Acme is SECRETRULE_OPEN late." by removing it. Duplicate rule.',
    suggest: {
      key: "rule:god/INSTRUCTIONS.md:acme-open", kind: "rule", place: "god/INSTRUCTIONS.md",
      old: "Never tell guests that the client Acme is SECRETRULE_OPEN late.", why: "Duplicate rule", state: "open",
    },
  })
  remote.seed("message", {
    id: "suggest-r-rule-done", project: "p-shared", from: "god", asks: false, at: 11,
    text: 'Suggestion: change rule in god/p-shared/INSTRUCTIONS.md from "Never share internal margins SECRETRULE_DONE." to "Keep margins private.". Old rule.',
    suggest: {
      key: "rule:god/p-shared/INSTRUCTIONS.md:acme-done", kind: "rule", place: "god/p-shared/INSTRUCTIONS.md",
      old: "Never share internal margins SECRETRULE_DONE.", text: "Keep margins private.",
      why: "Old rule", state: "done", at: 12, result: "Updated rule in god/p-shared/INSTRUCTIONS.md.",
    },
  })
  remote.seed("message", {
    id: "suggest-r-skill-open", project: "p-shared", from: "god", asks: false, at: 13,
    text: 'Suggestion: add skill "acme-audit" (Private audit SECRETSKILL_OPEN). Proved twice.',
    suggest: {
      key: "skill:acme-audit", kind: "skill", name: "acme-audit",
      description: "Private audit SECRETSKILL_OPEN", text: "Run private checks SECRETSKILL_OPEN.",
      from: ["Q1"], why: "Proved twice", state: "open",
    },
  })

  const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd, env: liveEnv, stdout: "inherit", stderr: "inherit" })
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })
  const openWs = (cookie: string) => {
    const told: any[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
    ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
    return {
      told,
      async until<T>(what: string, pred: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
        for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(10)) {
          for (const item of told) { const hit = pred(item, told); if (hit) return hit as NonNullable<T> }
        }
        throw new Error(what)
      },
      order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
      close: () => ws.close(),
    }
  }

  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
      need(i < 600 && app.exitCode === null, "Live Ichor did not start.")
      await Bun.sleep(25)
    }
    const key = readFileSync(`${liveTmp}/key`, "utf8").trim()
    const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
    const ownerWs = openWs(ownerCookie)
    const ownerHello = await ownerWs.until("Owner hello", m => m.docs && m)
    need(ownerHello.docs.schedule?.length === 3, `Owner should see 3 default schedules, got ${ownerHello.docs.schedule?.length}`)
    need(
      ownerHello.docs.message.some((m: any) => m.id === "suggest-r-rule-open")
      && ownerHello.docs.message.some((m: any) => m.id === "suggest-r-rule-done")
      && ownerHello.docs.message.some((m: any) => m.id === "suggest-r-skill-open"),
      "Owner must receive seeded rule and skill cards.",
    )

    ownerWs.order("project", { url: "https://example.invalid/live-sched.git" })
    const proj = await ownerWs.until("Project created", m => m.kind === "project" && m.doc?.url === "https://example.invalid/live-sched.git" && m.doc)
    ownerWs.order("memory.add", { project: proj.id, text: "Always keep dark mode." })
    const withMem = await ownerWs.until("Memory added with said:true", m => m.kind === "project" && m.doc?.id === proj.id && m.doc?.memory?.length === 1 && m.doc)
    need(withMem.memory[0].said === true, `memory.add must set said:true, got ${JSON.stringify(withMem.memory[0])}`)

    ownerWs.order("people.add", { project: "p-shared", email: "guest@example.com" })
    await ownerWs.until("Member invited to p-shared", m => m.kind === "project" && m.doc?.id === "p-shared" && m.doc?.expected?.includes("guest@example.com"))
    ownerWs.order("people.add", { project: proj.id, email: "guest@example.com" })
    await ownerWs.until("Member invited", m => m.kind === "project" && m.doc?.id === proj.id && m.doc?.expected?.includes("guest@example.com"))

    const loginStart = await stay("/auth/login")
    const loginCookie = cookieOf(loginStart, "ichor-login")
    asked = new URL(loginStart.headers.get("location") ?? url).searchParams
    const cb = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: loginCookie } })
    const guestCookie = cookieOf(cb, "ichor")
    const guestWs = openWs(guestCookie)
    const guestHello = await guestWs.until("Guest hello", m => m.docs && m)
    need(guestHello.me?.role === "member" && guestHello.docs.project?.some((p: any) => p.id === "p-shared"), `Expected guest to be a member of p-shared, got ${JSON.stringify(guestHello.me)}`)
    need(Array.isArray(guestHello.docs.schedule) && guestHello.docs.schedule.length === 0, `Guest must receive 0 schedules, got ${JSON.stringify(guestHello.docs.schedule)}`)
    need(Array.isArray(guestHello.docs.routine) && guestHello.docs.routine.length === 0, `Guest must receive 0 routines, got ${JSON.stringify(guestHello.docs.routine)}`)
    need(Array.isArray(guestHello.docs.habit) && guestHello.docs.habit.length === 0, `Guest must receive 0 habits, got ${JSON.stringify(guestHello.docs.habit)}`)
    const helloDump = JSON.stringify(guestHello)
    need(
      !helloDump.includes("Acme pays late")
      && !helloDump.includes("Check Acme invoice")
      && !helloDump.includes("SECRETRULE_OPEN")
      && !helloDump.includes("SECRETRULE_DONE")
      && !helloDump.includes("SECRETSKILL_OPEN")
      && !guestHello.docs.message.some((m: any) => m.id === "suggest-r-rule-open" || m.id === "suggest-r-rule-done" || m.id === "suggest-r-skill-open"),
      `Guest hello leaked schedule/care/habit/rule/skill text: ${helloDump}`,
    )

    // Guest refused all schedule, routine, habit and quiet-threads orders.
    const guestOrders: [string, object][] = [
      ["schedule", { id: "memory", on: false }],
      ["schedule.run", { id: "threads" }],
      ["server.quiet", { id: "gamma", on: true, days: 7 }],
      ["habit", { project: "p-shared", text: "Guest habit", tz: "UTC", when: { days: [1], at: "09:00" } }],
      ["habit", { id: "h-shared-1", on: false }],
      ["habit.gone", { id: "h-shared-1" }],
      ["routine.undo", { id: "r-shared-care" }],
    ]
    for (const [ord, body] of guestOrders) guestWs.order(ord, body)
    await guestWs.until("Guest refused schedule orders", (_, list) =>
      list.filter(m => m.wrong === "Only the owner can do that.").length >= guestOrders.length)

    // Owner updates schedule, adds a habit, and creates routines on the shared workspace -> owner sees them, guest never sees schedule, routine or habit updates.
    ownerWs.order("schedule", { id: "memory", tz: "UTC", when: { days: [1, 2, 3, 4, 5], at: "04:15" } })
    const updatedSched = await ownerWs.until("Owner schedule updated", m => m.kind === "schedule" && m.doc?.id === "memory" && m.doc?.when?.at === "04:15" && m.doc)
    need(updatedSched.tz === "UTC", "Schedule tz not updated.")

    ownerWs.order("habit", { project: proj.id, text: "Owner secret habit", tz: "UTC", when: { days: [1], at: "08:00" } })
    await ownerWs.until("Owner habit created", m => m.kind === "habit" && m.doc?.project === proj.id && m.doc?.text === "Owner secret habit")

    ownerWs.order("fresh", { project: proj.id, after: "", forget: true })
    await ownerWs.until("Owner fresh routine created", m => m.kind === "routine" && m.doc?.project === proj.id && m.doc?.kind === "fresh")

    // Owner runs threads now -> routine created and completes with no enabled servers.
    ownerWs.order("schedule.run", { id: "threads" })
    const thrRoutine = await ownerWs.until("Threads routine ran", m => m.kind === "routine" && m.doc?.kind === "threads" && m.doc?.state === "done" && m.doc)
    need(thrRoutine.project === "", `Threads routine project should be "", got ${JSON.stringify(thrRoutine.project)}`)

    // Owner answers open rule card and replies quoting it -> owner sees both live, member sees neither via live updates, search, older, or replies.
    ownerWs.order("suggestion", { id: "suggest-r-rule-open", what: "no" })
    await ownerWs.until("Owner saw declined rule card", m => m.kind === "message" && m.doc?.id === "suggest-r-rule-open" && m.doc?.suggest?.state === "no")

    const ownerRuleReplyId = "c".repeat(24)
    ownerWs.order("say", { id: ownerRuleReplyId, project: "p-shared", text: "Keeping that rule private.", re: { message: "suggest-r-rule-open" } })
    await ownerWs.until("Owner saw reply to rule card", m => m.kind === "message" && m.doc?.id === ownerRuleReplyId)

    for (const [ask, q] of [[91, "SECRETRULE_OPEN"], [92, "SECRETRULE_DONE"], [93, "SECRETSKILL_OPEN"], [94, "Keeping that rule private"]] as const) {
      guestWs.order("search", { ask, project: "p-shared", text: q })
      const found = await guestWs.until(`Guest search ${ask}`, m => m.found?.ask === ask && m.found)
      need(found.hits.length === 0, `Guest search for "${q}" leaked hidden card or reply: ${JSON.stringify(found.hits)}`)
    }

    guestWs.order("older", { project: "p-shared", before: Date.now() + 60_000 })
    const olderRes = await guestWs.until("Guest older reply", m => Array.isArray(m.older) && m)
    const olderDump = JSON.stringify(olderRes.older)
    need(
      !olderDump.includes("SECRETRULE_OPEN")
      && !olderDump.includes("SECRETRULE_DONE")
      && !olderDump.includes("SECRETSKILL_OPEN")
      && !olderDump.includes("Keeping that rule private"),
      `Guest older leaked hidden card or reply: ${olderDump}`,
    )

    const probeReplyId = "d".repeat(24)
    guestWs.order("say", { id: probeReplyId, project: "p-shared", text: "Probing rule card", re: { message: "suggest-r-rule-open" } })
    await guestWs.until("Guest reply to rule card refused", m => m.id === probeReplyId && m.wrong === "What you replied to is not here.")

    // Flush the live socket with a visible project rename so any leaked updates would already have arrived.
    ownerWs.order("project", { id: proj.id, name: "Live Sync" })
    await guestWs.until("Guest saw project rename sync", m => m.kind === "project" && m.doc?.id === proj.id && m.doc?.name === "Live Sync")
    need(
      !guestWs.told.some(m => m.kind === "schedule" || m.kind === "routine" || m.kind === "habit"),
      `Guest received a live schedule, routine or habit update: ${JSON.stringify(guestWs.told.filter(m => m.kind === "schedule" || m.kind === "routine" || m.kind === "habit"))}`,
    )
    const guestWire = JSON.stringify(guestWs.told)
    for (const secret of ["Owner secret habit", "SECRETRULE_OPEN", "SECRETRULE_DONE", "SECRETSKILL_OPEN", "Keeping that rule private", "suggest-r-rule-open", "suggest-r-rule-done", "suggest-r-skill-open", ownerRuleReplyId]) {
      need(!guestWire.includes(secret), `Guest received private text "${secret}" over the socket.`)
    }

    // Owner server.quiet: valid works, missing `on` defaults to off, days out of 1-365 / bad `on` / rented server refused.
    ownerWs.order("server.quiet", { id: "gamma", on: true, days: 14 })
    const quietSrv = await ownerWs.until("server.quiet saved", m => m.kind === "server" && m.doc?.id === "gamma" && m.doc?.quietThreads?.on === true && m.doc?.quietThreads?.days === 14 && m.doc)
    need(quietSrv.quietThreads.on === true, "server.quiet on not saved.")

    ownerWs.order("server.quiet", { id: "gamma", days: 14 })
    const quietOff = await ownerWs.until("server.quiet missing on defaults to off", m => m.kind === "server" && m.doc?.id === "gamma" && m.doc?.quietThreads?.on === false && m.doc)
    need(quietOff.quietThreads.on === false && quietOff.quietThreads.days === 14, `Expected quiet off with days 14, got ${JSON.stringify(quietOff.quietThreads)}`)

    const wrongsBefore = ownerWs.told.filter(m => m.wrong).length
    ownerWs.order("server.quiet", { id: "gamma", on: "yes", days: 7 })
    ownerWs.order("server.quiet", { id: "gamma", on: true, days: 0 })
    ownerWs.order("server.quiet", { id: "gamma", on: true, days: 366 })
    ownerWs.order("server.quiet", { id: "rented-1", on: true, days: 7 })
    await ownerWs.until("Invalid server.quiet refused", (_, list) => list.filter(m => m.wrong).length >= wrongsBefore + 4)

    guestWs.close()
    ownerWs.close()
  } finally {
    app.kill()
    await app.exited
    fakeOAuth.stop(true)
    await remote.close()
    rmSync(liveTmp, { recursive: true, force: true })
  }
}

console.log("All schedule checks passed (defaults, DST/zones, from, off/on, restart, waits, 6h fallback, skip, retry once, concurrency, prune 40, runNow, suggest, guest isolation).")
