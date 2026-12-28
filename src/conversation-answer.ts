import { projectRole } from "./access.ts"
import { live, type Me } from "./auth.ts"
import { ownerOnlyMessage } from "./member-privacy.ts"
import { settlesAsk } from "./needs.ts"
import { conversationOwner } from "./owner-action.ts"
import { snippet } from "./reply.ts"
import { looksSecret } from "./secret.ts"
import { all, get, listen } from "./store.ts"
import type { Message } from "./types.ts"

type Identity = NonNullable<Message["conversationAnswer"]>

function displayName(raw: string, role: Identity["role"]) {
  const cleaned = raw.replace(/\p{Cf}/gu, "")
  const name = snippet(cleaned, 80)
  if (name && !cleaned.includes("@") && !looksSecret(cleaned) && !looksSecret(name)) return name
  return role === "member" ? "Member" : "Owner"
}

function question(m: Message) {
  return m.from === "god" && m.asks === true && !m.question && !m.about && !m.suggest && !m.other &&
    !m.questChat && !m.notice && !m.todos && !ownerOnlyMessage(m)
}

// No awaits between this check and wish's idempotent write. Shared answers keep
// their existing settlement record. A personal reply settles by author and time.
export function acceptConversationReply(me: Me, ask: Message, projectAnswerTo: string | undefined) {
  if (!question(ask)) return projectAnswerTo ? { projectAnswerTo } : undefined
  const actor = live(me.session)
  const p = get("project", ask.project)
  const access = actor && projectRole(actor, ask.project)
  const user = actor && get("user", actor.id)
  if (get("message", ask.id) !== ask || !actor || actor.trying || me.trying || actor.id !== me.id || actor.owner !== me.owner ||
      !access || !user || get("project", actor.id) || !p || p.archived || ask.at < (p.fresh?.at(-1)?.at ?? 0) ||
      (ask.to ? ask.to !== actor.id : projectAnswerTo !== ask.id)) throw new Error("This question is unavailable.")
  if (ask.to && firstAnswer(ask) !== undefined) throw new Error("This question was already answered.")
  const role = actor.owner ? "global-owner" : access === "owner" ? "project-owner" : "member"
  const conversationAnswer: Identity = { name: displayName(user.name, role), role }
  return {
    ...(projectAnswerTo && { projectAnswerTo }),
    conversationAnswer,
    at: Math.max(Date.now(), ask.at + 1),
  }
}

function status(m: Message) {
  const response = get("message", "status-" + m.id)
  return response?.from === "god" && response.project === m.project
}

// Index the full store, independent of the page being projected. An implicit
// settlement can block a later explicit answer but can never receive credit.
function history() {
  const messages = all("message")
  const byId = new Map(messages.map(m => [m.id, m]))
  const explicit = new Map<string, Message[]>()
  const implicit = new Map<string, Message[]>()
  const claims = new Set<string>(), conflicts = new Set<string>()
  for (const m of messages.sort((a, b) => a.at - b.at)) {
    if (m.from !== "you" || m.habit || m.wake || m.todo || m.back || m.notice ||
        (m.by && get("project", m.by)) || (!m.projectAnswerTo && status(m))) continue
    const ref = m.projectAnswerTo ?? m.re?.message
    const target = ref ? byId.get(ref) : undefined
    if (target && target.project !== m.project) continue
    const direct = target?.from === "god" && target.asks === true
    if (direct && (m.projectAnswerTo || m.conversationAnswer)) {
      if (claims.has(target.id)) conflicts.add(target.id)
      claims.add(target.id)
    }
    if (m.projectAnswerTo && !direct) continue
    const owner = !m.by || m.by === "owner" || get("user", m.by)?.role === "owner"
    if (direct && (target.to ? m.by !== target.to : !m.projectAnswerTo && !owner)) continue
    if (!direct && m.re?.project && m.re.project !== m.project) continue
    const index = direct ? explicit : implicit
    const key = direct ? target.id : JSON.stringify([m.project, owner ? null : m.by])
    const rows = index.get(key) ?? []
    rows.push(m)
    index.set(key, rows)
  }
  return { byId, explicit, implicit, conflicts }
}

