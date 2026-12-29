import { projectRole } from "../access.ts"
import { allow } from "../allow.ts"
import { checkAngelModels } from "../angel-model.ts"
import { live, sha } from "../auth.ts"
import { mayRetryNote } from "../note-retry.ts"
import { restOf } from "../engine/cut.ts"
import { decisionActor } from "../engine/decision-actor.ts"
import { tasksOf, type Kept, type KeptTask } from "../engine/kept.ts"
import { hasOwnerRecoveryHold } from "../engine/recovery-retry.ts"
import { planLaunched, reviewed } from "../engine/plan-launch.ts"
import { planNeeds, staging } from "../engine/plan-release.ts"
import { canMarkFirst } from "../first.ts"
import { allOf } from "../leftovers.ts"
import { isMember } from "../member.ts"
import { allow as allowedModel } from "../models.ts"
import type { PlanDraft } from "../plan-draft.ts"
import { privateTable } from "../private-store.ts"
import { questConfirmation } from "../quest-confirmation.ts"
import { validateDeadline } from "../quest-deadline.ts"
import { questionCard, uniqueQuestion } from "../question-target.ts"
import { canRejectQuest } from "../reject-quest.ts"
import { MOVES, type OrderName } from "../rights.ts"
import { stage } from "../same.ts"
import { checkQuestChat, view } from "../shared.ts"
import type { ActionWhat } from "../status.ts"
import { all, get } from "../store.ts"
import { isCaseStillActive } from "../stuck/reasons.ts"
import type { Project, Quest } from "../types.ts"
import { madeOf } from "../undo-train.ts"
import type { Audience, Change, Context, Entry, Exclusion, Observation, Scope, Source, Validation } from "./types.ts"

const moves = {
  go: ["Approve plan", "Go starts the reviewed plan. The Angel still checks the result."],
  change: ["Request plan changes", "Send the Leader revisions before work starts."],
  stop: ["Stop quest", "Close questions and end work. Stopping a live check leaves published code in place."],
  push: ["Approve release", "Update repository or go live with the reviewed version under the workspace release rules."],
  pause: ["Pause quest", "Keep the current stage so work can resume there."],
  resume: ["Resume quest", "Return to the saved stage and wake waiting workers."],
  again: ["Try again", "Retry stalled work or reopen a stopped quest. Taken-back work needs repair instructions."],
  anyway: ["Start anyway", "Skip an ordinary queue wait. Required plan and split dependencies still apply."],
  first: ["This one first", "A project Owner changes only this workspace’s priority. The global owner can prioritize dependencies across the queue."],
  model: ["Choose fallback model", "Resolve a model wait with an allowed replacement. Angel availability is checked separately."],
  say: ["Refine quest", "Add instructions to this quest or send them through its God."],
  join: ["Join quests", "Move this wish into another open quest in the same workspace and stop the original."],
  later: ["Make a follow-up quest", "Collect outstanding optional Angel findings into a new quest."],
  make: ["Use report suggestion", "Add an unused recommendation to matching work or create a quest."],
  back: ["Take it back", "Check whether this delivered commit can be removed safely before deciding."],
} satisfies Record<ActionWhat, [string, string]>

const order = (name: OrderName, field?: string): Source => ({ kind: "order", name, ...(field && { field }) })
const control = (id: string): Source => ({ kind: "control", id })
const missing = "Unavailable in this workspace or account."
const stale = "The reviewed quest changed. Open it again."
const unavailable = "This step is unavailable at the current stage."
const protectedStep = "Use the current control in Ichor to review and confirm this step."

// The public projection omits titles, goals and other fields used by questConfirmation.
// Keep a fingerprint of the viewer's original revision outside the serialized context.
const revisions = new WeakMap<Context, string>()
export function captureQuestRevision(c: Context, q: Quest, p: Project) {
  const shown = view(c.me, "quest", q)
  if (shown) revisions.set(c, sha(questConfirmation(shown, p)))
}

