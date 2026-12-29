/** The God's own to-do list page (owner only, never shown in rooms or to guests). */
import { useMemo } from "react"
import { isOwner } from "../rights.ts"
import { doneTodos, dueCount, isDue, openTodos, sayTodoClosed } from "../todowords.ts"
import type { Message, Project, Quest, Todo, TodoLine } from "../types.ts"
import { useLiveSlice } from "./live.ts"
import { Icon, questPath, useNow } from "./ui.tsx"
import todoCss from "./todo.css" with { type: "text" }
import { injectStyleOnce } from "./style-once.ts"
import { MAX_OPEN_TODOS, formatTodoWhenUi, formatTodoDueWhyUi } from "./todo-display.ts"

export { MAX_OPEN_TODOS, MAX_TODO_TEXT, formatTodoTimeUi, formatTodoWhenUi, formatTodoDueWhyUi, toDateTimeLocalValue, parseDateTimeLocalValue } from "./todo-display.ts"

injectStyleOnce("todo", todoCss)
export const KEEP_DONE_MS = 7 * 86_400_000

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
  m: Pick<Message, "project" | "text" | "todo">,
  todos?: readonly Todo[],
): string {
  if (m.todo?.id && todos?.length) {
    const found = todos.find(t => t.project === m.project && t.id === m.todo!.id)
    if (found?.text.trim()) return found.text.trim()
  }
  const firstLine = (m.text || "").split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ""
  const cleaned = firstLine.replace(/^To-do\s+\[[^\]]+\]:\s*/i, "").trim()
  return cleaned || "To-do is due"
}

export type TodoListViewProps = {
  project: Project
  todos: readonly Todo[]
  quests: readonly Quest[]
  guest?: boolean
  connected?: boolean
  now?: number
}

export function TodoListView({
  project,
  todos,
  quests: allQuests,
  guest = false,
  connected = true,
  now: overrideNow,
}: TodoListViewProps) {
  const liveNow = useNow()
  const now = overrideNow ?? liveNow
  const archived = !!project.archived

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
  const quests = useMemo(
    () => allQuests.filter(q => q.project === project.id),
    [allQuests, project.id],
  )
  const full = open.length >= MAX_OPEN_TODOS
  if (guest) return null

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

      <p className="todo-quiet">
        {archived ? "This workspace is archived. The to-do list is read only."
          : "The God tracks your requests here. Ask in chat to make changes."}
      </p>
      {!connected && <p className="todo-quiet" role="status">Offline · Updates will appear when you reconnect.</p>}
      {full && !archived && (
        <p className="todo-full" role="status">The list is full ({MAX_OPEN_TODOS} open). Ask the God to review it.</p>
      )}

      {!open.length ? (
        <p className="todo-empty">
          Nothing on the God’s list yet. Promises, leftover parts of a wish, and things waiting for a quest appear here.
        </p>
      ) : (
        <ul className="todo-list" aria-label="Open to-dos">
          {open.map(t => {
            const due = isDue(t)
            const dueWhy = due ? formatTodoDueWhyUi(t.due, quests, project.live) : ""
            const whenUi = formatTodoWhenUi(t.when, quests, now)
            const dueQuest = t.due?.quest && t.due.quest !== whenUi?.quest?.id
              ? quests.find(q => q.id === t.due!.quest)
              : undefined
            return (
              <li
                key={t.id}
                className="todo-row"
                data-todo={t.id}
                data-due={due || undefined}
              >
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
