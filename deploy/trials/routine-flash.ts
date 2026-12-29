import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { workerModels } from "../../src/worker-rules.ts"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import { catalogMod, defaultModels, finishFakeThread, freshLoad, passCheck, scenario, SERVERS, TRIAL_CAPABILITIES, world } from "../trial-kit.ts"

await scenario("routine Flash mixed dispatch", async c => {
  const providers = TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
    ...p, models: [...p.models, { id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }],
  })
  for (const id of [...SERVERS, "beta-gods"]) {
    const s = c.store.save("server", { ...c.store.get("server", id)!, ssh: id })
    c.store.show("server", { ...s, load: freshLoad() })
  }
  async function workers(available: boolean) {
    world.serverCapabilities = {
      alpha: TRIAL_CAPABILITIES, delta: available ? { providers } : TRIAL_CAPABILITIES, "beta-gods": { providers },
    }
    await catalogMod.refreshModels()
  }
  await workers(true)
  const p = c.project({
    name: "Bryta", teach: [], allowed: { party: [FLASH_ANGEL] },
    models: { ...defaultModels, party: workerModels.astra, judge: FLASH_ANGEL },
  }, { "copy.txt": "old\n", "fixture.txt": "old\n", "notes.txt": "old\n" })
  const files = ["copy.txt", "fixture.txt", "notes.txt"]
  const turns: Turn[] = []
  function write(t: Turn) {
    const file = files.find(file => t.title.includes(file))
    need(file, t.title)
    t.write(file, "Hello\n")
    t.ship("Update " + file)
    return json({ done: true, result: "Updated " + file, summary: "Updated " + file })
  }
  c.agent(byRole({
    leader: json({ summary: "Update greeting and its fixture.", ask: false, tasks: [
      { n: 1, title: "Read greeting", brief: "Find the greeting in copy.txt", role: "scout", files: [], after: [] },
      ...files.map((file, i) => ({
        n: i + 2, title: "Update " + file, brief: "Write Hello in " + file, files: [file], after: [i + 1],
        role: i === 1 ? "tester" : "builder", proof: [{ run: "grep -qx Hello " + file, before: true }],
      })),
    ] }),
    scout: t => {
      turns.push(t)
      return json({ done: true, result: "Read copy.txt", summary: "The old greeting is old." })
    },
    builder: t => {
      turns.push(t)
      return t.title.includes("copy.txt") ? { status: "running", text: "" } : write(t)
    },
    tester: async t => {
      turns.push(t)
      await workers(true)
      return write(t)
    },
    check: passCheck,
    judge: t => {
      need(files.every(file => t.git("show", "HEAD:" + file) === "Hello\n"), "Angel missed an edit")
      return json({ passed: true, evidence: ["All greetings match."], asked: [
        { of: 1, there: true, saw: "Hello in all files", proof: ["P1", "P2", "P3"] },
      ], findings: [] })
    },
  }))
  const q = c.post(p, { title: "Update greeting", goal: "Keep this together as one quest. Set the greeting, fixture and notes to Hello." })
  await c.waitUntil("one finished, one active and two queued", () => {
    const tasks = c.tasks(q.id)
    return tasks.map(t => t.state).join() === "done,running,waiting,waiting" && tasks[1]?.run && turns.length === 2
  })
  const before = JSON.stringify(c.tasks(q.id))
  await workers(false)
  need(JSON.stringify(c.tasks(q.id)) === before, "Refreshing providers rewrote existing work")
  finishFakeThread(turns[1]!.thread, write(turns[1]!))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  const tasks = c.tasks(q.id)
  const expected = [FLASH_ANGEL, FLASH_ANGEL, workerModels.astra, FLASH_ANGEL]
  need(turns.length === expected.length && tasks.length === turns.length, JSON.stringify(tasks))
  for (const [i, t] of tasks.entries()) {
    need(t.tries === 1 && t.run?.thread === turns[i]!.thread && t.run?.model === expected[i] && turns[i]!.model === expected[i], JSON.stringify(t))
    if (expected[i] === FLASH_ANGEL) need(t.run?.server === "delta", "Flash used an unlisted worker")
  }
  need(done.judge?.model === FLASH_ANGEL && done.judge.server === "delta" && turns.every(t => t.thread !== done.judge?.thread), `Missing independent Flash Angel on the owned worker that offers it: ${done.judge?.server}`)
  need(c.store.get("project", p.id)?.models.party === workerModels.astra, "Saved Party changed")
  console.log(JSON.stringify({ workers: tasks.map(t => [t.role, t.run?.server, t.run?.model, t.run?.thread]), Angel: [done.judge.server, done.judge.model, done.judge.thread] }))
})
