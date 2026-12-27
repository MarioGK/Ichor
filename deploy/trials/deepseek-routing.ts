import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Quest } from "../../src/types.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import {
  catalogMod, defaultModels, finishFakeThread, freshLoad, models, passCheck, scenario, type ScenarioContext, SERVERS, store,
  TRIAL_CAPABILITIES, world,
} from "../trial-kit.ts"

const cheap = "opencode/opencode-go/deepseek-v4.1-flash"
const strong = defaultModels.party
const astra = "codex/gpt-6.3-astra:medium"
const options = { teach: [], fallback: "auto" as const, allowed: { party: [cheap, astra] } }
const everyday = { id: "everyday", model: cheap, name: "DeepSeek", for: "Small work", examples: [] }
const wish = { title: "Fix a typo", goal: "Correct the spelling in copy.txt", small: true }
const passed = json({ passed: true, small: true, built: "Corrected the spelling.", evidence: ["copy.txt reads Hello"],
  asked: [{ of: 1, what: "Correct spelling", there: true, saw: "Hello" }], findings: [], shots: [] })
const finished = json({ done: true, small: true, result: "Corrected copy.txt.", summary: "Corrected copy.txt.", proof: [], shots: [] })
function write(t: Turn) {
  t.write("copy.txt", "Hello\n")
  t.ship("Correct spelling")
  return finished
}

// A wrong turn or a terminal state is already evidence. Do not wait for a timeout.
function delivered(q: Quest) {
  need(q.state !== "stuck" && q.state !== "stopped", q.why || "Routing stopped before delivery")
  return q.state === "delivered"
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
      models: listed ? [...p.models, { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" }] : p.models,
    }),
  })
  world.serverCapabilities = { alpha: server(false), delta: server(available) }
  const list = await catalogMod.refreshModels()
  const hosts = list.models.find(m => m.key === cheap)?.servers.filter(s => s.listed && s.can).map(s => s.id) ?? []
  need(hosts.join() === (available ? "delta" : ""), JSON.stringify(list))
}

await scenario("DeepSeek routing follows the chosen builder and allows the same Angel", async c => {
  await catalog()
  c.agent(byRole({ builder: write, judge: passed }))
  for (const party of [strong, cheap, astra]) {
    const judge = party === astra ? astra : defaultModels.judge
    const p = c.project({ ...options, models: { ...defaultModels, party, judge }, teach: undefined,
      allowed: { ...options.allowed, judge: [strong] } })
    const q = c.post(p, wish)
    const done = await c.waitFor(q.id, delivered)
    const task = c.tasks(q.id)[0]!
    need(task.run?.model === party && task.tries === 1, JSON.stringify(task))
    if (party === cheap) need(task.run.server === "delta", "Only delta lists DeepSeek.")
    need(done.judge?.model === judge && task.run.thread !== done.judge.thread, JSON.stringify(done.judge))
    need(c.mainFile(p, "copy.txt") === "Hello\n", "The selected builder's change was lost.")
  }
})
await scenario("DeepSeek routing waits for listed capacity and sends a spelling correction to Flash", async c => {
  await catalog(false)
  const p = c.project({ ...options, teach: [everyday], models: { ...defaultModels, party: astra } })
  c.agent(byRole({ builder: write, judge: passed }))
  const q = c.post(p, wish)
  const waiting = await c.waitFor(q.id, x => {
    need(!c.turns.length, `Expected a DeepSeek capacity wait, but started ${c.turns[0]?.model} before any server listed DeepSeek.`)
    return !!x.why && /deepseek/i.test(x.why)
  })
  need(!c.turns.length && c.tasks(q.id)[0]?.tries === 0, JSON.stringify(waiting))
  await catalog()
  const done = await c.waitFor(q.id, delivered)
  const task = c.tasks(q.id)[0]!
  need(task.run?.model === cheap && task.run.server === "delta" && task.tries === 1, JSON.stringify(task))
  need(done.judge?.model === defaultModels.judge && done.judge.thread !== task.run.thread, JSON.stringify(done.judge))
  need(c.mainFile(p, "copy.txt") === "Hello\n", "The spelling correction was lost.")
})

