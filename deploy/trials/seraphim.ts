/** An Angel that leads: Seraphim check side by side, a fault is repaired in the same review, and one verdict is given for the exact version. */
import type { Kept } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { flashBeta } from "../trial-flash-beta.ts"
import { need } from "../trial-root.ts"
import { byRole, json, type Agent, type Turn } from "../trial-t3.ts"
import { defaultModels, deleteFakeThread, finishFakeThread, freshLoad, makeBareRepo, scenario, type ScenarioContext, setPause, world } from "../trial-kit.ts"

const { seraphLimit } = await import("../../src/engine/seraphim.ts")
const { CHECKS_MOST } = await import("../../src/engine/seraph-plan.ts")
/** One wish. What it touches puts five different things at risk. */
const files = { "src/auth/login.ts": 12, "src/store.ts": 12, "src/engine/queue.ts": 20, "src/web/card.tsx": 40, "Dockerfile": 14 }
const text = (n: number, state = "good") => Array.from({ length: n }, (_, i) => `// line ${i} ${state}`).join("\n") + "\n"
/** The same few words begin every message to a Seraph: `check S2`. */
const idOf = (t: Turn) => /(?:for check|review, for the same commit \S+ and with the same rules: check) (S\d+)/.exec(t.message)?.[1]
const isVerdict = (t: Turn) => t.message.includes("You give the one verdict for commit")
const again = (t: Turn) => t.message.includes("An earlier Angel reviewed commit")
function later(t: Turn, ms: number, answer: () => string) {
  setTimeout(() => finishFakeThread(t.thread, answer()), ms)
  return { status: "running" as const, text: "" }
}
function when(t: Turn, ready: () => unknown, answer: () => string) {
  const look = setInterval(() => { if (ready()) { clearInterval(look); finishFakeThread(t.thread, answer()) } }, 100)
  return { status: "running" as const, text: "" }
}
/** Reads the files of its check in the version that it was given. */
function checked(t: Turn, over: object = {}) {
  const bad = t.git("grep", "-l", "line 0", "HEAD", "--", ...Object.keys(files)).trim().split("\n").filter(Boolean).map(x => x.slice(5)).filter(f => t.message.includes(f) && t.git("show", `HEAD:${f}`).includes("bad"))
  return json({ passed: !bad.length, evidence: ["Read the files of this check."], asked: [], findings: bad.map(f => ({ stops: "must", text: `${f}: every line says bad`, was: 0 })),
    tried: [{ did: "git show HEAD of each file", saw: bad.length ? `${bad.join(", ")} says bad` : "every line says good" }], unsure: [], ...over })
}
const part = (over: object = {}) => json({ passed: true, evidence: ["The five files work together."], asked: [{ of: 1, there: true, saw: "All five files are there and say good." }], findings: [], gone: [], ...over })
function verdict(t: Turn, over: object = {}, saw = "Looked at it again: every line says good.") {
  const commit = /one verdict for commit ([0-9a-f]+)/.exec(t.message)![1]!, ids = [...t.message.matchAll(/^(S\d+) .*$/gm)]
  return part({ commit, checks: ids.map(m => ({ id: m[1], holds: true, saw: /NOT CHECKED|UNSURE/.test(m[0]) ? saw : "" })), gone: [1, 2, 3, 4], ...over })
}

type Seen = { t: Turn; at: number }
async function quest(c: ScenarioContext, x: { judge: Agent; bad?: string[]; repair?: Agent; most?: number; model?: string; /** Memory of beta in GB: all of it, and what is free. */ home?: [number, number] }) {
  setPause(150, 40)
  seraphLimit.most = x.most ?? CHECKS_MOST
  const p = c.project({ models: { ...defaultModels, judge: x.model ?? FLASH_ANGEL } })
  // A home with room for many, so that the queue and not the machine is what is tried.
  if (!x.model) {
    const own = freshLoad(), [totalGb, freeGb] = x.home ?? [64, 60]
    world.customLoadOf = id => ({ ...own, at: Date.now(), ...(id === "beta-gods" && { totalGb, freeGb }) })
    await flashBeta(p.id)
    c.store.save("server", { ...c.store.get("server", "beta-gods")!, load: freshLoad("beta-gods") })
  }
  const turns: Seen[] = []
  const names = Object.keys(files) as (keyof typeof files)[]
  c.agent(byRole({
    leader: json({ summary: "Change five files.", tasks: [{ n: 1, title: "Write all", role: "builder", brief: "Write the files", files: names, after: [] }] }),
    builder: t => { for (const f of names) t.write(f, text(files[f], x.bad?.includes(f) ? "bad" : "good")); t.ship("Write all"); return json({ done: true, summary: "Written." }) },
    ...(x.repair && { repair: x.repair }),
    judge: t => { turns.push({ t, at: Date.now() }); return x.judge(t) },
  }))
  const q = c.post(p, { title: "Five files", goal: "All five files say good." })
  const end = async (ms = 90_000) => await c.waitFor(q.id, v => v.state === "delivered" || v.state === "stuck", ms) as Kept
  return { p, q, turns, end, threads: () => new Set(turns.map(s => s.t.thread)).size }
}
const fine = (d: Kept) => need(d.state === "delivered" && d.passed && d.review?.over, `Not delivered: ${d.state} round ${d.round} ${d.why}`)

