import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Quest, Task } from "../../src/types.ts"
import { need, root } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import { deployDir, gitCmd, passCheck, quests, scenario, type ScenarioContext } from "../trial-kit.ts"
import { lookPlan, noCodeWork, scoutSays, scoutTask } from "../trial-help.ts"

const builder = { n: 2, title: "Write result", brief: "Write result.txt", role: "builder", files: ["result.txt"], after: [], done_means: "The file exists.", proof: [{ run: "test -f result.txt" }] }
const build = (t: Turn) => {
  t.write("result.txt", "built\n")
  t.ship("Write result")
  return json({ done: true, summary: "Wrote result.txt" })
}
const writing = { builder: build, repair: build, tester: build, check: passCheck, judge: json({ passed: true, evidence: ["result.txt exists"], problems: [] }) }
const forbidden = lookPlan(scoutTask(1, "another look"), builder)
const original = "First scout's full report."
const second = "Replacement scout's full report."

// Stop before ticking the new plan. waitFor ticks once before it checks its predicate.
async function beforeReplacement(c: ScenarioContext, id: string) {
  for (const end = Date.now() + 180_000; Date.now() < end;) {
    const q = c.store.get("quest", id)!
    if (q.state === "planning" && q.replanned) return
    need(q.state !== "stuck", q.why ?? "Stopped before replanning")
    quests.tick()
    await Bun.sleep(40)
  }
  throw new Error("No replacement requested after the second failure")
}

