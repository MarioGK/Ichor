/**
 * Shared make-believe T3 Code CLI, local bare Git repository helper, and in-process agent server.
 * Used by both deploy/trial.ts and deploy/tests/inside.ts so trial and full-stack tests run the
 * exact same fake T3 Code implementation without copying it.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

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

export type RecordedTurn = {
  thread: string
  title: string
  model: string
  message: string
  branch: string
  worktree: string
  turn: number
}

export type Reply =
  | string
  | {
    text: string
    status?: "completed" | "failed" | "running"
    error?: unknown
    pendingRequestCount?: number
  }

export type Agent = (t: Turn) => Reply | Promise<Reply>
export type Step = Agent | Reply

export type RoleMap = Partial<
  Record<"god" | "leader" | "builder" | "tester" | "scout" | "repair" | "judge" | "check" | "care" | "any", Step | Step[]>
>

export type FakeThreadDoc = {
  threadId: string
  projectDir: string
  title: string
  provider: string
  model: string
  effort: string
  fullModel: string
  branch: string
  worktree: string
  link: string
  status: string
  updatedAt: string
  runCount: number
  pendingRequestCount: number
  settled?: boolean
  pendingBackgroundTasks?: number
  error?: unknown
  messages: { role: "user" | "assistant"; runId?: string; text: string }[]
}

/** Runs git synchronously and returns stdout, throwing on non-zero exit. */
export function gitCmd(args: string[], cwd?: string, env?: Record<string, string>): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: env ? { ...process.env, ...env } : undefined, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out
}

