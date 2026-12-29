/** A whole Ichor in one temporary folder, with a make-believe T3 Code and no model: what the scenarios in deploy/trials/ use. */
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Load, Project, Quest, Task } from "../src/types.ts"
import { need, root } from "./trial-root.ts"
import { type Turn, type Agent, json, byRole, FAKE_T3, type RecordedTurn } from "./trial-t3.ts"

/** New scenarios are files of their own in deploy/trials/, found by themselves: `export default async (t: Trial) => { await t.scenario("name", async c => { … }) }`. */
export type Trial = { scenario: typeof scenario; need: typeof need; json: typeof json; byRole: typeof byRole; passCheck: string; gitCmd: typeof gitCmd; finishFakeThread: typeof finishFakeThread; rig: typeof rig }

export const realHome = process.env.ICHOR_TRIAL_REAL_HOME
export const realT3 = process.env.ICHOR_TRIAL_REAL_T3
export const ichorHome = `${root}/ichor-app`
export const t3Home = `${root}/t3`
need(process.env.HOME === root && root !== realHome && root.startsWith("/tmp/ichor-trial-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === ichorHome && ichorHome.startsWith(root), "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === t3Home && t3Home !== realT3 && t3Home.startsWith(root), "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset during trials.")

// Confirm a child login shell without explicit `env` (as servers.ts spawns it) sees only the temporary folder.
export const shellCheck = Bun.spawnSync(["bash", "-lc", 'printf "%s|%s" "$HOME" "$T3CODE_HOME"'], { stdout: "pipe", stderr: "pipe" })
need(new TextDecoder().decode(shellCheck.stdout) === `${root}|${t3Home}`, `Child shell escaped isolation: ${new TextDecoder().decode(shellCheck.stdout)}`)

// Git identity inside the temporary HOME only.
writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Trial\n\temail = trial@localhost\n[init]\n\tdefaultBranch = main\n")

export const GIT_LOCK = /unable to create .*\.lock|could not lock|cannot lock ref|index\.lock|packed-refs\.lock|config\.lock/i

export function gitCmd(args: string[], cwd?: string): string {
  for (let n = 0; ; n++) {
    const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
    if (r.exitCode === 0) return out
    const msg = (err || out).trim()
    if (n < 8 && GIT_LOCK.test(msg)) {
      Bun.sleepSync(50 * (n + 1))
      continue
    }
    throw new Error(`git ${args.join(" ")} failed: ${msg}`)
  }
}

export const versionDir = `${t3Home}/runtime/versions/trial`
mkdirSync(`${t3Home}/userdata`, { recursive: true })
mkdirSync(versionDir, { recursive: true })
writeFileSync(`${t3Home}/userdata/server-runtime.json`, JSON.stringify({ serverVersion: "trial" }))
writeFileSync(`${t3Home}/userdata/settings.json`, JSON.stringify({
  providerInstances: {
    claudeAgent: { driver: "claudeAgent", enabled: true },
    antigravity: { driver: "antigravity", enabled: true },
    opencode: { driver: "opencode", enabled: true },
    codex: { driver: "codex", enabled: true },
  },
}))
writeFileSync(`${versionDir}/t3.ts`, FAKE_T3)
writeFileSync(`${versionDir}/t3`, `#!/usr/bin/env bash\nexec "${process.execPath}" "${versionDir}/t3.ts" "$@"\n`)
chmodSync(`${versionDir}/t3`, 0o755)

// Dynamic imports AFTER the isolated environment is in place.
export const store = await import("../src/store.ts")
export const askMod = await import("../src/ask.ts")
export const catalogMod = await import("../src/catalog.ts")
export const agentsMod = await import("../src/agents.ts")
export const agentSay = await import("../src/agent-say.ts")
export const cleanupMod = await import("../src/cleanup.ts")
export const god = await import("../src/god.ts")
export const prompts = await import("../src/prompts.ts")
export const quests = await import("../src/quests.ts")
// An end without an answer counts after a quiet minute; here that is short.
export const pauseTiming = (quests as { pauseTiming?: { ms: number; lookMs?: number } }).pauseTiming
export const setPause = (ms: number, lookMs = 40) => {
  if (!pauseTiming) return
  pauseTiming.ms = ms
  if ("lookMs" in pauseTiming) pauseTiming.lookMs = lookMs
}
setPause(300, 40)
export const going = await import("../src/going.ts")
const { seraphLimit } = await import("../src/engine/seraphim.ts")
export const leaders = await import("../src/leaders.ts")
export const mediaMod = await import("../src/media.ts")
export const shopMod = await import("../src/shop.ts")
export const clockMod = await import("../src/clock.ts")
export const models = await import("../src/models.ts")
export const serversMod = await import("../src/servers.ts")
export const provenMod = await import("../src/proven.ts")
export const provingMod = await import("../src/proving.ts")
export const t3 = await import("../src/t3.ts")
export const historyMod = await import("../src/history.ts")
export const statusMod = await import("../src/status.ts")
export const citeMod = await import("../src/cite.ts")
export const careMod = await import("../src/care.ts")
export const suggestMod = await import("../src/suggest.ts")
agentsMod.startAgents()
export const sharedMod = await import("../src/shared.ts")
export const homeMod = await import("../src/home.ts")
export const elasticMod = await import("../src/elastic.ts")
export const stuckMod = await import("../src/stuck.ts")
export const slowMod = await import("../src/slow.ts")
export const needsMod = await import("../src/needs.ts")
export const glanceMod = await import("../src/web/game/glance.ts")
export const searchMod = await import("../src/search.ts")
export const decideMod = await import("../src/decide.ts")
export const waitsMod = await import("../src/waits.ts")
export const schedulesMod = await import("../src/schedules.ts")
export const threadsMod = await import("../src/threads.ts")
export const habitsMod = await import("../src/habits.ts")
export const whenMod = await import("../src/when.ts")
export const noticeMod = await import("../src/notice.ts")
export const todosMod = await import("./legacy-todos.ts")
export const todowordsMod = await import("../src/todowords.ts")
export const stuckFixtures = await import("./fixtures/stuck.ts")

export function assertPartsAddUp(q: Quest, tasks: Task[]) {
  const p = historyMod.past(q, tasks)
  const sum = historyMod.PARTS.reduce((acc, k) => acc + p.parts[k], 0)
  need(Math.abs(sum - p.minutes) < 1e-6, `Parts must add up to quest minutes: sum=${sum} minutes=${p.minutes} parts=${JSON.stringify(p.parts)}`)
  return p
}

need(store.home.startsWith(root), `Store home escaped the temporary folder: ${store.home}`)
need(store.state.kind === "memory", `Expected in-memory store, got ${store.state.kind}`)

// Two local servers with ssh null and fresh load renewed every few seconds.
export const SERVERS = ["alpha", "delta"] as const
const fleet = [...SERVERS, "beta-gods"]
const readyHomes = (await import("../src/private-store.ts")).privateTable("gods_home_ready")
export let fullServers = false
export let offlineServers = false
export let customLoad: (() => Load) | undefined
/** Numbers of one server by itself, for trials about busy and calm ones. */
export let customLoadOf: ((id: string) => Load) | undefined
export const freshLoad = (id?: string): Load => id && customLoadOf ? customLoadOf(id) : customLoad
  ? customLoad()
  : offlineServers
    ? { at: Date.now(), online: false, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100, error: "server does not answer" }
    : fullServers
      ? { at: Date.now(), online: true, cores: 8, load1: 99, freeGb: 1, totalGb: 32, diskGb: 100 }
      : { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 }
export const syncServerLoads = () => {
  for (const id of fleet) {
    const s = store.get("server", id)
    if (s) store.show("server", { ...s, load: freshLoad(s.id) })
  }
}
for (const id of fleet) {
  const s = store.save("server", { id, ssh: null, on: true, ...(id === "beta-gods" && { only: "gods" as const }) })
  store.show("server", { ...s, load: freshLoad() })
}
export const renew = setInterval(() => {
  for (const id of fleet) {
    const s = store.get("server", id)
    if (s) store.show("server", { ...s, load: freshLoad(s.id) })
  }
}, 5_000)
renew.unref()
export let currentAgent: Agent = () => { throw new Error("No scenario agent set.") }
export let currentTurns: RecordedTurn[] = []
export let rawAnswers = false

export function injectDefaultProof(body: RecordedTurn, text: string): string {
  if (rawAnswers) return text
  const isLeader = body.title.includes("[LEADER]")
  const isRepairOrAdded = body.title.includes("[REPAIR]") || body.message.includes("This was added to the quest") || body.message.includes("add a test command with before:true (fails on the code before your repair)")
  if (!isLeader && !isRepairOrAdded) return text
  const parsed = t3.answer<Record<string, unknown>>(text)
  if (!parsed) return text
  let changed = false
  if (isLeader && Array.isArray(parsed.tasks)) {
    for (const item of parsed.tasks) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const t = item as Record<string, unknown>
      if (t.role !== "scout" && t.proof === undefined) {
        t.proof = [{ run: "true", why: "trial mock" }]
        changed = true
      }
    }
  } else if (isRepairOrAdded && parsed.done === true && parsed.proof === undefined) {
    parsed.proof = [{ page: "/", why: "trial mock" }]
    changed = true
  }
  return changed ? json(parsed) : text
}

