/** Threads of T3 Code, on any server, over its own command line. */
import { noteRepairRead } from "./repair-evidence.ts"
import { AudioUnavailable } from "./transcript-unavailable.ts"
import { requireAudioFormat } from "./required-audio.ts"
import { pickScheduleModel, supportedRoutineModel } from "./schedule-model.ts"
import { projectProvider } from "./project-providers.ts"
import { isFlash } from "./model-sets.ts"
import { flashImageDiagnostic, type ErrorActivity } from "./flash-image-failure.ts"
import { reviewBranch } from "./angel-review.ts"
import { onlyEarlierWorkers } from "./prior-worker.ts"
import { mcpEndpointScript } from "./t3-mcp.ts"
import { angelHost, forGods, isAngelServer, worker } from "./server-role.ts"
import { isApprovalRequest } from "./pending.ts"
import { firstMessage } from "./agent-search.ts"
import type { ProviderSignal } from "./provider-signal.ts"
import { createThreadCommands, checkoutFolder as FOLDER } from "./t3-commands.ts"
import * as hear from "./hear.ts"
import { pollRental } from "./rent-status.ts"
import { optionFor } from "./catalog.ts"
import { disabledForProject, LIMIT, modelFailure } from "./models.ts"
export { disabledForProject } from "./models.ts"
import { modelRouteAllowed, OPEN_CODE_CHOICE, pickLevel, splitModel } from "./model-list.ts"
import { allowed, captureWindow, reserve, run, wave, type Ran } from "./servers.ts"
import { all, get } from "./store.ts"
import { tellShape } from "./shapes.ts"
import { STRUCTURE } from "./structure.ts"
import { isMultiRepo, projectRepos, projectReposDigest, repoTarget, type RepoTarget, type WorkspaceRepo } from "./repos.ts"
import type { Leader, Message, Project, Quest, Run, Server, Task } from "./types.ts"
import { rentedName } from "./rent-models.ts"

/**
 * After T3 Code updates itself, the `t3` of the PATH can be older than the running server and then refuses to work.
 * So the program of the running version is used, when it is there.
 */
export { DROP_PARKED, park, parkedRef, PICKUP } from "./park.ts"

const T3 = `T3=t3
v=$(sed -n 's/.*"serverVersion"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "\${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json" 2>/dev/null)
[ -n "$v" ] && [ -x "\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3" ] && T3="\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3"
`
export const cli = (s: Server, script: string, env: Record<string, string>, input = "", ms = 60_000) =>
  run(s, T3 + script, env, input, ms).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))

const threads = createThreadCommands(cli, read)

/** Check CLI support on demand, without waking a rental or probing on each operation. */
export async function threadCapabilities(s: Server) {
  const current = get("server", s.id) ?? s
  if (!current.on || (current.rented && current.rented.state !== "awake")) return
  const result = await threads.capabilities(current)
  if (result.ok) return result.value
}

const known = new Set<string>()
const retired = new Set<string>()

/** T3 Code takes no longer message. */
const MOST = 120_000
const fits = (text: string) => { if (text.length > MOST) throw new Error(`The message has ${text.length} characters, and an agent takes at most ${MOST}.`) }

