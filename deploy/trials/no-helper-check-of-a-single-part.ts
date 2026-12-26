/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("no helper check of a single part", async c => {
  const p = c.project({ push: "alone" })
  let buildTries = 0, judgeCalls = 0
  c.agent(byRole({
    leader: json({
      summary: "Write solo.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Write solo", brief: "Write v2 to solo.txt", role: "builder", done_means: "solo.txt says v2", proof: [{ run: "grep -q '^v' solo.txt", why: "solo check" }], files: ["solo.txt"], after: [] },
      ],
      tests: ["solo.txt says v2"],
      ask: false,
    }),
    builder: t => {
      buildTries++
      if (buildTries === 1) {
        t.write("solo.txt", "broken\n")
        t.ship("Write broken solo.txt")
        return json({ done: true, summary: "Tried solo.txt", checks: [{ what: "bun run check", passed: false, saw: "failed test" }] })
      }
      throw new Error("The builder writes once.")
    },
    repair: t => {
      if (!judgeCalls) {
        buildTries++
        t.write("solo.txt", "v1\n")
        t.ship("Write v1 solo.txt")
        return json({ done: true, summary: "Wrote solo.txt" })
      }
      t.write("solo.txt", "v2\n")
      t.ship("Repair solo.txt to v2")
      return json({ done: true, summary: "Repaired solo.txt", checks: [{ what: "bun run check", passed: true, saw: "ok" }] })
    },
    check: () => { throw new Error("No helper check runs any more.") },
    judge: () => {
      judgeCalls++
      if (judgeCalls === 1) return json({ passed: false, evidence: ["solo.txt says v1"], findings: [{ text: "solo.txt must say v2", stops: "must", was: 0 }] })
      return json({ passed: true, evidence: ["solo.txt says v2"], problems: [] })
    },
  }))
  const q = c.post(p, { title: "Solo builder skips helper check", goal: "solo.txt says v2" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(buildTries === 2, `Expected builder to repair after the failed test, saw ${buildTries} tries.`)
  need(judgeCalls === 2, `Expected 2 Judge calls, saw ${judgeCalls}.`)
  const checkTurns = c.turns.filter(t => t.title.includes("[CHECK]"))
  need(checkTurns.length === 0, `Expected no [CHECK] turns, saw ${checkTurns.map(t => t.title).join(", ")}.`)
  need(!(done.events ?? []).some(e => e.what === "check"), "Quest events must contain no check event.")
  const tasks = c.tasks(q.id)
  need(tasks.length === 3 && tasks.every(t => t.state === "done"), `Expected the task and two repairs done, got ${JSON.stringify(tasks.map(t => ({ n: t.n, state: t.state })))}`)
  need(c.mainFile(p, "solo.txt") === "v2\n", `Expected solo.txt to say v2, got ${c.mainFile(p, "solo.txt")}`)
})