await scenario("DeepSeek routing switches Astra only on a provider error, never on assistant text", async c => {
  const text = "Syntax error while writing the HTTP 429 regression test."
  for (const [error, limited] of [
    [undefined, false],
    ["EFBIG: file size limit exceeded while writing build.log", false],
    ["Syntax error at build.ts:429:1", false],
    ["git fetch failed: remote: API rate limit exceeded for GitHub", false],
    ["HTTP 429 Too Many Requests from registry.npmjs.org", false],
    [{ provider: "github", code: 429, message: "Rate limit exceeded" }, false],
    [{ provider: "anthropic", type: "rate_limit_error" }, false],
    [{ provider: "codex", code: 429, message: "Rate limit exceeded" }, true],
    [{ provider: "codex", code: "usage_limit_reached", message: "Try again later. ".repeat(20) }, true],
    ["You've hit your usage limit.", true],
    [{ provider: "codex", message: "You've hit your usage limit." }, true],
    ["You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:00 PM.", true],
  ] as const) {
    const p = c.project({ ...options, models: { ...defaultModels, party: astra, judge: astra },
      allowed: { party: [strong], judge: [strong] } })
    const start = c.turns.length
    c.agent(byRole({
      builder: [{ status: "failed", text, error }, write],
      judge: passed,
    }))
    try {
      const q = c.post(p, wish)
      const done = await c.waitFor(q.id, delivered)
      const expected = limited ? strong : astra
      const turns = c.turns.slice(start).map(t => t.model)
      need(turns.join() === [astra, expected, expected].join(), JSON.stringify({ error, turns }))
      need(models.atLimit(astra) === limited, "Only a provider error may mark Astra limited.")
      const task = c.tasks(q.id)[0]!
      need(task.tries === (limited ? 1 : 2) && (task.stands?.why === "limit") === limited, JSON.stringify(task))
      const recorded = done.events?.some(e => e.cause === "limit" || e.why?.includes("reached its limit"))
      need(!!recorded === limited, JSON.stringify(done.events))
    } finally {
      models.clearLimits()
    }
  }
})

await scenario("DeepSeek routing parks on 429 and resumes without an expensive retry", async c => {
  await catalog()
  const p = c.project({ ...options, models: { ...defaultModels, party: cheap }, allowed: { party: [cheap], judge: [astra] } })
  let recovered = ""
  c.agent(byRole({
    builder: [
      t => { t.write("copy.txt", "parked\n"); return { status: "failed", text: "", error: "DeepSeek usage limit reached (429)" } },
      t => { recovered = readFileSync(join(t.worktree, "copy.txt"), "utf8"); return write(t) },
    ],
    judge: [{ status: "failed", text: "", error: "Claude usage limit reached (429)" }, passed],
  }))
  const q = c.post(p, wish)
  try {
    const waiting = await c.waitFor(q.id, x => {
      need(c.turns.length <= 1 && !delivered(x), "A retry started before the provider limit cleared")
      return !!x.why && !!x.events?.some(e => e.what === "lost" && e.cause === "limit")
    })
    const parked = c.tasks(q.id)[0]!
    need(parked.state === "waiting" && parked.tries === 0 && parked.modelWhy && c.turns.map(t => t.model).join() === cheap, JSON.stringify(waiting))
    models.clearLimits()
    const done = await c.waitFor(q.id, delivered)
    const task = c.tasks(q.id)[0]!
    need(recovered === "parked\n" && c.mainFile(p, "copy.txt") === "Hello\n", "Parked work did not reach the next builder.")
    need(task.tries === 1 && !task.stands && task.modelWhy !== parked.modelWhy && !done.why && !done.wants, JSON.stringify(task))
    need(c.turns.map(t => t.model).join() === [cheap, cheap, defaultModels.judge, astra].join() && new Set(c.turns.map(t => t.thread)).size === 4, JSON.stringify(c.turns))
  } finally {
    models.clearLimits()
  }
})

