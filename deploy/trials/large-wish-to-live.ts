/** Compare the same six edits with a serial plan and a plan that expresses only real dependencies. */
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { workerModels, workerRules } from "../../src/worker-rules.ts"
import { need, root } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { catalogMod, defaultModels, freshLoad, god, quests, scenario, serversMod, TRIAL_CAPABILITIES, trying, world } from "../trial-kit.ts"

type Context = Parameters<Parameters<typeof scenario>[1]>[0]
const defaultWorkers = ["alpha", "delta", "gamma"]
const delays = { god: 500, leader: 700, builder: 3_000, angel: 500, deploy: 2_000 }
const labels = ["quota", "search", "history", "proof", "inbox"]
const rulesByTask = ["R1", "R1", "R2", "R3", "R2", "R4"]
const modules = labels.map((name, i) => ({
  name,
  file: name + ".ts",
  edit: `export const config = { label: "${name}", limit: ${i + 2} };\n`,
  check: `import {config} from "./${name}.ts"; if (config.label !== "${name}" || config.limit !== ${i + 2}) process.exit(1)`,
}))
const tasks = [...modules, {
  name: "summary",
  file: "summary.ts",
  edit: 'import {config} from "./quota.ts";\nexport const label = `Quota (${config.limit})`;\n',
  check: 'import {label} from "./summary.ts"; if (label !== "Quota (2)") process.exit(1)',
}]
const buildGoal = "Update the six dashboard modules and make the summary use the quota module."

