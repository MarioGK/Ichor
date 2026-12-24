/**
 * The way of a quest: a Leader claims it, plans, a party works, a judge tries it, and then it is on the main branch.
 * Every step is stored before the next one, so a restart goes on where it was. No code and no model runs here.
 */
import { godFailed, godStep } from "./god.ts"
import { brief, delivered, heroFor, known, looksSecret, overlap, rested, speak, tavernFor } from "./leaders.ts"
import { read } from "./media.ts"
import * as prompts from "./prompts.ts"
import { hide } from "./secret.ts"
import { allowed, forgetWaiting, place, run, type Ran } from "./servers.ts"
import { all, get, newId, remove, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Quest, QuestState, Run, Server, Task, Tier } from "./types.ts"

export { wish } from "./god.ts"

const TICK_MS = 1_500
const LOOK_MS = 2_500
/** A thread that has just been written to can look finished before it began. */
const QUIET_MS = 60_000
const LOST_MS = 180_000
const LIMIT_MS = 30 * 60_000
const TRIES = 3
const ROUNDS = 3
const MEDIA_MOST = 100 * 1024 * 1024
const MEASURING = "The servers are being measured."

/** Fields that types.ts does not name. The store keeps them with the rest of the document. */
export type Kept = Quest & {
  /** The notes that it was made from. */
  notes?: string[]
  learned?: { memory: string[]; skills: { name: string; text: string }[] }
  helped?: string[]
  /** What the judge found, round by round. */
  found?: string[]
  /** Leaders or judges that gave nothing usable. */
  tries?: number
  /** How many Leaders and judges were started. It names their branches, so a start repeated after a crash finds the first one. */
  starts?: number
  /** The Leader has its points and is free; then the threads and branches are cleared away. */
  closed?: boolean
  cleaned?: boolean
}
/** `seen` marks the answer that was there before the thread was written to, so it is not read as the new one. */
export type KeptRun = Run & { seen?: string }

const message = (e: unknown) => e instanceof Error ? e.message : String(e)
const hash = (s: string) => Bun.hash(s).toString(36)

/** Text of an agent, before it is saved or shown: cut, and without lines that look like a key. */
export function clean(x: unknown, max = 1_000): string {
  if (typeof x !== "string") return ""
  return x.slice(0, max * 2).split("\n").map(l => looksSecret(l) ? "(left out: it looked like a key)" : l).join("\n").trim().slice(0, max)
}
export const list = (x: unknown, most: number): any[] => Array.isArray(x) ? x.slice(0, most) : []
const texts = (x: unknown, most: number, max: number) => list(x, most).map(v => clean(v, max)).filter(Boolean)

export const tasksOf = (q: Quest) => all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)

function firstSentence(text: string): string {
  const line = clean(text, 600).split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ""
  if (!line) return ""
  const m = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(line)
  return (m ? m[0] : line).trim()
}

/** What was built, when the judge did not say: the first sentence of each done task that changed something. */
export function builtFrom(tasks: Task[]): string | undefined {
  let out = ""
  for (const t of tasks) {
    if (t.state !== "done" || t.role === "scout" || !t.summary) continue
    let s = firstSentence(t.summary)
    if (!s) continue
    if (!/[.!?…。！？]$/.test(s)) s = s.length < 600 ? `${s}.` : `${s.slice(0, 599).trimEnd()}…`
    if (!out) { out = s.slice(0, 600); continue }
    if (out.length + 1 + s.length > 600) break
    out += ` ${s}`
  }
  return out || undefined
}
const branchOf = (q: Quest) => `ichor/q${q.n}`
const fresh = (q: Quest) => get("quest", q.id) as Kept | undefined

/** A step only writes while the quest is as it found it: what a person did meanwhile stays. */
function move(from: Quest, change: Partial<Kept>): Kept | undefined {
  const now = fresh(from)
  if (now?.state !== from.state) return
  return save("quest", { ...now, ...change } as Kept) as Kept
}

/** A message of Ichor in the God's chat, once for each `id`. No model is needed for it. */
export function tellChat(id: string, project: string, text: string, x: { room?: string; quest?: string } = {}) {
  if (!get("message", id)) save("message", { id, project, from: "god", text, at: Date.now(), ...x })
}
const about = (q: Quest, key: string, text: string) => tellChat(`${key}-${q.id}-${(q as Kept).starts ?? 0}-${hash(text)}`, q.project, text, { room: q.room, quest: q.id })

function stuck(q: Quest, why: string, change: Partial<Kept> = {}) {
  const next = move(q, { ...change, state: "stuck", why: why.slice(0, 2_000) })
  if (next) about(next, "stuck", `Quest ${q.n} is stuck: ${q.title}. ${why.slice(0, 2_000)}`)
}

// --- Models ---

const limited = new Map<string, number>()
const LIMIT = /(usage|rate|session|weekly|daily|spending)[ _-]?limit|limit (was )?(reached|exceeded)|hit (your|the) .{0,20}limit|quota|too many requests|\b429\b|insufficient (credits?|balance|funds|quota)|credit balance|out of (credits|quota)|overloaded/i

/** The agent did not work, because its model has nothing left. */
export const limitHit = (l: t3.Look) => (l.state === "failed" && LIMIT.test(`${l.why ?? ""} ${l.text}`)) || (l.state === "done" && l.text.length < 600 && LIMIT.test(l.text) && !t3.answer(l.text))
export const spent = (model: string) => void limited.set(model, Date.now() + LIMIT_MS)

