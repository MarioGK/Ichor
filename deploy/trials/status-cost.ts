/** Measure engine response time and prompt size with the trial T3 transport, without a model. */
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { god, scenario } from "../trial-kit.ts"

await scenario("status lookup costs no agent turns", async c => {
  const p = c.project({ name: "Status" })
  const owner = c.store.save("user", { id: "person", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
  const prompts: string[] = []
  c.agent(byRole({ god: t => {
    prompts.push(t.message)
    const tag = t.message.split("Open notes").at(-1)?.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
    return json({ reply: "No open quests.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
  } }))
  const times = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    const m = god.wish(c.store.get("project", p.id)!, { text: "status", by: owner.id })
    await c.waitUntil("answered", () => c.store.get("message", m.id)?.note === "done")
    times.push(+(performance.now() - start).toFixed(3))
    need(c.store.all("message").filter(o => o.project === p.id && o.from === "god" && o.text.includes("No open quests.")).length === i + 1, "Missing status")
  }
  console.log("5 status replies (trial transport)", JSON.stringify({ ms: times, turns: prompts.length, promptChars: prompts.join("").length }))
  need(prompts.length === 0, "Status lookup started a model")
})
