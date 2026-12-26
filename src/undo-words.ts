/** The words of "Take it back", for the page. Pure: no store, no page. No Git words, no file names. */
import type { Quest, UndoFound } from "./types.ts"

export type UndoView = {
  title: string
  lines: string[]
  /** What stands before the lines: what the owner should know before they answer. */
  warns: string[]
  yes?: string
  no?: string
  busy?: boolean
  repair?: string
}

/** Long names are cut, so that the question and both answers stay on a phone's screen. */
const NAME_MAX = 40
const NAMES_MAX = 5

const short = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim()
  return one.length <= NAME_MAX ? one : `${one.slice(0, NAME_MAX - 1).trimEnd()}…`
}

/** "quest 15 (title), quest 16 (title) and 2 more"; empty when nothing newer is known. */
function newerNames(found: UndoFound): string {
  const names = found.newer.slice(0, NAMES_MAX).map(x => {
    const title = short(x.title)
    if (x.n !== undefined) return `quest ${x.n} (${title})`
    return title === "A change made outside of a quest" ? title.toLowerCase() : title
  })
  const more = (found.more ?? 0) + Math.max(0, found.newer.length - NAMES_MAX)
  if (!names.length) return more ? `${more} more` : ""
  if (more) return `${names.join(", ")} and ${more} more`
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

function warnings(found: UndoFound): string[] {
  const out: string[] = []
  const names = newerNames(found)
  if (names) out.push(`Newer work is built on it: ${names}. It may stop working.`)
  if (found.data === "yes") out.push("This quest changed stored data. The version before may not fit it.")
  else if (found.data === "unsure") out.push("Ichor is not sure whether it changed stored data.")
  if (found.payments === "yes") out.push("It touches payments. Payments already made stay.")
  else if (found.payments === "unsure") out.push("Ichor is not sure whether it touches payments.")
  return out
}

/** What the card says for the state the quest is in; nothing when nobody asked to take it back. */
export function undoView(q: Pick<Quest, "n" | "undo">, opts: { live?: boolean }): UndoView | undefined {
  const u = q.undo
  if (!u) return undefined
  const ask = `Take quest ${q.n} back?`
  const why = u.why ? [u.why] : []
  switch (u.state) {
    case "looking":
      return { title: ask, lines: ["Ichor looks at what was built since then."], warns: why, no: "Keep it live", busy: true }
    case "asks": {
      const found = u.found
      if (!found) return { title: ask, lines: why.length ? why : ["Ichor could not look. Nothing was changed."], warns: [], yes: "Look again", no: "Close" }
      if (found.can !== "yes") {
        const names = found.can === "clash" ? newerNames(found) : ""
        const line = found.can === "clash"
          ? `Newer work changed the same places${names ? `: ${names}` : ""}. Nothing was changed.`
          : "Ichor does not know exactly what this quest changed. Nothing was changed."
        return { title: "It cannot be taken back by itself", lines: [line], warns: why, no: "Close" }
      }
      const warns = [...why, ...warnings(found)]
      return {
        title: ask,
        lines: ["What it changed goes out. Everything else stays.", "Data that was changed does not come back with it."],
        warns,
        yes: warns.length ? "Take it back anyway" : "Take it back",
        no: "Keep it live",
      }
    }
    case "taking":
      return { title: `Taking quest ${q.n} back`, lines: ["It is being taken back."], warns: [], busy: true }
    case "taken":
      return {
        title: "Taken back",
        lines: [
          "It is not live any more.",
          ...(opts.live ? [u.bad ? "The live page has a problem now, so look at it." : u.seen ? "The version before runs again." : "The version before comes back now."] : []),
          "Data that was changed stays as it is.",
        ],
        warns: why,
        repair: "Have it repaired",
      }
    case "bringing":
      return { title: "Taken back", lines: ["Its work is brought back for the repair."], warns: why, busy: true }
  }
}