export type Wait = { wait: string; owner?: boolean }
/** The first allowed model of a tier that has room. With "ask" only the chosen one. */
export function pick(p: Project, tier: Tier): { model: string } | Wait {
  const chain = [...new Set([p.models[tier], ...(p.allowed?.[tier] ?? [])].filter((m): m is string => !!m))]
  const free = (m: string) => (limited.get(m) ?? 0) < Date.now()
  const first = chain[0]
  if (!first) return { wait: `No model is chosen for the ${tier}. Choose one in the settings of the workspace.`, owner: true }
  const found = free(first) ? first : p.fallback === "auto" ? chain.find(free) : undefined
  if (found) return { model: found }
  return { owner: true, wait: p.fallback === "auto" ? `Every allowed model for the ${tier} has reached its limit. Allow another one in the settings of the workspace, or wait: I try again within 30 minutes.`
    : `The model ${first} has reached its limit. Choose another one in the settings of the workspace, switch to Automatic, or wait: I try again within 30 minutes.` }
}

// --- Threads ---

const sending = new Map<string, Promise<unknown>>()
const looks = new Map<string, { at: number; look: t3.Look; lost?: number; empty?: number }>()
export type Seen = t3.Look & { lost?: boolean }

/** Looks at a thread, not more often than needed. A server that does not answer for a while is no failure yet. */
export async function patient(r: KeptRun): Promise<Seen> {
  const now = Date.now(), last = looks.get(r.thread)
  const busy = (l?: t3.Look): Seen => ({ text: "", link: r.link, ...l, state: "busy" })
  if (sending.has(r.thread)) return busy()
  if (last && now - last.at < LOOK_MS) return busy(last.look)
  let look: t3.Look
  try { look = await t3.look(r) } catch (e) { return { state: "failed", text: "", link: r.link, why: message(e), lost: true } }
  if (sending.has(r.thread)) return busy()
  const empty = look.state === "done" && !look.text ? last?.empty ?? now : undefined
  const lost = look.state === "unknown" ? last?.lost ?? now : undefined
  looks.set(r.thread, { at: now, look, lost, empty })
  if (lost) return now - lost > LOST_MS ? { ...look, state: "failed", lost: true, why: `${r.server} did not answer for three minutes.` } : busy(look)
  if (empty && now - Math.max(r.started, empty) < QUIET_MS) return busy(look)
  // The same words as before the last message: the new answer is not there yet.
  if (look.state === "done" && r.seen && hash(look.text) === r.seen && now - r.started < QUIET_MS) return busy(look)
  if (look.state !== "busy") looks.delete(r.thread)
  return look
}

/** Writes into a thread that runs or ran, one message after the other. `keep` stores the run before anybody looks again. */
export function tellRun(r: Run, text: () => Promise<string> | string, keep: (r: KeptRun) => void): Promise<void> {
  const next = (sending.get(r.thread) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const before = await t3.look(r)
    await t3.send(r, await text())
    looks.delete(r.thread)
    keep({ ...r, started: Date.now(), ended: undefined, seen: before.text ? hash(before.text) : undefined } as KeptRun)
  })
  sending.set(r.thread, next)
  return next.finally(() => { if (sending.get(r.thread) === next) sending.delete(r.thread) })
}

// Both may throw at once, when the server is gone.
const settle = (r: Run) => Promise.resolve().then(() => t3.settle(r)).then(() => {}, () => {})
const halt = (r: Run) => Promise.resolve().then(() => t3.stop(r)).then(() => {}, e => console.error("A thread could not be stopped:", message(e)))
const over = (r: Run, link = r.link): Run => ({ ...r, link, ended: Date.now() })
const serverOf = (r: Run): Server | undefined => get("server", r.server)

/** Puts the files of a message on a server, and says where. Agents have no key to fetch them themselves. */
export async function bring(s: Server | undefined, ids: string[] | undefined): Promise<string> {
  const lines: string[] = []
  for (const id of (ids ?? []).filter(id => /^[\w-]+$/.test(id)).slice(0, 10)) {
    const m = await read(id).catch(() => undefined)
    if (!s || !m) { lines.push("- One file could not be read, so you do not have it."); continue }
    const name = m.doc.name.replace(/[^\w.-]+/g, "_").replace(/^[.-]+/, "").slice(-80) || "file"
    if (m.bytes.length > MEDIA_MOST) { lines.push(`- ${name} (${m.doc.type}) is too large to copy to you.`); continue }
    // Outside of every worktree, so that no file is committed by mistake and it is there before the agent begins.
    const r = await run(s, `set -e; umask 077; d="$HOME/ichor/media/$ID"; mkdir -p "$d"; base64 -d > "$d/.part$$"; mv "$d/.part$$" "$d/$NAME"; echo "$d/$NAME"`, { ID: id, NAME: name }, Buffer.from(m.bytes).toString("base64"), 180_000)
    lines.push(r.ok ? `- ${r.out.trim().split("\n").at(-1)} (${m.doc.type})` : `- ${name} could not be copied to you: ${r.err}`)
  }
  return lines.join("\n")
}

