/**
 * Board priorities test (ported from deploy/tests/map-priorities.ts).
 * Asserts against the board entry point (src/web/game/board.tsx) and board/priorities.tsx.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest, Todo, User } from "../../src/types.ts"
import { NOW, project } from "../made-up.ts"

const boardMod = await import("../../src/web/game/board.tsx")
assert.equal(typeof boardMod.WorkspacePrioritiesView, "function", "board.tsx must export WorkspacePrioritiesView")
assert.equal(typeof boardMod.importantQuests, "function", "board.tsx must export importantQuests")
const { QuestsView, WorkspacePrioritiesView, importantQuests } = boardMod

const me: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW }
const task: Todo = { id: "base", by: "you", order: 1, text: "Review the release", project: project.id, state: "open", at: NOW, changed: NOW }
const todos: Todo[] = [
  task,
  { ...task, id: "other", text: "Hidden project", project: "elsewhere" },
  { ...task, id: "closed", text: "Hidden done", state: "done" },
  { ...task, id: "dropped", text: "Hidden dropped", state: "dropped" },
  { ...task, id: "due", order: 3, text: "Check the build", due: { at: NOW, why: "now" } },
  { ...task, id: "next", order: 2, text: "Read the results", when: { after: "q2" } },
]

function quest(n: number, state: Quest["state"]): Quest {
  return { id: "q" + n, n, state, project: project.id, title: "Release " + n, goal: "Ship", round: 1, at: NOW }
}

const question: Quest = {
  ...quest(1, "working"),
  questions: [{
    id: "a",
    at: NOW,
    n: 1,
    parts: [{ text: "Which theme?", choices: ["A", "B"] }],
    who: "leader",
    server: "north",
    thread: "leader",
    kind: "asked",
    about: "other",
    state: "open",
  }],
}
const open = [quest(2, "working"), quest(3, "stuck"), quest(4, "asking"), quest(5, "posted")]
const ended = [quest(6, "delivered"), quest(7, "stopped"), { ...quest(8, "asking"), project: "other" }]

function render(quests: Quest[], opts: { project?: Project; todos?: Todo[]; me?: User; connected?: boolean; collapsible?: boolean; defaultOpen?: boolean } = {}) {
  const p = opts.project ?? project
  return renderToStaticMarkup(createElement(WorkspacePrioritiesView, {
    project: p,
    quests,
    tasks: [],
    todos: opts.todos ?? todos,
    me: "me" in opts ? opts.me : me,
    connected: opts.connected ?? true,
    now: NOW,
    collapsible: opts.collapsible,
    defaultOpen: opts.defaultOpen,
    onSelectQuest() {},
  }))
}

const rows = (html: string) => [...html.matchAll(/data-priority-id="([^"]+)"/g)].map(m => m[1])

// 1. Decision-first ordering via importantQuests and rendered rows
const page = render([...ended, ...open])
assert.deepEqual(rows(page), ["q4", "q3", "q2"])
assert.deepEqual(rows(render([...open, question])), ["q1", "q4", "q3"])
assert.deepEqual(rows(render([...open, quest(9, "push?")])), ["q9", "q4", "q3"])
const chooseModel: Quest = { ...quest(10, "working"), wants: { tier: "party", model: "a", models: [{ model: "b" }] } }
assert.deepEqual(rows(render([...open, chooseModel])), ["q10", "q4", "q3"])
assert.deepEqual(rows(render([chooseModel, quest(9, "push?"), quest(11, "asking")])), ["q11", "q10", "q9"])
assert.deepEqual(rows(render([open[0]!, open[3]!, ...ended])), ["q2", "q5"])
assert.deepEqual(rows(render(ended)), [])
assert.deepEqual(importantQuests(project, [...open, question], [], NOW).map(q => q.id), ["q1", "q4", "q3"])

// 2. Only resolve quest references in this workspace, including delivered quests.
const linked = render(ended, { todos: [
  { ...task, id: "local", due: { at: NOW, why: "live", quest: "q6" } },
  { ...task, id: "stale", due: { at: NOW, why: "live", quest: "q8" } },
  { ...task, id: "after", by: "god", text: "Follow up", when: { after: "q8" } },
  { ...task, id: "with", when: { with: "q8" } },
] })
assert.deepEqual([...linked.matchAll(/<small>([^<]+)<\/small><\/span>/g)].map(m => m[1]), [
  "Quest 6 is live", "Quest unavailable", "After quest", "Closes with quest",
])
assert.match(linked, /Follow up/)
assert.match(page, /Private to this workspace/)
assert.match(page, /The God picks up new to-dos when free/)
assert.doesNotMatch(page, /Separate from God follow-ups/)
assert.doesNotMatch(page, /Pending wish|Hidden|Servers/)
assert.deepEqual([...page.matchAll(/data-todo="([^"]+)"/g)].map(m => m[1]), ["due", "base", "next"])
assert.match(page, /Due now/)
assert.match(page, /After quest 2/)
assert.match(page, /maxLength="200"/i)

// 3. Owner-only access for private to-dos
for (const viewer of [{ ...me, role: "member" as const }, { ...me, role: "guest" as const }, undefined]) {
  const html = render(open, { me: viewer })
  assert.doesNotMatch(html, /Review the release|New to-do|Open all to-dos|data-todo=|Private to this workspace/)
}

// 4. Archive, full list, empty, offline states
const archived = render(open, { project: { ...project, archived: NOW } })
assert.match(archived, /Read only/)
assert.doesNotMatch(archived, /New to-do|Complete Review|picks up new to-dos/)

const full = render(open, { todos: Array.from({ length: 20 }, (_, i) => ({ ...task, id: String(i) })) })
assert.match(full, /List full/)
assert.doesNotMatch(full, /New to-do/)

const empty = render(ended, { todos: [] })
assert.match(empty, /No open quests/)
assert.match(empty, /No open to-dos/)

const offline = render(open, { connected: false })
assert.match(offline, /Offline/)
assert.match(offline, /<button(?=[^>]*aria-label="Complete Review the release")[^>]*disabled/)

// 5. Accessible disclosure closed by default on phones
const closed = render(open, { collapsible: true })
assert.match(closed, /<details class="gb-priority-disclosure"/)
assert.doesNotMatch(closed, /<details class="gb-priority-disclosure"[^>]*open=/)

// 6. Board entry point (QuestsView) exposes priorities for owner and excludes private controls for unauthorized readers
const boardOwner = renderToStaticMarkup(createElement(QuestsView, {
  quests: [...open, question],
  tasks: [],
  notes: [],
  todos,
  projects: [project],
  project,
  me,
  chosen: "",
  connected: true,
  now: NOW,
}))
assert.match(boardOwner, /class="gb-priority-disclosure"/)
assert.match(boardOwner, /Private workspace to-dos/)
assert.match(boardOwner, /Review the release/)

for (const unauthorized of [{ ...me, role: "member" as const }, { ...me, role: "guest" as const }, undefined]) {
  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [...open, question],
    tasks: [],
    notes: [],
    todos,
    projects: [project],
    project,
    me: unauthorized,
    guest: unauthorized?.role === "guest",
    chosen: "",
    connected: true,
    now: NOW,
  }))
  assert.doesNotMatch(boardHtml, /Private workspace to-dos|New to-do|data-todo=|Review the release/)
}

// 7. Draft retention across delayed saves and unmounts, 44px touch targets, 16px input, dark-only CSS, no atlas imports
const src = readFileSync(new URL("../../src/web/game/board/priorities.tsx", import.meta.url), "utf8")
assert.match(src, /useKeptText\(/)
assert.match(src, /setDraft\("",\s*submitted\)/)
assert.doesNotMatch(src, /from\s+["'][^"']*atlas\//)

const css = readFileSync(new URL("../../src/web/game/board/priorities.css", import.meta.url), "utf8")
assert.match(css, /min-height:\s*44px/)
const tokens = readFileSync(new URL("../../src/web/design/tokens.css", import.meta.url), "utf8")
assert.match(css, /\.gb-priority-todos input\s*\{[^}]*font-size:\s*var\(--size-4\)/)
assert.match(tokens, /--size-4:\s*16px;/)
assert.doesNotMatch(css, /prefers-color-scheme:\s*light|color-scheme:\s*light|data-theme=["']?light/)

console.log("Workspace priorities passed: decision-first ordering, owner-only private to-dos, draft retention, board entry point, and touch CSS.")