// Throwing inside the simulated Angel makes the engine retry the launch.
function fullReview(c: ScenarioContext, seen: string[]) {
  let quick = false
  return {
    judge(t: Turn) {
      seen.push(t.model)
      if (t.message.includes("quick look")) {
        quick = true
        return { status: "running" as const, text: "" }
      }
      return json({ passed: true, built: "Corrected spelling.", evidence: ["Both files present."], problems: [] })
    },
    wait(id: string, file: string) {
      return c.waitFor(id, q => {
        need(!quick, `The Angel must give the full review for ${file}.`)
        return delivered(q)
      })
    },
  }
}

await scenario("DeepSeek routing leaves the fast lane on a real deletion and uses the selected roles", async c => {
  await catalog()
  const p = c.project({ ...options, teach: [everyday],
    models: { ...defaultModels, leader: astra, party: astra, judge: astra },
    allowed: { party: [cheap, strong], judge: [strong] } }, { "keep.txt": "keep\n" })
  const seen: string[] = []
  const review = fullReview(c, seen)
  c.agent(byRole({
    builder: [
      t => {
        seen.push(t.model)
        t.git("rm", "keep.txt")
        t.ship("Remove a file")
        return finished
      },
      t => {
        seen.push(t.model)
        need(readFileSync(join(t.worktree, "keep.txt"), "utf8") === "keep\n", "The deletion survived replanning.")
        return write(t)
      },
    ],
    leader: t => {
      seen.push(t.model)
      return json({ summary: "Fix spelling", hard: 5, judge: strong, ask: false, tests: ["Read copy.txt"],
        tasks: [{ n: 1, title: wish.title, brief: wish.goal, model: cheap, rule: "R1", role: "builder",
          done_means: "The spelling is correct", files: ["copy.txt"], after: [] }] })
    },
    judge: review.judge,
  }))
  const q = c.post(p, wish)
  const done = await review.wait(q.id, "keep.txt")
  need(!done.small && done.large?.why.includes("keep.txt"), JSON.stringify(done.large))
  need(seen.join() === [cheap, astra, astra, astra].join(), JSON.stringify(seen))
  need(c.mainFile(p, "keep.txt") === "keep\n" && c.mainFile(p, "copy.txt") === "Hello\n", "Only the reviewed change should land.")
})

await scenario("DeepSeek routing leaves the fast lane when a diff edits src/agent.ts", async c => {
  await catalog()
  const p = c.project({ ...options, teach: [everyday],
    models: { ...defaultModels, leader: astra, party: astra, judge: astra },
    allowed: { party: [cheap, strong], judge: [strong] } }, { "src/agent.ts": "atomicWrite(p.key, key)\n" })
  const seen: string[] = []
  const review = fullReview(c, seen)
  c.agent(byRole({
    builder: [
      t => {
        seen.push(t.model)
        t.write("src/agent.ts", "atomicWrite(p.key, nextKey)\n")
        t.ship("Edit agent key persistence")
        return finished
      },
      t => {
        seen.push(t.model)
        need(readFileSync(join(t.worktree, "src/agent.ts"), "utf8") === "atomicWrite(p.key, key)\n", "The fast-lane src/agent.ts edit survived replanning.")
        return write(t)
      },
    ],
    leader: t => {
      seen.push(t.model)
      return json({ summary: "Fix spelling", hard: 3, judge: strong, ask: false, tests: ["Read copy.txt"],
        tasks: [{ n: 1, title: wish.title, brief: wish.goal, model: cheap, rule: "R1", role: "builder",
          done_means: "The spelling is correct", files: ["copy.txt"], after: [] }] })
    },
    judge: review.judge,
  }))
  const q = c.post(p, wish)
  const done = await review.wait(q.id, "src/agent.ts")
  need(!done.small && done.large?.why.includes("src/agent.ts"), JSON.stringify(done.large))
  need(seen.join() === [cheap, astra, astra, astra].join(), JSON.stringify(seen))
  need(c.mainFile(p, "src/agent.ts") === "atomicWrite(p.key, key)\n" && c.mainFile(p, "copy.txt") === "Hello\n", "Only the reviewed change should land.")
})