// Evaluate the same documents the order would see, without dispatching an order.
// The captured view is a concurrency check only. Never return it as evidence.
function questGate(id: string, q: Kept, p: Project, c: Context, move?: ActionWhat): string | undefined {
  const shown = view(c.me, "quest", q)
  if (!shown || !decisionActor(p.id, c.me.id)) return missing
  if (!c.me.owner) {
    if (move) allow(c.me, "quest", { id: q.id, what: move })
    if (id === "answer") allow(c.me, "answer", { quest: q.id })
  }
  if (!c.quest || !c.project) return stale
  const revision = revisions.get(c) ?? sha(questConfirmation(c.quest, c.project))
  if (revision !== sha(questConfirmation(shown, p))) return stale
  if (staging(q)) return "Wait for the complete plan to be saved."
  const s = q.state, u = q.undo
  const delivered = s === "delivered" && !q.report && !!q.commit
  const help = q.help
  if (id.startsWith("quest.back.") && JSON.stringify(c.quest.undo) !== JSON.stringify(shown.undo)) return stale
  const ready = () => help?.state === "asked" && !!help.question && help.n === c.quest?.help?.n
    && help.question === c.quest?.help?.question && (s === "stuck" || (!!help.case && isCaseStillActive(q, help.case)))
  switch (id) {
    case "quest.release": return s === "push?" ? undefined : unavailable
    case "quest.try": return s === "delivered" && (shown.look || c.project.live) ? undefined : "No live destination is known."
    case "quest.findings": return shown.findings?.length ? undefined : "No findings are visible."
    case "quest.shots": return shown.shots?.length ? undefined : "No pictures are available."
    case "quest.reject": return canRejectQuest(q) ? undefined : unavailable
    case "quest.help": return ready() ? undefined : unavailable
    case "quest.help.retry": return ready() && s === "stuck" && !u ? undefined : unavailable
    case "quest.back.broken": return s === "stuck" && q.broke && !q.backWanted ? undefined : unavailable
    case "quest.back.cancel": return delivered && (u?.state === "looking" || u?.state === "asks") ? undefined : unavailable
    case "quest.back.confirm": return delivered && u?.state === "asks" && u.found?.can === "yes" ? undefined : unavailable
    case "quest.back.quest": return delivered && u?.state === "asks" && u.found?.with && u.found.can !== "yes"
      && !u.made && q.train && !madeOf(q, all("quest") as Kept[]) ? undefined : unavailable
    case "quest.back.repair": return s === "stopped" && u?.state === "taken" ? undefined : unavailable
    case "answer": return s !== "delivered" && s !== "stopped" && q.questions?.some(x => {
      if (x.state !== "open" || x.repeat || !uniqueQuestion(q, x.id)) return false
      const card = get("message", "ask-" + x.id)
      return !card || questionCard(card, q, x)
    }) ? undefined : "No open question is available."
    case "chat.quest": checkQuestChat(c.me, p.id, q.id); return
  }
  switch (move) {
    case "go": case "change": return s === "asking" && !q.wants ? undefined : unavailable
    case "push": return s === "push?" && !q.wants ? undefined : unavailable
    case "stop": return s !== "stopped" && s !== "delivered" ? undefined : unavailable
    case "pause": return ["posted", "planning", "asking", "working", "judging", "push?"].includes(s) ? undefined : unavailable
    case "resume": return s === "paused" ? undefined : unavailable
    case "again": return !u && (s === "stuck" || s === "stopped"
      || (c.me.owner && s === "working" && hasOwnerRecoveryHold(q, tasksOf(q) as KeptTask[]))) ? undefined : unavailable
    case "anyway": return !q.planHold && !restOf(q) && !q.anyway && s !== "delivered" && s !== "stopped"
      ? undefined : "Required dependencies cannot be skipped or work has already moved on."
    case "first": return canMarkFirst(q) ? undefined : unavailable
    case "model": return q.wants ? undefined : "No model choice is pending."
    case "later": return (s === "going" || s === "delivered") && q.laterQuest === undefined && allOf(q).length ? undefined : unavailable
    case "make": return s === "delivered" && q.report?.suggests.some(x => x.quest === undefined) ? undefined : unavailable
    case "join": return !q.planHold && !planNeeds(q) && stage(q) === "open" && (all("quest") as Kept[]).some(o =>
      o.project === p.id && o.id !== q.id && !o.planHold && stage(o) === "open") ? undefined : unavailable
    case "back": return delivered && u?.state !== "taking" ? undefined : unavailable
    case "say": return help?.state === "asked" ? "Use the current recovery question." : undefined
  }
}

