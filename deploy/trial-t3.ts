/** A make-believe T3 Code: a program that answers as the real one, and asks the trial what its agents say. */


// --- Make-believe T3 Code CLI ---

export type Turn = {
  thread: string
  title: string
  model: string
  message: string
  branch: string
  worktree: string
  turn: number
  /** Writes a file inside the thread's worktree. */
  write: (relPath: string, content: string | Uint8Array) => void
  /** Commits everything in the worktree and pushes to origin/<branch>. */
  ship: (msg?: string) => string
  /** Runs git inside the thread's worktree. */
  git: (...args: string[]) => string
}

export type Reply = string | { text: string; status?: "completed" | "failed" | "running"; error?: unknown; pendingRequestCount?: number }
export type Agent = (t: Turn) => Reply | Promise<Reply>
export type Step = Agent | Reply

/** Formats a value inside a ```json fence, as agents answer Ichor. */
export const json = (v: unknown) => `\`\`\`json\n${JSON.stringify(v)}\n\`\`\``

/** First call runs the first step, second call the second, and so on. */
export function seq(...steps: Step[]): Agent {
  let i = 0
  return t => {
    const s = steps[i++]
    if (s === undefined) throw new Error(`No answer left for "${t.title}" (call #${i}).`)
    return typeof s === "function" ? s(t) : s
  }
}

export type RoleMap = Partial<Record<"god" | "leader" | "builder" | "tester" | "scout" | "repair" | "judge" | "check" | "care" | "any", Step | Step[]>>

/** Routes each turn by the tag in its thread title. A list of steps is played in order. */
export function byRole(map: RoleMap): Agent {
  const handlers: Record<string, Agent> = {}
  for (const [k, v] of Object.entries(map)) {
    if (v === undefined) continue
    handlers[k] = Array.isArray(v) ? seq(...v) : typeof v === "function" ? v : () => v
  }
  const roleOf = (title: string) => {
    if (title.startsWith("[GOD]")) return "god"
    if (title.startsWith("[CARE]")) return "care"
    if (title.includes("[LEADER]")) return "leader"
    if (title.includes("[ANGEL") || title.includes("[JUDGE")) return "judge"
    if (title.includes("[CHECK]") || title.includes("[HELPER]")) return "check"
    if (title.includes("[REPAIR]")) return "repair"
    if (title.includes("[TESTER]")) return "tester"
    if (title.includes("[SCOUT]")) return "scout"
    if (title.includes("[BUILDER]")) return "builder"
    return "any"
  }
  return t => {
    // A repair in the thread of the builder: it takes in the quest's branch first, as it is told, and then repairs.
    const together = /are together now on (origin\/ichor\/q\d+)/.exec(t.message)?.[1]
    if (together) {
      t.git("fetch", "-q", "origin")
      t.git("merge", "-q", "--no-edit", together)
    }
    const fn = (together ? handlers.repair : undefined) ?? handlers[roleOf(t.title)] ?? handlers.any
    if (!fn) throw new Error(`No handler for "${t.title}".`)
    return fn(t)
  }
}