await scenario("Seraphim check one risky wish side by side and the Angel gives one verdict for the exact version", async c => {
  let most = 0, busy = 0
  const x = await quest(c, { judge: t => {
    if (isVerdict(t)) { need(!busy, "The verdict was asked while a check ran"); return verdict(t) }
    if (!idOf(t)) return part()
    most = Math.max(most, ++busy)
    return later(t, 5_000, () => { busy--; return checked(t) })
  } })
  const d = await x.end()
  fine(d)
  const verdicts = x.turns.filter(s => isVerdict(s.t)), lead = x.turns.find(s => !idOf(s.t))!
  need(most >= 4, `At most ${most} checked at the same time`)
  need(verdicts.length === 1 && verdicts[0]!.t.thread === lead.t.thread && d.judge?.thread === lead.t.thread, "The one verdict did not come from the Angel that led")
  need(verdicts[0]!.t.message.includes(d.passed!) && d.review!.commit === d.passed && d.round === 1, "The verdict was not for the version that passed")
  need(d.evidence?.filter(e => /^Check S\d, /.test(e)).length === 5 && d.evidence.some(e => e.includes("access and secrets") && e.includes("every line says good")), `The evidence of a check is missing: ${d.evidence?.join(" | ")}`)
})

await scenario("Seraphim faults are repaired while the others look and a fresh Angel signs for the repair", async c => {
  let repairing = 0, late = false
  const x = await quest(c, {
    bad: ["src/store.ts", "src/web/card.tsx"],
    repair: t => {
      repairing++
      const f = Object.keys(files).find(n => t.message.includes(`${n}: every line says bad`)) as keyof typeof files
      // The first one is done only when the second, for what came in later, works beside it.
      return when(t, () => repairing > 1, () => { t.write(f, text(files[f])); t.ship(`Repair ${f}`); return json({ done: true, summary: `Repaired ${f}.` }) })
    },
    judge: t => {
      if (isVerdict(t)) return verdict(t)
      if (again(t)) return idOf(t) ? checked(t) : part({ gone: [1, 2] })
      if (!idOf(t)) return { status: "running", text: "" }
      if (t.message.includes("src/web/card.tsx")) return when(t, () => repairing, () => { late = true; return checked(t) })
      return checked(t)
    },
  })
  const d = await x.end()
  fine(d)
  const old = new Set(x.turns.filter(s => !again(s.t) && !isVerdict(s.t)).map(s => s.t.thread))
  need(late && d.round === 2 && repairing === 2, `The repair waited, or a fault got no worker: ${repairing} in round ${d.round}`)
  need(d.judge && !old.has(d.judge.thread), "Who saw the old version signed for the new one")
  need(d.findings?.every(f => !f.open) && ["src/store.ts", "src/web/card.tsx"].every(f => c.mainFile(x.p, f)!.includes("good")), "A fault was delivered")
})

