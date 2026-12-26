/** Threads of T3 Code, on any server, over its own command line. */
import { isApprovalRequest } from "./pending.ts"
import { groupLine } from "./groups.ts"
import * as hear from "./hear.ts"
import { optionFor } from "./catalog.ts"
import { pickLevel, splitModel } from "./model-list.ts"
import { reserve, run, wave, type Ran } from "./servers.ts"
import { all } from "./store.ts"
import { tellShape } from "./shapes.ts"
import { STRUCTURE } from "./structure.ts"
import type { Leader, Project, Quest, Run, Server, Task } from "./types.ts"
import { rentedName } from "./rent-models.ts"

/**
 * After T3 Code updates itself, the `t3` of the PATH can be older than the running server and then refuses to work.
 * So the program of the running version is used, when it is there.
 */
export { DROP_PARKED, park, parkedRef, PICKUP } from "./park.ts"

const T3 = `T3=t3
v=$(sed -n 's/.*"serverVersion":"\\([^"]*\\)".*/\\1/p' "\${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json" 2>/dev/null)
[ -n "$v" ] && [ -x "\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3" ] && T3="\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3"
`
export const cli = (s: Server, script: string, env: Record<string, string>, input = "", ms = 60_000) =>
  run(s, T3 + script, env, input, ms).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))

const FOLDER = `d="$HOME/ichor/projects/$ID"`
const known = new Set<string>()
const retired = new Set<string>()

/** T3 Code takes no longer message. */
const MOST = 120_000
const fits = (text: string) => { if (text.length > MOST) throw new Error(`The message has ${text.length} characters, and an agent takes at most ${MOST}.`) }

/** Errors that are likely gone a moment later. */
const passing = /took too long|timed? ?out|ssh:|mux_client|kex_exchange|connection (refused|reset|closed)|broken pipe|econn|not running|could not (reach|resolve)|database is locked|temporar|early eof|unable to access|index\.lock/i
const said = (r: Ran) => `${r.err}\n${r.out}`.trim()
const short = (r: Ran) => (r.err || r.out).trim().slice(0, 300) || "no word from it"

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

