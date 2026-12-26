/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { writeFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, models, defaultModels, limitsDataFile, scenario, passCheck } from "../trial-kit.ts"

await scenario("model: limit of one level counts for all other levels and server limits do not stop pick", async c => {
  try {
    // Stored old entry with a level keeps working across all levels of that model.
    const future = Date.now() + 600_000
    const curSet = c.store.get("settings", "main") ?? { id: "main" as const, rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 } }
    c.store.save("settings", { ...curSet, limits: [{ model: "claudeAgent/claude-opus-5-6:high", until: future }] })
    const pCheck = c.project({
      fallback: "ask",
      models: { ...defaultModels, party: "claudeAgent/claude-opus-5-6:medium" },
      allowed: { party: ["claudeAgent/claude-opus-5-6:low", "claudeAgent/claude-sonnet-5-5:medium"] },
    })
    const askWait = models.pick(pCheck, "party")
    need("wait" in askWait && askWait.wants?.models.length === 1 && askWait.wants.models[0]!.model === "claudeAgent/claude-sonnet-5-5:medium",
      `Choice list must exclude other levels of the limited model, got ${JSON.stringify(askWait)}`)
    const autoPick = models.pick({ ...pCheck, fallback: "auto" }, "party")
    need("model" in autoPick && autoPick.model === "claudeAgent/claude-sonnet-5-5:medium",
      `Auto fallback must skip opus:low when opus:high is limited, got ${JSON.stringify(autoPick)}`)
    models.clearLimits()

    // Server-reported limits in catalog do NOT stop pick().
    writeFileSync(limitsDataFile, JSON.stringify({
      readAt: new Date().toISOString(),
      cached: false,
      accounts: [{ driver: "claudeAgent", limits: { windows: [{ id: "session", usedPercent: 100, resetsAt: new Date(future).toISOString() }] } }],
    }))
    await catalogMod.refreshModels()
    const cat = catalogMod.modelList()
    need(cat.models.find(m => m.key === "claudeAgent/claude-opus-5-6")?.servers.some(s => !!s.until), `Catalog should report server limit: ${JSON.stringify(cat.servers)}`)
    const stillPicked = models.pick(pCheck, "party")
    need("model" in stillPicked && stillPicked.model === "claudeAgent/claude-opus-5-6:medium",
      `Server-reported limits must NOT stop pick(), got ${JSON.stringify(stillPicked)}`)

    // End-to-end quest: hitting 429 on opus:high skips opus:medium and runs sonnet:medium.
    const pRun = c.project({
      push: "alone",
      fallback: "auto",
      models: { ...defaultModels, party: "claudeAgent/claude-opus-5-6:high", judge: "antigravity/gemini-4-neon:high" },
      allowed: { party: ["claudeAgent/claude-opus-5-6:medium", "claudeAgent/claude-sonnet-5-5:medium"] },
    })
    const gotModels: string[] = []
    c.agent(byRole({
      leader: json({
        summary: "Write lv.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write lv", brief: "Write lv.txt", role: "builder", done_means: "lv.txt exists", files: ["lv.txt"], after: [] }],
        tests: ["lv.txt exists"],
        ask: false,
      }),
      builder: [
        t => {
          gotModels.push(t.model)
          return { text: "", error: "Claude API rate limit exceeded (429)", status: "failed" }
        },
        t => {
          gotModels.push(t.model)
          t.write("lv.txt", "ok\n")
          t.ship("Add lv.txt")
          return json({ done: true, summary: "Done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
      ],
      check: passCheck,
      judge: json({ passed: true, built: "Wrote lv.txt.", evidence: ["ok"], problems: [] }),
    }))
    const q = c.post(pRun, { title: "Cross-level limit", goal: "lv.txt exists" })
    await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(gotModels.length === 2 && gotModels[0] === "claudeAgent/claude-opus-5-6:high" && gotModels[1] === "claudeAgent/claude-sonnet-5-5:medium",
      `Expected fallback to skip opus:medium and use sonnet:medium, got ${JSON.stringify(gotModels)}`)
  } finally {
    models.clearLimits()
  }
})
