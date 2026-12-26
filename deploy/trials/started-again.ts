/** A quest that was stuck by the clock and is started again has a new hour: it goes to work, and gets stuck when that one is over too. */
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import type { KeptTask } from "../../src/quests.ts"
import type { Trial, Turn } from "../trial.ts"

const MIN = 60_000
type Ctx = Parameters<Parameters<Trial["scenario"]>[1]>[0]

export default async ({ scenario, need: assert, json, byRole, passCheck, finishFakeThread }: Trial) => {
  const need: Trial["need"] = assert
  const plan = json({ summary: "One.", hard: 1, tests: ["ok"], ask: false, tasks: [{ n: 1, title: "Write it", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "grep -q right a.txt", before: true }], files: ["a.txt"], after: [] }] })
  const passed = json({ passed: true, evidence: ["ok"], problems: [] })
  const held = { status: "running" as const, text: "" }

  /** A Leader that plans one part, and a builder that is held open. Says who was called. */
  const agents = (c: Ctx) => {
    const seen = { leaders: 0, builders: [] as Turn[] }
    c.agent(byRole({
      leader: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        seen.leaders++
        return plan
      },
      builder: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        seen.builders.push(t)
        return held
      },
      check: passCheck,
      judge: passed,
    }))
    return seen
  }

  const get = (c: Ctx, id: string) => c.store.get("quest", id)!

  /** It goes on: an agent has begun, and after a while the quest is still at work. */
  const atWork = async (c: Ctx, id: string, begun: () => boolean) => {
    let since = 0
    await c.waitUntil("it stays at work", () => {
      const q = get(c, id)
      need(q.state !== "stuck", `It is stuck again: ${q.why}`)
      if (!begun() || q.state !== "working") { since = 0; return false }
      since ||= Date.now()
      return Date.now() - since >= 1_500
    })
  }

  /** Makes it late: its hour and its plan began that long ago. A plan that has just come is not ended by the hour. */
  const late = (c: Ctx, id: string, minutes: number, again?: number) => {
    const q = get(c, id), from = Date.now() - minutes * MIN
    c.store.save("quest", { ...q, clock: { ...q.clock!, from, ...(again && { again }) }, events: q.events!.map(e => e.what === "planned" ? { ...e, at: from } : e) })
  }

  /** A quest whose builder is at work and whose hour ran out for the second time. */
  const stuckByClock = async (c: Ctx, seen: { builders: Turn[] }) => {
    const p = c.project({ push: "alone" })
    const q = c.post(p, { title: "Again", goal: "a.txt" })
    await atWork(c, q.id, () => seen.builders.length === 1)
    late(c, q.id, 121, 1)
    return await c.waitFor(q.id, x => x.state === "stuck")
  }

  await scenario("clock anew: try again and an answer start a new hour, and a second one that ends gets it stuck", async c => {
    const quests = await import("../../src/quests.ts")
    const seen = agents(c)
    const stuck = await stuckByClock(c, seen)
    const before = Date.now()
    c.act(stuck, "again")
    await atWork(c, stuck.id, () => seen.builders.length === 2)
    const clock = get(c, stuck.id).clock!
    need(clock.last && clock.from >= before, `Try again gives a new hour: ${JSON.stringify(clock)}`)

    const task = c.tasks(stuck.id)[0] as KeptTask
    c.store.save("task", { ...task, slow: true, run: { ...task.run!, started: Date.now() - 31 * MIN } } as KeptTask)
    late(c, stuck.id, 61)
    const again = await c.waitFor(stuck.id, x => x.state === "stuck")
    need(/^Not done in time/.test(again.why ?? "") && seen.leaders === 1, `The second hour ends it, without a new plan: ${seen.leaders} ${again.why}`)

    quests.add(again, "yes")
    await atWork(c, stuck.id, () => seen.builders.length === 3)
    need(get(c, stuck.id).clock?.last, "An answer of the owner gives a new hour too.")
  })

  await scenario("clock anew: a repair of the God really begins and is delivered", async c => {
    const { stuckHelp } = await import("../../src/stuck.ts")
    stuckHelp.on = true
    let gods = 0
    const seen = { builders: [] as Turn[] }
    c.agent(byRole({
      leader: plan,
      builder: t => {
        if (t.message.startsWith("Stop now")) return "Stopped."
        seen.builders.push(t)
        // The one of the repair has written its part, and only its answer is still to come.
        if (seen.builders.length === 2) { t.write("a.txt", "right\n"); t.ship("Write a.txt") }
        return held
      },
      check: passCheck,
      judge: passed,
      god: () => { gods++; return json({ reply: "It ran out of time.\nRepairing it now.", fix: { do: "repair", text: "Write right into a.txt." } }) },
    }))
    const p = c.project({ push: "alone" })
    const q = c.post(p, { title: "Repaired", goal: "a.txt" })
    await atWork(c, q.id, () => seen.builders.length === 1)
    late(c, q.id, 121, 1)
    await c.waitFor(q.id, x => !!x.events?.some(e => e.what === "stuck"))
    // The God's repair takes it out of being stuck.
    await c.waitFor(q.id, x => x.state !== "stuck")
    await atWork(c, q.id, () => seen.builders.length === 2)
    need(get(c, q.id).clock?.last, "The repair has a new hour.")
    finishFakeThread(seen.builders[1]!.thread, json({ done: true, summary: "Wrote it" }))
    const done = await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
    const stops = done.events!.filter(e => e.what === "stuck").length
    need(done.state === "delivered" && gods === 1 && stops === 1 && done.help?.total === 1, `${done.state} ${done.why} god=${gods} stuck=${stops} total=${done.help?.total}`)
  })

  await scenario("clock anew: a pause does not count and gives no new hour", async c => {
    const seen = agents(c)
    const p = c.project({ push: "alone" })
    const q = c.post(p, { title: "Paused", goal: "a.txt" })
    await atWork(c, q.id, () => seen.builders.length === 1)
    c.act(get(c, q.id), "pause")
    const now = Date.now(), from = now - 100 * MIN, paused = get(c, q.id)
    c.store.save("quest", {
      ...paused, clock: { from },
      events: [
        ...paused.events!.filter(e => e.what !== "paused").map(e => ({ ...e, at: from })),
        { at: now - 90 * MIN, what: "paused" as const },
        { at: now - 80 * MIN, what: "added" as const },
      ],
    })
    c.act(get(c, q.id), "resume")
    await atWork(c, q.id, () => true)
    const clock = get(c, q.id).clock!
    need(clock.from === from && !clock.last && !clock.again, `The same hour goes on: ${JSON.stringify(clock)}`)

    late(c, q.id, 200)
    const anew = await c.waitFor(q.id, x => x.clock?.again === 1 || x.state === "stuck")
    need(anew.state !== "stuck", `The first hour that ends plans anew: ${anew.why}`)
    await atWork(c, q.id, () => seen.leaders === 2 && seen.builders.length === 2)
  })

  await scenario("clock anew: the new hour is still there after a restart", async c => {
    const seen = agents(c)
    const stuck = await stuckByClock(c, seen)
    c.act(stuck, "again")
    await atWork(c, stuck.id, () => seen.builders.length === 2)
    const saved = get(c, stuck.id)
    need(saved.clock?.last, `It has a new hour: ${JSON.stringify(saved.clock)}`)

    // A fresh Bun process reads the store with nothing in memory. The agents still answer from here, so nothing may block.
    const script = `${process.env.ICHOR_TRIAL_ROOT}/restart-clock.ts`
    writeFileSync(script, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}

for (const s of store.all("server")) store.show("server", { ...s, load: { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 } })
const check = () => {
  const q = store.get("quest", ${JSON.stringify(stuck.id)})
  if (q?.state !== "working" || !q.clock?.last || q.clock.from !== ${saved.clock!.from}) throw new Error("After the restart: " + JSON.stringify(q))
}
check()
for (const end = Date.now() + 1_500; Date.now() < end;) {
  quests.tick()
  await Bun.sleep(40)
  check()
}
process.exit(0)
`)
    const proc = Bun.spawn([process.execPath, script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    need(code === 0, `Restarted engine: ${err || out}`)
  })

  await scenario("clock anew: a repair that came to nothing by the clock is given back once", async c => {
    const { keepHour } = await import("../../src/quests.ts")
    const { stuckHelp } = await import("../../src/stuck.ts")
    stuckHelp.on = true
    const p = c.project({ push: "alone" })
    // Nothing here waits, so no engine step comes in between: the hour alone decides.
    const q = c.post(p, { title: "Given back", goal: "a.txt" })
    const task = { id: `${q.id}-1`, quest: q.id, n: 1, title: "Write it", brief: "Write a.txt", role: "builder" as const, done_means: "ok", after: [], state: "waiting" as const, tries: 0 }
    const key = "plans:fault|a.txt"
    const repair = (ago: number, lost?: boolean) => ({ n: 1, do: "repair", key, at: Date.now() - ago, ...(lost && { lost }) })

    /** The hour of a quest with these repairs runs out. Says what is counted afterwards. */
    const runsOut = (total: number, tried: ReturnType<typeof repair>[], run?: KeptTask["run"]) => {
      c.store.save("task", { ...task, ...(run && { run }) } as KeptTask)
      c.store.save("quest", { ...get(c, q.id), state: "working", clock: { from: Date.now() - 121 * MIN, again: 1, last: true }, help: { state: "looking", n: 1, reasons: [{ key, tries: total }], total, tried } })
      need(keepHour(p, get(c, q.id)) && get(c, q.id).state === "stuck", `The hour ends it: ${get(c, q.id).state}`)
      const help = get(c, q.id).help!
      return { total: help.total, reason: help.reasons[0]?.tries, lost: help.tried?.map(x => !!x.lost) }
    }
    const is = (got: unknown, want: unknown, what: string) => need(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}`)

    is(runsOut(2, [repair(20 * MIN), repair(1_000)]), { total: 1, reason: 1, lost: [false, true] }, "The lost repair is given back, the earlier one counts")
    is(runsOut(2, [repair(20 * MIN, true), repair(1_000)]), { total: 2, reason: 2, lost: [true, false] }, "Never twice in a row")
    const began = repair(1_000), now = Date.now()
    is(runsOut(1, [began], { server: "beta", thread: "began", link: "", model: "", started: now, ended: now }), { total: 1, reason: 1, lost: [false] }, "An agent began, so it counts")
  })
}
