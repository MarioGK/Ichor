/**
 * "Try it": a made-up wish goes to the real Leader model, which only says which parts it would give to builders and with which model.
 * The answer is read the way the tasks of a real plan are, and kept as the last try in the settings.
 */
import { canRun, modelList } from "./catalog.ts"
import { label } from "./model-words.ts"
import { splitModel } from "./model-list.ts"
import { allow, allowedFor, limited, LIMIT, limitHit, pick, spent, type Wait } from "./models.ts"
import { modelGuide } from "./prompts.ts"
import { settings } from "./rent-money.ts"
import { hide } from "./secret.ts"
import { allowed, place, room, run as onServer } from "./servers.ts"
import { all, get, newId, save } from "./store.ts"
import * as t3 from "./t3.ts"
import { ASSESSMENT_GUIDE } from "./task-assessment.ts"
import { planTask } from "./task-dispatch.ts"
import { routeTask } from "./task-routing.ts"
import { rulesOf } from "./taught.ts"
import { choose, fitModels } from "./teach.ts"
import type { Project, Run, Server, TeachPart, TeachTry } from "./types.ts"

const MOST_WISH = 1_000, MOST_PARTS = 6, MOST_WHAT = 90
/** A try that asks for longer than this was lost, for example by a restart of Ichor. */
const LOST_MS = 5 * 60_000
/** Replaceable in tests. */
export const tryTiming = { lookMs: 4_000, longestMs: 4 * 60_000 }

export function tryAsk(p: Project, wish: string): string {
  const models = modelGuide(p, wish) ?? allowedFor(p, "party").join(", ")
  return `You are the Leader of a quest in this workspace, and this is only a trial: open no file, use no tool, change nothing.
Split this made-up wish into the parts that you would give to builders (1 to ${MOST_PARTS}) and name the model of each as in a real plan. "what" has at most ${MOST_WHAT} characters and is in the language of the wish.

${ASSESSMENT_GUIDE}

The wish:
${wish}

Allowed models:
${models}

End with one \`\`\`json block, exact shape, nothing after:
{"parts":[{"what":"","model":"","rule":"","hard":1,"risk":"low","riskWhy":""}]}`
}

const free = (model: string) => (limited.get(splitModel(model).key) ?? 0) <= Date.now()

/** The parts of an answer with their models, or nothing when it cannot be read. */
export function readTry(p: Project, wish: string, text: string): TeachPart[] | undefined {
  const outcome = readTryOutcome(p, wish, text)
  return outcome.kind === "done" ? outcome.parts : undefined
}

export function readTryOutcome(p: Project, wish: string, text: string):
  { kind: "done"; parts: TeachPart[] } | { kind: "wait"; wait: Wait } | { kind: "invalid" } {
  const said = t3.answer<{ parts?: unknown }>(text)?.parts
  if (!Array.isArray(said)) return { kind: "invalid" }
  const rules = rulesOf(p), list = modelList().models, may = allowedFor(p, "party")
  const parts: TeachPart[] = []
  for (const x of said as ({ what?: unknown; model?: unknown; rule?: unknown } | null)[]) {
    if (parts.length >= MOST_PARTS) break
    const what = typeof x?.what === "string" ? hide(x.what.replace(/\s+/g, " ").trim()).slice(0, MOST_WHAT) : ""
    if (!what) continue
    if (x && ("hard" in x || "risk" in x || "riskWhy" in x)) {
      const task = { title: what, brief: said.length === 1 ? wish : what }
      const result = routeTask(p, { ...task, ...planTask(p, x, task) })
      if ("wait" in result) return { kind: "wait", wait: result }
      parts.push({ what, model: result.model, rule: result.rule, stands: result.stands })
      continue
    }
    // Older trial answers did not include assessments.
    const about = said.length === 1 ? `${what} ${wish}` : what
    const chosen = choose(rules, { model: allow(p, "party", x!.model), rule: x!.rule }, about, list, may)
    let { rule, stands } = chosen, model = chosen.model
    if (!model) { model = p.models.party; rule = undefined; stands = undefined }
    if (!free(model)) {
      const next = [...fitModels(rules, about, list, may), ...may].find(free)
      if (next) {
        stands ??= { for: label(model, list), why: "limit" }
        model = next
      }
    }
    parts.push({ what, model, ...(rule && { rule }), ...(stands && { stands }) })
  }
  return parts.length ? { kind: "done", parts } : { kind: "invalid" }
}

/** Changes the last try, but only while it is still the one with this id. */
function end(id: string, change: Partial<TeachTry>) {
  const s = get("settings", "main")
  if (s?.teachTry?.id !== id) return
  save("settings", { ...s, teachTry: { ...s.teachTry, ...change } })
}
const failed = (id: string, why: string) => end(id, { state: "failed", why })

/**
 * Takes away the folder and the branch of a try. Only a clean folder below T3 Code's worktree folder, without --force,
 * and only a branch whose commit the repository has anyway. It holds the same lock as ready() in src/t3.ts.
 */
export const TIDY = `set -e
d="$HOME/ichor/projects/$ID"
[ -d "$d/.git" ] || exit 0
case "$BRANCH" in ichor/try-?*) ;; *) exit 0 ;; esac
exec 9>"$d.lock"
flock -w 150 9
w=$(git -C "$d" worktree list --porcelain | awk -v b="branch refs/heads/$BRANCH" '/^worktree /{w=substr($0,10)} $0==b{print w; exit}')
if [ -n "$w" ]; then
  root=$(realpath -e "\${T3CODE_HOME:-$HOME/.t3}/worktrees")
  real=$(realpath -e "$w")
  case "$real" in "\${root%/}"/?*) ;; *) exit 0 ;; esac
  st=$(git -C "$w" status --porcelain --untracked-files=all)
  [ -z "$st" ] || exit 0
  env_files=$(git -C "$w" ls-files -o -i --exclude-standard -- ':(glob)**/.env*' ':(exclude,glob)**/node_modules/**')
  [ -z "$env_files" ] || exit 0
  git -C "$d" worktree remove -- "$w" 9>&-
fi
tip=$(git -C "$d" rev-parse -q --verify "refs/heads/$BRANCH") || exit 0
held=$(git -C "$d" for-each-ref --contains "$tip" --format='%(refname)' refs/remotes/origin/)
[ -z "$held" ] || git -C "$d" update-ref -d "refs/heads/$BRANCH" "$tip"
`