await scenario("Seraphim that vanish are replaced once and the Angel looks at what nobody could check", async c => {
  const tries: Record<string, number> = {}
  const x = await quest(c, { judge: t => {
    if (isVerdict(t)) return verdict(t)
    const id = idOf(t)
    if (!id) return part()
    tries[id] = (tries[id] ?? 0) + 1
    if (id === "S1" && tries[id] === 1) { setTimeout(() => deleteFakeThread(t.thread), 300); return { status: "running", text: "" } }
    if (id === "S2") return "I looked at it and it is fine."
    if (id === "S3") return checked(t, { unsure: ["I had no second account to try."] })
    return checked(t)
  } })
  const d = await x.end()
  fine(d)
  const v = x.turns.filter(s => isVerdict(s.t)).at(-1)!.t.message
  need(d.review!.checks.find(k => k.id === "S1")!.state === "done" && d.review!.checks.find(k => k.id === "S1")!.past?.length === 1, "A vanished Seraph was not replaced")
  need(/^S2 .*NOT CHECKED/m.test(v) && /^S3 .*UNSURE, settle it yourself: I had no second account/m.test(v) && d.round === 1, `The Angel was not told what is open:\n${v.slice(0, 1_500)}`)
  need(d.evidence?.some(e => /^Check S2, .*looked at by the Angel itself/.test(e)), "It is not said who looked")
})

await scenario("Seraphim evidence cannot be waved through by a careless verdict", async c => {
  let asked = 0
  const x = await quest(c, { judge: t => {
    // Its correction in the same thread says what is missing, and is ignored as well.
    if (isVerdict(t)) { asked++; return asked === 1 ? verdict(t, { checks: [] }) : verdict(t) }
    if (t.message.includes("Leave none out")) return part({ commit: "0".repeat(40), checks: [] })
    return idOf(t) ? checked(t) : part()
  } })
  const d = await x.end()
  fine(d)
  const leads = new Set(x.turns.filter(s => !idOf(s.t)).map(s => s.t.thread))
  need(asked === 2 && leads.size === 2 && d.judge?.thread === [...leads][1], `An incomplete verdict passed: ${asked} asked, ${leads.size} Angels`)
  need(x.turns.filter(s => idOf(s.t)).length === 5, "The checks were done again though only the verdict was missing")
})

await scenario("Seraphim with only two places work the whole queue off in warm threads", async c => {
  const x = await quest(c, { home: [10, 9.8], judge: t => isVerdict(t) ? verdict(t) : idOf(t) ? later(t, 1_000, () => checked(t)) : later(t, 12_000, () => part()) })
  const d = await x.end()
  fine(d)
  const seraphs = x.turns.filter(s => idOf(s.t))
  need(new Set(seraphs.map(s => idOf(s.t))).size === 5 && d.review!.checks.every(k => k.state === "done"), `Not every check was done: ${d.review!.checks.map(k => k.state)}`)
  need(new Set(seraphs.map(s => s.t.thread)).size < 5, "No Seraph took a second check")
})

await scenario("Seraphim are found again after a restart and never started twice", async c => {
  let forgot = ""
  const x = await quest(c, { judge: t => isVerdict(t) ? verdict(t) : idOf(t) ? later(t, 6_000, () => checked(t)) : part() })
  // Ichor stops after the thread began and before its name was saved.
  await c.waitUntil("a Seraph begins", () => {
    const q = c.store.get("quest", x.q.id) as Kept, k = q.review?.checks.find(y => y.id === "S1" && y.run)
    if (!k) return
    forgot = k.run!.thread
    c.store.save("quest", { ...q, review: { ...q.review!, checks: q.review!.checks.map(y => y.id === "S1" ? { ...y, state: "waiting", run: undefined, launch: 1 } : y) } } as Kept)
    return true
  })
  const d = await x.end()
  fine(d)
  need(d.review!.checks.find(k => k.id === "S1")!.run!.thread === forgot && x.turns.filter(s => idOf(s.t) === "S1").length === 1, "A second Seraph was paid for the same check")
})

