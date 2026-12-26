/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { gitCmd, provenMod, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("proof: quest planned before this version still delivers and says Not proven", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" })
  // Seed quest branch + working quest with a task planned before Quest 32 (no `prove` field).
  const tmpWt = `${root}/seed-legacy`
  gitCmd(["clone", "-q", p.url, tmpWt])
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q1"], tmpWt)
  rmSync(tmpWt, { recursive: true, force: true })

  const q = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Legacy quest", goal: "legacy.txt exists",
    state: "working", round: 1, at: Date.now(), ready: Date.now(),
  })
  c.store.save("task", {
    id: `${q.id}-1`, quest: q.id, n: 1, title: "Write legacy", brief: "Create legacy.txt",
    role: "builder", done_means: "legacy.txt exists", files: ["legacy.txt"], after: [], state: "waiting", tries: 0,
  })
  c.agent(byRole({
    builder: t => {
      t.write("legacy.txt", "legacy\n")
      t.ship("Create legacy.txt")
      return json({ done: true, result: "Created legacy.txt.", summary: "Created legacy.txt." })
    },
    judge: json({ passed: true, built: "Created legacy.txt.", evidence: ["legacy.txt exists"], findings: [] }),
  }))
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "legacy.txt") === "legacy\n", "Legacy quest must deliver without getting stuck.")
  const doneMsg = c.store.all("message").find(m => m.id.startsWith(`done-${q.id}-`))
  need(doneMsg && doneMsg.text.includes("Not proven"), `Legacy delivery must say Not proven:\n${doneMsg?.text}`)
  need(provenMod.provenCount(provenMod.provenRows(done, c.tasks(q.id))).proven === 0, "Legacy quest must have 0 proven.")
})