/** Starts an agent of a tier where there is room, or says why it waits. */
export async function agent(p: Project, tier: Tier, quest: string | undefined, x: { title: string; base: string; branch: string; media?: string[]; message: (files: string) => string }): Promise<Run | Wait> {
  if (get("project", p.id)?.archived) return { wait: "This workspace is archived." }
  const m = pick(p, tier)
  if ("wait" in m) return m
  const s = place(p, quest)
  if ("full" in s) return { wait: s.full }
  const files = await bring(s, x.media)
  if (get("project", p.id)?.archived) return { wait: "This workspace is archived." }
  try {
    const r = await t3.start(s, p, { title: x.title, base: x.base, branch: x.branch, model: m.model, message: x.message(files) })
    if (get("project", p.id)?.archived) {
      await halt(r)
      return { wait: "This workspace is archived." }
    }
    return r
  } catch (e) {
    if (!LIMIT.test(message(e))) throw e
    spent(m.model)
    return { wait: `The model ${m.model} has reached its limit.` }
  }
}

function wait(q: Quest | undefined, w: Wait | string) {
  if (!q || get("project", q.project)?.archived) return
  const x = typeof w === "string" ? { wait: w, owner: false } : w
  // Right after a start nothing is known yet, which is nothing to show.
  if (x.wait.endsWith(MEASURING)) return
  if (fresh(q)?.why === x.wait) return
  if (move(q, { why: x.wait }) && x.owner) about(q, "wait", `Quest ${q.n} waits: ${q.title}. ${x.wait}`)
}

// --- Git ---

