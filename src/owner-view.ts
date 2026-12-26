/** What the pages of the owner get of a document: no link of an agent's thread, no list of agents, and no name of the program that runs them. */
import { secretQuestion } from "./ask-risk.ts"
import type { Docs, Kind, Run } from "./types.ts"

/** Rewrites legacy engine-written mentions or links of T3 Code in stored documents without touching a person's words. */
export function scrubEngineText(text: string): string {
  if (!text || !/t3\s*code|t3\.codes|t3(?:code)?:\/\//i.test(text)) return text
  return text
    .replace(/\bT3 Code on ([\w.-]+) started nothing:/gi, "The server $1 started nothing:")
    .replace(/\bT3 Code on ([\w.-]+) did not take the message:/gi, "The server $1 did not take the message:")
    .replace(/\bT3 Code on ([\w.-]+) does not list its threads\./gi, "The server $1 does not list its agents.")
    .replace(/\bThe thread is gone from T3 Code\./gi, "The agent's messages are gone from its server.")
    .replace(/\boutside T3 Code's worktree folder\b/gi, "outside the worktree folder")
    .replace(/\band T3 Code takes at most\b/gi, "and an agent takes at most")
    .replace(/\bOpen the thread in T3 Code\b/gi, "Open the agent")
    .replace(/\bOpen the thread to give it\./gi, "Open the agent to give it.")
    .replace(/https?:\/\/[^\s)>"']*t3\.codes[^\s)>"']*/gi, "")
    .replace(/\bt3(?:code)?:\/\/[^\s)>"']*/gi, "")
    .replace(/\bT3 Code's\b/gi, "the server's")
    .replace(/\b(?:in|from|on|of)\s+T3 Code\b/gi, "on the server")
    .replace(/\bT3 Code\b/gi, "the server")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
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
export function forOwner<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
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
          const why = item.why ? scrubEngineText(item.why) : item.why
          const restricted = item.kind === "asked" && secretQuestion(item)
          if (!restricted && !("settleRun" in rec) && why === item.why) return item
          qChanged = true
          const { settleRun: _, ...qRest } = rec
          if (restricted) return { ...qRest, why, secret: true, parts: item.parts.map(part => ({ ...part, choices: [] })) }
          return why !== item.why ? { ...qRest, why } : qRest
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
      const t = doc as Docs["task"]
      if (!t.run && !t.check && !t.why && !t.tried?.length) return doc
      const out: Docs["task"] = { ...t }
      if (t.run) out.run = stripRun(t.run)
      if (t.check) out.check = stripRun(t.check)
      if (t.why) out.why = scrubEngineText(t.why)
      if (t.tried?.length) out.tried = t.tried.map(scrubEngineText)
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
      const text = m.from === "god" ? scrubEngineText(m.text) : m.text
      const becameWhy = m.became?.why ? scrubEngineText(m.became.why) : m.became?.why
      if (text === m.text && becameWhy === m.became?.why) return doc
      return {
        ...m,
        text,
        ...(m.became && becameWhy !== m.became.why && { became: { ...m.became, why: becameWhy } }),
      } as Docs[K]
    }
    default:
      return doc
  }
}
