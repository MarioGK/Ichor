// Only the provider is scripted. The production page, sockets, orders and stores
// run in startIchor's child with its own temporary home and loopback database.
import { mock } from "bun:test"
import { appendFileSync } from "node:fs"
import { script } from "./tests/adaptive-fixtures.ts"
import type { Quest, Task } from "../src/types.ts"
import type { PlanDraft } from "../src/plan-draft.ts"

const home = process.env.ICHOR_HOME
if (!home?.startsWith("/tmp/ichor-page-") || process.env.ICHOR_EMPTY !== "1" ||
    !process.env.TS_URL?.startsWith("http://127.0.0.1:")) throw Error("Requires isolated startIchor")

mock.module("../src/god/brainstorm.ts", () => ({
  PlanningIssue: class extends Error {},
  checkEvidence: () => { throw Error("Unexpected Start") },
  async brainstorm(d: PlanDraft) {
    const { readPlanReply } = await import("../src/god/brainstorm-turn.ts")
    const f = script(d.turns[0]!.text, process.env.ADAPTIVE_TRACKER)
    const raw = d.turns.length === 1 ? f.plan : { ...f.plan, phase: "research", text: "Private continuation" }
    const reply = readPlanReply(d, JSON.stringify(raw))
    if (!reply) throw Error("Rejected private question")
    return reply
  },
}))

await import("../src/main.ts")
const { listen, get, save } = await import("../src/store.ts")
const { apply } = await import("../src/god.ts")
const { parseAsk, recordQuestion } = await import("../src/ask.ts")
const { createAskRunner } = await import("../src/ask-run.ts")
const { contentHash } = await import("../src/owner-action.ts")

// Drive the same delivery step as the engine. Only the thread endpoint is
// local. A successful send must pass the guard and produce a real run stamp.
const runner = createAskRunner<Quest, Task>({
  patient: async () => { throw Error("Unexpected thread lookup") },
  tellRun: async (run, payload, keep, opts) => {
    const body = await payload()
    if (!body || !opts?.answers || !await opts.guard?.()) return false
    const item = get("quest", "example")?.questions?.find(q => q.thread === run.thread)
    if (!item) throw Error("Unexpected agent thread")
    const text = typeof body === "string" ? body : body.text
    appendFileSync(home + "/receipts", JSON.stringify({ id: item.id, thread: run.thread, text }) + "\n")
    keep({ ...run, started: Date.now() })
    return true
  },
  voiceTurn: async (_run, _project, _ids, format) => format(""),
  halt: async () => {}, settle: async () => {}, over: r => ({ ...r, ended: Date.now() }),
  fresh: q => get("quest", q.id), tasksOf: () => [],
  serverOf: r => ({ id: r.server, ssh: null, on: true }),
  wakeQuest(questId) {
    queueMicrotask(() => void runner.attend(get("project", "lantern")!, { who: "leader", questId }))
  },
  wakeTask() {}, clearLook() {}, clearTaskWait() {},
  branchOf: () => "main", hash: contentHash, message: String, quietMs: 1000,
})

const handled = new Set<string>()
listen(change => {
  if (change.kind !== "message" || !("doc" in change)) return
  const m = change.doc
  if (m.from !== "you" || m.re || !m.text.startsWith("Give me ") || handled.has(m.id)) return
  handled.add(m.id)
  setTimeout(() => {
    const f = script(m.text, process.env.ADAPTIVE_TRACKER)
    const run = { thread: m.id, server: "local", model: "script", started: Date.now(), link: "" }
    if (f.index >= 6) {
      const parsed = parseAsk(f.quest)
      if (!parsed) throw Error("Rejected quest question")
      const quest = save("quest", { ...get("quest", "example")!, state: "planning", leader: run })
      recordQuestion(quest, { ...parsed, who: "leader", kind: "asked", run })
    } else {
      apply(get("project", m.project)!, [m], { ...f.god, notes: [{ id: m.id.slice(-6), became: "answer" }] }, run)
    }
  }, 10)
})