export type TryTools = Pick<typeof t3, "look" | "stop" | "settle"> & { tidy: (run: Run) => Promise<unknown> }

const tools = (p: Project): TryTools => ({
  look: t3.look,
  stop: t3.stop,
  settle: t3.settle,
  tidy: async r => {
    const s = get("server", r.server)
    if (!s || !r.branch) return
    const done = await onServer(s, TIDY, { ID: p.id, BRANCH: r.branch }, "", 180_000)
    if (!done.ok) console.warn(`The folder of a try on ${r.server} is not tidied:`, done.err)
  },
})

/** Waits for the answer of the Leader, keeps what it says and puts the thread and its folder away. */
export async function finishTry(id: string, p: Project, wish: string, run: Run, x: TryTools = tools(p)) {
  let link = run.link
  const tidy = () => x.tidy(run).catch(e => console.warn("The folder of a try is not tidied:", e))
  const stop = () => x.stop(run, res => { if (res.ok) void tidy() }).catch(e => console.warn("A try is not stopped:", e))
  try {
    for (;;) {
      await Bun.sleep(tryTiming.lookMs)
      const l = await x.look(run).catch(e => ({ state: "unknown" as const, text: "", link, why: String(e) }))
      link = l.link || link
      if (get("project", p.id)?.archived) {
        failed(id, "The workspace was archived.")
        return await stop()
      }
      if (limitHit(l)) {
        spent(run.model, `${l.why ?? ""} ${l.text}`)
        return failed(id, "The Leader's model is at its limit. Try again later.")
      }
      // A thread that has just been started can look finished before it began.
      const busy = l.state === "busy" || l.state === "unknown" || (l.state === "done" && !l.text && Date.now() - run.started < 20_000)
      if (busy) {
        if (Date.now() - run.started < tryTiming.longestMs) continue
        failed(id, "The Leader took too long. Try again.")
        return await stop()
      }
      if (l.state === "failed") {
        console.warn("A try failed:", l.why)
        return failed(id, "The Leader could not answer. Try again.")
      }
      const outcome = readTryOutcome(get("project", p.id) ?? p, wish, l.text)
      if (outcome.kind === "wait") return failed(id, outcome.wait.wait)
      const parts = outcome.kind === "done" ? outcome.parts : undefined
      return end(id, parts ? { state: "done", parts, by: run.model } : { state: "failed", why: "The Leader gave no answer that could be read. Try again." })
    }
  } catch (e) {
    console.error("A try failed", e)
    failed(id, "Trying it went wrong. Try again.")
  } finally {
    const settled = await x.settle({ ...run, link }).catch(() => ({ ok: false }))
    if (settled.ok) await tidy()
  }
}

/** An own server that has room, else any that is there. Never one that would have to be woken or rented. */
function tryServer(p: Project, model: string): Server | undefined {
  const can = (s: Server) => canRun(s, model) && (!s.rented || s.rented.state === "awake")
  const own = all("server").filter(s => s.on && !s.rented && allowed(p, s) && room(s) > 0 && canRun(s, model))
  const s = place(own.length ? { ...p, rule: "only", servers: own.map(s => s.id) } : p, undefined, model, can, true)
  return "full" in s ? undefined : s
}

async function ask(id: string, p: Project, wish: string) {
  // The order is answered first, with the try still asking.
  await Bun.sleep(0)
  const got = pick(p, "leader")
  if (!("model" in got)) return failed(id, p.models.leader ? "The Leader's model is at its limit. Try again later." : got.wait)
  const server = tryServer(p, got.model)
  if (!server) return failed(id, "No server is free to ask the Leader now. Try again later.")
  let run: Run
  try {
    run = await t3.start(server, p, { title: `[TRY] ${p.name}: Which model`, message: tryAsk(p, wish), model: got.model, base: `origin/${p.branch}`, branch: `ichor/try-${id}` })
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    console.warn("A try did not start:", why)
    if (LIMIT.test(why)) spent(got.model, why)
    return failed(id, "The Leader could not be asked. Try again.")
  }
  await finishTry(id, p, wish, run)
}

/** The order "teach.try": it is saved as asking at once, and the answer comes later. */
export function tryTeach(x: Record<string, unknown>): void {
  const said = typeof x.wish === "string" ? x.wish.trim() : ""
  if (!said) throw new Error("Write a wish to try.")
  if (said.length > MOST_WISH) throw new Error(`A wish to try has at most ${MOST_WISH} characters.`)
  const p = typeof x.project === "string" ? get("project", x.project) : undefined
  if (!p) throw new Error("There is no such workspace.")
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  const old = settings()
  if (old.teachTry?.state === "asking" && Date.now() - old.teachTry.at < LOST_MS) throw new Error("A wish is being tried already. Wait for its answer.")
  const id = newId(), wish = hide(said)
  save("settings", { ...old, teachTry: { id, project: p.id, wish, at: Date.now(), state: "asking" } })
  void ask(id, p, wish).catch(e => {
    console.error("A try failed", e)
    failed(id, "Trying it went wrong. Try again.")
  })
}
