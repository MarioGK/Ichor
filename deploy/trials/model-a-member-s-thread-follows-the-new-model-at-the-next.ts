/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, god, defaultModels, scenario } from "../trial-kit.ts"

await scenario("model: a member's thread follows the new model at the next message too, with one line for all", async c => {
  await catalogMod.refreshModels()
  const p = c.project({ name: "SharedModel", models: { ...defaultModels, god: "claudeAgent/claude-opus-5-6:medium" } })
  c.store.save("user", { id: "member-7", name: "Nora", email: "nora@example.com", role: "guest", at: 1 })
  c.store.savePeople(p.id, ["member-7"], [])
  const seen: { thread: string; model: string }[] = []
  c.agent(byRole({
    god: t => {
      seen.push({ thread: t.thread, model: t.model })
      const tag = t.message.split("Open notes")[1]!.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({ reply: `Reply from ${t.model}`, asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
    },
  }))
  const r1 = god.wish(c.store.get("project", p.id)!, { text: "Hello from Nora", by: "member-7" })
  await c.waitUntil("first turn done", () => c.store.get("message", r1.id)?.note === "done" && !!c.store.get("project", p.id)?.memberGod?.ended)
  need(seen[0]!.model === "claudeAgent/claude-opus-5-6:medium", `Expected the first model, got ${seen[0]!.model}`)
  const cur = c.store.get("project", p.id)!
  const saved = c.store.save("project", { ...cur, models: { ...cur.models, god: "antigravity/gemini-4-neon:high" } })
  god.godModelChanged(saved, cur.models.god, "antigravity/gemini-4-neon:high")
  need(c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("model-")).length === 1, "The chat gets one line about the model.")
  const r2 = god.wish(saved, { text: "Once more", by: "member-7" })
  await c.waitUntil("second turn done", () => c.store.get("message", r2.id)?.note === "done" && seen.length === 2)
  need(seen[1]!.model === "antigravity/gemini-4-neon:high", `The next message must use the new model, got ${seen[1]!.model}`)
  need(c.store.get("project", p.id)!.memberGod?.model === "antigravity/gemini-4-neon:high", "The thread for members must record the new model.")
})