await scenario("DeepSeek routing leaves the fast lane when a diff edits saved state or order handlers", async c => {
  await catalog()
  for (const [file, initial, edited] of [
    ["src/moved.ts", "export const onMoved = (fn: () => void) => fn()\n", "export const onMoved = () => {}\n"],
    ["src/todos.ts", "export const KEEP_DAYS = 14\n", "export const KEEP_DAYS = 0\n"],
    ["src/orders/home.ts", "export const del = true\n", "export const del = false\n"],
    ["src/orders/memory.ts", "export const drop = true\n", "export const drop = false\n"],
    ["src/orders/leader.ts", "export const dropSkill = true\n", "export const dropSkill = false\n"],
  ] as const) {
    const p = c.project({ ...options, teach: [everyday],
      models: { ...defaultModels, leader: astra, party: astra, judge: astra },
      allowed: { party: [cheap, strong], judge: [strong] } }, { [file]: initial })
    const seen: string[] = []
    const review = fullReview(c, seen)
    c.agent(byRole({
      builder: [
        t => {
          seen.push(t.model)
          t.write(file, edited)
          t.ship(`Edit ${file}`)
          return finished
        },
        t => {
          seen.push(t.model)
          need(readFileSync(join(t.worktree, file), "utf8") === initial, `Fast-lane edit to ${file} survived replanning.`)
          return write(t)
        },
      ],
      leader: t => {
        seen.push(t.model)
        return json({ summary: "Fix spelling", hard: 3, judge: strong, ask: false, tests: ["Read copy.txt"],
          tasks: [{ n: 1, title: wish.title, brief: wish.goal, model: cheap, rule: "R1", role: "builder",
            done_means: "The spelling is correct", files: ["copy.txt"], after: [] }] })
      },
      judge: review.judge,
    }))
    const q = c.post(p, wish)
    const done = await review.wait(q.id, file)
    need(!done.small && done.large?.why.includes(file), `${file}: ${JSON.stringify(done.large)}`)
    need(seen.join() === [cheap, astra, astra, astra].join(), `${file}: ${JSON.stringify(seen)}`)
    need(c.mainFile(p, file) === initial && c.mainFile(p, "copy.txt") === "Hello\n", `Only the reviewed change should land for ${file}.`)
  }
})

await scenario("DeepSeek routing leaves the fast lane when a diff edits sensitive settings tabs", async c => {
  await catalog()
  for (const [file, initial, edited] of [
    ["src/web/settings/tabs/live.tsx", "export const pushMode = 'ask'\n", "export const pushMode = 'alone'\n"],
    ["src/web/settings/tabs/memory.tsx", "export const forget = (id: string) => id\n", "export const forget = () => 'first'\n"],
    ["src/web/settings/tabs/hire.tsx", "export const cap = 5\n", "export const cap = 500\n"],
  ] as const) {
    const p = c.project({ ...options, teach: [everyday],
      models: { ...defaultModels, leader: astra, party: astra, judge: astra },
      allowed: { party: [cheap, strong], judge: [strong] } }, { [file]: initial })
    const seen: string[] = []
    const review = fullReview(c, seen)
    c.agent(byRole({
      builder: [
        t => {
          seen.push(t.model)
          t.write(file, edited)
          t.ship(`Edit ${file}`)
          return finished
        },
        t => {
          seen.push(t.model)
          need(readFileSync(join(t.worktree, file), "utf8") === initial, `Fast-lane edit to ${file} survived replanning.`)
          return write(t)
        },
      ],
      leader: t => {
        seen.push(t.model)
        return json({ summary: "Fix spelling", hard: 3, judge: strong, ask: false, tests: ["Read copy.txt"],
          tasks: [{ n: 1, title: wish.title, brief: wish.goal, model: cheap, rule: "R1", role: "builder",
            done_means: "The spelling is correct", files: ["copy.txt"], after: [] }] })
      },
      judge: review.judge,
    }))
    const q = c.post(p, wish)
    const done = await review.wait(q.id, file)
    need(!done.small && done.large?.why.includes(file), `${file}: ${JSON.stringify(done.large)}`)
    need(seen.join() === [cheap, astra, astra, astra].join(), `${file}: ${JSON.stringify(seen)}`)
    need(c.mainFile(p, file) === initial && c.mainFile(p, "copy.txt") === "Hello\n", `Only the reviewed change should land for ${file}.`)
  }
})