type Definition = {
  key: string
  title: string
  description: string
  scope: Scope
  audience: Audience
  sources?: Source[]
  move?: ActionWhat
  read?: boolean
  link?: string
}

function action({ key, title, description, scope, audience, sources = [control(key)], move, read, link }: Definition): Entry {
  const id = move ? "move." + move : (sources[0]?.kind === "order" ? "order." : "control.") + key
  const preview = move && ["pause", "resume", "again", "first", "anyway", "model", "later"].includes(move)
  const consequences = [description]
  function inspect(c: Context, target?: string): Observation {
    const denied = (unknown: string, outdated = unknown === stale): Observation => ({ unknown, evidence: [], freshness: outdated ? "stale" : "unknown" })
    try {
      const user = get("user", c.me.id)
      if (!user || c.me.trying || (user.role === "owner") !== c.me.owner || (audience === "owner" && !c.me.owner)
        || (c.audience === "shared" && (scope === "personal" || audience === "owner" || key.startsWith("brainstorm")))) return denied(missing)
      if (audience === "member" && !c.me.owner && !isMember(c.me)) return denied(missing)
      const p = c.project && get("project", c.project.id)
      const role = p && projectRole(c.me, p.id)
      if ((scope === "workspace" || scope === "quest" || c.project) && (!p || !role || p.archived || c.project?.archived)) return denied(missing)
      if (audience === "projectOwner" && role !== "owner" && !c.me.owner
        && (p || scope !== "global" || !all("project").some(o => !o.archived && projectRole(c.me, o.id) === "owner"))) return denied(missing)
      if (scope === "quest") {
        const q = c.quest && get("quest", c.quest.id) as Kept | undefined
        if (!p || !q || q.project !== p.id || (target !== undefined && target !== q.id)) return denied(missing)
        if (key === "quest.deadline") {
          const session = live(c.me.session)
          if (!session?.owner || session.trying || session.id !== user.id || decisionActor(p.id, user.id)?.role !== "global"
            || c.quest?.project !== p.id || c.quest.id !== q.id) return denied(missing)
          const rev = q.deadlineRev ?? 0
          if (!Number.isSafeInteger(rev) || rev < 0 || (c.quest.deadlineRev ?? 0) !== rev) return denied("The deadline changed. Review it again.", true)
          const current = q.deadline ? { at: q.deadline.at, zone: q.deadline.zone } : null
          return { current, effective: current, evidence: [description, `Deadline revision ${rev}.`], freshness: "fresh", at: c.now }
        }
        const reason = questGate(key, q, p, c, key === "quest.retryPreview" ? "again" : move)
        if (reason === stale || reason === missing) return denied(reason)
        const current = q.state === "judging" ? "Angel review" : q.state
        return { current, effective: reason ? "unavailable" : read ? "view" : preview ? "preview" : "review in Ichor",
          evidence: [reason ?? description], freshness: "fresh", at: c.now }
      }
      if (key.startsWith("brainstorm.") && target) {
        const draft = privateTable<PlanDraft & { ownerContext: boolean }>("planning").get(target)
        if (!draft || draft.by !== user.id || draft.ownerContext !== c.me.owner || (!c.me.owner && draft.projects.length !== 1)
          || (p && !draft.projects.includes(p.id)) || !draft.projects.every(project =>
            projectRole(c.me, project) && !get("project", project)?.archived)) return denied(missing)
        const reply = draft.turns.at(-1)?.reply
        const current = draft.quests ? "started" : draft.starting ? "launch pending" : draft.busy ? "processing"
          : draft.error ? "interrupted" : reply?.phase ?? "draft"
        if (key === "brainstorm.reviewed") {
          const session = live(c.me.session)
          if (!session || session.trying || session.id !== user.id || session.owner !== c.me.owner
            || draft.id !== target || !draft.projects.length || new Set(draft.projects).size !== draft.projects.length
            || !Number.isSafeInteger(draft.version) || draft.version < 0) return denied(missing)
          let ready = !draft.quests && !draft.starting && !planLaunched(target)
          try { reviewed(draft) } catch { ready = false }
          return { current: ready && draft.reviewedTurn === draft.turns.length - 1 ? "acknowledged" : current,
            effective: ready ? "review in Ichor" : "unavailable", evidence: [description], freshness: "fresh", at: c.now }
        }
        const available = read || (!draft.quests && !draft.busy && (key === "brainstorm.start"
          ? reply?.phase === "review" && reply.briefs?.length && reply.proof?.trim()
          : !draft.starting && (key === "brainstorm.send" || (draft.error && !reply))))
        return { current, effective: available ? read ? "view" : "review in Ichor" : "unavailable",
          evidence: [description], freshness: "fresh", at: c.now }
      }
      if (key.startsWith("leader.") && target) {
        const leader = get("leader", target)
        if (!leader || !p || leader.project !== p.id) return denied(missing)
        if (!c.me.owner) allow(c.me, "leader", { id: leader.id })
        const available = key === "leader.restore" ? !!leader.archived : !leader.archived
        return { current: leader.archived ? "archived" : "active", effective: available ? "review in Ichor" : "unavailable",
          evidence: [description], freshness: "fresh", at: c.now }
      }
      if (key === "note.retry") {
        const note = target && get("message", target)
        if (!note || !p || note.project !== p.id || !mayRetryNote(c.me, note)) return denied(missing)
        const retry = note.note === "open" && note.state === "failed" && !p.reading?.includes(note.id)
        return { current: retry ? "failed" : "not waiting for retry", effective: retry ? "review in Ichor" : "unavailable",
          evidence: ["The retry must match the current attempt number."], freshness: "fresh", at: c.now }
      }
      if (target !== undefined && target !== p?.id) return denied(missing)
      return { evidence: [description], freshness: "unknown", unknown: read
        ? "Open this view for its current contents." : "The current form and its unsent edits are only available in Ichor." }
    } catch { return denied(missing) }
  }
  function validate(c: Context, change: Change): Validation {
    const fail = (reason: string): Validation => ({ ok: false, reason })
    const state = inspect(c, change.target)
    // Explain stale or invalid form data without ever authorizing these protected steps.
    if (change.id === id && state.freshness === "fresh" && (key === "brainstorm.reviewed" || key === "quest.deadline")) {
      const value = change.value
      if (key === "brainstorm.reviewed" && change.target && state.effective === "review in Ichor") {
        const draft = privateTable<PlanDraft>("planning").get(change.target)
        if (!value || typeof value !== "object" || !("version" in value) || value.version !== draft?.version)
          return fail("This draft changed. Reopen it to review the latest version.")
      }
      if (key === "quest.deadline") {
        if (!value || typeof value !== "object" || !("expectedRev" in value) || value.expectedRev !== (c.quest?.deadlineRev ?? 0))
          return fail("The deadline changed. Review it again.")
        if (!("deadline" in value)) return fail("Choose a deadline or clear it.")
        if (value.deadline !== null) {
          const checked = validateDeadline(value.deadline, c.now)
          if (typeof checked === "string") return fail(checked)
        }
      }
    }
    if (!preview || change.id !== id) return fail(read ? "This view is read-only." : protectedStep)
    if (state.effective !== "preview") return fail(state.unknown ?? state.evidence[0] ?? unavailable)
    if (c.snapshot.planFirst === true || c.audience !== "private") return fail("This conversation is read-only for quest changes.")
    if (move === "model") {
      const p = c.project && get("project", c.project.id), wants = c.quest && get("quest", c.quest.id)?.wants
      const chosen = p && wants && allowedModel(p, wants.tier, change.value)
      if (!chosen || !wants) return fail("Choose an allowed model.")
      try { if (wants.tier === "judge") checkAngelModels([chosen]) }
      catch { return fail("Choose an available Angel model.") }
    } else if (change.value !== true) return fail("Select this action without additional instructions.")
    return { ok: true }
  }
  return {
    id, title, description, scope, audience, sources, consequences,
    aliases: [key.replaceAll(".", " ")], choices: preview && move !== "model" ? [{ label: title, value: true }] : [],
    link: link ?? (scope === "quest" ? "#w/:workspace/quest/:quest" : scope === "workspace" ? "#w/:workspace/chat" : "#"),
    risk: read ? "read" : preview ? "consequential" : "protected",
    reversibility: move === "pause" || move === "resume" || key === "quest.watch" ? "manual" : "none", policyEligible: false,
    adapter: {
      intent: read ? { kind: "inspect" } : preview && move ? { kind: "move", what: move } : { kind: "protected-ui" },
      inspect, validate,
      simulate(c, change) {
        const before = inspect(c, change.target), result = validate(c, change)
        const next = move === "pause" ? "paused" : move === "resume" ? get("quest", c.quest?.id ?? "")?.before ?? "working" : undefined
        const after: Observation = !result.ok ? before : next
          ? { ...before, current: next === "judging" ? "Angel review" : next, effective: "unavailable", evidence: consequences }
          : { evidence: consequences, freshness: "unknown", unknown: "The engine determines the resulting work and timing." }
        return { id, target: change.target, before, after, consequences, conflicts: result.ok ? [] : [result.reason], eligible: false }
      },
    },
  }
}

