import { projectRole } from "./access.ts"
import { live, type Me } from "./auth.ts"
import { localOutcomes } from "./conversation-target.ts"
import { chatQuest } from "./god/quest-chat.ts"
import type { InboxSnooze } from "./inbox-snooze.ts"
import { member, seen } from "./member.ts"
import { openNeeds, type Need } from "./needs.ts"
import { questionCard, uniqueQuestion } from "./question-target.ts"
import { all, get, save } from "./store.ts"
import type { User } from "./types.ts"

type Viewer = Pick<Me, "id" | "owner">
type Target = Omit<InboxSnooze, "trigger">

// Resolve against current documents, including replies outside the page's chat window.
function answerable(me: Viewer, { project, key, at }: Target, chats: Map<string, Need[]>) {
  const p = get("project", project)
  if (!p || p.archived || projectRole(me, project) !== "owner") return false
  if (key.startsWith("ask:")) {
    const ask = get("message", key.slice(4))
    if (!ask || ask.project !== project || ask.at !== at || ask.wake || !localOutcomes(ask)) return false
    if (ask.questChat && (!me.owner || !chatQuest(project, ask.questChat, me.id))) return false
    if (!me.owner && (ask.other || !member(seen(me), "message", ask))) return false
    const chat = JSON.stringify([project, ask.questChat])
    let needs = chats.get(chat)
    if (!needs) {
      const messages = all("message").filter(m => m.project === project && m.questChat === ask.questChat && !m.wake)
      needs = openNeeds({ projects: [{ ...p, projectOwner: true }], users: all("user"), quests: [], messages,
        member: me.owner ? undefined : me.id })
      chats.set(chat, needs)
    }
    return needs.some(n => n.kind === "question" && n.message === ask.id && n.key === key && n.at === at)
  }

  const [id, questionId] = key.split(":question:")
  if (!id || !questionId || key !== id + ":question:" + questionId) return false
  const q = get("quest", id)
  if (!q || q.project !== project) return false
  const item = uniqueQuestion(q, questionId)
  if (!item || item.at !== at || item.state !== "open" || item.repeat) return false
  const card = get("message", "ask-" + item.id)
  if (card && !questionCard(card, q, item)) return false
  // Project Owners see the same open prompts after the current grant check above.
  return openNeeds({ projects: [p], users: [], quests: [q], messages: [] })
    .some(n => n.question === item.id && n.key === key && n.at === at)
}

function activeRecords(me: Viewer, records: InboxSnooze[], now: number, chats = new Map<string, Need[]>()) {
  return records.filter(r => r.trigger.kind === "time" && r.trigger.until > now && answerable(me, r, chats))
}

export function personalSnoozes(me: Viewer, user: User, now = Date.now()): Pick<User, "inboxSnoozes"> {
  if (user.id !== me.id || user.inboxSnoozes === undefined) return {}
  return { inboxSnoozes: activeRecords(me, user.inboxSnoozes, now) }
}

export function setSnooze(me: Me, target: Target, trigger: InboxSnooze["trigger"] | null) {
  const actor = live(me.session), now = Date.now()
  const chats = new Map<string, Need[]>()
  if (!actor || actor.trying || me.trying || actor.id !== me.id || actor.owner !== me.owner || !answerable(actor, target, chats))
    throw new Error("This question is unavailable.")
  if (trigger !== null && (trigger?.kind !== "time" || !Number.isSafeInteger(trigger.until) ||
    trigger.until > 8_640_000_000_000_000 || trigger.until <= Date.now())) throw new Error("Choose a future time.")
  const user = get("user", actor.id)
  if (!user) throw new Error("This account is unavailable.")
  const active = activeRecords(actor, user.inboxSnoozes ?? [], now, chats)
  const matches = (r: InboxSnooze) => r.project === target.project && r.key === target.key && r.at === target.at
  const index = active.findIndex(matches)
  const inboxSnoozes = active.filter(r => !matches(r))
  if (trigger) inboxSnoozes.splice(index < 0 ? inboxSnoozes.length : index, 0, { ...target, trigger })
  if (JSON.stringify(inboxSnoozes) !== JSON.stringify(user.inboxSnoozes ?? [])) save("user", { ...user, inboxSnoozes })
}
