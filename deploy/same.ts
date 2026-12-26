#!/usr/bin/env bun
/**
 * Measures with the real God model whether a wish becomes the right thing: an answer, a better quest, or a new one.
 * Everything runs in folders of its own with a make-believe T3 Code. Nothing reaches a live Ichor.
 *   bun deploy/same.ts --board FILE [--src TREE] [--runs 3] [--only TEXT] [--running] [--json FILE]
 * `--board` is a copy of all documents of an Ichor. `--running` gives the message to a God whose thread still has the prompt of
 * `--old TREE` in it, to show that a changed prompt reaches it.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Message, Project, Quest } from "../src/types.ts"
import { callClaude, resolveModel, resolveSrcDir } from "./notes.ts"
import { CASES, SMALL, type Case, type Want } from "./same-cases.ts"

const flag = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined }
const has = (name: string) => process.argv.includes(name)
const repo = resolve(import.meta.dir, "..")
type Outcome = { id: string; run: number; ok: boolean; why?: string; claim?: boolean; lost?: boolean; turns: number; ms: number; size: number; reply: string; made: string[]; changed: number[]; sent?: string[] }

/** Threads in memory. An answer is there when the model gave it. */
export const FAKE = `export * from "./t3-real.ts"
const threads = new Map(), ask = (id, model, message) => { const t = threads.get(id); t.busy = true; t.n++; void globalThis.agent({ thread: id, model, message }).then(text => { t.text = text; t.busy = false }) }
export async function start(s, p, x) { const id = "t" + (threads.size + 1); threads.set(id, { n: 0, text: "" }); ask(id, x.model, x.message); return { server: s.id, thread: id, link: "", model: x.model, branch: x.branch, started: Date.now() } }
export async function look(r) { const t = threads.get(r.thread); return { state: t.busy ? "busy" : "done", text: t.busy ? "" : t.text, link: "", runCount: t.n } }
export async function send(r, text) { ask(r.thread, r.model, text) }
export async function refresh() { return true }
export async function stop() {}
export async function settle() {}
`

/** What is wrong, or nothing. `claim`: it says that somebody does it, and nobody does. */
function judge(c: Case, x: { note: Message; reply: string; asks: boolean; made: Quest[]; changed: number[] }): { why?: string; claim?: boolean; lost?: boolean } {
  if (x.note.note !== "done") return { why: "the message was left open", lost: true }
  const names = (n: number) => new RegExp(`(?<!\\d)${n}(?!\\d)`).test(x.reply) || x.note.became?.quest === `q${n}` || !!x.note.became?.also?.some(a => a.quest === `q${n}`)
  const madeText = (q: Quest) => `${q.title}\n${q.goal}`
  const left = [...x.made], changed = new Set(x.changed)
  const wants = [...c.want].sort((a, b) => Number(a.do === "new") - Number(b.do === "new"))
  for (const w of wants) {
    const of = "of" in w ? w.of : []
    const hit = of.find(n => changed.has(n))
    const take = (n: number) => of.forEach(o => changed.delete(o === n ? n : o))
    if (w.do === "same" || w.do === "live") {
      if (hit !== undefined) return { why: `quest ${hit} was changed, and it wants this already` }
      if (!of.some(names)) return { why: `no word of quest ${of.join("/")}`, lost: !left.length }
    } else if (w.do === "same or improve") {
      if (hit !== undefined) take(hit)
      else if (!of.some(names)) return { why: `no word of quest ${of.join("/")}`, lost: !left.length }
    } else if (w.do === "improve") {
      if (hit === undefined) return { why: `quest ${of.join("/")} did not get it`, claim: !left.length, lost: !left.length }
      take(hit)
    } else if (w.do === "next") {
      const i = left.findIndex(q => of.some(n => new RegExp(`(?<!\\d)${n}(?!\\d)`).test(madeText(q))))
      if (i < 0) return { why: left.length ? `the new quest does not name ${of.join("/")}` : "no new quest", claim: !left.length, lost: !left.length }
      left.splice(i, 1)
    } else if (w.do === "new") {
      if (!left.length) return { why: "no new quest", claim: true, lost: true }
      left.splice(0, 1)
    } else if (w.do === "ask") {
      if (hit !== undefined) return { why: `quest ${hit} was changed without asking the owner` }
      if (!x.asks) return { why: "the owner was not asked", lost: true }
    }
  }
  if (left.length) return { why: `${left.length} quest too many: ${left.map(q => q.title).join("; ")}` }
  if (changed.size) return { why: `quest ${[...changed].join(", ")} was changed for nothing` }
  return {}
}