await scenario("DeepSeek routing leaves the fast lane when a diff edits saved client data or key masking", async c => {
  await catalog()
  for (const [file, initial, edited] of [
    ["src/web/outbox.ts", "export const removeOne = (list: string[], id: string) => list.filter(x => x !== id)\n", "export const removeOne = () => []\n"],
    ["src/web/composer.tsx", "export const saveDraft = (k: string, v: string) => `${k}:${v}`\n", "export const saveDraft = () => ''\n"],
    ["src/web/live.ts", "export const maskKeys = (s: string) => s.replace(/sk_\\w+/g, '[hidden]')\n", "export const maskKeys = (s: string) => s\n"],
  ] as const) {
    const p = c.project({ ...options, teach: [everyday],
      models: { ...defaultModels, leader: astra, party: astra, judge: astra },
      allowed: { party: [cheap, strong], judge: [strong] } }, { [file]: initial })
    const seen: string[] = []
    const review = fullReview(c, seen)
    c.agent(byRole({
      builder: [
        t => {
          seen.push(t.model)
          t.write(file, edited)
          t.ship(`Edit ${file}`)
          return finished
        },
        t => {
          seen.push(t.model)
          need(readFileSync(join(t.worktree, file), "utf8") === initial, `Fast-lane edit to ${file} survived replanning.`)
          return write(t)
        },
      ],
      leader: t => {
        seen.push(t.model)
        return json({ summary: "Fix spelling", hard: 3, judge: strong, ask: false, tests: ["Read copy.txt"],
          tasks: [{ n: 1, title: wish.title, brief: wish.goal, model: cheap, rule: "R1", role: "builder",
            done_means: "The spelling is correct", files: ["copy.txt"], after: [] }] })
      },
      judge: review.judge,
    }))
    const q = c.post(p, wish)
    const done = await review.wait(q.id, file)
    need(!done.small && done.large?.why.includes(file), `${file}: ${JSON.stringify(done.large)}`)
    need(seen.join() === [cheap, astra, astra, astra].join(), `${file}: ${JSON.stringify(seen)}`)
    need(c.mainFile(p, file) === initial && c.mainFile(p, "copy.txt") === "Hello\n", `Only the reviewed change should land for ${file}.`)
  }
})

