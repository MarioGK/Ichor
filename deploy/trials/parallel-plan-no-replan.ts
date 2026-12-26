import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("bounded owner plan uses one Leader turn", async c => {
  const owner = c.store.save("user", { id: "owner", name: "Owner", email: "", role: "owner", at: 1 })
  const files = Array.from({ length: 6 }, (_, i) => `part-${i + 1}.txt`)
  const p = c.project({}, Object.fromEntries(files.map(file => [file, "before\n"])))
  let leaderTurns = 0
  c.agent(byRole({
    leader: async () => {
      leaderTurns++
      await Bun.sleep(1_000)
      return json({ summary: "Update six owned files.", ask: false, tasks: files.map((file, i) => ({
        n: i + 1, title: file, brief: `Update ${file}`, files: [file], after: i === 5 ? [1] : [],
        role: "builder", proof: [{ run: `grep -qx after ${file}`, before: true }],
      })) })
    },
    builder: t => {
      const file = files.find(f => t.title.includes(f))
      need(file, "Unexpected builder task")
      if (file === files[5]) need(t.git("show", "HEAD:" + files[0]) === "after\n", "Declared predecessor was not merged")
      t.write(file, "after\n")
      t.ship("Update " + file)
      return json({ done: true, summary: "Updated " + file })
    },
    judge: json({ passed: true, built: "Updated the six files.", evidence: ["Verified all six"], asked: [{ of: 1, there: true, saw: "Updated files" }] }),
  }))
  const q = c.post(p, { title: "Update six files", goal: "Set all six files to after.", by: owner.id })
  const done = await c.waitFor(q.id, value => value.state === "delivered")
  const next = done.events?.find(e => e.what === "planned")
  need(next, "Missing plan")
  console.log(JSON.stringify({ leaderTurns, planMs: next.at - q.at, deliveryMs: done.ended! - q.at }))
  need(files.every(file => c.mainFile(p, file) === "after\n"), "Missing delivery")
  need(done.proofs?.filter(x => x.state === "ok" && x.before?.code === 1 && x.now?.code === 0).length === files.length, "Missing proof")
  need(leaderTurns === 1, "The bounded plan was sent back for an extra Leader turn")
})

await scenario("bounded plan keeps dependency and ownership guards", async () => {
  const tasks = Array.from({ length: 6 }, (_, i) => ({ n: i + 1, files: [`part-${i + 1}.txt`], after: i === 5 ? [1] : [] }))

  const { fitsParallelPlan } = await import("../../src/engine/plan-parallel.ts")
  const parts = tasks.map(task => ({ ...task, role: "builder" as const }))
  need(fitsParallelPlan(parts, 3), "Three workers should fit the six tasks in two waves")
  need(!fitsParallelPlan(parts, 2), "Two workers need a third wave")
  need(!fitsParallelPlan(parts.map((part, i) => i === 5 ? { ...part, files: parts[0]!.files } : part), 6), "Shared ownership cannot bypass the split review")
  const chain = parts.map((part, i) => ({ ...part, after: i > 0 ? [i] : [] }))
  need(!fitsParallelPlan(chain, 6), "A dependency chain needs more waves")
})
