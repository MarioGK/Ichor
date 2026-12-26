#!/usr/bin/env bun
/**
 * Ichor on the command line, for people and for agents: `bun deploy/ichor.ts help`.
 * The address is in ICHOR_URL, the key in ICHOR_KEY or ~/.config/ichor-app/key.
 */
import { existsSync, readFileSync } from "node:fs"
import { tell, type History } from "../src/history.ts"
import { eta, say, shownQuestions, stateWord, taskSay, whoLabel, usual, type QuestEta, type Status, type StatusGroup, type Usual } from "../src/status.ts"
import type { Message, Project, Quest, Question, Server, Task } from "../src/types.ts"

export type QuestWithSay = Quest & { say?: Status; eta?: QuestEta }
export type State = { version: string; projects: Project[]; quests: QuestWithSay[]; servers: (Server & { working: number })[]; /** What each workshop compiles and tests, and since when. */ shops?: { server: string; what: string; since: number }[] }
export type Full = QuestWithSay & { tasks: Task[] }

/** States in which nothing goes on without somebody. */
export const waits = ["asking", "push?", "stuck", "paused", "delivered", "stopped"]

const GROUP_ORDER: Record<StatusGroup, number> = { you: 0, run: 1, wait: 2, done: 3 }

/** Present first line of a quest without the raw reason in brackets. */
export const questLine = (q: Pick<Quest, "n" | "state" | "title">) => `Q${q.n} ${stateWord(q.state)}: ${q.title}`

/** Uses the server's `say` when present, or computes it locally for older servers. */
export function statusOf(q: QuestWithSay, tasks: Task[] = [], proj?: Project, peers: Quest[] = []): Status {
  if (q.say) return q.say
  const title = (n: number) => peers.find(o => o.project === q.project && o.n === n)?.title
  return say(q, tasks, {
    ask: proj?.push === "ask",
    live: !!proj?.live,
    archived: !!proj?.archived,
    title,
  })
}

function rawTaskWhy(t: Task, q: Quest): string | undefined {
  if (t.why) return t.why
  if (t.tried?.length) return t.tried.at(-1)
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.n === t.n && (e.what === "again" || e.what === "lost") && e.why) return e.why
  }
  return undefined
}

/** Uses the server's `eta` when present, or computes it locally when history is supplied. */
export function etaOf(
  q: QuestWithSay,
  tasks: Task[] = [],
  proj?: Project,
  usualMap?: Usual,
  now?: number,
): QuestEta | undefined {
  if (q.eta) return q.eta
  if (!usualMap) return undefined
  return eta(q, tasks, usualMap, {
    now,
    live: !!proj?.live,
    archived: !!proj?.archived,
  })
}

const formatEtaLine = (est: QuestEta) => est.longer ? `${est.text} (${est.longer})` : est.text

/** Formats `ichor state` output without a server. Needs-owner quests come first, then running, then waiting. */
export function formatState(s: State, opts: { now?: number } = {}): string {
  const lines: string[] = [`Ichor ${s.version.slice(0, 9)}`]
  for (const x of s.servers) {
    lines.push(`  ${x.id}: ${!x.on ? "off" : x.load?.online ? `${x.working ? `${x.working} at work` : "free"}, ${x.load.load1.toFixed(1)} of ${x.load.cores} cores, ${x.load.freeGb.toFixed(0)} GB free` : `away ${x.load?.error ?? ""}`}`)
    const job = s.shops?.find(j => j.server === x.id)
    if (job) lines.push(`    Workshop: ${job.what}, for ${Math.max(0, Math.round(((opts.now ?? Date.now()) - job.since) / 60_000))} min`)
  }
  for (const p of s.projects) {
    lines.push(p.archived ? `${p.name} (archived)` : p.name)
    if (p.archived) continue
    const projectQuests = s.quests.filter(q => q.project === p.id)
    const fallbackUsual = projectQuests.some(q => !["delivered", "stopped"].includes(q.state) && !q.eta)
      ? usual(projectQuests, [], p.id, { live: !!p.live })
      : undefined
    const open = projectQuests
      .filter(q => !["delivered", "stopped"].includes(q.state))
      .map(q => ({ q, st: statusOf(q, [], p, projectQuests), est: etaOf(q, [], p, fallbackUsual, opts.now) }))
      .sort((a, b) => GROUP_ORDER[a.st.group] - GROUP_ORDER[b.st.group])
    for (const { q, st, est } of open) {
      lines.push(`  ${questLine(q)}`)
      lines.push(`    Now: ${st.now}`)
      lines.push(`    Next: ${st.next}`)
      lines.push(`    You: ${st.you}`)
      if (est) lines.push(`    ETA: ${formatEtaLine(est)}`)
    }
  }
  return lines.join("\n")
}

