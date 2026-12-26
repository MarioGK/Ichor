/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { byRole } from "../trial-t3.ts"
import { sharedMod, scenario } from "../trial-kit.ts"
import { lookPlan, scoutTask, scoutSays } from "../trial-help.ts"

await scenario("look only: a long report is cut visibly, without keys, and a member of this God gets it", async c => {
  const p = c.project()
  const key = "ghp_" + "a1B2c3D4".repeat(5).slice(0, 36)
  c.store.savePeople(p.id, ["look-guest"], [])
  c.store.save("quest", { id: "not-of-this-god", n: 80, project: "elsewhere", title: "OWNER-ONLY", goal: "Private.", state: "delivered", round: 1, at: 1 })
  let history = ""
  c.agent(byRole({
    leader: lookPlan(scoutTask(1, "all of it")),
    scout: t => {
      history = [...t.message.matchAll(/^- (\/\S+)$/gm)].map(m => readFileSync(m[1]!, "utf8")).join("\n")
      return scoutSays("Long.", `key ${key}\n${"line of the report\n".repeat(2_000)}`, Array.from({ length: 10 }, (_, i) => ({ title: `Idea ${i}`, goal: `Do ${i}.` })))
    },
  }))
  const q = c.post(p, { title: "Long look", goal: `Tell all. ${key}` })
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  const r = done.report!
  need(r.text.length === 20_000 && r.text.endsWith("**Cut here: the report was longer.**"), `Cut: ${r.text.length}`)
  need(r.suggests.length === 8 && !JSON.stringify(done.report).includes(key), "At most 8 suggestions, and no key.")
  need(history.includes("Long look") && !history.includes("OWNER-ONLY") && !history.includes(key), "A quest gets only the quests of its God, without keys.")
  const as = (id: string) => sharedMod.view({ id, owner: false, session: "s" }, "quest", done)
  need(as("look-guest")?.report?.text === r.text && as("stranger") === undefined, "A member gets the report, and nobody else.")
})
