/** Paired local review workloads. The mock transport never bills a provider. */
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { catalogMod, defaultModels, freshLoad, scenario, type ScenarioContext, TRIAL_CAPABILITIES, world } from "../trial-kit.ts"

async function benchmark(c: ScenarioContext, mode: "before" | "after") {
  const beta = { ...c.store.get("server", "beta-gods")!, ssh: "beta-gods", load: freshLoad() }
  c.store.save("server", beta)
  world.serverCapabilities = { "beta-gods": { providers: TRIAL_CAPABILITIES.providers.map(p =>
    p.providerInstanceId !== "opencode" ? p : { ...p, models: [...p.models, { id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }] },
  ) } }
  await catalogMod.refreshModels()
  const p = c.project({ models: { ...defaultModels, judge: mode === "before" ? defaultModels.judge : FLASH_ANGEL } })
  const proof = Array.from({ length: 6 }, (_, i) => ({
    run: `test -f greeting.txt && grep -qx 'Hello.' greeting.txt && printf '%s\\n' 'Check ${i + 1} matched the exact greeting in the affected file.'`,
    before: true,
    why: `Verify greeting assertion ${i + 1}.`,
  }))
  const verdict = {
    passed: true,
    evidence: ["Read greeting.txt. It contains exactly Hello. followed by a newline."],
    findings: [{ text: "An optional follow-up could offer a translated greeting.", stops: "later" }],
  }
  let reviews = 0, firstReview = 0
  const outputs: string[] = []
  c.agent(byRole({
    leader: json({ summary: "Add greeting.", tasks: [{ n: 1, title: "Write greeting", role: "builder", brief: "Write greeting.txt", files: ["greeting.txt"], after: [], proof }] }),
    builder: t => {
      t.write("greeting.txt", "Hello.\n")
      t.ship("Add greeting")
      return json({ done: true, summary: "Greeting written." })
    },
    judge: t => {
      if (++reviews === 1) firstReview = performance.now()
      need(t.model === p.models.judge, "The expected review provider did not run.")
      const result = json(reviews === 1 ? verdict : { ...verdict, asked: [{ of: 1, there: true, saw: "Greeting matches." }] })
      outputs.push(result)
      return result
    },
  }))
  const start = performance.now()
  const q = c.post(p, { title: "Write the greeting", goal: "Write exactly Hello. followed by a newline in greeting.txt." })
  const done = await c.waitFor(q.id, v => v.state === "delivered")
  const finished = performance.now()
  const angel = c.turns.filter(t => t.title.includes("[ANGEL "))
  const inputs = angel.map(t => t.message)
  const inputBytes = inputs.reduce((sum, text) => sum + Buffer.byteLength(text), 0)
  const outputBytes = outputs.reduce((sum, text) => sum + Buffer.byteLength(text), 0)
  need(done.proofs?.length === 6 && done.proofs.every(pr => pr.state === "ok"), "Both workloads must pass the same six checks.")
  need(reviews === (mode === "before" ? 2 : 1) && angel.length === reviews, "Expected one retry only in the legacy review.")
  need(c.mainFile(p, "greeting.txt") === "Hello.\n", "Workloads must deliver identical output.")
  console.log("ANGEL BENCHMARK", JSON.stringify({
    mode, reviews, allAgentTurns: c.turns.length, inputBytes, outputBytes,
    mockBilledUsd: 0,
    toDeliveryMs: Math.round(finished - start), fromFirstReviewMs: Math.round(finished - firstReview),
  }))
  if (process.env.ICHOR_TRIAL_TIMES) console.log("ANGEL CORPUS", JSON.stringify({ mode, inputs, outputs }))
}

await scenario("Angel cost benchmark before", c => benchmark(c, "before"))
await scenario("Angel cost benchmark after", c => benchmark(c, "after"))
