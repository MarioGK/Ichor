/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("two failures of the shared test are repaired at the same time, each by the one who wrote it", async c => {
  const p = c.project({ push: "alone" })
  const threads: Record<string, string> = {}, prompts_: Record<string, string> = {}
  let repairing = 0, most = 0, meet!: () => void
  const both = new Promise<void>(r => { meet = r })
  c.agent(byRole({
    leader: json({
      summary: "Two parts.", hard: 2,
      tasks: ["one", "two"].map((x, i) => ({ n: i + 1, title: `Write ${x}`, brief: `Write good to ${x}.txt`, role: "builder", done_means: `${x}.txt says good`, proof: [{ run: `grep -q good ${x}.txt || { echo "error: ${x}.txt says $(cat ${x}.txt)"; exit 1; }`, before: true }], files: [`${x}.txt`], after: [] })),
      tests: ["both say good"], ask: false,
    }),
    builder: t => {
      const x = t.title.includes("one") ? "one" : "two"
      threads[x] = t.thread
      t.write(`${x}.txt`, "bad\n")
      t.ship(`Write ${x}`)
      return json({ done: true, summary: `Wrote ${x}.txt` })
    },
    repair: async t => {
      const x = t.title.includes("one") ? "one" : "two"
      need(t.thread === threads[x], `${x} must be repaired in the thread that wrote it.`)
      prompts_[x] = t.message
      repairing++; most = Math.max(most, repairing)
      if (repairing === 2) meet()
      await Promise.race([both, Bun.sleep(60_000)])
      repairing--
      t.write(`${x}.txt`, "good\n")
      t.ship(`Repair ${x}`)
      return json({ done: true, summary: `Repaired ${x}.txt` })
    },
    judge: json({ passed: true, evidence: ["both good"], problems: [] }),
  }))
  const q = c.post(p, { title: "Two failures", goal: "one.txt and two.txt say good" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(most === 2, `Both repairs must run at the same time, saw ${most}.`)
  need(prompts_.one!.includes("one.txt says bad") && !prompts_.one!.includes("two.txt says bad") && prompts_.two!.includes("two.txt says bad"), `Each gets only its own failure:\n${prompts_.one}`)
  need(done.round === 2 && c.turns.filter(t => t.title.includes("[ANGEL")).length === 1, `One more round and one Angel, got round ${done.round}.`)
  need(c.mainFile(p, "one.txt") === "good\n" && c.mainFile(p, "two.txt") === "good\n", "Both repairs must be on main.")
})
