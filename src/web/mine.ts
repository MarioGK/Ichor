/** One's own message stands in the chat at once, with the id that it keeps. What takes longer than a second is in the outbox, which says so. */
import { useEffect, useMemo, useState } from "react"
import type { Cite, Message } from "../types.ts"
import type { State } from "./live.ts"
import { useOutbox } from "./outbox.ts"

/** The outbox shows a message from this age on. */
const SOON_MS = 1_000

export function useWithMine(live: State): Message[] {
  const queued = useOutbox()
  const [, tick] = useState(0)
  const me = live.me?.id, now = Date.now()
  const fresh = live.state === "open" ? queued.filter(m => m.person === me && !m.wrong && now - m.at < SOON_MS) : []
  const key = fresh.map(m => m.id).join()
  useEffect(() => {
    if (!key) return
    const t = setTimeout(() => tick(n => n + 1), SOON_MS + 20)
    return () => clearTimeout(t)
  }, [key])
  return useMemo(() => {
    if (!key) return live.message
    const there = new Set(live.message.map(m => m.id))
    const mine = fresh.filter(m => !there.has(m.id))
    if (!mine.length) return live.message
    // The clock of a phone can be behind: one's own newest message still stands last.
    const last = live.message.reduce((n, m) => Math.max(n, m.at), 0)
    return [...live.message, ...mine.map((m, n): Message => ({
      id: m.id, project: m.target.project ?? "", ...(m.target.questChat ? { questChat: m.target.questChat } : {}), from: "you", by: m.person, text: m.text, at: Math.max(m.at, last + 1 + n),
      ...(m.media && { media: m.media }),
      ...(m.re && { re: { project: m.target.project, ...(m.re.message && { message: m.re.message }), ...(m.re.quest && { quest: m.re.quest }), from: m.re.quest && !m.re.message ? "quest" : live.message.find(x => x.project === m.target.project && x.id === m.re!.message)?.from === "god" ? "god" : "you", text: m.re.text } }),
      ...(m.cites?.length && {
        cites: m.cites.map((c): Cite => ({
          ...(c.message && { message: c.message }),
          ...(c.sourceAt !== undefined && { sourceAt: c.sourceAt }),
          ...(c.quest && { quest: c.quest }),
          ...(c.project && { project: c.project }),
          from: c.quest && !c.message ? "quest" : live.message.find(x => x.id === c.message)?.from === "god" ? "god" : "you",
          ...(c.part && { part: c.part }),
          ...(c.task && { task: c.task }),
          ...(c.agent && { agent: c.agent }),
          ...(c.turn !== undefined && { turn: c.turn }),
          ...(c.change && { change: c.change }),
          where: c.where,
          text: c.text,
          ...(c.of !== undefined && { of: c.of }),
          ...(c.note?.trim() && { note: c.note.trim() }),
        })),
      }),
    }))]
  }, [live.message, key])
}
