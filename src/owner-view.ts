/** What the pages of the owner get of a document: no link of an agent's thread, no list of agents, and no name of the program that runs them. */
import { secretQuestion } from "./ask-risk.ts"
import type { Docs, Kind, Run } from "./types.ts"

const LEGACY_ENGINE_RE = /t3\s*code|t3\.codes|t3(?:code)?:\/\/|\bthread\b|messages are gone|did not take the message:|did not answer for three minutes|did not take the question for three minutes|did not answer\.|open the thread|permission approval|waiting on (?:\d+|a) question|server [\w.-]+ is gone/i

/** Rewrites legacy engine-written mentions or links of T3 Code and raw provider failure wording in stored documents without touching a person's words. */
export function scrubEngineText(text: string): string {
  if (!text || !LEGACY_ENGINE_RE.test(text)) return text
  return text
    .replace(/https?:\/\/[^\s)>"']*t3\.codes[^\s)>"']*/gi, "")
    .replace(/\bt3(?:code)?:\/\/[^\s)>"']*/gi, "")
    .replace(/\bT3 Code on ([\w.-]+) started nothing:/gi, "The server $1 started nothing:")
    .replace(/\bT3 Code on ([\w.-]+) did not take the message:[^\r\n]*/gi, "The server $1 did not take the message.")
    .replace(/\bThe server ([\w.-]+) did not take the message:[^\r\n]*/gi, "The server $1 did not take the message.")
    .replace(/\bT3 Code on ([\w.-]+) does not list its threads\./gi, "The server $1 does not list its agents.")
    .replace(/\bThe thread is gone from T3 Code\./gi, "The agent is gone.")
    .replace(/\bThe agent's messages are gone from its server\./gi, "The agent is gone.")
    .replace(/\bthe follow-up thread is gone\b\.?/gi, "The agent is gone.")
    .replace(/\bThread\s+[\w-]+\s+is\s+waiting\s+on\s+a\s+permission(?:\s+approval)?\.\s*(?:Answer\s+it\s+in\s+T3\s+Code\.?)?/gi, "The agent waits for a permission that Ichor cannot give. Try again in Ichor.")
    .replace(/\bThread\s+[\w-]+\s+is\s+waiting\s+on\s+(\d+)\s+questions?\.\s*(?:Answer\s+(?:them|it)\s+in\s+T3\s+Code\.?)?/gi, (_m, n: string) =>
      Number(n) > 1
        ? `The agent waits on ${n} questions that Ichor cannot read. Try again in Ichor.`
        : "The agent waits for an answer that Ichor cannot read. Try again in Ichor.")
    .replace(/\b(?:The\s+)?thread\s+(?:[\w-]+\s+)?(?:is\s+)?(?:no longer available|was not found)\b\.?/gi, "The agent is gone.")
    .replace(/\b(?:The\s+)?thread\s+(?:[\w-]+\s+)?is\s+gone\b\.?/gi, "The agent is gone.")
    .replace(/\bThe thread waits for an answer to a question\./gi, "The agent waits for an answer to a question.")
    .replace(/\bOpen the thread (?:in T3 Code )?to give it\./gi, "Try again in Ichor.")
    .replace(/\bOpen the thread in T3 Code\b/gi, "Open the agent")
    .replace(/\boutside T3 Code's worktree folder\b/gi, "outside the worktree folder")
    .replace(/\band T3 Code takes at most\b/gi, "and an agent takes at most")
    .replace(/\b(?:(The\s+)?[Ss]erver\s+)?([\w.-]+)\s+did not answer for three minutes\./g, (_m, prefix: string | undefined, name: string) =>
      prefix ? `The server ${name} did not answer for three minutes.`
        : name.toLowerCase() === "server" ? "The server did not answer for three minutes."
          : `The server ${name} did not answer for three minutes.`)
    .replace(/\b(?:(The\s+)?[Ss]erver\s+)?([\w.-]+)\s+did not take the question for three minutes\./g, (_m, prefix: string | undefined, name: string) =>
      prefix ? `The server ${name} did not take the question for three minutes.`
        : name.toLowerCase() === "server" ? "The server did not take the question for three minutes."
          : `The server ${name} did not take the question for three minutes.`)
    .replace(/\bServer ([\w.-]+) did not answer\./g, "The server $1 did not answer.")
    .replace(/\bServer ([\w.-]+) is gone\./g, "The server $1 is gone.")
    .replace(/\bT3 Code's\b/gi, "the server's")
    .replace(/\b(?:in|from|on|of)\s+T3 Code\b/gi, "on the server")
    .replace(/\bT3 Code\b/gi, "the server")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+\./g, ".")
    .trim()
}

const INTERNAL_PROVENANCE_KEYS = ["ownerAction", "repeat", "answerRevision", "correction", "repeatEligible"] as const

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

/** Only the signed-in account gets its own Inbox preferences. Shared feeds have no viewer. */
function personalView(user: Docs["user"], viewer?: string): Docs["user"] {
  if (user.id === viewer || user.inboxPriority === undefined) return user
  const { inboxPriority, ...rest } = user
  return rest
}

/** Strips internal owner-action and repeat metadata for bearer API responses without stripping Run.link or agents. */
export function forOwnerApi<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "user") return personalView(doc as Docs["user"]) as Docs[K]
  if (kind === "message") return stripInternalProvenance(doc as Docs["message"]) as Docs[K]
  if (kind === "quest") {
    const q = doc as Docs["quest"]
    if (!q.questions?.length) return doc
    let changed = false
    const questions = q.questions.map(item => {
      const cleaned = stripInternalProvenance(item)
      if (cleaned !== item) changed = true
      return cleaned
    })
    return (changed ? { ...q, questions } : doc) as Docs[K]
  }
  return doc
}

function stripRun(r?: Run): Run | undefined {
  if (!r) return undefined
  const { link: _, ...rest } = r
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
      const q = doc as Docs["quest"]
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
          const stripped = stripInternalProvenance(rec)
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
      const stripped = stripInternalProvenance(m)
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
