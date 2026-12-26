import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { buildsOnNumbers } from "../../src/first.ts"
import { decideLine } from "../../src/line.ts"
import { say, taskSay } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"
import { leaders, NOW, project } from "../made-up.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-start-anyway-"))
process.env.ICHOR_HOME = home
process.env.TS_KEY = ""
process.env.ICHOR_TEST = "1"
try {
  await check()
} finally {
  rmSync(home, { recursive: true, force: true })
}

async function check() {
  const { save, all, get } = await import("../../src/store.ts")
  const { readTasks, act } = await import("../../src/quests.ts")
  const { QuestPageView } = await import("../../src/web/game/quest.tsx")
  const file = "src/report.ts"
  const explanation = "Continue without waiting for the quests it depends on. Tasks in this quest that change the same file still take turns."
  save("project", project)

  function plan(n: number, title: string, goal: string, paths: string[], running = false) {
    const q = save("quest", {
      id: `q${n}`, n, title, goal, project: project.id, state: "working", round: 1, at: NOW - 1000,
    })
    const tasks = readTasks(paths.map((path, i) => ({
      n: i + 1, title: `Part ${i + 1}`, brief: `Update ${path}`, files: [path],
    })))
    assert.equal(tasks.length, paths.length)
    for (const t of tasks) save("task", {
      ...t, id: `${q.id}-${t.n}`, quest: q.id, state: running ? "running" : "waiting", tries: running ? 1 : 0,
    })
    return q
  }

  const tasksOf = (q: Quest) => all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  function decision(q: Quest) {
    const line = all("quest").map(o => {
      const tasks = tasksOf(o)
      return {
        id: o.id, n: o.n, project: o.project, state: o.state, at: o.at,
        buildsOn: buildsOnNumbers(o), behind: o.behind, anyway: o.anyway, tasks: tasks.length,
        files: tasks.flatMap(t => t.files ?? []), begun: tasks.some(t => t.state !== "waiting"),
      }
    })
    return decideLine(line, { now: NOW, agentsFit: () => 8 }).find(d => d.id === q.id)
  }

  function page(q: Quest, target?: string, guest = false) {
    return renderToStaticMarkup(createElement(QuestPageView, {
      q, tasks: tasksOf(q), quests: all("quest"), allTasks: all("task"), project, leaders,
      users: [], media: [], guest, target, now: NOW, tell: () => true,
      backTo: `w/${project.id}/board`, backLabel: "Back to the quest board", backShort: "Board",
    }))
  }

  function checkFileWait(q: Quest) {
    const tasks = tasksOf(q)
    const second = tasks[1]!
    assert.equal(second.state, "waiting")
    assert.deepEqual(second.after, [1])
    assert.deepEqual(second.held, [{ n: 1, file }])
    assert.equal(taskSay(second, q, tasks).waits, `Waits for task 1 because both change ${file}.`)
  }

  function finishFirst(q: Quest) {
    const first = tasksOf(q)[0]!
    assert.deepEqual(first.after, [])
    save("task", { ...first, state: "running", tries: 1 })
    checkFileWait(q)
    save("task", { ...first, state: "done", tries: 1 })
    const tasks = tasksOf(q)
    const second = tasks[1]!
    assert.ok(second.after.every(n => tasks.some(t => t.n === n && t.state === "done")))
    assert.equal(taskSay(second, q, tasks).waits, "Ready to start when a server is free.")
  }

  function skipDependency(candidate: Quest) {
    const d = decision(candidate)
    assert.ok(d?.action === "named")
    assert.deepEqual(d.blockers, [1])
    const queued = save("quest", { ...candidate, behind: d.blockers })
    const status = say(queued, tasksOf(queued))
    assert.equal(status.group, "wait")
    assert.equal(status.now, "Comes after quest 1.")
    assert.ok(!page(queued).includes(">Start anyway<"))
    assert.ok(!page(queued, "details", true).includes(">Start anyway<"))
    const details = page(queued, "details")
    const block = details.match(/<details[^>]*data-target="details"[^>]*>([\s\S]*?)<\/details>/)?.[1]
    assert.ok(block?.includes('data-target="anyway"'))
    assert.match(block ?? "", /<button[^>]*><span[^>]*>Start anyway<\/span><\/button>/)
    assert.ok(block?.includes(explanation), `${queued.title} must explain which waits remain`)
    if (tasksOf(queued).length === 2) checkFileWait(queued)

    act(queued, "anyway")
    const changed = get("quest", queued.id)!
    assert.equal(changed.anyway, true)
    assert.ok(!page(changed, "details").includes(">Start anyway<"))
    assert.equal(decision(changed)?.action, "admit")
    return save("quest", { ...changed, behind: undefined })
  }

  plan(1, "Prepare data", "Load the data", ["src/data.ts"], true)
  plan(2, "Unrelated work", "Add report totals", [file], true)
  const onlyFile = plan(3, "File only", "Format the report", [file, file])
  assert.equal(decision(onlyFile)?.action, "admit")
  assert.ok(!page(onlyFile, "details").includes(">Start anyway<"))
  checkFileWait(onlyFile)
  finishFirst(onlyFile)

  const dependency = skipDependency(plan(4, "Dependency only", "Build on quest 1", ["src/chart.ts"]))
  assert.equal(taskSay(tasksOf(dependency)[0]!, dependency).waits, "Ready to start when a server is free.")
  const mixed = skipDependency(plan(5, "Mixed", "Build on quest 1", [file, file]))
  checkFileWait(mixed)
  finishFirst(mixed)
  console.log("PASS Start anyway in Details skips named waits and preserves task file order within each quest.")
}