export const TRIAL_CAPABILITIES = {
  providers: [
    { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
      { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "high" }] },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
    ] },
    { providerInstanceId: "antigravity", driverKind: "antigravity", canRunChildTask: true, constraints: [], models: [
      { id: "gemini-4-neon", label: "Gemini Neon", favorite: true, options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }] },
    ] },
    { providerInstanceId: "opencode", driverKind: "opencode", canRunChildTask: true, constraints: [], models: [
      { id: "zai-coding-plan/glm-5.4", label: "glm-5.4", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }] },
    ] },
    { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: [
      { id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
    ] },
  ],
}

export let serverCapabilities: Record<string, { providers: unknown[] }> = {}
export const agentServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    try {
      const reqUrl = new URL(r.url)
      const endpoint = /^\/(?:([a-zA-Z0-9_-]+)\/)?mcp$/.exec(reqUrl.pathname)
      if (endpoint) {
        const auth = r.headers.get("authorization") ?? ""
        const tok = auth.startsWith("Bearer ") ? auth.slice(7) : ""
        const sd = `${t3Home}/sessions`
        const sessions: { sessionId: string; token: string; subject: string }[] = existsSync(sd)
          ? readdirSync(sd).filter(f => f.endsWith(".json")).flatMap(f => { try { return [JSON.parse(readFileSync(`${sd}/${f}`, "utf8"))] } catch { return [] } })
          : []
        if (!sessions.some(s => s.token === tok && s.subject === "mcp-client")) return new Response("Unauthorized", { status: 401 })
        const rpc = await r.json() as { id?: unknown; method?: string; params?: { name?: string; arguments?: { threadId?: string; runId?: string } } }
        if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: { "mcp-session-id": "trial-mcp-1" } })
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (rpc.method === "tools/call" && rpc.params?.name === "orchestrator_capabilities") {
          const srv = endpoint[1] ? Buffer.from(endpoint[1], "base64url").toString() : ""
          const caps = (srv && serverCapabilities[srv]) || TRIAL_CAPABILITIES
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(caps) }] } })
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "t3_thread_interrupt") {
          const { threadId, runId } = rpc.params.arguments ?? {}
          const current = threadId && readFakeThread(threadId)
          if (!current || current.status !== "running" || !runId || current.messages?.at(-1)?.runId !== runId)
            return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "No matching active turn" } })
          finishFakeThread(threadId!, "")
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ threadId, runId, status: "interrupted" }) }] } })
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } })
      }
      const body = await r.json() as RecordedTurn
      currentTurns.push(body)
      const turn: Turn = {
        ...body,
        write(relPath, content) {
          const full = join(body.worktree, relPath)
          mkdirSync(dirname(full), { recursive: true })
          writeFileSync(full, content)
        },
        git: (...args) => gitCmd(args, body.worktree),
        ship(msg = `Work on ${body.branch}`) {
          gitCmd(["add", "-A"], body.worktree)
          gitCmd(["commit", "-q", "-m", msg], body.worktree)
          gitCmd(["push", "-q", "origin", `HEAD:${body.branch}`], body.worktree)
          return gitCmd(["rev-parse", "HEAD"], body.worktree).trim()
        },
      }
      const res = await currentAgent(turn)
      const out = typeof res === "string"
        ? { text: res, status: "completed" }
        : {
            status: res.status ?? ((res.pendingRequestCount ?? (Array.isArray(res.pendingQuestionRequestIds) ? res.pendingQuestionRequestIds.length : 0)) > 0 ? "running" : "completed"),
            ...res,
          }
      if (typeof out.text === "string") out.text = injectDefaultProof(body, out.text)
      return Response.json(out)
    } catch (e) {
      return new Response(e instanceof Error ? e.message : String(e), { status: 500 })
    }
  },
})
writeFileSync(`${t3Home}/agent.url`, `http://127.0.0.1:${agentServer.port}/turn`)

