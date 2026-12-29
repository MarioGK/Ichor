/** A draft is a private conversation. No note, to-do, quest or shared message is created by a turn. */
import { belongs, myGod } from "./access.ts"
import { sha, tooMany, type Me } from "./auth.ts"
import { launchPlan, planLaunched, planReleased, reviewed } from "./engine/plan-launch.ts"
import { brainstorm, checkEvidence, PlanningIssue, type PlanningReply } from "./god/brainstorm.ts"
import type { PlanDraft, PlanRequest, PlanResult, PlanResume, PlanSummary, PlanTurn } from "./plan-draft.ts"
import { planQuestions } from "./plan-questions.ts"
import { confirmPrivate, privateTable } from "./private-store.ts"
import { hide } from "./secret.ts"
import { get } from "./store.ts"

const namespace = "planning"
type Stored = PlanDraft & { ownerContext: boolean; evidenceKeys?: PlanningReply["evidenceKeys"] }
const drafts = privateTable<Stored>(namespace)
const active = new Set<string>()
const starting = new Map<string, Promise<PlanDraft>>()
const stale = "This draft changed. Reopen it to review the latest version."
const unavailable = "This draft is unavailable."
const interrupted = "Planning was interrupted. Try again to continue with your saved reply."

function allowed(d: Stored, me: Me) {
  return d.by === me.id && d.ownerContext === me.owner && (me.owner || d.projects.length === 1)
    && d.projects.every(id => belongs(me, id))
}

// A malformed saved review must still open so the author can request a correction.
function canReview(d: Stored) {
  try { reviewed(d); return true } catch { return false }
}

function current(d: Stored, reader?: Me): PlanDraft {
  const { ownerContext, evidenceKeys, ...view } = d
  delete view.scopeKey
  if (d.starting) {
    const quests = planReleased(d.id)
    if (quests) return { ...view, starting: false, quests, error: undefined }
  }
  if (reader && !d.quests && d.turns.at(-1)?.reply?.phase === "review" && canReview(d)
      && d.projects.every(id => !get("project", id)?.archived)) {
    view.scopeKey = approvalKey(d, reader)
  }
  if (view.busy && !active.has(d.id)) return { ...view, busy: false, error: interrupted }
  if (view.starting && !starting.has(d.id)) return { ...view, error: view.error || "Start was interrupted. Retry to finish the same set." }
  return view
}

// Do not let a review survive a change of repository, release policy or audience.
function scope(projects: string[], me: Me) {
  if (!projects.length || new Set(projects).size !== projects.length) throw new Error("Choose the projects to plan with.")
  if (!me.owner && projects.length !== 1) throw new Error("Only the global owner can plan across projects.")
  return sha(JSON.stringify(projects.map(id => {
    const p = myGod(me, id)
    if (p.archived) throw new Error("Bring the archived workspace back before continuing.")
    return [p.id, p.name, p.url, p.branch, p.push, p.live, p.peopleRev, p.members, p.owners]
  })))
}

// Reading or acknowledging a review must not change its Start key.
function approvalKey(d: Stored, me: Me) {
  return sha(JSON.stringify([d.id, d.version, d.turns.at(-1)?.reply, scope(d.projects, me)]))
}

function changed(d: Stored, patch: Partial<Stored>): Stored {
  return { ...d, ...patch, updated: Date.now(), version: d.version + 1 }
}

function validSize(d: Stored, limit = 850_000) {
  if (Buffer.byteLength(JSON.stringify(d)) > limit) throw new Error("This draft is too long. Keep it and start a new one with the decisions you need.")
}

function turnFor(req: Extract<PlanRequest, { action: "send" }>, me: Me): PlanTurn {
  const text = hide(req.text.trim())
  const media = [...new Set(req.media)]
  if (!text && !media.length) throw new Error("Write a wish or attach a file.")
  for (const key of media) {
    const file = get("media", key)
    if (!file || file.by !== me.id || (file.project ? !req.projects.includes(file.project) : !me.owner)) {
      throw new Error("Choose your own files from the selected workspace.")
    }
  }
  return { text, ...(media.length && { media }) }
}

