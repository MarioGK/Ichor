import { FLASH_BRANCH } from "../../src/angel-review.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { branchOf } from "../../src/engine/kept.ts"
import { ready, start, titles } from "../../src/t3.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { catalogMod, defaultModels, freshLoad, readFakeThread, scenario, seedThread, TRIAL_CAPABILITIES, world } from "../trial-kit.ts"

await scenario("Flash Angel does not resume legacy providers or adopt wrong recovery threads", async c => {
  const beta = { ...c.store.get("server", "beta-gods")!, ssh: "beta-gods", load: freshLoad() }
  c.store.save("server", beta)
  world.serverCapabilities = { "beta-gods": { providers: TRIAL_CAPABILITIES.providers.map(p =>
    p.providerInstanceId !== "opencode" ? p : { ...p, models: [{ id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }] },
  ) } }
  await catalogMod.refreshModels()
  const p = c.project({ models: { ...defaultModels, judge: FLASH_ANGEL } })
  await ready(beta, p)
  const q = c.post(p, { title: "Review restored work", goal: "Write hello.txt." })
  const title = titles.judge(q)
  const t3Dir = `${process.env.HOME}/ichor/projects/${p.id}`
  const legacy = seedThread({ projectDir: t3Dir, title, branch: `${branchOf(q)}-judge-legacy`, model: "claude-opus-5-6", status: "running" })
  const forged = seedThread({ projectDir: t3Dir, title, branch: `${branchOf(q)}${FLASH_BRANCH}external`, model: "claude-opus-5-6" })
  c.agent(byRole({
    leader: json({ summary: "Add greeting.", tasks: [{ n: 1, title: "Write greeting", role: "builder", brief: "Write hello.txt", files: ["hello.txt"], after: [] }] }),
    builder: t => {
      t.write("hello.txt", "Hello\n")
      t.ship("Add greeting")
      return json({ done: true, summary: "Greeting written." })
    },
    judge: t => {
      need(t.model === FLASH_ANGEL, `Review used ${t.model}`)
      return json({ passed: true, evidence: ["Verified the greeting."] })
    },
  }))
  const request = { title, message: "Review this greeting.", base: "origin/main", branch: forged.branch!, model: FLASH_ANGEL }
  try {
    await start(beta, p, { ...request, model: defaultModels.judge })
    throw new Error("An Angel must refuse a non-Flash model.")
  } catch (error) {
    need(String(error).includes("only DeepSeek Flash"), "Non-Flash transport start was not refused at the model boundary.")
  }
  const fresh = await start(beta, p, request)
  need(fresh.thread !== forged.threadId, "Recovery adopted a thread with a different provider.")
  const recovered = await start(beta, p, request)
  need(recovered.thread === fresh.thread, "A valid Flash recovery must avoid a duplicate model turn.")

  const reviewing = await c.waitFor(q.id, v => v.state === "judging" && !!v.judge)
  c.store.save("quest", { ...reviewing, judge: { server: "beta-gods", thread: legacy.threadId, link: legacy.link,
    model: defaultModels.judge, branch: legacy.branch!, started: Date.now() } })
  const done = await c.waitFor(q.id, v => v.state === "delivered")
  need(done.judge?.thread !== legacy.threadId && done.judge?.model === FLASH_ANGEL, "Persisted legacy review was not replaced by Flash.")
  need(!c.turns.some(t => t.thread === legacy.threadId || t.thread === forged.threadId), "A legacy review received a model call.")
  await c.waitUntil("Legacy review interrupted without a model turn", () => readFakeThread(legacy.threadId)?.status === "completed")
  need(c.turns.filter(t => t.thread === fresh.thread).length === 1, "Recovering a Flash review sent a duplicate turn.")
})