await scenario("Seraphim leave the last place free and the Angel then checks all by itself", async c => {
  const x = await quest(c, {
    // Beta keeps 0.85 GB for itself and needs 2.25 GB for each agent: here one fits and no second one.
    home: [5, 4], judge: t => isVerdict(t) ? verdict(t) : part(),
  })
  const d = await x.end()
  fine(d)
  const v = x.turns.find(s => isVerdict(s.t))!.t.message
  need(x.threads() === 1 && x.turns.every(s => !idOf(s.t)), "A Seraph took the last place")
  need((v.match(/NOT CHECKED \(No Seraph was free/g) ?? []).length === 5 && d.evidence!.filter(e => e.includes("looked at by the Angel itself")).length === 5, "What nobody checked was not given to the Angel")
})

await scenario("Seraphim work for an Angel other than Flash", async c => {
  const x = await quest(c, { model: defaultModels.judge, judge: t => isVerdict(t) ? verdict(t) : idOf(t) ? checked(t) : part() })
  const d = await x.end()
  fine(d)
  need(x.turns.filter(s => idOf(s.t)).length === 5 && x.turns.every(s => s.t.model === defaultModels.judge) && x.turns.filter(s => isVerdict(s.t)).length === 1, "The review was not shared")
})

await scenario("Seraphim read each repository on its own and a fault goes back to the right one", async c => {
  setPause(150, 40)
  seraphLimit.most = CHECKS_MOST
  const api = makeBareRepo({ "README.md": "# api\n" })
  const p = c.project({ models: { ...defaultModels, judge: defaultModels.judge }, repos: [{ id: "api", name: "api", url: api, branch: "main" }] })
  let repaired = "", reads = 0
  /** Reads the second repository with the command that the Angel was given. */
  const read = (t: Turn) => {
    const m = /git -C (\S+--api) diff \S+?\.\.\.([0-9a-f]{40})/.exec(t.message)
    need(m, "No way to the second repository was given")
    const r = Bun.spawnSync(["git", "-C", m[1]!.replace("~", process.env.HOME!), "show", `${m[2]}:api.txt`])
    return r.stdout.toString().trim()
  }
  c.agent(byRole({
    leader: json({ summary: "Both sides.", tasks: [
      { n: 1, title: "Web side", role: "builder", brief: "Write web.txt", files: ["web.txt"], after: [] },
      { n: 2, repo: "api", title: "Api side", role: "builder", brief: "Write api.txt", files: ["api.txt"], after: [] },
    ] }),
    builder: t => { const f = t.title.includes("Api") ? "api.txt" : "web.txt"; t.write(f, f === "api.txt" ? "bad\n" : "good\n"); t.ship(`Write ${f}`); return json({ done: true, summary: `Wrote ${f}.` }) },
    repair: t => { repaired = t.git("remote", "get-url", "origin").trim(); t.write("api.txt", "good\n"); t.ship("Repair api"); return json({ done: true, summary: "Repaired." }) },
    judge: t => {
      if (isVerdict(t)) return verdict(t)
      if (!idOf(t)) return part()
      reads++
      const now = read(t), good = now === "good"
      return json({ passed: good, evidence: [], asked: [{ of: 1, there: good, saw: `api.txt says ${now} in the second repository.` }], tried: [{ did: "git show api.txt", saw: `It says ${now}.` }], unsure: [],
        findings: good ? [] : [{ stops: "must", text: "[api] api.txt says bad", was: 0 }] })
    },
  }))
  const q = c.post(p, { title: "Two repositories", goal: "Both files say good." })
  const d = await c.waitFor(q.id, v => v.state === "delivered" || v.state === "stuck", 90_000) as Kept
  fine(d)
  need(reads === 2 && d.round === 2 && d.review!.checks.some(k => k.repo === "api"), `The second repository had no reader of its own in each round: ${reads}, round ${d.round}`)
  need(repaired === api && c.mainFile({ ...p, url: api }, "api.txt") === "good\n" && c.mainFile(p, "web.txt") === "good\n", `The fault went to ${repaired}`)
})

/** The time of an agent is made up: six seconds for the whole and for each risk. It measures how the engine lays work side by side, not a model. */
async function benchmark(c: ScenarioContext, most: number) {
  const each = 6_000
  const x = await quest(c, { most, judge: t => isVerdict(t) ? later(t, 1_500, () => verdict(t)) : idOf(t) ? later(t, each, () => checked(t)) : later(t, most ? each : each * 6, () => part()) })
  const d = await x.end(120_000)
  need(d.state === "delivered" && d.passed && (d.review?.checks.length ?? 0) === (most ? 5 : 0), `Not delivered: ${d.why}`)
  console.log("SERAPHIM", JSON.stringify({ checks: d.review?.checks.length ?? 0, threads: x.threads(), turns: x.turns.length, reviewMs: d.events!.findLast(e => e.what === "passed")!.at - x.turns[0]!.at }))
}
await scenario("Seraphim benchmark with one Angel alone", c => benchmark(c, 0))
await scenario("Seraphim benchmark with five checks", c => benchmark(c, CHECKS_MOST))
