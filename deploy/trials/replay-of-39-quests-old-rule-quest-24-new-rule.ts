/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { formatReplay, runReplay } from "../line-replay.ts"
import { need } from "../trial-root.ts"
import { scenario } from "../trial-kit.ts"

await scenario("replay of 39 quests: old rule, quest 24, new rule", async () => {
  const data = runReplay()
  console.log(formatReplay(data))

  const byRule = (rows: typeof data.allAtOnce, rule: "old" | "q24" | "new", places: number | null) =>
    rows.find(r => r.rule === rule && r.places === places)!

  const q24All = byRule(data.allAtOnce, "q24", null)
  const new6All = byRule(data.allAtOnce, "new", 6)
  const new12All = byRule(data.allAtOnce, "new", 12)
  need(new12All.average >= q24All.average * 2, `Expected new(12) average >= 2x q24, got ${new12All.average.toFixed(2)} vs ${q24All.average.toFixed(2)}`)
  need(new6All.average >= q24All.average * 2, `Expected new(6) average >= 2x q24, got ${new6All.average.toFixed(2)} vs ${q24All.average.toFixed(2)}`)
  need(new12All.startAtOnce >= 6, `Expected at least 6 starting at once with 12 places, got ${new12All.startAtOnce}`)
  for (const r of [...data.allAtOnce, ...data.everyTwo]) {
    need(r.leftWaiting === 0, `${r.label} (step=${r.arrivalStep}) left ${r.leftWaiting} quests waiting.`)
  }
  const q24Step = byRule(data.everyTwo, "q24", null)
  const new12Step = byRule(data.everyTwo, "new", 12)
  need(new12Step.average >= q24Step.average * 2, `Staggered: expected new(12) average >= 2x q24, got ${new12Step.average.toFixed(2)} vs ${q24Step.average.toFixed(2)}`)
})