let cached: ReturnType<typeof history> | undefined
listen(c => {
  if (c.kind === "message" || c.kind === "user" || c.kind === "project") cached = undefined
})

function firstAnswer(ask: Message) {
  const { byId, explicit, implicit, conflicts } = cached ??= history()
  if (conflicts.has(ask.id)) return null
  const replies = explicit.get(ask.id) ?? []
  const first = replies.find(m => settlesAsk(m, ask, byId))
  const rows = implicit.get(JSON.stringify([ask.project, ask.to ?? null])) ?? []
  let lo = 0, hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid]!.at <= ask.at) lo = mid + 1
    else hi = mid
  }
  const earlier = rows[lo]
  if (earlier && (!first || earlier.at < first.at || (earlier.at === first.at && !first.conversationAnswer))) return earlier
  if (first && !first.conversationAnswer && replies.some(m => m !== first && m.at === first.at)) return null
  return first
}

/** Read only authoritative messages. Historical roles need evidence from the
 * accepted relationship, never a guess based on today's project grants. */
function acceptedPair(input: Message) {
  if (!input.re?.message || input.from !== "you") return
  const m = get("message", input.id)
  if (!m?.re?.message || m.by !== input.by || m.at !== input.at || m.project !== input.project ||
      m.re.message !== input.re.message || m.re.from !== input.re.from ||
      m.re.project !== input.re.project || m.projectAnswerTo !== input.projectAnswerTo) return
  if (m.from !== "you" || !m.by || m.re.from !== "god" || m.re.project !== m.project ||
      m.other || m.hops || m.back || m.habit || m.wake || m.todo || m.notice || m.about || m.questChat ||
      m.question || m.suggest || m.text === "(hidden)" || status(m)) return
  const ask = get("message", m.re.message)
  if (!ask || !question(ask) || ask.project !== m.project || !Number.isSafeInteger(m.at) || !Number.isSafeInteger(ask.at) ||
      ask.at > m.at || m.re.by !== ask.by || (m.re.quest && m.re.quest !== ask.quest) ||
      (ask.to ? ask.to !== m.by || m.projectAnswerTo : m.projectAnswerTo && m.projectAnswerTo !== ask.id) ||
      firstAnswer(ask) !== m) return
  return { m, ask }
}

/** An explicit historical settlement can survive a missing account or display snapshot. */
export function historicalReply(input: Message): boolean {
  const pair = acceptedPair(input)
  return !!pair && !pair.m.conversationAnswer && (pair.m.projectAnswerTo === pair.ask.id || pair.m.became?.kind === "answer")
}

export function conversationAnswerOf(input: Message): Message["conversationAnswer"] {
  const pair = acceptedPair(input)
  if (!pair) return
  const { m, ask } = pair
  if (!m.by || !m.re) return
  const snapshot = m.conversationAnswer
  if (snapshot) {
    const { name, role } = snapshot
    if (typeof name !== "string" || !name.trim() || !["global-owner", "project-owner", "member"].includes(role) ||
        (!ask.to && (!m.projectAnswerTo || role === "member")) || (m.by === "owner" && role !== "global-owner")) return
    return { name: displayName(name, role), role }
  }
  const user = get("user", m.by)
  const p = get("project", m.project)
  if (!user || !p || !m.note || m.re.text !== snippet(ask.text) ||
      p.fresh?.some(f => ask.at < f.at && f.at <= m.at)) return
  const global = conversationOwner(m) || (!m.ownerAction && m.by === "owner" && !!m.projectAnswerTo)
  if (!global && (m.ownerAction || user.role === "owner" || m.by === "owner" || (!ask.to && !m.projectAnswerTo))) return
  const role = global ? "global-owner" : ask.to ? "member" : "project-owner"
  return { name: displayName(user.name, role), role }
}