export const defaultModels: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

export const origRunning = going.probe.running
export const origPage = going.probe.page
export const origProvingTiming = { ...provingMod.timing }
export const origLiveTiming = { ...quests.liveTiming }
export const origNoticeTiming = { ...quests.noticeTiming }
/** A live page that is well. Trials that need another one put it here. */
export const { trying } = await import("../src/tryout.ts")
export const { tryTiming } = await import("../src/live-try.ts")
export const well = async () => ({ at: Date.now(), how: "browser" as const, checks: [{ what: "page" as const, ok: true, saw: "The page opened without errors." }] })
export const wellAgain = () => { Object.assign(trying, { page: well, own: () => false, failed: () => undefined }); Object.assign(tryTiming, { againMs: 5, checkMs: 60_000 }) }
wellAgain()
export const origHour = { ...clockMod.HOUR }
export const origPauseTiming = pauseTiming ? { ...pauseTiming } : undefined
export const origCleanupWaits = [...cleanupMod.cleanupTiming.waits]
export const origHomeTiming = { ...homeMod.homeTiming }
export const origAskTiming = { ...askMod.askTiming }
export const origWaitTiming = { ...waitsMod.waitTiming }
export const origStopTiming = { ...t3.stopTiming }
export const origFreshTiming = { ...god.freshTiming }
export const origTodoClock = todosMod.todoClock.now
export const origAboutTiming = { ...god.aboutTiming }
export const origSlowTiming = { ...slowMod.slowTiming, fixedMs: { ...slowMod.slowTiming.fixedMs } }
export const origIchorRepo = process.env.ICHOR_REPO