const GIT = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=commit.gpgsign GIT_CONFIG_VALUE_2=false
root="$HOME/ichor/git"; mkdir -p "$root"; d="$root/\${ID:?}"
exec 9>"$d.lock"; flock -w 200 9
[ -d "$d/.git" ] || { rm -rf "$d"; git clone -q "$URL" "$d"; }
cd "$d"; git remote set-url origin "$URL"; git merge --abort 2>/dev/null || true; git reset -q --hard 2>/dev/null || true; git fetch -q --prune origin
echo @ready
`
const queues = new Map<string, Promise<unknown>>()
const cloned = new Map<string, string>()
export type Git = Ran & { ready: boolean }

/**
 * Git on an own server that answers, one command at a time for each project. Ichor itself holds no code.
 * Only what is pushed counts, so each step may be repeated on another server. `ready` is false when it never got to the step.
 */
export function git(p: Project, script: string, env: Record<string, string> = {}): Promise<Git> {
  const next = (queues.get(p.id) ?? Promise.resolve()).then(async (): Promise<Git> => {
    const may = all("server").filter(s => s.on && !s.rented && s.load?.online && allowed(p, s)).sort((a, b) => a.id.localeCompare(b.id))
    const s = may.find(s => s.id === cloned.get(p.id)) ?? may[0]
    if (!s) return { ok: false, ready: false, out: "", err: all("server").some(s => s.on && !s.rented && !s.load) ? MEASURING : "No own server that this workspace may use answers." }
    const r = await run(s, GIT + script, { ID: p.id, URL: p.url, MAIN: p.branch, GIT_AUTHOR_NAME: "Ichor", GIT_AUTHOR_EMAIL: "ichor@localhost", GIT_COMMITTER_NAME: "Ichor", GIT_COMMITTER_EMAIL: "ichor@localhost", ...env }, "", 300_000)
    const ready = /^@ready$/m.test(r.out)
    if (ready) cloned.set(p.id, s.id)
    return { ...r, ready, out: r.out.trim() }
  })
  queues.set(p.id, next.catch(() => {}))
  return next
}

// --- Posting and steering ---

export function post(p: Project, x: { title: string; goal: string; words?: string[]; media?: string[]; room?: string; by?: string; hero?: string; notes?: string[] }): Quest {
  const n = 1 + Math.max(0, ...all("quest").map(q => q.n))
  const q = save("quest", { id: newId(), n, project: p.id, title: x.title.trim().slice(0, 120) || "Quest", goal: x.goal.trim().slice(0, 8_000), words: x.words, media: x.media, room: x.room, by: x.by, hero: x.hero, notes: x.notes, state: "posted", round: 1, at: Date.now() } as Kept)
  // A Leader takes it at once. When that fails, the engine tries again.
  try { return claim(p, q) ?? q } catch (e) { console.error("No Leader took quest", n, message(e)); return q }
}

function claim(p: Project, q: Quest) {
  const hero = heroFor(p, q)
  return move(q, { hero: hero.id, state: tasksOf(q).length ? "working" : "planning", why: undefined })
}

function addTask(q: Quest, x: Pick<Task, "title" | "brief" | "role" | "done_means">) {
  const tasks = tasksOf(q), n = 1 + Math.max(0, ...tasks.map(t => t.n))
  save("task", { id: `${q.id}-${n}`, quest: q.id, n, ...x, after: tasks.map(t => t.n), state: "waiting", tries: 0 })
}

/** Writes the added words into the threads that work on the quest now. */
function intoThread(q: Quest, r: Run, text: string, keep: (r: Run) => void) {
  tellRun(r, async () => prompts.steer(text, await bring(serverOf(r), q.media)), keep)
    .catch(e => console.error(`Quest ${q.n}: a thread did not get the message:`, message(e)))
}
const keepTask = (id: string) => (r: Run) => {
  const t = get("task", id), q = t && get("quest", t.quest)
  if (q && get("project", q.project)?.archived) return void halt(r)
  if (t?.state === "running" && t.run?.thread === r.thread) save("task", { ...t, run: r })
}
const keepLeader = (q: Quest) => (r: Run) => {
  if (get("project", q.project)?.archived) return void halt(r)
  const now = fresh(q)
  if (now?.leader?.thread === r.thread) save("quest", { ...now, leader: r })
}

/** Stops everything running for an archived workspace and marks the runs ended in the documents. */
export function archiveProject(project: Project) {
  const cur = get("project", project.id)
  const p = cur ? { ...cur, ...project } : project
  const now = Date.now()
  const toStop: Run[] = []
  let god = p.god
  if (god && !god.ended) { toStop.push(god); god = over(god) }
  let halls = p.halls
  if (halls) {
    let changed = false
    const next: Record<string, Run> = { ...halls }
    for (const [room, run] of Object.entries(next)) {
      if (!run.ended) { toStop.push(run); next[room] = over(run); changed = true }
    }
    if (changed) halls = next
  }
  save("project", { ...p, archived: p.archived ?? now, god, halls, reading: undefined })
  forgetWaiting(p.id)

  for (const q of all("quest") as Kept[]) {
    if (q.project !== p.id) continue
    let leader = q.leader, judge = q.judge
    if (leader && !leader.ended) { toStop.push(leader); leader = undefined }
    if (judge && !judge.ended) { toStop.push(judge); judge = undefined }
    if (leader !== q.leader || judge !== q.judge) save("quest", { ...q, leader, judge } as Kept)
    for (const t of tasksOf(q)) {
      if (t.state === "running") {
        if (t.run && !t.run.ended) toStop.push(t.run)
        save("task", { ...t, state: "waiting", tries: Math.max(0, t.tries - 1), run: t.run && (t.run.ended ? t.run : over(t.run)) })
      } else if (t.run && !t.run.ended) {
        toStop.push(t.run)
        save("task", { ...t, run: over(t.run) })
      }
    }
  }

  for (const r of all("routine")) {
    if (r.project !== p.id || r.state !== "running") continue
    if (r.run && !r.run.ended) toStop.push(r.run)
    save("routine", { ...r, state: "failed", ended: now, run: r.run && (r.run.ended ? r.run : over(r.run)), why: "The workspace was archived." })
  }

  for (const r of toStop) void halt(r)
}

/** Words added while an agent was being started are in neither its prompt nor its thread. */
function late(q: Quest, had: number, r: Run, keep: (r: Run) => void) {
  const more = fresh(q)?.words?.slice(had)
  if (more?.length) intoThread(fresh(q)!, r, more.join("\n"), keep)
}

/**
 * What a person adds to a quest. It reaches the agents at once, stays with the quest, and the judge checks it.
 * A quest that is over gets a follow-up. Gives back the quest that now holds the words.
 */
export function add(quest: Quest, text: string, media?: string[]): Quest {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p) return quest
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  text = hide(text).trim().slice(0, 20_000)
  if (!text) return q
  if (q.state === "delivered" || q.state === "stopped" || q.state === "pushing")
    return post(p, { title: q.title, goal: `A follow-up to quest ${q.n} "${q.title}", which ${q.state === "pushing" ? "is on its way to the main branch" : `is ${q.state}`}: ${text}`, words: [text], media, room: q.room, by: q.by })
  const words = q.words?.includes(text) ? q.words : [...(q.words ?? []), text].slice(-30)
  const next = save("quest", { ...q, words, media: media?.length ? [...new Set([...(q.media ?? []), ...media])] : q.media } as Kept) as Kept
  const at = q.state === "paused" ? q.before ?? "working" : q.state
  const to = (state: QuestState) => q.state === "paused" ? { before: state } : { state }
  if (at === "planning") {
    if (next.leader && !next.leader.ended) intoThread(next, next.leader, text, keepLeader(next))
  } else if (at === "asking") {
    for (const t of tasksOf(next)) remove("task", t.id)
    return save("quest", { ...next, ...to("planning"), leader: undefined, why: undefined })
  } else if (at === "stuck") {
    const tasks = tasksOf(next)
    for (const t of tasks) if (t.state !== "done") save("task", { ...t, state: "waiting", tries: 0 })
    if (tasks.length && tasks.every(t => t.state === "done")) addTask(next, added(text))
    return save("quest", { ...next, state: "posted", leader: tasks.length ? next.leader : undefined, judge: undefined, round: 1, found: [], tries: 0, why: undefined } as Kept)
  } else if (at !== "posted") {
    const tasks = tasksOf(next), running = tasks.filter(t => t.state === "running" && t.run && !t.run.ended)
    for (const t of running) intoThread(next, t.run!, text, keepTask(t.id))
    // Tasks that wait get the words in their prompt. With nothing left to do, it becomes a task of its own.
    if (!running.length && !tasks.some(t => t.state === "waiting")) {
      addTask(next, added(text))
      if (next.judge && !next.judge.ended) void halt(next.judge)
      return save("quest", { ...next, ...to("working"), judge: undefined, why: undefined })
    }
  }
  return next
}
const added = (text: string) => ({ title: "Add what was asked for", brief: `This was added to the quest after the other tasks:\n${text}`, role: "builder" as const, done_means: "What was added is there, and the checks of the repository pass." })

export function act(quest: Quest, what: "go" | "push" | "stop" | "pause" | "resume" | "again" | "change" | "say" | (string & {}), text = "") {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p) return
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  text = hide(text).trim().slice(0, 8_000)
  const set = (change: Partial<Kept>) => save("quest", { ...q, ...change } as Kept)
  if (what === "go" && q.state === "asking") set({ state: "working", why: undefined })
  else if (what === "push" && q.state === "push?") set({ state: "pushing", why: undefined })
  else if (what === "stop" && q.state !== "delivered" && q.state !== "stopped") set({ state: "stopped", before: undefined, ended: Date.now(), why: undefined, closed: false, cleaned: false })
  else if (what === "pause" && ["posted", "planning", "asking", "working", "judging", "push?"].includes(q.state)) set({ state: "paused", before: q.state })
  else if (what === "resume" && q.state === "paused") { limited.clear(); set({ state: q.before ?? "working", before: undefined, why: undefined }) }
  else if (what === "again" && (q.state === "stuck" || q.state === "stopped")) {
    limited.clear()
    const tasks = tasksOf(q)
    for (const t of tasks) if (t.state !== "done") {
      if (t.run && !t.run.ended) void halt(t.run)
      save("task", { ...t, state: "waiting", tries: 0, run: t.run && over(t.run) })
    }
    for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)
    claim(p, set({ state: "posted", leader: tasks.length ? q.leader : undefined, judge: undefined, round: 1, found: [], tries: 0, ended: undefined, why: undefined, closed: false, cleaned: false }))
  } else if (what === "change" && q.state === "asking" && text) add(q, text)
  else if (what === "say" && text) add(q, text)
}

// --- One step of a quest ---

type Plan = { summary?: unknown; hard?: unknown; tasks?: unknown; tests?: unknown; risks?: unknown; assumed?: unknown; ask?: unknown; tavern?: unknown; helped?: unknown }

/** The tasks of a plan, numbered anew, without waits that could never end. */
export function readTasks(x: unknown) {
  const raw = list(x, 20).flatMap(t => { const title = clean(t?.title, 120), brief = clean(t?.brief, 6_000); return title && brief ? [{ t, title, brief }] : [] })
  const number = new Map(raw.map((x, i) => [Number(x.t.n), i + 1]))
  const tasks = raw.map(({ t, title, brief }, i) => ({
    n: i + 1, title, brief, role: (["scout", "builder", "tester"] as const).find(r => r === t.role) ?? "builder",
    done_means: clean(t.done_means, 400) || "The brief is met and the checks of the repository pass.", files: texts(t.files, 20, 200),
    after: [...new Set(list(t.after, 20).map(a => number.get(Number(a))))].filter((a): a is number => !!a && a !== i + 1),
  }))
  const can = new Set<number>()
  for (let more = true; more;) {
    more = false
    for (const t of tasks) if (!can.has(t.n) && t.after.every(n => can.has(n))) { can.add(t.n); more = true }
  }
  for (const t of tasks) if (!can.has(t.n)) t.after = t.after.filter(n => can.has(n))
  return tasks
}

/** A Leader or a judge that gave nothing to go on with. */
function unusable(q: Kept, tier: "leader" | "judge", r: Run, l: Seen, what: string) {
  void settle(r)
  if (limitHit(l)) { spent(r.model); return move(q, { [tier]: undefined, why: `The model ${r.model} has reached its limit.` }) }
  if (l.lost) return move(q, { [tier]: undefined, why: l.why })
  const tries = (q.tries ?? 0) + 1
  const why = `${what}: ${l.why ?? (clean(l.text, 300) || "it ended without a word")}`
  if (tries < TRIES) move(q, { [tier]: undefined, tries, why })
  else stuck(q, why, { [tier]: over(r, l.link), tries: 0 })
}

/** The thread is still the one that was looked at, and nobody wrote into it meanwhile. */
const unchanged = (now: Run | undefined, r: Run) => now?.thread === r.thread && now.started === r.started

async function planning(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const B = branchOf(q)
  if (!q.leader) {
    // Before there are tasks, nothing on this branch counts.
    const made = await git(p, `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B })
    if (get("project", p.id)?.archived) return
    if (!made.ready) return wait(q, `Git waits: ${made.err}`)
    if (!made.ok) throw new Error(`The branch of the quest could not be made: ${made.err}`)
    let hero = q.hero ? get("leader", q.hero) : undefined
    if (!hero) {
      hero = heroFor(p, q)
      move(q, { hero: hero.id })
    }
    const starts = (q.starts ?? 0) + 1
    const had = q.words?.length ?? 0
    const r = await agent(p, "leader", q.id, { title: t3.titles.leader(q, hero), base: `origin/${p.branch}`, branch: `${B}-plan-${starts}`, media: q.media,
      message: files => prompts.leader(p, q, { brief: brief(hero, q), remembered: known(p, q, { leader: hero, godOnly: true }), tavern: tavernFor(p, q), files }) })
    if ("wait" in r) return wait(q, r)
    if (get("project", p.id)?.archived || !move(q, { leader: r, starts, why: undefined })) return halt(r)
    return late(q, had, r, keepLeader(q))
  }
  const r = q.leader
  const l = await patient(r)
  const now = fresh(q)
  if (get("project", q.project)?.archived || now?.state !== "planning" || !now.leader || !unchanged(now.leader, r)) return
  if (l.state === "busy") return void (l.link && l.link !== r.link && save("quest", { ...now, leader: { ...now.leader, link: l.link } }))
  const a = l.state === "done" && !limitHit(l) ? t3.answer<Plan>(l.text) : undefined
  const tasks = readTasks(a?.tasks)
  if (!a || !tasks.length) return unusable(now, "leader", r, l, "The Leader made no plan")
  for (const t of tasksOf(now)) remove("task", t.id)
  for (const { files: _, ...t } of tasks) save("task", { id: `${q.id}-${t.n}`, quest: q.id, ...t, state: "waiting", tries: 0 })
  const plan = { summary: clean(a.summary) || q.title, tests: texts(a.tests, 12, 300), risks: texts(a.risks, 8, 300), assumed: texts(a.assumed, 8, 300), hard: Math.min(5, Math.max(1, Math.round(Number(a.hard)) || 1)) }
  const ask = a.ask === true
  const next = move(now, { leader: over(r, l.link), plan, files: [...new Set(tasks.flatMap(t => t.files))].slice(0, 50), helped: texts(a.helped, 8, 60), state: ask ? "asking" : "working", why: undefined, tries: 0 })
  if (!next) return
  overlap(next)
  for (const m of list(a.tavern, 4)) {
    const text = clean(typeof m === "string" ? m : m?.text, 600)
    if (text && next.hero) speak(p.id, { quest: q.id, from: next.hero, kind: "leader", text })
  }
  void settle(r)
  if (ask) about(next, "asking", `Quest ${q.n} has a plan and waits for your go: ${q.title}. ${plan.summary}${plan.assumed.length ? ` I took for granted: ${plan.assumed.join("; ")}.` : ""} Press Go on the card, or tell me what to change.`)
}

