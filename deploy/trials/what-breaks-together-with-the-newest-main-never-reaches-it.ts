/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("what breaks together with the newest main never reaches it", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n" })
  let judgeRuns = 0, mainBeforeShort = "", repairRan = false

  c.agent(byRole({
    leader: json({
      summary: "Edit l1 of shared.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Edit l1", brief: "Replace l1 with from-Q1", role: "builder", done_means: "shared.txt has from-Q1", proof: [{ run: "if grep -q '^from-main$' shared.txt && grep -q '^from-Q1$' shared.txt; then echo 'error: from-Q1 breaks with from-main in shared.txt'; exit 1; fi", why: "trial" }], files: ["shared.txt"], after: [] }],
      tests: ["shared.txt has from-Q1 and works with main"],
      ask: false,
    }),
    builder: t => {
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t.write("shared.txt", cur.replace("l1\n", "from-Q1\n"))
      t.ship("Edit l1")
      return json({ done: true, summary: "Edited l1", checks: [{ what: "cat shared.txt", passed: true, saw: "from-Q1" }] })
    },
    repair: t => {
      repairRan = true
      need(c.mainCommit(p) === mainBeforeShort && !c.mainFile(p, "shared.txt").includes("from-Q1"),
        `A failed last test must never push to main (main=${c.mainCommit(p)}, expected=${mainBeforeShort}).`)
      need(t.message.includes("from-Q1 breaks with from-main"), `Repair must see what failed:\n${t.message}`)
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t.write("shared.txt", cur.replace("from-Q1\n", "from-Q1-fixed\n"))
      t.ship("Fix short check break")
      return json({ done: true, summary: "Fixed compatibility with from-main", checks: [{ what: "cat shared.txt", passed: true, saw: "from-Q1-fixed" }] })
    },
    judge: () => {
      judgeRuns++
      if (judgeRuns === 1) {
        const dir = `${root}/repos/fail-short-main-${Date.now()}`
        gitCmd(["clone", "-q", p.url, dir])
        const cur = readFileSync(join(dir, "shared.txt"), "utf8")
        writeFileSync(join(dir, "shared.txt"), cur.replace("l8\n", "from-main\n"))
        gitCmd(["commit", "-qam", "Main changed l8"], dir)
        gitCmd(["push", "-q", "origin", "main"], dir)
        mainBeforeShort = gitCmd(["rev-parse", "HEAD"], dir).trim()
        rmSync(dir, { recursive: true, force: true })
      }
      return json({ passed: true, evidence: ["shared.txt verified"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Failing short check", goal: "shared.txt works with main" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(repairRan && judgeRuns === 2, `Expected a repair and a second look of the Angel, saw repair=${repairRan} judge=${judgeRuns}.`)
  need(done.round === 1, `A clash with the newest main must not consume a Judge round, saw round=${done.round}.`)
  need(c.mainCommit(p) === done.commit, "Main must have the delivered commit.")
  const mainText = c.mainFile(p, "shared.txt")
  need(mainText.includes("from-Q1-fixed\n") && mainText.includes("from-main\n") && !mainText.includes("from-Q1\n"), `Main must have fixed content, got: ${mainText}`)
})
