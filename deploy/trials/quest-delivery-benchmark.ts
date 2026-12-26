/**
 * Compare server capacity and plan dependencies for the same work with simulated model latency.
 * Run serially with: ICHOR_TRIAL_JOBS=1 bun deploy/trial.ts "quest delivery benchmark"
 */
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { catalogMod, defaultModels, freshLoad, scenario, TRIAL_CAPABILITIES, world } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

type Context = Parameters<Parameters<typeof scenario>[1]>[0]
const files = ["one.txt", "two.txt", "three.txt", "four.txt"]
const value = "after\n"
const simulatedMs = { leader: 500, builder: 3_000, angel: 500 }
const check = files.map(file => `grep -qx after ${file}`).join(" && ")

async function measure(c: Context, serverCount: 1 | 3, plan: "serial" | "parallel") {
  const servers = serverCount === 1 ? ["alpha"] : ["alpha", "delta", "gamma"]
  // Give each worker enough headroom to start one agent. Use the same loads in every case.
  const workerLoad = () => ({ ...freshLoad(), freeGb: 5 })
  world.customLoadOf = id => id === "beta-gods" ? freshLoad() : workerLoad()
  for (const id of servers) {
    const worker = c.store.get("server", id) ?? c.store.save("server", { id, ssh: null, on: true })
    c.store.show("server", { ...worker, load: workerLoad() })
  }
  const beta = c.store.get("server", "beta-gods")!
  c.store.save("server", { ...beta, ssh: "beta-gods" })
  c.store.show("server", { ...beta, ssh: "beta-gods", load: freshLoad() })
  world.serverCapabilities = {
    "beta-gods": {
      providers: TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
        ...p, models: [{ id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }],
      }),
    },
  }
  await catalogMod.refreshModels()

  const p = c.project({
    rule: "only", servers, models: { ...defaultModels, judge: FLASH_ANGEL },
  }, Object.fromEntries(files.map(file => [file, "before\n"])))
  const turns = { leader: 0, builder: 0, angel: 0 }
  const promptChars = { leader: 0, builder: 0, angel: 0 }
  const noteTurn = (role: keyof typeof turns, message: string) => {
    turns[role]++
    promptChars[role] += message.length
  }
  let active = 0, peakBuilders = 0
  c.rawAnswers(true)
  c.agent(byRole({
    leader: async t => {
      noteTurn("leader", t.message)
      await Bun.sleep(simulatedMs.leader)
      return json({
        summary: "Write after in all four files.",
        tasks: files.map((file, i) => ({
          n: i + 1, title: `Update ${file}`, brief: `Write after to ${file}`, role: "builder",
          done_means: `${file} says after`, files: [file], after: plan === "serial" && i ? [i] : [],
          proof: [{ run: `grep -qx after ${file}`, before: true }],
        })),
        tests: [check], ask: false,
      })
    },
    builder: async t => {
      noteTurn("builder", t.message)
      const file = files.find(file => t.title.includes(file))
      need(file, `Unexpected builder title ${t.title}`)
      peakBuilders = Math.max(peakBuilders, ++active)
      try {
        await Bun.sleep(simulatedMs.builder)
        t.write(file, value)
        t.ship(`Update ${file}`)
        return json({ done: true, summary: `Wrote after to ${file}.` })
      } finally {
        active--
      }
    },
    judge: async t => {
      noteTurn("angel", t.message)
      need(t.model === FLASH_ANGEL, `Unexpected review model ${t.model}`)
      await Bun.sleep(simulatedMs.angel)
      for (const file of files) need(t.git("show", `HEAD:${file}`) === value, `${file} was missing from the review checkout.`)
      return json({
        passed: true, evidence: ["Read all four files from the reviewed commit."],
        asked: [{ of: 1, what: "Update all four files.", there: true, saw: "All four files contain after.", proofs: ["P1", "P2", "P3", "P4"] }],
      })
    },
  }))
  const q = c.post(p, { title: "Update four files", goal: "Write after to one.txt, two.txt, three.txt and four.txt." })
  const done = await c.waitFor(q.id, quest => quest.state === "delivered" && !!quest.cleaned, 90_000)
  const assignments = c.tasks(q.id).map(t => t.run?.server)
  need(done.ended && done.commit === c.mainCommit(p), "The verified commit must reach main.")
  need(done.judge?.server === "beta-gods", "The review must run on beta.")
  need(files.every(file => c.mainFile(p, file) === value), "All four edits must reach main.")
  need(done.proofs?.filter(proof => proof.state === "ok").length === files.length, "Every file must have a passing proof.")
  need(assignments.length === files.length && assignments.every(id => id && servers.includes(id)), "The workers must stay on their allowed servers.")
  need([1, 2].includes(turns.leader) && turns.builder === 4 && turns.angel === 1
    && c.turns.length === turns.leader + turns.builder + turns.angel, `Unexpected turns ${JSON.stringify(turns)}`)
  need(peakBuilders === (plan === "serial" || serverCount === 1 ? 1 : 3), `Unexpected peak for ${plan} plan on ${serverCount} servers: ${peakBuilders}`)
  console.log("QUEST DELIVERY", JSON.stringify({
    serverCount, plan, deliveredMs: done.ended - q.at, peakBuilders, assignments,
    turns, promptChars, simulatedMs, reviewModel: done.judge.model,
    passingProofs: files.length,
  }))
  if (serverCount === 3) c.store.show("server", { ...c.store.get("server", "gamma")!, on: false, load: workerLoad() })
}

await scenario("quest delivery benchmark: serial on one server", c => measure(c, 1, "serial"))
await scenario("quest delivery benchmark: parallel on one server", c => measure(c, 1, "parallel"))
await scenario("quest delivery benchmark: serial on three servers", c => measure(c, 3, "serial"))
await scenario("quest delivery benchmark: parallel on three servers", c => measure(c, 3, "parallel"))
