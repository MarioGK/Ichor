import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import {
  catalogMod, defaultModels, freshLoad, models, passCheck, scenario, SERVERS, store,
  TRIAL_CAPABILITIES, world,
} from "../trial-kit.ts"

const cheap = "opencode/deepseek/deepseek-v4-flash"
const strong = defaultModels.party
const astra = "codex/gpt-6.3-astra:medium"
const options = { teach: [], fallback: "auto" as const, allowed: { party: [cheap, astra] } }
const wish = { title: "Fix a typo", goal: "Correct the spelling in copy.txt", small: true }
const passed = json({ passed: true, small: true, built: "Corrected the spelling.", evidence: ["copy.txt reads Hello"],
  asked: [{ of: 1, what: "Correct spelling", there: true, saw: "Hello" }], findings: [], shots: [] })
const finished = json({ done: true, small: true, result: "Corrected copy.txt.", summary: "Corrected copy.txt.", proof: [], shots: [] })
function write(t: Turn) {
  t.write("copy.txt", "Hello\n")
  t.ship("Correct spelling")
  return finished
}

async function catalog(available = true) {
  for (const id of SERVERS) {
    const server = store.get("server", id)!
    store.save("server", { ...server, ssh: id })
    store.show("server", { ...server, ssh: id, load: freshLoad() })
  }
  // A partial list on alpha permits typed models, but proves no DeepSeek capacity.
  const server = (listed: boolean) => ({
    providers: TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
      ...p, omittedModels: listed ? 0 : 1,
      models: listed ? [...p.models, { id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash" }] : p.models,
    }),
  })
  world.serverCapabilities = { alpha: server(false), beta: server(available) }
  const list = await catalogMod.refreshModels()
  const hosts = list.models.find(m => m.key === cheap)?.servers.filter(s => s.listed && s.can).map(s => s.id) ?? []
  need(hosts.join() === (available ? "beta" : ""), JSON.stringify(list))
}

await scenario("DeepSeek routing keeps finished assessments through a replan", async c => {
  await catalog()
  const p = c.project(options)
  const first = { n: 1, title: wish.title, brief: wish.goal, role: "builder", files: ["copy.txt"], hard: 1, risk: "low", riskWhy: "Only spelling changes." }
  const last = { n: 3, title: "Change storage", brief: "Migrate the database schema", role: "builder", files: ["schema.sql"], after: [1],
    hard: 5, risk: "high", riskWhy: "Existing rows must survive." }
  const plan = (tasks: unknown[]) => json({ summary: "Correct spelling and migrate storage", hard: 4, tasks, tests: ["Both files exist"], ask: false })
  const runs: string[] = []
  c.agent(byRole({
    leader: [plan([first, { ...last, n: 2, title: "First migration" }]), plan([last])],
    builder: t => {
      runs.push(t.model)
      if (runs.length === 1) return write(t)
      if (runs.length < 4) return json({ done: false, summary: "Migration approach failed", checks: [] })
      t.write("schema.sql", "ALTER TABLE items ADD COLUMN label TEXT;\n")
      t.ship("Add labels")
      return json({ done: true, summary: "Added labels." })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["Both files exist"], problems: [] }),
  }))
  const q = c.post(p, { title: "Correct spelling and migrate storage", goal: "Update copy.txt and schema.sql" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const [a, b] = c.tasks(q.id)
  need(done.replanned && a?.n === 1 && a.tries === 1 && a.hard === 1 && a.risk === "low" && a.riskWhy === first.riskWhy, JSON.stringify(a))
  need(b?.n === 3 && b.hard === 5 && b.risk === "high" && b.riskWhy && b.tries === 1, JSON.stringify(b))
  need(a.modelSource === "automatic" && a.modelWhy && b.modelWhy && a.run?.server === "beta", JSON.stringify([a, b]))
  need(runs.join() === [cheap, strong, strong, strong].join(), JSON.stringify(runs))
  need(c.mainFile(p, "copy.txt") === "Hello\n", "The first task's work was lost.")
})

await scenario("DeepSeek routing checks fast lane risk before any file is written", async c => {
  await catalog()
  const p = c.project(options)
  const started: string[] = []
  c.agent(byRole({ builder: t => {
    // Stopping a busy thread sends a follow-up turn on the same thread.
    if (t.turn !== 1) return "Stopped."
    started.push(t.model)
    return { status: "running", text: "" }
  } }))
  for (const goal of ["Change the quest engine in src/quests.ts", "Migrate database storage in src/store.ts",
    "Change sign-in permissions", "Change money transfers and billing"]) {
    const q = c.post(p, { ...wish, title: goal, goal })
    const task = await c.waitUntil(goal, () => c.tasks(q.id).find(t => t.state === "running"))
    need(task.risk === "high" && task.riskWhy && task.modelWhy && task.run?.model === strong && task.tries === 1, JSON.stringify(task))
    c.act(c.store.get("quest", q.id)!, "stop")
  }
  need(started.length === 4 && started.every(m => m === strong), JSON.stringify(started))
})

await scenario("DeepSeek routing respects owner names and Teach card order", async c => {
  await catalog()
  const teach = [strong, astra].map((model, i) => ({ id: `card${i}`, model, name: `Card ${i}`, for: i ? "spelling label copy" : "spelling", examples: [] }))
  const p = c.project({ ...options, teach })
  const tasks = [1, 2].map(n => ({ n, title: "Fix spelling", brief: "Correct spelling in label copy", role: "builder",
    hard: 1, risk: "low", riskWhy: "Text only.", files: [`${n}.txt`], ...(n === 1 ? { model: astra } : { after: [1] }) }))
  const runs: string[] = []
  c.agent(byRole({
    leader: json({ summary: "Correct both labels", tasks, tests: ["Both files exist"], ask: false }),
    builder: t => {
      runs.push(t.model)
      t.write(`${runs.length}.txt`, "Hello\n")
      t.ship("Correct label")
      return json({ done: true, summary: "Corrected label." })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["Both files exist"], problems: [] }),
  }))
  const q = c.post(p, { title: "Correct two labels", goal: "Fix spelling" })
  await c.waitFor(q.id, x => x.state === "delivered")
  const [owner, rule] = c.tasks(q.id)
  need(runs.join() === [astra, strong].join(), JSON.stringify(runs))
  need(owner?.modelSource === "owner" && !owner.rule && owner.modelWhy, JSON.stringify(owner))
  need(rule?.modelSource === "rule" && rule.rule?.id === "card0" && rule.modelWhy, JSON.stringify(rule))
})