/** One message in an engine of its own. */
async function worker(id: string, run: number, src: string, model: string, realHome: string): Promise<Outcome> {
  const c = CASES.find(x => x.id === id)!
  const root = process.env.ICHOR_SAME_ROOT!, tree = join(root, "tree")
  mkdirSync(tree, { recursive: true })
  cpSync(src, join(tree, "src"), { recursive: true })
  symlinkSync(join(repo, "node_modules"), join(tree, "node_modules"))
  // T3 Code is only a list of threads here: no shell, no Git, so that a message costs one answer of the model and nothing else.
  renameSync(join(tree, "src", "t3.ts"), join(tree, "src", "t3-real.ts"))
  writeFileSync(join(tree, "src", "t3.ts"), FAKE)

  const store = await import(join(tree, "src", "store.ts")) as typeof import("../src/store.ts")
  const god = await import(join(tree, "src", "god.ts")) as typeof import("../src/god.ts")
  const prompts = await import(join(tree, "src", "prompts.ts")) as typeof import("../src/prompts.ts")
  if (!store.home.startsWith(root) || store.state.kind !== "memory") throw new Error("The store is not in its own folder.")

  // The board, moved to now, with ids that one can read.
  const now = Date.now()
  const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  store.save("server", { id: "local", ssh: null, on: true })
  const beat = () => store.show("server", { id: "local", ssh: null, on: true, load: load() })
  beat()
  const timer = setInterval(beat, 5_000)
  store.save("user", { id: "owner", name: "Alex", email: "alex@example.test", role: "owner", at: 1 })
  store.save("user", { id: "member", name: "Sam", email: "sam@example.test", role: "guest", at: 1 })
  const models = { god: model, leader: "claudeAgent/claude-opus-5-6:high", party: "claudeAgent/claude-opus-5-6:medium", judge: "claudeAgent/claude-opus-5-6:high", helper: "claudeAgent/claude-haiku-5-5:low" }
  let project: Project = { id: "p", name: "Ichor", url: "https://git.example.test/app", branch: "main", rule: "any", servers: [], push: "alone", live: "https://app.example.test/health", models, members: ["member"] }
  if (c.board) {
    store.save("project", { ...project, name: "Lantern" })
    if (c.board === "small") for (const q of SMALL) {
      const at = now - 3 * 3_600_000
      store.save("quest", { id: `q${q.n}`, n: q.n, project: "p", title: q.title, goal: q.goal, words: [q.goal], state: q.state, round: 1, at, ...("built" in q && { built: q.built, ended: now - 3_600_000 }), ...(q.state === "working" && { began: now - 600_000, ready: now - 600_000, plan: { summary: q.goal, tests: [], risks: [], assumed: [] } }) } as Quest)
      if (q.state === "working") store.save("task", { id: `t${q.n}`, quest: `q${q.n}`, n: 1, title: q.title, brief: q.goal, role: "builder", after: [], state: "waiting", tries: 0 })
    }
  } else {
    const file = flag("--board") ?? ""
    const { docs } = JSON.parse(readFileSync(file, "utf8"))
    const p = docs.project.find((x: Project) => x.name === "Ichor") as Project
    project = { ...project, memory: p.memory }
    store.save("project", project)
    const quests = docs.quest.filter((q: Quest) => q.project === p.id) as Quest[]
    const ids = new Map(quests.map(q => [q.id, `q${q.n}`]))
    const taken = Math.max(...docs.message.map((m: Message) => m.at)), by = now - taken
    const later = <T>(v: T): T => typeof v === "number" && v > 1e12 ? v + by as T : Array.isArray(v) ? v.map(later) as T : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, later(x)])) as T : v
    for (const l of docs.leader.filter((l: { project: string }) => l.project === p.id)) store.save("leader", { ...l, project: "p" })
    for (const q of quests) {
      const state = c.set?.[q.n] ?? q.state
      store.save("quest", later({ ...q, id: `q${q.n}`, project: "p", by: q.by && "owner", media: undefined, leader: undefined, judge: undefined, state, ...(c.set?.[q.n] && { built: q.plan?.summary, commit: "0".repeat(40), ...(state === "going" && { pushed: taken - 60_000 }) }) }))
    }
    for (const t of docs.task) {
      const quest = ids.get(t.quest)
      if (quest) store.save("task", later({ ...t, id: `${quest}-${t.n}`, quest, run: undefined, check: undefined, ...(c.set?.[Number(quest.slice(1))] && { state: "done" }) }))
    }
  }

  const sessions = new Map<string, string>(), sent: string[] = []
  let ms = 0, trouble: string | undefined
  const oldGod = has("--running") ? (await import(join(resolveSrcDir(flag("--old")), "prompts.ts")) as typeof prompts).GOD : undefined
  ;(globalThis as { agent?: unknown }).agent = async (b: { thread: string; model: string; message: string }) => {
    const cwd = join(root, "cwd", b.thread)
    mkdirSync(cwd, { recursive: true })
    // The God that runs already was started with the old words.
    const message = oldGod && !sent.length ? b.message.replace(prompts.GOD, oldGod) : b.message
    sent.push(message)
    try {
      const res = await callClaude(message, b.model, cwd, realHome, sessions.get(b.thread))
      if (res.sessionId) sessions.set(b.thread, res.sessionId)
      ms += res.durationMs
      return res.text
    } catch (e) { trouble = String(e); return "" }
  }
  const turn = async () => {
    await god.godStep(store.get("project", "p")!)
    for (const end = Date.now() + 240_000; Date.now() < end && store.get("project", "p")!.reading?.length; await Bun.sleep(100)) await god.godStep(store.get("project", "p")!)
    if (trouble) throw new Error(trouble)
  }
  try {
    if (oldGod) {
      god.wish(store.get("project", "p")!, { text: "Hello, just saying hi.", by: "owner" })
      await turn()
      const p = store.get("project", "p")!
      // What a thread from before knows of itself.
      const { rules: _, lines: __, ...told } = p.god!.told as NonNullable<NonNullable<Project["god"]>["told"]> 
      store.save("project", { ...p, god: { ...p.god!, told } })
      ms = 0
    }
    const from = sent.length
    const marks = new Map(store.all("quest").map(q => [q.id, `${q.goal}\n${q.words?.join("\n")}`]))
    const m = god.wish(store.get("project", "p")!, { text: c.text, by: c.by ?? "owner" })
    await turn()
    const reply = store.all("message").filter(x => x.from === "god" && x.at >= m.at && x.id.startsWith("reply-")).at(-1)
    const made = store.all("quest").filter(q => !marks.has(q.id))
    const changed = store.all("quest").filter(q => marks.has(q.id) && marks.get(q.id) !== `${q.goal}\n${q.words?.join("\n")}`).map(q => q.n)
    const v = judge(c, { note: store.get("message", m.id)!, reply: reply?.text ?? "", asks: !!reply?.asks, made, changed })
    return { id, run, ok: !v.why, ...v, turns: sent.length - from, ms, size: sent[from]?.length ?? 0, reply: reply?.text ?? "", made: made.map(q => `${q.title}: ${q.goal.slice(0, 700)}`), changed, sent: sent.slice(from) }
  } finally { clearInterval(timer) }
}