function working(p: Project, q: Kept) {
  const tasks = tasksOf(q)
  if (!tasks.length) return void move(q, { state: "planning", leader: undefined })
  const done = (n: number) => tasks.find(t => t.n === n)?.state === "done"
  for (const t of tasks) if (t.state === "running" || (t.state === "waiting" && t.after.every(done))) startTask(q.id, t.id)
  const now = tasksOf(q)
  if (now.every(t => t.state === "done")) return void move(q, { state: "judging", judge: undefined, tries: 0, why: undefined })
  const failed = now.find(t => t.state === "stuck")
  if (failed && !now.some(t => t.state === "running" || busy.has(`task ${t.id}`))) stuck(q, `Task ${failed.n}, ${failed.title}: ${failed.why}`)
}

/** Each task is stepped on its own, so that a slow start holds up nobody. */
const startTask = (quest: string, id: string) => once(`task ${id}`, () => taskStep(quest, id), (why, n) => {
  const t = get("task", id)
  if (t && n >= 6 && t.state !== "done") save("task", { ...t, state: "stuck", why })
})

async function taskStep(questId: string, id: string) {
  const q = get("quest", questId) as Kept | undefined, t = get("task", id), p = q && get("project", q.project)
  if (!q || !t || !p || p.archived) return
  const B = branchOf(q)
  if (t.state === "waiting") {
    if (q.state !== "working") return
    // A new name for each try that was stored, the same one when a crash lost the answer of a start.
    const branch = `${B}-${t.n}-${hash(`${q.starts ?? 0} ${t.run?.thread ?? ""}`).slice(0, 5)}`
    const before = tasksOf(q).filter(x => t.after.includes(x.n) && x.summary).map(x => `${x.n}. ${x.title}: ${x.summary}`)
    const had = q.words?.length ?? 0
    const r = await agent(p, "party", q.id, { title: t3.titles.party(q, t), base: `origin/${B}`, branch, media: q.media,
      message: files => prompts.party(p, q, t, { base: `origin/${B}`, branch, before, known: known(p, q), files }) })
    const now = get("task", id), nq = fresh(q)
    if ("wait" in r) return nq?.state === "working" ? wait(nq, r) : undefined
    if (get("project", p.id)?.archived || !now || now.state !== "waiting" || (nq?.state !== "working" && nq?.state !== "paused")) return halt(r)
    save("task", { ...now, state: "running", run: r, tries: now.tries + 1 })
    if (nq.why) save("quest", { ...nq, why: undefined })
    return late(q, had, r, keepTask(id))
  }
  if (t.state !== "running") return
  const r = t.run
  if (!r) return void save("task", { ...t, state: "waiting" })
  const l = await patient(r)
  const current = () => {
    const now = get("task", id), s = fresh(q)?.state
    return !get("project", q.project)?.archived && now?.state === "running" && unchanged(now.run, r) && !sending.has(r.thread) && (s === "working" || s === "paused") ? now : undefined
  }
  const now = current()
  if (!now) return
  if (l.state === "busy") return void (l.link && l.link !== r.link && save("task", { ...now, run: { ...now.run!, link: l.link } }))
  const done = over(r, l.link)
  /** It goes back to wait. A limit or a lost server is not the task's fault. */
  const again = (why: string | undefined, counts = true) => {
    void settle(done)
    const tries = counts ? now.tries : now.tries - 1
    save("task", { ...now, run: done, why, tries, state: tries < TRIES ? "waiting" : "stuck" })
  }
  if (limitHit(l)) { spent(r.model); return again(now.why, false) }
  if (l.lost) return again(now.why, false)
  const a = l.state === "done" ? t3.answer<{ done?: unknown; summary?: unknown; checks?: unknown }>(l.text) : undefined
  if (!a) return again(l.why ?? "It ended without a result.")
  const summary = clean(a.summary, 2_000)
  if (a.done !== true) return again(summary || "It said that it is not done.")
  if (now.role === "scout") {
    if (!summary) return again("The scout reported nothing.")
  } else {
    // The cheap judge of one task: it shows what it checked, that passed, and its work joins the others.
    const checks = list(a.checks, 20).filter(c => clean(c?.what, 200) && clean(c?.saw, 500))
    const bad = checks.filter(c => c.passed !== true)
    if (bad.length) return again(`A check did not pass: ${bad.map(c => `${clean(c.what, 200)}: ${clean(c.saw, 300)}`).join("; ")}`)
    if (!checks.length) return again(`It showed no check of its work. Done means: ${now.done_means}`)
    const m = await git(p, `if git rev-parse -q --verify "origin/$T" >/dev/null; then
  git checkout -q -B join "origin/$B"; git merge -q --no-edit -m "Quest $N: $TITLE" "origin/$T" || { git merge --abort; echo "Your branch does not merge with origin/$B, which others changed meanwhile. Start from it and do your task again." >&2; exit 9; }
  git push -q origin "HEAD:refs/heads/$B"
elif [ -n "$MUST" ]; then echo "The branch $T was not pushed." >&2; exit 8; fi`,
      { T: r.branch ?? "", B, N: `${q.n}`, TITLE: now.title, MUST: now.role === "tester" ? "" : "1" })
    if (!m.ready) return wait(fresh(q), `Git waits: ${m.err}`)
    // Written into while it was merged: its next answer counts.
    if (!current()) return
    if (!m.ok) return again(m.err)
  }
  void settle(done)
  save("task", { ...now, state: "done", run: done, summary, why: undefined })
}

