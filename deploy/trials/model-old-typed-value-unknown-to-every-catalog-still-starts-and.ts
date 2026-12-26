/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, god, defaultModels, scenario, passCheck } from "../trial-kit.ts"

await scenario("model: old typed value unknown to every catalog still starts and delivers", async c => {
  await catalogMod.refreshModels()
  const oldTyped = "legacyProv/old-typed-model:high"
  need(catalogMod.canRun("alpha", oldTyped), "Unknown provider must be allowed to run.")
  const p = c.project({
    push: "alone",
    models: { ...defaultModels, god: oldTyped, party: oldTyped },
  })
  const seenModels: string[] = []
  c.agent(byRole({
    god: t => {
      seenModels.push(`god:${t.model}`)
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({ reply: "Old model works.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
    },
    leader: json({
      summary: "Write legacy.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write legacy", brief: "Write legacy.txt", role: "builder", done_means: "legacy.txt exists", files: ["legacy.txt"], after: [] }],
      tests: ["legacy.txt exists"],
      ask: false,
    }),
    builder: t => {
      seenModels.push(`party:${t.model}`)
      t.write("legacy.txt", "legacy\n")
      t.ship("Add legacy.txt")
      return json({ done: true, summary: "Done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Wrote legacy.txt.", evidence: ["ok"], problems: [] }),
  }))
  const n = god.wish(p, { text: "Say hi with old model" })
  await c.waitUntil("God turn with old model done", () => c.store.get("message", n.id)?.note === "done")
  const q = c.post(p, { title: "Old typed model", goal: "legacy.txt exists" })
  await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(seenModels.includes(`god:${oldTyped}`) && seenModels.includes(`party:${oldTyped}`),
    `Unknown old typed model must arrive intact, got ${JSON.stringify(seenModels)}`)
})