/** Formats open questions on a quest in full for `watch` and `answer`. */
export function formatQuestions(q: Pick<Quest, "questions">, now?: number): string[] {
  const open = shownQuestions(q, now)
  const lines: string[] = []
  for (const item of open) {
    lines.push(`  Question ${item.n} (${whoLabel(item.who, item.task)}):`)
    for (let i = 0; i < item.parts.length; i++) {
      const p = item.parts[i]!
      const prefix = item.parts.length > 1 ? `${i + 1}. ` : ""
      const multi = p.multi && p.choices.length ? " (pick one or more)" : ""
      lines.push(`    ${prefix}${p.text}${multi}`)
      for (const c of p.choices) lines.push(`      - ${c}`)
    }
    if (item.secret) lines.push("    Put keys and passwords in Ichor's settings, not in this conversation.")
  }
  return lines
}

/** Formats one snapshot of `ichor watch Q`. Contains no running time so change comparison stays stable. */
export function formatWatch(q: Full, opts: { details?: boolean; project?: Project; peers?: Quest[]; usualMap?: Usual; now?: number } = {}): string {
  const st = statusOf(q, q.tasks, opts.project, opts.peers)
  const est = etaOf(q, q.tasks, opts.project, opts.usualMap, opts.now)
  const lines: string[] = [
    questLine(q),
    `  Now: ${st.now}`,
    `  Next: ${st.next}`,
    `  You: ${st.you}`,
  ]
  if (est) lines.push(`  ETA: ${formatEtaLine(est)}`)
  if (opts.details && q.why) lines.push(`  Why: ${q.why}`)
  for (const qLine of formatQuestions(q)) lines.push(qLine)
  for (const t of q.tasks) {
    const ts = taskSay(t, q, q.tasks)
    lines.push(`  T${t.n} ${t.state}: ${ts.title}${ts.again ? ` — ${ts.again}` : ""}`)
    if (opts.details) {
      const raw = rawTaskWhy(t, q)
      if (raw) lines.push(`    Why: ${raw}`)
    }
  }
  return lines.join("\n")
}

export const HELP = `ichor state                      what runs, and where
ichor history [WORKSPACE] [--json]  quest times, retries and what changed
ichor say WORKSPACE TEXT|-       write to the God, and wait for what became of it
ichor watch Q [--details]        follow a quest until it is delivered (exit 0) or needs somebody (exit 3); --details adds raw reasons
ichor quest Q                    everything about a quest, as JSON
ichor answer Q [N] TEXT          answer an open question on a quest
ichor go|push|stop|pause|resume|again Q
ichor anyway Q                   start a quest now without waiting for overlapping quests
ichor change Q TEXT              ask for another plan
ichor add Q TEXT                 add something to a running quest
ichor join Q N                   put quest Q into quest N, which does both then; again Q takes it out
ichor model Q MODEL              choose another model for a waiting quest
ichor landed Q COMMIT [TEXT]     its work is on main already, put there by hand: end the quest as live, with what the owner gets
ichor live COMMIT                wait until this commit runs on beta`