async function judging(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const B = branchOf(q)
  if (!q.judge) {
    // It is judged together with what came to the main branch meanwhile.
    const m = await git(p, `git checkout -q -B judge "origin/$B"; git merge -q --no-edit "origin/$MAIN" || { git merge --abort; echo @conflict; exit 9; }
git push -q origin "HEAD:refs/heads/$B"; echo "@head $(git rev-parse HEAD)"`, { B })
    if (get("project", p.id)?.archived) return
    if (!m.ready) return wait(q, `Git waits: ${m.err}`)
    if (/^@conflict$/m.test(m.out)) return repair(q, [`The branch origin/${B} no longer merges with origin/${p.branch}. Merge origin/${p.branch} into your branch and solve the conflicts without losing either side.`])
    const commit = /^@head ([0-9a-f]{40,64})$/m.exec(m.out)?.[1]
    if (!m.ok || !commit) throw new Error(`The quest could not be put together with ${p.branch}: ${m.err}`)
    const starts = (q.starts ?? 0) + 1
    const r = await agent(p, "judge", q.id, { title: t3.titles.judge(q), base: `origin/${B}`, branch: `${B}-judge-${starts}`, media: q.media,
      message: files => prompts.judge(p, q, { tasks: tasksOf(q), known: known(p, q), files }) })
    if ("wait" in r) return wait(q, r)
    // Words that were added meanwhile made a new task, so this judge is one too early.
    if (get("project", p.id)?.archived || !move(q, { judge: r, commit, starts, why: undefined })) return halt(r)
    return
  }
  const r = q.judge
  const l = await patient(r)
  const now = fresh(q)
  if (get("project", q.project)?.archived || now?.state !== "judging" || !now.judge || !unchanged(now.judge, r)) return
  if (l.state === "busy") return void (l.link && l.link !== r.link && save("quest", { ...now, judge: { ...now.judge, link: l.link } }))
  const a = l.state === "done" && !limitHit(l) ? t3.answer<{ passed?: unknown; built?: unknown; evidence?: unknown; problems?: unknown; learned?: { memory?: unknown; skills?: unknown } }>(l.text) : undefined
  const evidence = texts(a?.evidence, 20, 500)
  if (!a || typeof a.passed !== "boolean" || (a.passed && !evidence.length)) return unusable(now, "judge", r, l, "The judge gave no verdict with proof")
  const judge = over(r, l.link)
  void settle(judge)
  if (!a.passed) {
    const problems = texts(a.problems, 10, 1_000)
    return repair({ ...now, judge }, problems.length ? problems : ["The judge did not say why."])
  }
  const built = clean(a.built, 600) || builtFrom(tasksOf(now))
  const learned = { memory: texts(a.learned?.memory, 8, 300), skills: list(a.learned?.skills, 4).map(s => ({ name: clean(s?.name, 60), text: clean(s?.text, 1_500) })).filter(s => s.name && s.text) }
  const next = move(now, { judge, built, evidence, learned, tries: 0, state: p.push === "alone" ? "pushing" : "push?", why: undefined })
  if (next?.state === "push?") about(next, "push", `Quest ${q.n} passed the judge: ${q.title}.${next.built ? ` ${next.built}` : ""} Press Push on the card to put it on ${p.branch}.`)
}

