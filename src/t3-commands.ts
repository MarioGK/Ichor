/** The worker's T3 CLI contract. Dispatch policy, ownership and retries live in t3.ts. */
import { providerScript, providerSignal } from "./provider-signal.ts"
import type { Ran } from "./servers.ts"
import type { Listed, ThreadShown } from "./t3.ts"
import type { Server } from "./types.ts"

type Transport = (s: Server, script: string, env: Record<string, string>, input: string, ms: number) => Promise<Ran>
type ReadJson = (output: string, open?: string) => unknown
type Failure = "lost" | "not-started" | "unsupported" | "failed" | "unreadable" | "invalid"
type Reply<T> = (Ran & { ok: true; value: T }) | (Ran & { ok: false; kind: Failure; exitedSuccessfully?: boolean })
type Selection = { provider: string; model: string; optionId: string; optionValue: string }
type Configuration = { instanceId: string; model: string; projectId?: string; options?: { id: string; value: unknown }[] }
type Started = { threadId: string; runId?: string | null; projectId?: string }
type Delivery = { threadId?: string; runId?: string | null; delivery?: "started" | "queued" | "steered" | "restarted" | "answered"; requestId?: string }
type Launch = { checkout: string; title: string; message: string; base: string; branch: string } & Selection
type Project = { checkout: string; missing: "fail" | "empty" } | { project: string }

const commands = ["list", "show", "configure", "start", "send", "settle", "unsettle"] as const
type Command = typeof commands[number]
export type ThreadCapabilities = Readonly<Record<Command, boolean>>
export const checkoutFolder = 'd="$HOME/ichor/projects/$ID"'
const options = 'set --; [ -z "$OPT_VAL" ] || set -- --option "$OPT_ID=$OPT_VAL"'
const selection = (x: Selection) => ({ PROVIDER: x.provider, MODEL: x.model, OPT_ID: x.optionId, OPT_VAL: x.optionValue })

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !/^\s*-|[\x00-\x1f\x7f]/.test(v)
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const same = (v: unknown, expected: string) => v === undefined || v === expected
const accepted = (v: unknown): v is Record<string, unknown> => object(v) && !v.error && (v.ok === undefined || v.ok === true)
const validCheckout = (v: string) => id(v) && v !== "." && v !== ".." && !v.includes("/")
const validSelection = (x: Selection) => id(x.provider) && id(x.model) && (!x.optionValue || id(x.optionId))

function badArguments() {
  return { ok: false as const, kind: "not-started" as const, notStarted: true as const, out: "", err: "Invalid T3 command argument." }
}

function invalid(kind: "unreadable" | "invalid" = "invalid", err = "Invalid T3 thread response.") {
  // Never include an unverified thread's messages in a diagnostic or match them as a CLI refusal.
  return { ok: false as const, kind, out: "", err }
}

function validThread(t: unknown): t is ThreadShown["thread"] {
  if (!object(t) || !["threadId", "status", "runCount", "branch", "link", "pendingRequestCount", "settled"].some(k => k in t)) return false
  for (const key of ["status", "threadId", "projectId", "parentThreadId", "activeRunId", "latestRunId"])
    if (t[key] != null && !id(t[key])) return false
  for (const key of ["title", "link", "branch", "worktreePath", "createdAt", "updatedAt", "settledAt"])
    if (t[key] != null && typeof t[key] !== "string") return false
  for (const key of ["settled", "readOnly", "waitingForInput", "blockedOnThreadWait", "pinned", "snoozed"])
    if (t[key] != null && typeof t[key] !== "boolean") return false
  for (const key of ["runCount", "pendingRequestCount", "pendingApprovalCount", "queuedMessageCount", "pendingMessageCount"])
    if (t[key] != null && !count(t[key])) return false
  for (const key of ["pendingQuestionRequestIds", "pendingApprovalRequestIds"]) {
    const items = t[key]
    if (items != null && (!Array.isArray(items) || !items.every(id))) return false
  }
  for (const key of ["pendingRequests", "queuedMessages", "pendingMessages"])
    if (t[key] != null && !Array.isArray(t[key])) return false
  return t.pendingBackgroundTasks == null || count(t.pendingBackgroundTasks) || Array.isArray(t.pendingBackgroundTasks)
}

function validMessage(v: unknown) {
  return object(v) && (v.role === undefined || typeof v.role === "string") &&
    (v.text === undefined || typeof v.text === "string") && (v.runId == null || id(v.runId)) &&
    (id(v.runId) || (typeof v.role === "string" && typeof v.text === "string"))
}