// Keep the parent's agent server responsive. Read the child's SQLite writes, never the parent's cached quest.
async function restart(ids: string[], replanning = false) {
  const script = join(root, "resume-review.ts")
  const source = (name: string) => JSON.stringify(join(deployDir, "../src", name + ".ts"))
  writeFileSync(script, `import * as store from ${source("store")}
import * as quests from ${source("quests")}
import { slowHelp, stuckHelp } from ${source("stuck")}
slowHelp.on = stuckHelp.on = false
const ids = ${JSON.stringify(ids)}
for (const end = Date.now() + 180_000; Date.now() < end;) {
  for (const s of store.all("server")) store.show("server", { ...s, load: { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 } })
  const current = ids.map(id => store.get("quest", id))
  if (current.some(q => !q)) throw new Error("Missing saved quest")
  if (${replanning} && current.some(q => quests.tasksOf(q).some(t => t.role !== "scout"))) process.exit(0)
  if (current.some(q => q.state === "delivered" || q.judge || q.pushed) || current.every(q => q.state === "stuck")) process.exit(0)
  quests.tick()
  await Bun.sleep(40)
}
throw new Error("Restart stalled: " + JSON.stringify(ids.map(id => store.get("quest", id))))
`)
  const proc = Bun.spawn([process.execPath, script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  need(code === 0, `Restart failed: ${err || out}`)
  const db = new Database(join(process.env.ICHOR_HOME!, "ichor.db"), { readonly: true })
  try {
    const rows = (kind: string) => db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = ?").all(kind).map(row => JSON.parse(row.json))
    const saved: Quest[] = rows("quest"), tasks: Task[] = rows("task")
    return ids.map(id => ({ q: saved.find(q => q.id === id)!, tasks: tasks.filter(t => t.quest === id) }))
  } finally { db.close() }
}

function untouched(c: ScenarioContext, q: Quest) {
  noCodeWork(c)
  need(!c.turns.some(t => /\[(ANGEL|REPAIR|TESTER|HELPER)/.test(t.title)), c.turns.map(t => t.title).join(", "))
  need(!q.pushed && !q.judge && !q.events?.some(e => e.what === "pushing"), "A review reached the Angel or publishing")
}

async function replace(c: ScenarioContext, ask: boolean, correct: boolean) {
  const p = c.project({ push: "alone" }), before = c.mainCommit(p)
  let plans = 0, offered = 0, failures = 0, joined = ""
  c.agent(byRole({
    ...writing,
    leader: () => {
      if (++plans === 1) return ask
        ? json({ summary: "Look first.", hard: 1, ask: true, tasks: [scoutTask(1, "first")] })
        : lookPlan(scoutTask(1, "first"), scoutTask(2, "fails"))
      if (correct && offered) return lookPlan(scoutTask(4, "corrected"))
      offered++
      return forbidden
    },
    scout: t => {
      if (t.title.includes("fails")) { failures++; return json({ done: false, summary: "Could not look." }) }
      if (t.title.includes("Join")) { joined = t.message; return scoutSays("Together.", "Both reports joined.") }
      return t.title.includes("first") ? scoutSays("First.", original) : scoutSays("Second.", second)
    },
  }))
  const q = c.post(p, { title: "Read the project", goal: "Report what you find." })
  if (ask) {
    const asking = await c.waitFor(q.id, x => x.state === "asking")
    need(c.tasks(q.id).length === 1, "Expected the proposed scout")
    c.act(asking, "change", "Look at the readme too.")
    const changed = c.store.get("quest", q.id)!
    need(changed.state === "planning" && changed.words?.at(-1) === "Look at the readme too." && !c.tasks(q.id).length, "Added words must clear the unfinished plan")
  } else {
    await beforeReplacement(c, q.id)
    need(failures === 2 && c.tasks(q.id).some(t => t.n === 1 && t.state === "done" && t.summary === original), "Expected one full report alongside two failures")
  }
  const { q: final, tasks } = (await restart([q.id], true))[0]!
  need(offered > 0, "No builder replacement was offered")
  need(tasks.every(t => t.role === "scout"), `Accepted a writing replacement after ${ask ? "added words" : "two scout failures"}: ${tasks.map(t => t.role).join(", ")}`)
  const rejected = final.events?.filter(e => e.what === "lost" && /review needs scouts only/i.test(e.why ?? ""))
  need(rejected?.length === offered, `Rejected ${rejected?.length} of ${offered} writing plans: ${final.why}`)
  untouched(c, final)
  need(final.reviewOnly && !final.commit && c.mainCommit(p) === before, "Reloaded review must leave main alone")
  if (!ask) need(tasks.some(t => t.n === 1 && t.state === "done" && t.summary === original), "Lost or renumbered the completed report")
  if (!correct) {
    need(offered === 3 && final.state === "stuck" && !final.report, `Expected a bounded stop: ${final.state} ${final.why}`)
    need(ask ? !tasks.length : tasks.some(t => t.n === 2 && t.state === "stuck"), "Invalid plan replaced unfinished tasks")
  } else {
    need(final.state === "delivered" && final.report?.text === "Both reports joined.", `Missing joined report: ${final.why}`)
    need(final.report.parts?.map(part => part.text).join("|") === [original, second].join("|") && joined.includes(original) && joined.includes(second), "The joining scout needs both full reports")
  }
}

await scenario("review stays read-only after a scout fails twice and a builder is offered across restart", async c => {
  await replace(c, false, false)
})

await scenario("review stays read-only after added words clear the asking plan across restart", async c => {
  await replace(c, true, false)
})

await scenario("review stays read-only and joins the corrected scout report after restart", async c => {
  await replace(c, false, true)
})

await scenario("review stays read-only with inconsistent restored work, missing reports and automatic landing", async c => {
  const p = c.project({ push: "alone" }), before = c.mainCommit(p)
  c.agent(byRole({ ...writing, scout: scoutSays("Unexpected.", "Unexpected report.") }))
  const dir = join(root, "unsafe")
  gitCmd(["clone", "-q", p.url, dir])
  writeFileSync(join(dir, "unsafe.txt"), "must not land\n")
  gitCmd(["add", "unsafe.txt"], dir)
  gitCmd(["commit", "-qm", "Candidate"], dir)
  const commit = gitCmd(["rev-parse", "HEAD"], dir).trim()
  const ids = (["working", "working", "judging", "pushing", "paused"] as const).map((state, i) => {
    const n = i + 1, id = c.store.newId()
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q" + n], dir)
    c.store.save("quest", { id, n, project: p.id, state, reviewOnly: true, title: "Review", goal: "Look", round: 1, at: Date.now(), ready: Date.now(), ...((i === 2 || i === 3) && { commit }) })
    c.store.save("task", { ...scoutTask(1, "read"), id: id + "-1", quest: id, role: i === 0 ? "repair" : i === 4 ? "builder" : "scout", state: i === 0 ? "waiting" : i === 4 ? "running" : "done", tries: 0, summary: i >= 2 ? original : "" })
    return id
  })
  for (const { q } of await restart(ids)) {
    untouched(c, q)
    need(q.state === "stuck" && !q.report && /review|scout/i.test(q.why ?? ""), `Unsafe restored state: ${q.n} ${q.state} ${q.why}`)
  }
  need(c.mainCommit(p) === before, "The restored review reached main")
})

await scenario("review stays read-only rule lets an ordinary mixed plan build and deliver", async c => {
  const p = c.project({ push: "alone" }), before = c.mainCommit(p)
  c.agent(byRole({ ...writing, leader: forbidden, scout: scoutSays("Read.", original) }))
  const q = c.post(p, { title: "Read and write", goal: "Write result.txt" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
  need(done.state === "delivered" && done.pushed && !done.report && c.mainCommit(p) !== before && c.mainFile(p, "result.txt") === "built\n", `Mixed plan stopped: ${done.why}`)
  need(c.turns.some(t => t.title.includes("[BUILDER]")) && c.turns.some(t => /\[(ANGEL|JUDGE)/.test(t.title)), "Expected a builder and the Angel")
})

await scenario("review stays read-only when an older asking plan loses its tasks and is retried", async c => {
  const p = c.project({ push: "alone" }), before = c.mainCommit(p)
  const q = c.post(p, { title: "Older review", goal: "Read the project." })
  c.store.save("quest", { ...q, state: "asking", plan: { summary: "Look.", tests: [], risks: [], assumed: [] } })
  c.store.save("task", { ...scoutTask(1, "read"), role: "scout", id: q.id + "-1", quest: q.id, state: "waiting", tries: 0 })
  c.act(q, "change", "Check the title too.")
  const roles = [undefined, "tester", "repair", "unknown"]
  let offers = 0
  c.agent(byRole({
    ...writing,
    leader: () => ++offers <= roles.length ? lookPlan({ ...builder, role: roles[offers - 1] }) : lookPlan(scoutTask(1, "read again")),
    scout: scoutSays("Read.", original),
  }))
  const stopped = await c.waitFor(q.id, x => x.state === "stuck" || x.state === "working")
  need(stopped.state === "stuck" && !c.tasks(q.id).length, "A missing or writing role replaced the older review")
  c.act(stopped, "again")
  const done = await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
  untouched(c, done)
  need(offers === 5 && done.report?.text === original && c.mainCommit(p) === before, "The retry must reject unknown roles and accept the scout")
})

await scenario("review stays read-only rule keeps a mixed decision through a later scout-only plan", async c => {
  const p = c.project({ push: "alone" })
  const ask = (...tasks: object[]) => json({ summary: "Check the plan.", hard: 1, ask: true, tasks })
  c.agent(byRole({
    ...writing,
    leader: [ask(scoutTask(1, "read"), builder), ask(scoutTask(1, "read")), forbidden],
    scout: scoutSays("Read.", original),
  }))
  const q = c.post(p, { title: "Read and write", goal: "Write result.txt" })
  for (const text of ["Review the title first.", "Include the result."]) {
    const asking = await c.waitFor(q.id, x => x.state === "asking" || x.state === "stuck")
    need(asking.state === "asking", asking.why ?? "Missing plan")
    c.act(asking, "change", text)
  }
  const done = await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
  need(done.state === "delivered" && done.pushed && !done.report && c.mainFile(p, "result.txt") === "built\n", "A later scout-only plan cannot turn a mixed quest into a review")
})