const quest = (key: string, title: string, description: string) => action({ key, title, description, scope: "quest", audience: "owner" })
const nav = (key: string, title: string, description: string, link: string, scope: Scope = "workspace", audience: Audience = "member") =>
  action({ key, title, description, link, scope, audience, read: true })
const plan = (verb: string, title: string, description: string, read = false) => action({
  key: "brainstorm." + verb, title, description, read, scope: "personal", audience: "member",
  sources: [order("brainstorm", verb), ...(verb === "send" ? [order("brainstorm")] : [])], link: "#w/{project}/chat",
})
const chat = "#w/:workspace/chat", board = "#w/:workspace/board", detail = "#w/:workspace/quest/:quest"
const retryPreview = "quest.retryPreview"
export const entries: Entry[] = [
  ...(Object.keys(moves) as ActionWhat[]).map(move => action({
    key: "quest." + move, move, title: moves[move][0], description: moves[move][1], scope: "quest", audience: MOVES[move],
    sources: [{ kind: "move", what: move }, ...(move === "say" ? [order("quest")] : [])],
  })),
  action({
    key: retryPreview, title: "Preview Try again", scope: "quest", audience: "member", read: true,
    description: "Review what the quest will keep and recheck. Opening this preview does not restart work.",
    sources: [order(retryPreview), control("quest.retry.reload"), control("quest.retry.expand")],
  }),
  action({ key: "quest.watch", title: "Watch or unwatch a quest", scope: "quest", audience: "member",
    description: "Watch a quest to receive milestone alerts, even when someone else requested it. Alerts stop when you unwatch or lose access.",
    sources: [order("quest.watch")] }),
  action({ key: "quest.deadline", title: "Set or clear a quest deadline", scope: "quest", audience: "owner",
    description: "Only the global owner can save a future minute and time zone or clear the deadline at its current revision. This does not reschedule work.",
    link: "#w/{project}/quest/{quest}", sources: [order("quest.deadline")] }),
  quest("quest.reject", "Reject quest", "Confirm rejection of an unpushed wish and close its open questions."),
  quest("quest.help", "Answer recovery question", "Reply to the exact current wake and question before resuming work."),
  quest("quest.help.retry", "Retry without a reply", "Restart the stuck quest only while this recovery question is current."),
  quest("quest.back.broken", "Roll back a broken release", "Request rollback of all broken quests sharing this version."),
  quest("quest.back.cancel", "Cancel take-back", "Leave the release in place and dismiss the safety check."),
  quest("quest.back.confirm", "Confirm take-back", "Recheck the reviewed impact before removing this version."),
  quest("quest.back.quest", "Separate bundled changes", "Request a new quest when a shared release cannot be removed safely."),
  quest("quest.back.repair", "Bring back with repairs", "Supply repair instructions before reintroducing removed work."),
  quest("chat.quest", "Chat about this quest", "Send a direct message about the selected quest to its God."),
  action({ key: "answer", title: "Answer a question", description: "Submit all parts of one current open request to the waiting agent.",
    scope: "quest", audience: "projectOwner", sources: [order("answer")] }),
  action({ key: "say", title: "Send a wish", description: "Post text, files, replies or citations to the workspace God. This can start work immediately.",
    scope: "workspace", audience: "member", sources: [order("say")] }),
  action({ key: "older", title: "Load older messages", description: "Read earlier visible messages in this conversation.",
    scope: "workspace", audience: "member", sources: [order("older")], read: true }),
  action({ key: "quests.older", title: "Load older quests", description: "Load earlier finished quests and their tasks on demand.",
    scope: "workspace", audience: "member", sources: [order("quests.older")], read: true }),
  action({ key: "search", title: "Search Ichor", description: "Find visible messages, quests and notes by text. Filter quests by requester, state, local dates or screenshots. Remove filters, reset the query or switch between filters and literal words.",
    scope: "global", audience: "all", read: true,
    sources: [order("search"), control("search.requester"), control("search.state"), control("search.dates"), control("search.screenshots"),
      control("search.literal"), control("search.filters"), control("search.remove"), control("search.reset")] }),
  nav("search.decision", "Open a decision result", "Open the visible task, quest or conversation linked to a decision in search.", "#", "global", "all"),
  nav("search.source", "Open a decision’s source conversation", "Follow a decision search result to its original conversation when that link is still available.", "#", "global", "all"),
  action({ key: "note.retry", title: "Retry failed note", description: "Retry a failed direct message in place, preserving its author and completed work.",
    scope: "workspace", audience: "projectOwner", sources: [order("note.retry")] }),
  action({ key: "tavern", title: "Post a History note", description: "Share a note of up to 2,000 characters in this workspace.",
    scope: "workspace", audience: "member", sources: [order("tavern")], link: "#w/:workspace/history/notes" }),
  ...(["name", "field", "avatar", "archive", "restore"] as const).map((field, i) => action({
    key: "leader." + field, title: ["Rename Leader", "Change Leader specialty", "Choose Leader face", "Archive Leader", "Restore Leader"][i]!,
    description: ["Edit the displayed name.", "Set the field used to group this Leader.", "Choose a supported avatar.", "Remove from active Leaders.", "Return to active Leaders."][i]!,
    scope: "workspace", audience: i >= 3 ? "owner" : "member", link: "#w/:workspace/leaders",
    sources: [order("leader", field), ...(i === 0 ? [order("leader")] : [])],
  })),
  action({ key: "brainstorm.resume", title: "Continue your plan", scope: "personal", audience: "member", read: true,
    description: "Open your unfinished plans from All Gods, the Gods menu or a participating chat. Saved plans also shows started work. Only Start launches quests.",
    sources: [order("brainstorm", "resume"), control("plan.resume")], link: "#" }),
  action({ key: "brainstorm.template", title: "Use a quest as a template", scope: "personal", audience: "member",
    description: "Copy an eligible delivered quest’s shared brief and checks into a private Plan first draft. Opening it never starts work.",
    sources: [order("brainstorm", "template"), control("plan.template")], link: "#w/{project}/quest/{quest}" }),
  plan("list", "Saved plans", "List only your private drafts in workspaces you can still access.", true),
  plan("get", "Resume saved wish", "Refresh your draft and review current delivery progress.", true),
  plan("send", "Plan first", "Brainstorm privately or update a plan. Even a reply saying start cannot launch work."),
  plan("retry", "Retry planning", "Retry an interrupted private turn without starting a quest."),
  plan("reviewed", "Acknowledge a plan review", "Record the author’s viewed revision privately for the next comparison. Retry saving review in Plan first. Only Start launches quests."),
  plan("start", "Start reviewed plan", "Only the author can launch reviewed briefs after scope, version and evidence checks."),
  action({ key: "news", title: "Got it", description: "Dismiss updates through the newest displayed delivery.", scope: "personal", audience: "member", sources: [order("news")] }),
  nav("nav.home", "All Gods", "Choose an accessible workspace.", "#", "global", "all"),
  nav("nav.menu", "Open menu", "Show the pages available to this account.", "#menu", "global", "all"),
  nav("nav.workspace", "Open workspace", "Open the selected God’s default conversation.", "#w/:workspace"),
  nav("nav.chat", "God chat", "Return to the workspace conversation.", chat),
  nav("nav.board", "Quest board", "Browse active work and priorities.", board),
  nav("nav.todo", "To-do list", "Inspect private follow-ups.", "#w/:workspace/todo", "workspace", "owner"),
  nav("nav.leaders", "Heroes", "Find Leaders by field.", "#w/:workspace/leaders"),
  nav("nav.trophies", "Trophies", "Inspect workspace achievements.", "#w/:workspace/trophies"),
  nav("nav.history", "History", "Find completed and stopped work and workspace notes.", "#w/:workspace/history"),
  nav("nav.quest", "Open quest", "Read the wish, progress, next step and delivery estimate.", detail, "quest"),
  nav("nav.agents", "Agents overview", "Filter agent activity by workspace, model, role, server and status.", "#menu/agents", "global", "owner"),
  nav("nav.agent", "Agent thread", "Inspect a specific worker conversation.", detail + "/agent/:thread", "quest", "owner"),
  nav("nav.god", "God turn", "Read the selected God thread.", "#w/:workspace/god/:turn", "workspace", "owner"),
  nav("nav.inbox", "Inbox", "Review questions and decisions within your authority.", "#inbox", "global", "projectOwner"),
  nav("inbox.entry", "Open alert", "Check whether the original request still needs an answer.", "#inbox/:entry", "global", "projectOwner"),
  nav("inbox.questions", "Filter questions", "Show pending requests for an answer.", "#inbox", "global", "projectOwner"),
  nav("inbox.decisions", "Filter decisions", "Show pending approvals and recovery decisions.", "#inbox", "global", "projectOwner"),
  nav("inbox.impact", "What this answer unblocks", "Expand the affected quests and open an accessible quest before answering.", "#inbox", "global", "projectOwner"),
  nav("inbox.more", "Show all", "Expand the remaining visible requests.", "#inbox", "global", "projectOwner"),
  nav("chat.next", "Next decision", "Jump to a request needing attention.", chat),
  nav("chat.fold", "Expand or collapse a reply", "Read the full message or return to its compact preview.", "#w/{project}/chat"),
  nav("chat.unread", "Jump to first unread", "Tap the unread count to find the first unseen entry. Jumping leaves skipped entries unread.", "#w/{project}/chat"),
  nav("chat.retryUnread", "Retry unread", "After reconnecting, retry loading earlier unread messages without losing your draft or reply target.", "#w/{project}/chat"),
  nav("chat.latest", "Latest messages", "Choose “To the end” to acknowledge the remaining backlog and follow live replies.", chat),
  nav("chat.replyTarget", "Original message", "Follow a reply to its visible source.", chat),
  nav("chat.citation", "Open citation", "Inspect the referenced message or quest evidence.", chat),
  nav("plan.sources", "Sources", "Check supplied references in your private plan.", chat, "personal"),
  nav("plan.reasoning", "Read Plan first reasoning", "Expand Reasoning in a private Plan first research reply to read the explanation behind the choices.", "#w/{project}/chat", "personal"),
  nav("plan.review", "Review proposed quests", "Inspect each brief, prerequisite and required proof before Start.", chat, "personal"),
  nav("plan.history", "Earlier plan reviews", "Expand an earlier review in your private conversation to compare briefs and proof.", "#w/{project}/chat", "personal"),
  nav("plan.revisit", "Revisit choices", "Compare alternatives before sending a revised answer.", chat, "personal"),
  nav("quest.deliveryRecovery", "Open delivery recovery", "Open a stuck delivery from the board to review the next step.", "#w/{project}/quest/{quest}", "quest", "owner"),
  nav("schedule.runs.more", "Older cleanup runs", "Expand the next page of thread cleanup history.", "#schedules", "global", "owner"),
  nav("schedule.runs.all", "All cleanup runs", "Show all recorded thread cleanup runs.", "#schedules", "global", "owner"),
  nav("schedule.runs.fewer", "Fewer cleanup runs", "Collapse cleanup history to the latest runs.", "#schedules", "global", "owner"),
  nav("quest.details", "Quest details", "Inspect the plan, decisions and amendments.", detail, "quest"),
  nav("quest.findings", "Problems found", "Inspect open and resolved Angel findings.", detail, "quest"),
  nav("quest.changes", "Changes", "Compare the quest with its base.", detail + "/changes/quest", "quest", "owner"),
  nav("quest.diff.task", "Task changes", "Narrow a diff to one task.", detail + "/changes/quest", "quest", "owner"),
  nav("quest.diff.commit", "Commit changes", "Inspect a single revision.", detail + "/changes/quest", "quest", "owner"),
  nav("quest.agents", "Agents", "Inspect runs for this quest.", detail + "/agents", "quest", "owner"),
  nav("quest.proof", "Proof", "Read command results and independent Angel evidence.", detail + "/proof", "quest", "owner"),
  nav("quest.shots", "Compare pictures", "Switch between before and after evidence.", detail + "/proof", "quest", "owner"),
  nav("quest.release", "Review delivery", "Check the proposed release and its destination before approval.", detail, "quest"),
  nav("quest.try", "Try live version", "Follow the available delivery link.", detail, "quest"),
]

