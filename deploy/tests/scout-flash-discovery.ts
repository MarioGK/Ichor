/** Verifies concurrent DeepSeek Flash discovery in existing scout paths, separate from lead planning.
 * Only remote T3 start is simulated; routing, capacity, failure handling, pins and report joining are real. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Server, Task } from "../../src/types.ts"
import { OPEN_CODE_FLASH } from "../../src/model-list.ts"
import { workerModels as m, workerRules } from "../../src/worker-rules.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-scout-flash-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const now = Date.now()
  const provider = (spec: string) => {
    const key = spec.split(":")[0]!
    const [driver, ...rest] = key.split("/")
    return { id: driver, driver, canRun: true, more: 0, models: [
      { id: rest.join("/"), key, name: key, maker: driver, levels: ["medium"], favorite: false },
    ] }
  }
  // Start with equal 2+2 capacity (server "flash" supports Astra+Flash, server "helium" supports Helium).
  const servers = [
    { id: "flash-host", at: now, ok: true, more: 0, providers: [provider(m.astra), provider(m.flash), provider(OPEN_CODE_FLASH)] },
    { id: "helium-host", at: now, ok: true, more: 0, providers: [provider(m.helium)] },
  ]
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers }))
  const { save, show, get } = await import("../../src/store.ts")
  const { agentsFitOn } = await import("../../src/servers.ts")
  const setSlots = (flashFreeGb: number, heliumFreeGb: number) => {
    for (const [id, freeGb] of [["flash-host", flashFreeGb], ["helium-host", heliumFreeGb]] as const) {
      const s = get("server", id) ?? save("server", { id, on: true, ssh: null })
      show("server", { ...s, load: { online: true, at: now, cores: 8, freeGb, totalGb: 20, diskGb: 100, load1: 0 } })
    }
  }
  setSlots(5.2, 5.2)
  assert.equal(agentsFitOn(get("server", "flash-host")!), 2)
  assert.equal(agentsFitOn(get("server", "helium-host")!), 2)

  save("user", { id: "owner", role: "owner", email: "", name: "Owner", at: now })
  const p = save("project", { id: "work", name: "Example", branch: "main", url: "https://example.invalid/work",
    rule: "any", servers: [], push: "ask", fallback: "auto", teach: workerRules,
    allowed: { party: [m.flash, m.helium] },
    models: { god: m.opus, party: m.astra, leader: m.opus, helper: m.helium, judge: m.flash } })
  const working: Kept = { id: "review", n: 1, project: p.id, by: "owner", title: "Discovery",
    goal: "Trace and compare callers", at: now, began: now, state: "working", round: 1, reviewOnly: true }
  const q = save("quest", working)

  const t3 = await import("../../src/t3.ts")
  const started: { title: string; model: string; server: string }[] = []
  mock.module("../../src/t3.ts", () => ({ ...t3, start: async (s: Server, _p: Project, x: Parameters<typeof t3.start>[2]) => {
    assert(x.guard?.(), "reserved slot must remain usable")
    await x.beforeSubmit!()
    assert(x.guard?.(), "submission intent must not change routing")
    assert(!started.some(entry => entry.title === x.title), "a scout cannot start twice")
    started.push({ title: x.title, model: x.model, server: s.id })
    return { server: s.id, thread: x.title, model: x.model, started: Date.now(), branch: x.branch, link: "test" }
  } }))

  const { flashWork } = await import("../../src/flash-work.ts")
  const { readTasks } = await import("../../src/engine/plan.ts")
  const { agent, dispatchTask } = await import("../../src/engine/threads.ts")
  const { reportOf } = await import("../../src/engine/say.ts")
  const { chosenFields } = await import("../../src/task-dispatch.ts")
  const { overloaded, clearCapacity } = await import("../../src/model-capacity.ts")
  const { spent, clearLimits } = await import("../../src/models.ts")
  const { forgetAdaptive, quotaSource } = await import("../../src/adaptive.ts")

  const route = (project: Project, task: Partial<Task> & Pick<Task, "title" | "brief">, quest = q) => {
    const res = dispatchTask(project, task, quest)
    assert("model" in res, JSON.stringify(res))
    return res
  }

  // Exact synthesis scout produced by src/engine/planning.ts:388
  const joinScout = {
    n: 4, role: "scout" as const, after: [1, 2, 3], files: [] as string[],
    title: "Join the answers",
    brief: "Join the reports of the earlier tasks into one short answer. Say where they disagree, and merge suggestions that are the same. Look again only where they disagree.",
    done_means: "One answer covers every report.",
  }

  const edits = [1, 2, 3, 4].map(n => ({ n, role: "builder" as const, title: "Fix date label", brief: "Correct the date label",
    files: [`src/date${n}.ts`], after: [], tries: 0 }))
  assert.deepEqual(edits.map(t => route(p, t).model), [m.flash, m.flash, m.helium, m.helium])
  assert.equal(route(p, { ...joinScout, title: "Summarize the reports" }).model, m.flash)
  const repair = { ...edits[0]!, role: "repair" as const, brief: "Correct the date label in src/date1.ts" }
  assert.equal(route(p, repair).model, m.flash)
  for (const risk of [{ tries: 1 }, { files: [] }, { brief: "Fix a payment race" }, { brief: "Recheck the screenshot" },
    { files: ["src/auth.ts"] }, { files: ["src/other.ts"] }]) {
    assert(!flashWork({ ...repair, ...risk }, q), JSON.stringify(risk))
  }
  assert(!flashWork(repair, { ...q, round: 3 }))
  console.log("Two of two available Flash slots used before Helium overflow. A named first repair is eligible, high-risk and repeated work escalates.")

  // 1. Read-only scout classification (positive + negative guards)
  assert.equal(flashWork(joinScout, q), true, "Ichor's Join the answers scout must qualify for Flash")
  assert.equal(flashWork({ n: 1, role: "scout", title: "Analyze parser callers", brief: "Analyze callers of parseDuration in src/format.ts", files: [] }, q), true)
  assert.equal(flashWork({ n: 2, role: "scout", title: "Synthesize test findings", brief: "Synthesize findings from the parser tests", files: [] }, q), true)
  assert.equal(flashWork({ n: 3, role: "scout", title: "Trace format callers", brief: "Do not edit the files; trace callers of formatDuration", files: [] }, q), true)

  for (const denied of [
    { role: "scout" as const, title: "Check", brief: "Check", files: [] },
    { role: "scout" as const, title: "Join", brief: "Join", files: [] },
    { role: "scout" as const, title: "Join the branches", brief: "Join the branches together now", files: [] },
    { role: "scout" as const, title: "Trace callers", brief: "Do not edit the files; edit src/a.ts", files: [] },
    { role: "scout" as const, title: "Analyze auth", brief: "Analyze authentication permissions in src/auth.ts", files: [] },
    { role: "scout" as const, title: "Analyze screenshot", brief: "Analyze the screenshot layout", files: [] },
    { role: "scout" as const, title: "Analyze codebase", brief: "Analyze the entire codebase for issues", files: [] },
    { role: "scout" as const, title: "Update files", brief: "Update the files in src/format.ts", files: ["src/format.ts"] },
    { role: "scout" as const, title: "Merge conflicts", brief: "Merge conflicts in suggestions and report", files: [] },
  ]) {
    assert.equal(flashWork(denied, q), false, `must deny: ${denied.title} — ${denied.brief}`)
  }

  // 2. Equal 2+2 capacity: concurrent scouts fill Flash first, then overflow to Helium; Join the answers uses Flash
  const makeScouts = (count: number) => readTasks(Array.from({ length: count }, (_, i) => ({
    n: i + 1, role: "scout", title: `Trace caller group ${i + 1}`, brief: `Find callers for group ${i + 1} in src/group-${i + 1}.ts`, files: [], after: [],
  })), p)

  const twoScouts = makeScouts(2).map(t => route(p, t))
  const fourScouts = makeScouts(4).map(t => route(p, t))
  const joinChoice = route(p, joinScout)
  console.log(JSON.stringify({
    case: "equal-2+2",
    twoScouts: twoScouts.map(r => r.model),
    fourScouts: fourScouts.map(r => r.model),
    joinScout: joinChoice.model,
  }))
  assert.deepEqual(twoScouts.map(r => r.model), [m.flash, m.flash], "2 concurrent scouts must both use Flash when 2 Flash slots exist")
  assert.deepEqual(fourScouts.map(r => r.model), [m.flash, m.flash, m.helium, m.helium], "4 concurrent scouts fill 2 Flash slots then overflow to 2 Helium slots")
  assert.equal(joinChoice.model, m.flash, "Join the answers scout must run on Flash when available")

  // 3. Asymmetric 1+3 capacity: all 4 scouts launch concurrently in 1 wave without Flash slot starvation
  setSlots(4.6, 5.8)
  assert.equal(agentsFitOn(get("server", "flash-host")!), 1)
  assert.equal(agentsFitOn(get("server", "helium-host")!), 3)
  started.length = 0
  const waveTasks = makeScouts(4).map(part => save("task", { ...part, id: `scout-${part.n}`, quest: q.id, state: "waiting", tries: 0 }))
  const launched = await Promise.all(waveTasks.map(async t => {
    const chosen = dispatchTask(p, t, q)
    assert("model" in chosen, JSON.stringify(chosen))
    return agent(p, "party", q.id, { task: t, title: t.title, model: chosen.model, fields: chosenFields(chosen), n: t.n,
      branch: t.id, base: "origin/main", message: () => t.brief })
  }))
  const waitCount = launched.filter(r => "wait" in r).length
  const launchedModels = launched.flatMap(r => "wait" in r ? [] : [r.model])
  const asymJoin = route(p, joinScout)
  console.log(JSON.stringify({
    case: "asym-1+3",
    waitCount,
    launchedModels,
    servers: started.map(x => ({ title: x.title, server: x.server, model: x.model })),
    joinScout: asymJoin.model,
  }))
  assert.equal(waitCount, 0, "all 4 concurrent scouts must launch in 1 wave on 1 Flash + 3 Helium slots")
  assert.deepEqual(launchedModels, [m.flash, m.helium, m.helium, m.helium])
  assert.equal(asymJoin.model, m.flash, "Wave-2 Join the answers scout runs on Flash")

  // Deduplicated final report output via reportOf()
  const doneScouts: Task[] = [
    ...waveTasks.map((t, i) => ({ ...t, state: "done" as const, summary: `Finding ${i + 1}`, run: { server: "flash-host", model: launchedModels[i]!, thread: `t-${i}`, link: "", started: now } })),
    { ...joinScout, id: "scout-5", tries: 1, quest: q.id, n: 5, after: [1, 2, 3, 4], state: "done" as const, summary: "Combined answer.", result: "Combined.", run: { server: "flash-host", model: m.flash, thread: "t-5", link: "", started: now } },
  ]
  const report = reportOf(doneScouts)
  assert.equal(report?.text, "Combined answer.")
  assert.equal(report?.parts?.length, 4, "each scout report appears exactly once in parts")

  // 4. Builder proportional spread remains unchanged (1 Flash + 3 Helium -> 2 Flash, 6 Helium across 8 builders)
  const builders = readTasks(Array.from({ length: 8 }, (_, i) => ({
    n: i + 1, role: "builder", title: `Edit label ${i}`, brief: "Update the short duration label", files: [`src/label-${i}.ts`], after: [],
  })), p).map(t => route(p, t))
  assert.equal(builders.filter(r => r.model === m.flash).length, 2)
  assert.equal(builders.filter(r => r.model === m.helium).length, 6)

  // 5. Failure handling, allowed providers, pins, trivial requests, media/voice guards
  setSlots(5.2, 5.2)
  const s1 = makeScouts(2)[0]!
  spent(m.flash, "429")
  assert.equal(route(p, s1).model, m.helium, "Flash 429 falls back to Helium")
  clearLimits()
  overloaded(m.flash)
  assert.equal(route(p, s1).model, m.helium, "Flash overload falls back to Helium")
  clearCapacity()
  quotaSource.read = () => ({ at: now, accounts: [{ key: "k", provider: "antigravity", now: { left: 0.5, hours: 1, reset: now + 3_600_000 } }] })
  forgetAdaptive()
  assert.equal(route(p, s1).model, m.flash, "Helium out of quota keeps Flash")
  quotaSource.read = () => ({ accounts: [] })
  forgetAdaptive()

  // Allowed providers & pins
  assert.equal(route({ ...p, allowed: { party: [m.helium] } }, s1).model, m.helium, "disallowed Flash is never used")
  assert.equal(route({ ...p, allowed: { party: [OPEN_CODE_FLASH] } }, s1).model, m.astra, "direct/API Flash is never swapped to proxy Flash")
  assert.equal(route(p, s1, { ...q, own: { party: m.astra } }).model, m.astra, "explicit quest pin wins")
  assert.equal(route({ ...p, partyOrder: "configured" }, s1).model, m.astra, "configured party order wins")
  assert.equal(route({ ...p, fallback: "ask" }, s1).model, m.astra, "ask fallback in non-Ichor/Bryta workspace wins")
  const r2 = readTasks([{ ...s1, rule: "R2" }], p)[0]!
  assert.equal(route(p, r2).model, m.helium, "explicit Teach card wins")
  assert.equal(route(p, s1, { ...q, media: ["photo"] }).model, m.astra, "media quest never routes scout to Flash")
  assert.equal(route({ ...p, voiceDelivery: { [m.flash]: "audio" } }, s1).model, m.helium, "audio-mode route skips Flash")
  assert.equal(route(p, { n: 1, role: "builder", title: "Fix typo", brief: "Fix a typo", files: ["src/label.ts"] }, { ...q, small: true }).model, m.flash, "small quest stays on everyday card without extra scouts")

  console.log("PASS: concurrent Flash scout discovery, Join the answers, fallback, pins, providers, and report deduplication.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