/** The project is on the server, with the newest commits. Starts side by side share one clone, so one at a time fetches. */
export async function ready(s: Server, p: Project) {
  const key = `${s.id} ${p.id}`
  const script = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}; mkdir -p "$HOME/ichor/projects"
    exec 9>"$d.lock"; flock -w 150 9
    [ -d "$d/.git" ] || git clone -q "$URL" "$d" 9>&-
    ${STRUCTURE}
    [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
    git -C "$d" fetch -q --prune origin 9>&-
    flock -u 9
    [ -n "$KNOWN" ] || out=$("$T3" project add "$d" --title "$NAME" 2>&1) || case "$out" in ${THERE}) ;;
      # Whatever the words are: a project whose threads T3 Code can list is there.
      *) "$T3" thread list --project "$d" --json >/dev/null 2>&1 || { printf '%s\\n' "$out" | head -3 >&2; exit 1; } ;; esac`
  for (let n = 1; ; n++) {
    const r = await cli(s, script, { ID: p.id, URL: p.url, NAME: p.name, KNOWN: known.has(key) ? "1" : "" }, "", 180_000)
    if (r.ok) return void known.add(key)
    if (n >= 3 || !passing.test(said(r))) throw new Error(`${s.id} cannot get the repository: ${short(r)}`)
    await Bun.sleep(n * 3_000)
  }
}

export const OLD_COPY = "\n\nYour copy of the code may be old: it could not be brought up to date."

/** Brings the worktree that stands on `branch` up to the newest main. Only forward: nothing is reset or thrown away. */
export async function refresh(s: Server, p: Project, branch: string | undefined): Promise<boolean> {
  if (!branch) return false
  const script = `set -e; export GIT_TERMINAL_PROMPT=0; ${FOLDER}
    exec 9>"$d.lock"; flock -w 20 9
    w=$(git -C "$d" worktree list --porcelain | awk -v b="branch refs/heads/$BRANCH" '/^worktree /{w=substr($0,10)} $0==b{print w; exit}')
    [ -n "$w" ]
    [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
    git -C "$d" fetch -q origin 9>&-
    git -C "$w" merge-base --is-ancestor "origin/$MAIN" HEAD || git -C "$w" merge -q --ff-only "origin/$MAIN" 9>&-`
  return (await cli(s, script, { ID: p.id, URL: p.url, BRANCH: branch, MAIN: p.branch }, "", 60_000)).ok
}

export type Listed = {
  threadId: string
  projectId?: string
  title: string
  status: string
  link: string
  createdAt?: string
  updatedAt: string
  settled?: boolean
  snoozed?: boolean
  pinned?: boolean
  blockedOnThreadWait?: boolean
  pendingBackgroundTasks?: readonly unknown[] | number | null
  waitingForInput?: boolean
  parentThreadId?: string | null
}

/** Every thread of the project on this server, including settled ones. `undefined` means that the server did not say. */
export async function listThreads(s: Server, p: Project): Promise<Listed[] | undefined> {
  const r = await cli(s, `${FOLDER}; [ -d "$d/.git" ] || { echo '[]'; exit 0; }; "$T3" thread list --project "$d" --json`, { ID: p.id }, "", 30_000)
  const list = r.ok ? read(r.out, "[") : undefined
  if (!Array.isArray(list)) return
  return list as Listed[]
}

/** Every thread of a T3 Code project (by project id or folder) on this server. `undefined` means the server did not say. */
export async function listProjectThreads(s: Server, project: string): Promise<Listed[] | undefined> {
  const r = await cli(s, `"$T3" thread list --project "$PROJ" --json`, { PROJ: project }, "", 30_000)
  const list = r.ok ? read(r.out, "[") : undefined
  if (!Array.isArray(list)) return
  return list as Listed[]
}

/** The unsettled threads of the project with this title, newest first. `undefined` means that the server did not say. */
async function titled(s: Server, p: Project, name: string): Promise<Listed[] | undefined> {
  const list = await listThreads(s, p)
  if (!list) return
  const oldName = name.includes("[ANGEL R") ? name.replace("[ANGEL R", "[JUDGE R") : undefined
  return list.filter(t => !t.settled && !retired.has(`${s.id} ${t.threadId}`) && (t.title === name || (oldName !== undefined && t.title === oldName))).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

const GONE = /\bthread\b[^\r\n]*(?:no longer available|was not found)/i

export type ThreadMessage = {
  role: string
  text: string
  runId?: string
  createdBy?: string
  creationSource?: string
  senderThreadId?: string
}

type ShownThread = {
  status: string
  link: string
  branch?: string | null
  worktreePath?: string | null
  createdAt?: string
  updatedAt: string
  settled?: boolean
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
}

export type ThreadShown = {
  thread: ShownThread
  messages?: ThreadMessage[]
  error?: unknown
}

async function show(s: Server, thread: string, messages = 0): Promise<ThreadShown | Ran> {
  const r = await cli(s, `"$T3" thread show "$ID" --messages "$N" --json`, { ID: thread, N: `${messages}` }, "", 25_000)
  const d = read(r.out) as ThreadShown | undefined
  return d?.thread ? d : r
}

export type ThreadInfo = { ok: true; thread: ShownThread } | { ok: false; gone: boolean; why: string }

/** Fresh details of one thread via `t3 thread show`. */
export async function threadInfo(s: Server, thread: string): Promise<ThreadInfo> {
  const d = await show(s, thread, 0)
  if ("thread" in d) return { ok: true, thread: d.thread }
  return { ok: false, gone: GONE.test(said(d)), why: short(d) }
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
    const r = await cli(s, `"$T3" thread show "$ID" --messages "$N" --json`, { ID: thread, N: `${n}` }, "", 30_000)
    const d = read(r.out) as ThreadShown | undefined
    if (d?.thread) return { ok: true, data: { ...d, messages: Array.isArray(d.messages) ? d.messages : [] }, reduced: i > 0 }
    if (GONE.test(said(r))) return { ok: false, gone: true, why: "The agent's messages are gone from its server." }
    // Cut stdout at 8M characters (or malformed/truncated JSON on exit 0) -> retry with fewer messages.
    if (r.ok || r.out.length >= 7_500_000) {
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
  if (!("thread" in d)) return GONE.test(said(d)) ? null : undefined
  return d.thread.branch || undefined
}

/** A thread with this title on this branch: the start of an earlier try that did get through. */
async function started(s: Server, p: Project, name: string, branch: string, skip?: string) {
  const list = await titled(s, p, name)
  if (!list) return undefined
  for (const t of list.filter(t => t.threadId !== skip).slice(0, 5)) {
    const d = await show(s, t.threadId)
    if (!("thread" in d)) return undefined
    if (d.thread.branch === branch || (!d.thread.branch && d.thread.status === "preparing")) return { thread: t.threadId, link: d.thread.link }
  }
  return null
}

const options = `set --; [ -z "$OPT_VAL" ] || set -- --option "$OPT_ID=$OPT_VAL"`

export async function start(s: Server, p: Project, x: { title: string; message: string; model: string; base: string; branch: string }): Promise<Run> {
  const message = groupLine(p, x.title) + tellShape(x.message, p)
  fits(message)
  const free = reserve(s.id, x.title), begun = await wave(s.id)
  try {
    await ready(s, p)
    // A machine without logins has the same model under another name. The run keeps the name that everybody knows.
    const rented = s.rented || s.proxied ? rentedName(x.model) : undefined
    const there = rented?.model ?? x.model
    const m = model(there)
    const opt = optionFor(s.id, there)
    const level = pickLevel(m.effort, opt.levels)
    const optEnv = { OPT_ID: opt.id, OPT_VAL: level ?? "" }
    const req = splitModel(x.model)
    // An effort that the name there carries is no option, and still the one that ran.
    const effort = rented?.effort ?? level
    const effectiveModel = effort ? `${req.key}:${effort}` : req.key
    const made = (thread: string, link: string, branch = x.branch): Run => ({ server: s.id, thread, link, model: effectiveModel, branch, started: Date.now() })
    let replaceOld: Listed | undefined

    // A workspace has one God, and its God stays in one thread unless configure does not take effect.
    if (x.title.startsWith("[GOD] ")) {
      const list = await titled(s, p, x.title)
      if (!list) throw new Error(`The server ${s.id} does not list its agents.`)
      const old = list[0]
      if (old) {
        const c = await cli(s, `${options}; "$T3" thread configure "$ID" --provider "$PROVIDER" --model "$MODEL" "$@" --json`, { ID: old.threadId, PROVIDER: m.provider, MODEL: m.name, ...optEnv })
        let configured = false
        if (c.ok) {
          const got = await cli(s, `"$T3" thread configure "$ID" --json`, { ID: old.threadId })
          const cfg = got.ok ? read(got.out) as { instanceId?: string; model?: string; options?: { id?: string; value?: unknown }[] } | undefined : undefined
          const sameOpt = !level || (Array.isArray(cfg?.options) && cfg.options.some(o => o?.id === opt.id && String(o?.value) === level))
          configured = cfg?.instanceId === m.provider && cfg?.model === m.name && sameOpt
        }
        if (configured) {
          const run = made(old.threadId, old.link)
          const fresh = await refresh(s, p, await threadBranch(s, old.threadId) || undefined)
          try {
            await send(run, fresh ? x.message : x.message + OLD_COPY, s)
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
              const l = await look(stale)
              if (l.state === "done" || l.state === "failed") { await settle(stale, s); return }
            }
          })().catch(() => {})
        }
      }
      return run
    }

    let why = `The server ${s.id} does not list its threads.`
    for (let n = 1; n <= 3; n++) {
      // A start whose answer was lost may have worked. It is never repeated before the server has said that it did not.
      const there = await started(s, p, x.title, x.branch, replaceOld?.threadId)
      if (there) return finish(made(there.thread, there.link))
      if (there === null) {
        const r = await cli(s, `${FOLDER}; ${options}; "$T3" thread start "$d" - --title "$TITLE" --provider "$PROVIDER" --model "$MODEL" "$@" --worktree "$BASE" --branch "$BRANCH" --json`,
          { ID: p.id, TITLE: x.title, PROVIDER: m.provider, MODEL: m.name, ...optEnv, BASE: x.base, BRANCH: x.branch }, message, 120_000)
        const id = read(r.out)?.threadId
        if (typeof id === "string") {
          const d = await show(s, id)
          return finish(made(id, "thread" in d ? d.thread.link : ""))
        }
        why = short(r)
        // The project was removed from T3 Code meanwhile: it is added again.
        if (/no t3 code project/i.test(said(r))) { known.delete(`${s.id} ${p.id}`); await ready(s, p) }
        else if (!passing.test(said(r))) {
          const after = await started(s, p, x.title, x.branch, replaceOld?.threadId)
          if (after) return finish(made(after.thread, after.link))
          break
        }
      }
      if (n < 3) await Bun.sleep(n * 5_000)
    }
    throw new Error(`The server ${s.id} started nothing: ${why}`)
  } finally { free(); begun() }
}

const at = (r: Pick<Run, "server">) => {
  const s = all("server").find(s => s.id === r.server)
  if (!s) throw new Error(`The server ${r.server} is gone.`)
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

export type SendOpts = {
  /** Only callers that answer a pending question (answer delivery, ASK_TOOL, STOP) may pass true. */
  answers?: boolean
}

/** Gives a thread its next message. A busy thread gets it as its next turn. Refuses a waiting thread unless opts.answers is true. */
export async function send(r: Run, text: string, sOrOpts?: Server | SendOpts, maybeOpts?: SendOpts) {
  const s = sOrOpts && "id" in sOrOpts ? sOrOpts : at(r)
  const opts = sOrOpts && !("id" in sOrOpts) ? sOrOpts : maybeOpts
  const answers = !!opts?.answers
  text = tellShape(text)
  fits(text)
  let before: number | undefined
  let beforePending: number | undefined
  let beforeQIds: string[] | undefined
  let why = "The server does not answer."
  for (let n = 1; n <= 3; n++) {
    const d = await show(s, r.thread)
    if ("thread" in d) {
      const curCount = d.thread.runCount ?? 0
      const curPending = d.thread.pendingRequestCount ?? 0
      const curQIds = Array.isArray(d.thread.pendingQuestionRequestIds)
        ? d.thread.pendingQuestionRequestIds.filter((x): x is string => typeof x === "string")
        : []
      // One more turn than before: the message of a try without an answer did arrive.
      if (before !== undefined && curCount > before) return hear.unsure(r)
      // A pending question disappeared after a failed try: do not send again (it would start a new turn).
      if (beforePending !== undefined && beforePending > 0) {
        const idsGone = beforeQIds?.length ? beforeQIds.some(id => !curQIds.includes(id)) : false
        if (curPending < beforePending || idsGone) return hear.unsure(r)
      }
      if (curPending > 0 && !answers) {
        const curReqs = Array.isArray(d.thread.pendingRequests) && d.thread.pendingRequests.length
          ? d.thread.pendingRequests
          : undefined
        const curApproval = isConfirmedApproval({
          pendingRequestCount: curPending,
          pendingQuestionRequestIds: curQIds,
          pendingApprovalCount: d.thread.pendingApprovalCount,
          pendingApprovalRequestIds: d.thread.pendingApprovalRequestIds,
          pendingRequests: curReqs,
        })
        throw new Asking(curPending, curQIds, curReqs, curApproval)
      }
      before ??= curCount
      beforePending ??= curPending
      beforeQIds ??= curQIds
      const x = await cli(s, `"$T3" thread send "$ID" - --json`, { ID: r.thread }, text)
      if (x.ok) return hear.unsure(r)
      why = short(x)
      if (!passing.test(said(x))) break
    } else {
      why = short(d)
      if (!passing.test(said(d))) break
    }
    if (n < 3) await Bun.sleep(n * 3_000)
  }
  throw new Error(`The server ${r.server} did not take the message: ${why}`)
}

export type Look = {
  state: "busy" | "done" | "failed" | "unknown" | "asks"
  text: string
  link: string
  why?: string
  runCount?: number
  updatedAt?: string
  pendingRequestCount?: number
  pendingQuestionRequestIds?: string[] | null
  pendingApprovalCount?: number
  pendingApprovalRequestIds?: string[] | null
  pendingRequests?: unknown[]
  approval?: boolean
  gone?: boolean
}

/** What the server has said by itself, when it can be believed, else a real look at the thread. */
export async function look(r: Run, fresh = false): Promise<Look> {
  const h = !fresh && r.link ? hear.heard(r) : undefined
  if (h) return { state: h.state as "busy" | "done", text: h.state === "done" ? h.text! : "", link: r.link, runCount: h.runs }
  const before = hear.word(r), real = await reallyLook(r)
  hear.compare(r, before, real)
  return real
}

async function reallyLook(r: Run): Promise<Look> {
  const d = await show(at(r), r.thread, 1)
  if (!("thread" in d)) {
    const gone = GONE.test(said(d))
    return { state: gone ? "failed" : "unknown", text: "", link: r.link, why: gone ? "The agent's messages are gone from its server." : short(d), ...(gone && { gone: true }) }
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
  if (["running", "starting", "queued", "preparing", "waiting"].includes(status)) return { state: "busy", text, link, runCount, updatedAt }
  if (status !== "completed" && status !== "idle") return { state: "failed", text, link, runCount, updatedAt, why: d.error ? JSON.stringify(d.error).slice(0, 300) : `The agent ended with "${status}".` }
  // A message that was just sent has not begun its turn yet.
  if (last?.role === "user" && Date.now() - Date.parse(updatedAt) < 60_000) return { state: "busy", text, link, runCount, updatedAt }
  return { state: "done", text, link, runCount, updatedAt }
}

export type Settled = { ok: boolean; why?: string }

/** Puts a finished thread out of the way in T3 Code. A running one stays. A missing thread counts as settled. */
export async function settle(r: Pick<Run, "server" | "thread"> & Partial<Run>, s?: Server): Promise<Settled> {
  try {
    const x = await cli(s ?? at(r), `"$T3" thread settle "$ID"`, { ID: r.thread }, "", 30_000)
    if (x.ok) return { ok: true }
    const why = short(x)
    if (GONE.test(said(x))) return { ok: true }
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
    const x = await cli(at(r), `"$T3" thread unsettle "$ID"`, { ID: r.thread }, "", 30_000)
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

const STOP = "Stop now. The work was stopped by its owner. Do not go on with it, start nothing new, push nothing, and answer with one short sentence."
/** Timings for waiting on a stopped thread to settle; replaceable in trials. */
export const stopTiming = { pollMs: 10_000, waitMs: 30 * 60_000 }
/**
 * T3 Code's command line cannot end a running turn, and cannot settle a running thread. So the thread is told to
 * stop, which it reads when its present turn ends, and it is settled once it is quiet.
 */
export async function stop(r: Run, onSettled?: (res: Settled) => void): Promise<void> {
  try {
    const first = await look(r)
    if (first.state === "unknown") {
      onSettled?.({ ok: false, why: first.why ?? "The server did not answer." })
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
    const why = e instanceof Error ? e.message : String(e)
    if (GONE.test(why)) {
      onSettled?.({ ok: true })
      return
    }
    console.warn("Not stopped:", why)
    onSettled?.({ ok: false, why })
    return
  }
  void (async () => {
    try {
      for (const end = Date.now() + stopTiming.waitMs; Date.now() < end;) {
        await Bun.sleep(stopTiming.pollMs)
        const l = await look(r)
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

/** The JSON that a command printed, also when the login shell said something before it. */
function read(text: string, open = "{"): any {
  try { return JSON.parse(text) } catch {}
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