async function main() {
  const src = resolveSrcDir(flag("--src")), realHome = process.env.ICHOR_SAME_HOME ?? process.env.HOME!
  const one = flag("--one")
  if (one) {
    const x = await worker(one, Number(flag("--run")), src, flag("--model")!, realHome)
    writeFileSync(process.env.ICHOR_SAME_OUT!, JSON.stringify(x))
    process.exit(0)
  }
  const { model } = await resolveModel(flag("--model"), realHome)
  const only = flag("--only")?.split(",")
  const cases = CASES.filter(c => !only || only.some(o => c.id.includes(o)))
  const jobs = Array.from({ length: Number(flag("--runs") ?? 3) }, (_, r) => cases.map(c => ({ id: c.id, run: r + 1 }))).flat()
  const out: Outcome[] = []
  await Promise.all(Array.from({ length: Number(flag("--at-once") ?? 8) }, async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) {
      const root = mkdtempSync("/tmp/ichor-same-"), file = join(root, "out.json")
      const env = { PATH: process.env.PATH!, HOME: root, ICHOR_HOME: join(root, "ichor"), ICHOR_SAME_ROOT: root, ICHOR_SAME_OUT: file, ICHOR_SAME_HOME: realHome }
      const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2), "--one", j.id, "--run", String(j.run), "--src", dirname(src), "--model", model], { cwd: repo, env, stdout: "pipe", stderr: "pipe" })
      const [err] = await Promise.all([new Response(child.stderr).text(), new Response(child.stdout).text(), child.exited])
      const x: Outcome = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { id: j.id, run: j.run, ok: false, why: `did not run: ${err.trim().slice(-300)}`, turns: 0, ms: 0, size: 0, reply: "", made: [], changed: [] }
      out.push(x)
      console.log(`${x.ok ? "right" : "WRONG"} ${x.id} ${x.run} (${(x.ms / 1000).toFixed(1)} s, ${x.turns} turn)${x.why ? `: ${x.why}` : ""}`)
      rmSync(root, { recursive: true, force: true })
    }
  }))
  const mid = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0
  console.log("\n| Message | Right |\n|---|---|")
  for (const c of cases) { const r = out.filter(x => x.id === c.id); console.log(`| ${c.id} | ${r.filter(x => x.ok).length}/${r.length} |`) }
  console.log(`\n${out.filter(x => x.ok).length} of ${out.length} right (${(100 * out.filter(x => x.ok).length / out.length).toFixed(1)} %), lost: ${out.filter(x => x.lost).length}, said "is being done" for nothing: ${out.filter(x => x.claim).length}, asked again by Ichor: ${out.filter(x => x.turns > 1).length}`)
  console.log(`message to the God: ${mid(out.map(x => x.size))} characters, answer: ${(mid(out.map(x => x.ms)) / 1000).toFixed(1)} s (medians), model ${model}`)
  if (flag("--json")) writeFileSync(flag("--json")!, JSON.stringify(out, null, 1))
}
if (import.meta.main) await main()
