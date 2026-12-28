import { projectRole } from "./access.ts"
import { live, type Me } from "./auth.ts"
import { localOutcomes } from "./conversation-target.ts"
import { chatQuest } from "./god/quest-chat.ts"
import type { InboxSnooze } from "./inbox-snooze.ts"
import { questSnoozeTargets } from "./inbox-snooze-targets.ts"
import { member, seen } from "./member.ts"
import { openNeeds, type Need } from "./needs.ts"
import { questionCard, uniqueQuestion } from "./question-target.ts"
import { all, get, initialSnapshotReady, listen, save } from "./store.ts"
import type { Message, Quest, User } from "./types.ts"

type Target = Omit<InboxSnooze, "trigger">

// Resolve against current documents, including replies outside the page's chat window.
function answerable(me: Me, { project, key, at }: Target, chats: Map<string, Need[]>) {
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
    return needs.find(n => n.kind === "question" && n.message === ask.id && n.key === key && n.at === at)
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
    .find(n => n.question === item.id && n.key === key && n.at === at)
}

function linked(me: Me, need: Need, questId: string) {
  const target = get("quest", questId)
  if (!target || target.project !== need.project) return false
  const quests = all("quest").filter(q => q.project === need.project)
  // Limit expensive member projections to the request, originating notes and direct references.
  const card = need.message ?? "ask-" + need.question
  const notes = new Set(need.quest ? get("quest", need.quest)?.notes : [])
  const messages = new Set<Message>()
  for (const m of all("message")) {
    if (m.project !== need.project || m.wake || !(m.id === card || notes.has(m.id) || m.became?.replyId === card)) continue
    messages.add(m)
    for (const ref of [m.re, ...(m.cites ?? [])]) {
      const original = ref?.message && get("message", ref.message)
      if (original && original.project === m.project && !original.wake) messages.add(original)
    }
  }
  if (!questSnoozeTargets(need, quests, [...messages]).includes(target)) return false
  if (me.owner) return true
  const s = seen(me)
  const visible = quests.flatMap(q => {
    const shown = member(s, "quest", q) as Quest | undefined
    return shown?.may ? [shown] : []
  })
  const chat = [...messages].flatMap(m => {
    const shown = member(s, "message", m) as Message | undefined
    return shown ? [shown] : []
  })
  return questSnoozeTargets(need, visible, chat).some(q => q.id === questId)
}

function active(me: Me, r: InboxSnooze, now: number, chats: Map<string, Need[]>) {
  const need = answerable(me, r, chats)
  if (!need) return false
  return r.trigger.kind === "time" ? r.trigger.until > now :
    r.trigger.kind === "quest" && linked(me, need, r.trigger.questId)
}

export function personalSnoozes(me: Me, user: User, now = Date.now()): Pick<User, "inboxSnoozes"> {
  if (user.id !== me.id || user.inboxSnoozes === undefined) return {}
  if (!user.inboxSnoozes.length) return { inboxSnoozes: [] }
  const actor = live(me.session)
  if (!actor || actor.trying || me.trying || actor.id !== me.id || actor.owner !== me.owner) return { inboxSnoozes: [] }
  const chats = new Map<string, Need[]>()
  const records = get("user", actor.id)?.inboxSnoozes ?? []
  return { inboxSnoozes: records.filter(r => active(actor, r, now, chats)) }
}

// A stopped quest can be retried and access can return while every device is offline.
// Retire the stored link on the first invalidation, leaving time reminders untouched.
export function reconcileQuestSnoozes() {
  for (const user of all("user")) {
    const records = user.inboxSnoozes
    if (!records?.some(r => r.trigger.kind === "quest")) continue
    const me = { id: user.id, owner: user.role === "owner", session: "" }
    const chats = new Map<string, Need[]>()
    const inboxSnoozes = records.filter(r => r.trigger.kind !== "quest" || active(me, r, Date.now(), chats))
    if (records.length !== inboxSnoozes.length) save("user", { ...user, inboxSnoozes })
  }
}

listen(c => {
  if (!initialSnapshotReady) return
  if (c.kind === "project" || c.kind === "user" || c.kind === "quest" || c.kind === "message") reconcileQuestSnoozes()
})

export function setSnooze(me: Me, target: Target, trigger: InboxSnooze["trigger"] | null) {
  const actor = live(me.session), now = Date.now()
  const chats = new Map<string, Need[]>()
  if (!actor || actor.trying || me.trying || actor.id !== me.id || actor.owner !== me.owner)
    throw new Error("This question is unavailable.")
  const need = answerable(actor, target, chats)
  if (!need) throw new Error("This question is unavailable.")
  if (trigger?.kind === "quest") {
    if (!linked(actor, need, trigger.questId)) throw new Error("This quest is unavailable.")
  } else if (trigger !== null && (trigger?.kind !== "time" || !Number.isSafeInteger(trigger.until) ||
    trigger.until > 8_640_000_000_000_000 || trigger.until <= Date.now())) throw new Error("Choose a future time.")
  const user = get("user", actor.id)
  if (!user) throw new Error("This account is unavailable.")
  const current = (user.inboxSnoozes ?? []).filter(r => active(actor, r, now, chats))
  const matches = (r: InboxSnooze) => r.project === target.project && r.key === target.key && r.at === target.at
  const index = current.findIndex(matches)
  const inboxSnoozes = current.filter(r => !matches(r))
  if (trigger) inboxSnoozes.splice(index < 0 ? inboxSnoozes.length : index, 0, { ...target, trigger })
  if (JSON.stringify(inboxSnoozes) !== JSON.stringify(user.inboxSnoozes ?? [])) save("user", { ...user, inboxSnoozes })
}
