/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, god, defaultModels, refuseConfigure, readFakeThread, scenario } from "../trial-kit.ts"

await scenario("model: God provider refuses configure starts new thread with chat and settles old", async c => {
  await catalogMod.refreshModels()
  const p = c.project({ name: "GodRefuse", models: { ...defaultModels, god: "claudeAgent/claude-opus-5-6:medium" } })
  const seen: { thread: string; model: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      seen.push({ thread: t.thread, model: t.model, message: t.message })
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({ reply: seen.length === 1 ? "Noted pineapple-42." : "Remembered.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
    },
  }))

  const n1 = god.wish(p, { text: "Remember handshake pineapple-42" })
  await c.waitUntil("first turn done", () => c.store.get("message", n1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const oldGod = c.store.get("project", p.id)!.god!
  refuseConfigure(oldGod.thread)

  const cur = c.store.get("project", p.id)!
  const saved = c.store.save("project", { ...cur, models: { ...cur.models, god: "antigravity/gemini-4-neon:high" } })
  god.godModelChanged(saved, cur.models.god, "antigravity/gemini-4-neon:high")

  const n2 = god.wish(saved, { text: "What was our handshake?" })
  await c.waitUntil("second turn done", () => c.store.get("message", n2.id)?.note === "done" && seen.length === 2)
  const newGod = c.store.get("project", p.id)!.god!
  need(newGod.server === oldGod.server, "God must stay on its old server when that server can run the new model.")
  need(newGod.thread !== oldGod.thread, "Refused configure must start a new God thread.")
  need(readFakeThread(oldGod.thread)?.settled === true, "Old God thread must be settled.")
  need(seen[1]!.model === "antigravity/gemini-4-neon:high", `Expected new model on new thread, got ${seen[1]!.model}`)
  need(seen[1]!.message.includes("pineapple-42") && seen[1]!.message.includes("Noted pineapple-42."),
    `Chat history must travel to the new God thread:\n${seen[1]!.message}`)
})