await scenario("DeepSeek routing leaves the fast lane when a diff edits release controls", async c => {
  await catalog()
  for (const [file, initial, edited] of [
    ["src/web/promises.tsx", 'order("quest", { id: q.id, what: "first" })\n', 'order("quest", { id: q.id, what: "push" })\n'],
    ["src/web/promises.tsx", "export const thisOneFirst = () => tell('first')\n", "export const thisOneFirst = () => tell('push')\n"],
    ["src/web/game/chat.tsx", "export const changeAction = 'change'\n", "export const changeAction = 'push'\n"],
    ["src/web/game/golive.tsx", "export const onChange = () => 'change'\n", "export const onChange = () => 'push'\n"],
    ["src/web/game/quest.tsx", "export const act = (k: string) => k\n", "export const act = () => 'push'\n"],
  ] as const) {
    const p = c.project({ ...options, teach: [everyday],
      models: { ...defaultModels, leader: astra, party: astra, judge: astra },
      allowed: { party: [cheap, strong], judge: [strong] } }, { [file]: initial })
    const seen: string[] = []
    const review = fullReview(c, seen)
    c.agent(byRole({
      builder: [
        t => {
          seen.push(t.model)
          t.write(file, edited)
          t.ship(`Edit ${file}`)
          return finished
        },
        t => {
          seen.push(t.model)
          need(readFileSync(join(t.worktree, file), "utf8") === initial, `Fast-lane edit to ${file} survived replanning.`)
          return write(t)
        },
      ],
      leader: t => {
        seen.push(t.model)
        return json({ summary: "Fix spelling", hard: 3, judge: strong, ask: false, tests: ["Read copy.txt"],
          tasks: [{ n: 1, title: wish.title, brief: wish.goal, model: cheap, rule: "R1", role: "builder",
            done_means: "The spelling is correct", files: ["copy.txt"], after: [] }] })
      },
      judge: review.judge,
    }))
    const q = c.post(p, wish)
    const done = await review.wait(q.id, file)
    need(!done.small && done.large?.why.includes(file), `${file}: ${JSON.stringify(done.large)}`)
    need(seen.join() === [cheap, astra, astra, astra].join(), `${file}: ${JSON.stringify(seen)}`)
    need(c.mainFile(p, file) === initial && c.mainFile(p, "copy.txt") === "Hello\n", `Only the reviewed change should land for ${file}.`)
  }
})

