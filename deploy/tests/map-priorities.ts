/** Desktop Atlas panel with the same quest, to-do and permission inputs as the live page. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest, Todo, User } from "../../src/types.ts"
import { MapPrioritiesView } from "../../src/web/atlas/map-priorities.tsx"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { needsEntries } from "../../src/web/atlas/needs.tsx"
import { NOW, project } from "../made-up.ts"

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
  questions: [{ id: "a", at: NOW, n: 1, parts: [{ text: "Which theme?", choices: ["A", "B"] }],
    who: "leader", server: "north", thread: "leader", kind: "asked", about: "other", state: "open" }],
}
const open = [quest(2, "working"), quest(3, "stuck"), quest(4, "asking"), quest(5, "posted")]
const ended = [quest(6, "delivered"), quest(7, "stopped"), { ...quest(8, "asking"), project: "other" }]

function render(quests: Quest[], opts: { project?: Project; todos?: Todo[]; me?: User; connected?: boolean } = {}) {
  const p = opts.project ?? project
  const model = atlasModel({ project: p, quests, tasks: [], leaders: [], messages: [], now: NOW,
    sending: [{ id: "draft", person: me.id, chat: p.id, target: { project: p.id }, text: "Pending wish", at: NOW, files: [] }] })
  const needs = needsEntries(p, quests, [], NOW)
  return renderToStaticMarkup(createElement(MapPrioritiesView, {
    model, project: p, me, todos, quests, needs, connected: true, onSelectQuest() {}, ...opts,
  }))
}
const rows = (html: string) => [...html.matchAll(/data-priority-id="([^"]+)"/g)].map(m => m[1])
const page = render([...ended, ...open])
assert.deepEqual(rows(page), ["q4", "q3", "q2"])
assert.deepEqual(rows(render([...open, question])), ["q1", "q4", "q3"])
assert.deepEqual(rows(render([...open, quest(9, "push?")])), ["q9", "q4", "q3"])
const chooseModel: Quest = { ...quest(10, "working"), wants: { tier: "party", model: "a", models: [{ model: "b" }] } }
assert.deepEqual(rows(render([...open, chooseModel])), ["q10", "q4", "q3"])
assert.deepEqual(rows(render([open[0]!, open[3]!, ...ended])), ["q2", "q5"])
assert.deepEqual(rows(render(ended)), [])
assert.match(page, /data-place="q4"/)
assert.doesNotMatch(page, /Pending wish|Hidden|Servers/)
assert.deepEqual([...page.matchAll(/data-todo="([^"]+)"/g)].map(m => m[1]), ["due", "base", "next"])
assert.match(page, /Due now/)
assert.match(page, /After quest 2/)
assert.match(page, /maxLength="200"/i)
for (const viewer of [{ ...me, role: "member" as const }, { ...me, role: "guest" as const }, undefined]) {
  const html = render(open, { me: viewer })
  assert.doesNotMatch(html, /Review the release|New to-do|Open all to-dos|data-todo=/)
}
const archived = render(open, { project: { ...project, archived: NOW } })
assert.match(archived, /Read only/)
assert.doesNotMatch(archived, /New to-do|Complete Review/)
const full = render(open, { todos: Array.from({ length: 20 }, (_, i) => ({ ...task, id: String(i) })) })
assert.match(full, /List full/)
assert.doesNotMatch(full, /New to-do/)
const empty = render(ended, { todos: [] })
assert.match(empty, /No open quests/)
assert.match(empty, /No open to-dos/)
const offline = render(open, { connected: false })
assert.match(offline, /Offline/)
assert.match(offline, /<button(?=[^>]*aria-label="Complete Review the release")[^>]*disabled/)
console.log("Atlas priorities passed. Private to-dos, schedules, limits, offline, archives, empty states, decisions before stuck and running quests.")
