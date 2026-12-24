/** The way of a quest: plan, work, judge, main branch. Everything is stored after each step, so a restart goes on where it was. */
import * as prompts from "./prompts.ts"
import { place, run } from "./servers.ts"
import { all, get, home, newId, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Message, Project, Quest, Run, Server, Task, Tier } from "./types.ts"

const TICK_MS = 1_500
const LOOK_MS = 2_500
const TRIES = 3
const ROUNDS = 3
const here: Server = { id: "here", ssh: null, on: true }

const tasksOf = (q: Quest) => all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
const branchOf = (q: Quest) => `ichor/q${q.n}`
/** What a person stopped meanwhile stays stopped, whatever an agent still answers. */
function quest(q: Quest, change: Partial<Quest>, byPerson = false) {
  const now = get("quest", q.id) ?? q
  return now.state === "stopped" && !byPerson ? now : save("quest", { ...now, ...change })
}
const task = (t: Task, change: Partial<Task>) => save("task", { ...(get("task", t.id) ?? t), ...change })
const over = (r: Run): Run => ({ ...r, ended: Date.now() })
const say = (p: string, text: string, q?: Quest) => save("message", { id: newId(), project: p, from: "god", text, at: Date.now(), quest: q?.id })

/** Git in Ichor's own copy of a repository. One command at a time for each project. */
const queues = new Map<string, Promise<unknown>>()
function git(p: Project, script: string, env: Record<string, string> = {}) {
  const next = (queues.get(p.id) ?? Promise.resolve()).then(async () => {
    const r = await run(here, `set -e; d="$ROOT/$ID"; [ -d "$d/.git" ] || git clone -q "$URL" "$d"; cd "$d"; git fetch -q --prune origin; ${script}`,
      { ROOT: `${home}/repos`, ID: p.id, URL: p.url, MAIN: p.branch, GIT_AUTHOR_NAME: "Ichor", GIT_AUTHOR_EMAIL: "ichor@localhost", GIT_COMMITTER_NAME: "Ichor", GIT_COMMITTER_EMAIL: "ichor@localhost", ...env }, "", 180_000)
    return { ...r, out: r.out.trim() }
  })
  queues.set(p.id, next.catch(() => {}))
  return next
}

// --- The God ---

export function wish(p: Project, text: string) {
  save("message", { id: newId(), project: p.id, from: "you", text, at: Date.now(), state: "waiting" })
}

const news = (p: Project) => all("quest").filter(q => q.project === p.id).sort((a, b) => b.n - a.n).slice(0, 12)
  .map(q => `- ${q.n}. ${q.title}: ${q.state}${q.why ? ` (${q.why})` : ""}`).join("\n")

/** Writes the oldest waiting message to the God, and reads its answer. */
async function godStep(p: Project) {
  const chat = all("message").filter(m => m.project === p.id).sort((a, b) => a.at - b.at)
  const m = chat.find(m => m.from === "you" && m.state === "waiting")
  if (!m) return
  const answered = async (r: Run) => {
    const l = await patient(r)
    if (l.state === "busy") return
    const a = l.state === "done" ? t3.answer<{ reply?: string; quests?: { title: string; goal: string }[] }>(l.text) : undefined
    save("project", { ...get("project", p.id)!, god: { ...over(r), link: l.link } })
    if (!a) {
      save("message", { ...m, state: "failed" })
      say(p.id, l.text || `I could not answer: ${l.why ?? "the agent ended without a word"}.`)
      return
    }
    save("message", { ...m, state: undefined })
    if (a.reply) say(p.id, a.reply)
    for (const x of a.quests ?? []) post(p, x.title, x.goal)
  }
  if (p.god && !p.god.ended) return answered(p.god)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  const old = p.god && get("server", p.god.server)
  if (p.god && old?.load?.online && p.god.model === p.models.god) {
    try {
      await t3.send(p.god, prompts.god(p, news(p), [], m.text))
      save("project", { ...p, god: { ...p.god, started: Date.now(), ended: undefined } })
      return
    } catch {}
  }
  const s = place(p)
  if ("full" in s) return
  const god = await t3.start(s, p, { title: `${p.name}: God`, model: p.models.god, base: `origin/${p.branch}`, branch: `ichor/god-${newId().slice(-6)}`, message: prompts.god(p, news(p), chat.filter(x => x.id !== m.id).slice(-30), m.text) })
  save("project", { ...get("project", p.id)!, god })
}