export function setHomeUrl(url: string) {
  const cur = store.get("settings", "main")
  store.save("settings", { rent: { ...elasticMod.defaults }, ...cur, id: "main", home: url })
  homeMod.onAddressChange()
}
export const refuseSettleFile = `${t3Home}/refuse-settle.json`
export const dropSendFile = `${t3Home}/drop-after-send.json`
export const askSendFile = `${t3Home}/ask-on-send.json`
export const refuseConfigureFile = `${t3Home}/refuse-configure.json`
export const limitsDataFile = `${t3Home}/limits.json`
export function refuseSettle(threadId: string, times: number, why?: string) {
  const cur: Record<string, { left: number; why?: string }> = existsSync(refuseSettleFile) ? JSON.parse(readFileSync(refuseSettleFile, "utf8")) : {}
  cur[threadId] = { left: times, ...(why ? { why } : {}) }
  writeFileSync(refuseSettleFile, JSON.stringify(cur))
}
export function clearRefuseSettle() {
  if (existsSync(refuseSettleFile)) rmSync(refuseSettleFile, { force: true })
  if (existsSync(dropSendFile)) rmSync(dropSendFile, { force: true })
  if (existsSync(askSendFile)) rmSync(askSendFile, { force: true })
}
export function dropAfterSend(threadId: string, times = 1) {
  const cur: Record<string, number> = existsSync(dropSendFile) ? JSON.parse(readFileSync(dropSendFile, "utf8")) : {}
  cur[threadId] = times
  writeFileSync(dropSendFile, JSON.stringify(cur))
}
export function askOnNextSend(threadId: string, reqId: string) {
  const cur: Record<string, string> = existsSync(askSendFile) ? JSON.parse(readFileSync(askSendFile, "utf8")) : {}
  cur[threadId] = reqId
  writeFileSync(askSendFile, JSON.stringify(cur))
}
export function refuseConfigure(threadId: string) {
  const cur: string[] = existsSync(refuseConfigureFile) ? JSON.parse(readFileSync(refuseConfigureFile, "utf8")) : []
  if (!cur.includes(threadId)) cur.push(threadId)
  writeFileSync(refuseConfigureFile, JSON.stringify(cur))
}
export function clearRefuseConfigure() {
  if (existsSync(refuseConfigureFile)) rmSync(refuseConfigureFile, { force: true })
}
export function readFakeThread(threadId: string): { settled?: boolean; pendingBackgroundTasks?: unknown[] | number | null; status?: string; title?: string; runCount?: number; messages?: { role: string; text: string; runId?: string }[]; pendingRequestCount?: number; pendingQuestionRequestIds?: string[] | null; [k: string]: unknown } | undefined {
  const p = `${t3Home}/threads/${threadId}.json`
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined
}
export function deleteFakeThread(threadId: string) {
  const p = `${t3Home}/threads/${threadId}.json`
  if (existsSync(p)) rmSync(p, { force: true })
}
export type SeedProject = { id: string; dir: string; title?: string; deletedAt?: string | null; archivedAt?: string | null }
export function seedProject(p: SeedProject) {
  const projectsFile = `${t3Home}/projects.json`
  const list: { id?: string; dir: string; title: string }[] = existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")) : []
  const title = p.title ?? p.id
  const entry = { id: p.id, dir: p.dir, title }
  const idx = list.findIndex(x => x.id === p.id || x.dir === p.dir)
  if (idx >= 0) list[idx] = entry
  else list.push(entry)
  writeFileSync(projectsFile, JSON.stringify(list))

  const dbPath = `${t3Home}/userdata/statev2.sqlite`
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath, { create: true })
  try {
    db.run("CREATE TABLE IF NOT EXISTS projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT)")
    db.run(
      "INSERT INTO projection_projects (project_id, title, workspace_root, deleted_at, archived_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET title=excluded.title, workspace_root=excluded.workspace_root, deleted_at=excluded.deleted_at, archived_at=excluded.archived_at",
      [p.id, title, p.dir, p.deletedAt ?? null, p.archivedAt ?? null],
    )
  } finally {
    db.close()
  }
  return entry
}
export type SeedThread = {
  threadId?: string
  id?: string
  projectId?: string
  projectDir?: string
  title?: string
  status?: string
  branch?: string | null
  worktree?: string
  link?: string
  createdAt?: string | number
  updatedAt?: string | number
  settled?: boolean
  pendingBackgroundTasks?: unknown[] | number | null
  pendingRequestCount?: number
  waitingForInput?: boolean
  blockedOnThreadWait?: boolean
  pinned?: boolean
  snoozed?: boolean
  parentThreadId?: string | null
  provider?: string
  model?: string
  effort?: string
  runCount?: number
  messages?: { role: string; text: string }[]
  error?: unknown
}
export function seedThread(t: SeedThread) {
  const threadId = t.threadId ?? t.id ?? `thr-${crypto.randomUUID().slice(0, 12)}`
  const iso = (v: string | number | undefined, fallback: string) =>
    v === undefined ? fallback : typeof v === "number" ? new Date(v).toISOString() : v
  const nowIso = new Date().toISOString()
  const createdAt = iso(t.createdAt, nowIso)
  const updatedAt = iso(t.updatedAt, createdAt)
  const threadsDir = `${t3Home}/threads`
  mkdirSync(threadsDir, { recursive: true })
  const projectsFile = `${t3Home}/projects.json`
  const projects: { id?: string; dir: string; title: string }[] = existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")) : []
  const byId = t.projectId ? projects.find(x => x.id === t.projectId) : undefined
  const byDir = t.projectDir ? projects.find(x => x.dir === t.projectDir) : undefined
  const projectDir = t.projectDir ?? byId?.dir ?? ""
  const projectId = t.projectId ?? byDir?.id ?? ""
  const provider = t.provider ?? "claudeAgent"
  const model = t.model ?? "claude-opus-5-6"
  const effort = t.effort ?? ""
  const doc = {
    threadId,
    projectId,
    projectDir,
    title: t.title ?? "Untitled thread",
    provider,
    model,
    effort,
    fullModel: `${provider}/${model}${effort ? `:${effort}` : ""}`,
    branch: t.branch ?? null,
    worktree: t.worktree ?? "",
    link: t.link ?? `t3://trial/${threadId}`,
    status: t.status ?? "completed",
    createdAt,
    updatedAt,
    settled: !!t.settled,
    pendingBackgroundTasks: Array.isArray(t.pendingBackgroundTasks)
      ? t.pendingBackgroundTasks
      : typeof t.pendingBackgroundTasks === "number" && Number.isFinite(t.pendingBackgroundTasks) && t.pendingBackgroundTasks > 0
        ? Array.from({ length: Math.floor(t.pendingBackgroundTasks) }, (_, i) => ({ id: `bg-${i + 1}` }))
        : [],
    pendingRequestCount: t.pendingRequestCount ?? (t.waitingForInput ? 1 : 0),
    waitingForInput: !!t.waitingForInput,
    blockedOnThreadWait: !!t.blockedOnThreadWait,
    pinned: !!t.pinned,
    snoozed: !!t.snoozed,
    parentThreadId: t.parentThreadId ?? null,
    runCount: t.runCount ?? 1,
    // A turn that runs has an ID, or nobody can interrupt it.
    messages: t.messages ?? (t.status === "running" ? [{ role: "user", text: "", runId: `run-${threadId}` }] : []),
    ...(t.error !== undefined ? { error: t.error } : {}),
  }
  writeFileSync(`${threadsDir}/${threadId}.json`, JSON.stringify(doc))
  return doc
}
export function finishFakeThread(threadId: string, text: string) {
  const p = `${t3Home}/threads/${threadId}.json`
  const d = JSON.parse(readFileSync(p, "utf8"))
  const lastUser = [...(d.messages ?? [])].reverse().find((m: { role?: string }) => m.role === "user")?.text ?? ""
  const finalText = injectDefaultProof({ thread: threadId, title: d.title ?? "", model: d.fullModel ?? "", message: lastUser, branch: d.branch ?? "", worktree: d.worktree ?? "", turn: d.runCount ?? 1 }, text)
  d.status = "completed"
  d.pendingRequestCount = 0
  d.pendingQuestionRequestIds = null
  d.runCount = (d.runCount ?? 1) + 1
  d.messages = [...(d.messages ?? []), { role: "assistant", runId: `run-${threadId}:ordinal:${d.runCount}`, text: finalText }]
  d.updatedAt = new Date().toISOString()
  const tmp = `${p}.done.${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(d))
  renameSync(tmp, p)
}
export function touchFakeThread(threadId: string, updatedAt: string) {
  const p = `${t3Home}/threads/${threadId}.json`
  const d = JSON.parse(readFileSync(p, "utf8"))
  d.updatedAt = updatedAt
  const tmp = `${p}.touch.${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(d))
  renameSync(tmp, p)
}
export function ageFilesRecursive(dir: string, when: Date) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) ageFilesRecursive(full, when)
    else utimesSync(full, when, when)
  }
}
export let repoSeq = 0

