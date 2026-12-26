/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, quests, syncServerLoads, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("addition with a God that fails or does not answer lands in the quest once", async c => {
  const p1 = c.project({ push: "alone" })
  const p2 = c.project({ push: "alone" })
  const b1Turns: string[] = [], b2Turns: string[] = []
  let q1Num = 0, q2Num = 0
  let godCalls = 0
  const failWords = "Words when God fails 3 times."
  const timeoutWords = "Words when God has no server for 10 min."

  c.agent(byRole({
    god: () => {
      godCalls++
      return "unreadable non-json garbage"
    },
    leader: json({
      summary: "Write f.txt.", hard: 1,
      tasks: [{ n: 1, title: "Write f", brief: "Write f.txt", role: "builder", done_means: "ok", files: ["f.txt"], after: [] }],
      tests: ["ok"], ask: false,
    }),
    builder: t => {
      if (t.title.includes(`[Q${q1Num}]`)) {
        b1Turns.push(t.message)
        if (b1Turns.length === 1) return { text: "", status: "running" }
        t.write("f.txt", `q1-${b1Turns.length}\n`)
        t.ship("q1")
        return json({ done: true, summary: "Done q1" })
      }
      b2Turns.push(t.message)
      if (b2Turns.length === 1) return { text: "", status: "running" }
      t.write("f.txt", `q2-${b2Turns.length}\n`)
      t.ship("q2")
      return json({ done: true, summary: "Done q2" })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  // Part 1: God fails all misses -> words fall back into q1 once, closed as steer.
  const q1 = c.post(p1, { title: "Quest fail god", goal: "Write f.txt.", words: ["Base 1"] })
  q1Num = q1.n
  await c.waitUntil("q1 builder running", () => c.tasks(q1.id).some(t => t.state === "running" && !!t.run && !t.run.ended), 45_000)
  // Make timeout long for Part 1 so fallback happens strictly from 3 misses, not timeout.
  god.aboutTiming.waitMs = 60_000
  const r1 = c.act(q1, "say", failWords)
  need(!!r1?.note, "act(say) on q1 must create note")
  await c.waitUntil("m1 falls back after misses", () => c.store.get("message", r1!.note!)?.note === "done", 45_000)
  const m1 = c.store.get("message", r1!.note!)!
  const q1After = c.store.get("quest", q1.id)!
  need(godCalls >= 3, `Expected at least 3 failed God attempts before fallback, got ${godCalls}`)
  need(m1.became?.kind === "steer" && m1.became.quest === q1.id && m1.state === undefined,
    `Failed-God addition must close as steer on q1: ${JSON.stringify(m1)}`)
  need((q1After.words ?? []).filter(w => w === failWords).length === 1,
    `failWords must land in q1 exactly once: ${JSON.stringify(q1After.words)}`)
  need(!c.store.all("message").some(m => m.id === `missed-${r1!.note}`),
    "Fallback addition must not emit a failed-note missed chat error.")
  await c.waitUntil("q1 builder received fallback words", () => b1Turns.some(m => m.includes(failWords)), 45_000)

  // Part 2: God cannot answer at all (all servers full) and 10 min passes -> words land in q2 once.
  const q2 = c.post(p2, { title: "Quest no server", goal: "Write f.txt.", words: ["Base 2"] })
  q2Num = q2.n
  await c.waitUntil("q2 builder running", () => c.tasks(q2.id).some(t => t.state === "running" && !!t.run && !t.run.ended), 45_000)
  god.aboutTiming.waitMs = 150
  world.fullServers = true
  syncServerLoads()
  const r2 = c.act(q2, "say", timeoutWords)
  need(!!r2?.note, "act(say) on q2 must create note")
  await c.waitUntil("m2 falls back after aboutTiming.waitMs", () => c.store.get("message", r2!.note!)?.note === "done", 45_000)
  const m2 = c.store.get("message", r2!.note!)!
  const q2After = c.store.get("quest", q2.id)!
  need(m2.became?.kind === "steer" && m2.became.quest === q2.id, `Timed-out addition must close as steer on q2: ${JSON.stringify(m2)}`)
  need((q2After.words ?? []).filter(w => w === timeoutWords).length === 1,
    `timeoutWords must land in q2 exactly once: ${JSON.stringify(q2After.words)}`)
  // Extra ticks must never duplicate.
  quests.tick(); quests.tick()
  need((c.store.get("quest", q2.id)!.words ?? []).filter(w => w === timeoutWords).length === 1,
    "Repeated ticks must never add fallback words twice.")

  world.fullServers = false
  syncServerLoads()
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  need(b2Turns.some(m => m.includes(timeoutWords)), "q2 builder must receive timed-out fallback words.")
})
