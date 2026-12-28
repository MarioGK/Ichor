/** What the pages of the owner get of a document: no link of an agent's thread, no list of agents, and no name of the program that runs them. */
import { ownerDecisionView } from "./quest-decision-view.ts"
import { conversationAnswerOf } from "./conversation-answer.ts"
import { godChoices } from "./quick-answer.ts"
import { secretQuestion } from "./ask-risk.ts"
import type { Docs, Kind, Run } from "./types.ts"
import { scrubEngineText } from "./engine-text.ts"
import { verifiedAnswerAttribution } from "./owner-action.ts"

export { scrubEngineText } from "./engine-text.ts"

const INTERNAL_PROVENANCE_KEYS = ["posting", "inferredSender", "conversationAnswer", "ownerAction", "answerActions", "answerAttribution", "repeat", "answerRevision", "correction", "repeatEligible", "repeatDispatchRevision", "routineLaunch"] as const

/** Strips internal owner-action and repeat metadata from a question or message. */
export function stripInternalProvenance<T extends object>(item: T): T {
  const rec = item as Record<string, unknown>
  let has = false
  for (const k of INTERNAL_PROVENANCE_KEYS) {
    if (k in rec) { has = true; break }
  }
  if (!has) return item
  const out = { ...rec }
  for (const k of INTERNAL_PROVENANCE_KEYS) delete out[k]
  return out as T
}

function ownerMessage(m: Docs["message"]) {
  let stripped = stripInternalProvenance(m)
  if (m.options !== undefined || m.multi !== undefined) {
    const { options, multi, answers, ...rest } = stripped
    stripped = { ...rest, ...godChoices(m.text, m, m.from === "god" && !!m.asks && !m.question && !m.notice) }
  }
  const conversationAnswer = conversationAnswerOf(m)
  return conversationAnswer ? { ...stripped, conversationAnswer } : stripped
}
export function hasPersonalFields(user: Docs["user"]) {
  return user.inboxSnoozes !== undefined || user.inboxPriority !== undefined || user.godCaptionStyle !== undefined
}

/** Only the signed-in account gets its own preferences. Shared feeds have no viewer. */
function personalView(user: Docs["user"], viewer?: string): Docs["user"] {
  if (!hasPersonalFields(user)) return user
  // Even the account itself must go through the live eligibility check in shared.ts.
  const { inboxSnoozes, ...preferences } = user
  if (user.id === viewer) return preferences
  const { inboxPriority, godCaptionStyle, ...rest } = preferences
  return rest
}

/** Strips internal owner-action and repeat metadata for bearer API responses without stripping Run.link or agents. */
export function forOwnerApi<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "user") return personalView(doc as Docs["user"]) as Docs[K]
  if (kind === "message") return ownerMessage(doc as Docs["message"]) as Docs[K]
  if (kind === "quest") {
    const q = ownerDecisionView(stripInternalProvenance(doc as Docs["quest"]))
    if (!q.questions?.length) return q as Docs[K]
    let changed = false
    const questions = q.questions.map(item => {
      const cleaned = stripInternalProvenance(item)
      if (cleaned !== item) changed = true
      return cleaned
    })
    return (changed ? { ...q, questions } : q) as Docs[K]
  }
  return doc
}

function stripRun(r?: Run): Run | undefined {
  if (!r) return undefined
  const { link: _, told: _t, ...rest } = r
  return rest as Run
}

/**
 * Browser border for the owner: strips Run.link (including Project.leaving), cleanup.left[].link, Quest.agents,
 * Project.turns and Project.godTurns, and scrubs legacy engine-written mentions of T3 Code without mutating stored
 * documents or a person's words. Server documents stay untouched so server settings keep their T3 Code diagnostics.
 */