/** Back to the party, three rounds, and then to the God with what was tried. */
function repair(q: Kept, problems: string[]) {
  const found = [...(q.found ?? []), `Round ${q.round}: ${problems.join(" ")}`.slice(0, 1_500)]
  if (q.round >= ROUNDS)
    return stuck(q, `It did not pass in ${ROUNDS} rounds. Tried: ${tasksOf(q).map(t => t.summary ? `${t.title} (${t.summary.slice(0, 120)})` : t.title).join("; ").slice(0, 600)}. Still wrong: ${problems.join(" ")}`, { found, judge: q.judge })
  if (move(q, { state: "working", round: q.round + 1, found, judge: undefined, tries: 0, why: undefined }))
    addTask(q, { title: "Repair what the judge found", brief: problems.map(x => `- ${x}`).join("\n"), role: "repair", done_means: "Each of these is fixed and the checks pass." })
}

async function pushing(p: Project, q: Kept) {
  if (!q.commit) return void move(q, { state: "judging", judge: undefined })
  // Exactly the judged commit goes to the main branch. Git refuses when somebody else was faster, and then it is judged again.
  const r = await git(p, `git merge-base --is-ancestor "\${COMMIT:?}" "origin/$MAIN" && exit 0
git push -q origin "$COMMIT:refs/heads/$MAIN" && exit 0
git fetch -q origin; git merge-base --is-ancestor "origin/$MAIN" "$COMMIT" || echo @moved
exit 9`, { COMMIT: q.commit })
  if (!r.ready) return wait(q, `Git waits: ${r.err}`)
  if (!r.ok && /^@moved$/m.test(r.out)) return void move(q, { state: "judging", judge: undefined, why: `${p.branch} moved on, so it is judged once more.` })
  if (!r.ok) return stuck(q, `It could not be pushed: ${r.err}`)
  // It is on the main branch, whatever was pressed meanwhile.
  const now = fresh(q)!
  const built = now.built || builtFrom(tasksOf(now))
  save("quest", { ...now, built, state: "delivered", before: undefined, ended: Date.now(), why: undefined, closed: false, cleaned: false } as Kept)
  const proof = now.evidence?.slice(0, 3).map(e => `\n- ${e}`).join("") ?? ""
  about(now, "done", `Quest ${now.n} is delivered: ${now.title}.${built ? ` ${built}` : ""}${proof}`.trim())
  // Another God asked for it: its chat hears it too.
  const asker = now.by ? get("project", now.by) : undefined
  if (asker) tellChat(`told-${now.id}`, asker.id, `${p.name} delivered what was asked for: ${now.title}.${built ? ` ${built}` : ""}`.trim())
}

