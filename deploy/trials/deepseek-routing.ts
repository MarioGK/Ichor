import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import {
  catalogMod, defaultModels, freshLoad, models, scenario, SERVERS, store,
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

await scenario("DeepSeek routing follows the chosen builder and allows the same Angel", async c => {
  await catalog()
  c.agent(byRole({ builder: write, judge: passed }))
  for (const party of [strong, cheap, astra]) {
    const judge = party === astra ? astra : defaultModels.judge
    const p = c.project({ ...options, models: { ...defaultModels, party, judge },
      allowed: { ...options.allowed, judge: [strong] } })
    const q = c.post(p, wish)
    const done = await c.waitFor(q.id, x => x.state === "delivered")
    const task = c.tasks(q.id)[0]!
    need(task.run?.model === party && task.tries === 1, JSON.stringify(task))
    if (party === cheap) need(task.run.server === "beta", "Only beta lists DeepSeek.")
    need(done.judge?.model === (party === astra ? astra : strong) && task.run.thread !== done.judge.thread, JSON.stringify(done.judge))
    need(c.mainFile(p, "copy.txt") === "Hello\n", "The selected builder's change was lost.")
  }
})
await scenario("DeepSeek routing waits for listed capacity and sends a spelling correction to Flash", async c => {
  await catalog(false)
  const p = c.project({ ...options, teach: undefined, models: { ...defaultModels, party: astra } })
  c.agent(byRole({ builder: write, judge: passed }))
  const q = c.post(p, wish)
  const waiting = await c.waitFor(q.id, x => !!x.why && /deepseek/i.test(x.why))
  need(!c.turns.length && c.tasks(q.id)[0]?.tries === 0, JSON.stringify(waiting))
  await catalog()
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  const task = c.tasks(q.id)[0]!
  need(task.run?.model === cheap && task.run.server === "beta" && task.tries === 1, JSON.stringify(task))
  need(done.judge?.model === strong && done.judge.thread !== task.run.thread, JSON.stringify(done.judge))
  need(c.mainFile(p, "copy.txt") === "Hello\n", "The spelling correction was lost.")
})

await scenario("DeepSeek routing parks on 429 and resumes without an expensive retry", async c => {
  await catalog()
  const p = c.project({ ...options, models: { ...defaultModels, party: cheap }, allowed: { party: [cheap], judge: [astra] } })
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