export function makeBareRepo(files: Record<string, string> = { "README.md": "# Trial\n" }): string {
  const id = ++repoSeq
  const bare = `${root}/repos/repo-${id}.git`
  const seed = `${root}/repos/seed-${id}`
  mkdirSync(`${root}/repos`, { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", bare])
  gitCmd(["clone", "-q", bare, seed])
  for (const [rel, content] of Object.entries(files)) {
    const full = join(seed, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitCmd(["add", "-A"], seed)
  gitCmd(["commit", "-q", "-m", "Initial commit"], seed)
  gitCmd(["push", "-q", "-u", "origin", "main"], seed)
  rmSync(seed, { recursive: true, force: true })
  return bare
}

export type ScenarioContext = {
  project: (overrides?: Partial<Project>, seedFiles?: Record<string, string>) => Project
  post: typeof quests.post
  act: typeof quests.act
  agent: (fn: Agent) => void
  rawAnswers: (on?: boolean) => void
  waitFor: (questId: string, pred: (q: Quest) => boolean, ms?: number) => Promise<Quest>
  waitUntil: <T>(what: string, pred: () => T, ms?: number) => Promise<NonNullable<T>>
  mainFile: (p: Project, relPath: string) => string
  mainCommit: (p: Project) => string
  tasks: (questId: string) => Task[]
  turns: RecordedTurn[]
  store: typeof store
  probe: typeof going.probe
}

/** An answer that comes is taken at once. The time only ends what hangs, so a full server gets enough of it: at least three minutes, whatever a trial asks for. */
export const PATIENCE = Number(process.env.ICHOR_TRIAL_PATIENCE) || 180_000

export async function waitUntil<T>(what: string, pred: () => T, ms = PATIENCE): Promise<NonNullable<T>> {
  for (const end = Date.now() + (process.env.ICHOR_TRIAL_PATIENCE ? PATIENCE : Math.max(ms, PATIENCE)); Date.now() < end;) {
    if (customLoadOf) syncServerLoads()
    quests.tick()
    const v = pred()
    if (v) return v as NonNullable<T>
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

export async function waitFor(questId: string, pred: (q: Quest) => boolean, ms = PATIENCE): Promise<Quest> {
  try {
    return await waitUntil(`quest ${questId}`, () => {
      const q = store.get("quest", questId)
      return q && pred(q) ? q : undefined
    }, ms)
  } catch (e) {
    const q = store.get("quest", questId)
    const tasks = store.all("task").filter(t => t.quest === questId).map(t => `T${t.n}:${t.state}${t.why ? `(${t.why})` : ""}`).join(", ")
    throw new Error(`${e instanceof Error ? e.message : e} [state=${q?.state} round=${q?.round} why=${q?.why ?? ""} tasks=${tasks}]`)
  }
}

export let failed = 0
/** What the fake T3 Code and the fake servers can do, for trials in files of their own. */
export const rig = {
  root: root!, t3Home, syncServerLoads, defaultModels, setHomeUrl, dropAfterSend, askOnNextSend, seedThread, readFakeThread, deleteFakeThread, makeBareRepo, assertPartsAddUp,
  set offlineServers(v: boolean) { offlineServers = v },
  set fullServers(v: boolean) { fullServers = v },
  set customLoad(v: typeof customLoad) { customLoad = v },
}

export async function scenario(name: string, run: (c: ScenarioContext) => Promise<void>) {
  const exact = process.env.ICHOR_TRIAL_EXACT
  if (exact !== undefined ? name !== exact : !name.includes(process.env.ICHOR_TRIAL_ONLY ?? "")) return
  const started = Date.now()
  currentTurns = []
  currentAgent = () => { throw new Error(`Scenario "${name}" set no agent.`) }
  rawAnswers = false
  going.probe.running = origRunning
  going.probe.page = origPage
  Object.assign(provingMod.timing, origProvingTiming)
  Object.assign(quests.liveTiming, origLiveTiming); wellAgain()
  Object.assign(quests.noticeTiming, origNoticeTiming)
  Object.assign(clockMod.HOUR, origHour)
  setPause(150, 40)
  cleanupMod.cleanupTiming.waits = [...origCleanupWaits]
  Object.assign(homeMod.homeTiming, origHomeTiming)
  Object.assign(askMod.askTiming, origAskTiming)
  Object.assign(waitsMod.waitTiming, origWaitTiming)
  Object.assign(t3.stopTiming, origStopTiming)
  Object.assign(god.freshTiming, origFreshTiming)
  todosMod.todoClock.now = origTodoClock
  Object.assign(god.aboutTiming, origAboutTiming)
  // Old trial scenarios have no God handler for stuck-quest or slow-step wakes; new scenarios turn them on explicitly.
  stuckMod.stuckHelp.on = false
  stuckMod.slowHelp.on = false
  // Nor do they answer for a Seraph. The trials of parallel checks turn them on.
  seraphLimit.most = 0
  Object.assign(slowMod.slowTiming, { ...origSlowTiming, fixedMs: { ...origSlowTiming.fixedMs } })
  stuckMod.resetSlowWatch()
  if (origIchorRepo === undefined) delete process.env.ICHOR_REPO
  else process.env.ICHOR_REPO = origIchorRepo
  setHomeUrl("")
  clearRefuseSettle()
  clearRefuseConfigure()
  serverCapabilities = {}
  if (existsSync(limitsDataFile)) rmSync(limitsDataFile, { force: true })
  fullServers = false
  offlineServers = false
  for (const id of fleet) {
    const s = store.get("server", id)
    if (s && s.ssh !== null) store.save("server", { ...s, ssh: null })
  }
  customLoad = undefined
  customLoadOf = undefined
  syncServerLoads()
  // As on the real server: a finished quest is cleaned only while threads may be put away.
  store.save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 }, from: Date.now() })
  const ctx: ScenarioContext = {
    project(overrides = {}, seedFiles) {
      const id = overrides.id ?? store.newId()
      readyHomes.set(`beta-gods ${id}`, { at: Date.now() })
      const url = overrides.url ?? makeBareRepo(seedFiles)
      return store.save("project", {
        id, name: overrides.name ?? `proj-${repoSeq}`, url, branch: "main",
        rule: "any", servers: [], push: "alone", models: { ...defaultModels }, ...overrides,
      })
    },
    post: quests.post,
    act: quests.act,
    agent(fn) { currentAgent = fn },
    rawAnswers(on = true) { rawAnswers = on },
    waitFor,
    waitUntil,
    mainFile: (p, rel) => gitCmd(["--git-dir", p.url, "show", `${p.branch}:${rel}`]),
    mainCommit: p => gitCmd(["--git-dir", p.url, "rev-parse", p.branch]).trim(),
    tasks: questId => store.all("task").filter(t => t.quest === questId).sort((a, b) => a.n - b.n),
    get turns() { return currentTurns },
    store,
    probe: going.probe,
  }
  // The engine catches what a step throws and tries it again. A mistake in the code itself must not hide behind that.
  const say_ = console.error, thrown: string[] = []
  console.error = (...a: unknown[]) => {
    const text = a.map(x => x instanceof Error ? x.message : String(x)).join(" ")
    if (/Cannot access '|is not defined|is not a function|undefined is not an object|null is not an object|Cannot read propert/.test(text)) thrown.push(text)
    say_(...a)
  }
  try {
    await run(ctx)
    need(!thrown.length, `The code itself threw: ${thrown[0]}`)
    console.log(`PASS ${name} (${Date.now() - started}ms)`)
  } catch (e) {
    failed++
    console.error(`FAIL ${name}: ${e instanceof Error ? e.message : e}`)
  } finally {
    console.error = say_
    // ICHOR_TRIAL_TIMES=1 says when each step of each quest was, to see where a trial waits.
    if (process.env.ICHOR_TRIAL_TIMES) for (const q of store.all("quest"))
      console.log(`TIMES quest ${q.n}: ${(q.events ?? []).map((e, i, all) => `+${((e.at - (all[i - 1]?.at ?? q.at)) / 1_000).toFixed(1)} ${e.what}${e.step ? `/${e.step}` : ""}${e.n ? `#${e.n}` : ""}${e.cause ? `/${e.cause}` : ""}`).join(" ")}`)
    fullServers = false
    offlineServers = false
    serverCapabilities = {}
    if (existsSync(limitsDataFile)) rmSync(limitsDataFile, { force: true })
    customLoad = undefined
    customLoadOf = undefined
    for (const id of fleet) {
      const s = store.get("server", id)
      if (s) {
        if (s.ssh !== null) store.save("server", { ...s, ssh: null })
        store.show("server", { ...s, ssh: null, load: freshLoad(s.id) })
      }
    }
    going.probe.running = origRunning
    going.probe.page = origPage
    Object.assign(provingMod.timing, origProvingTiming)
    Object.assign(quests.liveTiming, origLiveTiming); wellAgain()
    Object.assign(quests.noticeTiming, origNoticeTiming)
    Object.assign(clockMod.HOUR, origHour)
    if (pauseTiming && origPauseTiming) Object.assign(pauseTiming, origPauseTiming)
    cleanupMod.cleanupTiming.waits = [...origCleanupWaits]
    Object.assign(homeMod.homeTiming, origHomeTiming)
    Object.assign(askMod.askTiming, origAskTiming)
    Object.assign(waitsMod.waitTiming, origWaitTiming)
    Object.assign(t3.stopTiming, origStopTiming)
    Object.assign(god.freshTiming, origFreshTiming)
    todosMod.todoClock.now = origTodoClock
    Object.assign(god.aboutTiming, origAboutTiming)
    stuckMod.stuckHelp.on = false
    stuckMod.slowHelp.on = false
    Object.assign(slowMod.slowTiming, { ...origSlowTiming, fixedMs: { ...origSlowTiming.fixedMs } })
    stuckMod.resetSlowWatch()
    if (origIchorRepo === undefined) delete process.env.ICHOR_REPO
    else process.env.ICHOR_REPO = origIchorRepo
    setHomeUrl("")
    clearRefuseSettle()
    clearRefuseConfigure()
  }
}

export function cleanup() {
  clearInterval(renew)
  agentServer.stop(true)
}
process.on("SIGINT", () => { cleanup(); process.exit(130) })
process.on("SIGTERM", () => { cleanup(); process.exit(143) })

// --- Scenarios ---

export const passCheck = json({ passed: true, checks: [{ what: "verify diff", passed: true, saw: "ok" }], problems: [] })
export const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")

/** What a scenario may change here. */
export const world = {
  get fullServers() { return fullServers },
  set fullServers(to) { fullServers = to },
  get offlineServers() { return offlineServers },
  set offlineServers(to) { offlineServers = to },
  get customLoad() { return customLoad },
  set customLoad(to) { customLoad = to },
  get customLoadOf() { return customLoadOf },
  set customLoadOf(to) { customLoadOf = to },
  get serverCapabilities() { return serverCapabilities },
  set serverCapabilities(to) { serverCapabilities = to },
  get repoSeq() { return repoSeq },
  set repoSeq(to) { repoSeq = to },
}
/** The folder of this file, for scenarios that start a program of their own. */
export const deployDir = import.meta.dir