export function post(p: Project, title: string, goal: string) {
  const n = Math.max(0, ...all("quest").map(q => q.n)) + 1
  return save("quest", { id: newId(), n, project: p.id, title, goal, state: "planning", round: 1, at: Date.now() })
}

// --- One step of a quest ---

const looks = new Map<string, { at: number; look: t3.Look }>()
/** Looks at a thread, not more often than needed. A server that does not answer for a while is no failure yet. */
async function patient(r: Run): Promise<t3.Look> {
  const last = looks.get(r.thread)
  if (last && Date.now() - last.at < LOOK_MS) return { ...last.look, state: "busy" }
  const look = await t3.look(r)
  if (look.state === "unknown") {
    const since = last?.look.state === "unknown" ? last.at : Date.now()
    looks.set(r.thread, { at: since, look })
    return Date.now() - since > 180_000 ? { ...look, state: "failed", why: `${r.server} did not answer for three minutes.` } : { ...look, state: "busy" }
  }
  looks.set(r.thread, { at: Date.now(), look })
  // A thread that has just been started can look finished before it began.
  if (look.state === "done" && !look.text && Date.now() - r.started < 20_000) return { ...look, state: "busy" }
  if (look.state !== "busy") looks.delete(r.thread)
  return look
}

/** Starts an agent of a tier where there is room, or says why not. */
async function send(p: Project, q: Quest, tier: Tier, x: { title: string; message: string; base: string; branch: string }): Promise<Run | string> {
  const s = place(p, q.id)
  if ("full" in s) return s.full
  return t3.start(s, p, { ...x, model: p.models[tier] })
}

