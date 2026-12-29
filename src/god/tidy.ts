import { deliveryOutcome } from "../live-proof.ts"
import { all, get, save } from "../store.ts"
import { delivered } from "../todo-progress.ts"
import { emitTodoLine, findTodoById, sameTodo } from "../todos.ts"
import type { Project, RunTurn, Todo, TodoLine } from "../types.ts"
import { close, freshAt, tag, type Answer, type Note } from "./shared.ts"
import { todoScope } from "./todo-review.ts"

// A model's explanation, age, or matching quest title cannot establish completion.
export function tidyEvidence(t: Todo, started: number, candidates: readonly Todo[]) {
  if (t.state !== "open" || t.by !== "god" || t.changed > started || t.touched !== undefined
    || t.news || t.pendingWish || t.pickup || t.due || t.asked !== undefined) return
  const source = t.from ? get("message", t.from) : undefined
  if (t.from && (!source || source.project !== t.project || source.note !== "done" || source.asks
    || sameTodo(source.text, t.text))) return

  if (source?.became?.replyId) {
    const reply = get("message", source.became.replyId)
    if (!reply || reply.project !== t.project || reply.from !== "god" || reply.asks) return
  }

  if (t.when) {
    const q = delivered(t)
    if (q && q.ended && q.ended >= t.at && q.ended <= started && !q.broke && !q.undo && !q.backWanted
      && !q.joined && !q.rest && !q.questions?.some(x => x.state === "open")) return `Quest ${q.n} ${deliveryOutcome(q, get("project", t.project)?.live)}`
    return
  }

  // Only an identical, newer copy of the same commitment can supersede
  // an undated note. Independent requests can have the same wording.
  if (!source || t.sourceText) return
  const newer = candidates.find(o => o.project === t.project && o.state === "open" && o.by === "god"
    && o.from === source.id && o.text === t.text && o.at > t.changed && o.changed <= started
    && !o.sourceText && !o.when && !o.due && !o.pendingWish && !o.pickup && o.touched === undefined)
  if (newer) return `Superseded by to-do [${tag(newer.id)}]`
}

// This occurrence has no authority to run general God commands. Report only
// actual changes through the private to-do line, never the model's claims.
export function applyGodTidy(p: Project, m: Note, a: Answer, turn: RunTurn, now: number) {
  const result = { left: [], turn, nextNotes: [], newlySaved: false }
  if (m.note !== "open") return result
  const workspace = get("project", p.id)
  const habit = m.habit && get("habit", m.habit)
  const lines: TodoLine[] = []
  if (workspace && !workspace.archived && m.at >= freshAt(workspace) && m.at <= turn.started
    && habit && habit.project === p.id
    && habit.by === m.by && todoScope(workspace, [m]) === "private" && Array.isArray(a.todo)) {
    for (const x of a.todo.slice(0, 25)) {
      if (x?.do !== "done" || typeof x.why !== "string" || !x.why.trim()) continue
      if (x.note !== undefined && ![m.id, tag(m.id), `[${tag(m.id)}]`].includes(x.note)) continue
      const t = findTodoById(p.id, x.id)
      if (!t) continue
      const closed = tidyEvidence(t, turn.started, all("todo"))
      if (!closed) continue
      save("todo", { ...t, state: "done", ended: now, changed: now, closed })
      lines.push({ what: "done", text: t.text })
      turn.done.todos ??= []
      turn.done.todos.push({ id: t.id, what: "done", text: t.text })
    }
  }
  if (lines.length) emitTodoLine(p.id, lines, now)
  close(m, "answer")
  return result
}
