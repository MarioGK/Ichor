/** Atlas progress and party badges follow the same quest facts as the quest page. */
import { strict as assert } from "node:assert"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest, Task } from "../../src/types.ts"
import { PartyProgress } from "../../src/web/atlas/party-progress.tsx"
import type { QuestGlance } from "../../src/web/game/types.ts"

const quest: Quest = {
  id: "quest", project: "workspace", n: 42, title: "Improve search",
  goal: "Make results easier to find", state: "working", round: 1, at: 1000,
}
const task: Task = {
  id: "task", n: 1, quest: quest.id, state: "done", title: "Find results",
  brief: "Find results", after: [], tries: 0,
}
const glance: QuestGlance = {
  id: quest.id, n: 42, title: quest.title, gets: quest.goal, tone: "run",
  state: "Being built", progress: 0.45, left: [], done: [], stats: [],
  now: [
    { key: "first", who: "Builder", kind: "builder", does: "Builds results", since: 1000 },
    { key: "second", who: "Builder", kind: "builder", does: "Builds filters", since: 1000 },
    { key: "third", who: "Angel", kind: "judge", does: "Reviews results", since: 1000 },
  ],
}
const tasks: Task[] = [
  task,
  { ...task, id: "task-2", n: 2, state: "running" },
  { ...task, id: "foreign", quest: "other" },
]
const render = (q: Quest, withGlance?: QuestGlance) =>
  renderToStaticMarkup(createElement(PartyProgress, { quest: q, tasks, glance: withGlance }))

const active = render(quest, glance)
assert.match(active, /role="progressbar".*aria-valuenow="45"/)
assert.match(active, /1\/2 parts done/)
assert.match(active, /2 Builders/)
assert.match(active, /1 Angel/)
assert.match(active, /<svg class="icon"/)
assert.doesNotMatch(render({ ...quest, state: "paused" }, glance), /aria-label="Active party"/)
assert.match(render({ ...quest, state: "delivered" }), /role="progressbar".*aria-valuenow="100"/)
console.log("Atlas progress follows the quest percentage and counts only its own finished parts and active party.")
