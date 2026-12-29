import { Database } from "bun:sqlite"
import { renameSync, writeFileSync } from "node:fs"
import { FLASH_ANGEL, OPEN_CODE_FLASH } from "../../src/model-list.ts"
import type { Project, Quest, Run } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import {
  catalogMod, defaultModels, finishFakeThread, freshLoad, models, passCheck, readFakeThread, scenario, SERVERS, serversMod, store, t3Home,
  TRIAL_CAPABILITIES, world,
} from "../trial-kit.ts"

const direct = OPEN_CODE_FLASH + ":high", proxy = FLASH_ANGEL + ":low"
const astra = "codex/gpt-6.3-astra:medium", neon = "antigravity/gemini-4-neon:high"
const card = { id: "copy", name: "Copy changes", model: neon, for: "Edit greetings", examples: [] }
const options = {
  partyOrder: "configured", models: { ...defaultModels, party: direct, judge: FLASH_ANGEL },
  allowed: { party: [proxy, astra, neon] }, fallback: "auto", teach: [card],
} satisfies Partial<Project>

async function catalog() {
  for (const id of [...SERVERS, "beta-gods"]) {
    const s = store.save("server", { ...store.get("server", id)!, ssh: id })
    store.show("server", { ...s, load: freshLoad() })
  }
  function listing(route: string) {
    return { providers: TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
      ...p, models: [...p.models, { id: route.slice("opencode/".length), label: "DeepSeek V4.1 Flash",
        options: [{ id: "variant", values: ["low", "high"], default: "low" }] }],
    }) }
  }
  // As in trial-flash-beta, supply capabilities at the transport boundary.
  // Keep the real catalog parser, permissions, placement and T3 worker calls.
  const previous = serversMod.byAgent.run
  serversMod.byAgent.run = async (s, script, env, ...rest) => {
    if (!env.SEARCHES) return previous?.(s, script, env, ...rest)
    const result = listing(s.id === "alpha" ? OPEN_CODE_FLASH : FLASH_ANGEL)
    return { ok: true, out: `@ichor-cap-begin\n${JSON.stringify({ result })}\n@ichor-cap-end`, err: "" }
  }
  try {
    const list = await catalogMod.refreshModels()
    for (const [id, model] of [["alpha", direct], ["delta", proxy], ["beta-gods", proxy], ["alpha", astra], ["delta", neon]] as const) {
      const [key, level] = model.split(":")
      const row = list.models.find(m => m.key === key)?.servers.find(s => s.id === id)
      need(row?.listed && row.can && level && row.levels?.includes(level), `Missing trial listing for ${model} on ${id}: ${JSON.stringify(list.servers)}`)
    }
  } finally {
    serversMod.byAgent.run = previous
  }
}

await scenario("Party configured order respects exact routes, quota, overload and switching policy", async c => {
  await catalog()
  const { routeTask } = await import("../../src/task-routing.ts")
  const p = c.project(options)
  const task = { title: "Redesign the entire project architecture", rule: card }
  function check(expected: string, change: Partial<Project> = {}, q: Partial<Quest> = {}, limitAlternative?: string) {
    const r = routeTask({ ...p, ...change }, { ...task, limitAlternative }, q)
    const actual = "wait" in r ? r.cause : r.model
    need(actual === expected, JSON.stringify({ expected, change, q, r }))
    if ("model" in r) {
      need(!r.rule && r.modelSource === "owner" && r.modelWhy?.includes(expected), JSON.stringify(r))
      need(!!r.stands === (expected !== (q.own?.party ?? change.models?.party ?? direct)), JSON.stringify(r))
    }
    return r
  }
  const order = (...party: string[]) => ({ allowed: { party } })
  try {
    check(direct)
    const alpha = store.get("server", "alpha")!
    world.fullServers = true
    store.show("server", { ...alpha, load: freshLoad() })
    world.fullServers = false
    check(direct)
    store.show("server", { ...alpha, load: freshLoad() })
    check(astra, {}, { own: { party: astra } })
    check("owner", {}, { own: { party: OPEN_CODE_FLASH } })
    check("owner", { rule: "only", servers: ["delta"] })
    check("owner", { models: { ...p.models, party: OPEN_CODE_FLASH + ":max" } })
    check("owner", { models: { ...p.models, party: "codex/unlisted:high" } })
    check(direct, {}, { instead: { party: neon } }, astra)
    const media = routeTask(p, { title: "Inspect screenshot.png" })
    need("wait" in media && media.owner && /media/i.test(media.wait), JSON.stringify(media))
    const repair = routeTask(p, { role: "repair", title: "Rework the algorithm" })
    need("model" in repair && repair.model === direct, JSON.stringify(repair))
    models.recordModelError(direct, new Error("git fetch failed: remote: API rate limit exceeded for GitHub"))
    check(direct)
    models.recordModelError(direct, new Error("OpenCode: 429 Too Many Requests"))
    need(models.atLimit(OPEN_CODE_FLASH + ":low") && !models.atLimit(proxy), "Only this account shares the quota across efforts")
    check(proxy)
    const blocked = routeTask(p, { title: "Inspect the screenshot" })
    need("wait" in blocked && blocked.owner && /media/i.test(blocked.wait), JSON.stringify(blocked))
    check(astra, order(astra, proxy))
    check("limit", order())
    check("limit", order(OPEN_CODE_FLASH + ":low"))
    check("owner", order("codex/unlisted", astra))
    for (const fallback of ["ask", undefined] as const) {
      const r = check("owner", { fallback })
      need("wait" in r && r.wants?.models.map(x => x.model).join() === [proxy, astra, neon].join(), JSON.stringify(r))
      check(proxy, { fallback }, { instead: { party: proxy } }, astra)
      check(astra, { fallback }, {}, astra)
      check("owner", { fallback }, { instead: { party: FLASH_ANGEL } })
    }
    models.clearLimits()
    models.recordModelError(astra, new Error("Codex: server overloaded"))
    check(direct, {}, { own: { party: astra } })
    const primary = { models: { ...p.models, party: astra } }
    const busy = check(proxy, primary)
    need("model" in busy && busy.modelWhy?.includes("capacity") && !models.atLimit(astra), JSON.stringify(busy))
    check("room", { ...primary, fallback: "ask" })
    check("room", { ...primary, ...order() })
    models.spent(neon)
    check(proxy, { ...primary, ...order(neon, proxy) })
  } finally {
    models.clearLimits()
  }
})