async function benchmark(c: Context, plan: "serial" | "dependencies" | "large", interrupted = false) {
  const workers = plan === "large" ? [...defaultWorkers, "epsilon"] : defaultWorkers
  const goal = plan === "large" ? buildGoal : "Keep this together as one quest. " + buildGoal
  const workerLoad = () => ({ ...freshLoad(), freeGb: 5 })
  world.customLoadOf = id => id === "beta-gods" ? freshLoad() : workerLoad()
  for (const id of workers) {
    const worker = c.store.get("server", id) ?? c.store.save("server", { id, ssh: null, on: true })
    const configured = plan === "large" ? c.store.save("server", { ...worker, ssh: id }) : worker
    c.store.show("server", { ...configured, load: workerLoad() })
  }
  const beta = c.store.get("server", "beta-gods")!
  c.store.save("server", { ...beta, ssh: "beta-gods", load: freshLoad() })
  const providers = TRIAL_CAPABILITIES.providers.map(p => {
    if (p.providerInstanceId === "opencode") return {
      ...p, models: [...p.models, { id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }],
    }
    if (p.providerInstanceId === "antigravity") return {
      ...p, models: [...p.models, {
        id: workerModels.helium.split("/")[1]!.split(":")[0], label: "Gemini Helium",
        options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "medium" }],
      }],
    }
    return p
  })
  world.serverCapabilities = Object.fromEntries([...workers, "beta-gods"].map(id => [id, { providers }]))
  await catalogMod.refreshModels()

  const files = Object.fromEntries(tasks.map(t => [
    t.file,
    t.name === "summary" ? 'export const label = "Old quota";\n' : 'export const config = { label: "old", limit: 1 };\n',
  ]))
  // Avoid a repository-wide proof during the simulation. The startup check is real.
  files["deploy/starts.ts"] = 'import {config} from "../quota.ts"; if (typeof config.limit !== "number") process.exit(1);\n'
  const owner = c.store.save("user", { id: "owner", name: "Alex", email: "", role: "owner", at: 1 })
  const p = c.project({
    live: "https://app.example.com/health",
    rule: "only", servers: workers,
    models: { ...defaultModels, judge: FLASH_ANGEL, ...(plan === "large" && { party: workerModels.astra }) },
    ...(plan === "large" && { teach: workerRules, allowed: { party: [...new Set(workerRules.map(rule => rule.model!))] } }),
  }, files)
  const prior = c.mainCommit(p)
  const query = () => c.store.all("quest").find(q => q.project === p.id)
  // Replay two lost worker connections. Each replacement has an empty
  // local cache. The application store and exact candidate survive.
  const transport = serversMod.byAgent.run
  let lost = 0, commands = 0
  const workshops = new Set<string>()
  if (interrupted) serversMod.byAgent.run = async (server, script, env, ...rest) => {
    if (env.PRUNE_MIN || env.CHECKOUT && env.KEY) {
      const attempt = query()?.events?.filter(e => e.step === "test").length ?? 0
      env.HOME = `${root}/replacement-${server.id}-${attempt}`
      if (env.CHECKOUT) {
        workshops.add(server.id)
        if (env.ROLE === "now" && env.CMD?.includes("summary.ts") && lost < 2) {
          lost++
          return { ok: false, out: "", err: "Connection closed while command was running." }
        }
        commands++
      }
    }
    return transport?.(server, script, env, ...rest)
  }
  let probes = 0, checked = "", seen = prior
  c.probe.running = async () => {
    probes++
    const pushed = query()?.pushed
    seen = pushed && Date.now() >= pushed + delays.deploy ? c.mainCommit(p) : prior
    return { commit: seen }
  }
  const realPage = trying.page
  trying.page = project => {
    if (seen !== prior) checked = seen
    return realPage(project)
  }
  const turns = { god: 0, leader: 0, builder: 0, angel: 0 }
  const promptChars = { god: 0, leader: 0, builder: 0, angel: 0 }
  function count(role: keyof typeof turns, message: string) {
    turns[role]++
    promptChars[role] += message.length
  }
  let active = 0, peakBuilders = 0
  const workerModelsUsed: Record<string, string> = {}
  c.rawAnswers(true)
  c.agent(byRole({
    god: async t => {
      count("god", t.message)
      need(t.model === defaultModels.god, `Unexpected God model ${t.model}`)
      await Bun.sleep(delays.god)
      const notes = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      return json({ reply: "Started.", notes: notes.map(id => ({ id, became: "quest" })), quests: [{ title: "Update dashboard modules", goal, notes }] })
    },
    leader: async t => {
      count("leader", t.message)
      need(t.model === defaultModels.leader, `Unexpected Leader model ${t.model}`)
      await Bun.sleep(delays.leader)
      return json({ summary: goal, tasks: tasks.map((t, i) => ({
        n: i + 1, title: "Edit " + t.file, brief: "Implement " + t.file, files: [t.file], role: "builder",
        after: plan === "serial" && i > 0 ? [i] : t.name === "summary" ? [1] : [],
        ...(plan === "large" && { rule: rulesByTask[i] }),
        proof: [{ run: `sleep ${interrupted ? 3 : 0.35} && bun -e '${t.check}'`, before: true }],
      })), ask: false })
    },
    builder: async t => {
      count("builder", t.message)
      const task = tasks.find(task => t.title.includes(task.file))
      need(task, "Unexpected builder: " + t.title)
      workerModelsUsed[task.name] = t.model
      peakBuilders = Math.max(peakBuilders, ++active)
      try {
        if (task.name === "summary") need(t.git("show", "HEAD:quota.ts") === modules[0]!.edit, "Dependent builder lacked the saved quota change")
        await Bun.sleep(delays.builder)
        t.write(task.file, task.edit)
        t.ship("Update " + task.file)
        return json({ done: true, summary: "Updated " + task.file })
      } finally {
        active--
      }
    },
    judge: async t => {
      count("angel", t.message)
      need(t.model === FLASH_ANGEL && tasks.every(task => t.git("show", "HEAD:" + task.file) === task.edit), "The Flash Angel did not receive all six edits")
      await Bun.sleep(delays.angel)
      return json({
        passed: true, evidence: ["All six modules match the plan."],
        asked: [{ of: 1, there: true, saw: "Six modules updated with the quota dependency verified.", proof: tasks.map((_, i) => "P" + (i + 1)) }],
      })
    },
  }))

  // Wait by observing the store so only the production scheduler advances the quest.
  void quests.engine()
  try {
    const wish = god.wish(p, { text: goal, by: owner.id })
    for (const end = Date.now() + (interrupted ? 180_000 : 100_000); Date.now() < end; ) {
      const q = query()
      need(!q || !["stuck", "paused", "asking", "stopped"].includes(q.state), q?.why ?? "Work stopped")
      if (q?.state === "delivered" && q.ended && q.pushed) {
        need(c.store.all("quest").length === 1 && q.round === 1, "Expected one quest and one review round")
        if (plan === "large") {
          for (const [i, task] of tasks.entries()) {
            const expected = workerRules[Number(rulesByTask[i]!.slice(1)) - 1]!.model
            need(workerModelsUsed[task.name] === expected, `${task.name}: expected ${expected} but used ${workerModelsUsed[task.name]}`)
          }
        }
        need(turns.leader === 1 && c.turns.length === 9 &&
          turns.god === 1 && turns.builder === 6 && turns.angel === 1, "Unexpected agent turns: " + JSON.stringify(turns))
        need(peakBuilders === (plan === "serial" ? 1 : workers.length), `Unexpected builder concurrency ${peakBuilders}`)
        need(q.judge?.server === "beta-gods" && probes >= 2 && checked === q.commit && checked === c.mainCommit(p) && checked !== prior, "Missing delivery confirmation")
        const proof = q.proofs?.filter(pr => pr.what.before)
        need(proof?.length === tasks.length && proof.every(pr => pr.state === "ok" && pr.before?.code === 1 && pr.now?.code === 0), "Missing before and after checks")
        need(tasks.every(t => c.mainFile(p, t.file) === t.edit), "Missing edit in main")
        const firstJudge = q.events?.find(e => e.what === "judge")?.at
        const planned = q.events?.find(e => e.what === "planned")?.at
        const firstProof = q.events?.find(e => e.what === "step" && e.step === "test")?.at
        need(firstJudge && planned && firstProof, "Missing recorded stage timing")
        const assignments = c.tasks(q.id).map(t => t.run?.server ?? "")
        need(assignments.length === tasks.length && assignments.every(s => workers.includes(s)), "Unexpected worker assignment")
        if (interrupted) {
          need(lost === 2 && q.events?.filter(e => e.step === "test").length === 3, "Expected two interruptions and a successful retry")
          need(proof.every(pr => pr.now?.commit === q.commit && pr.before?.commit === prior), "Wrong proof version")
          console.log("Interrupted proof", JSON.stringify({ lost, commands, workers: workshops.size, checks: proof.length }))
        }
        console.log("LARGE QUEST", JSON.stringify({
          plan, creationToLiveMs: q.ended - q.at, totalMs: q.ended - wish.at, godMs: q.at - wish.at, planMs: planned - q.at,
          buildMs: firstProof - planned, proofMs: firstJudge - firstProof, angelAndPushMs: q.pushed - firstJudge,
          releaseMs: q.ended - q.pushed, peakBuilders, assignments, workerModelsUsed, turns, promptChars, delays,
        }))
        return
      }
      await Bun.sleep(50)
    }
    throw new Error("Timed out in " + query()?.state)
  } finally {
    serversMod.byAgent.run = transport
    quests.haltEngine()
    await quests.drainEngine()
  }
}

await scenario("large quest benchmark with serial task plan", c => benchmark(c, "serial"))
await scenario("large quest benchmark with dependency-only task plan", c => benchmark(c, "dependencies"))
await scenario("large quest benchmark with practical plan and mixed models", c => benchmark(c, "large"))
await scenario("large quest benchmark with two interrupted proof attempts", c => benchmark(c, "large", true))
