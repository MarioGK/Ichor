/** Leftover local branches must not count against worker availability or cost a second turn. */
import { readFileSync, writeFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { scenario, t3Home, passCheck } from "../trial-kit.ts"

await scenario("branch collision retries without overwriting earlier work or spending a task attempt", async c => {
  const p = c.project({ push: "alone" })
  writeFileSync(t3Home + "/reject-used-branches", "")
  const check = (seat: string, branch: string) => {
    need(readFileSync(t3Home + "/used-" + seat, "utf8") !== branch, seat + " reused a taken branch")
  }
  c.agent(byRole({
    leader: t => {
      check("leader", t.branch)
      return json({ summary: "Add greeting.", tasks: [{ n: 1, title: "Write greeting", role: "builder", brief: "Write hello.txt", files: ["hello.txt"], after: [] }] })
    },
    builder: t => {
      check("builder", t.branch)
      need(t.message.includes(t.branch), "The builder was asked to push a different branch.")
      t.write("hello.txt", "Hello\n")
      t.ship("Add greeting")
      return json({ done: true, summary: "Greeting written." })
    },
    check: passCheck,
    judge: t => {
      check("angel", t.branch)
      return json({ passed: true, evidence: ["Verified the greeting."] })
    },
  }))
  const q = c.post(p, { title: "Recover from a name collision", goal: "Write hello.txt." })
  await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
  need(c.mainFile(p, "hello.txt") === "Hello\n", "The greeting was not delivered")
  need(c.tasks(q.id)[0]?.tries === 1, "A branch collision cost a builder attempt")
  need(!c.store.all("server").some(s => s.ill?.[p.id]), "Branch collision disabled a server")
})