async function step(q: Quest) {
  const p = get("project", q.project)
  if (!p) return quest(q, { state: "stuck", why: "The project is gone." })

  if (q.state === "planning") {
    if (!q.leader) {
      const made = await git(p, `git push -q origin "origin/$MAIN:refs/heads/$B"`, { B: branchOf(q) })
      if (!made.ok) return quest(q, { state: "stuck", why: `The branch could not be made: ${made.err}` })
      const r = await send(p, q, "leader", { title: `Quest ${q.n}: plan`, base: `origin/${p.branch}`, branch: `ichor/q${q.n}-plan-${newId().slice(-4)}`, message: prompts.leader(p, q) })
      return typeof r === "string" ? wait(q, r) : quest(q, { leader: r, why: undefined })
    }
    const l = await patient(q.leader)
    if (l.state === "busy") return link(q, "leader", l)
    const a = l.state === "done" ? t3.answer<{ summary: string; tasks: { n: number; title: string; brief: string; after?: number[] }[]; tests?: string[]; risks?: string[]; assumed?: string[]; ask?: boolean }>(l.text) : undefined
    if (!a?.tasks?.length) return quest(q, { state: "stuck", leader: over(q.leader), why: l.why ?? `The Leader made no plan: ${l.text.slice(0, 300)}` })
    for (const t of a.tasks) save("task", { id: newId(), quest: q.id, n: t.n, title: t.title, brief: t.brief, after: (t.after ?? []).filter(n => n !== t.n), state: "waiting", tries: 0 })
    void t3.settle(q.leader)
    return quest(q, { leader: { ...over(q.leader), link: l.link }, plan: { summary: a.summary, tests: a.tests ?? [], risks: a.risks ?? [], assumed: a.assumed ?? [] }, state: a.ask ? "asking" : "working", why: undefined })
  }

  if (q.state === "working") {
    const tasks = tasksOf(q)
    await Promise.all(tasks.map(t => taskStep(p, q, t, tasks)))
    const now = tasksOf(q)
    const stuck = now.find(t => t.state === "stuck")
    if (stuck && !now.some(t => t.state === "running")) return quest(q, { state: "stuck", why: `Task ${stuck.n}, ${stuck.title}: ${stuck.why}` })
    if (now.every(t => t.state === "done")) return quest(q, { state: "judging", judge: undefined, why: undefined })
    return
  }

  if (q.state === "judging") {
    if (!q.judge) {
      // It is judged together with what came to the main branch meanwhile.
      const m = await git(p, `git checkout -q -B judge "origin/$B"; git merge -q --no-edit "origin/$MAIN" || { git merge --abort; exit 9; }; git push -q origin "HEAD:$B"; git rev-parse HEAD`, { B: branchOf(q) })
      if (!m.ok) return repair(p, q, [`The branch origin/${branchOf(q)} no longer merges with origin/${p.branch}: ${m.err}. Merge origin/${p.branch} into your branch and solve the conflicts without losing either side.`])
      const r = await send(p, q, "judge", { title: `Quest ${q.n}: judge`, base: `origin/${branchOf(q)}`, branch: `ichor/q${q.n}-judge-${newId().slice(-4)}`, message: prompts.judge(p, q, q.plan?.tests ?? []) })
      return typeof r === "string" ? wait(q, r) : quest(q, { judge: r, commit: m.out, why: undefined })
    }
    const l = await patient(q.judge)
    if (l.state === "busy") return link(q, "judge", l)
    const a = l.state === "done" ? t3.answer<{ passed: boolean; evidence?: string[]; problems?: string[] }>(l.text) : undefined
    const judge = { ...over(q.judge), link: l.link }
    if (!a) return quest(q, { state: "stuck", judge, why: l.why ?? `The judge gave no verdict: ${l.text.slice(0, 300)}` })
    void t3.settle(judge)
    if (!a.passed) return repair(p, { ...q, judge }, a.problems?.length ? a.problems : ["The judge did not say why."])
    return quest(q, { judge, evidence: a.evidence ?? [], state: p.push === "alone" ? "pushing" : "push?", why: undefined })
  }

  if (q.state === "pushing") {
    // Exactly what was judged goes to the main branch. Git refuses when somebody else was faster, and then it is judged again.
    const r = await git(p, `git push -q origin "$COMMIT:refs/heads/$MAIN" || exit 9; git push -q origin --delete $(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B" "refs/remotes/origin/$B-*") || true`, { COMMIT: q.commit ?? "", B: branchOf(q) })
    if (!r.ok && /non-fast-forward|fetch first|rejected/.test(r.err)) return quest(q, { state: "judging", judge: undefined, why: `${p.branch} moved on, so it is judged once more.` })
    if (!r.ok) return quest(q, { state: "stuck", why: `It could not be pushed: ${r.err}` })
    say(p.id, `Quest ${q.n} is delivered: ${q.title}. ${q.plan?.summary ?? ""}`.trim(), q)
    return quest(q, { state: "delivered", ended: Date.now(), why: undefined })
  }
}

const wait = (q: Quest, why: string) => { if (q.why !== why) quest(q, { why }) }
const link = (q: Quest, who: "leader" | "judge", l: t3.Look) => { const r = q[who]; if (r && l.link && r.link !== l.link) quest(q, { [who]: { ...r, link: l.link } }) }

function repair(p: Project, q: Quest, problems: string[]) {
  if (q.round >= ROUNDS) return quest(q, { ...q, state: "stuck", why: `It did not pass after ${ROUNDS} rounds: ${problems.join(" ")}` })
  const n = Math.max(0, ...tasksOf(q).map(t => t.n)) + 1
  save("task", { id: newId(), quest: q.id, n, title: "Repair what the judge found", brief: problems.map(x => `- ${x}`).join("\n"), after: tasksOf(q).map(t => t.n), state: "waiting", tries: 0 })
  return quest(q, { ...q, state: "working", round: q.round + 1, why: undefined })
}

