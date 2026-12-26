/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { mediaMod, scenario } from "../trial-kit.ts"

await scenario("proof: output with a key shows it nowhere", async c => {
  c.rawAnswers(true)
  const secret = "ghp_SecretToken1234567890abcdef123456"
  const p = c.project({ push: "alone" }, { "run.sh": `echo "KEY=${secret}"\nexit 1\n` })
  c.agent(byRole({
    leader: json({
      summary: "Fix run.sh.",
      hard: 1,
      tasks: [{
        n: 1, title: "Fix run.sh", brief: "Make run.sh exit 0", role: "builder",
        done_means: "run.sh exits 0",
        proof: [{ run: "bash run.sh", before: true }],
        files: ["run.sh"], after: [],
      }],
      tests: ["bash run.sh exits 0"],
      ask: false,
    }),
    builder: t => {
      if (t.turn === 1) {
        t.write("run.sh", `echo "FAIL_KEY=${secret}"\nexit 1\n`)
        t.ship("Still failing with secret")
        return json({ done: true, result: "Updated run.sh.", summary: "Tried fixing run.sh." })
      }
      t.write("run.sh", `echo "PASS_KEY=${secret}"\nexit 0\n`)
      t.ship("Fix run.sh")
      return json({ done: true, result: "Fixed run.sh.", summary: "run.sh exits 0." })
    },
    judge: json({ passed: true, built: "Fixed run.sh.", evidence: ["verified"], asked: [{ of: 1, what: "run.sh", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Hide proof key", goal: "run.sh exits 0" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const tasks = c.tasks(q.id)
  need(!JSON.stringify(tasks).includes(secret), "Secret leaked into stored task!")
  need(!JSON.stringify(done).includes(secret), "Secret leaked into stored quest!")
  need(!JSON.stringify(c.store.all("message")).includes(secret), "Secret leaked into stored messages!")
  need(!c.turns.map(t => t.message).join("\n").includes(secret), "Secret leaked into agent prompt!")
  const outIds = [
    ...(done.proofs ?? []).flatMap(pr => [pr.now?.out, pr.before?.out]),
    ...tasks.flatMap(t => (t.proofs ?? []).flatMap(pr => [pr.now?.out, pr.before?.out])),
  ].filter((id): id is string => !!id)
  need(outIds.length > 0, "Expected stored proof output media.")
  for (const id of new Set(outIds)) {
    const m = await mediaMod.read(id)
    need(m, `Missing proof output media ${id}`)
    const txt = new TextDecoder().decode(m.bytes)
    need(!txt.includes(secret) && txt.includes("(hidden)"), `Secret leaked or not hidden in media ${id}:\n${txt}`)
  }
})
