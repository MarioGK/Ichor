/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("a test that is wrong itself is put right, said to the Angel, and never makes a quest stand still", async c => {
  const p = c.project({ push: "alone" })
  let mends = 0, judgePrompt = "", homes = ""
  c.agent(byRole({
    leader: json({ summary: "One.", hard: 1, tasks: [{ n: 1, title: "Write it", brief: "Write a.txt and its test", role: "builder", done_means: "ok", proof: [{ run: `echo "$HOME" >> ${root}/homes.log; mkdir -p "$HOME/left"; bash a.test.sh`, before: true }], files: ["a.txt", "a.test.sh"], after: [] }], tests: ["ok"], ask: false }),
    builder: t => {
      t.write("a.txt", "good\n"); t.write("a.test.sh", "grep -q perfect a.txt || { echo 'error: a.txt is not perfect'; exit 1; }\n"); t.ship("Write a.txt")
      return json({ done: true, summary: "Wrote it" })
    },
    repair: t => {
      mends++
      need(/is the feature wrong, or the test\?/.test(t.message), `The one who repairs must ask first:\n${t.message}`)
      // Four times it does not help, which is more than the rounds that the Angel gives.
      if (mends < 5) { t.write("note.txt", `try ${mends}\n`); t.ship(`Try ${mends}`); return json({ done: true, summary: "Tried" }) }
      t.write("a.test.sh", "grep -q good a.txt\n"); t.ship("The test asked for more than the wish")
      return json({ done: true, summary: "Test put right", test: "TEST_WAS_TOO_STRICT: it asked for perfect, the wish is good" })
    },
    judge: t => { judgePrompt = t.message; return json({ passed: true, evidence: ["ok"], problems: [] }) },
  }))
  const q = c.post(p, { title: "Good, not perfect", goal: "a.txt says good" })
  await c.waitFor(q.id, x => x.state === "stuck" || (x.state === "delivered" && !!x.cleaned)).then(x => need(x.state === "delivered", `It must not stand still over its own test: ${x.why}`))
  need(mends === 5 && judgePrompt.includes("TEST_WAS_TOO_STRICT") && judgePrompt.includes("called wrong"), `The Angel must look at the changed test (${mends}).`)
  homes = readFileSync(`${root}/homes.log`, "utf8")
  const all_ = homes.trim().split("\n")
  need(new Set(all_).size === all_.length && all_.every(h => h !== root && !existsSync(h)), `Each run has a home of its own, which is gone afterwards:\n${homes}`)
})
