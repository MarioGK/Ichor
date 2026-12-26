/** The God's own to-do list page (owner only, never shown in rooms or to guests). */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react"
import { isOwner } from "../rights.ts"
import { doneTodos, dueCount, isDue, openTodos, sayTodoClosed, sayTodoDue } from "../todowords.ts"
import type { Message, Project, Quest, Todo, TodoDue, TodoLine, TodoWhen } from "../types.ts"
import { feel } from "./effects/feel.ts"
import { order, useLiveSlice } from "./live.ts"
import { Icon, questPath, Sure, useNow } from "./ui.tsx"
import todoCss from "./todo.css" with { type: "text" }
import { injectStyleOnce } from "./style-once.ts"

injectStyleOnce("todo", todoCss)

export const MAX_OPEN_TODOS = 20
export const MAX_TODO_TEXT = 200
export const KEEP_DONE_MS = 7 * 86_400_000

const pad2 = (n: number) => String(n).padStart(2, "0")

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** Formats a future or recent timestamp plainly in local time (e.g. "Today 14:30", "Tomorrow 09:00"). */
export function formatTodoTimeUi(ms: number, now: number): string {
  const d = new Date(ms)
  const base = new Date(now)
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (sameLocalDay(d, base)) return `Today ${hhmm}`
  const tomorrow = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1)
  if (sameLocalDay(d, tomorrow)) return `Tomorrow ${hhmm}`
  const yesterday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 1)
  if (sameLocalDay(d, yesterday)) return `Yesterday ${hhmm}`
  const datePart = d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === base.getFullYear() ? undefined : "numeric",
  })
  return `${datePart} ${hhmm}`
}

/** Plain label and optional linked quest for a to-do's `when`. */
export function formatTodoWhenUi(
  when: TodoWhen | undefined,
  quests: readonly Quest[],
  now: number,
): { label: string; quest?: Quest } | undefined {
  if (!when) return undefined
  if ("now" in when) return { label: "Now" }
  if ("at" in when) return { label: formatTodoTimeUi(when.at, now) }
  if ("after" in when) {
    const q = quests.find(x => x.id === when.after)
    return { label: q ? `After quest ${q.n}` : "After quest", quest: q }
  }
  const q = quests.find(x => x.id === when.with)
  return { label: q ? `Closes with quest ${q.n}` : "Closes with quest", quest: q }
}

/** Plain sentence explaining why a due to-do woke up (e.g. "Quest 11 is live"). */
export function formatTodoDueWhyUi(due: TodoDue | undefined, quests: readonly Quest[]): string {
  if (!due) return ""
  const raw = sayTodoDue(due, { quest: id => quests.find(q => q.id === id) })
  return raw ? raw[0]!.toUpperCase() + raw.slice(1) : ""
}

const SUMMARY_ORDER: readonly TodoLine["what"][] = ["added", "changed", "done", "dropped", "due"]
const LINE_LABEL: Record<TodoLine["what"], string> = {
  added: "Added",
  changed: "Changed",
  done: "Done",
  dropped: "Dropped",
  due: "Due",
}

/** Short label for one item inside an expanded to-do chat line. */
export function todoLineLabel(what: TodoLine["what"]): string {
  return LINE_LABEL[what]
}

/** Compact chat line summary, e.g. "To-do: added 2, done 1". */
export function summarizeTodoLines(items: readonly TodoLine[]): string {
  if (!items.length) return ""
  const counts = new Map<TodoLine["what"], number>()
  for (const it of items) counts.set(it.what, (counts.get(it.what) ?? 0) + 1)
  const parts: string[] = []
  for (const key of SUMMARY_ORDER) {
    const n = counts.get(key)
    if (n) parts.push(`${key} ${n}`)
  }
  return parts.length ? `To-do: ${parts.join(", ")}` : ""
}

/** Extracts the short to-do sentence for a wake message (field `todo`). */
export function wakeTodoTitle(
  m: Pick<Message, "text" | "todo">,
  todos?: readonly Todo[],
): string {
  if (m.todo?.id && todos?.length) {
    const found = todos.find(t => t.id === m.todo!.id)
    if (found?.text.trim()) return found.text.trim()
  }
  const firstLine = (m.text || "").split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ""
  const cleaned = firstLine.replace(/^To-do\s+\[[^\]]+\]:\s*/i, "").trim()
  return cleaned || "To-do is due"
}