// End the existing turn without inventing a second run. Recovery checks the
// owning host, thread show and the terminal SQLite projection independently.
function failWorker(run: Run, error: object) {
  const d = readFakeThread(run.thread)
  const messages = d?.messages, runId = messages?.at(-1)?.runId
  need(d?.status === "running" && d.runCount === 1 && messages && runId && d.branch === run.branch &&
    typeof d.projectId === "string" && d.projectId && typeof d.worktree === "string", "Missing active synthetic worker")
  const db = new Database(`${t3Home}/userdata/statev2.sqlite`)
  try {
    db.run("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT, deleted_at TEXT)")
    db.run("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, status TEXT)")
    db.run("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT)")
    db.run("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (thread_id TEXT, payload_json TEXT)")
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)",
      [run.thread, d.projectId, JSON.stringify({ branch: d.branch, worktreePath: d.worktree, activeRunId: null })])
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 'failed')", [run.thread, runId])
  } finally {
    db.close()
  }
  const path = `${t3Home}/threads/${run.thread}.json`
  writeFileSync(path + ".failed", JSON.stringify({ ...d, trialServer: run.server, status: "failed", error,
    updatedAt: new Date().toISOString(), messages: [...messages, { role: "assistant", runId, text: "" }] }))
  renameSync(path + ".failed", path)
}

function delivered(q: Quest) {
  need(q.state !== "stuck" && q.state !== "stopped", q.why || q.state)
  return q.state === "delivered"
}

