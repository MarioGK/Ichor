/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, god, serversMod, SERVERS, freshLoad, defaultModels, readFakeThread, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("model: two servers with different models route work and wait without renting when none has it", async c => {
  for (const id of SERVERS) {
    const s = c.store.get("server", id)!
    c.store.save("server", { ...s, ssh: id })
    c.store.show("server", { ...s, ssh: id, load: freshLoad() })
  }
  world.serverCapabilities = {
    alpha: {
      providers: [
        { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
          { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
          { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] },
          { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "low" }] },
        ] },
        { providerInstanceId: "antigravity", driverKind: "antigravity", canRunChildTask: true, constraints: [], models: [
          { id: "gemini-4-neon", label: "Gemini Neon", favorite: true, options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }] },
        ] },
        { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: false, constraints: ["Codex CLI is not signed in."], models: [] },
        { providerInstanceId: "cursor", driverKind: "cursor", canRunChildTask: false, constraints: ["Provider instance is disabled."], models: [{ id: "auto", label: "Cursor Auto" }] },
      ],
    },
    beta: {
      providers: [
        { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
          { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
          { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "low" }] },
        ] },
        { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: [
          { id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
        ] },
      ],
    },
  }
  await catalogMod.refreshModels()
  need(!catalogMod.canRun("alpha", "codex/gpt-6.3-astra:high") && catalogMod.canRun("beta", "codex/gpt-6.3-astra:high"), "Only beta can run codex.")
  need(catalogMod.canRun("alpha", "antigravity/gemini-4-neon:high") && !catalogMod.canRun("beta", "antigravity/gemini-4-neon:high"), "Only alpha can run antigravity.")
  need(catalogMod.canRun("alpha", "claudeAgent/claude-opus-5-5:high") && !catalogMod.canRun("beta", "claudeAgent/claude-opus-5-5:high"), "Only alpha lists claude-opus-5-5.")

  // Part A: party (codex) must run on beta, judge (antigravity) must run on alpha.
  const p = c.project({
    push: "alone",
    models: {
      god: "antigravity/gemini-4-neon:high",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "codex/gpt-6.3-astra:high",
      judge: "antigravity/gemini-4-neon:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
  })
  c.agent(byRole({
    leader: json({
      summary: "Write route.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write route", brief: "Create route.txt", role: "builder", done_means: "route.txt exists", files: ["route.txt"], after: [] }],
      tests: ["route.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("route.txt", "routed\n")
      t.ship("Add route.txt")
      return json({ done: true, summary: "Created route.txt", checks: [{ what: "read", passed: true, saw: "routed" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Created route.txt.", evidence: ["route.txt exists"], problems: [] }),
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({ reply: "ok", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
    },
  }))
  const q = c.post(p, { title: "Route by model", goal: "route.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const tasks = c.tasks(q.id)
  need(tasks[0]?.run?.server === "beta" && tasks[0]?.run?.model === "codex/gpt-6.3-astra:high",
    `Builder must run codex on beta, got ${JSON.stringify(tasks[0]?.run)}`)
  need(done.judge?.server === "alpha" && done.judge?.model === "antigravity/gemini-4-neon:high",
    `Judge must run antigravity on alpha, got ${JSON.stringify(done.judge)}`)

  // Part B: God moves from alpha to beta when new model is only on beta, and settles old thread.
  const g1 = god.wish(p, { text: "God on alpha first" })
  await c.waitUntil("God turn 1 on alpha", () => c.store.get("message", g1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const oldGod = c.store.get("project", p.id)!.god!
  need(oldGod.server === "alpha", `Expected God on alpha, got ${oldGod.server}`)
  const pMoved = c.store.save("project", { ...c.store.get("project", p.id)!, models: { ...p.models, god: "codex/gpt-6.3-astra:high" } })
  const g2 = god.wish(pMoved, { text: "God moves to beta" })
  await c.waitUntil("God turn 2 on beta", () => c.store.get("message", g2.id)?.note === "done" && c.store.get("project", p.id)?.god?.server === "beta")
  // It is put away beside the turn, which does not wait for it.
  await c.waitUntil("the old God thread left on alpha is settled", () => readFakeThread(oldGod.thread)?.settled === true)

  // Part C: workspace allows servers, none can run the model -> plain owner wait, NO renting!
  const pOnlyAlpha = c.project({ rule: "only", servers: ["alpha"], models: { ...defaultModels, leader: "codex/gpt-6.3-astra:high" } })
  serversMod.forgetWaiting(pOnlyAlpha.id)
  const qNone1 = c.post(pOnlyAlpha, { title: "Missing on allowed server", goal: "never starts" })
  const w1 = await c.waitFor(qNone1.id, x => !!x.why && x.why.includes("No server that this workspace may use has"))
  need(w1.why === "No server that this workspace may use has GPT-6.3 Astra. Choose another one in the settings.", `Unexpected wait reason: ${w1.why}`)
  need(w1.events?.some(e => e.what === "waits" && e.cause === "owner"), `Wait must have cause='owner', got ${JSON.stringify(w1.events)}`)
  need(!serversMod.wanting().projects.includes(pOnlyAlpha.id), "Missing model on allowed server must NOT request a rented machine.")
  c.act(w1, "stop")

  const pAnyMissing = c.project({ rule: "any", models: { ...defaultModels, leader: "cursor/auto" } })
  serversMod.forgetWaiting(pAnyMissing.id)
  const qNone2 = c.post(pAnyMissing, { title: "Missing on all servers", goal: "never starts" })
  const w2 = await c.waitFor(qNone2.id, x => !!x.why && x.why.includes("No server that this workspace may use has"))
  need(w2.why === "No server that this workspace may use has Cursor Auto. Choose another one in the settings.", `Unexpected wait reason: ${w2.why}`)
  need(w2.events?.some(e => e.what === "waits" && e.cause === "owner"), `Wait must have cause='owner', got ${JSON.stringify(w2.events)}`)
  need(!serversMod.wanting().projects.includes(pAnyMissing.id), "Missing model across all servers must NOT request a rented machine.")
  c.act(w2, "stop")
})