type Interview = (draft: PlanDraft, me: Me) => Promise<PlanningReply>
async function answer(d: Stored, me: Me, context: string, interview: Interview) {
  const id = d.id
  try {
    const { evidenceKeys, ...reply } = await interview(current(d), me)
    if (drafts.get(id)?.version !== d.version || !allowed(d, me)) return
    if (scope(d.projects, me) !== context) throw new Error(stale)
    const turns = [...d.turns.slice(0, -1), { ...d.turns.at(-1)!, reply }]
    const next = changed(d, { turns, busy: false, evidenceKeys })
    validSize(next)
    drafts.set(id, next)
  } catch (e) {
    // Provider diagnostics can contain private addresses and arguments. Never return those on the wire.
    if (drafts.get(id)?.version === d.version) {
      const error = e instanceof PlanningIssue ? e.message : e instanceof Error && e.message === stale
        ? stale : "The God couldn’t finish this turn. Your reply is saved. Try again or send another message."
      drafts.set(id, changed(d, { busy: false, error }))
    }
  } finally {
    active.delete(id)
  }
}

async function start(d: Stored, me: Me, scopeKey: string): Promise<PlanDraft> {
  const locked = { ...d, starting: true, error: undefined }
  drafts.set(d.id, locked)
  try {
    await confirmPrivate(namespace, d.id)
    function recheck() {
      if (drafts.get(d.id) !== locked || !allowed(d, me) || approvalKey(d, me) !== scopeKey) throw new Error(stale)
    }
    recheck()
    // Recheck once before reserving IDs. An interrupted Start must always finish the same set.
    if (d.evidenceKeys && !planLaunched(d.id)) await checkEvidence(d, me, d.evidenceKeys)
    const quests = await launchPlan(current(locked), me, recheck)
    const done = { ...locked, starting: false, quests, updated: Date.now() }
    drafts.set(d.id, done)
    await confirmPrivate(namespace, d.id)
    if (!allowed(done, me)) throw new Error(unavailable)
    return current(done)
  } catch (e) {
    const error = e instanceof PlanningIssue || (e instanceof Error && e.message === stale)
      ? e.message : "Start did not finish. Reopen the draft and retry."
    if (drafts.get(d.id) === locked) {
      drafts.set(d.id, { ...locked, starting: !!planLaunched(d.id), error })
    }
    if (!allowed(d, me)) throw new Error(unavailable)
    throw new Error(error)
  }
}

function titleOf(turn: PlanTurn): string {
  const line = hide(turn.text).trim().split(/[\r\n]/, 1)[0]!.replace(/\s+/g, " ").trim()
  if (!line) return turn.media?.length ? "Plan with attachments" : "Untitled plan"
  const chars = [...line.slice(0, 194)]
  return chars.length > 96 ? chars.slice(0, 95).join("") + "…" : line
}

function pendingQuestions(reply: PlanTurn["reply"]) {
  const decisions = planQuestions(reply)
  for (const decision of decisions) {
    const question = typeof decision?.question === "string" ? decision.question.trim() : ""
    if (question) return { question, ...(decisions.length > 1 && { questionCount: decisions.length }) }
  }
}