await scenario("Party configured order rechecks queued work and retries without rewriting active assignments", async c => {
  await catalog()
  const p = c.project({ ...options, partyOrder: "auto", models: { ...options.models, party: astra } }, { "copy.txt": "old\n" })
  const workers: Turn[] = []
  function hold(t: Turn) {
    workers.push(t)
    return { status: "running" as const, text: "" }
  }
  c.agent(byRole({
    leader: json({ summary: "Check and edit the greeting.", ask: false, tasks: [
      { n: 1, role: "scout", title: "Read greeting", brief: "Read copy.txt", files: [], after: [] },
      { n: 2, role: "builder", title: "Redesign greeting", brief: "Rewrite the greeting in copy.txt to Hello",
        files: ["copy.txt"], after: [1], rule: "R1", proof: [{ run: "grep -qx Hello copy.txt", before: true }] },
    ] }),
    scout: hold,
    builder: [hold, t => {
      workers.push(t)
      t.write("copy.txt", "Hello\n")
      t.ship("Update greeting")
      return json({ done: true, result: "Updated copy.txt", summary: "Updated the greeting." })
    }],
    check: passCheck,
    judge: json({ passed: true, evidence: ["Hello"], asked: [{ of: 1, there: true, saw: "Hello", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Update greetings", goal: "Check the greeting and set copy.txt to Hello." })
  async function running(i: number, expected: string) {
    await c.waitFor(q.id, x => {
      need(!delivered(x), "Unexpected delivery")
      const task = c.tasks(q.id)[i]
      if (!workers[i] || task?.state !== "running") return false
      need(workers[i].model === expected && task.run?.model === expected, JSON.stringify(task))
      return true
    })
    return workers[i]!
  }
  function choose(party: string) {
    const before = JSON.stringify(c.tasks(q.id))
    store.save("project", { ...store.get("project", p.id)!, partyOrder: "configured", models: { ...options.models, party } })
    need(before === JSON.stringify(c.tasks(q.id)), "Party change rewrote task history")
  }
  // Auto gives this small read-only task to Flash, although the saved Party model is Astra.
  const scout = await running(0, proxy)
  need(c.tasks(q.id)[1]?.rule?.id === card.id, "Expected a queued Teach choice")
  choose(direct)
  finishFakeThread(scout.thread, json({ done: true, result: "Read greeting", summary: "The greeting is old." }))
  const builder = await running(1, direct)
  const active = c.tasks(q.id)[1]!
  need(active.run?.server === "alpha" && !active.rule && active.modelWhy?.includes("Configured order"), JSON.stringify(active))
  choose(proxy)
  need(c.turns.some(t => t.thread === builder.thread && t.server === active.run?.server && t.model === direct), "Missing direct Flash submission")
  failWorker(active.run, { message: "Editor failed to save the greeting" })
  const done = await c.waitFor(q.id, delivered)
  const [first, retry] = c.tasks(q.id)
  need(first?.run?.model === proxy && retry?.tries === 2 && retry.run?.model === proxy && retry.run.server === "delta" && retry.run.thread !== builder.thread
    && retry.modelWhy?.includes(proxy) && !retry.stands && !retry.rule && workers[2]?.model === proxy, JSON.stringify(retry))
  // Only delta and beta-gods list the Angel's proxy route in this catalog.
  const angel = done.judge
  need(angel?.model === FLASH_ANGEL && (angel.server === "delta" || angel.server === "beta-gods")
    && workers.every(t => t.thread !== angel.thread)
    && c.turns.some(t => t.thread === angel.thread && t.server === angel.server && t.model === FLASH_ANGEL), JSON.stringify(angel))
  need(c.mainFile(p, "copy.txt") === "Hello\n", "The retried greeting was not delivered")
  console.log(JSON.stringify({ workers: workers.map(t => t.model), reason: retry.modelWhy, angel: angel.model, server: angel.server }))
})

await scenario("Party configured order waits without submitting incompatible media or an unavailable route", async c => {
  await catalog()
  for (const media of [true, false]) {
    const p = c.project({ ...options, ...(media ? {} : { rule: "only" as const, servers: ["delta"] }) })
    const q = c.post(p, { title: "Check copy", goal: media ? "Inspect the screenshot in greeting.png" : "Edit copy.txt", small: true })
    const waiting = await c.waitFor(q.id, x => {
      need(!c.turns.length && !delivered(x), "Submitted a worker despite incompatible work or account")
      return !!x.why && !!c.tasks(q.id)[0]?.modelWhy
    })
    const t = c.tasks(q.id)[0]!
    need(!t.run && !t.tries && (media ? /media/i : /approved worker/i).test(t.modelWhy!), JSON.stringify(waiting))
    console.log(JSON.stringify({ reason: t.modelWhy, sent: c.turns.length }))
  }
})

await scenario("Party configured order ignores everyday and dispatches Flash only after a provider limit", async c => {
  await catalog()
  const p = c.project({ ...options, models: { ...options.models, party: astra },
    teach: [{ ...card, id: "everyday", model: direct }], allowed: { party: [proxy, direct, neon] } })
  c.agent(byRole({
    builder: [{ status: "running", text: "" }, t => {
      t.write("copy.txt", "Hello\n")
      t.ship("Correct spelling")
      return json({ done: true, small: true, result: "Corrected copy.txt.", summary: "Corrected copy.txt.", proof: [], shots: [] })
    }],
    judge: json({ passed: true, small: true, built: "Corrected the spelling.", evidence: ["copy.txt reads Hello"],
      asked: [{ of: 1, what: "Correct spelling", there: true, saw: "Hello" }], findings: [], shots: [] }),
  }))
  try {
    const q = c.post(p, { title: "Fix a typo", goal: "Correct the spelling in copy.txt", small: true })
    await c.waitFor(q.id, x => {
      need(!delivered(x), "Unexpected delivery before the provider limit")
      return c.tasks(q.id)[0]?.state === "running"
    })
    const first = c.tasks(q.id)[0]!.run!
    need(first.model === astra && c.turns[0]?.model === astra && c.turns[0].server === first.server, JSON.stringify(first))
    failWorker(first, { provider: "codex", code: 429, message: "Rate limit exceeded" })
    const done = await c.waitFor(q.id, delivered)
    const t = c.tasks(q.id)[0]!
    need(c.turns.map(x => x.model).join() === [astra, proxy, FLASH_ANGEL].join(), JSON.stringify(c.turns))
    need(t.run?.model === proxy && t.run.thread !== first.thread && t.run.server === "delta" && !t.rule && t.stands?.why === "limit"
      && t.modelWhy?.includes(astra) && t.modelWhy.includes(proxy) && done.judge?.thread !== t.run.thread, JSON.stringify(t))
    console.log(JSON.stringify({ turns: c.turns.map(x => x.model), reason: t.modelWhy }))
  } finally {
    models.clearLimits()
  }
})