async function taskStep(p: Project, q: Quest, t: Task, tasks: Task[]) {
  if (t.state === "waiting") {
    if (!t.after.every(n => tasks.find(x => x.n === n)?.state === "done")) return
    const branch = `${branchOf(q)}-${t.n}${t.tries ? `-${t.tries + 1}` : ""}`
    const r = await send(p, q, "party", { title: `Quest ${q.n}.${t.n}: ${t.title}`, base: `origin/${branchOf(q)}`, branch, message: prompts.party(p, q, t, branchOf(q), branch) })
    return typeof r === "string" ? void (t.why !== r && !t.tries && task(t, { why: r })) : task(t, { state: "running", run: r, tries: t.tries + 1, why: undefined })
  }
  if (t.state !== "running" || !t.run) return
  const l = await patient(t.run)
  if (l.state === "busy") return void (l.link && l.link !== t.run.link && task(t, { run: { ...t.run, link: l.link } }))
  const done = { ...over(t.run), link: l.link }
  const again = (why: string) => task(t, t.tries < TRIES ? { state: "waiting", run: done, why } : { state: "stuck", run: done, why })
  const a = l.state === "done" ? t3.answer<{ done: boolean; summary: string }>(l.text) : undefined
  if (!a) return again(l.why ?? "It ended without a result.")
  if (!a.done) return again(a.summary)
  const m = await git(p, `git rev-parse -q --verify "origin/$T" >/dev/null || { echo "The branch $T was not pushed." >&2; exit 8; }
    git checkout -q -B join "origin/$B"; git merge -q --no-edit -m "Quest $N: $TITLE" "origin/$T" || { git merge --abort; echo "Your branch does not merge with origin/$B, which others changed meanwhile. Start from it and do your task again." >&2; exit 9; }
    git push -q origin "HEAD:$B"`, { T: t.run.branch ?? "", B: branchOf(q), N: `${q.n}`, TITLE: t.title })
  if (!m.ok) return again(m.err)
  void t3.settle(done)
  return task(t, { state: "done", run: done, summary: a.summary, why: undefined })
}

// --- The engine ---

const busy = new Set<string>()
function once(key: string, f: () => Promise<unknown>, failed: (why: string) => void) {
  if (busy.has(key)) return
  busy.add(key)
  f().catch(e => { console.error(key, e); failed(e instanceof Error ? e.message : String(e)) }).finally(() => busy.delete(key))
}

const errors = new Map<string, number>()
export async function engine() {
  for (;;) {
    for (const p of all("project")) once(p.id, () => godStep(p), why => {
      const m = all("message").find(m => m.project === p.id && m.state === "waiting")
      if (m) { save("message", { ...m, state: "failed" }); say(p.id, `I could not start: ${why}`) }
    })
    for (const q of all("quest")) if (["planning", "working", "judging", "pushing"].includes(q.state)) once(q.id, async () => { await step(q); errors.delete(q.id) }, why => {
      const n = (errors.get(q.id) ?? 0) + 1
      errors.set(q.id, n)
      quest(q, n < 5 ? { why } : { state: "stuck", why })
    })
    await Bun.sleep(TICK_MS)
  }
}

export function act(q: Quest, what: string, text = "") {
  const p = get("project", q.project)
  if (!p) return
  if (what === "go" && q.state === "asking") quest(q, { state: "working" }, true)
  else if (what === "push" && q.state === "push?") quest(q, { state: "pushing" }, true)
  else if (what === "stop" && !["delivered", "stopped"].includes(q.state)) quest(q, { state: "stopped", ended: Date.now(), why: undefined }, true)
  else if (what === "again" && ["stuck", "stopped"].includes(q.state)) {
    for (const t of tasksOf(q)) if (t.state === "stuck" || t.state === "running") task(t, { state: "waiting", tries: 0 })
    quest(q, { state: tasksOf(q).length ? "working" : "planning", leader: tasksOf(q).length ? q.leader : undefined, judge: undefined, round: 1, ended: undefined, why: undefined }, true)
  } else if (what === "change" && q.state === "asking" && text) {
    for (const t of tasksOf(q)) task(t, { state: "done", summary: "Replaced by a new plan" })
    quest(q, { state: "stopped", ended: Date.now(), why: "Planned anew" }, true)
    post(p, q.title, `${q.goal}\n\nThe person wants this changed in the plan "${q.plan?.summary}": ${text}`)
  }
}