/** After a quest ended: the Leader is free, the threads are settled, and a delivered branch goes away. */
async function finish(q: Kept) {
  const p = get("project", q.project)
  if (p?.archived) return
  if (!q.closed) {
    if (q.state === "delivered") delivered(q, { ...q.learned, helped: q.helped })
    rested(q)
    q = save("quest", { ...fresh(q)!, closed: true } as Kept) as Kept
  }
  const runs = [q.leader, q.judge, ...tasksOf(q).map(t => t.run)].filter((r): r is Run => !!r)
  if (q.state === "stopped") {
    await Promise.all(runs.filter(r => !r.ended).map(halt))
    for (const t of tasksOf(q)) if (t.state === "running") save("task", { ...t, state: "waiting", run: t.run && over(t.run) })
    const now = fresh(q)
    if (now?.state !== "stopped") return
    q = save("quest", { ...now, leader: now.leader && over(now.leader), judge: now.judge && over(now.judge) } as Kept) as Kept
  }
  if (q.state === "delivered" && p) {
    const r = await git(p, `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B" "refs/remotes/origin/$B-*"); [ -z "$refs" ] || git push -q origin --delete $refs`, { B: branchOf(q) })
    if (!r.ok) throw new Error(`The branches of quest ${q.n} are still there: ${r.err}`)
  }
  await Promise.all(runs.map(settle))
  move(q, { cleaned: true })
}

async function step(q: Kept) {
  const p = get("project", q.project)
  if (!p) return stuck(q, "The workspace is gone.")
  if (p.archived) return
  if (q.state === "posted") return void claim(p, q)
  if (q.state === "planning") return planning(p, q)
  if (q.state === "working") return working(p, q)
  if (q.state === "judging") return judging(p, q)
  if (q.state === "pushing") return pushing(p, q)
  // A paused quest starts nothing, but what runs may still finish.
  if (q.state === "paused") for (const t of tasksOf(q)) if (t.state === "running") startTask(q.id, t.id)
}

// --- The engine ---

const busy = new Set<string>()
const fails = new Map<string, { n: number; until: number }>()
/** One step at a time for each thing, and longer pauses after each error. */
function once(key: string, f: () => unknown, failed: (why: string, n: number) => void) {
  if (busy.has(key) || (fails.get(key)?.until ?? 0) > Date.now()) return
  busy.add(key)
  Promise.resolve().then(f).then(() => void fails.delete(key), e => {
    const n = (fails.get(key)?.n ?? 0) + 1
    fails.set(key, { n, until: Date.now() + Math.min(60_000, 2_000 * 2 ** n) })
    console.error(key, message(e))
    failed(message(e), n)
  }).catch(e => console.error(key, e)).finally(() => busy.delete(key))
}

export function tick() {
  for (const p of all("project")) if (!p.archived) once(`god ${p.id}`, () => godStep(p), why => godFailed(p, why))
  for (const q of all("quest") as Kept[]) {
    if (get("project", q.project)?.archived) continue
    if (q.state === "delivered" || q.state === "stopped") {
      // After many tries it is left as it is: a branch too many harms nobody.
      if (!q.cleaned) once(`end ${q.id}`, () => finish(q), (_, n) => { if (n >= 30) move(q, { cleaned: true }) })
    } else if (["posted", "planning", "working", "judging", "pushing", "paused"].includes(q.state))
      once(`quest ${q.id}`, () => step(q), (why, n) => { if (n < 6) wait(fresh(q), why); else stuck(fresh(q) ?? q, why) })
  }
}

export async function engine(): Promise<never> {
  for (;;) {
    tick()
    await Bun.sleep(TICK_MS)
  }
}
