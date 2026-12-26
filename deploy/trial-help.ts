/** Helpers that several scenarios share. */
import type { Project } from "../src/types.ts"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "./trial-root.ts"
import { type Trial, t3Home, gitCmd, store, cleanupMod, god, prompts, quests, setPause, going, leaders, mediaMod, models, serversMod, provenMod, provingMod, t3, historyMod, statusMod, careMod, suggestMod, sharedMod, homeMod, elasticMod, stuckMod, searchMod, schedulesMod, threadsMod, habitsMod, whenMod, trying, setHomeUrl, refuseSettle, readFakeThread, seedProject, seedThread, finishFakeThread, makeBareRepo, type ScenarioContext, rig, scenario, passCheck, deployDir } from "./trial-kit.ts"
import { type Turn, type Agent, json, seq, byRole } from "./trial-t3.ts"

// Independent features all update the same infrastructure file.
export function sharedInfrastructure(c: ScenarioContext, p: Project) {
  const last = Math.max(0, ...c.store.all("quest").map(q => q.n))
  for (const n of [last + 1, last + 2, last + 3, last + 4]) c.store.save("quest", {
    id: c.store.newId(), n, project: p.id, title: `Earlier edit ${n}`, goal: "Earlier edit", files: ["shared.txt", `feature-${n}.txt`],
    state: "delivered", round: 1, at: n, ended: n, closed: true, cleaned: true,
  })
}

/** A project with a live page that always runs what main has, quests that each write a file, and a page that breaks when a bad file is there. */
export const livePage = (c: Parameters<Parameters<typeof scenario>[1]>[0], own: boolean, page: { what: "page" | "signin" | "board"; saw: string }) => {
  quests.liveTiming.pollMs = 20
  const p = c.project({ push: "alone", live: "https://app.example.com/health" })
  c.probe.running = async () => ({ commit: c.mainCommit(p) })
  const broken = () => { try { return !!c.mainFile(p, "bad.txt")?.includes("broken") } catch { return false } }
  let looks = 0
  Object.assign(trying, { own: () => own, page: async () => { looks++; return { at: Date.now(), how: "browser" as const, checks: [{ what: page.what, ok: !broken(), saw: broken() ? page.saw : "All is well." }] } } })
  let mended = 0
  const builds: Agent = t => {
    if (t.title.includes("Repair")) { mended++; t.write("bad.txt", "mended\n") }
    else { const name = /(\w+)\.txt/.exec(t.title)![0]; t.write(name, name === "bad.txt" ? "broken\n" : "fine\n") }
    t.write(`notes/${t.thread}.txt`, "work\n"); t.ship("Work")
    return json({ done: true, summary: "Written", checks: [{ what: "read it", passed: true, saw: "ok" }] })
  }
  c.agent(byRole({
    leader: t => { const name = t.title.includes("bad") ? "bad.txt" : t.title.includes("other") ? "other.txt" : "good.txt"; return json({ summary: `Write ${name}`, hard: 1, tasks: [{ n: 1, title: `Write ${name}`, brief: `Write ${name}`, role: "builder", done_means: `${name} is there`, files: [name], after: [] }], tests: [`${name} is there`], ask: false }) },
    builder: builds, repair: builds,
    check: passCheck,
    judge: json({ passed: true, evidence: ["it is there"], problems: [] }),
  }))
  return { p, looks: () => looks, mended: () => mended, said: (w: string) => c.store.all("message").some(m => m.project === p.id && m.from === "god" && m.text.includes(w)) }
}

