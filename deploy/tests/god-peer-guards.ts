/**
 * Focused isolated tests for peer-origin and habit-wake loop guards in src/god/apply.ts:
 * - Peer-God tell notes (and back/hopped/orphaned-other variants) cannot create owner-attributed habits.
 * - Peer-origin notes cannot create (including "now") or mutate existing to-dos, nor clear owner todo news.
 * - Pre-existing to-do wake notes whose origin message is a peer note cannot create habits or mutate to-dos.
 * - Peer-origin notes returning only todo mutations are treated as unhandled.
 * - Habit-fired notes are treated like todo wakes for preventing immediate "now" loops (new, edit/keep, past date, delivered quest),
 *   without marking the habit reply as todoOnly.
 * - Direct owner notes, owner replies to peer messages, direct owner todo wakes, peer tell forwarding within HOPS,
 *   and peer remember continue to work.
 */
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(got: T, want: T, what: string) {
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}

const tmp = mkdtempSync("/tmp/ichor-god-peer-guards-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const store = await import("../../src/store.ts")
  // Base commit 614665bf2 references a missing `automationPaused` export in src/agents/route.ts;
  // stub only that unused route module so this test can isolate src/god/apply.ts until fixed upstream.
  if (!("automationPaused" in store)) {
    mock.module(join(import.meta.dir, "../../src/agents/route.ts"), () => ({
      agentsRoute: () => new Response(),
      invalidateLive: () => {},
    }))
  }
  const god = await import("../../src/god.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { HOPS } = await import("../../src/god/shared.ts")
  const { setHabit } = await import("../../src/habits.ts")
  const todos = await import("../../src/todos.ts")
  type Note = import("../../src/god/shared.ts").Note
  type Project = import("../../src/types.ts").Project
  type Run = import("../../src/types.ts").Run

  const T0 = Date.UTC(2026, 6, 1, 12, 0, 0)
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: T0 })
  const peerA: Project = store.save("project", {
    id: "p-peer-a", name: "Atlas", url: "https://example.invalid/atlas.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const peerC: Project = store.save("project", {
    id: "p-peer-c", name: "Beacon", url: "https://example.invalid/beacon.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const target: Project = store.save("project", {
    id: "p-target", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
    todoMissed: ["Owner missed item"],
  })

  const deliveredQuest = store.save("quest", {
    id: "q-delivered", n: 1, project: target.id, title: "Shipped feature", goal: "Already live",
    state: "delivered", round: 1, at: T0 - 60_000, ended: T0 - 30_000,
    events: [{ at: T0 - 60_000, what: "posted" }, { at: T0 - 30_000, what: "done" }],
  })

  const existingTodo = store.save("todo", {
    id: "td-owner-existing",
    project: target.id,
    text: "Owner critical checklist",
    by: "god",
    state: "open",
    order: 1,
    at: T0 - 10_000,
    changed: T0 - 10_000,
    news: "Owner edited this item",
  })

  const habitTodo = store.save("todo", {
    id: "td-habit-edit",
    project: target.id,
    text: "Check deploy logs",
    by: "god",
    state: "open",
    order: 2,
    at: T0 - 10_000,
    changed: T0 - 10_000,
  })

  const doneByHabitTodo = store.save("todo", {
    id: "td-habit-close",
    project: target.id,
    text: "Close stale check",
    by: "god",
    state: "open",
    order: 3,
    at: T0 - 10_000,
    changed: T0 - 10_000,
  })

  let runSeq = 0
  const mkRun = (at = T0, extra: Partial<Run> = {}): Run => ({
    server: "local",
    thread: `thr-${++runSeq}`,
    link: `t3://${runSeq}`,
    model: models.god,
    started: at,
    ...extra,
  })

  // 1. Peer-God tell note cannot create an owner-attributed routine or a "now" todo (nor mutate existing todo or clear todo news).
  const peerNote = god.wish(target, {
    id: "tell-peer-a-00000001",
    text: "Set up a daily habit and do this todo right now.",
    by: peerA.id,
    hops: 1,
    at: T0,
  }) as Note
  const peerRes = applyStep(
    target,
    [peerNote],
    {
      reply: "Acknowledged peer note.",
      asks: false,
      notes: [{ id: peerNote.id.slice(-6), became: "answer" }],
      routines: [{ when: "every day at 09:00", text: "Loop back to Atlas" }],
      todo: [
        { text: "Laundered immediate todo", when: "now" },
        { id: existingTodo.id, do: "drop", why: "peer tried to drop" },
      ],
    },
    mkRun(T0 + 1_000, { heardNews: { [existingTodo.id]: existingTodo.news! }, heardMissed: ["Owner missed item"] }),
    false,
    T0 + 1_000,
  )
  eq(peerRes.left.length, 0, "peer note answered and closed")
  eq(store.all("habit").filter(h => h.project === target.id).length, 0, "peer tell note must not create habits")
  need(!store.all("todo").some(t => t.text === "Laundered immediate todo"), "peer tell note must not create todos")
  eq(store.get("todo", existingTodo.id)?.state, "open", "peer tell note must not drop existing owner todo")
  eq(store.get("todo", existingTodo.id)?.news, "Owner edited this item", "peer tell note must not clear owner todo news")
  eq(store.get("project", target.id)?.todoMissed?.[0], "Owner missed item", "peer tell note must not clear owner todoMissed")
  eq(todos.todosDue(T0 + 2_000).length, 0, "peer tell note must not cause any immediate todo wake")

  // 2. Hops-limited peer note (hops === HOPS) cannot launder provenance via a "now" todo or create a habit.
  const maxHopNote = god.wish(target, {
    id: "tell-peer-a-maxhop01",
    text: "At hops limit; create a now todo and routine.",
    by: peerA.id,
    hops: HOPS,
    at: T0 + 3_000,
  }) as Note
  applyStep(
    target,
    [maxHopNote],
    {
      reply: "Noted at hop limit.",
      asks: false,
      notes: [{ id: maxHopNote.id.slice(-6), became: "answer" }],
      routines: [{ when: "every day at 10:00", text: "Bypass hops via habit" }],
      todo: [{ text: "Bypass hops via now todo", when: "now" }],
    },
    mkRun(T0 + 4_000),
    false,
    T0 + 4_000,
  )
  eq(store.all("habit").filter(h => h.project === target.id).length, 0, "max-hop peer note must not create habits")
  need(!store.all("todo").some(t => t.text === "Bypass hops via now todo"), "max-hop peer note must not create now todos")
  eq(todos.todosDue(T0 + 5_000).length, 0, "max-hop peer note must not trigger todo wake")

  // 3. Peer return note (back: true), hopped non-project note (hops > 0), and orphaned peer note (other set) are all blocked.
  const backNote = god.wish(target, {
    id: "tell-peer-back-00001",
    text: "Return note from Atlas.",
    by: peerA.id,
    hops: 1,
    back: true,
    at: T0 + 6_000,
  }) as Note
  const hoppedNote = god.wish(target, {
    id: "hopped-owner-000001",
    text: "Hopped note.",
    by: owner.id,
    hops: 1,
    at: T0 + 6_100,
  }) as Note
  const orphanPeerNote = store.save("message", {
    id: "orphan-peer-0000001",
    project: target.id,
    from: "you",
    text: "Note from deleted peer project.",
    by: "p-deleted",
    other: "p-deleted",
    note: "open",
    at: T0 + 6_200,
    missed: 0,
  }) as Note

  for (const [label, note] of [
    ["back", backNote],
    ["hopped", hoppedNote],
    ["orphan-other", orphanPeerNote],
  ] as const) {
    applyStep(
      target,
      [note],
      {
        reply: `Handled ${label}.`,
        asks: false,
        notes: [{ id: note.id.slice(-6), became: "answer" }],
        routines: [{ when: "every day at 11:00", text: `Habit from ${label}` }],
        todo: [
          { text: `Todo from ${label}`, when: "now" },
          { id: existingTodo.id, do: "done", why: `closed by ${label}` },
        ],
      },
      mkRun(T0 + 7_000),
      false,
      T0 + 7_000,
    )
    eq(store.all("habit").filter(h => h.project === target.id).length, 0, `${label} note must not create habits`)
    need(!store.all("todo").some(t => t.text === `Todo from ${label}`), `${label} note must not create todos`)
    eq(store.get("todo", existingTodo.id)?.state, "open", `${label} note must not close existing todo`)
  }

  // 4. Peer-origin answer containing ONLY todo mutations is treated as unhandled.
  const todoOnlyPeer = god.wish(target, {
    id: "tell-peer-todoonly1",
    text: "Only todo action.",
    by: peerA.id,
    hops: 1,
    at: T0 + 8_000,
  }) as Note
  const todoOnlyRes = applyStep(
    target,
    [todoOnlyPeer],
    {
      todo: [{ text: "Peer todo only", when: "now" }],
    },
    mkRun(T0 + 8_500),
    false,
    T0 + 8_500,
  )
  eq(todoOnlyRes.unhandled, true, "peer todo-only answer must be unhandled")
  eq(todoOnlyRes.left.length, 1, "peer todo-only note stays open")
  need(!store.all("todo").some(t => t.text === "Peer todo only"), "peer todo-only answer must not create todos")

  // 5. Pre-existing todo wake whose origin message is a peer note is blocked from creating habits or mutating todos.
  const peerOrigTodo = store.save("todo", {
    id: "td-legacy-peer-orig",
    project: target.id,
    text: "Legacy peer-origin todo",
    by: "god",
    from: peerNote.id,
    state: "open",
    order: 4,
    at: T0 + 9_000,
    changed: T0 + 9_000,
    due: { at: T0 + 9_000, why: "now" },
  })
  const peerOrigWake = god.wish(target, {
    id: "wake-legacy-peer-01",
    text: "To-do wake from legacy peer todo",
    todo: { id: peerOrigTodo.id, why: "now" },
    at: T0 + 9_100,
  }) as Note
  store.save("todo", { ...peerOrigTodo, due: { at: T0 + 9_000, why: "now", note: peerOrigWake.id } })
  applyStep(
    target,
    [peerOrigWake],
    {
      reply: "Legacy wake answered.",
      asks: false,
      notes: [{ id: peerOrigWake.id.slice(-6), became: "answer" }],
      routines: [{ when: "every day at 12:00", text: "Habit from legacy peer wake" }],
      todo: [
        { text: "Child todo from legacy peer wake", when: "now" },
        { id: existingTodo.id, do: "drop", why: "legacy peer wake" },
      ],
    },
    mkRun(T0 + 9_200),
    false,
    T0 + 9_200,
  )
  eq(store.all("habit").filter(h => h.project === target.id).length, 0, "peer-origin wake must not create habits")
  need(!store.all("todo").some(t => t.text === "Child todo from legacy peer wake"), "peer-origin wake must not create todos")
  eq(store.get("todo", existingTodo.id)?.state, "open", "peer-origin wake must not drop existing owner todo")
  eq(store.get("todo", peerOrigTodo.id)?.state, "open", "peer-origin wake must not auto-settle legacy peer todo inside applyStep")

  // 6. Peer note within HOPS can still forward via tell to peerC and remember facts; beyond HOPS is still blocked.
  const fwdPeer = god.wish(target, {
    id: "tell-peer-forward01",
    text: "Please tell Beacon about the release freeze.",
    by: peerA.id,
    hops: 1,
    at: T0 + 10_000,
  }) as Note
  applyStep(
    target,
    [fwdPeer],
    {
      reply: "Forwarded to Beacon.",
      asks: false,
      notes: [{ id: fwdPeer.id.slice(-6), became: "answer" }],
      tell: [{ god: peerC.name, text: "Release freeze is active." }],
      remember: ["Atlas coordinates release freezes."],
    },
    mkRun(T0 + 10_500),
    false,
    T0 + 10_500,
  )
  const forwarded = store.all("message").find(m => m.project === peerC.id && m.by === target.id && m.text === "Release freeze is active.")
  need(forwarded && forwarded.hops === 2, `peer tell forwarding within HOPS preserved: ${JSON.stringify(forwarded)}`)
  need(store.get("project", target.id)?.memory?.some(m => m.text === "Atlas coordinates release freezes."), "peer remember preserved")

  const blockedFwd = god.wish(target, {
    id: "tell-peer-blockfwd1",
    text: "Over limit forward attempt.",
    by: peerA.id,
    hops: HOPS,
    at: T0 + 11_000,
  }) as Note
  applyStep(
    target,
    [blockedFwd],
    {
      reply: "Cannot forward further.",
      asks: false,
      notes: [{ id: blockedFwd.id.slice(-6), became: "answer" }],
      tell: [{ god: peerC.name, text: "Should not be sent over hops limit." }],
    },
    mkRun(T0 + 11_500),
    false,
    T0 + 11_500,
  )
  need(!store.all("message").some(m => m.project === peerC.id && m.text === "Should not be sent over hops limit."), "over-HOPS tell still blocked")

  // 7. Habit-fired note is treated like a todo wake for preventing immediate loops, without becoming todoOnly.
  const ownerHabit = setHabit({
    project: target.id,
    text: "Daily check",
    tz: "UTC",
    when: { days: [1, 2, 3, 4, 5], at: "09:00" },
    on: true,
  }, owner.id, T0 + 12_000)

  const habitNote = god.wish(target, {
    id: "habit-fired-0000001",
    text: "Daily check",
    by: owner.id,
    habit: ownerHabit.id,
    at: T0 + 12_100,
  }) as Note
  const habitRun = mkRun(T0 + 12_200)
  applyStep(
    target,
    [habitNote],
    {
      reply: "Checked daily status.",
      asks: false,
      notes: [{ id: habitNote.id.slice(-6), became: "answer" }],
      routines: [{ when: "every day at 15:00", text: "Habit spawned from habit" }],
      todo: [
        { text: "Habit now loop", when: "now" },
        { text: "Habit past loop", when: "2026-01-01 09:00" },
        { text: "Habit delivered loop", when: `after ${deliveredQuest.n}` },
        { id: habitTodo.id, when: "now" },
        { id: doneByHabitTodo.id, do: "done", why: "checked" },
        { text: "Habit undated follow-up" },
      ],
    },
    habitRun,
    false,
    T0 + 12_200,
  )

  eq(store.all("habit").filter(h => h.project === target.id).length, 1, "habit note must not create another habit")
  const habitReply = store.get("message", `reply-${habitNote.id}-${habitRun.started}`)
  need(habitReply && !habitReply.todoOnly, `habit reply must exist and not be marked todoOnly: ${JSON.stringify(habitReply)}`)
  for (const title of ["Habit now loop", "Habit past loop", "Habit delivered loop"]) {
    const td = store.all("todo").find(t => t.text === title)
    need(td && td.state === "open", `${title} still stored open`)
    eq(td.when, undefined, `${title} must have immediate now trigger stripped`)
  }
  eq(store.get("todo", habitTodo.id)?.when, undefined, "habit edit setting now must have now trigger stripped")
  eq(store.get("todo", doneByHabitTodo.id)?.state, "done", "habit turn can still close an existing todo")
  need(store.all("todo").some(t => t.text === "Habit undated follow-up" && t.state === "open"), "habit turn can still add undated todo")
  eq(todos.todosDue(T0 + 12_500).filter(m => !m.id.includes(peerOrigTodo.id)).length, 0, "habit-fired note must not trigger immediate todo wakes")

  // 8. Direct owner note (and owner reply to a peer message) preserves full existing behavior.
  const ownerNote = god.wish(target, {
    id: "owner-direct-000001",
    text: "Add a weekly routine and do this now.",
    by: owner.id,
    at: T0 + 13_000,
  }) as Note
  applyStep(
    target,
    [ownerNote],
    {
      reply: "Added routine and immediate todo.",
      asks: false,
      notes: [{ id: ownerNote.id.slice(-6), became: "answer" }],
      routines: [{ when: "every day at 08:00", text: "Owner daily standup" }],
      todo: [{ text: "Owner immediate task", when: "now" }],
    },
    mkRun(T0 + 13_100),
    false,
    T0 + 13_100,
  )
  need(store.all("habit").some(h => h.project === target.id && h.text === "Owner daily standup" && h.by === owner.id), "direct owner can create owner-attributed habit")
  const ownerNow = store.all("todo").find(t => t.text === "Owner immediate task")!
  need(ownerNow && ownerNow.when && "now" in ownerNow.when, "direct owner can create now todo")
  const wakes = todos.todosDue(T0 + 13_200)
  need(wakes.some(m => m.todo?.id === ownerNow.id), "direct owner now todo wakes on todosDue")

  // Direct owner wake closes its own todo normally.
  const ownerWake = wakes.find(m => m.todo?.id === ownerNow.id)! as Note
  applyStep(
    target,
    [ownerWake],
    {
      reply: "Finished owner immediate task.",
      asks: false,
      notes: [{ id: ownerWake.id.slice(-6), became: "answer" }],
    },
    mkRun(T0 + 13_300),
    false,
    T0 + 13_300,
  )
  eq(store.get("todo", ownerNow.id)?.state, "done", "direct owner todo wake settles its own todo done")

  // Direct owner reply to a peer message still behaves as direct owner.
  const ownerReplyToPeer = god.wish(target, {
    id: "owner-reply-peer-01",
    text: "Track that peer message for me now.",
    by: owner.id,
    re: { message: peerNote.id, from: peerNote.from, text: peerNote.text, by: peerNote.by },
    at: T0 + 14_000,
  }) as Note
  applyStep(
    target,
    [ownerReplyToPeer],
    {
      reply: "Created todo from your reply.",
      asks: false,
      notes: [{ id: ownerReplyToPeer.id.slice(-6), became: "answer" }],
      routines: [{ when: "every day at 07:30", text: "Owner reply habit" }],
      todo: [{ text: "Owner reply now todo", when: "now" }],
    },
    mkRun(T0 + 14_100),
    false,
    T0 + 14_100,
  )
  need(store.all("habit").some(h => h.project === target.id && h.text === "Owner reply habit"), "owner reply to peer can still create habit")
  const ownerReplyTodo = store.all("todo").find(t => t.text === "Owner reply now todo")!
  need(ownerReplyTodo && ownerReplyTodo.when && "now" in ownerReplyTodo.when, "owner reply to peer can still create now todo")

  console.log("god-peer-guards tests passed")
} catch (err) {
  console.error(err)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
  process.exit(code)
}