/** Converts UTC milliseconds to a local `YYYY-MM-DDTHH:MM` string for `<input type="datetime-local">`. */
export function toDateTimeLocalValue(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ""
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Parses a local `YYYY-MM-DDTHH:MM` string from `<input type="datetime-local">` into UTC milliseconds. */
export function parseDateTimeLocalValue(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value.trim())
  if (!m) return undefined
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5])
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return undefined
  const ms = dt.getTime()
  return Number.isFinite(ms) ? ms : undefined
}

type AddScheduleMode = "none" | "at" | "after"
type EditScheduleMode = "keep" | "none" | "at" | "after"

function defaultNextHourValue(now: number): string {
  const next = new Date(now + 3_600_000)
  next.setMinutes(0, 0, 0)
  if (next.getTime() <= now + 60_000) next.setHours(next.getHours() + 1)
  return toDateTimeLocalValue(next.getTime())
}

export type TodoListViewProps = {
  project: Project
  todos: readonly Todo[]
  quests: readonly Quest[]
  guest?: boolean
  connected?: boolean
  now?: number
  sendOrder?: (payload: Record<string, unknown>) => boolean
}

export function TodoListView({
  project,
  todos,
  quests,
  guest = false,
  connected = true,
  now: overrideNow,
  sendOrder,
}: TodoListViewProps) {
  const liveNow = useNow()
  const now = overrideNow ?? liveNow
  const archived = !!project.archived

  const dispatch = useCallback(
    (payload: Record<string, unknown>) => (sendOrder ? sendOrder(payload) : order("todo", payload)),
    [sendOrder],
  )

  const projectTodos = useMemo(
    () => todos.filter(t => t.project === project.id),
    [todos, project.id],
  )
  const open = useMemo(() => openTodos(projectTodos), [projectTodos])
  const done = useMemo(
    () => doneTodos(projectTodos).filter(t => now - (t.ended ?? t.changed) < KEEP_DONE_MS),
    [projectTodos, now],
  )
  const dueN = useMemo(() => dueCount(open), [open])
  const openQuests = useMemo(
    () =>
      quests
        .filter(q => q.project === project.id && q.state !== "delivered" && q.state !== "stopped")
        .sort((a, b) => a.n - b.n),
    [quests, project.id],
  )
  const full = open.length >= MAX_OPEN_TODOS

  // Add form state
  const [newText, setNewText] = useState("")
  const [addMode, setAddMode] = useState<AddScheduleMode>("none")
  const [addTime, setAddTime] = useState("")
  const [addQuest, setAddQuest] = useState("")
  const [addError, setAddError] = useState("")

  // Row menu & inline edit state
  const [menuId, setMenuId] = useState<string | undefined>()
  const [editId, setEditId] = useState<string | undefined>()
  const [editText, setEditText] = useState("")
  const [editMode, setEditMode] = useState<EditScheduleMode>("keep")
  const [editTime, setEditTime] = useState("")
  const [editQuest, setEditQuest] = useState("")
  const [editError, setEditError] = useState("")
  const moreRefs = useRef(new Map<string, HTMLButtonElement>())

  // Clear stale menu/edit when the target item leaves the open list.
  useEffect(() => {
    if (menuId && !open.some(t => t.id === menuId)) setMenuId(undefined)
    if (editId && !open.some(t => t.id === editId)) setEditId(undefined)
  }, [open, menuId, editId])

  if (guest) return null

  const startEdit = (t: Todo) => {
    setMenuId(undefined)
    setEditId(t.id)
    setEditText(t.text)
    setEditError("")
    if (!t.when) {
      setEditMode("none")
      setEditTime("")
      setEditQuest(openQuests[0]?.id ?? "")
    } else if ("at" in t.when) {
      setEditMode("at")
      setEditTime(toDateTimeLocalValue(t.when.at))
      setEditQuest(openQuests[0]?.id ?? "")
    } else if ("after" in t.when && openQuests.some(q => q.id === t.when!["after" as keyof TodoWhen])) {
      setEditMode("after")
      setEditTime("")
      setEditQuest(t.when.after)
    } else {
      setEditMode("keep")
      setEditTime("")
      setEditQuest(openQuests[0]?.id ?? "")
    }
  }

  const cancelEdit = (id: string) => {
    setEditId(undefined)
    setEditError("")
    queueMicrotask(() => moreRefs.current.get(id)?.focus())
  }

  const submitAdd = (e: FormEvent) => {
    e.preventDefault()
    if (archived || full) return
    const text = newText.replace(/\s+/g, " ").trim()
    if (!text) {
      setAddError("Write what the God should do.")
      return
    }
    const payload: Record<string, unknown> = { project: project.id, text }
    if (addMode === "at") {
      const ms = parseDateTimeLocalValue(addTime)
      if (!ms || ms <= Date.now()) {
        setAddError("Choose a date and time in the future.")
        return
      }
      payload.when = { at: ms }
    } else if (addMode === "after") {
      const qid = addQuest || openQuests[0]?.id
      if (!qid || !openQuests.some(q => q.id === qid)) {
        setAddError("Choose an open quest of this workspace.")
        return
      }
      payload.when = { after: qid }
    }
    if (!dispatch(payload)) return
    feel("send")
    setNewText("")
    setAddMode("none")
    setAddTime("")
    setAddQuest("")
    setAddError("")
  }

  const submitEdit = (t: Todo, e: FormEvent) => {
    e.preventDefault()
    if (archived) return
    const text = editText.replace(/\s+/g, " ").trim()
    if (!text) {
      setEditError("Write what the God should do.")
      return
    }
    const payload: Record<string, unknown> = { id: t.id, text }
    if (editMode === "none") {
      payload.when = null
    } else if (editMode === "at") {
      const ms = parseDateTimeLocalValue(editTime)
      const unchangedAt = t.when && "at" in t.when && Math.abs(t.when.at - (ms ?? 0)) < 60_000
      if (!unchangedAt) {
        if (!ms || ms <= Date.now()) {
          setEditError("Choose a date and time in the future.")
          return
        }
        payload.when = { at: ms }
      }
    } else if (editMode === "after") {
      const qid = editQuest || openQuests[0]?.id
      if (!qid || !openQuests.some(q => q.id === qid)) {
        setEditError("Choose an open quest of this workspace.")
        return
      }
      payload.when = { after: qid }
    }
    if (!dispatch(payload)) return
    feel("tick")
    setEditId(undefined)
    setEditError("")
  }

  const onMenuKeyDown = (id: string, e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setMenuId(undefined)
      moreRefs.current.get(id)?.focus()
    }
  }

  return (
    <div className="todo-root" data-archived={archived || undefined}>
      <div className="todo-head">
        <div className="todo-head-line">
          <h2 className="todo-title">God’s to-do list</h2>
          <span className="todo-counts">
            <span className="todo-count-open">{open.length} open</span>
            {dueN > 0 && <span className="todo-count-due">{dueN} due</span>}
          </span>
        </div>
      </div>

      {archived ? (
        <p className="todo-quiet" role="status">
          This workspace is archived. The to-do list is read only.
        </p>
      ) : full ? (
        <div className="todo-full-wrap">
          <p className="todo-full" role="status">
            The list is full ({MAX_OPEN_TODOS} open). Finish or drop one before adding another.
          </p>
          <p className="todo-quiet">The God hears of your changes the next time it reads.</p>
        </div>
      ) : (
        <div className="todo-form-wrap">
          <form className="todo-form" onSubmit={submitAdd}>
            <div className="todo-form-main">
              <input
                type="text"
                className="todo-input"
                value={newText}
                maxLength={MAX_TODO_TEXT}
                placeholder="Add a to-do for the God…"
                aria-label="New to-do"
                disabled={!connected}
                onChange={e => {
                  setNewText(e.target.value)
                  if (addError) setAddError("")
                }}
              />
              <Button kind="main" feelKind={false}
                type="submit"
                className="todo-add-btn"
                disabled={!connected || !newText.trim()}
              >
                Add
              </Button>
            </div>
            <div className="todo-form-when">
              <select
                className="todo-select"
                aria-label="When it is due"
                value={addMode}
                disabled={!connected}
                onChange={e => {
                  const next = e.target.value as AddScheduleMode
                  setAddMode(next)
                  setAddError("")
                  if (next === "at" && !addTime) setAddTime(defaultNextHourValue(now))
                  if (next === "after" && !addQuest && openQuests[0]) setAddQuest(openQuests[0].id)
                }}
              >
                <option value="none">No date</option>
                <option value="at">At a time</option>
                {openQuests.length > 0 && <option value="after">After a quest</option>}
              </select>

              {addMode === "at" && (
                <input
                  type="datetime-local"
                  className="todo-datetime"
                  aria-label="Due date and time"
                  value={addTime}
                  disabled={!connected}
                  onChange={e => {
                    setAddTime(e.target.value)
                    if (addError) setAddError("")
                  }}
                />
              )}

              {addMode === "after" && openQuests.length > 0 && (
                <select
                  className="todo-select todo-quest-select"
                  aria-label="After which quest"
                  value={addQuest || openQuests[0]?.id || ""}
                  disabled={!connected}
                  onChange={e => {
                    setAddQuest(e.target.value)
                    if (addError) setAddError("")
                  }}
                >
                  {openQuests.map(q => (
                    <option key={q.id} value={q.id}>
                      Quest {q.n}: {q.title}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {addError && <p className="todo-error" role="alert">{addError}</p>}
          </form>
          <p className="todo-quiet">The God hears of your changes the next time it reads.</p>
        </div>
      )}

      {!open.length ? (
        <p className="todo-empty">
          Nothing on the God’s list yet. Promises, leftover parts of a wish, and things waiting for a quest appear here.
        </p>
      ) : (
        <ul className="todo-list" aria-label="Open to-dos">
          {open.map((t, idx) => {
            const due = isDue(t)
            const dueWhy = due ? formatTodoDueWhyUi(t.due, quests) : ""
            const whenUi = formatTodoWhenUi(t.when, quests, now)
            const dueQuest = t.due?.quest && t.due.quest !== whenUi?.quest?.id
              ? quests.find(q => q.id === t.due!.quest)
              : undefined
            const isEditing = !archived && editId === t.id
            const isMenuOpen = !archived && !isEditing && menuId === t.id
            const keepableWhen = !!t.when && (
              "now" in t.when
              || "with" in t.when
              || ("after" in t.when && !openQuests.some(q => q.id === (t.when as { after: string }).after))
            )

            return (
              <li
                key={t.id}
                className="todo-row"
                data-todo={t.id}
                data-due={due || undefined}
              >
                {isEditing ? (
                  <form className="todo-edit-form" onSubmit={e => submitEdit(t, e)}>
                    <input
                      type="text"
                      className="todo-input"
                      value={editText}
                      maxLength={MAX_TODO_TEXT}
                      aria-label="Edit to-do text"
                      autoFocus
                      onChange={e => {
                        setEditText(e.target.value)
                        if (editError) setEditError("")
                      }}
                    />
                    <div className="todo-form-when">
                      <select
                        className="todo-select"
                        aria-label="Edit when it is due"
                        value={editMode}
                        onChange={e => {
                          const next = e.target.value as EditScheduleMode
                          setEditMode(next)
                          setEditError("")
                          if (next === "at" && !editTime) setEditTime(defaultNextHourValue(now))
                          if (next === "after" && !editQuest && openQuests[0]) setEditQuest(openQuests[0].id)
                        }}
                      >
                        {keepableWhen && whenUi && (
                          <option value="keep">Keep ({whenUi.label})</option>
                        )}
                        <option value="none">No date</option>
                        <option value="at">At a time</option>
                        {openQuests.length > 0 && <option value="after">After a quest</option>}
                      </select>

                      {editMode === "at" && (
                        <input
                          type="datetime-local"
                          className="todo-datetime"
                          aria-label="Edit due date and time"
                          value={editTime}
                          onChange={e => {
                            setEditTime(e.target.value)
                            if (editError) setEditError("")
                          }}
                        />
                      )}

                      {editMode === "after" && openQuests.length > 0 && (
                        <select
                          className="todo-select todo-quest-select"
                          aria-label="Edit after which quest"
                          value={editQuest || openQuests[0]?.id || ""}
                          onChange={e => {
                            setEditQuest(e.target.value)
                            if (editError) setEditError("")
                          }}
                        >
                          {openQuests.map(q => (
                            <option key={q.id} value={q.id}>
                              Quest {q.n}: {q.title}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    {editError && <p className="todo-error" role="alert">{editError}</p>}
                    <div className="todo-edit-actions">
                      <Button kind="main" feelKind={false} type="submit" className="todo-save-btn" disabled={!connected || !editText.trim()}>
                        Save
                      </Button>
                      <Button feelKind={false} type="button" className="todo-cancel-btn" onClick={() => cancelEdit(t.id)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="todo-row-main">
                      {!archived && (
                        <button
                          type="button"
                          className="todo-tick"
                          aria-label={`Mark done: ${t.text}`}
                          title="Mark done"
                          disabled={!connected}
                          onClick={() => {
                            if (dispatch({ id: t.id, state: "done" })) feel("tick")
                          }}
                        >
                          <span className="todo-box" aria-hidden="true" />
                        </button>
                      )}

                      <div className="todo-body">
                        <p className="todo-text">{t.text}</p>

                        {due && (
                          <div className="todo-due-line">
                            <span className="todo-due-tag">Due</span>
                            <span className="todo-due-why">{dueWhy}</span>
                          </div>
                        )}

                        {(whenUi || dueQuest || t.from) && (
                          <small className="todo-meta">
                            {whenUi && (
                              whenUi.quest ? (
                                <a
                                  className="todo-link"
                                  href={`#${questPath(whenUi.quest)}`}
                                  aria-label={`${whenUi.label}: ${whenUi.quest.title}`}
                                >
                                  {whenUi.label}
                                </a>
                              ) : (
                                <span className="todo-when">{whenUi.label}</span>
                              )
                            )}
                            {dueQuest && (
                              <a
                                className="todo-link"
                                href={`#${questPath(dueQuest)}`}
                                aria-label={`Open quest ${dueQuest.n}: ${dueQuest.title}`}
                              >
                                Quest {dueQuest.n}
                              </a>
                            )}
                            {t.from && (
                              <a
                                className="todo-link"
                                href={`#w/${project.id}/chat/${t.from}`}
                                aria-label={`Open message for: ${t.text}`}
                              >
                                From message
                              </a>
                            )}
                          </small>
                        )}
                      </div>

                      {!archived && (
                        <button
                          ref={el => {
                            if (el) moreRefs.current.set(t.id, el)
                            else moreRefs.current.delete(t.id)
                          }}
                          type="button"
                          className="todo-more"
                          aria-label={`More actions for ${t.text}`}
                          aria-expanded={isMenuOpen}
                          aria-controls={`todo-menu-${t.id}`}
                          disabled={!connected}
                          onClick={() => setMenuId(prev => (prev === t.id ? undefined : t.id))}
                        >
                          <Icon name="more" size={18} />
                        </button>
                      )}
                    </div>

                    {isMenuOpen && (
                      <div
                        id={`todo-menu-${t.id}`}
                        className="todo-actions"
                        role="group"
                        aria-label={`Actions for ${t.text}`}
                        onKeyDown={e => onMenuKeyDown(t.id, e)}
                      >
                        {idx > 0 && (
                          <Button feelKind={false}
                            type="button"
                            className="todo-act"
                            disabled={!connected}
                            onClick={() => {
                              if (dispatch({ id: t.id, top: true })) {
                                feel("switch")
                                setMenuId(undefined)
                              }
                            }}
                          >
                            Move to top
                          </Button>
                        )}
                        <Button feelKind={false}
                          type="button"
                          className="todo-act"
                          disabled={!connected}
                          onClick={() => startEdit(t)}
                        >
                          Edit
                        </Button>
                        <Sure
                          className="todo-act todo-drop"
                          ask="Drop it?"
                          onYes={() => {
                            if (dispatch({ id: t.id, state: "dropped" })) {
                              feel("close")
                              setMenuId(undefined)
                            }
                          }}
                        >
                          Drop
                        </Sure>
                      </div>
                    )}
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {done.length > 0 && (
        <details className="todo-done">
          <summary className="todo-done-sum">
            <Icon name="down" size={16} />
            <span className="todo-done-label">Done</span>
            <span className="todo-done-count">{done.length}</span>
          </summary>
          <ul className="todo-done-list" aria-label="Done to-dos from the last week">
            {done.map(t => {
              const stateWord = t.state === "dropped" ? "Dropped" : "Done"
              const reason = sayTodoClosed(t)
              const showReason = reason && reason.toLowerCase() !== stateWord.toLowerCase()
              return (
                <li key={t.id} className="todo-done-row" data-todo={t.id} data-state={t.state}>
                  <div className="todo-done-body">
                    <p className="todo-done-text">{t.text}</p>
                    <small className="todo-done-meta">
                      <span className="todo-done-state" data-state={t.state}>{stateWord}</span>
                      {showReason && <span className="todo-done-why">{reason}</span>}
                    </small>
                  </div>
                  {!archived && (
                    <Button feelKind={false}
                      type="button"
                      className="todo-putback"
                      disabled={!connected || full}
                      title={full ? `The list is full (${MAX_OPEN_TODOS} open)` : "Put back on the open list"}
                      onClick={() => {
                        if (dispatch({ id: t.id, state: "open" })) feel("switch")
                      }}
                    >
                      Put back
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </div>
  )
}

/** Live To-do tab inside a workspace's board. */
export function TodoTab({ project }: { project: Project }) {
  const { owner, todo, quest, connected } = useLiveSlice(s => ({ owner: isOwner(s.me), todo: s.todo, quest: s.quest, connected: s.state === "open" }))
  if (!owner) return null
  return (
    <TodoListView
      project={project}
      todos={todo}
      quests={quest}
      guest={false}
      connected={connected}
    />
  )
}
