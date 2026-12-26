/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { provenMod, scenario, TINY_PNG } from "../trial-kit.ts"

await scenario("proof: words-only task with why and picture delivers without command proof", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" })
  const shotPath = `${root}/ichor/shots/words-only.png`
  mkdirSync(dirname(shotPath), { recursive: true })
  writeFileSync(shotPath, TINY_PNG)
  let builderTurns = 0

  c.agent(byRole({
    leader: json({
      summary: "Update copy.",
      hard: 1,
      tasks: [{
        n: 1, title: "Update copy", brief: "Write COPY.md", role: "builder",
        done_means: "COPY.md updated",
        proof: [{ picture: "Updated copy screenshot", why: "words and copy only" }],
        files: ["COPY.md"], after: [],
      }],
      tests: ["COPY.md reads clearly"],
      ask: false,
    }),
    builder: t => {
      builderTurns++
      t.write("COPY.md", `Clear copy v${builderTurns}\n`)
      t.ship(`Update copy v${builderTurns}`)
      return json({ done: true, result: "Updated COPY.md.", summary: "Updated copy.", shots: [] })
    },
    judge: json({ passed: true, built: "Updated COPY.md.", evidence: ["Checked COPY.md"], asked: [{ of: 1, what: "Update copy", there: true, saw: "checked picture", proof: ["P1"] }], findings: [], shots: [{ file: shotPath, what: "Updated copy" }] }),
  }))
  const q = c.post(p, { title: "Update copy", goal: "Update words in COPY.md" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(builderTurns === 1, `A builder takes no pictures and is not sent back for one (turns=${builderTurns}).`)
  const rows = provenMod.provenRows(done, c.tasks(q.id))
  need(rows.length === 1 && rows[0]!.state === "picture", `Expected picture row, got ${JSON.stringify(rows)}`)
  need(provenMod.provenCount(rows).proven === 0, "Picture-only task must not count as command-proven.")
  need(done.proofs?.[0]?.shot, "Quest proof must hold taken shot ID.")
  const doneMsg = c.store.all("message").find(m => m.id.startsWith(`done-${q.id}-`))
  need(doneMsg && doneMsg.text.includes("Not proven:") && doneMsg.media?.[0] === done.proofs?.[0]?.shot,
    `Delivery must say Not proven and carry the picture of the Angel: ${JSON.stringify(doneMsg)}`)
})
