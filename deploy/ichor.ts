#!/usr/bin/env bun
/**
 * Ichor on the command line, for people and for agents: `bun deploy/ichor.ts help`.
 * The address is in ICHOR_URL, the key in ICHOR_KEY or ~/.config/ichor-app/key.
 */
import { existsSync, readFileSync } from "node:fs"
import { tell, type History } from "../src/history.ts"
import type { Message, Project, Quest, Server, Task } from "../src/types.ts"

const url = (process.env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, ""), file = `${process.env.HOME}/.config/ichor-app/key`
const key = (process.env.ICHOR_KEY ?? (existsSync(file) ? readFileSync(file, "utf8") : "")).trim()
const [what = "help", ...rest] = process.argv.slice(2)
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
type State = { version: string; projects: Project[]; quests: Quest[]; servers: (Server & { working: number })[] }
type Full = Quest & { tasks: Task[] }
const line = (q: Quest) => `Q${q.n} ${q.state}${q.why ? ` (${q.why})` : ""}: ${q.title}`
const theProject = async (name: string) => {
  const projects = (await api<State>("/api/state")).projects
  return projects.find(p => p.id === name)
    ?? projects.find(p => !p.archived && p.name.toLowerCase() === name.toLowerCase())
    ?? projects.find(p => p.name.toLowerCase() === name.toLowerCase())
    ?? fail(`There is no workspace named ${name}.`)
}
/** States in which nothing goes on without somebody. */
const waits = ["asking", "push?", "stuck", "paused", "delivered", "stopped"]

if (what === "state") {
  const s = await api<State>("/api/state")
  console.log(`Ichor ${s.version.slice(0, 9)}`)
  for (const x of s.servers) console.log(`  ${x.id}: ${!x.on ? "off" : x.load?.online ? `${x.working ? `${x.working} at work` : "free"}, ${x.load.load1.toFixed(1)} of ${x.load.cores} cores, ${x.load.freeGb.toFixed(0)} GB free` : `away ${x.load?.error ?? ""}`}`)
  for (const p of s.projects) {
    console.log(p.archived ? `${p.name} (archived)` : p.name)
    if (p.archived) continue
    for (const q of s.quests.filter(q => q.project === p.id && !["delivered", "stopped"].includes(q.state))) console.log(`  ${line(q)}`)
  }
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
    console.log(`${now.became?.kind ?? "done"}${now.became?.why ? `: ${now.became.why}` : ""}${q ? `\n${line(q)}` : ""}`)
    process.exit(0)
  }
  fail("The God has not dealt with it for ten minutes. It stays on its board.")
} else if (what === "quest") {
  const q = await api<Full>(`/api/quest/${rest[0]?.replace(/^q/i, "")}`)
  console.log(JSON.stringify(q, null, 2))
} else if (what === "watch") {
  let before = ""
  for (;;) {
    const q = await api<Full>(`/api/quest/${rest[0]?.replace(/^q/i, "")}`)
    const now = [line(q), ...q.tasks.map(t => `  T${t.n} ${t.state}${t.why ? ` (${t.why})` : ""}: ${t.title}`)].join("\n")
    if (now !== before) { console.log(`${new Date().toLocaleTimeString("en-GB")} ${now}`); before = now }
    if (waits.includes(q.state)) {
      if (q.state === "asking" && q.plan) console.log(`Plan: ${q.plan.summary}\nTaken for granted: ${q.plan.assumed.join("; ") || "nothing"}\nRisks: ${q.plan.risks.join("; ") || "none"}`)
      if (q.state === "delivered") console.log(`Commit ${q.commit}`)
      process.exit(q.state === "delivered" ? 0 : 3)
    }
    await Bun.sleep(3_000)
  }
} else if (["go", "push", "stop", "pause", "resume", "again", "anyway", "change", "add", "model"].includes(what)) {
  const [id, ...words] = rest
  console.log(line(await api<Quest>(`/api/quest/${id?.replace(/^q/i, "")}`, { what: what === "add" ? "say" : what, text: words.join(" ") })))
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
  console.log(`ichor state                      what runs, and where
ichor history [WORKSPACE] [--json]  quest times, retries and what changed
ichor say WORKSPACE TEXT|-       write to the God, and wait for what became of it
ichor watch Q                    follow a quest until it is delivered (exit 0) or needs somebody (exit 3)
ichor quest Q                    everything about a quest, as JSON
ichor go|push|stop|pause|resume|again Q
ichor anyway Q                   start a quest now without waiting for overlapping quests
ichor change Q TEXT              ask for another plan
ichor add Q TEXT                 add something to a running quest
ichor model Q MODEL              choose another model for a waiting quest
ichor live COMMIT                wait until this commit runs on beta`)
  process.exit(what === "help" ? 0 : 2)
}