/** Creates a local bare Git repository seeded with `files` on branch `main`. */
export function makeBareRepo(
  reposDir: string,
  id: string | number,
  files: Record<string, string | Uint8Array> = { "README.md": "# Trial\n" },
  gitEnv?: Record<string, string>,
): string {
  const bare = join(reposDir, `repo-${id}.git`)
  const seed = join(reposDir, `seed-${id}`)
  mkdirSync(reposDir, { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", bare], undefined, gitEnv)
  gitCmd(["clone", "-q", bare, seed], undefined, gitEnv)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(seed, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitCmd(["add", "-A"], seed, gitEnv)
  gitCmd(["commit", "-q", "-m", "Initial commit"], seed, gitEnv)
  gitCmd(["push", "-q", "-u", "origin", "main"], seed, gitEnv)
  rmSync(seed, { recursive: true, force: true })
  return bare
}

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
    const fn = handlers[roleOf(t.title)] ?? handlers.any
    if (!fn) throw new Error(`No handler for "${t.title}".`)
    return fn(t)
  }
}

export const FAKE_T3 = `import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
const home = process.env.T3CODE_HOME!
const threadsDir = \`\${home}/threads\`, worktreesDir = \`\${home}/worktrees\`
const projectsFile = \`\${home}/projects.json\`, urlFile = \`\${home}/agent.url\`, refuseFile = \`\${home}/refuse-settle.json\`
mkdirSync(threadsDir, { recursive: true })
mkdirSync(worktreesDir, { recursive: true })

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const flags = (name: string) => { const out: string[] = []; for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]!); return out }
const effortOf = () => flags("--option").find(x => x.startsWith("effort="))?.slice(7) ?? ""
const atomicWrite = (path: string, data: unknown) => { const tmp = \`\${path}.\${process.pid}.\${Math.random().toString(36).slice(2)}\`; writeFileSync(tmp, JSON.stringify(data)); renameSync(tmp, path) }
const threadPath = (id: string) => \`\${threadsDir}/\${id}.json\`
const readThread = (id: string) => { const p = threadPath(id); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined }
const readInput = async (arg: string | undefined) => arg === "-" ? await Bun.stdin.text() : (arg ?? "")

async function askAgent(payload: Record<string, unknown>) {
  const endpoint = readFileSync(urlFile, "utf8").trim()
  const r = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  if (!r.ok) { console.error(await r.text()); process.exit(1) }
  return await r.json() as { text?: string; status?: string; error?: unknown; pendingRequestCount?: number }
}

const [cmd, sub] = args
if (cmd === "project" && sub === "add") {
  const dir = args[2]!, title = flag("--title") ?? ""
  const list: { dir: string; title: string }[] = existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")) : []
  if (list.some(p => p.dir === dir)) { console.error("ProjectAlreadyExists"); process.exit(1) }
  list.push({ dir, title })
  atomicWrite(projectsFile, list)
  process.exit(0)
}

if (cmd === "thread" && sub === "list") {
  const project = flag("--project")
  const out = []
  for (const name of readdirSync(threadsDir)) {
    if (!name.endsWith(".json")) continue
    const d = JSON.parse(readFileSync(\`\${threadsDir}/\${name}\`, "utf8"))
    if (project && d.projectDir !== project) continue
    out.push({ threadId: d.threadId, title: d.title, status: d.status, link: d.link, updatedAt: d.updatedAt, settled: !!d.settled, pendingBackgroundTasks: d.pendingBackgroundTasks ?? 0 })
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
    thread: { threadId: d.threadId, status: d.status, link: d.link, branch: d.branch, updatedAt: d.updatedAt, runCount: d.runCount ?? 1, pendingRequestCount: d.pendingRequestCount ?? 0 },
    messages,
    ...(d.error !== undefined ? { error: d.error } : {}),
  }))
  process.exit(0)
}

if (cmd === "thread" && sub === "configure") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const provider = flag("--provider") ?? d.provider, model = flag("--model") ?? d.model, effort = effortOf()
  d.provider = provider; d.model = model; d.effort = effort
  d.fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "settle") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const rules: Record<string, { left: number; why?: string }> = existsSync(refuseFile) ? JSON.parse(readFileSync(refuseFile, "utf8")) : {}
  const rule = rules[id]
  if (rule && (rule.left < 0 || rule.left > 0)) {
    if (rule.left > 0) {
      rule.left--
      if (rule.left === 0) delete rules[id]
      atomicWrite(refuseFile, rules)
    }
    d.pendingBackgroundTasks = 1
    atomicWrite(threadPath(id), d)
    console.error(rule.why ?? "Cannot settle thread: still running background agents or commands")
    process.exit(1)
  }
  d.settled = true
  d.pendingBackgroundTasks = 0
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "start") {
  const projectDir = args[2]!, message = await readInput(args[3])
  const title = flag("--title") ?? "", provider = flag("--provider") ?? "", model = flag("--model") ?? "", effort = effortOf()
  const base = flag("--worktree") ?? "HEAD", branch = flag("--branch") ?? ""
  const fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  const threadId = \`thr-\${crypto.randomUUID().slice(0, 12)}\`
  const worktree = \`\${worktreesDir}/\${threadId}\`
  const wtScript = \`set -e
exec 9>"$DIR.wt.lock"; flock -w 60 9
old=$(git -C "$DIR" worktree list --porcelain | awk -v b="refs/heads/$BRANCH" '$1=="worktree"{w=$2} $1=="branch" && $2==b{print w; exit}')
[ -z "$old" ] || git -C "$old" checkout -q --detach 2>/dev/null || true
git -C "$DIR" worktree add -q -B "$BRANCH" "$WT" "$BASE"\`
  const wt = Bun.spawnSync(["bash", "-c", wtScript], { env: { ...process.env, DIR: projectDir, BRANCH: branch, WT: worktree, BASE: base }, stdout: "pipe", stderr: "pipe" })
  if (wt.exitCode !== 0) { console.error(new TextDecoder().decode(wt.stderr) || "worktree add failed"); process.exit(1) }
  const doc: any = {
    threadId, projectDir, title, provider, model, effort, fullModel, branch, worktree,
    link: \`t3://trial/\${threadId}\`, status: "running", updatedAt: new Date().toISOString(), runCount: 1, pendingRequestCount: 0,
    messages: [{ role: "user", runId: \`run-\${threadId}:ordinal:1\`, text: message }],
  }
  atomicWrite(threadPath(threadId), doc)
  const reply = await askAgent({ thread: threadId, title, model: fullModel, message, branch, worktree, turn: 1 })
  doc.status = reply.status ?? "completed"
  doc.error = reply.error
  doc.pendingRequestCount = reply.pendingRequestCount ?? 0
  if ((doc.status !== "running" && reply.text !== undefined) || (doc.status === "running" && reply.text)) {
    doc.messages.push({ role: "assistant", runId: \`run-\${threadId}:ordinal:1\`, text: reply.text })
  }
  doc.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(threadId), doc)
  console.log(JSON.stringify({ threadId }))
  process.exit(0)
}

if (cmd === "thread" && sub === "send") {
  const id = args[2]!, message = await readInput(args[3]), d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.runCount = (d.runCount ?? 1) + 1
  d.messages.push({ role: "user", runId: \`run-\${id}:ordinal:\${d.runCount}\`, text: message })
  d.status = "running"
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  const reply = await askAgent({ thread: id, title: d.title, model: d.fullModel, message, branch: d.branch, worktree: d.worktree, turn: d.runCount })
  d.status = reply.status ?? "completed"
  d.error = reply.error
  d.pendingRequestCount = reply.pendingRequestCount ?? 0
  if ((d.status !== "running" && reply.text !== undefined) || (d.status === "running" && reply.text)) {
    d.messages.push({ role: "assistant", runId: \`run-\${id}:ordinal:\${d.runCount}\`, text: reply.text })
  }
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

console.error(\`Unknown trial t3 command: \${args.join(" ")}\`)
process.exit(1)
`

/** Installs the make-believe `t3` CLI under `t3Home/runtime/versions/trial/t3`. */
export function installFakeT3(t3Home: string): void {
  const versionDir = join(t3Home, "runtime", "versions", "trial")
  mkdirSync(join(t3Home, "userdata"), { recursive: true })
  mkdirSync(join(t3Home, "threads"), { recursive: true })
  mkdirSync(join(t3Home, "worktrees"), { recursive: true })
  mkdirSync(versionDir, { recursive: true })
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "trial" }))
  writeFileSync(join(versionDir, "t3.ts"), FAKE_T3)
  writeFileSync(join(versionDir, "t3"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${versionDir}/t3.ts" "$@"\n`)
  chmodSync(join(versionDir, "t3"), 0o755)
}

/** Starts the local HTTP server that receives turns from the make-believe `t3` CLI and writes `agent.url`. */
export function startFakeAgentServer(opts: {
  t3Home: string
  getAgent: () => Agent
  onTurn?: (body: RecordedTurn) => void
  transformText?: (body: RecordedTurn, text: string) => string
  gitEnv?: Record<string, string>
}) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      try {
        const body = await r.json() as RecordedTurn
        opts.onTurn?.(body)
        const turn: Turn = {
          ...body,
          write(relPath, content) {
            const full = join(body.worktree, relPath)
            mkdirSync(dirname(full), { recursive: true })
            writeFileSync(full, content)
          },
          git: (...args) => gitCmd(args, body.worktree, opts.gitEnv),
          ship(msg = `Work on ${body.branch}`) {
            gitCmd(["add", "-A"], body.worktree, opts.gitEnv)
            gitCmd(["commit", "-q", "-m", msg], body.worktree, opts.gitEnv)
            gitCmd(["push", "-q", "-u", "origin", `HEAD:${body.branch}`], body.worktree, opts.gitEnv)
            return gitCmd(["rev-parse", "HEAD"], body.worktree, opts.gitEnv).trim()
          },
        }
        const res = await opts.getAgent()(turn)
        const out = typeof res === "string" ? { text: res, status: "completed" } : { status: "completed", ...res }
        if (typeof out.text === "string" && opts.transformText) {
          out.text = opts.transformText(body, out.text)
        }
        return Response.json(out)
      } catch (e) {
        return new Response(e instanceof Error ? e.message : String(e), { status: 500 })
      }
    },
  })
  writeFileSync(join(opts.t3Home, "agent.url"), `http://127.0.0.1:${server.port}/turn`)
  return server
}

