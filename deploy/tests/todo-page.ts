/**
 * SSR and pure unit checks for the God's To-do tab and chat lines:
 * - order of open to-dos, schedule labels, quest/message links, due marking and reasons
 * - tab badge number shown only when something is due, in blood red (never gold)
 * - folded Done section (closed by default, newest first, 7-day window, Done/Dropped reason, read-only)
 * - full list (20 open), empty list, archived read-only workspace, quiet sentence near form
 * - zero trace for guests and rooms (routes, resolveView, TodoListView, buildChatStream, TodoWakeLine)
 * - chat lines: compact To-do summary line expands to sentences + link, never breaks bubble grouping or
 *   counts as a new message; wake note renders as compact "Due: ..." line with note state and author "Ichor" in Open notes
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { liveProof } from "../../src/live-proof.ts"
import { dueCount } from "../../src/todowords.ts"
import type { Message, Project, Quest, Todo, User } from "../../src/types.ts"
import { resolveView } from "../../src/web/workspace-view.ts"
import { QuestsView } from "../../src/web/game/board.tsx"
import { buildChatStream, collectGoldItems, TodoChangeLine, TodoWakeLine } from "../../src/web/game/chat.tsx"
import { Tabs } from "../../src/web/game/kit.tsx"
import { messageAuthor } from "../../src/web/reply.tsx"
import { canSee, parseRoute, resolveRouteName } from "../../src/web/routes.ts"
import { firstNew, type SeenEntry } from "../../src/web/seen.ts"
import {
  formatTodoDueWhyUi,
  formatTodoWhenUi,
  KEEP_DONE_MS,
  MAX_OPEN_TODOS,
  parseDateTimeLocalValue,
  summarizeTodoLines,
  toDateTimeLocalValue,
  TodoListView,
  wakeTodoTitle,
} from "../../src/web/todo.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function hasText(html: string, text: string): boolean {
  return html.includes(text) || html.includes(escapeHtml(text))
}

const REPO = join(import.meta.dir, "..", "..")
const DAY = 86_400_000
const HOUR = 3_600_000
const NOW = new Date(2026, 11, 25, 10, 0, 0, 0).getTime()
const TOMORROW_0900 = new Date(2026, 11, 26, 9, 0, 0, 0).getTime()

const owner: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 30 * DAY }
const project: Project = {
  id: "p1",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}
const archivedProject: Project = { ...project, id: "p-arch", name: "Old Loom", archived: NOW - DAY }

const q11: Quest = {
  id: "q-11", n: 11, project: project.id, title: "Add weekly schedules", goal: "Schedules",
  state: "delivered", round: 1, at: NOW - 3 * DAY, ended: NOW - HOUR,
}
const q12: Quest = {
  id: "q-12", n: 12, project: project.id, title: "Export calendar feed", goal: "Calendar",
  state: "stopped", round: 1, at: NOW - 2 * DAY, ended: NOW - 30 * 60_000,
}
const q13: Quest = {
  id: "q-13", n: 13, project: project.id, title: "Add dark mode contrast pass", goal: "Contrast",
  state: "working", round: 1, at: NOW - 4 * HOUR,
}
const quests: Quest[] = [q11, q12, q13]

// --- 1. Pure formatting helpers ---

{
  need(formatTodoWhenUi({ now: true }, quests, NOW)?.label === "Now", "now label must be 'Now'")
  need(formatTodoWhenUi({ at: TOMORROW_0900 }, quests, NOW)?.label === "Tomorrow 09:00", `expected 'Tomorrow 09:00', got ${formatTodoWhenUi({ at: TOMORROW_0900 }, quests, NOW)?.label}`)
  const after11 = formatTodoWhenUi({ after: q11.id }, quests, NOW)
  need(after11?.label === "After quest 11" && after11.quest?.id === q11.id, "after quest label and link")
  const with12 = formatTodoWhenUi({ with: q12.id }, quests, NOW)
  need(with12?.label === "Closes with quest 12" && with12.quest?.id === q12.id, "with quest label and link")

  const due = { at: NOW, why: "live" as const, quest: q11.id }
  const address = "https://example.invalid/health", commit = "b".repeat(40)
  const verified = { ...q11, commit, liveProof: liveProof(commit, q11.ended!, address) }
  need(formatTodoDueWhyUi(due, quests) === "Quest 11 was delivered", "unverified delivery")
  need(formatTodoDueWhyUi(due, [verified], address) === "Quest 11 is live", "verified live delivery")
  need(formatTodoDueWhyUi(due, [verified], address + "?new") === "Quest 11 was delivered", "changed address")
  need(formatTodoDueWhyUi(due, [{ ...verified, report: { text: "Report", short: "Done", suggests: [] } }], address) === "Quest 11 was answered", "report")
  need(formatTodoDueWhyUi({ at: NOW, why: "stopped", quest: q12.id }, quests) === "Quest 12 was stopped", "stopped why")
  need(formatTodoDueWhyUi({ at: NOW, why: "now" }, quests) === "Due now", "now why")
  need(formatTodoDueWhyUi({ at: NOW, why: "time" }, quests) === "Time reached", "time why")
  need(formatTodoDueWhyUi({ at: NOW, why: "old" }, quests) === "Open for 3 days without a date", "old why")

  need(
    summarizeTodoLines([
      { what: "added", text: "One" },
      { what: "added", text: "Two" },
      { what: "done", text: "Three" },
    ]) === "To-do: added 2, done 1",
    "summarizeTodoLines must format 'To-do: added 2, done 1'",
  )

  const roundtrip = parseDateTimeLocalValue(toDateTimeLocalValue(TOMORROW_0900))
  need(roundtrip === TOMORROW_0900, `datetime-local roundtrip failed: ${roundtrip} !== ${TOMORROW_0900}`)

  const sampleWake: Message = {
    id: "m-wake-1", project: project.id, from: "you",
    text: "To-do [abc123]: Send the schedules\nWhy now: quest 11 is live.",
    todo: { id: "td-missing", why: "live" }, at: NOW, note: "open",
  }
  need(wakeTodoTitle(sampleWake) === "Send the schedules", "wakeTodoTitle strips To-do [tag]: prefix")
}

// --- 2. Routes & navigation (owner vs member vs guest, back labels) ---

{
  const rTodo = parseRoute("#w/p1/todo")
  need(rTodo.matched && rTodo.name === "workspace-todo" && rTodo.view === "todo", "w/p1/todo parses as workspace-todo")
  need(canSee("workspace-todo", false) && !canSee("workspace-todo", true) && !canSee("workspace-todo", false, true), "workspace-todo is owner-only")
  need(resolveRouteName(rTodo, true, { project: true }) === "home", "guest cannot open w/p1/todo")
  need(resolveRouteName(rTodo, false, { project: true }, true) === "home", "member cannot open w/p1/todo")

  const rRoomTodo = parseRoute("#r/r1/todo")
  need(!rRoomTodo.matched && rRoomTodo.name === "home", "r/r1/todo must not match any route")

  const lastViews = new Map<string, string>()
  const vTodo = resolveView({ route: rTodo, seen: true, guest: false, project, lastViews })
  need(vTodo.view === "board" && vTodo.showBoard, "app treats w/p1/todo as board on phone")

  const rQuest = parseRoute("#w/p1/quest/q-11")
  const vQuest = resolveView({ route: rQuest, seen: true, guest: false, project, lastViews })
  need(vQuest.backTo === "w/p1/todo" && vQuest.backLabel === "Back to To-do" && vQuest.backShort === "To-do", "quest back label returns to To-do")
}

// --- 3. Tab badge number only when due, never gold ---

{
  const openNoDue: Todo[] = [
    { id: "t1", project: project.id, text: "Check docs", by: "god", state: "open", order: 1, at: NOW - HOUR, changed: NOW - HOUR },
  ]
  const openWithDue: Todo[] = [
    ...openNoDue,
    { id: "t2", project: project.id, text: "Send the schedules", by: "god", state: "open", order: 2, at: NOW - HOUR, changed: NOW - HOUR, due: { at: NOW, why: "live", quest: q11.id } },
  ]

  const nNone = dueCount(openNoDue)
  const htmlNone = renderToStaticMarkup(createElement(Tabs, {
    items: [
      { id: "board", label: "Quests" },
      { id: "todo", label: "To-do", count: nNone > 0 ? nNone : undefined, tone: "run" as const },
      { id: "leaders", label: "Heroes" },
      { id: "tavern", label: "Tavern" },
      { id: "trophies", label: "Trophies" },
    ],
    value: "todo",
    onChange: () => {},
    label: "Board sections",
  }))
  need(!htmlNone.includes("gk-tab-count"), "tab must show NO number when nothing is due")

  const nDue = dueCount(openWithDue)
  const htmlDue = renderToStaticMarkup(createElement(Tabs, {
    items: [
      { id: "board", label: "Quests" },
      { id: "todo", label: "To-do", count: nDue > 0 ? nDue : undefined, tone: "run" as const },
      { id: "leaders", label: "Heroes" },
      { id: "tavern", label: "Tavern" },
      { id: "trophies", label: "Trophies" },
    ],
    value: "todo",
    onChange: () => {},
    label: "Board sections",
  }))
  need(htmlDue.includes('class="gk-tab-count" data-tone="run">1<'), "tab must show due count in blood red (run), not gold")
  need(!htmlDue.includes('data-tone="you"'), "To-do tab badge must never use gold (you)")
}

// --- 4. TodoListView: order, due reasons, links, Done fold, full, empty, archived, guest ---

{
  const todos: Todo[] = [
    // Intentionally out of order to prove sorting by `order`
    {
      id: "td-3", project: project.id, text: "Third item closes with quest 13", by: "god",
      from: "m-orig-3", state: "open", when: { with: q13.id }, order: 3, at: NOW - 3 * HOUR, changed: NOW - 3 * HOUR,
    },
    {
      id: "td-1", project: project.id, text: "First item sends schedules", by: "god",
      from: "m-orig-1", state: "open", when: { after: q11.id }, order: 1, at: NOW - 5 * HOUR, changed: NOW - 5 * HOUR,
      due: { at: NOW - 10 * 60_000, why: "live", quest: q11.id },
    },
    {
      id: "td-2", project: project.id, text: "Second item checks morning report", by: "you",
      state: "open", when: { at: TOMORROW_0900 }, order: 2, at: NOW - 4 * HOUR, changed: NOW - 4 * HOUR,
    },
    {
      id: "td-4", project: project.id, text: "Fourth item after stopped quest", by: "god",
      state: "open", when: { after: q12.id }, order: 4, at: NOW - 2 * HOUR, changed: NOW - 2 * HOUR,
      due: { at: NOW - 5 * 60_000, why: "stopped", quest: q12.id },
    },
    // Done items: newest first, and one older than 7 days must be hidden
    {
      id: "td-done-old-hidden", project: project.id, text: "Ended eight days ago", by: "god",
      state: "done", order: 10, at: NOW - 10 * DAY, changed: NOW - 8 * DAY, ended: NOW - KEEP_DONE_MS - HOUR, closed: "Done by the God",
    },
    {
      id: "td-done-older", project: project.id, text: "Earlier done item", by: "god",
      state: "dropped", order: 11, at: NOW - 4 * DAY, changed: NOW - 2 * DAY, ended: NOW - 2 * DAY, closed: "Dropped by the owner",
    },
    {
      id: "td-done-newest", project: project.id, text: "Newest done item", by: "god",
      state: "done", order: 12, at: NOW - 2 * DAY, changed: NOW - HOUR, ended: NOW - HOUR, closed: "Quest 11 is live",
    },
  ]

  const html = renderToStaticMarkup(createElement(TodoListView, { project, todos, quests, now: NOW }))
  const i1 = html.indexOf("First item sends schedules")
  const i2 = html.indexOf("Second item checks morning report")
  const i3 = html.indexOf("Third item closes with quest 13")
  const i4 = html.indexOf("Fourth item after stopped quest")
  need(i1 > 0 && i1 < i2 && i2 < i3 && i3 < i4, "open to-dos must render in strict order of `order`")

  need(html.includes('data-todo="td-1" data-due="true"'), "due to-do marked with data-due=true")
  need(hasText(html, "Quest 11 was delivered"), "due reason for a repository-only finish")
  need(hasText(html, "Quest 11 is live"), "stored closed reasons are unchanged")
  need(hasText(html, "Quest 12 was stopped"), "due reason 'Quest 12 was stopped' shown")
  need(hasText(html, "Tomorrow 09:00"), "future time formatted plainly")
  need(hasText(html, "Closes with quest 13"), "with quest formatted plainly")
  need(html.includes('href="#w/p1/quest/q-11"'), "quest link present")
  need(html.includes('href="#w/p1/chat/m-orig-1"'), "source message link present")
  need(!/<(?:input|button|form|select|textarea)\b/.test(html), "open and ended entries are read only")
  need(hasText(html, "Ask in chat to make changes."), "the owner can ask the God to make changes")

  // Folded Done section
  need(html.includes('<details class="todo-done">') && !html.includes('<details class="todo-done" open'), "Done section starts folded")
  const dNew = html.indexOf("Newest done item")
  const dOld = html.indexOf("Earlier done item")
  need(dNew > 0 && dOld > dNew, "Done section lists newest ended first")
  need(!html.includes("Ended eight days ago"), "Done section hides items older than a week")
  need(hasText(html, "Dropped by the owner"), "dropped reason shown")
  need(!hasText(html, "Put back"), "no direct reopen in Done")

  // Stale references from another workspace cannot direct the owner to its matching quest number.
  const foreign = { ...q11, id: "elsewhere-11", project: "elsewhere", title: "Other workspace report" }
  const crossed = renderToStaticMarkup(createElement(TodoListView, {
    project, quests: [...quests, foreign], now: NOW,
    todos: [
      { ...todos[0]!, when: { with: foreign.id } },
      { ...todos[1]!, when: { after: foreign.id }, due: undefined },
      { ...todos[2]!, when: undefined, due: { at: NOW, why: "live", quest: foreign.id } },
    ],
  }))
  need(!crossed.includes(foreign.title) && !crossed.includes(foreign.id), "stale schedule and due links must not open a quest from another workspace")
  need(crossed.includes("Quest unavailable") && !/quest 11|is live/i.test(crossed), "a foreign quest cannot supply a number or delivery reason")
  need(crossed.includes('data-todo="td-1"') && crossed.includes("Ask in chat"), "the owner can ask the God to repair the broken schedule")

  // Empty list
  const emptyHtml = renderToStaticMarkup(createElement(TodoListView, { project, todos: [], quests, now: NOW }))
  need(hasText(emptyHtml, "Nothing on the God’s list yet."), "empty state shows plain sentence")
  need(!emptyHtml.includes("todo-done"), "empty state shows no Done fold")

  // Full list (20 open)
  const twenty: Todo[] = Array.from({ length: MAX_OPEN_TODOS }, (_, i) => ({
    id: `td-full-${i}`, project: project.id, text: `Open item ${i + 1}`, by: "god",
    state: "open", order: i + 1, at: NOW - HOUR + i, changed: NOW - HOUR + i,
  }))
  const fullHtml = renderToStaticMarkup(createElement(TodoListView, { project, todos: twenty, quests, now: NOW }))
  need(hasText(fullHtml, "The list is full (20 open)"), "full list says plainly that the list is full")
  need(!fullHtml.includes("todo-add-btn"), "add form hidden when 20 open")

  // Archived workspace (read only)
  const archTodos = todos.map(t => ({ ...t, project: archivedProject.id }))
  const archHtml = renderToStaticMarkup(createElement(TodoListView, { project: archivedProject, todos: archTodos, quests, now: NOW }))
  need(hasText(archHtml, "read only"), "archived workspace says read only")
  need(!archHtml.includes("todo-add-btn") && !archHtml.includes("todo-tick") && !archHtml.includes("todo-more") && !archHtml.includes("todo-putback"), "archived workspace renders no edit/add/tick/drop/put-back controls")

  // Guest sees nothing
  const guestHtml = renderToStaticMarkup(createElement(TodoListView, { project, todos, quests, guest: true, now: NOW }))
  need(guestHtml === "", `guest must see nothing of TodoListView, got: ${guestHtml}`)
}

// --- 5. Chat lines: grouping preserved, not counted as new, wake line + Open notes author "Ichor" ---

{
  const m1: Message = { id: "m-g1", project: project.id, from: "god", text: "First god reply.", at: NOW - 60_000 }
  const mLine: Message = {
    id: "m-tdline",
    project: project.id,
    from: "god",
    text: "Added to-do: Send schedules · Added to-do: Check logs · Done to-do: Old task",
    todos: [
      { what: "added", text: "Send schedules" },
      { what: "added", text: "Check logs" },
      { what: "done", text: "Old task" },
    ],
    at: NOW - 50_000,
  }
  const m2: Message = { id: "m-g2", project: project.id, from: "god", text: "Second god reply right after.", at: NOW - 40_000 }
  const mAsk: Message = { id: "m-ask", project: project.id, from: "god", text: "Should we keep the old banner?", asks: true, at: NOW - 30_000 }
  const mWake: Message = {
    id: "m-wake",
    project: project.id,
    from: "you",
    text: "To-do [000001]: Send the schedules\nWhy now: quest 11 is live.",
    todo: { id: "td-w1", why: "live" },
    note: "open",
    at: NOW - 20_000,
  }

  // Owner chat stream
  const { stream } = buildChatStream({
    messages: [m1, mLine, m2, mAsk, mWake],
    quests,
    projects: [project],
    guest: false,
    meId: owner.id,
  })
  const eLine = stream.find(e => e.key === mLine.id)
  const eM2 = stream.find(e => e.key === m2.id)
  const eWake = stream.find(e => e.key === mWake.id)
  need(eLine?.kind === "todo-line", `m.todos must become kind 'todo-line', got ${eLine?.kind}`)
  need(eM2?.kind === "msg" && eM2.follows === true, "m.todos line must NOT break grouping of bubbles before/after it")
  need(eWake?.kind === "todo-wake", `m.todo wake note must become kind 'todo-wake', got ${eWake?.kind}`)

  // Wake message must not hide an unanswered God question in collectGoldItems
  const gold = collectGoldItems({ messages: [mAsk, mWake], quests: [], projects: [project], guest: false, meId: owner.id })
  need(gold.some(g => g.kind === "ask" && g.targetId === mAsk.id), "m.todo wake message must not cancel an open God ask")

  // m.todos line does not count as a new unread message in seen.ts
  const seenList: SeenEntry[] = [
    { key: m1.id, at: m1.at, message: m1 },
    { key: mLine.id, at: mLine.at, message: mLine },
  ]
  const unread = firstNew(seenList, m1.at, owner, [owner])
  need(unread.count === 0, `m.todos line must not count as a new message, got count=${unread.count}`)

  // TodoChangeLine closed and open rendering
  const closedLineHtml = renderToStaticMarkup(createElement(TodoChangeLine, { m: mLine, projectId: project.id }))
  need(hasText(closedLineHtml, "To-do: added 2, done 1"), "closed TodoChangeLine shows compact summary")
  need(!closedLineHtml.includes("Send schedules"), "closed TodoChangeLine hides detail sentences until tapped")
  need(!closedLineHtml.includes("gchat-msg"), "TodoChangeLine is not a bubble")

  const openLineHtml = renderToStaticMarkup(createElement(TodoChangeLine, { m: mLine, projectId: project.id, defaultOpen: true }))
  need(hasText(openLineHtml, "Send schedules") && hasText(openLineHtml, "Check logs") && hasText(openLineHtml, "Old task"), "expanded TodoChangeLine shows sentences")
  need(openLineHtml.includes('href="#w/p1/todo"'), "expanded TodoChangeLine links to To-do list")

  // TodoWakeLine rendering
  const wakeTodo: Todo = { id: "td-w1", project: project.id, text: "Send the schedules", by: "god", state: "open", order: 1, at: NOW - HOUR, changed: NOW - HOUR, due: { at: NOW - 20_000, why: "live", quest: q11.id, note: mWake.id } }
  const wakeHtml = renderToStaticMarkup(createElement(TodoWakeLine, { m: mWake, todos: [wakeTodo], projects: [project], quests, guest: false }))
  const crossedWake = { ...wakeTodo, project: "elsewhere", text: "Private in another workspace" }
  need(wakeTodoTitle(mWake, [crossedWake]) === "Send the schedules", "a stale wake must not display another workspace's private to-do")
  need(hasText(wakeHtml, "Due: Send the schedules"), "TodoWakeLine shows 'Due: Send the schedules'")
  need(hasText(wakeHtml, "Sent"), "TodoWakeLine shows its note state")
  need(!wakeHtml.includes("gchat-msg"), "TodoWakeLine is not an owner bubble")
  need(messageAuthor(mWake, { users: [owner], projects: [project], meId: owner.id }) === "Ichor", "messageAuthor for wake note is 'Ichor'")

  // Open notes in Board: author is "Ichor", not "You"
  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [],
    allQuests: quests,
    tasks: [],
    projects: [project],
    notes: [mWake],
    todos: [wakeTodo],
    users: [owner],
    me: owner,
    chosen: "",
    project,
    now: NOW,
  }))
  need(boardHtml.includes("<b>Ichor</b>"), "Open notes shows author 'Ichor' for a wake message")
  need(!boardHtml.includes("<b>You</b>"), "Open notes must not show 'You' for a wake message")
  need(hasText(boardHtml, "Due: Send the schedules"), "Open notes shows clean due title")

  // Guest and member see zero trace in chat
  const guestStream = buildChatStream({
    messages: [m1, mLine, mWake],
    quests,
    projects: [project],
    guest: true,
    meId: "u-guest",
  }).stream
  need(!guestStream.some(e => e.kind === "todo-line" || e.kind === "todo-wake"), "guest chat stream contains no to-do lines or wake notes")

  const memberStream = buildChatStream({
    messages: [m1, mLine, mWake],
    quests,
    projects: [project],
    guest: false,
    mine: undefined,
    meId: "u-member",
  }).stream
  need(!memberStream.some(e => e.kind === "todo-line" || e.kind === "todo-wake"), "member chat stream contains no to-do lines or wake notes")

  need(renderToStaticMarkup(createElement(TodoWakeLine, { m: mWake, todos: [wakeTodo], projects: [project], quests, guest: true })) === "", "TodoWakeLine hidden for guest")
}

// --- 6. Deferred stylesheet & dark-only / no-gold checks ---

{
  const page = readFileSync(join(REPO, "src/web/todo.tsx"), "utf8")
  need(page.includes('import todoCss from "./todo.css"') && page.includes('injectStyleOnce("todo", todoCss)'),
    "The To-do module must load its own stylesheet when opened")
  const css = readFileSync(join(REPO, "src/web/todo.css"), "utf8")
  need(!/--gold|--ask/.test(css), "src/web/todo.css must not use gold (--gold/--ask)")
  need(!/prefers-color-scheme:\s*light|data-theme=["']?light/.test(css), "src/web/todo.css must stay dark-only")
}

console.log("All todo-page checks passed.")