export function forOwner<K extends Kind>(kind: K, doc: Docs[K], viewer?: string): Docs[K] {
  if (kind === "user") return personalView(doc as Docs["user"], viewer) as Docs[K]
  switch (kind) {
    case "project": {
      const p = doc as Docs["project"]
      if (!p.god && !p.memberGod && !p.turns && !p.godTurns && !p.leaving) return doc
      const { turns: _t, godTurns: _gt, ...rest } = p
      const leaving = p.leaving ? p.leaving.map(run => stripRun(run)!) : undefined
      return {
        ...rest,
        ...(p.god && { god: stripRun(p.god) }),
        ...(p.memberGod && { memberGod: stripRun(p.memberGod) }),
        ...(leaving && { leaving }),
      } as Docs[K]
    }
    case "quest": {
      const q = ownerDecisionView(stripInternalProvenance(doc as Docs["quest"]))
      const { agents: _, ...rest } = q
      const out: Docs["quest"] = { ...rest }
      if (q.leader) out.leader = stripRun(q.leader)
      if (q.judge) out.judge = stripRun(q.judge)
      if (q.short) out.short = q.short.by ? { ...q.short, by: stripRun(q.short.by) } : q.short
      if (q.why) out.why = scrubEngineText(q.why)
      if (q.replanned) out.replanned = scrubEngineText(q.replanned)
      if (q.help?.blocked?.why) {
        const cleaned = scrubEngineText(q.help.blocked.why)
        if (cleaned !== q.help.blocked.why) out.help = { ...q.help, blocked: { ...q.help.blocked, why: cleaned } }
      }
      if (q.events) {
        let evChanged = false
        const evs = q.events.map(e => {
          if (!e.why) return e
          const cleaned = scrubEngineText(e.why)
          if (cleaned === e.why) return e
          evChanged = true
          return { ...e, why: cleaned }
        })
        if (evChanged) out.events = evs
      }
      if (q.questions?.length) {
        let qChanged = false
        const qs = q.questions.map(item => {
          const rec = item as typeof item & { settleRun?: unknown }
          const verified = item.state === "answered" && typeof item.answer === "string"
            ? verifiedAnswerAttribution(q, item) : []
          const clean = stripInternalProvenance(rec)
          const stripped = verified.length ? {
            ...clean,
            answerAttribution: verified.map(({ name, role, action, at }) => ({ name, role, action, at })),
          } : clean
          const hasInternal = stripped !== rec || "settleRun" in rec
          const why = item.why ? scrubEngineText(item.why) : item.why
          const restricted = item.kind === "asked" && secretQuestion(item)
          let partsChanged = false
          const cleanParts = (item.kind === "unread" || item.kind === "approval")
            ? item.parts.map(part => {
                const text = scrubEngineText(part.text)
                if (text === part.text) return part
                partsChanged = true
                return { ...part, text }
              })
            : item.parts
          if (!restricted && !hasInternal && why === item.why && !partsChanged) return item
          qChanged = true
          const { settleRun: _, ...qRest } = stripped
          if (restricted) return { ...qRest, why, secret: true, parts: item.parts.map(part => ({ ...part, choices: [] })) }
          return { ...qRest, why, parts: cleanParts }
        })
        if (qChanged) out.questions = qs
      }
      if (q.cleanup) {
        out.cleanup = {
          ...q.cleanup,
          left: q.cleanup.left.map(item => {
            const why = scrubEngineText(item.why)
            if (item.kind === "thread") {
              const { link: _, ...tRest } = item
              return { ...tRest, why }
            }
            return why === item.why ? item : { ...item, why }
          }),
        }
      }
      return out as Docs[K]
    }
    case "task": {
      const t = doc as Docs["task"] & { parked?: { thread: string; branch?: string; from?: string; why?: string; said?: string } }
      if (!t.run && !t.check && !t.why && !t.tried?.length && !t.parked?.why) return doc
      const out = { ...t }
      if (t.run) out.run = stripRun(t.run)
      if (t.check) out.check = stripRun(t.check)
      if (t.why) out.why = scrubEngineText(t.why)
      if (t.tried?.length) out.tried = t.tried.map(scrubEngineText)
      if (t.parked?.why) out.parked = { ...t.parked, why: scrubEngineText(t.parked.why) }
      return out as Docs[K]
    }
    case "routine": {
      const r = doc as Docs["routine"]
      if (!r.run && !r.why) return doc
      return {
        ...r,
        ...(r.run && { run: stripRun(r.run) }),
        ...(r.why && { why: scrubEngineText(r.why) }),
      } as Docs[K]
    }
    case "message": {
      const m = doc as Docs["message"]
      const stripped = ownerMessage(m)
      const text = m.from === "god" ? scrubEngineText(m.text) : m.text
      const becameWhy = m.became?.why ? scrubEngineText(m.became.why) : m.became?.why
      if (stripped === m && text === m.text && becameWhy === m.became?.why) return doc
      return {
        ...stripped,
        text,
        ...(m.became && becameWhy !== m.became.why && { became: { ...m.became, why: becameWhy } }),
      } as Docs[K]
    }
    default:
      return doc
  }
}
