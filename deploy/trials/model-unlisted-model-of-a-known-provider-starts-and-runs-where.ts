/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, god, SERVERS, freshLoad, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("model: unlisted model of a known provider starts and runs where its provider can run", async c => {
  for (const id of SERVERS) {
    const s = c.store.get("server", id)!
    c.store.save("server", { ...s, ssh: id })
    c.store.show("server", { ...s, ssh: id, load: freshLoad() })
  }
  world.serverCapabilities = {
    alpha: {
      providers: [
        { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
          { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] },
          { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "low" }] },
        ] },
        { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: false, constraints: ["Codex CLI is not signed in."], models: [] },
      ],
    },
    delta: {
      providers: [
        { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
          { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] },
        ] },
        { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: [
          { id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] },
        ] },
      ],
    },
  }
  await catalogMod.refreshModels()
  const unlistedClaude = "claudeAgent/haiku"
  const unlistedCodex = "codex/gpt-old-alias:high"
  need(catalogMod.canRun("alpha", unlistedClaude) && catalogMod.canRun("delta", unlistedClaude),
    "Unlisted claudeAgent/haiku must be allowed on every server where claudeAgent can run.")
  need(!catalogMod.canRun("alpha", unlistedCodex) && catalogMod.canRun("delta", unlistedCodex),
    "Unlisted codex model must run only where codex can run (delta), not where codex is signed out (alpha).")
  need(catalogMod.canRun("alpha", "claudeAgent/claude-haiku-5-5:low") && !catalogMod.canRun("delta", "claudeAgent/claude-haiku-5-5:low"),
    "Server with complete list lacking a model listed on another server must still be ruled out.")

  const p = c.project({
    push: "alone",
    models: {
      god: unlistedClaude,
      leader: unlistedClaude,
      party: unlistedCodex,
      judge: unlistedClaude,
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
  })
  const seen: string[] = []
  c.agent(byRole({
    god: t => {
      seen.push(`god:${t.model}`)
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({ reply: "Unlisted known provider works.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
    },
    leader: t => {
      seen.push(`leader:${t.model}`)
      return json({
        summary: "Write haiku.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write haiku", brief: "Write haiku.txt", role: "builder", done_means: "haiku.txt exists", files: ["haiku.txt"], after: [] }],
        tests: ["haiku.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      seen.push(`party:${t.model}`)
      t.write("haiku.txt", "still works\n")
      t.ship("Add haiku.txt")
      return json({ done: true, summary: "Done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: t => {
      seen.push(`judge:${t.model}`)
      return json({ passed: true, built: "Wrote haiku.txt.", evidence: ["ok"], problems: [] })
    },
  }))

  const n = god.wish(p, { text: "Say hi with claudeAgent/haiku" })
  await c.waitUntil("God turn with unlisted claudeAgent/haiku done", () => c.store.get("message", n.id)?.note === "done")
  const q = c.post(p, { title: "Unlisted known provider", goal: "haiku.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const tasks = c.tasks(q.id)
  need(tasks[0]?.run?.server === "delta" && tasks[0]?.run?.model === unlistedCodex,
    `Unlisted codex model must route to delta, got ${JSON.stringify(tasks[0]?.run)}`)
  need(done.judge?.model === unlistedClaude, `Judge model mismatch: ${JSON.stringify(done.judge)}`)
  need(seen.includes(`god:${unlistedClaude}`) && seen.includes(`leader:${unlistedClaude}`) && seen.includes(`party:${unlistedCodex}`) && seen.includes(`judge:${unlistedClaude}`),
    `Unlisted models of known providers must run intact, got ${JSON.stringify(seen)}`)
})