const ui = (id: string, reason: string): Exclusion => ({ source: control(id), kind: "protected-ui", reason })
export const exclusions: Exclusion[] = [
  { source: order("typing"), kind: "internal", reason: "Transient presence reflects real composer activity." },
  { source: order("feast"), kind: "internal", reason: "The effects renderer acknowledges deliveries already celebrated on screen." },
  ui("quest.releaseGoal", "Choose the release metric on the open quest. An attached goal cannot be replaced there."),
  ui("quest.retry.confirm", "Only the viewer can confirm Try again against the exact quest and task state shown in the open preview."),
  ui("quest.retry.cancel", "Cancel dismisses the active retry request on this device without restarting work."),
  ui("quest.deadline.edit", "Only the owner’s active editor holds the unsaved local time and zone."),
  ui("quest.deadline.cancel", "Discarding an unsaved deadline requires the owner at the open editor."),
  ui("quest.deadline.latest", "The owner compares the latest saved revision with the local draft before retrying."),
  ui("quest.approveMissingVerdict", "Only a direct owner answer to the current recovery question can invoke the three-attempt Flash exception with verified proof."),
  ui("quest.delete", "Permanent removal requires the owner’s explicit targeted request and dependency checks."),
  ui("quest.rejectDelete", "Reject and delete needs an explicit owner choice on the current question."),
  ui("answer.secret", "Sensitive replies must stay inside the protected question form."),
  ui("answer.correct", "Correcting an earlier reply requires its exact original request and revision."),
  ui("answer.recommended", "A suggestion is only a draft until the person chooses it."),
  ui("answer.choose", "Choose an option on the open question. A single choice can send the answer immediately."),
  ui("answer.inspect", "Inspect opens an option’s picture on this device without submitting an answer."),
  ui("output.view", "Preview and Source switch views for the open reply or report on this device."),
  ui("output.expand", "Expand opens a larger view of the selected output on this device."),
  ui("output.copy", "Copy source writes the selected output to this device’s clipboard."),
  ui("chat.reply", "Select the visible message on the active composer before sending."),
  ui("chat.cite", "Select authorized source material for this outgoing draft."),
  ui("chat.copy", "Clipboard access belongs to the current device."),
  ui("chat.outbox.edit", "Only the sender’s local outbox has the unsent text."),
  ui("chat.outbox.delete", "Discarding an unsent message requires its sender on this device."),
  ui("plan.grand", "The global owner selects participating workspaces in Grand God."),
  ui("plan.choice", "Picking an alternative edits the author’s private reply."),
  ui("plan.useFresh", "Only the person reviewing the recovered template on this device can replace it with a fresh copy."),
  ui("plan.save", "Save for later closes the planner while retaining unsent device input."),
  ui("plan.retryStart", "Resume only the author’s interrupted launch with the original quest IDs."),
  ui("plan.attach", "The owner picks private files directly on the planning device."),
  ui("attachment.add", "The file picker needs a local selection."),
  ui("attachment.remove", "Only the active draft owns its pending attachments."),
  ui("attachment.retry", "Resuming an upload requires the device holding the file and transfer ID."),
  ui("attachment.share", "The installed share target needs the user to select a destination."),
  ui("attachment.mark", "Drawing on a screenshot requires the local image editor."),
  ui("attachment.undo", "Only the editor has the pending mark history."),
  ui("attachment.save", "Confirm the marked copy before attaching it to the draft."),
  ui("attachment.download", "Saving a file requires authorized media access and a device destination."),
  ui("attachment.play", "Playback uses the authorized local media player."),
  ui("voice.dictate", "Microphone permission and editable text belong to the current device."),
  ui("voice.record", "A person starts recording with the device microphone."),
  ui("voice.stop", "Only the live recorder can finish the recording."),
  ui("voice.cancel", "Discarding a recording needs the originating recorder."),
]