/** A project with a live page that always runs what main has, and quests that each do the one write that their title names. */
export const undoPage = (c: Parameters<Parameters<typeof scenario>[1]>[0], writes: Record<string, (t: Turn) => void>, seedFiles?: Record<string, string>) => {
  quests.liveTiming.pollMs = 20
  const p = c.project({ push: "alone", live: "https://app.example.com/health" }, seedFiles)
  c.probe.running = async () => ({ commit: c.mainCommit(p) })
  const keyOf = (title: string) => Object.keys(writes).find(k => title.includes(k))!
  const builds: Agent = t => {
    if (t.title.includes("Repair")) t.write("mended.txt", "mended\n")
    else writes[keyOf(t.title)]!(t)
    t.ship("Work")
    return json({ done: true, summary: "Written", checks: [{ what: "read it", passed: true, saw: "ok" }] })
  }
  c.agent(byRole({
    leader: t => { const k = keyOf(t.title); return json({ summary: `Do ${k}`, hard: 1, tasks: [{ n: 1, title: `Do ${k}`, brief: `Do ${k}`, role: "builder", done_means: "it is there", files: [`${k}.txt`], after: [] }], tests: ["it is there"], ask: false }) },
    builder: builds, repair: builds,
    check: passCheck,
    judge: json({ passed: true, evidence: ["it is there"], problems: [] }),
  }))
  const quest = (id: string) => c.store.get("quest", id)!
  return {
    p, quest,
    deliver: async (key: string) => { const q = c.post(p, { title: `Change ${key}`, goal: `${key} is there` }); return c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned) },
    /** Takes it back up to the question. */
    ask: async (id: string) => { c.act(quest(id), "back"); return c.waitFor(id, x => x.undo?.state === "asks") },
    has: (file: string) => { try { c.mainFile(p, file); return true } catch { return false } },
    said: (w: string) => c.store.all("message").some(m => m.project === p.id && m.from === "god" && m.text.includes(w)),
    /** Lets the engine run for a moment, to see that it does nothing. */
    rest: async () => { const end = Date.now() + 600; await c.waitUntil("a moment", () => Date.now() > end) },
  }
}
export const writes = (file: string, text: string) => (t: Turn) => t.write(file, text)
export const changes = (file: string, line: number, by: string) => (t: Turn) => t.write(file, readFileSync(join(t.worktree, file), "utf8").replace(new RegExp(`^line ${line}\\b.*$`, "m"), `line ${line} by ${by}`))
export const lookPlan = (...tasks: object[]) => json({ summary: "Only look.", hard: 1, tasks, ask: false })
export const scoutTask = (n: number, title: string, model?: string) => ({ n, title, brief: `Look at ${title}`, role: "scout", done_means: "A report.", files: ["README.md"], after: [], ...(model && { model }) })
export const scoutSays = (short: string, text: string, suggests: object[] = []) => json({ done: true, result: short, summary: text, suggests })
export const noCodeWork = (c: ScenarioContext) => need(!c.turns.some(t => /\[(JUDGE|BUILDER|CHECK)/.test(t.title)), `No Judge, builder or check may run: ${c.turns.map(t => t.title).join(", ")}`)

export const runSilentBuilder = async (c: ScenarioContext, mode: "text" | "empty") => {
  setPause(120, 40)
  const p = c.project({ push: "alone" })
  const file = mode === "text" ? "wip-text.txt" : "wip-empty.txt"
  let firstThread = "", firstTurns = 0, sawParkedFile = false, sawParkedPrompt = false
  c.agent(byRole({
    leader: json({
      summary: `Write ${file}.`,
      hard: 1,
      tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} has part 1 and part 2`, files: [file], after: [] }],
      tests: [`${file} has both parts`],
      ask: false,
    }),
    builder: t => {
      if (!firstThread) firstThread = t.thread
      if (t.thread === firstThread) {
        firstTurns++
        if (t.turn === 1) t.write(file, `part-1-${mode}\n`)
        return mode === "text" ? "Still running commands, no JSON yet..." : ""
      }
      const full = join(t.worktree, file)
      sawParkedFile = existsSync(full) && readFileSync(full, "utf8") === `part-1-${mode}\n`
      sawParkedPrompt = /unfinished work/i.test(t.message) && t.message.includes("origin/ichor/q") && t.message.includes("-parked")
      t.write(file, `${sawParkedFile ? readFileSync(full, "utf8") : ""}part-2-${mode}\n`)
      t.ship(`Finish ${file}`)
      return json({ done: true, summary: `Finished ${file}` })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: [`${file} verified`], problems: [] }),
  }))

  const q = c.post(p, { title: `Silent builder (${mode})`, goal: `${file} has both parts` })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(firstTurns === 2, `${mode}: expected exactly 1 question (2 turns on first thread), saw ${firstTurns}.`)
  need(done.events?.some(e => e.what === "again" && e.n === 1 && e.cause === "answer"), `${mode}: expected 'again' event with cause='answer'.`)
  need(sawParkedFile, `${mode}: next try must have uncommitted ${file} from the lost try.`)
  need(sawParkedPrompt, `${mode}: next try prompt must name the parked branch.`)
  need(c.mainFile(p, file) === `part-1-${mode}\npart-2-${mode}\n`, `${mode}: combined work must reach main.`)
}

export const runRestartChild = async (questId: string, scriptName: string) => {
  const childScript = `${root}/${scriptName}.ts`
  writeFileSync(childScript, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as quests from ${JSON.stringify(join(deployDir, "../src/quests.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
const pt = (quests as { pauseTiming?: { ms: number; lookMs?: number } }).pauseTiming
if (pt) { pt.ms = 120; if ("lookMs" in pt) pt.lookMs = 40 }
for (const end = Date.now() + 240_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(questId)})
  if (cur?.state === "delivered" && cur.cleaned) process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Restarted child did not deliver quest: " + JSON.stringify(store.get("quest", ${JSON.stringify(questId)})))
`)
  // Async spawn so the parent's Bun.serve agentServer stays responsive while the child runs t3 CLI.
  const proc = Bun.spawn([process.execPath, childScript], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  need(code === 0, `Restarted child (${scriptName}) failed: ${stderr || stdout}`)
}

// Each file in deploy/trials/ gets what `Trial` promises, and the parts of the engine itself.
export const kit = {
  scenario, need, json, byRole, passCheck, gitCmd, finishFakeThread, rig,
  seq, makeBareRepo, readFakeThread, refuseSettle, setHomeUrl, seedThread, seedProject, t3Home, root, store,
  cleanup: cleanupMod, god, prompts, quests, going, leaders, media: mediaMod, models, proven: provenMod, proving: provingMod, t3,
  history: historyMod, status: statusMod, care: careMod, suggest: suggestMod, shared: sharedMod, home: homeMod, elastic: elasticMod,
  stuck: stuckMod, search: searchMod, schedules: schedulesMod, threads: threadsMod, habits: habitsMod, when: whenMod, servers: serversMod,
} satisfies Trial & Record<string, unknown>