function delivery(v: unknown, thread: string): v is Delivery {
  if (!accepted(v) || !same(v.threadId, thread) || (v.runId != null && !id(v.runId))) return false
  if (v.delivery === undefined) return v.ok === true || v.threadId === thread || id(v.runId) || !Object.keys(v).length
  if (v.threadId !== thread) return false
  if (v.delivery === "answered") return id(v.requestId) && !v.runId
  return typeof v.delivery === "string" && ["started", "queued", "steered", "restarted"].includes(v.delivery) && id(v.runId)
}

function capabilities(help: string): ThreadCapabilities | undefined {
  const section = help.split(/^SUBCOMMANDS\s*$/m)[1]
  if (!section || !/\bt3 thread <subcommand>/.test(help)) return
  const names = new Set(Array.from(section.matchAll(/^\s+([a-z][\w-]*)\s+/gm), match => match[1]))
  if (!commands.some(name => names.has(name))) return
  return Object.freeze(Object.fromEntries(commands.map(name => [name, names.has(name)]))) as ThreadCapabilities
}

/** Only named operations can build commands. Values are quoted variables or stdin, including messages. */
export function createThreadCommands(cli: Transport, read: ReadJson) {
  async function invoke<T>(s: Server, script: string, env: Record<string, string>, ms: number,
    decode: (reply: Ran) => Reply<T>, input = ""): Promise<Reply<T>> {
    if (Object.values(env).some(v => v.includes("\0"))) return badArguments()
    const r = await cli(s, script, env, input, ms)
    if (r.lost || (r.ok && r.notStarted)) return {
      ok: false, lost: true, kind: "lost", exitedSuccessfully: r.ok && !r.notStarted, out: "", err: "T3 command outcome unavailable.",
    }
    if (r.notStarted) return { ...r, ok: false, kind: "not-started" }
    if (!r.ok) {
      const missing = /This T3 Code server has no \w+ tool\.|(?:unknown|unrecognized|unsupported) (?:subcommand|command|flag|option)\b|\bt3: command not found/i
      if (r.out.includes("{")) {
        const partial = read(r.out)
        if (object(partial) && ("thread" in partial || "messages" in partial || "threadId" in partial)) return invalid()
      }
      if (missing.test(r.err) || (!r.out.includes("{") && missing.test(r.out))) return { ok: false, kind: "unsupported", out: "", err: "This T3 worker does not support the requested command." }
      return { ...r, ok: false, kind: "failed" }
    }
    return decode(r)
  }

  const success = <T>(r: Ran, value: T) => ({ ...r, ok: true as const, value })
  const discovering = new WeakMap<Server, Promise<Reply<ThreadCapabilities>>>()
  return {
    /** Optional diagnostics only. No help subprocess or cached permission check on a normal request. */
    capabilities(s: Server) {
      const current = discovering.get(s)
      if (current) return current
      const pending = invoke<ThreadCapabilities>(s, '"$T3" thread --help', {}, 10_000, r => {
        const value = capabilities(r.out)
        return value ? success(r, value) : invalid()
      }).finally(() => discovering.delete(s))
      discovering.set(s, pending)
      return pending
    },

    async list(s: Server, target: Project, ms = 30_000): Promise<Reply<Listed[]>> {
      const local = "checkout" in target
      if (local ? !validCheckout(target.checkout) : !id(target.project)) return badArguments()
      const missing = local && target.missing === "fail" ? "exit 1" : "{ echo '[]'; exit 0; }"
      const script = local ? `${checkoutFolder}; [ -d "$d/.git" ] || ${missing}; "$T3" thread list --project "$d" --json`
        : '"$T3" thread list --project "$PROJ" --json'
      return invoke(s, script, local ? { ID: target.checkout } : { PROJ: target.project }, ms, r => {
        const rows = read(r.out, "[")
        if (!Array.isArray(rows) || !rows.every(row => validThread(row) && id(row.threadId) && typeof row.title === "string")) return invalid()
        return success(r, rows as Listed[])
      })
    },

    async show(s: Server, thread: string, messages: number, ms: number, observe = false, strict = false): Promise<Reply<ThreadShown>> {
      if (!id(thread) || !count(messages)) return badArguments()
      const command = '"$T3" thread show "$ID" --messages "$N" --json'
      const env: Record<string, string> = { ID: thread, N: String(messages) }
      if (observe) env.PROVIDER_SIGNAL = await providerScript() + "\ndirect_signal(os.environ['ID'])"
      const script = observe ? command + ' && { "${ICHOR_PYTHON:-python3}" -I -c "$PROVIDER_SIGNAL" 2>/dev/null || :; }' : command
      return invoke(s, script, env, ms, r => {
        const marker = "\nICHOR_PROVIDER="
        const split = observe ? r.out.lastIndexOf(marker) : -1
        const d = read(split < 0 ? r.out : r.out.slice(0, split))
        if (d === undefined) return invalid("unreadable")
        if (!object(d) || d.ok === false || !validThread(d.thread) ||
            (d.messages !== undefined && (!Array.isArray(d.messages) || !d.messages.every(validMessage)))) return invalid()
        if (!same(d.thread.threadId, thread) || ("id" in d.thread && d.thread.id !== thread))
          return invalid("invalid", "Thread identity changed")
        // T3 marks the old copy after a handoff. Its status and settlement are stale.
        if (d.thread.movedTo != null) return invalid("invalid", "The thread moved to another T3 environment.")
        const shown = d as ThreadShown
        delete shown.provider
        if (observe && split >= 0) {
          const evidence = read(r.out.slice(split + marker.length))
          if (object(evidence) && evidence.runId !== undefined && evidence.runId !== shown.thread.activeRunId) {
            if (strict) return invalid()
          } else shown.provider = providerSignal(evidence, shown.thread.runCount)
        }
        return success(r, shown)
      })
    },

    async configure(s: Server, thread: string, x?: Selection, ms = 60_000): Promise<Reply<Configuration | null>> {
      if (!id(thread) || (x && !validSelection(x))) return badArguments()
      const script = x ? options + '; "$T3" thread configure "$ID" --provider "$PROVIDER" --model "$MODEL" "$@" --json'
        : '"$T3" thread configure "$ID" --json'
      return invoke(s, script, { ID: thread, ...(x && selection(x)) }, ms, r => {
        const v = read(r.out)
        // A write may return no selection. Its caller verifies with a separate read.
        if (x && (!r.out.trim() || (accepted(v) && same(v.threadId, thread) && !v.instanceId && !v.model))) return success(r, null)
        if (!accepted(v) || !same(v.threadId, thread) || !id(v.instanceId) || !id(v.model) ||
            (v.options != null && (!Array.isArray(v.options) || !v.options.every(o => object(o) && id(o.id))))) return invalid()
        return success(r, v as Configuration)
      })
    },

    async start(s: Server, x: Launch): Promise<Reply<Started>> {
      if (!validCheckout(x.checkout) || !validSelection(x) || !id(x.base) || !id(x.branch) || x.title.trimStart().startsWith("-"))
        return badArguments()
      return invoke(s, `${checkoutFolder}; ${options}; "$T3" thread start "$d" - --title "$TITLE" --provider "$PROVIDER" --model "$MODEL" "$@" --worktree "$BASE" --branch "$BRANCH" --json`,
        { ID: x.checkout, TITLE: x.title, ...selection(x), BASE: x.base, BRANCH: x.branch }, 120_000, r => {
          const v = read(r.out)
          if (!accepted(v) || !id(v.threadId) || (v.runId != null && !id(v.runId)) ||
              (v.projectId !== undefined && !id(v.projectId))) return invalid()
          return success(r, v as Started)
        }, x.message)
    },

    async send(s: Server, thread: string, text: string): Promise<Reply<Delivery | null>> {
      if (!id(thread)) return badArguments()
      return invoke(s, '"$T3" thread send "$ID" - --json', { ID: thread }, 60_000, r => {
        if (!r.out.trim()) return success(r, null)
        const v = read(r.out)
        return delivery(v, thread) ? success(r, v) : invalid()
      }, text)
    },

    async settle(s: Server, thread: string, settled: boolean): Promise<Reply<boolean>> {
      if (!id(thread)) return badArguments()
      const script = settled ? '"$T3" thread settle "$ID" --json' : '"$T3" thread unsettle "$ID" --json'
      return invoke(s, script, { ID: thread }, 30_000, r => {
        const v = read(r.out)
        if (accepted(v) && v.threadId === thread && v.settled === settled) return success(r, settled)
        // Legacy clients acknowledge by exit status, plain text or a bare success object.
        const plain = r.out.trim()
        if (!plain || plain === (settled ? "Settled." : "Unsettled.") ||
            (accepted(v) && Object.keys(v).every(key => key === "ok"))) return success(r, settled)
        return invalid()
      })
    },
  }
}
