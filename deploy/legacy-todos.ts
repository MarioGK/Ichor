/** Reproduce historical owner records for pickup, conflict and restart tests. */
import { defaultZone } from "../src/habits.ts"
import { localQuest } from "../src/todo-progress.ts"
import { hide } from "../src/secret.ts"
import { get, newId, save } from "../src/store.ts"
import { sayTodoWhen } from "../src/todowords.ts"
import type { Todo, TodoLine, TodoWhen } from "../src/types.ts"
import { MAX_OPEN, MAX_TEXT, todoClock, oneLine, projectTodos, openMatchFor, lowestOpenOrder, highestOpenOrder, sameWhen, emitTodoLine, closeTodoWakeNotes, whenAlreadyFired } from "../src/todos.ts"

export const ID = /^[\w.-]{1,80}$/

export function no(why: string): never { throw new Error(why) }

// Legacy owner records used by compatibility tests for pre-existing pickups and corrections.

export function cleanOwnerTodoText(v: unknown): string {
  if (typeof v !== "string") return no("Write what to do.")
  const raw = oneLine(v)
  if (!raw || raw.length > MAX_TEXT) return no(`A to-do must be 1 to ${MAX_TEXT} characters.`)
  const safe = oneLine(hide(raw)).slice(0, MAX_TEXT).trim()
  if (!safe) return no("Write what to do.")
  return safe
}

export function parseOwnerWhen(v: unknown, projectId: string, now: number): TodoWhen {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("Choose a time in the future or an open quest.")
  const x = v as Record<string, unknown>
  const hasAt = x.at !== undefined
  const hasAfter = x.after !== undefined
  const extraKeys = Object.keys(x).filter(k => k !== "at" && k !== "after")
  if (extraKeys.length || hasAt === hasAfter) return no("Choose a time in the future or an open quest.")
  if (hasAt) {
    if (typeof x.at !== "number" || !Number.isFinite(x.at) || x.at <= now) {
      return no("Choose a time in the future.")
    }
    return { at: Math.floor(x.at) }
  }
  if (typeof x.after !== "string" || !ID.test(x.after)) return no("Choose an open quest of this workspace.")
  const q = localQuest(projectId, x.after)
  if (!q || q.state === "delivered" || q.state === "stopped") {
    return no("Choose an open quest of this workspace.")
  }
  return { after: q.id }
}