await scenario("DeepSeek routing waits for permission and a listed host then checks independently", async c => {
  await catalog(false)
  const p = c.project(options)
  c.agent(byRole({ builder: write, judge: passed }))
  const unavailable = c.post(p, wish)
  const waiting = await c.waitFor(unavailable.id, x => !!x.why && /deepseek/i.test(x.why))
  need(!c.turns.length && c.tasks(unavailable.id)[0]?.tries === 0, JSON.stringify(waiting))
  c.act(waiting, "stop")
  await catalog()
  const restricted = c.project({ ...options, allowed: { party: [astra] } })
  const q = c.post(restricted, wish)
  const blocked = await c.waitFor(q.id, x => !!x.why && /deepseek/i.test(x.why))
  need(!c.turns.length && c.tasks(q.id)[0]?.tries === 0, JSON.stringify(blocked))
  c.store.save("project", { ...restricted, allowed: options.allowed })
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  const task = c.tasks(q.id)[0]!
  need(task.run?.server === "beta" && task.tries === 1 && !task.stands && !done.why && !done.wants, JSON.stringify(task))
  need(c.turns.map(t => t.model).join() === [cheap, strong].join() && task.run.thread !== done.judge?.thread, JSON.stringify(c.turns))
  need(done.events?.some(e => e.what === "begun" && e.model === cheap && e.why), JSON.stringify(done.events))
  need(done.events?.some(e => e.what === "judge" && e.model === strong), JSON.stringify(done.events))
})

await scenario("DeepSeek routing parks on 429 and resumes without an expensive retry", async c => {
  await catalog()
  const p = c.project({ ...options, allowed: { party: [cheap], judge: [cheap, astra] } })
  let recovered = ""
  c.agent(byRole({
    builder: [
      t => { t.write("copy.txt", "parked\n"); return { status: "failed", text: "usage limit reached (429)" } },
      t => { recovered = readFileSync(join(t.worktree, "copy.txt"), "utf8"); return write(t) },
    ],
    judge: [{ status: "failed", text: "usage limit reached (429)" }, passed],
  }))
  const q = c.post(p, wish)
  try {
    const waiting = await c.waitFor(q.id, x => !!x.why && !!x.events?.some(e => e.what === "lost" && e.cause === "limit"))
    const parked = c.tasks(q.id)[0]!
    need(parked.state === "waiting" && parked.tries === 0 && parked.modelWhy && c.turns.map(t => t.model).join() === cheap, JSON.stringify(waiting))
    models.clearLimits()
    const done = await c.waitFor(q.id, x => x.state === "delivered")
    const task = c.tasks(q.id)[0]!
    need(recovered === "parked\n" && c.mainFile(p, "copy.txt") === "Hello\n", "Parked work did not reach the next builder.")
    need(task.tries === 1 && !task.stands && task.modelWhy !== parked.modelWhy && !done.why && !done.wants, JSON.stringify(task))
    need(c.turns.map(t => t.model).join() === [cheap, cheap, strong, astra].join() && new Set(c.turns.map(t => t.thread)).size === 4, JSON.stringify(c.turns))
  } finally {
    models.clearLimits()
  }
})
