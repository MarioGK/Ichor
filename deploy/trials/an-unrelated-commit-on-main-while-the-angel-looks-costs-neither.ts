/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, assertPartsAddUp, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("an unrelated commit on main while the Angel looks costs neither a round nor a retry", async c => {
  const p = c.project({ push: "alone" }, { "base.txt": "base\n" })
  let judgeRuns = 0
  const pushUnrelatedToMain = () => {
    const dir = `${root}/repos/unrelated-${Date.now()}`
    gitCmd(["clone", "-q", p.url, dir])
    writeFileSync(join(dir, "unrelated.txt"), "from another commit\n")
    gitCmd(["add", "unrelated.txt"], dir)
    gitCmd(["commit", "-q", "-m", "Unrelated change on main"], dir)
    gitCmd(["push", "-q", "origin", "main"], dir)
    rmSync(dir, { recursive: true, force: true })
  }
  c.agent(byRole({
    leader: json({
      summary: "Add feature.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write feature.txt", brief: "Create feature.txt", role: "builder", done_means: "feature.txt says ready", files: ["feature.txt"], after: [] }],
      tests: ["feature.txt says ready"],
      ask: false,
    }),
    builder: t => {
      t.write("feature.txt", "ready\n")
      t.ship("Add feature.txt")
      return json({ done: true, summary: "Created feature.txt", checks: [{ what: "cat feature.txt", passed: true, saw: "ready" }] })
    },
    judge: () => {
      judgeRuns++
      if (judgeRuns === 1) pushUnrelatedToMain()
      return json({ passed: true, evidence: ["feature.txt says ready"], problems: [] })
    },
  }))
  const q = c.post(p, { title: "Feature while main moves", goal: "feature.txt says ready" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(judgeRuns === 1, `One Angel is enough when main moved on, saw ${judgeRuns}.`)
  need(done.round === 1, `Main moving on must not use a round, saw round ${done.round}.`)
  need(c.mainFile(p, "feature.txt") === "ready\n" && c.mainFile(p, "unrelated.txt") === "from another commit\n", "Both feature.txt and unrelated.txt must be on main.")
  need(!(done.events ?? []).some(e => e.what === "again" || e.what === "back"), "It is no second try: it is joined and tested once more.")
  const pMoved = assertPartsAddUp(done, c.tasks(q.id))
  need(pMoved.rounds === 1 && pMoved.merges === 0 && !pMoved.again.length, `The history counts no retry, got ${JSON.stringify(pMoved.again)}.`)
})