/** Errors that are likely gone a moment later. */
export const passing = /took too long|timed? ?out|ssh:|mux_client|kex_exchange|connection (refused|reset|closed)|broken pipe|econn|not running|could not (reach|resolve)|sqlite_busy|database (?:table )?is locked|the ichor agent there is not connected|temporar|early eof|unable to access|index\.lock/i
const said = (r: Ran) => `${r.err}\n${r.out}`.trim()
const SHELL_NOISE = /(?:inappropriate ioctl for device|no job control in this shell|ttyname failed|setlocale|warning:.*locale|\.(?:bash_)?profile|\.bashrc|\/etc\/profile)/i
const OUT_ERROR = /(?:^|\n)\s*(?:@err\b|error:|[^\n]*["']error["']\s*:)/i
export const short = (r: Ran) => {
  const err = r.err.trim(), out = r.out.trim()
  if (!err) return out.slice(0, 300) || "no word from it"
  if (!out) return err.slice(0, 300)
  // Don't let harmless login-shell warnings on stderr hide a real error on stdout.
  const errLines = err.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (errLines.every(l => SHELL_NOISE.test(l))) {
    const m = OUT_ERROR.exec(out)
    if (m) return (out.length > 300 ? out.slice(m.index).trim() : out).slice(0, 300)
  }
  return err.slice(0, 300)
}

function serverModel(s: Server, model: string) {
  return (s.rented || s.proxied ? rentedName(model)?.model : undefined) ?? model
}

// Keep the CLI verdict when truncation or a server alias would change it.
function cliError(r: Ran, actual: string, selected: string) {
  const raw = (r.err || r.out).trim()
  const display = short(r)
  if (disabledForProject.test(raw) && !disabledForProject.test(display)) return raw.slice(0, 300)
  if (actual === selected && raw.length <= 300) return display
  if (modelFailure(raw, actual) === "capacity") return "Model is at capacity."
  const limited = LIMIT.test(raw, actual)
  if (limited === LIMIT.test(display, selected)) return display
  return limited ? `${splitModel(selected).provider} usage limit reached` : `CLI error: ${display.slice(0, 289)}`
}

/** `claudeAgent/claude-opus-5-6:high` */
export function model(text: string) {
  const [path = "", effort] = text.split(":")
  const at = path.indexOf("/")
  return { provider: path.slice(0, at), name: path.slice(at + 1), effort }
}

const line = (text: string) => text.replace(/\s+/g, " ").trim()
const title = (tags: string, text: string) => `${tags} ${line(text)}`.slice(0, 120).trim()
export const titles = {
  god: (p: Project, fresh?: string) => {
    if (!fresh) return title("[GOD]", p.name)
    const mark = ` #${fresh.slice(-6)}`
    return `${title("[GOD]", p.name).slice(0, 120 - mark.length).trimEnd()}${mark}`
  },
  leader: (q: Quest, hero?: Leader | string) => title(`[Q${q.n}][LEADER]`, `${hero ? `${typeof hero === "string" ? hero : hero.name}: ` : ""}${q.title}`),
  party: (q: Quest, t: Task) => title(`[Q${q.n}][T${t.n}][${(t.role ?? "builder").toUpperCase()}]`, t.title),
  check: (q: Quest, t: Task) => title(`[Q${q.n}][T${t.n}][CHECK]`, t.title),
  shortCheck: (q: Quest) => title(`[Q${q.n}][CHECK]`, q.title),
  judge: (q: Quest) => title(`[Q${q.n}][ANGEL R${q.round}]`, q.title),
}

/** How T3 Code says that it knows a project already, which is what we want. The words changed with 0.1.19: that stopped 17 quests on 26 December 2026. */
export const THERE = `*ProjectAlreadyExists*|*"project already exists"*`

// Share only starts submitted together. A later start may need a commit
// pushed during the fetch, so never cache an in-flight result across turns.
const refreshBatch = new Map<string, Promise<void>>()
export async function ready(s: Server, p: Project, register = false, attempts = 3, repo?: string | WorkspaceRepo) {
  if (register) {
    refreshBatch.clear()
    return prepareRepository(s, p, true, attempts, repo)
  }
  const target = repo ? repoTarget(p, repo) : undefined
  const batch = JSON.stringify([s.id, s.ssh, s.rented?.instance, p.id, target?.id ?? "", projectReposDigest(p), p.name, attempts])
  const existing = refreshBatch.get(batch)
  if (existing) return existing
  if (!refreshBatch.size) queueMicrotask(() => refreshBatch.clear())
  const pending = prepareRepository(s, p, false, attempts, repo)
  refreshBatch.set(batch, pending)
  return pending
}

async function prepareSingleRepo(s: Server, p: Project, target: RepoTarget, register: boolean, attempts: number) {
  const key = `${s.id} ${target.id}`
  if (register) known.delete(key)
  const title = target.repo.primary ? p.name : `${p.name} (${target.repo.name})`
  const syncHead = target.repo.primary
    ? ""
    : `git -C "$d" diff --quiet HEAD 2>/dev/null && git -C "$d" diff --cached --quiet 2>/dev/null && git -C "$d" checkout -q --detach "origin/$MAIN" 2>/dev/null || true`
  const script = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}; mkdir -p "$HOME/ichor/projects"
    exec 9>"$d.lock"; flock -w 150 9
    [ -d "$d/.git" ] || git clone -q "$URL" "$d" 9>&-
    ${STRUCTURE}
    [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
    git -C "$d" fetch -q --prune origin 9>&-
    ${syncHead}
    flock -u 9
    [ -n "$KNOWN" ] || out=$("$T3" project add "$d" --title "$NAME" 2>&1) || case "$out" in ${THERE}) ;;
      # Whatever the words are: a project whose threads T3 Code can list is there.
      *) "$T3" thread list --project "$d" --json >/dev/null 2>&1 || { printf '%s\\n' "$out" | head -3 >&2; exit 1; } ;; esac`
  for (let n = 1; ; n++) {
    const r = await cli(s, script, { ID: target.id, URL: target.url, MAIN: target.branch, NAME: title, KNOWN: known.has(key) ? "1" : "" }, "", 180_000)
    if (r.ok) return void known.add(key)
    if (n >= attempts || !passing.test(said(r))) throw new Error(`${s.id} cannot get the repository ${target.repo.name}: ${short(r)}`)
    await Bun.sleep(n * 3_000)
  }
}

async function prepareRepository(s: Server, p: Project, register: boolean, attempts: number, repo?: string | WorkspaceRepo) {
  if (repo !== undefined) {
    await prepareSingleRepo(s, p, repoTarget(p, repo), register, attempts)
    return
  }
  const repos = projectRepos(p)
  await prepareSingleRepo(s, p, repoTarget(p, repos[0]!), register, attempts)
  for (const extra of repos.slice(1)) {
    await prepareSingleRepo(s, p, repoTarget(p, extra), register, attempts)
  }
}

export const OLD_COPY = "\n\nYour copy of the code may be old: it could not be brought up to date."

/** Brings the worktree that stands on `branch` up to the newest main. Only forward: nothing is reset or thrown away. */
export async function refresh(s: Server, p: Project, branch: string | undefined, repo?: string | WorkspaceRepo): Promise<boolean> {
  if (!branch) return false
  const target = repoTarget(p, repo)
  const script = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}
    exec 9>"$d.lock"; flock -w 20 9
    w=$(git -C "$d" worktree list --porcelain | awk -v b="branch refs/heads/$BRANCH" '/^worktree /{w=substr($0,10)} $0==b{print w; exit}')
    [ -n "$w" ]
    [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
    git -C "$d" fetch -q origin 9>&-
    git -C "$w" merge-base --is-ancestor "origin/$MAIN" HEAD || git -C "$w" merge -q --ff-only "origin/$MAIN" 9>&-`
  const ok = (await cli(s, script, { ID: target.id, URL: target.url, BRANCH: branch, MAIN: target.branch }, "", 60_000)).ok
  if (!repo && isMultiRepo(p)) {
    for (const extra of projectRepos(p).slice(1)) {
      const et = repoTarget(p, extra)
      const sync = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}
        [ -d "$d/.git" ] || exit 0
        exec 9>"$d.lock"; flock -w 20 9
        [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
        git -C "$d" fetch -q --prune origin 9>&-
        git -C "$d" diff --quiet HEAD 2>/dev/null && git -C "$d" diff --cached --quiet 2>/dev/null && git -C "$d" checkout -q --detach "origin/$MAIN" 2>/dev/null || true`
      await cli(s, sync, { ID: et.id, URL: et.url, MAIN: et.branch }, "", 60_000).catch(() => {})
    }
  }
  return ok
}

export type Listed = {
  threadId: string
  branch?: string | null
  activeRunId?: string | null
  movedTo?: unknown
  readOnly?: boolean
  projectId?: string
  title: string
  status: string
  link: string
  createdAt?: string
  updatedAt: string
  settled?: boolean
  settledAt?: string | null
  snoozed?: boolean
  pinned?: boolean
  blockedOnThreadWait?: boolean
  pendingBackgroundTasks?: readonly unknown[] | number | null
  waitingForInput?: boolean
  parentThreadId?: string | null
}

/** Every thread of the project on this server, including settled ones. `undefined` means that the server did not say. */
export async function listThreads(s: Server, p: Project, ms = 30_000, strict: boolean | "cleanup" = false, repo?: string | WorkspaceRepo): Promise<Listed[] | undefined> {
  const target = repoTarget(p, repo)
  const result = await threads.list(s, { checkout: target.id, missing: strict === true ? "fail" : "empty" }, ms)
  if (result.ok) return result.value
}

/** Every thread of a T3 Code project (by project id or folder) on this server. `undefined` means the server did not say. */
export async function listProjectThreads(s: Server, project: string): Promise<Listed[] | undefined> {
  const result = await threads.list(s, { project })
  if (result.ok) return result.value
}

/** The unsettled threads of the project with this title, newest first. `undefined` means that the server did not say. */
async function titled(s: Server, p: Project, name: string, ms?: number, repo?: string | WorkspaceRepo): Promise<Listed[] | undefined> {
  const list = await listThreads(s, p, ms, false, repo)
  if (!list) return
  const oldName = name.includes("[ANGEL R") ? name.replace("[ANGEL R", "[JUDGE R") : undefined
  const matches = list.filter(t => !t.settled && !retired.has(`${s.id} ${t.threadId}`) && (t.title === name || (oldName !== undefined && t.title === oldName))).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  if (matches.some(t => t.movedTo != null || t.readOnly)) return
  return matches
}

const GONE = /\bthread\b[^\r\n]*(?:no longer available|was not found)/i
const MULTI_QUESTION_REFUSAL_RE = /\bwaiting on (\d+) questions?\b/i
const SINGLE_QUESTION_REFUSAL_RE = /\bwaiting on a question\b/i

/** A local branch name is taken and a second lookup confirmed no matching launch. */
export class BranchTaken extends Error {}

export type GoneKind = "agent" | "server"
export type RefusalKind = "approval" | "questions"

/** Structured failure from agent transport, lookup, or send boundaries. Absence of `gone` means disappearance was not established. */
export class AgentFailure extends Error {
  readonly gone?: GoneKind
  readonly refusal?: RefusalKind
  readonly questionCount?: number
  readonly diagnostic?: string
  constructor(
    message: string,
    opts?: { gone?: GoneKind; refusal?: RefusalKind; questionCount?: number; diagnostic?: string },
  ) {
    super(message)
    this.name = "AgentFailure"
    if (opts?.gone) this.gone = opts.gone
    if (opts?.refusal) this.refusal = opts.refusal
    if (typeof opts?.questionCount === "number" && Number.isFinite(opts.questionCount) && opts.questionCount > 0) {
      this.questionCount = Math.floor(opts.questionCount)
    }
    if (opts?.diagnostic) this.diagnostic = opts.diagnostic
  }
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err
  if (err instanceof Error) return err.message
  if (err && typeof err === "object") {
    try { return JSON.stringify(err) } catch {}
  }
  return err === undefined || err === null ? "" : String(err)
}

function classifySendError(raw: string, serverId: string): AgentFailure | undefined {
  if (!raw) return undefined
  if (GONE.test(raw)) return new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: raw.slice(0, 300) })
  if (isApprovalRefusal(raw)) {
    return new AgentFailure("The agent waits for a permission that Ichor cannot give.", {
      refusal: "approval",
      diagnostic: raw.slice(0, 300),
    })
  }
  const multi = MULTI_QUESTION_REFUSAL_RE.exec(raw)
  if (multi) {
    const count = Number(multi[1])
    if (Number.isFinite(count) && count > 1) {
      return new AgentFailure(`The agent waits on ${count} questions that Ichor cannot read.`, {
        refusal: "questions",
        questionCount: count,
        diagnostic: raw.slice(0, 300),
      })
    }
    return new AgentFailure("The agent waits for an answer that Ichor cannot read.", {
      refusal: "questions",
      questionCount: Number.isFinite(count) && count > 0 ? count : 1,
      diagnostic: raw.slice(0, 300),
    })
  }
  if (SINGLE_QUESTION_REFUSAL_RE.test(raw)) {
    return new AgentFailure("The agent waits for an answer that Ichor cannot read.", {
      refusal: "questions",
      questionCount: 1,
      diagnostic: raw.slice(0, 300),
    })
  }
  void serverId
  return undefined
}

export type ThreadMessage = {
  role: string
  text: string
  runId?: string
  createdBy?: string
  creationSource?: string
  senderThreadId?: string
}

type ShownThread = {
  movedTo?: unknown
  readOnly?: boolean
  parentThreadId?: string | null
  latestRunId?: string | null
  activeRunId?: string | null
  threadId?: string
  projectId?: string
  title?: string
  status: string
  link: string
  branch?: string | null
  worktreePath?: string | null
  createdAt?: string
  updatedAt: string
  settled?: boolean
  settledAt?: string | null
  snoozed?: boolean
  pinned?: boolean
  waitingForInput?: boolean
  blockedOnThreadWait?: boolean
  pendingBackgroundTasks?: readonly unknown[] | number | null
  runCount?: number
  pendingRequestCount?: number
  pendingQuestionRequestIds?: string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: string[] | null
  pendingRequests?: unknown[]
  queuedMessageCount?: number
  pendingMessageCount?: number
  queuedMessages?: unknown[]
  pendingMessages?: unknown[]
}

export type ThreadShown = {
  latestRun?: { runId?: string; status?: string }
  provider?: ProviderSignal
  thread: ShownThread
  messages?: ThreadMessage[]
  items?: ErrorActivity[]
  activity?: ErrorActivity[]
  error?: unknown
}

/** Ownership needs a fresh, strict show, never the cached worker feed. */
export async function writerDetails(s: Server, id: string, observe = false) {
  const d = await show(s, id, 1, 20_000, "writer", observe)
  if (!("thread" in d)) noteRepairRead(d)
  if ("thread" in d && d.thread.threadId === id && Array.isArray(d.messages)) return d
}

async function show(s: Server, thread: string, messages = 0, ms = 25_000, strict: boolean | "writer" = false, observe = false): Promise<ThreadShown | Ran> {
  const r = await threads.show(s, thread, messages, ms, observe, !!strict)
  if (!r.ok) return r
  const d = r.value
  // A successful writer lookup can include the last failed turn’s provider error.
  // A CLI error or evidence for another turn cannot authorize a handoff.
  const failedTurn = strict === "writer" && d?.thread?.status === "failed" && !d.thread.activeRunId
    && !!d.error && (typeof d.error === "string"
      ? d.thread.activeRunId === null && !!d.thread.latestRunId && Array.isArray(d.messages)
        && d.thread.latestRunId === d.messages.at(-1)?.runId
      : typeof d.error === "object" && !Array.isArray(d.error)
        && (!("runId" in d.error) || (!!d.thread.latestRunId && d.error.runId === d.thread.latestRunId)))
  if (strict && d.error && !failedTurn) return { ok: false, out: "", err: "Thread details unavailable" }
  return d
}

/** Strict, uncached observation for the read-only worker audit. */
export async function inspectWorkerTurn(s: Server, thread: string) {
  const d = await show(s, thread, 1, 20_000, true, true)
  if ("thread" in d && d.thread.threadId === thread) return d
}

export type ThreadInfo = { ok: true; thread: ShownThread } | { ok: false; gone: boolean; why: string; unavailable?: true }

/** Fresh details of one thread via `t3 thread show`. */
export async function threadInfo(s: Server, thread: string, strict = true): Promise<ThreadInfo> {
  const d = await show(s, thread, 0, 25_000, strict)
  if ("thread" in d) return { ok: true, thread: d.thread }
  const raw = said(d)
  const gone = GONE.test(raw)
  if (d.lost || d.notStarted || (!gone && passing.test(raw))) {
    return { ok: false, gone: false, unavailable: true, why: "Thread details unavailable" }
  }
  return { ok: false, gone, why: short(d) }
}

export type FetchMessagesResult =
  | { ok: true; data: ThreadShown; reduced: boolean }
  | { ok: false; gone: boolean; tooBig?: boolean; why: string }

const FETCH_COUNTS = [500, 200, 100, 50, 20, 10, 5, 2, 1]

/**
 * Fetches messages of a thread with `t3 thread show --messages N --json`.
 * Because `servers.ts` cuts stdout at 8,000,000 chars, retries with fewer messages when JSON is truncated.
 */
export async function fetchMessages(s: Server, thread: string, maxMessages = 500): Promise<FetchMessagesResult> {
  const counts = FETCH_COUNTS.filter(n => n <= maxMessages)
  if (!counts.length || counts[0] !== maxMessages) counts.unshift(Math.max(1, maxMessages))
  let truncated = false
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i]!
    const r = await threads.show(s, thread, n, 30_000)
    if (r.ok) return { ok: true, data: { ...r.value, messages: r.value.messages ?? [] }, reduced: i > 0 }
    if (r.kind === "failed" && GONE.test(said(r))) return { ok: false, gone: true, why: "The agent's messages are gone from its server." }
    // Cut stdout at 8M characters (or malformed/truncated JSON on exit 0) -> retry with fewer messages.
    if (r.kind === "unreadable" || (r.kind === "failed" && r.out.length >= 7_500_000)) {
      truncated = true
      continue
    }
    return { ok: false, gone: false, why: short(r) }
  }
  return { ok: false, gone: false, tooBig: truncated, why: truncated ? "The agent's messages were too large to read." : "The server did not answer." }
}

/** The branch of a thread: string when known, null when the thread is gone, undefined when unknown or the server did not say. */
export async function threadBranch(s: Server, thread: string): Promise<string | null | undefined> {
  const d = await show(s, thread, 0)
  if (!("thread" in d)) return !d.lost && !d.notStarted && GONE.test(said(d)) ? null : undefined
  return d.thread.branch || undefined
}

/** Only a proven refusal permits a different server to launch the same work. */
export class WorkerStartRefused extends Error {}
export class WorkerStartUnknown extends Error {
  constructor(message = "Worker launch is uncertain. Check the original server before trying again.") {
    super(message)
  }
}

type WorkerIdentity = { title: string; branch: string; model: string; repo?: string; questId?: string; key?: string; phase?: string; token?: string }

/** T3 scopes the list by checkout path. Its internal project UUID is not Ichor's project id. */
export async function findWorkerStart(s: Server, p: Project, x: WorkerIdentity): Promise<Run | null | undefined> {
  return probeWorker(s, p, x, Date.now() + 20_000)
}

type RoutineLaunch = NonNullable<Message["routineLaunch"]>

export async function findRoutineLaunch(s: Server, p: Project, launch: RoutineLaunch): Promise<Run | null | undefined> {
  if (launch.server !== s.id) return
  return probeWorker(s, p, launch, Date.now() + 20_000, true)
}

async function probeWorker(s: Server, p: Project, x: WorkerIdentity, deadline: number, routine = false): Promise<Run | null | undefined> {
  // Transport timeouts can include SSH cleanup. Never hold the caller through that grace period.
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(1, deadline - Date.now())) })
  try { return await Promise.race([readWorker(s, p, x, deadline, routine), timeout]) }
  finally { clearTimeout(timer) }
}

// Share only an outstanding read of the same worker and checkout. Hundreds of
// historical threads can make a list take seconds. Never cache a negative reply.
const readingWorkers = new Map<string, Promise<Listed[] | undefined>>()
const listingKey = (s: Server, p: Project, repo?: string) => {
  const t = repoTarget(p, repo)
  return JSON.stringify([s.id, s.ssh, s.rented?.instance, t.id, t.url, t.branch])
}
function workerList(s: Server, p: Project, ms: number, repo?: string) {
  const key = listingKey(s, p, repo)
  const current = readingWorkers.get(key)
  if (current) return current
  const read = listThreads(s, p, ms, true, repo).finally(() => {
    if (readingWorkers.get(key) === read) readingWorkers.delete(key)
  })
  readingWorkers.set(key, read)
  return read
}

// Ichor can have ended an attempt while T3 is still writing its old branch.
// Both the listing and the fresh details must rule out work that can resume.
const endedWorkerStates = new Set(["completed", "idle", "failed", "stopped", "interrupted", "cancelled"])
export function endedWorker(t: ShownThread) {
  if (t.readOnly || t.movedTo != null || !endedWorkerStates.has(t.status) || t.waitingForInput || t.blockedOnThreadWait) return false
  for (const count of [t.pendingRequestCount, t.pendingApprovalCount]) {
    if (count != null && count !== 0) return false
  }
  for (const items of [t.pendingRequests, t.pendingQuestionRequestIds, t.pendingApprovalRequestIds]) {
    if (items != null && (!Array.isArray(items) || items.length)) return false
  }
  const background = t.pendingBackgroundTasks
  return background == null || background === 0 || (Array.isArray(background) && !background.length)
}

async function readWorker(s: Server, p: Project, x: WorkerIdentity, deadline: number, routine: boolean): Promise<Run | null | undefined> {
  const left = () => Math.max(3_000, deadline - Date.now())
  if (routine) {
    if (s.rented || !(x.title.startsWith("[GOD] ") ? forGods(s) : allowed(p, s))) return
    if (!supportedRoutineModel(x.model) || serverModel(s, x.model) !== x.model) return
  } else if (!worker(s) || (s.rented?.project && s.rented.project !== p.id)) return
  // A lookup may outlive the rental. A command after sleep requests a paid wake.
  const awake = () => !s.rented || (get("server", s.id)?.rented ?? s.rented).state === "awake"
  if (!awake() || deadline - Date.now() < 500) return
  const list = await workerList(s, p, left(), x.repo)
  if (!list || Date.now() >= deadline) return
  const candidates: Listed[] = []
  const ids = new Set<string>()
  const valid = (v: unknown): v is string => typeof v === "string" && !!v.trim()
  let projectId: string | undefined
  for (const row of list) {
    if (!row || !valid(row.threadId) || ids.has(row.threadId) || !valid(row.title) || !valid(row.status) ||
        !valid(row.projectId) || (projectId && projectId !== row.projectId) ||
        (row.settled !== undefined && typeof row.settled !== "boolean")) return
    ids.add(row.threadId)
    projectId = row.projectId
    if (row.title !== x.title) continue
    if (row.status === "preparing" || row.movedTo != null || row.readOnly || candidates.length >= 16) return
    candidates.push(row)
  }
  if (!candidates.length) return null
  let match: ShownThread | undefined, failedSibling = false
  for (const row of candidates) {
    if (deadline - Date.now() < 500 || !awake()) return
    const failedLookup = !routine && x.phase === "lookup" && row.status === "failed"
    const d = await show(s, row.threadId, failedLookup || (!routine && row.settled) ? 1 : 0, left(), failedLookup ? "writer" : true)
    if (!("thread" in d) || Date.now() >= deadline) return
    const t = d.thread
    if (!valid(t.status) || t.status === "preparing" || t.readOnly || (t.settled !== undefined && typeof t.settled !== "boolean") ||
        !valid(t.branch) || t.threadId !== row.threadId || t.title !== x.title || t.projectId !== row.projectId ||
        ("branch" in row && row.branch !== t.branch)) return
    if (failedLookup && t.branch === x.branch) return
    if (t.branch !== x.branch) {
      if (routine || !endedWorker(row) || !endedWorker(t)) return
      // Quest launches also need proof that this sibling belongs to an earlier attempt.
      if ((x.questId !== undefined || x.key !== undefined) &&
          !await onlyEarlierWorkers(p, x, [row], async () => d, s.id)) return
      if (failedLookup) failedSibling = true
      continue
    }
    if (match || (!routine && (row.settled || t.settled || retired.has(`${s.id} ${row.threadId}`)))) return
    match = { ...t, link: t.link || row.link || "" }
  }
  if (!match) return null
  // A preflight cannot have sent a replacement. A second, matching row needs inspection.
  if (failedSibling) return
  if (!match.threadId || typeof match.link !== "string" || !awake() || deadline - Date.now() < 500) return
  const id = match.threadId
  const cfg = await threads.configure(s, id, undefined, left())
  const value = cfg.ok ? cfg.value : undefined
  const there = serverModel(s, x.model), expected = model(there)
  if (Date.now() >= deadline || value?.instanceId !== expected.provider || value.model !== expected.name ||
      (value.projectId !== undefined && value.projectId !== projectId)) return
  const opt = optionFor(s.id, there)
  if (routine) {
    // A catalog refresh must never round a saved effort or hide missing evidence.
    if (expected.effort) {
      const options = Array.isArray(value.options) ? value.options.filter((o: { id?: string }) => o?.id === opt.id) : []
      if (options.length !== 1 || options[0]?.value !== expected.effort) return
    }
    return { server: s.id, thread: id, link: match.link, branch: x.branch, model: x.model, started: Date.now() }
  }
  const level = pickLevel(expected.effort, opt.levels)
  if (level) {
    if (!Array.isArray(value.options)) return
    const levels = value.options.filter((o: { id?: string }) => o?.id === opt.id)
    if (levels.length !== 1 || levels[0]?.value !== level) return
  }
  const effort = ((s.rented || s.proxied) && rentedName(x.model)?.effort) || level
  const { key } = splitModel(x.model)
  // Use the original worker clock for an exact durable launch match. This
  // bounds first-turn evidence even on legacy intents without a dated token.
  const now = Date.now(), task = x.key && /^ichor\/q\d+-\d+-/.test(x.branch)
  const created = task && Date.parse(match.createdAt ?? "") || 0
  const submitted = task && x.phase === "submit" && x.token && /^[a-f0-9]{24}$/.test(x.token)
    ? Number.parseInt(x.token.slice(0, 12), 16) : 0
  const since = Math.max(created, submitted)
  const repoTag = x.repo ? repoTarget(p, x.repo) : undefined
  return { server: s.id, thread: id, link: match.link, branch: x.branch,
    ...(repoTag && !repoTag.repo.primary ? { repo: repoTag.repo.id } : {}),
    model: effort ? `${key}:${effort}` : key, started: since > 0 && since <= now ? since : now }
}

/** A thread with this title on this branch: the start of an earlier try that did get through. */
async function started(s: Server, p: Project, name: string, branch: string, skip?: string,
  expected?: { provider: string; name: string }, deadline?: number, repo?: string) {
  const left = () => deadline ? Math.max(3_000, Math.min(5_000, deadline - Date.now())) : undefined
  if (deadline && deadline - Date.now() < 500) return
  const list = await titled(s, p, name, left(), repo)
  if (!list) return undefined
  for (const t of list.filter(t => t.threadId !== skip).slice(0, 5)) {
    if (deadline && deadline - Date.now() < 500) return
    const d = await show(s, t.threadId, 0, left())
    if (!("thread" in d) || d.thread.readOnly ||
        (t.projectId && d.thread.projectId && t.projectId !== d.thread.projectId)) return undefined
    if (d.thread.branch !== branch && (deadline || d.thread.branch || d.thread.status !== "preparing")) continue
    if (expected) {
      if (deadline && deadline - Date.now() < 500) return
      const cfg = await threads.configure(s, t.threadId, undefined, left())
      const value = cfg.ok ? cfg.value : undefined
      if (!value) return undefined
      if (value.instanceId !== expected.provider || value.model !== expected.name) continue
    }
    return { thread: t.threadId, link: d.thread.link }
  }
  return null
}

/** No reply (including an interrupted helper with empty stdout) is not a rejection. */
export class SoundDeliveryUnknown extends AgentFailure {
  constructor(readonly clientRequestId: string) {
    super("Sound delivery is unknown. Check the T3 thread before trying again.")
    this.name = "SoundDeliveryUnknown"
  }
}

async function reconcileSound<T>(clientRequestId: string, check: (deadline: number) => Promise<T | null | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000
  for (const delay of [0, 300, 1_000, 2_500]) {
    if (Date.now() + delay >= deadline) break
    if (delay) await Bun.sleep(delay)
    const seen = await check(deadline).catch(() => undefined)
    if (seen != null) return seen
  }
  throw new SoundDeliveryUnknown(clientRequestId)
}

export type SoundAttachment = {
  /** Absolute path already on the target server (from bring()). */
  path: string
  name: string
  mimeType: string
  sizeBytes: number
  sha256?: string
}

export type SoundSendOptions = {
  audioRequired?: boolean
  attachments: SoundAttachment[]
  /** Words-only message to send via the old CLI route if sound upload/send fails and we confirmed nothing arrived. */
  fallbackMessage?: string
  /** Lazy fallback builder (e.g. can wait for late words before falling back). */
  buildFallback?: () => Promise<string>
  /** Called if sound upload/send failed and fell back to words on the CLI route. */
  onFallback?: (why: string) => void
}

const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

/**
 * Runs on the target server in ONE MCP session:
 * - Issues a short-lived token (orchestration:read + orchestration:operate) kept in bash memory only.
 * - Opens an MCP session (JSON or SSE), finds projectId when launching in a workspace.
 * - For each file: calls t3_attachment_prepare_upload, POSTs exact bytes with `curl --data-binary "@path"` (no second copy over ssh).
 * - Sends attachments, launches a thread or interrupts a retired review.
 * - Always revokes the session token and deletes temporary files on exit.
 * Never prints words, recordings, or tokens.
 */
const MCP_SOUND_SCRIPT = `set -u
umask 077
sid=""
tok=""
esc_tok=""
tmp=""
cleanup() {
  if [ -n "$tmp" ]; then
    rm -rf "$tmp" >/dev/null 2>&1 || true
  fi
  if [ -n "$sid" ]; then
    "$T3" auth session revoke "$sid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

tmp=$(mktemp -d) || { echo "@err tmp"; exit 1; }
cat > "$tmp/req.json"

rt=""
rt_kind=""
for cand in "\${ICHOR_RT:-}" bun node "$HOME/.bun/bin/bun" "$HOME/.local/share/mise/shims/bun" "$HOME/.local/share/mise/shims/node"; do
  [ -n "$cand" ] || continue
  if "$cand" -e 'process.exit(0)' >/dev/null 2>&1; then rt="$cand"; rt_kind="js"; break; fi
done
if [ -z "$rt" ]; then
  for cand in python3 python; do
    if "$cand" -c 'import json, sys' >/dev/null 2>&1; then rt="$cand"; rt_kind="py"; break; fi
  done
fi
[ -n "$rt" ] || { echo "@err nort"; exit 1; }

scopes=(--scope orchestration:read)
if [ "\${ICHOR_STATUS_ONLY:-}" != 1 ]; then scopes+=(--scope orchestration:operate); fi
out=$("$T3" auth session issue "\${scopes[@]}" --subject mcp-client --ttl 5m --label ichor-sound --json 2>/dev/null) || { echo "@err auth"; exit 1; }
re_sid='"sessionId"[[:space:]]*:[[:space:]]*"([^"]+)"'
re_tok='"token"[[:space:]]*:[[:space:]]*"([^"]+)"'
[[ "$out" =~ $re_sid ]] && sid="\${BASH_REMATCH[1]}"
[[ "$out" =~ $re_tok ]] && tok="\${BASH_REMATCH[1]}"
unset out
[ -n "$sid" ] && [ -n "$tok" ] || { echo "@err auth"; exit 1; }

${mcpEndpointScript}

if [ "$rt_kind" = "js" ]; then
  origin=$(ICHOR_URL="$url" "$rt" -e 'console.log(new URL(process.env.ICHOR_URL).origin)' 2>/dev/null) || { echo "@err url"; exit 1; }
else
  origin=$("$rt" -c 'import sys, urllib.parse as u; p = u.urlparse(sys.argv[1]); print("%s://%s" % (p.scheme, p.netloc))' "$url" 2>/dev/null) || { echo "@err url"; exit 1; }
fi
[ -n "$origin" ] || { echo "@err url"; exit 1; }

bs='\\'
dq='"'
esc_tok=\${tok//"$bs"/"$bs$bs"}
esc_tok=\${esc_tok//"$dq"/"$bs$dq"}
unset tok

if [ "$rt_kind" = "js" ]; then
cat > "$tmp/helper.cjs" <<'JS'
const fs = require("fs");
const path = require("path");

const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const id = v => typeof v === "string" && v.trim().length > 0;
function refusal(value) {
  const text = String(value || "");
  const error = (() => { try { return JSON.parse(text); } catch { return null; } })();
  if (error?.code === "runtime_mode_escalation_denied") {
    const mismatch = /runs in full-access[/](default|plan), above this caller's approval-required[/](default|plan) limit/.test(error.message);
    console.log(mismatch ? "runtime_mode_escalation_denied mismatch" : "runtime_mode_escalation_denied");
  } else if (object(error) && error.code === "usage_limit_reached") {
    const provider = error.providerInstanceId ?? error.provider;
    if (typeof provider === "string" && /^[a-z0-9_-]{1,64}$/i.test(provider) && (!error.provider || error.provider === provider)) console.log("limit " + provider);
  } else if (/is waiting on a permission approval/i.test(text)) console.log("approval");
  else if (/thread was not found/i.test(text)) console.log("gone");
  else if (/provider instance ["'][^"']+["'] is disabled for project/i.test(text)) console.log("disabled");
  process.exit(1);
}
function result(raw) {
  const expected = readJson("body.json").id;
  const parse = text => { try { return JSON.parse(text); } catch { return null; } };
  const json = parse(raw);
  const replies = json ? [json] : raw.replace(/\\r\\n?/g, "\\n").split("\\n\\n").map(block =>
    parse(block.split("\\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).replace(/^ /, "")).join("\\n")));
  const matches = replies.filter(r => object(r) && r.id === expected);
  const rpc = matches[0];
  if (matches.length !== 1 || rpc.jsonrpc !== "2.0") process.exit(1);
  if (expected === 500 && "error" in rpc && !("result" in rpc)) {
    if (rpc.error?.data?.code === "runtime_mode_escalation_denied") refusal(JSON.stringify(rpc.error.data));
    if (rpc.error?.code === "runtime_mode_escalation_denied") refusal(JSON.stringify(rpc.error));
    if ([-32700, -32600, -32601, -32602].includes(rpc.error?.code)) console.log("rejected");
    process.exit(1);
  }
  if ("error" in rpc || !object(rpc.result)) process.exit(1);
  if (expected === 500 && rpc.result.isError === true) refusal(rpc.result.structuredContent?.code
    ? JSON.stringify(rpc.result.structuredContent) : rpc.result.content?.[0]?.text);
  if ("isError" in rpc.result && rpc.result.isError !== false) process.exit(1);
  return rpc.result;
}

function toolResult() {
  const r = result(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
  if ("structuredContent" in r) {
    if (!object(r.structuredContent)) process.exit(1);
    return r.structuredContent;
  }
  for (const item of Array.isArray(r.content) ? r.content : []) {
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    try {
      const data = JSON.parse(item.text);
      if (object(data)) return data;
    } catch {}
  }
  process.exit(1);
}

const [cmd, tmp, a3, a4, a5] = process.argv.slice(2);
const readJson = f => JSON.parse(fs.readFileSync(path.join(tmp, f), "utf8"));
const writeJson = (f, v) => fs.writeFileSync(path.join(tmp, f), JSON.stringify(v));
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };

if (cmd === "init") {
  const r = result(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
  process.exit(r.protocolVersion === "2025-06-18" && object(r.capabilities) ? 0 : 1);
}
if (cmd === "meta") {
  const req = readJson("req.json");
  console.log(req.mode || "");
  console.log(req.scratch ? "1" : "0");
  console.log((req.attachments || []).length);
  process.exit(0);
}
if (cmd === "proj_req") {
  const cursor = Number(a3) || 0;
  writeJson("body.json", { jsonrpc: "2.0", id: 10 + cursor, method: "tools/call", params: { name: "t3_project_list", arguments: { limit: 50, ...(cursor > 0 ? { cursor } : {}) } } });
  process.exit(0);
}
if (cmd === "proj_parse") {
  const rawTarget = a3, target = real(a3);
  const data = toolResult();
  for (const p of Array.isArray(data.projects) ? data.projects : []) {
    if (!p || typeof p !== "object") continue;
    const wr = p.workspaceRoot || p.path || p.cwd || "";
    if (wr === rawTarget || (wr && real(wr) === target)) {
      const pid = p.id || p.projectId || "";
      if (id(pid)) { console.log("FOUND " + pid); process.exit(0); }
    }
  }
  const nc = data.nextCursor;
  console.log(typeof nc === "number" && nc > 0 ? "NEXT " + nc : "NONE");
  process.exit(0);
}
if (cmd === "prep_req") {
  const idx = Number(a3);
  const req = readJson("req.json");
  const att = req.attachments[idx];
  let fpath = att.path;
  if (!fs.existsSync(fpath) || !fs.statSync(fpath).isFile()) { console.log("MISSING"); process.exit(2); }
  const size = fs.statSync(fpath).size;
  if (size <= 0) { console.log("EMPTY"); process.exit(2); }
  if (req.audioRequired) {
    if (size !== att.sizeBytes) process.exit(2);
    const bytes = fs.readFileSync(fpath);
    if (bytes.length !== size || (att.sha256 && require("crypto").createHash("sha256").update(bytes).digest("hex") !== att.sha256)) process.exit(2);
    fpath = path.join(tmp, "original-" + idx);
    fs.writeFileSync(fpath, bytes);
  }
  writeJson("body.json", { jsonrpc: "2.0", id: 100 + idx, method: "tools/call", params: { name: "t3_attachment_prepare_upload", arguments: { upload: { type: "file", name: att.name, mimeType: att.mimeType, sizeBytes: size } } } });
  console.log(fpath);
  console.log(att.mimeType);
  console.log(size);
  process.exit(0);
}
if (cmd === "prep_parse") {
  const idx = Number(a3), orig = a4, size = Number(a5);
  const req = readJson("req.json");
  const att = req.attachments[idx];
  const data = toolResult();
  const aid = data.attachmentId || data.id;
  const rel = data.relativeUrl;
  if (!data.uploadUrl && typeof rel === "string" && (rel.startsWith("//") || rel.includes(":"))) process.exit(1);
  const up = data.uploadUrl || (typeof rel === "string" && rel ? orig + "/" + rel.replace(/^\\//, "") : "");
  // Compare the literal authority curl will receive, including the port.
  if (!id(aid) || typeof up !== "string" || !up.startsWith(orig + "/") ||
      /[\\x00-\\x20\\x7f\\\\#"]/.test(up) || new URL(up).origin !== orig) process.exit(1);
  const pf = path.join(tmp, "prepared.json");
  const cur = fs.existsSync(pf) ? JSON.parse(fs.readFileSync(pf, "utf8")) : [];
  cur.push({ type: "file", id: String(aid), name: att.name, mimeType: att.mimeType, sizeBytes: size });
  fs.writeFileSync(pf, JSON.stringify(cur));
  console.log(up);
  process.exit(0);
}
if (cmd === "final_req") {
  const projectId = a3;
  const req = readJson("req.json");
  const mode = req.mode;
  const prepared = ["interrupt", "status"].includes(mode) ? [] : readJson("prepared.json");
  if (req.audioRequired && (!prepared.length || prepared.length !== req.attachments.length ||
      new Set(prepared.map(a => a.id)).size !== prepared.length)) { console.log("prepare"); process.exit(1); }
  let tool, args;
  if (mode === "status" || mode === "group") {
    tool = "t3_thread_read";
    args = { threadId: req.threadId, runLimit: 1, limit: 1, maxCharsPerItem: 1 };
  } else if (mode === "interrupt") {
    tool = "t3_thread_interrupt";
    args = { threadId: req.threadId, runId: req.runId, reason: "Superseded turn." };
  } else if (mode === "send") {
    tool = "t3_thread_send_attachments";
    args = { threadId: req.threadId, message: req.message, attachments: prepared, clientRequestId: req.clientRequestId };
  } else {
    tool = "t3_thread_launch";
    args = { title: req.title, message: req.message, attachments: prepared, modelSelection: req.modelSelection, clientRequestId: req.clientRequestId };
    if (req.planning) Object.assign(args, { interactionMode: "plan", runtimeMode: "approval-required" });
    if (req.scratch) args.scratch = true;
    else {
      args.projectId = projectId;
      if (req.workspaceStrategy) args.workspaceStrategy = req.workspaceStrategy;
    }
  }
  writeJson("body.json", { jsonrpc: "2.0", id: 500, method: "tools/call", params: { name: tool, arguments: args } });
  process.exit(0);
}
if (cmd === "group_req") {
  const req = readJson("req.json"), th = toolResult().thread;
  if (th?.threadId !== req.threadId || th.projectId !== a3 || !th.title?.startsWith(req.prefix) ||
      (req.branch && th.branch !== req.branch)) process.exit(1);
  if (th.group != null) { console.log("keep"); process.exit(0); }
  writeJson("body.json", { jsonrpc: "2.0", id: 501, method: "tools/call", params: {
    name: "t3_thread_group", arguments: { threadId: req.threadId, action: "group", group: req.group }
  } });
  process.exit(0);
}
if (cmd === "final_err") refusal(fs.readFileSync(path.join(tmp, "res.out"), "utf8"));
if (cmd === "final_parse") {
  const req = readJson("req.json");
  const data = toolResult();
  if (req.mode === "group") {
    if (!Number.isSafeInteger(data.sequence)) process.exit(1);
    console.log(JSON.stringify({ ok: true }));
  } else if (req.mode === "status") {
    const th = data.thread, runs = data.recentRuns;
    if (th?.threadId !== req.threadId || th.activeRunId !== null || th.pendingRequestCount !== 0 ||
        !Array.isArray(runs) || runs.length !== 1 || !id(runs[0]?.runId) || !runs[0].completedAt ||
        (th.latestRunId != null && th.latestRunId !== runs[0].runId) || th.runCount !== runs[0].ordinal ||
        th.status !== runs[0].status) process.exit(1);
    console.log(JSON.stringify({ ok: true, runId: runs[0].runId, count: th.runCount, status: th.status }));
  } else if (req.mode === "launch") {
    const th = data.thread && typeof data.thread === "object" ? data.thread : {};
    const tid = data.threadId || th.threadId || th.id || data.id || "";
    const link = data.link || th.link || "";
    if (!id(tid) || typeof link !== "string") process.exit(1);
    console.log(JSON.stringify({ ok: true, threadId: String(tid), link: String(link) }));
  } else if (req.mode === "interrupt") {
    if (data.threadId !== req.threadId || (req.runId && data.runId !== req.runId) || !id(data.status)) process.exit(1);
    console.log(JSON.stringify({ ok: true }));
  } else {
    if (!(data.ok === true && !("threadId" in data)) &&
        (data.threadId !== req.threadId || !id(data.messageId) || !id(data.runId) || !id(data.status))) process.exit(1);
    console.log(JSON.stringify({ ok: true }));
  }
  process.exit(0);
}
JS
helper() { "$rt" "$tmp/helper.cjs" "$@"; }
else
cat > "$tmp/helper.py" <<'PY'
import json, os, re, sys

def valid_id(v):
    return isinstance(v, str) and bool(v.strip())

def refusal(value):
    text = str(value or "")
    try:
        error = json.loads(text)
    except ValueError:
        error = None
    if isinstance(error, dict) and error.get("code") == "runtime_mode_escalation_denied":
        mismatch = re.search("runs in full-access/(default|plan), above this caller's approval-required/(default|plan) limit", str(error.get("message")))
        print("runtime_mode_escalation_denied mismatch" if mismatch else "runtime_mode_escalation_denied")
    elif isinstance(error, dict) and error.get("code") == "usage_limit_reached":
        provider = error.get("providerInstanceId", error.get("provider"))
        if isinstance(provider, str) and re.fullmatch("[a-z0-9_-]{1,64}", provider, re.I) and error.get("provider", provider) == provider:
            print("limit " + provider)
    elif re.search("is waiting on a permission approval", text, re.I):
        print("approval")
    elif re.search("thread was not found", text, re.I):
        print("gone")
    elif re.search("""provider instance ["'][^"']+["'] is disabled for project""", text, re.I):
        print("disabled")
    sys.exit(1)

def result():
    expected = json.load(open(os.path.join(tmp, "body.json")))["id"]
    raw = open(os.path.join(tmp, "res.out")).read()
    try:
        replies = [json.loads(raw)]
    except ValueError:
        replies = []
        for block in raw.split("\\n\\n"):
            lines = [line[5:].lstrip(" ") for line in block.split("\\n") if line.startswith("data:")]
            try:
                replies.append(json.loads("\\n".join(lines)))
            except ValueError:
                pass
    matches = [r for r in replies if isinstance(r, dict) and type(r.get("id")) in (int, float) and r["id"] == expected]
    if len(matches) != 1:
        sys.exit(1)
    rpc = matches[0]
    if rpc.get("jsonrpc") != "2.0":
        sys.exit(1)
    if expected == 500 and isinstance(rpc.get("error"), dict) and "result" not in rpc:
        for detail in (rpc["error"].get("data"), rpc["error"]):
            if isinstance(detail, dict) and detail.get("code") == "runtime_mode_escalation_denied":
                refusal(json.dumps(detail))
        if rpc["error"].get("code") in (-32700, -32600, -32601, -32602):
            print("rejected")
        sys.exit(1)
    if "error" in rpc or not isinstance(rpc.get("result"), dict):
        sys.exit(1)
    if expected == 500 and rpc["result"].get("isError") is True:
        detail = rpc["result"].get("structuredContent")
        if isinstance(detail, dict) and detail.get("code"):
            refusal(json.dumps(detail))
        content = rpc["result"].get("content")
        if isinstance(content, list) and content and isinstance(content[0], dict):
            refusal(content[0].get("text"))
    if rpc["result"].get("isError", False) is not False:
        sys.exit(1)
    return rpc["result"]

def tool_result():
    r = result()
    if "structuredContent" in r:
        if not isinstance(r["structuredContent"], dict):
            sys.exit(1)
        return r["structuredContent"]
    for item in r.get("content") or []:
        if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
            try:
                data = json.loads(item["text"])
                if isinstance(data, dict):
                    return data
            except ValueError:
                pass
    sys.exit(1)

cmd = sys.argv[1]
tmp = sys.argv[2]

if cmd == "init":
    r = result()
    sys.exit(0 if r.get("protocolVersion") == "2025-06-18" and isinstance(r.get("capabilities"), dict) else 1)

if cmd == "meta":
    req = json.load(open(os.path.join(tmp, "req.json")))
    print(req.get("mode", ""))
    print("1" if req.get("scratch") else "0")
    print(len(req.get("attachments") or []))
    sys.exit(0)

if cmd == "proj_req":
    cursor = int(sys.argv[3])
    body = {"jsonrpc": "2.0", "id": 10 + cursor, "method": "tools/call", "params": {"name": "t3_project_list", "arguments": {"limit": 50, **({"cursor": cursor} if cursor > 0 else {})}}}
    json.dump(body, open(os.path.join(tmp, "body.json"), "w"))
    sys.exit(0)

if cmd == "proj_parse":
    target = os.path.realpath(sys.argv[3])
    raw_target = sys.argv[3]
    data = tool_result()
    for p in data.get("projects") or []:
        if not isinstance(p, dict):
            continue
        wr = p.get("workspaceRoot") or p.get("path") or p.get("cwd") or ""
        if wr == raw_target or (wr and os.path.realpath(wr) == target):
            pid = p.get("id") or p.get("projectId") or ""
            if valid_id(pid):
                print("FOUND " + str(pid))
                sys.exit(0)
    nc = data.get("nextCursor")
    if isinstance(nc, int) and nc > 0:
        print("NEXT " + str(nc))
    else:
        print("NONE")
    sys.exit(0)

if cmd == "prep_req":
    idx = int(sys.argv[3])
    req = json.load(open(os.path.join(tmp, "req.json")))
    att = req["attachments"][idx]
    path = att["path"]
    if not os.path.isfile(path):
        print("MISSING")
        sys.exit(2)
    size = os.path.getsize(path)
    if size <= 0:
        print("EMPTY")
        sys.exit(2)
    if req.get("audioRequired"):
        import hashlib
        if size != att["sizeBytes"]:
            sys.exit(2)
        with open(path, "rb") as source:
            data = source.read()
        if len(data) != size or (att.get("sha256") and hashlib.sha256(data).hexdigest() != att["sha256"]):
            sys.exit(2)
        path = os.path.join(tmp, "original-" + str(idx))
        with open(path, "wb") as snapshot:
            snapshot.write(data)
    body = {"jsonrpc": "2.0", "id": 100 + idx, "method": "tools/call", "params": {"name": "t3_attachment_prepare_upload", "arguments": {"upload": {"type": "file", "name": att["name"], "mimeType": att["mimeType"], "sizeBytes": size}}}}
    json.dump(body, open(os.path.join(tmp, "body.json"), "w"))
    print(path)
    print(att["mimeType"])
    print(size)
    sys.exit(0)

if cmd == "prep_parse":
    idx = int(sys.argv[3])
    origin = sys.argv[4]
    size = int(sys.argv[5])
    req = json.load(open(os.path.join(tmp, "req.json")))
    att = req["attachments"][idx]
    data = tool_result()
    aid = data.get("attachmentId") or data.get("id")
    rel = data.get("relativeUrl")
    if not data.get("uploadUrl") and isinstance(rel, str) and (rel.startswith("//") or ":" in rel):
        sys.exit(1)
    up = data.get("uploadUrl") or (origin + "/" + (rel[1:] if rel.startswith("/") else rel) if isinstance(rel, str) and rel else "")
    if not valid_id(aid) or not isinstance(up, str) or not up.startswith(origin + "/") or any(ord(c) <= 32 or ord(c) == 127 or c in '\\\\#"' for c in up):
        sys.exit(1)
    pf = os.path.join(tmp, "prepared.json")
    cur = json.load(open(pf)) if os.path.exists(pf) else []
    cur.append({"type": "file", "id": str(aid), "name": att["name"], "mimeType": att["mimeType"], "sizeBytes": size})
    json.dump(cur, open(pf, "w"))
    print(up)
    sys.exit(0)

if cmd == "final_req":
    project_id = sys.argv[3]
    req = json.load(open(os.path.join(tmp, "req.json")))
    mode = req["mode"]
    prepared = [] if mode in ("interrupt", "status") else json.load(open(os.path.join(tmp, "prepared.json")))
    if req.get("audioRequired") and (not prepared or len(prepared) != len(req["attachments"]) or len(set(a["id"] for a in prepared)) != len(prepared)):
        print("prepare")
        sys.exit(1)
    if mode in ("status", "group"):
        tool = "t3_thread_read"
        args = {"threadId": req["threadId"], "runLimit": 1, "limit": 1, "maxCharsPerItem": 1}
    elif mode == "interrupt":
        tool = "t3_thread_interrupt"
        args = {"threadId": req["threadId"], "runId": req["runId"], "reason": "Superseded turn."}
    elif mode == "send":
        args = {"threadId": req["threadId"], "message": req["message"], "attachments": prepared, "clientRequestId": req["clientRequestId"]}
        tool = "t3_thread_send_attachments"
    else:
        args = {"title": req["title"], "message": req["message"], "attachments": prepared, "modelSelection": req["modelSelection"], "clientRequestId": req["clientRequestId"]}
        if req.get("planning"):
            args.update(interactionMode="plan", runtimeMode="approval-required")
        if req.get("scratch"):
            args["scratch"] = True
        else:
            args["projectId"] = project_id
            if req.get("workspaceStrategy"):
                args["workspaceStrategy"] = req["workspaceStrategy"]
        tool = "t3_thread_launch"
    body = {"jsonrpc": "2.0", "id": 500, "method": "tools/call", "params": {"name": tool, "arguments": args}}
    json.dump(body, open(os.path.join(tmp, "body.json"), "w"))
    sys.exit(0)

if cmd == "group_req":
    req = json.load(open(os.path.join(tmp, "req.json")))
    th = tool_result()["thread"]
    if (th["threadId"] != req["threadId"] or th["projectId"] != sys.argv[3] or not th["title"].startswith(req["prefix"]) or
        (req.get("branch") and th.get("branch") != req["branch"])):
        sys.exit(1)
    if th.get("group") is not None:
        print("keep")
        sys.exit(0)
    args = {"threadId": req["threadId"], "action": "group", "group": req["group"]}
    json.dump({"jsonrpc": "2.0", "id": 501, "method": "tools/call", "params": {"name": "t3_thread_group", "arguments": args}}, open(os.path.join(tmp, "body.json"), "w"))
    sys.exit(0)

if cmd == "final_err":
    refusal(open(os.path.join(tmp, "res.out")).read())
if cmd == "final_parse":
    req = json.load(open(os.path.join(tmp, "req.json")))
    data = tool_result()
    if req["mode"] == "group":
        if type(data.get("sequence")) is not int:
            sys.exit(1)
        print(json.dumps({"ok": True}))
    elif req["mode"] == "status":
        th, runs = data["thread"], data["recentRuns"]
        if (th["threadId"] != req["threadId"] or th["activeRunId"] is not None or th["pendingRequestCount"] != 0 or
            len(runs) != 1 or not valid_id(runs[0]["runId"]) or not runs[0]["completedAt"] or
            th.get("latestRunId") not in (None, runs[0]["runId"]) or th["runCount"] != runs[0]["ordinal"] or
            th["status"] != runs[0]["status"]):
            sys.exit(1)
        print(json.dumps({"ok": True, "runId": runs[0]["runId"], "count": th["runCount"], "status": th["status"]}))
    elif req["mode"] == "launch":
        th = data.get("thread") if isinstance(data.get("thread"), dict) else {}
        tid = data.get("threadId") or th.get("threadId") or th.get("id") or data.get("id") or ""
        link = data.get("link") or th.get("link") or ""
        if not valid_id(tid) or not isinstance(link, str):
            print("ERR no_thread_id")
            sys.exit(1)
        print(json.dumps({"ok": True, "threadId": str(tid), "link": str(link)}))
    elif req["mode"] == "interrupt":
        if data.get("threadId") != req["threadId"] or (req.get("runId") and data.get("runId") != req["runId"]) or not valid_id(data.get("status")):
            sys.exit(1)
        print(json.dumps({"ok": True}))
    else:
        legacy = data.get("ok") is True and "threadId" not in data
        if not legacy and (data.get("threadId") != req["threadId"] or not all(valid_id(data.get(k)) for k in ("messageId", "runId", "status"))):
            sys.exit(1)
        print(json.dumps({"ok": True}))
    sys.exit(0)
PY
helper() { "$rt" "$tmp/helper.py" "$@"; }
fi

mcp_sid=""
mcp_post() {
  local body_file="$1"
  local code=""
  if [ -n "$mcp_sid" ]; then
    code=$(printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: application/json"\\nheader = "Accept: application/json, text/event-stream"\\nheader = "Expect:"\\nheader = "Mcp-Session-Id: %s"\\n' "$esc_tok" "$mcp_sid" | curl -q -g --noproxy '*' -sS -m 90 -K - -D "$tmp/res.hdr" -o "$tmp/res.out" -w '%{http_code}' -X POST --data-binary "@$body_file" "$url") || return 1
  else
    code=$(printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: application/json"\\nheader = "Accept: application/json, text/event-stream"\\nheader = "Expect:"\\n' "$esc_tok" | curl -q -g --noproxy '*' -sS -m 90 -K - -D "$tmp/res.hdr" -o "$tmp/res.out" -w '%{http_code}' -X POST --data-binary "@$body_file" "$url") || return 1
  fi
  printf '%s' "$code" > "$tmp/res.code"
  case "$code" in
    2*) return 0 ;;
    *) return 1 ;;
  esac
}

printf '%s' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"ichor","version":"1"}}}' > "$tmp/body.json"
if ! mcp_post "$tmp/body.json"; then
  code=$(cat "$tmp/res.code" 2>/dev/null || echo "")
  case "$code" in 401|403) echo "@err auth" ;; *) echo "@err init" ;; esac
  exit 1
fi
helper init "$tmp" || { echo "@err init"; exit 1; }
mcp_sid=$(awk 'tolower($0) ~ /^mcp-session-id:/{sub(/^[^:]*:[ \\t]*/,""); sub(/\\r$/,""); print; exit}' "$tmp/res.hdr")

[[ "$mcp_sid" =~ ^[a-zA-Z0-9._:-]*$ ]] || { echo "@err init"; exit 1; }
printf '%s' '{"jsonrpc":"2.0","method":"notifications/initialized"}' > "$tmp/body.json"
mcp_post "$tmp/body.json" >/dev/null 2>&1 || { echo "@err init"; exit 1; }

{ IFS= read -r mode; IFS= read -r scratch; IFS= read -r att_count; } < <(helper meta "$tmp")
mode="\${mode:-}"
scratch="\${scratch:-0}"
att_count="\${att_count:-0}"

project_id=""
if { [ "$mode" = "launch" ] || [ "$mode" = "group" ]; } && [ "$scratch" != "1" ]; then
  d="$HOME/ichor/projects/$ID"
  cursor=0
  page=0
  while [ "$page" -lt 20 ]; do
    helper proj_req "$tmp" "$cursor" || { echo "@err noproject"; exit 1; }
    mcp_post "$tmp/body.json" || { echo "@err noproject"; exit 1; }
    pr=$(helper proj_parse "$tmp" "$d")
    case "$pr" in
      "FOUND "*) project_id="\${pr#FOUND }"; break ;;
      "NEXT "*) cursor="\${pr#NEXT }" ;;
      *) break ;;
    esac
    page=$((page + 1))
  done
  [ -n "$project_id" ] || { echo "@err noproject"; exit 1; }
fi

printf '[]' > "$tmp/prepared.json"
i=0
while [ "$i" -lt "$att_count" ]; do
  helper prep_req "$tmp" "$i" > "$tmp/ainfo" || { echo "@err missing"; exit 1; }
  { IFS= read -r up_path; IFS= read -r up_mime; IFS= read -r up_size; } < "$tmp/ainfo"
  up_path="\${up_path:-}"
  up_mime="\${up_mime:-}"
  up_size="\${up_size:-0}"
  [ -n "$up_path" ] && [ -f "$up_path" ] || { echo "@err missing"; exit 1; }
  mcp_post "$tmp/body.json" || { echo "@err prepare"; exit 1; }
  up_url=$(helper prep_parse "$tmp" "$i" "$origin" "$up_size") || { echo "@err prepare"; exit 1; }
  up_code=$(printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: %s"\\nheader = "Expect:"\\nurl = "%s"\\n' "$esc_tok" "$up_mime" "$up_url" | curl -q -g --noproxy '*' -sS -m 120 -K - -o "$tmp/up.out" -w '%{http_code}' -X POST --data-binary "@$up_path" 2>/dev/null) || { echo "@err upload"; exit 1; }
  case "$up_code" in
    2*) ;;
    *) echo "@err upload $up_code"; exit 1 ;;
  esac
  i=$((i + 1))
done

final_req=$(helper final_req "$tmp" "$project_id") || { echo "@err \${final_req:-$mode}"; exit 1; }
rm -f "$tmp/res.code" "$tmp/res.out"
if ! mcp_post "$tmp/body.json"; then
  reason=""
  if [ "$(cat "$tmp/res.code" 2>/dev/null)" = 429 ]; then reason=$(helper final_err "$tmp" || true); fi
  echo "@err \${reason:-$mode}"
  exit 1
fi
if [ "$mode" = "group" ]; then
  decision=$(helper group_req "$tmp" "$project_id") || exit 1
  if [ "$decision" = keep ]; then echo '@ichor-mcp-ok {"ok":true}'; exit 0; fi
  mcp_post "$tmp/body.json" || exit 1
fi
final_out=$(helper final_parse "$tmp") || { echo "@err \${final_out:-$mode}"; exit 1; }
printf '@ichor-mcp-ok %s\\n' "$final_out"
`

type McpSoundResult =
  | { ok: true; threadId?: string; link?: string }
  | { ok: false; err: string; preSend: boolean; noProject?: boolean }

function sanitizeAttachments(atts: readonly SoundAttachment[]): SoundAttachment[] {
  return atts.map(a => ({
    path: a.path,
    name: a.name.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200) || "audio",
    mimeType: SAFE_MIME_RE.test(a.mimeType.split(";")[0]!.trim()) ? a.mimeType.split(";")[0]!.trim() : "audio/wav",
    sizeBytes: a.sizeBytes,
  }))
}

function soundPayload(sound: SoundSendOptions, model: string) {
  if (!sound.audioRequired) return { attachments: sanitizeAttachments(sound.attachments) }
  if (!sound.attachments.length) throw new AudioUnavailable("The recording is missing.")
  let total = 0
  const attachments = Array.from(sound.attachments, (a, index) => {
    if (!a || !a.path?.startsWith("/") || /[\x00-\x1f\x7f]/.test(a.path) || !a.name || !a.mimeType) {
      throw new AudioUnavailable("An audio attachment is invalid.")
    }
    requireAudioFormat({ name: a.name, type: a.mimeType, size: a.sizeBytes }, model, index, total)
    const clean = sanitizeAttachments([a])[0]!
    if (clean.name !== a.name || clean.mimeType !== a.mimeType.split(";")[0]!.trim()) {
      throw new AudioUnavailable("An audio attachment could not be prepared safely.")
    }
    total += a.sizeBytes
    return { ...clean, sha256: a.sha256 }
  })
  return { attachments, audioRequired: true }
}

function audioFailure(tag: string) {
  if (tag === "sound rejected") return new AudioUnavailable("The server rejected the audio message.")
  if (tag === "sound missing") return new AudioUnavailable("A copied recording is missing or changed.")
  return new AudioUnavailable("The server could not upload the audio message.")
}

export async function runMcpSound(s: Server, env: Record<string, string>, payload: Record<string, unknown>, ms = 180_000): Promise<McpSoundResult> {
  const fullEnv = s.ssh ? env : { ICHOR_RT: process.execPath, ...env }
  const r = await cli(s, MCP_SOUND_SCRIPT, fullEnv, JSON.stringify(payload), ms)
  if (payload.mode === "launch" && !r.ok && !r.lost && r.notStarted)
    throw new WorkerStartRefused(r.err)
  const okLine = r.out.split("\n").findLast(l => l.startsWith("@ichor-mcp-ok "))
  if (okLine && (!payload.runId || (r.ok && !r.lost))) {
    try {
      const parsed = JSON.parse(okLine.slice("@ichor-mcp-ok ".length)) as { ok?: boolean; threadId?: string; link?: string }
      if (parsed?.ok === true && (payload.mode === "group" || payload.mode === "send" || payload.mode === "interrupt" || (typeof parsed.threadId === "string" && parsed.threadId.trim())))
        return { ok: true, threadId: parsed.threadId, link: parsed.link }
    } catch {}
  }
  if (payload.mode === "interrupt" && /^@err runtime_mode_escalation_denied( mismatch)?$/.test(r.out.trim()))
    return { ok: false, preSend: false, err: r.out.trim().slice(5) }
  const refusal = /^@err (limit [a-zA-Z0-9_-]{1,64}|gone|approval|disabled)$/.exec(r.out.trim())?.[1]
  if (refusal === "gone") throw new AgentFailure("The agent is gone.", { gone: "agent" })
  if (refusal === "approval") throw new AgentFailure("The agent waits for a permission that Ichor cannot give.", { refusal: "approval" })
  if (refusal === "disabled") {
    const why = 'provider instance "selected" is disabled for project'
    throw new AgentFailure(why, { diagnostic: why })
  }
  if (refusal?.startsWith("limit ")) throw new AgentFailure(refusal.slice(6) + " usage limit reached")
  const errTag = /^@err ([a-z]+)(?: [0-9]{3})?$/.exec(r.out.trim())?.[1] ?? ""
  const preSend = ["rejected", "tmp", "nort", "auth", "url", "init", "noproject", "missing", "prepare", "upload"].includes(errTag)
  const unknownErr = payload.mode === "interrupt" ? "Interruption outcome is unknown."
    : payload.mode === "status" ? "Status check failed."
    : "Sound delivery is unknown."
  return {
    ok: false,
    err: preSend ? `sound ${errTag}` : unknownErr,
    preSend,
    noProject: errTag === "noproject",
  }
}

const startingRoutines = new Set<string>()

export type SentMessage = { text: string; sent: number; acknowledged: number; runId?: string }
function acknowledgedMessage(reply: { err: string; value: { runId?: string | null } | null }, text: string, sent: number): SentMessage | undefined {
  if (!reply.value || reply.value.runId === null || reply.err.trim()) return
  return { text, sent, acknowledged: Date.now(), runId: reply.value.runId }
}

export async function start(s: Server, p: Project, x: { onLaunch?: (message: SentMessage) => void; exactRoutine?: boolean; ordinaryGodRoutine?: boolean; questId?: string; repo?: string; title: string; message: string; model: string; base: string; branch: string; sound?: SoundSendOptions; beforeLookup?: () => Promise<void> | void; beforeSubmit?: () => Promise<void>; guard?: () => boolean }): Promise<Run> {
  if (!modelRouteAllowed(x.model)) throw new Error(OPEN_CODE_CHOICE)
  if (x.questId !== undefined && get("quest", x.questId)?.project !== p.id) throw new Error("The quest is missing from this workspace.")
  const target = repoTarget(p, x.repo)
  const review = /^\[Q\d+\]\[ANGEL R\d+\]/.test(x.title)
  const flashReview = review && isFlash(x.model)
  const god = x.title.startsWith("[GOD] ")
  if (god ? !forGods(s) : review ? !angelHost(p, s) : !worker(s)) throw new Error(`This thread cannot run on ${s.id}.`)
  const routine = x.exactRoutine === true
  if (routine && !supportedRoutineModel(x.model)) throw new WorkerStartRefused("Unsupported routine model.")
  if (routine && (review || x.questId !== undefined || x.sound || s.rented || (!forGods(s) && !allowed(p, s))))
    throw new WorkerStartRefused("This routine needs an approved own server and a separate text thread.")
  const message = firstMessage(p, x.title, x.message)
  fits(message)
  const claim = routine ? JSON.stringify([p.id, x.branch]) : undefined
  if (claim) {
    if (startingRoutines.has(claim)) throw new WorkerStartUnknown()
    startingRoutines.add(claim)
  }
  const free = reserve(s.id, x.questId)
  try {
    const guarded = routine || (worker(s) && !review && !!(x.guard || x.beforeLookup || x.beforeSubmit))
    const check = () => { if (guarded && x.guard && !x.guard()) throw new SendCancelled() }
    // Hold the per-server wave slot only during the actual launch RPC, not pre-launch checks,
    // repo preparation (already coalesced by refreshBatch), thread lookups or retry sleeps.
    const runLaunch = async <T>(send: () => Promise<T>): Promise<T> => {
      const begun = await wave(s.id)
      const key = guarded ? listingKey(s, p, x.repo) : undefined
      if (key) readingWorkers.delete(key)
      try {
        if (guarded) check()
        else if (review && x.guard && !x.guard()) throw new SendCancelled()
        return await send()
      } finally {
        if (key) readingWorkers.delete(key)
        begun()
      }
    }
    check()
    if (guarded) await x.beforeLookup?.()
    check()
    try { await ready(s, p, false, guarded ? 1 : 3) }
    catch (e) {
      if (!guarded) throw e
      throw new WorkerStartRefused(errorText(e))
    }
    check()
    // A machine without logins has the same model under another name. The run keeps the name that everybody knows.
    const rented = !flashReview && (s.rented || s.proxied) ? rentedName(x.model) : undefined
    const there = rented?.model ?? x.model
    const launchPayload = x.sound && soundPayload(x.sound, there)
    const m = model(there)
    const opt = optionFor(s.id, there)
    const level = pickLevel(m.effort, opt.levels)
    const selection = { provider: m.provider, model: m.name, optionId: opt.id, optionValue: level ?? "" }
    const req = splitModel(x.model)
    // An effort that the name there carries is no option, and still the one that ran.
    const effort = rented?.effort ?? level
    const effectiveModel = effort ? `${req.key}:${effort}` : req.key
    const made = (thread: string, link: string, branch = x.branch): Run => ({ server: s.id, thread, link, model: effectiveModel, ...(target.repo.primary ? {} : { repo: target.repo.id }), branch, started: Date.now() })
    let replaceOld: Listed | undefined

    // A workspace has one God, and its God stays in one thread unless configure does not take effect.
    if (!routine && x.title.startsWith("[GOD] ")) {
      const list = await titled(s, p, x.title)
      if (!list) throw new Error(`The server ${s.id} does not list its agents.`)
      const old = list[0]
      if (old) {
        const c = await threads.configure(s, old.threadId, selection)
        let configured = false
        if (c.ok) {
          const got = await threads.configure(s, old.threadId)
          const cfg = got.ok ? got.value : undefined
          const sameOpt = !level || (Array.isArray(cfg?.options) && cfg.options.some(o => o?.id === opt.id && String(o?.value) === level))
          configured = cfg?.instanceId === m.provider && cfg?.model === m.name && sameOpt
        }
        if (configured) {
          const run = made(old.threadId, old.link)
          const fresh = await refresh(s, p, await threadBranch(s, old.threadId) || undefined)
          try {
            const suffix = fresh ? "" : OLD_COPY
            const soundOpt = x.sound?.attachments.length
              ? {
                  ...x.sound,
                  ...(x.sound.fallbackMessage !== undefined && { fallbackMessage: x.sound.fallbackMessage + suffix }),
                  ...(x.sound.buildFallback && { buildFallback: async () => (await x.sound!.buildFallback!()) + suffix }),
                }
              : undefined
            await send(run, x.message + suffix, { god: true }, soundOpt)
            const d = await show(s, old.threadId)
            return { ...run, branch: ("thread" in d && d.thread.branch) || x.branch }
          } catch (e) {
            if (e instanceof Asking) {
              void stop(run).catch(() => {})
              replaceOld = old
            } else throw e
          }
        } else {
          console.warn("The God starts a new thread for its new model:", c.ok ? "configure did not take effect" : short(c))
          replaceOld = old
        }
      }
    }

    const finish = async (run: Run): Promise<Run> => {
      if (replaceOld) {
        const staleId = replaceOld.threadId, staleLink = replaceOld.link
        retired.add(`${s.id} ${staleId}`)
        const res = await settle({ server: s.id, thread: staleId }, s)
        if (!res.ok) {
          const stale: Run = { server: s.id, thread: staleId, link: staleLink, model: "", started: Date.now() }
          void (async () => {
            for (const end = Date.now() + 30 * 60_000; Date.now() < end;) {
              await new Promise<void>(r => { const t = setTimeout(r, 10_000); t.unref?.() })
              const l = await look(stale, true)
              if (l.state === "done" || l.state === "failed") { await settle(stale, s); return }
            }
          })().catch(() => {})
        }
      }
      return run
    }

    const cliStart = async (msg: string): Promise<Run | { err: string; retryable: boolean; noProject: boolean; refused?: boolean; collision?: boolean }> => {
      fits(msg)
      let sent = Date.now()
      const r = await runLaunch(() => {
        sent = Date.now()
        return threads.start(s, { checkout: target.id, title: x.title, base: x.base, branch: x.branch, message: msg, ...selection })
      })
      if (r.ok) {
        const id = r.value.threadId
        const receipt = x.onLaunch && acknowledgedMessage(r, msg, sent)
        if (receipt) x.onLaunch?.(receipt)
        if (routine) return made(id, "") // Verify the branch and configuration below.
        const d = await show(s, id)
        return finish(made(id, "thread" in d ? d.thread.link : ""))
      }
      if (guarded) {
        if (!r.ok && !r.lost && r.notStarted) throw new WorkerStartRefused(r.err)
        const raw = said(r), err = cliError(r, there, x.model)
        // A quota or provider diagnostic can accompany an explicit CLI refusal.
        // Never infer this from a lost reply or mixed output streams.
        const failure = !r.ok && !r.lost && !(r.err.trim() && r.out.trim())
        const explicit = failure && /(?:^|\s)No thread was created\.$/.test(raw)
        if (!r.lost && !routine && !explicit && modelFailure(raw, there) !== "other") throw new Error(err)
        if (routine && !r.lost && disabledForProject.test(raw)) throw new WorkerStartRefused(err)
        const noProject = !r.lost && /^(?:error: )?no t3 code project\b/i.test(raw)
        const collision = failure && raw.includes(`Branch "${x.branch}" already exists in project `) &&
          /\bNo thread was created\. Pass a branch name that does not exist yet, or omit branch to get a generated name\.$/.test(raw)
        const none = explicit || collision
        const offline = /^(?:This rented machine sleeps|The Ichor agent there is not connected)\.$/.test(raw)
        return { err, retryable: false, noProject, refused: noProject || none || (!r.lost && offline),
          collision: none && raw.includes(`Branch "${x.branch}" already exists in project `) }
      }
      return { err: cliError(r, there, x.model), retryable: !disabledForProject.test(said(r)) && !LIMIT.test(said(r), there) && passing.test(said(r)), noProject: /no t3 code project/i.test(said(r)) }
    }

    const hasSound = !!x.sound?.attachments.length
    let fallback: string | undefined
    const clientRequestId = hasSound ? `ichor-start-${crypto.randomUUID()}` : ""
    const recoveredModel = review ? m : undefined
    const recoverLaunch = async () => {
      const found = await reconcileSound(clientRequestId, deadline =>
        started(s, p, x.title, x.branch, replaceOld?.threadId, recoveredModel, deadline, x.repo))
      return finish(made(found.thread, found.link))
    }
    const modelSelection: Record<string, unknown> = {
      instanceId: m.provider,
      model: m.name,
      ...(level ? { options: { [opt.id]: level } } : {}),
    }

    const launchSound = () => runLaunch(() => runMcpSound(s, { ID: target.id }, {
      mode: "launch",
      scratch: false,
      title: x.title,
      message,
      clientRequestId,
      modelSelection,
      workspaceStrategy: { type: "worktree", baseRef: x.base, branch: x.branch, startFromOrigin: false },
      ...launchPayload,
    }, 180_000))

    if (guarded) {
      const lookup = () => routine ? findRoutineLaunch(s, p, { ...x, server: s.id }) : findWorkerStart(s, p, x)
      const prior = await lookup()
      check()
      if (prior) return prior
      if (prior === undefined) throw new WorkerStartUnknown()
      if (routine) {
        // Ordinary God fallback uses the workspace picker in its live guard.
        // It need not have a catalog listing, but must still match exactly.
        if (x.ordinaryGodRoutine && forGods(s) && x.guard) {
          if (there !== x.model || effectiveModel !== x.model) throw new WorkerStartRefused("The requested God route or effort is unavailable.")
        } else {
          const choice = pickScheduleModel(p, forGods(s) ? "god" : "helper", x.model,
            () => there === x.model && effectiveModel === x.model, s)
          if ("wait" in choice) throw new WorkerStartRefused(choice.wait)
        }
        const permission = await projectProvider(s, p, x.model)
        if (permission !== "enabled") throw new WorkerStartRefused(permission === "disabled"
          ? "Enable the routine provider for this workspace." : "Could not verify the routine provider for this workspace.")
        check()
      }
      await x.beforeSubmit?.()
      check()
      // A negative read cannot rule out a launch still becoming visible.
      const recover = async (expectedId?: string, diagnostic?: string) => {
        const deadline = Date.now() + 8_000
        for (const delay of [0, 250, 750, 1_500]) {
          if (Date.now() + delay >= deadline) break
          if (delay) await Bun.sleep(delay)
          const found = await probeWorker(s, p, x, deadline, routine)
          if (found && expectedId && found.thread !== expectedId) throw new WorkerStartUnknown()
          if (found) return found
        }
        throw new WorkerStartUnknown(diagnostic)
      }
      if (hasSound) {
        const res = await launchSound()
        if (res.ok) {
          if (!res.threadId) return await recover()
          const link = res.link || (await show(s, res.threadId).then(d => "thread" in d ? d.thread.link : "", () => ""))
          return made(res.threadId, link)
        }
        if (!res.preSend) return await recover()
        if (res.noProject) {
          known.delete(`${s.id} ${target.id}`)
          throw new WorkerStartRefused(res.err)
        }
        if (x.sound?.audioRequired) throw audioFailure(res.err)
        const after = await lookup()
        if (after) return after
        if (after === undefined) throw new WorkerStartUnknown()
        check()
        const body = x.sound!.buildFallback ? await x.sound!.buildFallback() : (x.sound!.fallbackMessage ?? x.message)
        fallback = firstMessage(p, x.title, body)
        check()
        x.sound!.onFallback?.("Could not send sound; sent words instead")
      }
      check()
      const res = await cliStart(fallback ?? message)
      if ("thread" in res) return routine ? await recover(res.thread) : res
      if (res.noProject) known.delete(`${s.id} ${target.id}`)
      if (res.collision) {
        const after = await lookup()
        if (after) return after
        if (after === null) throw new BranchTaken(res.err)
        throw new WorkerStartUnknown()
      }
      if (res.refused) throw new WorkerStartRefused(`The server ${s.id} started nothing: ${res.err}`)
      // A gateway capacity error alone does not prove that nothing was submitted.
      return await recover(undefined, routine && modelFailure(res.err, there) !== "other" ? res.err : undefined)
    }

    let submittedReview = false
    let why = `The server ${s.id} does not list its threads.`
    for (let n = 1; n <= 3; n++) {
      // A start whose answer was lost may have worked. It is never repeated before the server has said that it did not.
      const there = await started(s, p, x.title, x.branch, replaceOld?.threadId, recoveredModel, undefined, x.repo)
      // Only recover a guarded review after this invocation actually sent its proof.
      if (review && x.guard && (!x.guard() || (there && !submittedReview))) throw new SendCancelled()
      if (there) return finish(made(there.thread, there.link))
      if (there === null) {
        submittedReview = true
        if (!hasSound || fallback !== undefined) {
          const res = await cliStart(fallback ?? message)
          if ("thread" in res) return res
          why = res.err
          if (res.noProject) { known.delete(`${s.id} ${target.id}`); await ready(s, p, true, 3, x.repo) }
          else if (fallback !== undefined) return await recoverLaunch()
          else if (!res.retryable) {
            const after = await started(s, p, x.title, x.branch, replaceOld?.threadId, recoveredModel, undefined, x.repo)
            if (after) return finish(made(after.thread, after.link))
            if (after === null && why.includes(`Branch "${x.branch}" already exists in project `) && why.includes("No thread was created.")) {
              throw new BranchTaken(why)
            }
            break
          }
        } else {
          const res = await launchSound()
          if (res.ok && res.threadId) {
            const link = res.link || (await show(s, res.threadId).then(d => ("thread" in d ? d.thread.link : ""), () => ""))
            return finish(made(res.threadId, link))
          }
          why = res.ok ? "sound launch returned no thread" : res.err
          if (res.ok || !res.preSend) return await recoverLaunch()
          if (x.sound?.audioRequired && (!res.noProject || n === 3)) throw audioFailure(why)
          if (res.noProject) {
            known.delete(`${s.id} ${target.id}`)
            await ready(s, p, true, 3, x.repo)
          } else {
            // Confirm the message did NOT arrive before ever falling back to words.
            const after = await started(s, p, x.title, x.branch, replaceOld?.threadId, recoveredModel, undefined, x.repo)
            if (after) return finish(made(after.thread, after.link))
            if (disabledForProject.test(why)) break
            if (after === null) {
              const fbBody = x.sound!.buildFallback ? await x.sound!.buildFallback() : (x.sound!.fallbackMessage ?? x.message)
              x.sound!.onFallback?.("Could not send sound; sent words instead")
              // Only an explicit missing-project refusal permits another CLI start.
              // Keep the built words and delivery record across registration.
              fallback = firstMessage(p, x.title, fbBody)
              if (review && x.guard && !x.guard()) throw new SendCancelled()
              const cliRes = await cliStart(fallback)
              if ("thread" in cliRes) return cliRes
              why = cliRes.err
              if (!cliRes.noProject) return await recoverLaunch()
              known.delete(`${s.id} ${target.id}`)
              await ready(s, p, true, 3, x.repo)
            }
          }
        }
      }
      if (n < 3) await Bun.sleep(n * 5_000)
    }
    throw new Error(`The server ${s.id} started nothing: ${why}`)
  } finally {
    if (claim) startingRoutines.delete(claim)
    free()
  }
}

/** Starts a throwaway scratch thread with sound attachments through the exact same MCP upload + launch code (used for hearing probes). */
export async function startScratch(s: Server, x: { title: string; message: string; model: string; attachments: SoundAttachment[] }): Promise<Run> {
  if (!worker(s)) throw new Error("Hearing probes need a worker.")
  return launchScratch(s, x, false)
}

/** An isolated planning turn. Never downgrade to a regular CLI launch or attach a checkout. */
export async function startPlanning(s: Server, x: { title: string; message: string; model: string } & SoundSendOptions): Promise<Run> {
  if (!forGods(s) || !s.on || !modelRouteAllowed(x.model)) throw new Error("The God cannot plan here.")
  return launchScratch(s, x, true)
}

async function launchScratch(s: Server, x: { title: string; message: string; model: string } & SoundSendOptions, planning: boolean): Promise<Run> {
  fits(x.message)
  const there = planning ? serverModel(s, x.model) : x.model
  const m = model(there)
  const opt = optionFor(s.id, there)
  const level = pickLevel(m.effort, opt.levels)
  const modelSelection: Record<string, unknown> = {
    instanceId: m.provider,
    model: m.name,
    ...(level ? { options: { [opt.id]: level } } : {}),
  }
  const clientRequestId = `ichor-${planning ? "plan" : "hear"}-${crypto.randomUUID()}`
  const res = await runMcpSound(s, {}, {
    mode: "launch",
    scratch: true,
    planning,
    title: x.title,
    message: x.message,
    clientRequestId,
    modelSelection,
    ...soundPayload(x, there),
  }, 180_000)
  if (planning && (!res.ok || !res.threadId)) throw new Error("Could not confirm the private planning session.")
  // A scratch probe has no project or branch to look up safely.
  if (!res.ok && res.preSend) throw new Error(`The server ${s.id} started nothing: ${res.err}`)
  if (!res.ok || !res.threadId) throw new SoundDeliveryUnknown(clientRequestId)
  const link = res.link || (await show(s, res.threadId).then(d => ("thread" in d ? d.thread.link : ""), () => ""))
  return { server: s.id, thread: res.threadId, link, model: x.model, started: Date.now() }
}

const serverOf = (r: Pick<Run, "server">) => all("server").find(s => s.id === r.server)
const at = (r: Pick<Run, "server">) => {
  const s = serverOf(r)
  if (!s) throw new AgentFailure(`The server ${r.server} is gone.`, { gone: "server" })
  return s
}

const APPROVAL_REFUSAL_RE = /\b(?:permission\s+approval|waiting on a permission|approval\s+request|permission\s+request)\b/i

export type PendingMeta = {
  pendingRequestCount?: number
  pendingQuestionRequestIds?: readonly string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: readonly string[] | null
  pendingRequests?: readonly unknown[]
  approval?: boolean
}

/**
 * True only when thread metadata positively confirms a permission approval (not merely missing question IDs).
 * Confirmed by: explicit approval flag/count/IDs, a pendingRequests entry matching isApprovalRequest,
 * or non-empty pendingQuestionRequestIds that account for fewer requests than pendingRequestCount.
 */
export function isConfirmedApproval(meta: PendingMeta): boolean {
  if (meta.approval === true) return true
  if (typeof meta.pendingApprovalCount === "number" && meta.pendingApprovalCount > 0) return true
  if (Array.isArray(meta.pendingApprovalRequestIds) && meta.pendingApprovalRequestIds.some(x => typeof x === "string" && x.trim().length > 0)) return true
  if (Array.isArray(meta.pendingRequests) && meta.pendingRequests.some(isApprovalRequest)) return true
  const qIds = Array.isArray(meta.pendingQuestionRequestIds)
    ? meta.pendingQuestionRequestIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : []
  return qIds.length > 0 && (meta.pendingRequestCount ?? 0) > qIds.length
}

/** True when a `t3 thread send` error message says the thread waits on a permission approval. */
export function isApprovalRefusal(err: string): boolean {
  return APPROVAL_REFUSAL_RE.test(err)
}

/** Thrown by send() when the target thread has a pending request and the caller did not opt in with answers: true. */
export class Asking extends Error {
  readonly pendingRequestCount: number
  readonly pendingQuestionRequestIds: string[]
  readonly pendingRequests?: unknown[]
  readonly approval?: boolean
  constructor(pendingRequestCount: number, pendingQuestionRequestIds: string[] = [], pendingRequests?: unknown[], approval?: boolean) {
    super("The thread waits for an answer to a question.")
    this.name = "Asking"
    this.pendingRequestCount = pendingRequestCount
    this.pendingQuestionRequestIds = pendingQuestionRequestIds
    if (pendingRequests?.length) this.pendingRequests = pendingRequests
    if (approval) this.approval = true
  }
}

export class SendCancelled extends Error {
  constructor(message = "Send cancelled by guard.") {
    super(message)
    this.name = "SendCancelled"
  }
}

/** Storage did not answer before the launch was sent. Nothing was submitted and no check of the work failed. */
export class LaunchUnsaved extends SendCancelled {
  constructor() {
    super("Waiting for storage to confirm the worker start.")
    this.name = "LaunchUnsaved"
  }
}

export type SendOpts = {
  /** Only a direct first-attempt acknowledgement, never inferred arrival. */
  onSent?: (message: SentMessage, before: ThreadShown) => void
  god?: boolean
  /** Only callers that answer a pending question (answer delivery, ASK_TOOL, STOP) may pass true. */
  answers?: boolean
  /** Optional local-only guard invoked after show and before each sound or CLI dispatch including retries, with fresh runCount when known. */
  guard?: (curCount?: number) => boolean | Promise<boolean>
}

function pendingInfo(t: ShownThread) {
  const curPending = t.pendingRequestCount ?? 0
  const curQIds = Array.isArray(t.pendingQuestionRequestIds)
    ? t.pendingQuestionRequestIds.filter((x): x is string => typeof x === "string")
    : []
  return { curPending, curQIds }
}

function queuedCount(t: ShownThread): number {
  const countOf = (c?: number, items?: unknown[]) =>
    typeof c === "number" && Number.isSafeInteger(c) && c >= 0 ? c
      : Array.isArray(items) ? items.length : 0
  return countOf(t.queuedMessageCount, t.queuedMessages) + countOf(t.pendingMessageCount, t.pendingMessages)
}

function didArrive(
  t: ShownThread,
  before: number | undefined,
  beforePending: number | undefined,
  beforeQIds: string[] | undefined,
  beforeQueued?: number,
): boolean {
  const curCount = t.runCount ?? 0
  // One more turn than before: the message of a try without an answer did arrive.
  if (before !== undefined && curCount > before) return true
  // A queued/pending message appeared on a busy thread after an uncertain try: do not duplicate it.
  if (beforeQueued !== undefined && queuedCount(t) > beforeQueued) return true
  // A pending question disappeared after a failed try: do not send again (it would start a new turn).
  if (beforePending !== undefined && beforePending > 0) {
    const { curPending, curQIds } = pendingInfo(t)
    const idsGone = beforeQIds?.length ? beforeQIds.some(id => !curQIds.includes(id)) : false
    if (curPending < beforePending || idsGone) return true
  }
  return false
}

function throwIfAsking(t: ShownThread, answers: boolean) {
  const { curPending, curQIds } = pendingInfo(t)
  if (curPending > 0 && !answers) {
    const curReqs = Array.isArray(t.pendingRequests) && t.pendingRequests.length
      ? t.pendingRequests
      : undefined
    const curApproval = isConfirmedApproval({
      pendingRequestCount: curPending,
      pendingQuestionRequestIds: curQIds,
      pendingApprovalCount: t.pendingApprovalCount,
      pendingApprovalRequestIds: t.pendingApprovalRequestIds,
      pendingRequests: curReqs,
    })
    throw new Asking(curPending, curQIds, curReqs, curApproval)
  }
}

function freshRunCount(t: ShownThread): number | undefined {
  return typeof t.runCount === "number" && Number.isFinite(t.runCount) ? t.runCount : undefined
}

async function reconcileSend(s: Server, r: Run, prior: ThreadShown, text: string, clientRequestId: string) {
  hear.unsure(r)
  const matches = (m: ThreadMessage) => m?.role === "user" && m.text === text
  const previous = Array.isArray(prior.messages) ? prior.messages.filter(matches) : []
  const before = prior.thread.runCount
  const beforeQueued = queuedCount(prior.thread)
  await reconcileSound(clientRequestId, async deadline => {
    const remaining = deadline - Date.now()
    if (remaining < 500) return
    const seen = await show(s, r.thread, 12, Math.max(3_000, Math.min(5_000, remaining)))
    if (!("thread" in seen) || (prior.thread.branch && prior.thread.branch !== seen.thread.branch)) return
    const { curPending, curQIds } = pendingInfo(prior.thread)
    if (didArrive(seen.thread, undefined, curPending, curQIds, beforeQueued)) return true
    if (before === undefined || (seen.thread.runCount ?? 0) <= before) return
    if (seen.messages?.some(m => matches(m) && (!previous.length ||
      (m.runId && previous.every(old => old.runId && old.runId !== m.runId))))) return true
  })
}

/** Agent 37 freezes its T3 queue when the rental sleeps. Keep additions on
 * the quest until the builder can receive them in a new turn. */
export function rentalTask(r: Run, s = serverOf(r)) {
  return !!s?.rented && !!r.branch && /^ichor\/q\d+-\d+-[a-z0-9]+$/.test(r.branch)
}

export function pendingTurn(t: ShownThread) {
  return t.queuedMessageCount || t.pendingMessageCount || t.pendingApprovalCount ||
    [t.queuedMessages, t.pendingMessages, t.pendingRequests, t.pendingQuestionRequestIds, t.pendingApprovalRequestIds]
      .some(items => items != null && (!Array.isArray(items) || items.length))
}

function guardFollowup(r: Run, s: Server, t: ShownThread, answers: boolean) {
  if (t.readOnly) throw new SendCancelled("The thread is read-only.")
  if (answers || !rentalTask(r, s)) return
  // A failed or completed first turn can hide a queued second run in 'thread show'.
  if (t.threadId !== r.thread || t.branch !== r.branch || t.activeRunId !== null ||
      t.runCount !== (r.seenCount ?? 0) + 1 ||
      !["completed", "idle"].includes(t.status) || !endedWorker(t) || pendingTurn(t))
    throw new SendCancelled("Waiting for the original worker turn to finish.")
}

async function sendCli(r: Run, text: string, s: Server, answers: boolean, initialBefore?: number, guard?: SendOpts["guard"], onSent?: SendOpts["onSent"], soundRequestId?: string, initialPending?: number, initialQIds?: string[], initialQueued?: number) {
  fits(text)
  let before = initialBefore
  let beforePending = initialPending
  let beforeQIds = initialQIds
  let beforeQueued = initialQueued
  let diag = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread, soundRequestId ? 12 : onSent ? 2 : 0)
    if ("thread" in d) {
      if (didArrive(d.thread, before, beforePending, beforeQIds, beforeQueued)) return hear.unsure(r)
      throwIfAsking(d.thread, answers)
      guardFollowup(r, s, d.thread, answers)
      if (guard && !(await guard(freshRunCount(d.thread)))) throw new SendCancelled()
      const { curPending, curQIds } = pendingInfo(d.thread)
      before ??= d.thread.runCount ?? 0
      beforePending ??= curPending
      beforeQIds ??= curQIds
      beforeQueued ??= queuedCount(d.thread)
      const sent = Date.now()
      const x = await threads.send(s, r.thread, text)
      if (x.ok) {
        const receipt = n === 1 && onSent && acknowledgedMessage(x, text, sent)
        if (receipt) onSent?.(receipt, d)
        return hear.unsure(r)
      }
      // A successful exit with a lost receipt advances the turn without authorizing repair evidence or resending.
      if (x.kind === "lost" && x.exitedSuccessfully) return hear.unsure(r)
      if (x.kind === "lost" || x.kind === "invalid" || x.kind === "unreadable") hear.unsure(r)
      if (soundRequestId) return reconcileSend(s, r, d, text, soundRequestId)
      const raw = said(x)
      const typed = classifySendError(raw, r.server)
      if (typed) throw typed
      diag = cliError(x, serverModel(s, r.model), r.model)
      if (!passing.test(raw)) break
      hear.unsure(r)
    } else {
      const raw = said(d)
      if (GONE.test(raw)) throw new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: raw.slice(0, 300) })
      diag = short(d)
      if (!passing.test(raw)) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  // Only surface the normalized limit signal. Provider details stay private.
  if (diag && LIMIT.test(diag, r.model)) {
    throw new AgentFailure(`The server ${r.server} did not take the message: ${splitModel(r.model).provider} usage limit reached`, { diagnostic: diag })
  }
  throw new AgentFailure(`The server ${r.server} did not take the message.`, { diagnostic: diag })
}

export type Look = {
  settled?: boolean
  provider?: ProviderSignal
  providerLimited?: boolean
  providerBusy?: boolean
  /** A failed send alone cannot tell us whether the review thread has stopped. */
  reviewEnded?: boolean
  state: "busy" | "done" | "failed" | "unknown" | "asks"
  text: string
  link: string
  why?: string
  /** Raw provider error/limit detail kept for internal limit/reset checks; never shown directly to owners. */
  diagnostic?: string
  runCount?: number
  updatedAt?: string
  pendingRequestCount?: number
  pendingQuestionRequestIds?: string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: string[] | null
  pendingRequests?: unknown[]
  approval?: boolean
  gone?: GoneKind
}
/** Gives a thread its next message. A busy thread gets it as its next turn. Carries sound attachments over MCP when given, falling back to words over CLI only after confirming the message did not arrive. */
export async function send(r: Run, text: string, sOrOpts?: Server | SendOpts, extra?: SoundSendOptions | SendOpts) {
  pollRental.invalidate(r.server, r.thread)
  try { return await sendTurn(r, text, sOrOpts, extra) }
  finally { pollRental.invalidate(r.server, r.thread) }
}

async function sendTurn(r: Run, text: string, sOrOpts?: Server | SendOpts, extra?: SoundSendOptions | SendOpts) {
  const s = sOrOpts && "id" in sOrOpts ? sOrOpts : at(r)
  const opts = sOrOpts && !("id" in sOrOpts) ? sOrOpts : extra && !("attachments" in extra) ? extra : undefined
  const sound = extra && "attachments" in extra ? extra : undefined
  const review = reviewBranch(r.branch)
  if (text !== STOP && (opts?.god ? !forGods(s) : review ? !isAngelServer(s) || s.id !== r.server : !worker(s))) {
    throw new Error(`This conversation cannot continue on ${s.id}.`)
  }
  const plain = text
  text = tellShape(text)
  if (!sound || (!sound.audioRequired && !sound.attachments.length)) return sendCli(r, text, s, !!opts?.answers, undefined, opts?.guard, opts?.onSent)
  fits(text)
  const payload = soundPayload(sound, (s.rented || s.proxied ? rentedName(r.model)?.model : undefined) ?? r.model)
  const clientRequestId = `ichor-send-${crypto.randomUUID()}`
  let diag = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread, 12)
    if ("thread" in d) {
      throwIfAsking(d.thread, !!opts?.answers)
      guardFollowup(r, s, d.thread, !!opts?.answers)
      if (opts?.guard && !(await opts.guard(freshRunCount(d.thread)))) throw new SendCancelled()
      const { curPending, curQIds } = pendingInfo(d.thread)
      const before = d.thread.runCount
      const beforeQueued = queuedCount(d.thread)
      const res = await runMcpSound(s, {}, {
        mode: "send",
        threadId: r.thread,
        message: text,
        clientRequestId,
        ...payload,
      }, 180_000)
      if (res.ok) return hear.unsure(r)
      if (!res.preSend) {
        return reconcileSend(s, r, d, text, clientRequestId)
      }
      if (sound.audioRequired) throw audioFailure(res.err)
      const fb = tellShape(sound.buildFallback ? await sound.buildFallback() : (sound.fallbackMessage ?? plain))
      sound.onFallback?.("Could not send sound; sent words instead")
      return sendCli(r, fb, s, !!opts?.answers, before, opts?.guard, undefined, clientRequestId, curPending, curQIds, beforeQueued)
    } else {
      const raw = said(d)
      if (GONE.test(raw)) throw new AgentFailure("The agent is gone.", { gone: "agent", diagnostic: raw.slice(0, 300) })
      diag = short(d)
      if (!passing.test(raw)) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  throw new AgentFailure(`The server ${r.server} did not take the message.`, { diagnostic: diag })
}


// Only simultaneous, ordinary polls on an owned worker may share a read.
// A later tick, a capture window or an authoritative check always asks again.
const routineLooks = new WeakMap<Server, Map<string, Promise<Look>>>()

/** What the server has said by itself, when it can be believed, else a real look at the thread. */
export async function look(r: Run, fresh = false): Promise<Look> {
  const server = serverOf(r)
  if (!server) return { state: "failed", text: "", link: r.link, gone: "server", why: `The server ${r.server} is gone.` }
  if (server.rented) {
    // Draining turns off placement while the original writer still needs
    // observation. Only use an established connection, never wake the rental.
    const draining = server.rented.drain && server.rented.state === "awake" &&
      server.load?.online && server.agent?.connected && !server.agent.revoked
    if (!fresh && !draining) return pollRental(server, r, () => reallyLook(r))
    pollRental.invalidate(r.server, r.thread)
    if ((!server.on && !draining) || server.rented.state !== "awake") return { state: "unknown", text: "", link: r.link }
    try { return await reallyLook(r) }
    finally { pollRental.invalidate(r.server, r.thread) }
  }
  const h = !fresh && r.link ? hear.heard(r) : undefined
  if (h) return { ...(h.provider && { provider: h.provider }), state: h.state as "busy" | "done", text: h.state === "done" ? h.text! : "", link: r.link, runCount: h.runs }
  const direct = async () => {
    const before = hear.word(r), real = await reallyLook(r)
    hear.compare(r, before, real)
    return real
  }
  if (fresh || captureWindow.getStore()) return direct()
  let batch = routineLooks.get(server)
  if (!batch) {
    routineLooks.set(server, batch = new Map())
    queueMicrotask(() => routineLooks.delete(server))
  }
  const key = JSON.stringify([r.thread, r.started, r.branch, r.repo, r.model, r.link])
  const pending = batch.get(key)
  if (pending) return pending
  const reading = direct()
  batch.set(key, reading)
  return reading
}

async function reallyLook(r: Run): Promise<Look> {
  const s = serverOf(r)
  if (!s) return { state: "failed", text: "", link: r.link, gone: "server", why: `The server ${r.server} is gone.` }
  const d = await show(s, r.thread, 1, 25_000, false, true)
  if ("thread" in d && !d.thread.status) return { state: "unknown", text: "", link: r.link }
  if (!("thread" in d)) {
    const raw = said(d)
    const gone = GONE.test(raw)
    return gone
      ? { state: "failed", text: "", link: r.link, gone: "agent", why: "The agent is gone.", diagnostic: raw.slice(0, 300) }
      : { state: "unknown", text: "", link: r.link, why: `The server ${r.server} did not answer.`, diagnostic: short(d),
          ...(isFlash(r.model) && { reviewEnded: false }) }
  }
  const { status, link, updatedAt, pendingRequestCount, pendingQuestionRequestIds, pendingRequests, runCount } = d.thread
  const last = d.messages?.at(-1)
  const text = last?.role === "assistant" ? last.text : ""
  if (pendingRequestCount) {
    const qIds = Array.isArray(pendingQuestionRequestIds) ? pendingQuestionRequestIds.filter((x): x is string => typeof x === "string") : []
    const approval = isConfirmedApproval({
      pendingRequestCount,
      pendingQuestionRequestIds: qIds,
      pendingApprovalCount: d.thread.pendingApprovalCount,
      pendingApprovalRequestIds: d.thread.pendingApprovalRequestIds,
      pendingRequests,
    })
    return {
      state: "asks",
      text,
      link,
      runCount,
      updatedAt,
      pendingRequestCount,
      pendingQuestionRequestIds: qIds,
      ...(Array.isArray(pendingRequests) && pendingRequests.length ? { pendingRequests } : {}),
      ...(approval ? { approval: true } : {}),
      why: approval
        ? "The agent waits for a permission that Ichor cannot give."
        : "The agent waits for an answer that Ichor cannot read.",
    }
  }
  // Without a question, "waiting" is a turn that waits for its own background work and goes on by itself.
  if (["running", "starting", "queued", "preparing", "waiting"].includes(status)) return { state: "busy", text, link, runCount, updatedAt, ...(d.provider && { provider: d.provider }) }
  if (status !== "completed" && status !== "idle") {
    const image = isFlash(r.model) && flashImageDiagnostic(d)
    if (image) return { state: "failed", text: "", link, runCount, updatedAt, why: "The agent failed.", diagnostic: image,
      reviewEnded: reviewEnded(d.thread, r.thread) }
    const rawErr = errorText(d.error)
    if (GONE.test(rawErr)) {
      return { state: "failed", text, link, runCount, updatedAt, gone: "agent", why: "The agent is gone.", diagnostic: rawErr.slice(0, 300) }
    }
    const diag = rawErr ? rawErr.slice(0, 300) : undefined
    const failure = modelFailure(rawErr, serverModel(s, r.model))
    const providerLimited = failure === "limit"
    const why = providerLimited
      ? "The model reached its limit."
      : rawErr
        ? "The agent failed."
        : `The agent ended with "${status}".`
    return { state: "failed", text, link, runCount, updatedAt, providerLimited, providerBusy: failure === "capacity", why, ...(diag && { diagnostic: diag }) }
  }
  // A message that was just sent has not begun its turn yet.
  if (last?.role === "user" && Date.now() - Date.parse(updatedAt) < 60_000) return { state: "busy", text, link, runCount, updatedAt }
  return { state: "done", text, link, runCount, updatedAt, ...(d.thread.settled && { settled: true }) }
}

export type Settled = { ok: boolean; why?: string; gone?: true }

/** Puts a finished thread out of the way in T3 Code. A running one stays. A missing thread counts as settled. */
export async function settle(r: Pick<Run, "server" | "thread"> & Partial<Run>, s?: Server): Promise<Settled> {
  try {
    const x = await threads.settle(s ?? at(r), r.thread, true)
    if (x.lost || x.notStarted) return { ok: false, why: "Settlement outcome unavailable" }
    if (x.ok) return { ok: true }
    const why = short(x)
    if (GONE.test(said(x))) return { ok: true, gone: true }
    console.warn(`The thread ${r.thread} on ${r.server} is not settled:`, why)
    return { ok: false, why }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    console.warn("Not settled:", why)
    return { ok: false, why }
  }
}

/** Brings a settled thread back in T3 Code. */
export async function unsettle(r: Pick<Run, "server" | "thread">): Promise<Settled> {
  try {
    const x = await threads.settle(at(r), r.thread, false)
    if (x.ok) return { ok: true }
    const why = short(x)
    console.warn(`The thread ${r.thread} on ${r.server} was not unsettled:`, why)
    return { ok: false, why }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    console.warn("Not unsettled:", why)
    return { ok: false, why }
  }
}

function reviewEnded(t: ShownThread, id: string) {
  return t.threadId === id && t.activeRunId === null && endedWorker(t)
    && !t.queuedMessageCount && !t.pendingMessageCount && !t.queuedMessages?.length && !t.pendingMessages?.length
}

const reviewInterruptDenied = new Set<string>()
const REVIEW_DENIED_MAX = 512

/** Retire a review without sending another turn to its provider. */
export async function retireReview(r: Run): Promise<void> {
  try {
    const server = at(r)
    const read = () => show(server, r.thread, 1, 20_000, "writer")
    const before = await read()
    if (!("thread" in before) || before.thread.threadId !== r.thread) return
    if (!reviewEnded(before.thread, r.thread)) {
      // An idle thread with queued work, or a turn of uncertain ownership, stays with quest cleanup.
      if (!before.thread.activeRunId) return
      const deniedKey = `${r.server}:${r.thread}:${before.thread.activeRunId}`
      if (reviewInterruptDenied.has(deniedKey)) return
      const interrupted = await interruptWriter(server, r.thread, before.thread.activeRunId)
      if (interrupted.state !== "requested") {
        if (interrupted.state === "denied" && interrupted.reason?.startsWith("runtime_mode_escalation_denied")) {
          if (reviewInterruptDenied.size >= REVIEW_DENIED_MAX) {
            const oldest = reviewInterruptDenied.values().next().value
            if (oldest !== undefined) reviewInterruptDenied.delete(oldest)
          }
          reviewInterruptDenied.add(deniedKey)
        }
        console.warn("Review cleanup deferred:", interrupted.reason ?? "Interruption unconfirmed.")
        return
      }
      const after = await read()
      if (!("thread" in after) || !reviewEnded(after.thread, r.thread)) return
    }
    await settle(r, server)
  } catch (e) {
    console.warn("Review could not be retired:", e instanceof Error ? e.message : String(e))
  }
}

const STOP = "Stop now. The work was stopped by its owner. Do not go on with it, start nothing new, push nothing, and answer with one short sentence."
/** Timings for waiting on a stopped thread to settle; replaceable in trials. */
export const stopTiming = { pollMs: 10_000, waitMs: 30 * 60_000 }
/** STOP would be a second provider turn and could stay queued forever after
 * a quota failure. Target only the exact active turn. Refusal keeps its disk. */
async function stopRentalTask(r: Run, s: Server): Promise<Settled> {
  const uncertain = { ok: false, why: "The worker turn could not be confirmed stopped." }
  const same = () => {
    const now = serverOf(r)
    return now?.rented?.state === "awake" && now.rented.instance === s.rented?.instance &&
      now.rented.made === s.rented?.made && now.agent?.joined === s.agent?.joined
  }
  if (!same()) return uncertain
  const d = await writerDetails(s, r.thread), t = d?.thread
  const count = (r.seenCount ?? 0) + 1
  const id = t?.activeRunId
  if (!same() || !t || !id || t.status !== "running" || t.branch !== r.branch || t.runCount !== count ||
      !id.endsWith(`:ordinal:${count}`) || d?.messages?.at(-1)?.runId !== id ||
      (t.latestRunId != null && t.latestRunId !== id) || t.pendingRequestCount !== 0 || pendingTurn(t) ||
      !endedWorker({ ...t, status: "completed" })) return uncertain
  const stop = await interruptWriter(s, r.thread, id)
  if (stop.state !== "requested" || !same()) return { ...uncertain, why: stop.reason ?? uncertain.why }
  const final = await writerDetails(s, r.thread), after = final?.thread
  if (!same() || !after || after.branch !== r.branch || after.activeRunId !== null || after.runCount !== count ||
      final?.messages?.at(-1)?.runId !== id || (after.latestRunId != null && after.latestRunId !== id) ||
      after.pendingRequestCount !== 0 || pendingTurn(after) || !endedWorker(after)) return uncertain
  return settle(r, s)
}

/** Other conversations request a stop, then wait for the thread to become quiet. */
export async function stop(r: Run, onSettled?: (res: Settled) => void): Promise<void> {
  try {
    const first = await look(r, true)
    if (first.state === "unknown") {
      onSettled?.({ ok: false, why: first.why ?? "The server did not answer." })
      return
    }
    const server = serverOf(r)
    if (server && rentalTask(r, server)) {
      if (first.state !== "busy" && first.state !== "asks") {
        // A failed turn may have a queued STOP or an owner instruction behind it.
        // Leave those records available to the original session and normal cleanup.
        const d = await writerDetails(server, r.thread)
        const t = d?.thread
        if (!t || t.branch !== r.branch || t.activeRunId !== null || t.runCount !== (r.seenCount ?? 0) + 1 ||
            t.status !== "completed" || !endedWorker(t) || pendingTurn(t) || d?.messages?.at(-1)?.role !== "assistant") {
          onSettled?.({ ok: false, why: "The original worker still needs verification." })
          return
        }
        const result = await settle(r, server)
        onSettled?.(result)
        return
      }
      const result = await stopRentalTask(r, server)
      if (!result.ok) console.warn("Not stopped:", result.why)
      onSettled?.(result)
      return
    }
    const canSend = first.state === "busy"
      || (first.state === "asks" && first.pendingRequestCount === 1 && !first.approval)
    if (!canSend) {
      const res = await settle(r)
      onSettled?.(res)
      return
    }
    await send(r, STOP, { answers: true })
  } catch (e) {
    if (e instanceof AgentFailure && e.gone === "agent") {
      onSettled?.({ ok: true })
      return
    }
    const why = e instanceof Error ? e.message : String(e)
    console.warn("Not stopped:", why)
    onSettled?.({ ok: false, why })
    return
  }
  void (async () => {
    try {
      for (const end = Date.now() + stopTiming.waitMs; Date.now() < end;) {
        await Bun.sleep(stopTiming.pollMs)
        const l = await look(r, true)
        if (l.state === "done" || l.state === "failed" || l.state === "asks") {
          const res = await settle(r)
          onSettled?.(res)
          return
        }
      }
      onSettled?.({ ok: false, why: "The thread did not stop in time." })
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      console.warn("Not settled after the stop:", why)
      onSettled?.({ ok: false, why })
    }
  })()
}

function jsonBlockEnd(text: string, start: number, open: string, close: string): number {
  let depth = 0, inString = false, escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === open) depth++
    else if (ch === close && --depth === 0) return i + 1
  }
  return -1
}

/** The JSON that a command printed, also when the login shell said something before or after it. */
export function read(text: string, open = "{"): any {
  try { return JSON.parse(text) } catch {}
  const close = open === "[" ? "]" : "}"
  const starts: number[] = []
  for (let i = 0; i < text.length; i++) {
    if ((i === 0 || text[i - 1] === "\n") && text[i] === open) starts.push(i)
  }
  for (const from of starts.slice(-20).reverse()) {
    try { return JSON.parse(text.slice(from)) } catch {}
    const end = jsonBlockEnd(text, from, open, close)
    if (end > from) {
      try { return JSON.parse(text.slice(from, end)) } catch {}
    }
  }
  const from = text.indexOf(`\n${open}`)
  try { return from < 0 ? undefined : JSON.parse(text.slice(from + 1)) } catch { return undefined }
}

/**
 * The last JSON object in an answer. Agents also show diffs and output in fences, and their JSON can hold fences in its
 * texts, so each place where an object can begin is tried from the end, up to each place where it can end.
 */
export function answer<T>(text: string): T | undefined {
  const object = (s: string) => { try { const v = JSON.parse(s); if (v && typeof v === "object" && !Array.isArray(v)) return v as T } catch {} }
  const whole = object(text.trim())
  if (whole) return whole
  // First what stands in a fence for JSON, then any line that begins with a brace.
  for (const begin of [/^[ \t]*```json[ \t]*\r?\n/gim, /^[ \t]*```[ \t]*\r?\n(?=\s*\{)/gm, /^(?=\{)/gm]) {
    const starts = [...text.matchAll(begin)].map(m => m.index + m[0].length).slice(-20).reverse()
    for (const from of starts) {
      const rest = text.slice(from), ends = [...rest.matchAll(/\}(?=\s*(```|$))/g)].map(m => m.index + 1).slice(0, 50)
      for (const to of ends) { const v = object(rest.slice(0, to)); if (v) return v }
    }
  }
  const from = text.indexOf("{")
  return from < 0 ? undefined : object(text.slice(from, text.lastIndexOf("}") + 1))
}