function atomicWriteJson(path: string, data: unknown) {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(data))
  renameSync(tmp, path)
}

export function fakeThreadPath(t3Home: string, threadId: string): string {
  return join(t3Home, "threads", `${threadId}.json`)
}

export function readFakeThread(t3Home: string, threadId: string): FakeThreadDoc | undefined {
  const p = fakeThreadPath(t3Home, threadId)
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) as FakeThreadDoc : undefined
}

export function writeFakeThread(t3Home: string, threadId: string, doc: FakeThreadDoc): void {
  mkdirSync(join(t3Home, "threads"), { recursive: true })
  atomicWriteJson(fakeThreadPath(t3Home, threadId), doc)
}

export function appendFakeMessage(
  t3Home: string,
  threadId: string,
  text: string,
  opts: { role?: "user" | "assistant"; status?: string; pendingRequestCount?: number; error?: unknown } = {},
): FakeThreadDoc {
  const d = readFakeThread(t3Home, threadId)
  if (!d) throw new Error(`Fake thread not found: ${threadId}`)
  const role = opts.role ?? "assistant"
  d.messages = [...(d.messages ?? []), { role, runId: `run-${threadId}:ordinal:${d.runCount ?? 1}`, text }]
  if (opts.status !== undefined) d.status = opts.status
  if (opts.pendingRequestCount !== undefined) d.pendingRequestCount = opts.pendingRequestCount
  if (opts.error !== undefined) d.error = opts.error
  d.updatedAt = new Date().toISOString()
  writeFakeThread(t3Home, threadId, d)
  return d
}

export function finishFakeThread(
  t3Home: string,
  threadId: string,
  text: string,
  transform?: (body: RecordedTurn, text: string) => string,
): FakeThreadDoc {
  const d = readFakeThread(t3Home, threadId)
  if (!d) throw new Error(`Fake thread not found: ${threadId}`)
  const lastUser = [...(d.messages ?? [])].reverse().find(m => m.role === "user")?.text ?? ""
  const finalText = transform
    ? transform({
      thread: threadId,
      title: d.title ?? "",
      model: d.fullModel ?? "",
      message: lastUser,
      branch: d.branch ?? "",
      worktree: d.worktree ?? "",
      turn: d.runCount ?? 1,
    }, text)
    : text
  d.status = "completed"
  d.pendingRequestCount = 0
  d.messages = [...(d.messages ?? []), { role: "assistant", runId: `run-${threadId}:ordinal:${d.runCount ?? 1}`, text: finalText }]
  d.updatedAt = new Date().toISOString()
  writeFakeThread(t3Home, threadId, d)
  return d
}

export function deleteFakeThread(t3Home: string, threadId: string): void {
  rmSync(fakeThreadPath(t3Home, threadId), { force: true })
}

export function refuseSettle(t3Home: string, threadId: string, times: number, why?: string): void {
  const file = join(t3Home, "refuse-settle.json")
  const cur: Record<string, { left: number; why?: string }> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
  cur[threadId] = { left: times, ...(why ? { why } : {}) }
  writeFileSync(file, JSON.stringify(cur))
}

export function clearRefuseSettle(t3Home: string): void {
  const file = join(t3Home, "refuse-settle.json")
  if (existsSync(file)) rmSync(file, { force: true })
}
