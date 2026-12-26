import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { Kept } from "../../src/quests.ts"
import { finishFakeThread, readFakeThread, scenario, setPause, t3Home } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

await scenario("absent send recovery", async c => {
  const p = c.project({ push: "alone" })
  const other = c.post(p, { title: "Open work", goal: "Stay open" })
  const q = c.post(p, { title: "Recover plan", goal: "Write result.txt" })
  c.act(q, "anyway")
  const plan = (title: string, waits: number[]) => json({
    summary: title, hard: 1, waits, tests: ["ok"], ask: false,
    tasks: [{ n: 1, title, brief: "Write result.txt", role: "builder", done_means: "ok", files: ["result.txt"], after: [] }],
  })
  let thread = "", refusal = ""
  const running = { status: "running" as const, text: "" }
  c.agent(byRole({
    leader: t => {
      if (!t.title.includes("Recover plan")) return running
      if (t.turn > 1) return running
      need(!thread, "The retry replaced the Leader")
      thread = t.thread
      refusal = `${t3Home}/threads/${thread}.json.refuse-send`
      writeFileSync(refusal, "0")
      return plan("Stale task", [other.n])
    },
    builder: running,
  }))
  const current = () => c.store.get("quest", q.id) as Kept
  const attempts = () => refusal && existsSync(refusal) ? Number(readFileSync(refusal, "utf8")) : 0
  const stillPlanning = () => {
    const now = current()
    need(now.state === "planning" && now.leader?.thread === thread && !now.plan && !c.tasks(q.id).length,
      `Old plan advanced: ${now.state}, tasks ${c.tasks(q.id).map(t => t.title)}`)
    return now
  }
  try {
    await c.waitUntil("a rejected send", () => attempts() > 0)
    const old = readFakeThread(thread)!
    need(old.runCount === 1 && old.status === "completed" && Array.isArray(old.messages) &&
      old.messages.length === 2 && old.messages[1]!.text.includes("Stale task"), "Rejection changed the original turn")
    console.log("Rejected send, original turn still readable:", thread, old.runCount)
    await c.waitUntil("another attempt after reading the old plan", () => {
      stillPlanning()
      return attempts() >= 2
    })
    const rejected = stillPlanning()
    need(!rejected.absentAsked && rejected.why?.includes("Trial rejected"), `Unexpected refusal: ${rejected.why}`)
    need(JSON.stringify(readFakeThread(thread)?.messages) === JSON.stringify(old.messages), "A refused send appended a message")
    rmSync(refusal)
    await c.waitUntil("request saved with the new run", () => stillPlanning().absentAsked)
    const sent = readFakeThread(thread)!
    need(sent.runCount === 2 && sent.status === "running" && current().leader?.seenCount === 1 && current().leader?.seen,
      "The request and previous turn were not saved together")

    // Show a delayed replica of turn one past the quiet time. A changed link proves the engine read it.
    const path = `${t3Home}/threads/${thread}.json`
    const show = (snapshot: unknown) => {
      writeFileSync(path + ".snapshot", JSON.stringify(snapshot))
      renameSync(path + ".snapshot", path)
    }
    setPause(0)
    const link = `t3://trial/${thread}/delayed`
    show({ ...old, link })
    try {
      await c.waitUntil("old turn held after quiet time", () => stillPlanning().leader?.link === link)
    } finally {
      show(sent)
    }
    finishFakeThread(thread, plan("Fresh task", []))
    await c.waitFor(q.id, x => x.state === "working")
    const tasks = c.tasks(q.id)
    const delivered = c.turns.filter(t => t.thread === thread && t.turn > 1)
    need(delivered.length === 1 && delivered[0]!.turn === 2 && delivered[0]!.message.includes(`Quest ${other.n} is not live`),
      "Expected one delivered request on the same thread")
    need(tasks.length === 1 && tasks[0]!.title === "Fresh task", "Expected only the fresh task")
    console.log("Delivered requests:", delivered.length, "accepted tasks:", tasks.map(t => t.title))
  } finally {
    if (refusal) rmSync(refusal, { force: true })
    for (const id of [q.id, other.id]) c.act(c.store.get("quest", id)!, "stop")
  }
})