/** Acknowledgement alone never proves that the worker stopped. */
export async function interruptWriter(s: Server, threadId: string, runId: string):
  Promise<{ state: "requested" | "denied" | "unknown"; reason?: string }> {
  if (!threadId.trim() || !runId.trim()) return { state: "unknown" }
  try {
    const result = await runMcpSound(s, {}, { mode: "interrupt", threadId, runId }, 20_000)
    if (result.ok) return { state: "requested" }
    const code = "runtime_mode_escalation_denied"
    if (result.err === code || result.err === code + " mismatch")
      return { state: "denied", reason: result.err === code ? code :
        code + " (approval-required client cannot interrupt a full-access worker)" }
  } catch {}
  return { state: "unknown" }
}

/** Older CLI responses omit latestRunId. Read the actual terminal run, never synthesize its ID. */
export async function terminalWriter(s: Server, threadId: string, count: number, status: string) {
  const env: Record<string, string> = { ICHOR_STATUS_ONLY: "1" }
  if (!s.ssh) env.ICHOR_RT = process.execPath
  const r = await cli(s, MCP_SOUND_SCRIPT, env, JSON.stringify({ mode: "status", threadId }), 20_000)
  const okLine = r.out.split("\n").findLast(l => l.startsWith("@ichor-mcp-ok "))
  if (!r.ok || r.lost || !okLine) return
  try {
    const data = JSON.parse(okLine.slice("@ichor-mcp-ok ".length))
    if (data?.ok === true && data.count === count && data.status === status && typeof data.runId === "string")
      return data.runId as string
  } catch {}
}
