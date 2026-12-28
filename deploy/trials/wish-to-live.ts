/** Production clock, local Git, simulated T3 and a release visible two seconds after push. */
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { catalogMod, defaultModels, freshLoad, god, quests, scenario, TRIAL_CAPABILITIES, trying, world } from "../trial-kit.ts"

await scenario("wish to live benchmark with production scheduler", async c => {
  c.store.save("server", { ...c.store.get("server", "beta-gods")!, ssh: "beta-gods", load: freshLoad() })
  world.serverCapabilities = { "beta-gods": { providers: TRIAL_CAPABILITIES.providers.map(p =>
    p.providerInstanceId !== "opencode" ? p : { ...p, models: [...p.models, { id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }] },
  ) } }
  await catalogMod.refreshModels()
  const owner = c.store.save("user", { id: "owner", name: "Alex", email: "", role: "owner", at: 1 })
  const p = c.project({ live: "https://app.example.com/health", models: { ...defaultModels, judge: FLASH_ANGEL } },
    { "one.txt": "before\n", "two.txt": "before\n" })
  const prior = c.mainCommit(p)
  const query = () => c.store.all("quest").find(q => q.project === p.id)
  let probes = 0, seen = "", checked = ""
  c.probe.running = async () => {
    probes++
    const pushed = query()?.pushed
    seen = probes > 1 && pushed && Date.now() >= pushed + 2_000 ? c.mainCommit(p) : prior
    return { commit: seen }
  }
  const page = trying.page
  trying.page = async project => {
    if (seen && seen !== prior) checked = seen
    return page(project)
  }
  const files = ["one.txt", "two.txt"]
  const goal = "Change one.txt and two.txt to contain after."
  c.rawAnswers(true)
  c.agent(byRole({
    god: async t => {
      await Bun.sleep(500)
      const notes = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      return json({ reply: "Started.", notes: notes.map(id => ({ id, became: "quest" })), quests: [{ title: "Update files", goal, notes }] })
    },
    leader: async () => {
      await Bun.sleep(500)
      return json({ summary: goal, tasks: files.map((file, i) => ({
        n: i + 1, title: "Update " + file, brief: "Write after to " + file, files: [file], after: [], role: "builder",
        proof: [{ run: "grep -qx after " + file, before: true }],
      })), ask: false })
    },
    builder: async t => {
      const file = files.find(f => t.title.includes(f))
      need(file, "Unexpected builder")
      await Bun.sleep(3000)
      t.write(file, "after\n")
      t.ship("Update " + file)
      return json({ done: true, summary: "Updated " + file })
    },
    judge: async t => {
      need(t.model === FLASH_ANGEL && files.every(f => t.git("show", "HEAD:" + f) === "after\n"), "Unexpected review")
      await Bun.sleep(500)
      return json({ passed: true, evidence: ["Both files contain after."], asked: [{ of: 1, there: true, saw: "Both files match.", proof: ["P1", "P2"] }] })
    },
  }))

  // Do not use waitFor here. It ticks the engine every 40 ms, hiding waits between stages.
  void quests.engine()
  try {
    const wish = god.wish(p, { text: goal, by: owner.id })
    for (const end = Date.now() + 120_000; Date.now() < end; ) {
      const q = query()
      need(!q || !["stuck", "paused", "asking", "stopped"].includes(q.state), q?.why ?? "Work stopped")
      if (q?.state === "delivered" && q.ended && q.pushed) {
        need(c.turns.length === 5 && c.store.all("quest").length === 1, "Duplicate or missing turn or quest")
        need(probes >= 2 && checked === q.commit && checked === c.mainCommit(p) && checked !== prior, "Missing live confirmation")
        need(q.proofs?.length === 2 && q.proofs.every(pr => pr.state === "ok" && pr.before?.code === 1 && pr.now?.code === 0), "Missing regression proof")
        need(files.every(f => c.mainFile(p, f) === "after\n"), "Missing edit")
        console.log("WISH TO LIVE", JSON.stringify({ creationToLiveMs: q.ended - q.at, totalMs: q.ended - wish.at, toPostMs: q.at - wish.at,
          postToPushMs: q.pushed - q.at, pushToLiveMs: q.ended - q.pushed, probes, turns: c.turns.length }))
        return
      }
      await Bun.sleep(40)
    }
    throw new Error("Timed out in " + query()?.state)
  } finally {
    quests.haltEngine()
    await quests.drainEngine()
  }
})