/** A reservation alone is recoverable. Only the release receipt or a saved completion ends a plan. */
function unfinished(me: Me): PlanSummary[] {
  const results: PlanSummary[] = []
  for (const d of drafts.all()) {
    if (!d.turns.length || d.quests || !d.projects.length || d.projects.length > 12 ||
      !allowed(d, me) || new Set(d.projects).size !== d.projects.length ||
      d.projects.some(id => get("project", id)?.archived) || planReleased(d.id)) continue
    const { id, projects, updated, turns, busy, starting, error } = current(d)
    const reply = turns.at(-1)?.reply
    const pending = pendingQuestions(reply)
    const status = error ? "retry" : busy ? "busy" : starting ? "starting" : planLaunched(id) ? "retry"
      : pending ? "question" : reply?.phase === "review" ? "review" : "draft"
    results.push({ id, projects, updated, title: titleOf(turns[0]!), status, ...(status === "question" && pending) })
  }
  return results.sort((a, b) => b.updated - a.updated || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** Request identity and version are checked before any asynchronous work. Retrying Start joins the same launch. */
export function planning<T extends PlanRequest>(req: T, me: Me, interview?: Interview): Promise<PlanResult<T>>
export async function planning(req: PlanRequest, me: Me, interview: Interview = brainstorm): Promise<PlanResult<PlanRequest>> {
  if (me.trying) throw new Error("This session can only look.")
  if (req.action === "resume") {
    if (req.include === "unfinished") return unfinished(me)
    const results: PlanResume[] = []
    for (const d of drafts.all()) {
      if (!allowed(d, me) || !d.projects.length || d.projects.some(id => get("project", id)?.archived)) continue
      const { id, projects, updated, turns, starting, quests } = current(d)
      const pending = pendingQuestions(turns.at(-1)?.reply)
      if (!pending || d.busy || starting || quests || planLaunched(id)) continue
      results.push({ id, projects, ...pending, updated })
    }
    return results.sort((a, b) => b.updated - a.updated || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
  if (req.action === "list") {
    return drafts.all().filter(d => allowed(d, me)).sort((a, b) => b.updated - a.updated)
      .map(d => {
        const { reviewedTurn, compareTurn, scopeKey, ...summary } = current(d)
        return { ...summary, turns: [{ text: d.turns[0]?.text.slice(0, 160) ?? "" }] }
      })
  }
  const id = req.id, saved = drafts.get(id)
  if (saved && !allowed(saved, me)) throw new Error(unavailable)
  if (!saved && !(req.action === "send" && req.version === 0)) throw new Error(unavailable)
  if (req.action === "get") {
    await confirmPrivate(namespace, id)
    const latest = drafts.get(id)
    if (!latest || !allowed(latest, me)) throw new Error(unavailable)
    // A shortcut always names its workspace. History can also open already released plans.
    if (req.project !== undefined && (!latest.projects.includes(req.project) || !latest.turns.length ||
        latest.projects.length > 12 || new Set(latest.projects).size !== latest.projects.length ||
        latest.projects.some(p => get("project", p)?.archived) || latest.quests || planReleased(id))) {
      throw new Error(unavailable)
    }
    return current(latest, me)
  }
  const d: Stored = saved ?? { id, by: me.id, ownerContext: me.owner, version: 0, updated: Date.now(), projects: [], turns: [] }
  if (req.version !== d.version) throw new Error(stale)
  if (req.action === "start") {
    reviewed(d)
    if (req.scopeKey !== approvalKey(d, me)) throw new Error("The review, workspace or its release rules changed. Refresh the draft before starting.")
    if (d.quests || planReleased(d.id)) return current(d)
    const existing = starting.get(id)
    if (existing) return existing
    const launch = start(d, me, req.scopeKey).finally(() => starting.delete(id))
    starting.set(id, launch)
    return launch
  }
  if (d.quests || d.starting || starting.has(id) || planLaunched(id)) throw new Error("This plan has already started.")
  if (active.has(id)) throw new Error("Wait for the God’s reply before continuing.")
  if (req.action === "reviewed") {
    reviewed(d)
    scope(d.projects, me)
    const index = d.turns.length - 1
    // Replace synchronously before yielding. A later send or Start inherits both indices.
    if (d.reviewedTurn !== index) drafts.set(id, { ...d, compareTurn: d.reviewedTurn, reviewedTurn: index })
    await confirmPrivate(namespace, id)
    const latest = drafts.get(id)
    if (!latest || !allowed(latest, me)) throw new Error(unavailable)
    if (latest.version !== req.version || latest.reviewedTurn !== index) throw new Error(stale)
    return current(latest, me)
  }
  if (req.action === "retry" && !current(d).error) throw new Error("There is no interrupted turn to retry.")
  const projects = req.action === "send" ? req.projects : d.projects
  if (!me.owner && saved && projects[0] !== d.projects[0]) throw new Error(unavailable)
  const context = scope(projects, me)
  const turns = req.action === "send" ? [...d.turns, turnFor(req, me)] : d.turns
  if (turns.at(-1)?.reply) throw new Error("Send a new message to change the plan.")
  const next = changed(d, { projects, turns, busy: true, error: undefined })
  validSize(next, 700_000)
  if (tooMany("planning " + me.id, me.owner ? 60 : 20)) throw new Error("Wait a moment before sending another reply.")
  active.add(id)
  drafts.set(id, next)
  try {
    await confirmPrivate(namespace, id)
    if (drafts.get(id) !== next || !allowed(next, me) || scope(projects, me) !== context) throw new Error(stale)
  } catch (e) {
    active.delete(id)
    throw e
  }
  void answer(next, me, context, interview)
  return current(next)
}