/** Reproduces a historical owner edit for fixtures. No page or admin writer accepts these orders. */
export function setOwnerTodo(x: Record<string, unknown>, now = todoClock.now()): Todo {
  const tz = defaultZone()
  const questLookup = (project: string) => (id: string) => localQuest(project, id)

  if (x.id !== undefined) {
    if (typeof x.id !== "string" || !ID.test(x.id)) return no("There is no such to-do.")
    const old = get("todo", x.id) ?? no("There is no such to-do.")
    if (!get("project", old.project)) return no("There is no such workspace.")

    const nextText = x.text !== undefined ? cleanOwnerTodoText(x.text) : old.text
    let nextWhen = old.when
    const whenChanged = x.when !== undefined
    if (x.when === null) nextWhen = undefined
    else if (x.when !== undefined) nextWhen = parseOwnerWhen(x.when, old.project, now)

    let nextState = old.state
    if (x.state !== undefined) {
      if (x.state !== "done" && x.state !== "dropped" && x.state !== "open") return no("That is none of the choices.")
      nextState = x.state
    }
    const reopening = old.state !== "open" && nextState === "open"
    const renaming = nextText !== old.text
    if (nextState === "open" && (renaming || reopening)) {
      const conflict = openMatchFor(projectTodos(old.project), nextText, old.id)
      if (conflict) return no(`An open to-do already covers this: "${conflict.text}".`)
    }
    if (reopening) {
      const openCount = projectTodos(old.project).filter(t => t.state === "open").length
      if (openCount >= MAX_OPEN) return no(`This workspace already has ${MAX_OPEN} open to-dos. Finish or drop one first.`)
    }

    let nextOrder = old.order
    let movedTop = false
    if (x.top !== undefined) {
      if (typeof x.top !== "boolean") return no("That is a yes or a no.")
      if (x.top) {
        nextOrder = lowestOpenOrder(old.project, old.id) - 1
        movedTop = true
      }
    }

    let due = old.due
    let ended = old.ended
    let closed = old.closed
    let closeWake: { why: string; kind: "answer" | "dropped"; note?: string } | undefined
    if (nextState === "done" || nextState === "dropped") {
      closeWake = {
        why: nextState === "done" ? "Owner marked to-do done" : "Owner dropped to-do",
        kind: "dropped",
        note: old.due?.note,
      }
      due = undefined
      ended = now
      closed = nextState === "done" ? "Done by the owner" : "Dropped by the owner"
    } else if (old.state !== "open") {
      due = undefined
      ended = undefined
      closed = undefined
      if (!whenChanged && whenAlreadyFired(old.project, nextWhen, now)) nextWhen = undefined
    } else if (whenChanged && !sameWhen(nextWhen, old.when)) {
      closeWake = { why: "Owner changed to-do schedule", kind: "answer", note: old.due?.note }
      due = undefined
    }

    const parts: string[] = []
    if (nextState !== old.state) {
      parts.push(nextState === "done" ? `Owner marked done: "${nextText}"`
        : nextState === "dropped" ? `Owner dropped: "${nextText}"`
        : `Owner reopened: "${nextText}"`)
    } else {
      if (nextText !== old.text) parts.push(`Owner renamed "${old.text}" to "${nextText}"`)
      if (whenChanged && !sameWhen(nextWhen, old.when)) {
        const w = sayTodoWhen(nextWhen, { tz, quest: questLookup(old.project) })
        parts.push(w ? `Owner set when on "${nextText}" to ${w}` : `Owner cleared date on "${nextText}"`)
      }
      if (movedTop) parts.push(`Owner moved to top: "${nextText}"`)
    }
    const news = (parts.length ? parts.join("; ") : old.news ?? `Owner updated: "${nextText}"`).slice(0, 240)

    const saved = save("todo", {
      ...old,
      text: nextText,
      ...(old.from && renaming && { sourceText: old.sourceText ?? old.text }),
      when: nextWhen,
      state: nextState,
      pickup: closeWake ? undefined : old.pickup,
      order: nextOrder,
      due,
      ended,
      closed,
      changed: now,
      touched: now,
      news,
    })
    if (closeWake) closeTodoWakeNotes(old.id, closeWake.why, closeWake.kind, closeWake.note)

    const lineWhat: TodoLine["what"] = nextState !== old.state
      ? (nextState === "done" ? "done" : nextState === "dropped" ? "dropped" : "changed")
      : "changed"
    emitTodoLine(old.project, [{ what: lineWhat, text: saved.text }], now)
    return saved
  }

  // Add branch.
  if (typeof x.project !== "string" || !ID.test(x.project)) return no("There is no such workspace.")
  const p = get("project", x.project) ?? no("There is no such workspace.")
  const text = cleanOwnerTodoText(x.text)
  const when = x.when === undefined || x.when === null ? undefined : parseOwnerWhen(x.when, p.id, now)

  const todosNow = projectTodos(p.id)
  const existing = openMatchFor(todosNow, text)
  if (existing) {
    const nextWhen = x.when !== undefined ? when : existing.when
    const resched = x.when !== undefined && !sameWhen(nextWhen, existing.when)
    const oldNote = existing.due?.note
    const w = sayTodoWhen(nextWhen, { tz, quest: questLookup(p.id) })
    const saved = save("todo", {
      ...existing,
      text,
      when: nextWhen,
      ...(resched ? { due: undefined, pickup: undefined } : {}),
      changed: now,
      touched: now,
      news: `Owner updated: "${text}"${w ? ` (${w})` : ""}`.slice(0, 240),
    })
    if (resched) closeTodoWakeNotes(existing.id, "Owner changed to-do schedule", "answer", oldNote)
    emitTodoLine(p.id, [{ what: "changed", text: saved.text }], now)
    return saved
  }

  const openCount = todosNow.filter(t => t.state === "open").length
  if (openCount >= MAX_OPEN) return no(`This workspace already has ${MAX_OPEN} open to-dos. Finish or drop one first.`)

  const w = sayTodoWhen(when, { tz, quest: questLookup(p.id) })
  const saved = save("todo", {
    id: newId(),
    project: p.id,
    text,
    by: "you",
    state: "open",
    ...(when ? { when } : { pickup: true as const }),
    order: highestOpenOrder(p.id) + 1,
    at: now,
    changed: now,
    touched: now,
    news: `Owner added: "${text}"${w ? ` (${w})` : ""}`.slice(0, 240),
  })
  emitTodoLine(p.id, [{ what: "added", text: saved.text }], now)
  return saved
}

export * from "../src/todos.ts"
