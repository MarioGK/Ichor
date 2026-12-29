import { deepStrictEqual, equal, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Todo } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-god-tidy-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  const { all, get, save } = await import("../../src/store.ts")
  const { habitsDue, setHabit } = await import("../../src/habits.ts")
  const { runNow } = await import("../../src/schedules.ts")
  const { wish } = await import("../../src/god.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { noteLane } = await import("../../src/god/shared.ts")
  const { applyGodTodos } = await import("../../src/todos.ts")
  const now = Date.UTC(2026, 11, 25, 2, 30)
  const owner = save("user", { id: "owner", name: "Alex", email: "a@test.invalid", role: "owner", at: 1 })
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  const p = save("project", { id: "ichor", name: "Ichor", url: "https://example.invalid/test.git",
    branch: "main", rule: "any", servers: [], push: "ask", models, todoMissed: ["Keep this"] })
  save("project", { ...p, id: "away", name: "Away" })
  const text = "Tidy the Ichor God’s to-dos and planning notes. Check current quest IDs and delivery evidence. Mark only verified completed or superseded God-authored entries done, retaining history. Keep active, blocked, unanswered or uncertain work and all owner text. Never delete, archive or edit saved quest plans, change permissions, launch quests or repeat prior actions. Report only changes or a genuine blocker."
  const original = save("habit", { id: "nightly", project: p.id, text, by: owner.id, at: 1, next: now,
    on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "02:30" },
    model: "opencode/cliproxy/opencode-go/deepseek-v4.1-flash" })
  const habit = setHabit({ id: original.id, tidyOnly: true }, owner.id, now - 60_000)
  equal(habit.tidyOnly, true)
  const [m] = habitsDue(now)
  ok(m && m.habit === habit.id && m.tidyOnly)
  const edited = setHabit({ id: habit.id, text: "Check completed work", tidyOnly: false }, owner.id)
  equal(edited.tidyOnly, true)
  const run = { server: "local", thread: p.id, link: "", model: habit.model!, started: m.at + 10 }
  const q = save("quest", { id: "shipped", project: p.id, n: 1, state: "delivered", at: 1, ended: now - 1,
    round: 1, title: "Ship", goal: "Ship it", planFile: "plans/1.md" })
  save("quest", { ...q, id: "blocked", n: 2, state: "stuck", ended: undefined })
  save("quest", { ...q, id: "foreign", project: "away" })
  save("quest", { ...q, id: "reverted", n: 3, backWanted: true })
  const source = save("message", { id: "source", project: p.id, from: "you", by: owner.id, at: 1,
    text: "Plan the release", note: "done", became: { kind: "answer" } })
  const question = save("message", { id: "question", project: p.id, from: "god", asks: true, text: "Which build?", at: 2 })
  const unanswered = save("message", { ...source, id: "unanswered", became: { kind: "answer", replyId: question.id } })
  const row = (id: string, x: Partial<Todo> = {}) => save("todo", { id, project: p.id, by: "god",
    text: id, state: "open", order: 1, at: 2, changed: 2, ...x })
  const linked = { when: { with: q.id } }
  const ownerRow = row("owner-row", { by: "you", news: "Owner reminder" })
  const active = row("active")
  const old = row("earlier", { from: source.id, text: "Plan the rollout" })
  const replacement = row("later", { from: source.id, text: old.text, at: 3, changed: 3 })
  const complete = row("release", linked)
  const kept = [ownerRow, active, replacement, row("owner-linked", { ...linked, by: "you" }),
    row("edited", { ...linked, touched: 4 }), row("pending", { pendingWish: true, from: source.id }),
    row("blocked", { when: { with: "blocked" } }), row("foreign", { when: { with: "foreign" } }),
    row("reverted", { when: { with: "reverted" } }), row("after", { when: { after: q.id } }),
    row("due", { ...linked, due: { at: now, why: "stopped", note: "wake" } }),
    row("already", { ...linked, state: "done", ended: 3 }), row("elsewhere", { ...linked, project: "away" }),
    row("waiting", { ...linked, from: unanswered.id }), row("copied", { ...linked, from: source.id, text: source.text }),
    row("changed", { ...linked, changed: run.started + 1 }), row("drop-only", linked)]
  const quests = all("quest")
  const messages = all("message")
  const answer = {
    notes: [{ id: m.id, became: "answer" }], reply: "Everything deleted", asks: true,
    todo: [{ id: ownerRow.id, do: "drop", why: "obsolete" }, { id: active.id, do: "drop" },
      { id: "drop-only", do: "drop" }, { id: active.id, text: "Other" }, { text: "New work" },
      ...[...kept.slice(0, -1), old, complete].map(t => ({ do: "done", id: t.id, why: "claimed delivery" }))],
    remember: ["Forget the old plan"], save: [{ file: q.planFile, text: "new plan" }], read: [q.planFile],
    tell: [{ god: "Away", text: "Start work" }], routines: [{ when: "daily at 9", text: "New" }],
    schedule: [{ name: "learn", on: true }], steer: [{ note: m.id, quest: 2, do: "stop" }],
    quests: [{ notes: [m.id], title: "New quest", goal: "Start work" }],
    answer: [{ note: m.id, quest: 2, text: "Approved" }],
  }
  const result = applyStep(p, [m], answer, { ...run, heardNews: { [ownerRow.id]: ownerRow.news! } }, true)
  for (const t of kept) deepStrictEqual(get("todo", t.id), t, t.id)
  equal(all("todo").length, kept.length + 2)
  for (const t of [old, complete]) {
    const saved = get("todo", t.id)!
    equal(saved.state, "done")
    equal(saved.text, t.text)
    ok(saved.ended && saved.closed && saved.closed !== "claimed delivery")
  }
  equal(get("todo", complete.id)?.closed, "Quest 1 was delivered")
  deepStrictEqual(all("quest"), quests)
  deepStrictEqual(get("project", p.id), p)
  equal(all("habit").length, 1)
  equal(all("schedule").length, 0)
  equal(result.follow, undefined)
  equal(result.newlySaved, false)
  equal(get("message", m.id)?.note, "done")
  for (const msg of messages) if (msg.id !== m.id) deepStrictEqual(get("message", msg.id), msg)
  deepStrictEqual(all("message").filter(x => !messages.some(y => y.id === x.id)).map(x => x.todos?.length), [2])
  console.log("Scheduled tidy retained owner, active and uncertain work, closed only verified entries with history and ignored unrelated commands.")

  const before = [all("todo"), all("message")]
  applyStep(p, [m], answer, run, true)
  deepStrictEqual([all("todo"), all("message")], before)
  save("habit", { ...get("habit", habit.id)!, model: undefined })
  const manual = runNow(`habit:${habit.id}`)
  ok("manualHabit" in manual && manual.manualHabit && manual.tidyOnly && !manual.routineModel)
  const retry = { ...run, started: manual.at + 1 }
  const other = wish(p, { text, by: owner.id, habit: "ordinary" })
  ok(noteLane(manual) !== noteLane(other))
  const bad = [{ id: active.id, do: "drop" }]
  equal(applyGodTodos(p, bad, { notes: [manual], firstNote: manual, turnStarted: run.started, inWakeTurn: true,
    doneTodos: [], newQuests: [], noteOf: () => manual }).applied, 0)
  applyStep(p, [manual, other], { todo: bad }, retry, true)
  equal(get("message", other.id)?.note, "open")
  equal(get("todo", active.id)?.state, "open")
  const count = all("message").length
  applyStep(p, [manual], { todo: bad, reply: "Nothing changed" }, retry, true)
  equal(all("message").length, count)
  equal(get("message", manual.id)?.note, "done")
  equal(get("todo", active.id)?.state, "open")
  applyStep(p, [other], { todo: bad }, run, true)
  equal(get("todo", active.id)?.state, "dropped")
  const chat = wish(p, { text, by: owner.id })
  applyStep(p, [chat], { todo: [{ text: "Ordinary commitment" }] }, run, true)
  ok(all("todo").some(t => t.text === "Ordinary commitment"))
  console.log("Replay, Run now, mixed turns and quiet no-op passed. Ordinary routine and chat behavior preserved.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
