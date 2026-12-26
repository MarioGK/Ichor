/** The same cuts and formatting for writing a quest and verifying its public sources. */
import { formatMessageCites } from "./cite.ts"
import { exact } from "./reply.ts"
import { hide } from "./secret.ts"
import type { Message, Quest } from "./types.ts"

/** Text of an agent, before it is saved or shown: cut, and without keys. */
export function clean(x: unknown, max = 1_000): string {
  if (typeof x !== "string") return ""
  // Only the key goes: a builder has to be able to read what the Judge found, also when it is about keys.
  return hide(x.trim().slice(0, max * 2)).trim().slice(0, max)
}

const HEAD = "Improved. These newer words win over everything below that says otherwise:"
export const whole = (wish: string, better: NonNullable<Quest["better"]>) =>
  better.length ? `${HEAD}\n${[...better].reverse().map(b => `- ${b.text}`).join("\n")}\n\n${wish}`.slice(0, 16_000) : wish

export function questFormatter(
  origin: (m: Message) => { shortWho: string; rawText: string; fileNames: string[] },
  todoWords?: (m: Message, maxTotal: number) => string,
) {
  const questWords = (m: Message, maxTotal = 20_000): string => {
    if (m.todo && todoWords) return todoWords(m, maxTotal)
    let base = m.text
    if (m.re) {
      const o = origin(m)
      const qText = exact(o.rawText, 400).trim()
      const quote = qText
        ? `[In reply to ${o.shortWho}: ${qText}]`
        : o.fileNames.length
          ? `[In reply to ${o.shortWho}: ${o.fileNames.join(", ")}]`
          : `[In reply to ${o.shortWho}]`
      base = base ? `${base}\n${quote}` : quote
    }
    if (!m.cites?.length) return base
    return formatMessageCites(base, m.cites, maxTotal)
  }
  const joinQuestWords = (notesList: Message[], maxTotal = 20_000) => {
    if (!notesList.length) return ""
    if (notesList.length === 1) return questWords(notesList[0]!, maxTotal)
    const joined = notesList.map(m => questWords(m, maxTotal)).filter(Boolean).join("\n")
    if (joined.length <= maxTotal) return joined
    const plainParts = notesList.map(m => questWords({ ...m, cites: undefined }, maxTotal)).filter(Boolean).join("\n")
    const allCites = notesList.flatMap(m => m.cites ?? [])
    return allCites.length ? formatMessageCites(plainParts, allCites, maxTotal) : plainParts.slice(0, maxTotal)
  }
  return { questWords, joinQuestWords }
}