await scenario("Bryta saved Flash queued dispatch", async c => {
  const direct = cheap + ":high", proxy = FLASH_ANGEL + ":low"
  function listing(route: string) {
    return { providers: TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
      ...p, models: [...p.models, { id: route.slice("opencode/".length), label: "DeepSeek V4.1 Flash",
        options: [{ id: "variant", values: ["low", "high"], default: "low" }] }],
    }) }
  }
  for (const id of [...SERVERS, "beta-gods"]) {
    const s = store.save("server", { ...store.get("server", id)!, ssh: id })
    store.show("server", { ...s, load: freshLoad() })
  }
  world.serverCapabilities = { alpha: listing(cheap), delta: listing(FLASH_ANGEL), "beta-gods": listing(FLASH_ANGEL) }
  await catalogMod.refreshModels()

  const files = ["copy.txt", "fixture.txt", "notes.txt"]
  const card = { id: "copy", name: "Copy edits", model: astra, for: "Update greetings", examples: [] }
  const p = c.project({
    name: "Bryta", models: { ...defaultModels, party: proxy, judge: FLASH_ANGEL },
    teach: [card], fallback: "auto", allowed: { party: [astra, proxy, direct] },
  }, Object.fromEntries(files.map(file => [file, "old\n"])))
  const project = () => store.get("project", p.id)!
  const choices = () => {
    const { models, teach, fallback, allowed } = project()
    return JSON.stringify({ models, teach, fallback, allowed })
  }
  const workers: Turn[] = []
  function hold(t: Turn) {
    workers.push(t)
    return { status: "running" as const, text: "" }
  }
  function update(t: Turn, file: string) {
    t.write(file, "Hello\n")
    t.ship("Update " + file)
    return json({ done: true, result: "Updated " + file, summary: "Updated " + file })
  }
  c.agent(byRole({
    leader: json({ summary: "Check the screenshot and update greetings.", ask: false, tasks: [
      { n: 1, role: "scout", title: "Inspect screenshot", brief: "Read the greeting in the screenshot", files: [], after: [] },
      ...files.map((file, i) => ({
        n: i + 2, role: "builder", title: "Update " + file, brief: "Write Hello in " + file,
        files: [file], after: [i + 1], ...(i === 0 && { rule: "R1" }),
        proof: [{ run: "grep -qx Hello " + file, before: true }],
      })),
    ] }),
    scout: hold,
    builder: t => {
      if (!t.title.includes("notes.txt")) return hold(t)
      workers.push(t)
      return update(t, "notes.txt")
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["All greetings match."], asked: [
      { of: 1, there: true, saw: "Hello in all files", proof: ["P1", "P2", "P3"] },
    ], findings: [] }),
  }))
  const q = c.post(p, { title: "Update greetings", goal: "Check the greeting and set copy, fixture and notes to Hello." })
  async function running(i: number, expected: string) {
    await c.waitFor(q.id, x => {
      need(!delivered(x), "Delivered before the queued work ran")
      const tasks = c.tasks(q.id)
      const turn = workers[i]
      if (!turn || !tasks[i]?.run) return false
      need(turn.model === expected && tasks[i]?.run?.model === expected,
        `Task ${i + 1} expected ${expected}, got ${turn.model} on ${tasks[i]?.run?.server}`)
      return tasks.length === 4 && tasks.every((t, j) => t.state === (j < i ? "done" : j === i ? "running" : "waiting"))
    })
    return workers[i]!
  }
  const scout = await running(0, astra)
  need(c.tasks(q.id)[1]?.rule?.id === card.id, "The queued task lost its Teach card before removal")
  store.save("project", { ...project(), teach: [] })
  const savedProxy = choices()
  finishFakeThread(scout.thread, json({ done: true, result: "Read greeting", summary: "The greeting is Hello." }))

  const copy = await running(1, proxy)
  need(choices() === savedProxy, "Missing card changed the saved proxy choice")
  const before = JSON.stringify(c.tasks(q.id).slice(0, 2))
  store.save("project", { ...project(), models: { ...project().models, party: direct } })
  const savedDirect = choices()
  need(JSON.stringify(c.tasks(q.id).slice(0, 2)) === before, "Changing Party rewrote completed or active work")
  finishFakeThread(copy.thread, update(copy, "copy.txt"))

  const fixture = await running(2, direct)
  try {
    models.recordModelError(direct, new Error("OpenCode: 429 Too Many Requests"))
    need(models.atLimit(cheap) && !models.atLimit(proxy), "The direct account alone should be limited across efforts")
    finishFakeThread(fixture.thread, update(fixture, "fixture.txt"))
    const done = await c.waitFor(q.id, delivered)
    const tasks = c.tasks(q.id)
    const expected = [astra, proxy, direct, astra]
    need(tasks.length === expected.length && workers.length === tasks.length, JSON.stringify(tasks))
    for (const [i, task] of tasks.entries()) {
      const run = task.run, turn = workers[i]!
      const recorded = c.turns.find(t => t.thread === turn.thread)
      need(task.tries === 1 && run && run.thread === turn.thread && run.model === expected[i] &&
        recorded?.model === run.model && recorded.server === run.server, JSON.stringify({ run, expected: expected[i], server: recorded?.server }))
      if (run.model === proxy || run.model === direct)
        need(run.server === (run.model === proxy ? "delta" : "alpha"), JSON.stringify(run))
      need((task.stands?.why === "limit") === (i === 3), JSON.stringify(task))
    }
    const angel = done.judge
    need(angel?.model === FLASH_ANGEL && angel.server === "beta-gods" && workers.every(t => t.thread !== angel.thread)
      && c.turns.some(t => t.thread === angel.thread && t.model === angel.model && t.server === angel.server), "Missing separate Flash Angel turn")
    need(choices() === savedDirect && files.every(file => c.mainFile(p, file) === "Hello\n"), "Workspace choices or delivered edits changed")
    console.log(JSON.stringify({ workers: tasks.map(t => [t.run?.server, t.run?.model, t.run?.thread]), Angel: [angel.server, angel.model, angel.thread] }))
  } finally {
    models.clearLimits()
  }
})
