import { looksSecret } from "./secret.ts"
import type { UndoFound } from "./types.ts"
import type { UndoLater, UndoQuest } from "./undo.ts"

type Preview = NonNullable<UndoFound["preview"]>

// Only short public sentences and titles. Never substitute the goal, a patch or file names.
function plain(value = "") {
  const s = value.trim()
  if (s.length > 160 || looksSecret(s) || /[\r\n/\\`<>{}=]|@@|^[-+]|\w\.\w|\(hidden\)|…|\.\.\./.test(s)) return ""
  return s
}

function outcome(q: UndoQuest) {
  if (!q.delivered || q.privateSource) return ""
  const s = plain(q.customers?.trim() || q.built)
  if (!/\p{L}+\s+\p{L}+/u.test(s) || /\b(nothing|unknown|unsure|not sure|unclear|might|maybe|no visible|no change|internal only|not visible|no impact|no effect|no difference|not known|not clear|no observable|not applicable|no customer|no user|as requested)\b|\?/i.test(s)) return ""
  if (/^(?:all done|work completed|changes made|task complete|it works|done as requested)[.!]?$/i.test(s)) return ""
  return s
}

/** Retained indices are positive tree comparisons, never inferred from absence on the bounded warning list. */
export function undoPreview(q: UndoQuest, later: readonly UndoLater[], found: UndoFound, retained: ReadonlySet<number>,
  landed: boolean, complete: boolean, limit: number): Preview {
  const possible = landed && found.can === "yes"
  const change = possible ? outcome(q) : ""
  let incomplete = !change || !complete || !!found.more || found.data === "unsure" || found.payments === "unsure"
  const name = (x: UndoQuest) => {
    const title = !x.privateSource && plain(x.title)
    if (!title) incomplete = true
    return { n: x.n, title: title || `Quest ${x.n}` }
  }
  const risks: Preview["risks"] = []
  for (const item of found.newer) {
    if (item.n === undefined) {
      risks.push({ title: item.title, reason: "outside" })
      incomplete = true
    } else {
      const x = later.find(o => o.n === item.n && !o.taken)
      if (x) risks.push({ ...name(x), reason: x.builds ? "builds" : "overlap" })
      else incomplete = true
    }
  }
  const stays: Preview["stays"] = []
  later.forEach((x, i) => {
    if (x.taken || x.builds || risks.some(r => r.n === x.n)) return
    if (possible && x.delivered && x.commit && retained.has(i) && stays.length < limit) stays.push(name(x))
    else incomplete = true
  })
  return { removes: change ? [change] : [], stays, risks, incomplete }
}