async function main(argv: string[]) {
  const url = (process.env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, "")
  const file = `${process.env.HOME}/.config/ichor-app/key`
  const key = (process.env.ICHOR_KEY ?? (existsSync(file) ? readFileSync(file, "utf8") : "")).trim()
  const [what = "help", ...rest] = argv
  const fail = (text: string, code = 1): never => { console.error(text); process.exit(code) }

  async function api<T>(path: string, body?: unknown): Promise<T> {
    if (!key) fail(`There is no key. Write it to ${file}.`, 2)
    // A deployment takes a second or two, and must not end somebody's watch. Only reading is repeated.
    for (let n = 0; ; n++) {
      const r = await fetch(url + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) }).catch(e => e as Error)
      if (r instanceof Response && r.ok) return (await r.json()) as T
      const again = !body && n < 30 && (r instanceof Error || r.status >= 500)
      if (!again) return fail(r instanceof Error ? `Ichor does not answer: ${r.message}` : `Ichor says ${r.status}: ${(await r.text()).slice(0, 500)}`)
      await Bun.sleep(2_000)
    }
  }
  const theProject = async (name: string) => {
    const projects = (await api<State>("/api/state")).projects
    return projects.find(p => p.id === name)
      ?? projects.find(p => !p.archived && p.name.toLowerCase() === name.toLowerCase())
      ?? projects.find(p => p.name.toLowerCase() === name.toLowerCase())
      ?? fail(`There is no workspace named ${name}.`)
  }

  if (what === "state") {
    const s = await api<State>("/api/state")
    console.log(formatState(s))
  } else if (what === "say") {
    const [name, ...words] = rest, text = words.join(" ") === "-" ? await Bun.stdin.text() : words.join(" ")
    if (!name || !text.trim()) fail("ichor say WORKSPACE TEXT, or - to read the text from the input", 2)
    const m = await api<Message>("/api/say", { project: (await theProject(name!)).id, text })
    console.log(`message ${m.id}`)
    // What became of it: the God answers in seconds, unless every server is full.
    for (const end = Date.now() + 600_000; Date.now() < end; await Bun.sleep(2_000)) {
      const now = await api<Message>(`/api/message/${m.id}`)
      if (now.note !== "done") continue
      const q = now.became?.quest ? await api<Full>(`/api/quest/${now.became.quest}`) : undefined
      console.log(`${now.became?.kind ?? "done"}${now.became?.why ? `: ${now.became.why}` : ""}${q ? `\n${questLine(q)}` : ""}`)
      process.exit(0)
    }
    fail("The God has not dealt with it for ten minutes. It stays on its board.")
  } else if (what === "quest") {
    const q = await api<Full>(`/api/quest/${rest[0]?.replace(/^q/i, "")}`)
    console.log(JSON.stringify(q, null, 2))
  } else if (what === "watch") {
    const details = rest.includes("--details")
    const ref = rest.find(a => a !== "--details")?.replace(/^q/i, "")
    let before = ""
    for (;;) {
      const q = await api<Full>(`/api/quest/${ref}`)
      const now = formatWatch(q, { details })
      if (now !== before) { console.log(`${new Date().toLocaleTimeString("en-GB")} ${now}`); before = now }
      if (waits.includes(q.state) || shownQuestions(q).length > 0) {
        if (q.state === "asking" && q.plan) console.log(`Plan: ${q.plan.summary}\nTaken for granted: ${q.plan.assumed.join("; ") || "nothing"}\nRisks: ${q.plan.risks.join("; ") || "none"}`)
        if (q.state === "delivered") console.log(`Commit ${q.commit}`)
        process.exit(q.state === "delivered" ? 0 : 3)
      }
      await Bun.sleep(3_000)
    }
  } else if (what === "answer") {
    const [rawRef, ...words] = rest
    const ref = rawRef?.replace(/^q/i, "")
    if (!ref) fail("ichor answer Q [N] TEXT", 2)
    const q = await api<Full>(`/api/quest/${ref}`)
    const open: Question[] = shownQuestions(q)
    if (!open.length) fail("This quest has no open question.")
    let picked: Question | undefined
    let answerText = ""
    if (open.length === 1) {
      picked = open[0]!
      const first = words[0] ?? ""
      if (words.length >= 2 && (first === picked.id || first === `#${picked.n}`)) {
        answerText = words.slice(1).join(" ").trim()
      } else {
        answerText = words.join(" ").trim()
      }
      if (!answerText) fail("ichor answer Q [N] TEXT", 2)
    } else {
      const first = words[0] ?? ""
      const numMatch = /^#?(\d+)$/.exec(first)
      picked = open.find(x => x.id === first) ?? (numMatch ? open.find(x => x.n === Number(numMatch[1])) : undefined)
      answerText = picked ? words.slice(1).join(" ").trim() : ""
      if (!picked || !answerText) {
        console.error(`Several questions are open on Q${q.n}. Give the question number before your answer: ichor answer Q${q.n} N TEXT`)
        console.error(formatQuestions(q).join("\n"))
        process.exit(2)
      }
    }
    const updated = await api<QuestWithSay>(`/api/quest/${ref}`, { what: "answer", question: picked.id, text: answerText })
    console.log(questLine(updated))
  } else if (["go", "push", "stop", "pause", "resume", "again", "anyway", "change", "add", "model", "join"].includes(what)) {
    const [id, ...words] = rest
    console.log(questLine(await api<QuestWithSay>(`/api/quest/${id?.replace(/^q/i, "")}`, { what: what === "add" ? "say" : what, text: words.join(" ") })))
  } else if (what === "landed") {
    const [id, commit, ...words] = rest
    if (!id || !commit) fail("ichor landed Q COMMIT [what the owner gets]", 2)
    console.log(questLine(await api<QuestWithSay>(`/api/quest/${id!.replace(/^q/i, "")}`, { what: "landed", commit, text: words.join(" ") })))
  } else if (what === "history") {
    const asJson = rest.includes("--json")
    const name = rest.find(a => a !== "--json")
    type One = { project: Project; history: History }
    if (name) {
      const proj = await theProject(name)
      const data = await api<One>(`/api/history?project=${encodeURIComponent(proj.id)}`)
      console.log(asJson ? JSON.stringify(data, null, 2) : `${data.project.name}\n${tell(data.history)}`)
    } else {
      const list = await api<One[]>("/api/history")
      if (asJson) console.log(JSON.stringify(list, null, 2))
      else if (!list.length) console.log("No workspaces yet.")
      else console.log(list.map(x => `${x.project.name}\n${tell(x.history)}`).join("\n\n"))
    }
  } else if (what === "live") {
    const want = rest[0] ?? ""
    if (!/^[0-9a-f]{7,64}$/.test(want)) fail("ichor live COMMIT", 2)
    for (const end = Date.now() + 240_000; Date.now() < end; await Bun.sleep(1_000)) {
      const v = await fetch(`${url}/health`).then(r => r.json() as Promise<{ version: string }>).catch(() => undefined)
      if (v?.version.startsWith(want)) { console.log(`${want.slice(0, 9)} is live`); process.exit(0) }
    }
    fail(`${want.slice(0, 9)} is not live after four minutes. Look at: ssh beta /usr/local/bin/container logs ichor-app`)
  } else {
    console.log(HELP)
    process.exit(what === "help" ? 0 : 2)
  }
}

if (import.meta.main) await main(process.argv.slice(2))
