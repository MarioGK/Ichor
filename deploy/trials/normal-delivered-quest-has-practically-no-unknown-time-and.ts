/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { assertPartsAddUp, scenario, passCheck } from "../trial-kit.ts"

await scenario("normal delivered quest has practically no unknown time and parts add up", async c => {
  const p = c.project({ push: "alone" })
  c.agent(byRole({
    leader: async () => {
      await Bun.sleep(60)
      return json({
        summary: "Add one.txt then two.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write one", plain: "Create the first file.", brief: "Create one.txt", role: "builder", done_means: "one.txt exists", files: ["one.txt"], after: [] },
          { n: 2, title: "Write two", plain: "Create the second file.", brief: "Create two.txt", role: "builder", done_means: "two.txt exists", files: ["two.txt"], after: [1] },
        ],
        tests: ["one.txt and two.txt exist"],
        ask: false,
      })
    },
    builder: async t => {
      await Bun.sleep(60)
      const file = t.title.includes("one") ? "one.txt" : "two.txt"
      t.write(file, `${file}\n`)
      t.ship(`Add ${file}`)
      return json({ done: true, result: `${file} is now in place.`, summary: `Created ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: file }] })
    },
    check: async () => {
      await Bun.sleep(40)
      return passCheck
    },
    judge: async () => {
      await Bun.sleep(60)
      return json({ passed: true, built: "Added one.txt and two.txt.", evidence: ["both files exist"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Recorded steps quest", goal: "one.txt and two.txt exist on main" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const evs = done.events ?? []
  const steps = evs.filter(e => e.what === "step").map(e => e.step)
  for (const kind of ["branch", "start", "join", "send"] as const) {
    need(steps.includes(kind), `Expected step "${kind}" in events, saw ${JSON.stringify(steps)}`)
  }
  for (let i = 1; i < evs.length; i++) {
    const a = evs[i - 1]!, b = evs[i]!
    need(!(a.what === "step" && b.what === "step" && a.step === b.step && a.n === b.n),
      `Consecutive duplicate step event found: ${JSON.stringify([a, b])}`)
  }
  const pNorm = assertPartsAddUp(done, c.tasks(q.id))
  need(pNorm.parts.preparing > 0, `Expected positive preparing time, got ${JSON.stringify(pNorm.parts)}`)
  // Only the tiny tick boundary (~40ms) after planned may be unknown; keep limit generous enough not to flake (< 0.05 min = 3s).
  need(pNorm.parts.unknown < 0.05, `Expected practically no unknown time (< 0.05 min), got ${pNorm.parts.unknown} min (total ${pNorm.minutes} min, parts=${JSON.stringify(pNorm.parts)})`)
})
