/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { gitCmd, defaultModels, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("proof: restart during a proof goes on", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "res.txt": "0\n" })
  // Seed a branch + commit as if builder already pushed and Ichor restarted mid-proof.
  const tmpWt = `${root}/seed-restart`
  gitCmd(["clone", "-q", p.url, tmpWt])
  const base = gitCmd(["rev-parse", "HEAD"], tmpWt).trim()
  gitCmd(["checkout", "-q", "-b", "ichor/q1"], tmpWt)
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q1"], tmpWt)
  gitCmd(["checkout", "-q", "-b", "ichor/q1-1-abc"], tmpWt)
  writeFileSync(`${tmpWt}/res.txt`, "restarted\n")
  gitCmd(["add", "res.txt"], tmpWt)
  gitCmd(["commit", "-q", "-m", "Write restarted"], tmpWt)
  const commit = gitCmd(["rev-parse", "HEAD"], tmpWt).trim()
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q1-1-abc"], tmpWt)
  rmSync(tmpWt, { recursive: true, force: true })

  const q = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Restart proof", goal: "res.txt says restarted",
    state: "working", round: 1, at: Date.now(), ready: Date.now(),
  })
  c.store.save("task", {
    id: `${q.id}-1`, quest: q.id, n: 1, title: "Write res", brief: "Write restarted to res.txt",
    role: "builder", done_means: "res.txt says restarted",
    prove: [{ run: "grep -q '^restarted$' res.txt", before: true }],
    proofs: [{ id: "P1", n: 1, what: { run: "grep -q '^restarted$' res.txt", before: true }, state: "runs" }],
    files: ["res.txt"], after: [], state: "running", tries: 1,
    commit, base, summary: "Wrote restarted.",
    run: { server: "alpha", thread: "thr-restarted", link: "t3://trial/thr-restarted", model: defaultModels.party, branch: "ichor/q1-1-abc", started: Date.now() - 5000, ended: Date.now() - 2000 },
  })
  c.agent(byRole({
    judge: json({ passed: true, built: "Wrote restarted.", evidence: ["ok"], asked: [{ of: 1, what: "restart", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "res.txt") === "restarted\n", "Restarted proof quest must finish and deliver.")
  need(done.proofs?.[0]?.state === "ok", `Expected ok proof after restart, got ${JSON.stringify(done.proofs)}`)
})
