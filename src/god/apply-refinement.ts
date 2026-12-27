import { isOwnerNote } from "../decide.ts"
import { buildsOnNumbers } from "../first.ts"
import { ownerOnlyMessage } from "../member.ts"
import { improve, stage } from "../same.ts"
import { all, get } from "../store.ts"
import type { Project, Quest, RunTurn } from "../types.ts"
import { refinement } from "./refinement.ts"
import { guest, noteMedia, otherGodNote, type Note } from "./shared.ts"

// Compare whole requirements, never fuzzy titles or a substring of a negated instruction.
function covered(q: Quest, requirement: string) {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ").replace(/^also /, "").replace(/[.!]+$/, "")
  const key = normalize(requirement)
  if (!key) return false
  const matches = (text: string) => normalize(text) === key
    || text.split(/[;\n]|(?<=[.!?])\s+/).some(line => normalize(line) === key)
  if (matches(q.wish ?? q.goal) || q.better?.some(b => matches(b.text))) return true
  return [...(q.words ?? []), ...(q.better?.map(b => b.words) ?? [])].some(source => {
    const own = source.split("\n[In reply to ")[0]!
    const previous = refinement(own, [q.n])
    return matches(own) || (previous.kind === "target" && previous.n === q.n && normalize(previous.requirement) === key)
  })
}

type Resolution = { kind: "skip" } | { kind: "ask" } | { kind: "same" | "steer" | "quest"; q: Quest }

// A model proposal supplies the note ID only. Re-read the source and target even on a continued turn.
export function applyRefinement(p: Project, note: Note, turn: RunTurn, words: (m: Note) => string): Resolution | undefined {
  const m = get("message", note.id)
  const project = get("project", p.id)
  if (!project || project.archived || !m || m.project !== p.id || m.from !== "you") return { kind: "skip" }
  if (m.wake || m.todo || m.habit || m.other || m.hops || otherGodNote(m)) return
  const unresolved = (): Resolution => m.note === "open" ? { kind: "ask" } : { kind: "skip" }
  if (m.re?.project && m.re.project !== p.id) return unresolved()
  if (m.re?.message && m.re.quest) {
    const parent = get("message", m.re.message)
    if (!parent || parent.project !== p.id || parent.quest !== m.re.quest) return unresolved()
  }
  const context = new Set<number>()
  for (const id of [m.re?.quest, m.about]) {
    if (!id) continue
    const target = get("quest", id)
    if (!target || target.project !== p.id) return unresolved()
    context.add(target.n)
  }
  const request = refinement(m.text, [...context])
  if (request.kind === "new") return
  if (!isOwnerNote(m)) {
    // Members keep the normal proposal and steer checks. Never infer owner authority.
    if (guest(m) && project.members?.includes(m.by!)) return
    return { kind: "skip" }
  }
  if (m.note !== "open") return { kind: "skip" }
  if (request.kind === "ask" || context.size > 1) return { kind: "ask" }
  const quests = all("quest").filter(q => q.project === p.id)
  const targets = quests.filter(q => q.n === request.n)
  const q = targets[0]
  if (!q || targets.length !== 1 || (context.size && !context.has(q.n))) return { kind: "ask" }

  const cited = new Set(m.cites?.flatMap(c => c.quest ? [c.quest] : []))
  if (cited.size === 1 && !cited.has(q.id)) return { kind: "ask" }

  // The write and note closure are separate. Recover the first write even if the quest has since shipped.
  if (q.better?.some(b => b.notes?.includes(m.id))) return { kind: "steer", q }
  const posted = quests.find(other => other.notes?.includes(m.id))
  if (posted) return { kind: "quest", q: posted }
  if (turn.done.steers?.some(d => d.do === "add" && d.quest === q.n && d.notes.includes(m.id))) return { kind: "steer", q }
  const at = stage(q)
  if (at !== "stopped" && covered(q, request.requirement)) return { kind: "same", q }
  // A fresh note can repeat the change after it moved to a linked follow-up.
  if (at !== "open") {
    const matches = quests.filter(next => next.n > q.n && next.state !== "stopped"
      && buildsOnNumbers(next).includes(q.n) && covered(next, request.requirement))
    if (matches.length > 1) return { kind: "ask" }
    if (matches[0]) return { kind: "same", q: matches[0] }
  }

  // Private changes must use the exact source, never a derived public instruction.
  const privateSource = ownerOnlyMessage(m)
  const text = words(m)
  const result = improve(q, {
    text, change: privateSource ? undefined : request.requirement, privateSource,
    media: noteMedia(project, [m]), by: m.by, note: true, notes: [m.id],
  })
  if (result.id !== q.id) return { kind: "quest", q: result }
  turn.done.steers = [...(turn.done.steers ?? []), { quest: q.n, questId: q.id, resultId: result.id, do: "add", text, notes: [m.id] }]
  return { kind: "steer", q: result }
}
