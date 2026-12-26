import { join } from "node:path"
import { gitWait, wait } from "../../src/engine/waits.ts"
import { writeQuest } from "../../src/engine/record.ts"
import type { Quest, QuestHelp } from "../../src/types.ts"
import { ownerAnswer } from "../owner-fixture.ts"
import { askMod, needsMod, quests, scenario, store, type ScenarioContext } from "../trial-kit.ts"
import { need } from "../trial-root.ts"

function setup(c: ScenarioContext) {
  const requester = c.project()
  const p = c.project({ name: "Harbour" })
  const q = c.post(p, { by: requester.id, title: "Paint the dock", goal: "Paint the dock" })
  const current = () => store.get("quest", q.id)!
  const change = (patch: Partial<Quest>) => store.save("quest", { ...current(), ...patch })
  // Hold the next agent start while the real engine reconciles the saved state.
  change({ stepFails: { n: 1, until: Date.now() + 600_000 } })
  const remote = () => store.all("message").filter(m => m.project === requester.id)
  function check(count: number, notifications: number, localAsks = 0) {
    quests.tick()
    quests.tick()
    const reports = remote()
    need(reports.length === count, `Expected ${count} requester reports, got ${JSON.stringify(reports)}`)
    for (const m of reports) {
      need(!m.asks && !m.question && !m.text.includes("private"), "The report exposed a question or asked twice")
      need(m.text.includes(p.name) && m.text.includes(`#${q.n}`), "Missing workspace or quest")
    }
    const messages = store.all("message")
    const asks = messages.filter(m => m.project === p.id && m.asks)
    need(asks.length === localAsks, `Expected ${localAsks} local asks, got ${asks.length}`)
    const needs = needsMod.openNeeds({ quests: [current()], projects: [p, requester], messages, users: [] })
    need(needs.length === notifications && needs.every(n => n.project === p.id), JSON.stringify(needs))
  }
  function restart() {
    const ids = store.all("message").map(m => m.id).sort()
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { all, get, save } from "./src/store.ts"
      import { tick } from "./src/quests.ts"
      const q = get("quest", ${JSON.stringify(q.id)})
      if (!q) throw Error("Missing persisted quest")
      save("quest", { ...q, title: q.title + " again" })
      tick()
      tick()
      const ids = all("message").map(m => m.id).sort()
      if (JSON.stringify(ids) !== JSON.stringify(${JSON.stringify(ids)})) throw Error(JSON.stringify(ids))
      process.exit(0)
    `], { cwd: join(import.meta.dir, "../.."), env: { ...process.env } })
    need(child.exitCode === 0, `Restart changed messages: ${child.stderr.toString()}`)
  }
  return { current, change, check, restart }
}

await scenario("silent god owner review and push approval each report once", async c => {
  const { change, check, restart } = setup(c)
  change({ state: "asking" })
  check(1, 1)
  change({ title: "Paint the whole dock" })
  check(1, 1)
  restart()
  change({ state: "push?" })
  check(2, 1)
})

await scenario("silent god owner access returns after recovery while temporary Git waits stay silent", async c => {
  const { current, check, restart } = setup(c)
  wait(current(), { wait: "Storage offline", cause: "git" })
  check(0, 0)
  const access = gitWait("Permission denied (publickey).")
  wait(current(), access)
  check(1, 1, 1)
  restart()
  writeQuest(current(), { why: undefined }, { what: "on" })
  check(1, 0, 1)
  wait(current(), access)
  check(2, 1, 2)
})

await scenario("silent god owner overlapping agent questions survive restart and a new question follows an answer", async c => {
  const { current, check, restart } = setup(c)
  const ask = (task: number) => askMod.recordQuestion(current(), {
    who: "task", task, kind: "asked", about: "other",
    run: { thread: `builder-${task}`, server: "alpha", started: Date.now(), model: "trial", link: "" },
    parts: [{ text: "Which private colour?", choices: ["Blue", "Green"] }],
  }).question.id
  const first = ask(1)
  need(ask(1) === first, "Polling changed the question")
  check(1, 1, 1)
  ask(2)
  check(2, 2, 2)
  restart()
  need(ownerAnswer(current().id, first, "Blue", "owner").ok, "Answer refused")
  check(2, 1, 2)
  need(ask(1) !== first, "The second occurrence reused the old question")
  check(3, 2, 3)
  need(current().questions?.length === 3, "Duplicate local question")
})

await scenario("silent god owner stopped blocker, model choice and help question exclude automatic help", async c => {
  const { current, change, check } = setup(c)
  change({ behind: [42], behindStopped: [42] })
  check(1, 1)
  writeQuest(current(), { behind: undefined, behindStopped: undefined, why: undefined }, { what: "on" })
  wait(current(), { wait: "Choose a model", cause: "owner", wants: { tier: "party", model: "a", models: [{ model: "b" }] } })
  check(2, 1, 1)
  writeQuest(current(), { why: undefined }, { what: "on" })
  const help: QuestHelp = {
    n: 1, total: 1, reasons: [], state: "looking",
    case: { what: "slow", step: "prepare", key: "prepare", since: Date.now(), line: "Slow" },
  }
  change({ help })
  check(2, 0, 1)
  change({ help: { ...help, state: "asked", question: "Which private colour?" } })
  check(3, 1, 1)
})