export const FAKE_T3 = `import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
const home = process.env.T3CODE_HOME!
const threadsDir = \`\${home}/threads\`, worktreesDir = \`\${home}/worktrees\`, sessionsDir = \`\${home}/sessions\`
const projectsFile = \`\${home}/projects.json\`, urlFile = \`\${home}/agent.url\`, refuseFile = \`\${home}/refuse-settle.json\`, refuseCfgFile = \`\${home}/refuse-configure.json\`, limitsFile = \`\${home}/limits.json\`
const stateDbFile = \`\${home}/userdata/statev2.sqlite\`
mkdirSync(threadsDir, { recursive: true })
mkdirSync(worktreesDir, { recursive: true })
mkdirSync(sessionsDir, { recursive: true })
mkdirSync(\`\${home}/userdata\`, { recursive: true })

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const flags = (name: string) => { const out: string[] = []; for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]!); return out }
const providerOpt: Record<string, string> = { claudeAgent: "effort", antigravity: "thought_level", opencode: "variant", codex: "reasoningEffort" }
const optionsOf = (provider: string) => {
  const want = providerOpt[provider] ?? "effort"
  const kept: { id: string; value: string }[] = []
  for (const raw of flags("--option")) {
    const eq = raw.indexOf("=")
    if (eq <= 0) continue
    const id = raw.slice(0, eq), value = raw.slice(eq + 1)
    if (id === want && value) kept.push({ id, value })
  }
  return kept.slice(-1)
}
const atomicWrite = (path: string, data: unknown) => { const tmp = \`\${path}.\${process.pid}.\${Math.random().toString(36).slice(2)}\`; writeFileSync(tmp, JSON.stringify(data)); renameSync(tmp, path) }
const threadPath = (id: string) => \`\${threadsDir}/\${id}.json\`
const readThread = (id: string) => { const p = threadPath(id); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined }
const readInput = async (arg: string | undefined) => arg === "-" ? await Bun.stdin.text() : (arg ?? "")
const readProjects = (): { id?: string; dir: string; title: string }[] => existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")) : []
const bgTasks = (v: unknown) => Array.isArray(v)
  ? v
  : typeof v === "number" && Number.isFinite(v) && v > 0
    ? Array.from({ length: Math.floor(v) }, (_, i) => ({ id: "bg-" + (i + 1) }))
    : []

async function askAgent(payload: Record<string, unknown>, onFail?: () => void) {
  const endpoint = readFileSync(urlFile, "utf8").trim()
  const r = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  if (!r.ok) { onFail?.(); console.error(await r.text()); process.exit(1) }
  return await r.json() as { text?: string; status?: string; error?: unknown; pendingRequestCount?: number }
}

const [cmd, sub] = args
if (cmd === "project" && sub === "add") {
  const dir = args[2]!, title = flag("--title") ?? ""
  if (existsSync(process.env.T3CODE_HOME + "/refuses")) { console.error("ERROR  This T3 Code says something new for '" + dir + "'."); process.exit(1) }
  const list = readProjects()
  if (list.some(p => p.dir === dir)) { console.error("ERROR  An active project already exists for '" + dir + "'."); process.exit(1) }
  const id = \`proj-\${crypto.randomUUID().slice(0, 8)}\`
  list.push({ id, dir, title })
  atomicWrite(projectsFile, list)
  const db = new Database(stateDbFile, { create: true })
  try {
    db.run("CREATE TABLE IF NOT EXISTS projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT)")
    db.run("INSERT INTO projection_projects (project_id, title, workspace_root, deleted_at, archived_at) VALUES (?, ?, ?, NULL, NULL) ON CONFLICT(project_id) DO UPDATE SET title=excluded.title, workspace_root=excluded.workspace_root", [id, title, dir])
  } finally { db.close() }
  process.exit(0)
}

if (cmd === "thread" && sub === "list") {
  if (existsSync(process.env.T3CODE_HOME + "/refuses")) process.exit(1)
  const project = flag("--project")
  const projects = readProjects()
  const matchedProj = project ? projects.find(p => p.dir === project || p.id === project) : undefined
  const out = []
  for (const name of readdirSync(threadsDir)) {
    if (!name.endsWith(".json")) continue
    const d = JSON.parse(readFileSync(\`\${threadsDir}/\${name}\`, "utf8"))
    if (project) {
      const hit = d.projectDir === project
        || (d.projectId && d.projectId === project)
        || (matchedProj && ((matchedProj.dir && d.projectDir === matchedProj.dir) || (matchedProj.id && d.projectId === matchedProj.id)))
      if (!hit) continue
    }
    const proj = projects.find(p => (d.projectId && p.id === d.projectId) || (d.projectDir && p.dir === d.projectDir))
    out.push({
      threadId: d.threadId,
      projectId: d.projectId || proj?.id || "",
      title: d.title,
      status: d.status,
      link: d.link,
      createdAt: d.createdAt ?? d.updatedAt,
      updatedAt: d.updatedAt,
      settled: !!d.settled,
      pendingBackgroundTasks: bgTasks(d.pendingBackgroundTasks),
      waitingForInput: !!d.waitingForInput || (d.pendingRequestCount ?? 0) > 0,
      blockedOnThreadWait: !!d.blockedOnThreadWait,
      pinned: !!d.pinned,
      snoozed: !!d.snoozed,
      parentThreadId: d.parentThreadId ?? null,
    })
  }
  console.log(JSON.stringify(out))
  process.exit(0)
}

if (cmd === "thread" && sub === "show") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const n = Number(flag("--messages") ?? 0)
  const messages = n > 0 ? (d.messages ?? []).slice(-n) : []
  console.log(JSON.stringify({
    thread: { threadId: d.threadId, status: d.status, link: d.link, branch: d.branch, updatedAt: d.updatedAt, runCount: d.runCount ?? 1, pendingRequestCount: d.pendingRequestCount ?? 0, pendingBackgroundTasks: bgTasks(d.pendingBackgroundTasks) },
    messages,
    ...(d.error !== undefined ? { error: d.error } : {}),
  }))
  process.exit(0)
}

if (cmd === "auth" && sub === "session" && args[2] === "issue") {
  const sessionId = \`ses-\${crypto.randomUUID().slice(0, 12)}\`, token = \`tok-\${crypto.randomUUID()}\`, subject = flag("--subject") ?? ""
  atomicWrite(\`\${sessionsDir}/\${sessionId}.json\`, { sessionId, token, subject })
  console.log(JSON.stringify({ sessionId, token, subject, scopes: flags("--scope") }))
  process.exit(0)
}

if (cmd === "auth" && sub === "session" && args[2] === "revoke") {
  const sid = args[3]
  const p = \`\${sessionsDir}/\${sid}.json\`
  if (sid && existsSync(p)) {
    const { rmSync } = await import("node:fs")
    rmSync(p, { force: true })
  }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "mcp" && sub === "url") {
  const srv = process.env.ICHOR_TRIAL_SERVER ? \`?server=\${encodeURIComponent(process.env.ICHOR_TRIAL_SERVER)}\` : ""
  const mcpUrl = readFileSync(urlFile, "utf8").trim().replace(/\\/turn$/, \`/mcp\${srv}\`)
  console.error("Hint: authenticate with a scoped mcp-client bearer token.")
  console.log(JSON.stringify({ url: mcpUrl }))
  process.exit(0)
}

if (cmd === "usage" && sub === "limits") {
  console.log(existsSync(limitsFile) ? readFileSync(limitsFile, "utf8") : JSON.stringify({ readAt: new Date().toISOString(), cached: true, accounts: [] }))
  process.exit(0)
}

if (cmd === "thread" && sub === "configure") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const nextProvider = flag("--provider"), nextModel = flag("--model")
  if (!nextProvider && !nextModel) {
    console.log(JSON.stringify({ instanceId: d.provider, model: d.model, ...(d.options?.length ? { options: d.options } : {}) }))
    process.exit(0)
  }
  const refCfg: string[] = existsSync(refuseCfgFile) ? JSON.parse(readFileSync(refuseCfgFile, "utf8")) : []
  if (refCfg.includes(id) || refCfg.includes("*")) {
    console.error("Cannot reconfigure thread with another provider")
    process.exit(1)
  }
  const provider = nextProvider ?? d.provider, model = nextModel ?? d.model, opts = optionsOf(provider), effort = opts[0]?.value ?? ""
  d.provider = provider; d.model = model; d.options = opts; d.effort = effort
  d.fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ instanceId: d.provider, model: d.model, ...(d.options?.length ? { options: d.options } : {}) }))
  process.exit(0)
}

if (cmd === "thread" && sub === "settle") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  if (["running", "starting", "queued", "preparing", "waiting"].includes(d.status)) {
    console.error("Cannot settle thread: thread is currently running")
    process.exit(1)
  }
  const rules: Record<string, { left: number; why?: string }> = existsSync(refuseFile) ? JSON.parse(readFileSync(refuseFile, "utf8")) : {}
  const rule = rules[id]
  if (rule && (rule.left < 0 || rule.left > 0)) {
    if (rule.left > 0) {
      rule.left--
      if (rule.left === 0) delete rules[id]
      atomicWrite(refuseFile, rules)
    }
    d.pendingBackgroundTasks = [{ id: "bg-1" }]
    atomicWrite(threadPath(id), d)
    console.error(rule.why ?? "Cannot settle thread: still running background agents or commands")
    process.exit(1)
  }
  d.settled = true
  d.pendingBackgroundTasks = []
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "unsettle") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.settled = false
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "start") {
  const projectDir = args[2]!, message = await readInput(args[3])
  const title = flag("--title") ?? "", provider = flag("--provider") ?? "", model = flag("--model") ?? "", opts = optionsOf(provider), effort = opts[0]?.value ?? ""
  const base = flag("--worktree") ?? "HEAD", branch = flag("--branch") ?? ""
  const fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  const threadId = \`thr-\${crypto.randomUUID().slice(0, 12)}\`
  const worktree = \`\${worktreesDir}/\${threadId}\`
  const wtScript = \`set -e
exec 9>"$DIR.lock"; flock -w 150 9
old=$(git -C "$DIR" worktree list --porcelain | awk -v b="refs/heads/$BRANCH" '$1=="worktree"{w=$2} $1=="branch" && $2==b{print w; exit}')
[ -z "$old" ] || git -C "$old" checkout -q --detach 2>/dev/null || true
git -C "$DIR" worktree add -q -B "$BRANCH" "$WT" "$BASE"\`
  const wt = Bun.spawnSync(["bash", "-c", wtScript], { env: { ...process.env, DIR: projectDir, BRANCH: branch, WT: worktree, BASE: base }, stdout: "pipe", stderr: "pipe" })
  if (wt.exitCode !== 0) { console.error(new TextDecoder().decode(wt.stderr) || "worktree add failed"); process.exit(1) }
  const proj = readProjects().find(p => p.dir === projectDir)
  const nowIso = new Date().toISOString()
  const doc: any = {
    threadId, projectId: proj?.id ?? "", projectDir, title, provider, model, options: opts, effort, fullModel, branch, worktree,
    link: \`t3://trial/\${threadId}\`, status: "running", createdAt: nowIso, updatedAt: nowIso, runCount: 1, pendingRequestCount: 0,
    pendingBackgroundTasks: [],
    waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false, parentThreadId: null,
    messages: [{ role: "user", runId: \`run-\${threadId}:ordinal:1\`, text: message }],
  }
  atomicWrite(threadPath(threadId), doc)
  const reply = await askAgent({ thread: threadId, title, model: fullModel, message, branch, worktree, turn: 1 }, () => { rmSync(threadPath(threadId), { force: true }) })
  doc.status = reply.status ?? "completed"
  doc.error = reply.error
  doc.pendingRequestCount = reply.pendingRequestCount ?? 0
  doc.waitingForInput = doc.pendingRequestCount > 0
  if (doc.status !== "running" ? reply.text !== undefined : reply.text) doc.messages.push({ role: "assistant", runId: \`run-\${threadId}:ordinal:1\`, text: reply.text })
  doc.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(threadId), doc)
  console.log(JSON.stringify({ threadId }))
  process.exit(0)
}

if (cmd === "thread" && sub === "send") {
  const id = args[2]!, message = await readInput(args[3]), d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const refusal = threadPath(id) + ".refuse-send"
  if (existsSync(refusal)) {
    const attempts = Number(readFileSync(refusal, "utf8"))
    writeFileSync(refusal, String(attempts + 1))
    console.error("Trial rejected the Leader message.")
    process.exit(1)
  }
  d.runCount = (d.runCount ?? 1) + 1
  d.messages.push({ role: "user", runId: \`run-\${id}:ordinal:\${d.runCount}\`, text: message })
  d.status = "running"
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  const reply = await askAgent({ thread: id, title: d.title, model: d.fullModel, message, branch: d.branch, worktree: d.worktree, turn: d.runCount })
  d.status = reply.status ?? "completed"
  d.error = reply.error
  d.pendingRequestCount = reply.pendingRequestCount ?? 0
  if (d.status !== "running" && reply.text !== undefined) d.messages.push({ role: "assistant", runId: \`run-\${id}:ordinal:\${d.runCount}\`, text: reply.text })
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

console.error(\`Unknown trial t3 command: \${args.join(" ")}\`)
process.exit(1)
`

// In-process handler for turns coming from the make-believe t3 CLI.
export type RecordedTurn = { thread: string; title: string; model: string; message: string; branch: string; worktree: string; turn: number }
