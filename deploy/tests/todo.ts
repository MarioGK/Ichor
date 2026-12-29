/**
 * Tests for the God's own to-do list engine: store, due scan, idempotent wakes, clean-up,
 * prompt/delta, owner orders, chat lines, multi-step dedup, and room/guest isolation.
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(got: T, want: T, what: string) {
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}

const tmp = mkdtempSync("/tmp/ichor-todo-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")
  const god = await import("../../src/god.ts")
  const store = await import("../../src/store.ts")
  const shared = await import("../../src/shared.ts")
  const member = await import("../../src/member.ts")
  const todos = await import("../legacy-todos.ts")
  const words = await import("../../src/todowords.ts")
  const searchMod = await import("../../src/search.ts")
  const pushMod = await import("../../src/push.ts")
  const needsMod = await import("../../src/needs.ts")
  const seenMod = await import("../../src/web/seen.ts")
  const chatSeen = await import("../../src/web/chat-seen.ts")
  const { setHabit } = await import("../../src/habits.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type Todo = import("../../src/types.ts").Todo
  type Run = import("../../src/types.ts").Run

  const DAY = 86_400_000
  const HOUR = 3_600_000
  const MIN = 60_000
  const T0 = Date.UTC(2026, 5, 1, 12, 0, 0) // 2026-06-01 12:00 UTC

  // --- 1. Prompt limits ---
  need(prompts.GOD.length <= 400 && prompts.GOD_LIMIT === 400, `GOD exceeded 400 chars: ${prompts.GOD.length}`)
  need(!prompts.ABILITIES.todo.includes("\n") && prompts.ABILITIES.todo.length <= 240 && prompts.TODO_ABILITY_LIMIT === 240,
    `todo ability line invalid (${prompts.ABILITIES.todo.length} chars): ${prompts.ABILITIES.todo}`)
  need(prompts.ABILITIES_LIMIT === 1100 && prompts.abilitiesText(prompts.ABILITIES_ORDER).length <= prompts.ABILITIES_LIMIT,
    `ABILITIES exceeded limit: ${prompts.abilitiesText(prompts.ABILITIES_ORDER).length} > ${prompts.ABILITIES_LIMIT}`)

  // --- 2. Pure helpers in src/todowords.ts ---
  {
    const mk = (id: string, order: number, extra: Partial<Todo> = {}): Todo => ({
      id, project: "p", text: `Task ${id}`, by: "god", state: "open", order, at: T0, changed: T0, ...extra,
    })
    const tOpen = mk("a", 2)
    const tDue = mk("b", 1, { due: { at: T0, why: "time" } })
    const tDone = mk("c", 0, { state: "done", due: { at: T0, why: "time" }, closed: "Quest 4 is live" })
    eq(words.isDue(tOpen), false, "open without due")
    eq(words.isDue(tDue), true, "open with due")
    eq(words.isDue(tDone), false, "done is never due")
    eq(words.dueCount([tOpen, tDue, tDone]), 1, "dueCount")
    eq(words.sortTodos([tOpen, tDue, tDone]).map(t => t.id).join(","), "c,b,a", "sortTodos by order")
    eq(words.sayTodoWhen({ now: true }), "now", "sayTodoWhen now")
    eq(words.sayTodoWhen({ at: T0 }, { tz: "UTC" }), "at 2026-06-01 12:00", "sayTodoWhen at")
    eq(words.sayTodoWhen({ after: "q1" }, { quest: () => ({ n: 11, title: "X" }) }), "after quest 11", "sayTodoWhen after")
    eq(words.sayTodoWhen({ with: "q1" }, { quest: () => ({ n: 11, title: "X" }) }), "with quest 11", "sayTodoWhen with")
    eq(words.sayTodoDue({ at: T0, why: "live", quest: "q1" }, { quest: () => ({ n: 11, title: "X" }) }), "quest 11 was delivered", "a number and title alone cannot certify a live release")
    eq(words.sayTodoDue({ at: T0, why: "stopped", quest: "q1" }, { quest: () => ({ n: 11, title: "X" }) }), "quest 11 was stopped", "sayTodoDue stopped")
    eq(words.sayTodoDue({ at: T0, why: "old" }), "open for 3 days without a date", "sayTodoDue old")
    eq(words.sayTodoClosed(tDone), "Quest 4 is live", "sayTodoClosed")
  }

  // --- Fixture setup ---
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const guest = store.save("user", { id: "u-guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
  const p: Project = store.save("project", {
    id: "p-main", name: "Lantern", url: "https://example.invalid/lantern.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const pOther: Project = store.save("project", {
    id: "p-other", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const pArch: Project = store.save("project", {
    id: "p-arch", name: "Dusty", url: "https://example.invalid/dusty.git", branch: "main",
    rule: "any", servers: [], push: "ask", models, archived: T0,
  })
  // Pin defaultZone to UTC for deterministic time parsing/formatting tests.
  setHabit({ project: p.id, text: "Daily ping", tz: "UTC", when: { days: [1], at: "08:00" }, on: false }, owner.id, T0)

  const mkRun = (started: number, extra: Partial<Run> = {}): Run => ({
    server: "local", thread: `thr-${started}`, link: `t3://test/${started}`, model: models.god, started, ...extra,
  })

  // --- 3. Wish of three parts with one quest; `with`, `after` by exact title, and undated ---
  {
    const mWish = god.wish(p, {
      text: "First build dark mode, then send the schedules once dark mode is live, and also review billing copy later.",
      by: owner.id,
      at: T0,
    })
    const left = god.apply(p, [mWish], {
      reply: "Started dark mode and noted the rest.",
      asks: false,
      notes: [{ id: mWish.id.slice(-6), became: "quest" }],
      quests: [{ title: "Add dark mode", goal: "Implement dark theme", notes: [mWish.id.slice(-6)] }],
      todo: [
        { text: "Track dark mode delivery", when: "with Add dark mode" },
        { text: "Send the schedules", when: "after Add dark mode" },
        { text: "Review billing copy", when: "unreadable-gibberish" },
        { text: `Secret ${["sk_live", "1234567890abcdef"].join("_")} token`, when: "now" }, // must be rejected by looksSecret
      ],
    }, mkRun(T0), T0)
    eq(left.length, 0, "wish note must close")

    const q1 = store.all("quest").find(q => q.project === p.id && q.title === "Add dark mode")!
    need(q1, "quest 1 created")
    const open = store.all("todo").filter(t => t.project === p.id && t.state === "open")
    eq(open.length, 3, "three valid to-dos created (secret rejected)")
    const tWith = open.find(t => t.text === "Track dark mode delivery")!
    const tAfter = open.find(t => t.text === "Send the schedules")!
    const tCopy = open.find(t => t.text === "Review billing copy")!
    need(tWith && tWith.when && "with" in tWith.when && tWith.when.with === q1.id, "with resolved by exact quest title in same answer")
    need(tAfter && tAfter.when && "after" in tAfter.when && tAfter.when.after === q1.id, "after resolved by exact quest title in same answer")
    need(tCopy && tCopy.when === undefined, "unreadable when kept without date")
    eq(tAfter.from, mWish.id, "from defaults to first note")

    // While q1 is still open, todosDue wakes nothing.
    eq(todos.todosDue(T0 + HOUR).length, 0, "nothing due while quest is open")

    // Deliver q1 -> `with` CLOSES automatically; `after` becomes DUE (not closed), moves to top, and wakes God!
    store.save("quest", { ...q1, state: "delivered", ended: T0 + 2 * HOUR })
    const wakes1 = todos.todosDue(T0 + 2 * HOUR)
    eq(wakes1.length, 1, "delivering q1 wakes only the `after` promise")
    const afterAfter = store.get("todo", tAfter.id)!
    const withAfter = store.get("todo", tWith.id)!
    eq(withAfter.state, "done", "`with` closes when quest is live")
    eq(withAfter.closed, `Quest ${q1.n} was delivered`, "closed reason for a repository-only delivery")
    eq(afterAfter.state, "open", "`after` stays open when quest is live")
    eq(afterAfter.due?.why, "live", "`after` due why is live")
    eq(afterAfter.due?.quest, q1.id, "`after` due quest id matches")
    need(afterAfter.order < tCopy.order, "due to-do moves to the top (lowest - 1)")
    const wakeMsg = wakes1[0]!
    eq(wakeMsg.id, afterAfter.due?.note, "due.note points to wake message")
    eq(wakeMsg.todo?.id, tAfter.id, "Message.todo.id set")
    eq(wakeMsg.todo?.why, "live", "Message.todo.why set")
    need(wakeMsg.text.includes("Send the schedules") && wakeMsg.text.includes("was delivered") && wakeMsg.text.includes("First build dark mode"),
      `wake text must hold to-do, why now, and start of original message:\n${wakeMsg.text}`)

    // Restart / repeat scan never doubles wake!
    eq(todos.todosDue(T0 + 2 * HOUR + 10_000).length, 0, "repeat scan must not double wake")

    // Simulate crash between wish() and save("todo"): clear due on tAfter and re-run todosDue -> idempotent!
    store.save("todo", { ...afterAfter, due: undefined })
    const wakesCrash = todos.todosDue(T0 + 2 * HOUR + 20_000)
    eq(wakesCrash.length, 0, "crash recovery reuses deterministic wake id without creating duplicate message")
    eq(store.get("todo", tAfter.id)!.due?.note, wakeMsg.id, "crash recovery restores exact same due.note")

    // --- 4. Wake turn: permissions, original words/media/author in quest, circle guard ---
    const media = store.save("media", { id: "med-orig-1", name: "spec.png", type: "image/png", size: 10, by: owner.id, at: T0, project: p.id })
    store.save("message", { ...store.get("message", mWish.id)!, media: [media.id] })

    // Wake turn must NOT offer folder or routines, and must say "Ichor" as who().
    const builtWake = god.buildTurn(p, [wakeMsg], "", { on: true, folder: "lantern", skills: [] }, undefined, undefined, undefined, T0 + 2 * HOUR)
    need(builtWake.message.includes("Ichor: To-do ["), `who() must say Ichor for wake note:\n${builtWake.message}`)
    need(!builtWake.told.abilities.includes("folder") && !builtWake.told.abilities.includes("routines"),
      `wake turn must not offer folder or routines: ${builtWake.told.abilities.join(",")}`)
    need(builtWake.told.abilities.includes("todo"), "wake turn still has todo ability")
    need(builtWake.message.includes("to-do wake notes cannot save"), "wake turn told it cannot save")

    // In the wake turn:
    // - Try to save to folder & add routine -> both refused/ignored!
    // - Post a quest from wakeMsg -> quest gets ORIGINAL message's words, media, author + to-do text, NOT wake text!
    // - Add a "now" to-do inside the wake turn -> must NOT wake again (no circle)!
    const habitsBefore = store.all("habit").length
    god.apply(p, [wakeMsg], {
      reply: "Started quest for schedules.",
      asks: false,
      notes: [{ id: wakeMsg.id.slice(-6), became: "quest" }],
      quests: [{ title: "Send weekly schedules", goal: "Email schedules", notes: [wakeMsg.id.slice(-6)] }],
      routines: [{ when: "every day at 09:00", text: "Forbidden from wake" }],
      save: [{ file: "god/INSTRUCTIONS.md", text: "Forbidden", why: "nope" }],
      todo: [{ text: "Follow up right now from wake", when: "now" }],
    }, mkRun(T0 + 2 * HOUR + 30_000), T0 + 2 * HOUR + 30_000)

    eq(store.all("habit").length, habitsBefore, "wake turn must not create routines")
    need(store.all("message").some(m => m.id.startsWith("save-refused-") && m.text.includes("to-do wake notes cannot save")),
      "wake turn folder save must be refused")

    const q2 = store.all("quest").find(q => q.project === p.id && q.title === "Send weekly schedules")!
    need(q2, "quest posted from wake turn")
    eq(q2.by, owner.id, "quest from wake gets original message author")
    need(q2.media?.includes(media.id), "quest from wake gets original message media")
    const joinedWords = (q2.words ?? []).join("\n")
    need(joinedWords.includes("First build dark mode") && joinedWords.includes("Send the schedules"),
      `quest words must include original words and to-do text: ${joinedWords}`)
    need(!joinedWords.includes("Why now:") && !joinedWords.includes("From message:"),
      `quest words must NOT contain wake text: ${joinedWords}`)

    // Because wake note closed with became: "quest" (and no explicit todo entry for tAfter), tAfter is now tied `with` q2!
    const tAfterTied = store.get("todo", tAfter.id)!
    eq(tAfterTied.state, "open", "tAfter stays open tied with q2")
    need(tAfterTied.when && "with" in tAfterTied.when && tAfterTied.when.with === q2.id && !tAfterTied.due,
      `wake quest must tie to-do with q2 and clear due: ${JSON.stringify(tAfterTied)}`)

    // Circle guard: the "now" to-do added in the wake turn must NOT wake on next scan!
    const circleTodo = store.all("todo").find(t => t.text === "Follow up right now from wake")!
    need(circleTodo && circleTodo.state === "open", "now to-do added in wake turn stays open")
    const wakesAfterCircle = todos.todosDue(T0 + 2 * HOUR + 40_000)
    eq(wakesAfterCircle.length, 0, "now to-do added in wake turn must not wake again (no circle)")

    // --- 5. Stopped quest wakes both `with` and `after` ---
    const mAfterStop = god.wish(p, { text: "Announce when schedules quest finishes.", by: owner.id, at: T0 + 3 * HOUR })
    god.apply(p, [mAfterStop], {
      reply: "",
      todo: [{ text: "Announce schedules live", when: `after ${q2.n}` }],
    }, mkRun(T0 + 3 * HOUR), T0 + 3 * HOUR)
    // Verify answer with ONLY "todo" closed its note!
    eq(store.get("message", mAfterStop.id)!.note, "done", "answer with only todo must close its notes")

    const tAnnounce = store.all("todo").find(t => t.text === "Announce schedules live")!
    need(tAnnounce && tAnnounce.when && "after" in tAnnounce.when && tAnnounce.when.after === q2.id, "after N resolved by quest number")

    store.save("quest", { ...q2, state: "stopped", ended: T0 + 4 * HOUR })
    const stoppedWakes = todos.todosDue(T0 + 4 * HOUR)
    eq(stoppedWakes.length, 2, "stopping q2 wakes both `with` and `after` to-dos")
    eq(store.get("todo", tAfter.id)!.due?.why, "stopped", "`with` to-do due why is stopped")
    eq(store.get("todo", tAnnounce.id)!.due?.why, "stopped", "`after` to-do due why is stopped")

    // Close both stopped wakes: one by explicit drop, one by steer (still open).
    const wStop1 = store.get("message", store.get("todo", tAfter.id)!.due!.note!)!
    const wStop2 = store.get("message", store.get("todo", tAnnounce.id)!.due!.note!)!
    const qSteerTarget = store.save("quest", { id: "q-steer-1", n: 99, project: p.id, title: "Other quest", goal: "g", state: "working", round: 1, at: T0 })
    god.apply(p, [wStop1], {
      reply: "Dropping it since quest was stopped.",
      asks: false,
      notes: [{ id: wStop1.id.slice(-6), became: "answer" }],
      todo: [{ id: wStop1.todo!.id.slice(-6), do: "drop" }],
    }, mkRun(T0 + 4 * HOUR + 10_000), T0 + 4 * HOUR + 10_000)
    eq(store.get("todo", tAfter.id)!.state, "dropped", "explicit drop wins on wake close")

    god.apply(p, [wStop2], {
      reply: "Added to quest 99.",
      asks: false,
      notes: [{ id: wStop2.id.slice(-6), became: "steer", quest: 99 }],
      steer: [{ quest: 99, do: "add", text: "Include schedules announcement" }],
    }, mkRun(T0 + 4 * HOUR + 20_000), T0 + 4 * HOUR + 20_000)
    eq(store.get("todo", tAnnounce.id)!.state, "open", "steer alone cannot prove delivery")
    void qSteerTarget

    // --- 6. 3 days without a date -> asked ONCE, stays open on answer; 7 days under Done -> removed ---
    // tCopy was created at T0 with no date; at T0 + 2d 23h not due, at T0 + 3d due with why:"old" and asked set!
    eq(todos.todosDue(T0 + 3 * DAY - 1_000).length, 0, "not old before 3 days")
    const oldWakes = todos.todosDue(T0 + 3 * DAY)
    const oldWakeForCopy = oldWakes.find(w => w.todo?.id === tCopy.id)
    need(oldWakeForCopy && oldWakeForCopy.todo?.why === "old", "undated to-do wakes at 3 days with why:old")
    const tCopyOld = store.get("todo", tCopy.id)!
    need(tCopyOld.asked === T0 + 3 * DAY, "asked timestamp set on 3-day wake")

    // God answers without explicit todo entry (even with asks:false) -> because why was "old", stays open without date!
    god.apply(p, [oldWakeForCopy], {
      reply: "Checking whether you still want billing copy reviewed.",
      asks: false,
      notes: [{ id: oldWakeForCopy.id.slice(-6), became: "answer" }],
    }, mkRun(T0 + 3 * DAY + 10_000), T0 + 3 * DAY + 10_000)
    const tCopyAfterAsk = store.get("todo", tCopy.id)!
    eq(tCopyAfterAsk.state, "open", "old wake answer keeps to-do open")
    eq(tCopyAfterAsk.due, undefined, "due cleared after old wake")
    need(tCopyAfterAsk.asked === T0 + 3 * DAY, "asked remains set")

    // At 6 days -> NEVER asked again!
    eq(todos.todosDue(T0 + 6 * DAY).filter(w => w.todo?.id === tCopy.id).length, 0, "never asked twice at 6 days")

    // 7 days under Done: tWith ended at T0 + 2h -> still present at +7d + 1h, removed at +7d + 2h!
    todos.todosDue(T0 + 7 * DAY + HOUR)
    need(store.get("todo", tWith.id), "done to-do kept for a full week")
    todos.todosDue(T0 + 7 * DAY + 2 * HOUR)
    need(!store.get("todo", tWith.id), "done to-do removed after 7 days")

    // At 10 days -> still never asked again!
    eq(todos.todosDue(T0 + 10 * DAY).filter(w => w.todo?.id === tCopy.id).length, 0, "never asked twice at 10 days")
  }

  // --- 7. Time (`at`), past -> `now`, `after` delivered -> `now`, reply asks -> stays open, crash recovery ---
  {
    const base = T0 + 20 * DAY
    const qDone = store.save("quest", { id: "q-already-live", n: 50, project: pOther.id, title: "Live one", goal: "g", state: "delivered", round: 1, at: base - HOUR, ended: base - 10 * MIN })
    const m1 = god.wish(pOther, { text: "Schedule reminders.", by: owner.id, at: base })
    // Fixed `now` via applyGodTodos directly for deterministic future/past timestamps
    const res = todos.applyGodTodos(pOther, [
      { text: "Check metrics at noon", when: "2026-06-21 15:00" }, // future (base is 2026-06-21 12:00 UTC)
      { text: "Past reminder", when: "2026-06-21 10:00" }, // past -> now
      { text: "After already live", when: `after ${qDone.n}` }, // delivered -> now
    ], {
      notes: [m1], firstNote: m1, turnStarted: base, inWakeTurn: false, newQuests: [], doneTodos: [], now: base, tz: "UTC",
      noteOf: () => m1,
    })
    eq(res.applied, 3, "three timed todos applied")
    const tFuture = store.all("todo").find(t => t.text === "Check metrics at noon")!
    const tPast = store.all("todo").find(t => t.text === "Past reminder")!
    const tLiveNow = store.all("todo").find(t => t.text === "After already live")!
    need(tFuture.when && "at" in tFuture.when && tFuture.when.at === base + 3 * HOUR, `future at timestamp wrong: ${JSON.stringify(tFuture.when)}`)
    need(tPast.when && "now" in tPast.when, "past date becomes now")
    need(tLiveNow.when && "now" in tLiveNow.when, "after delivered quest becomes now")

    // Scan at base: wakes the two `now` ones, NOT the future one.
    const wNow = todos.todosDue(base + 1_000)
    eq(wNow.length, 2, "two now to-dos wake immediately")
    eq(store.get("todo", tFuture.id)!.due, undefined, "future to-do not due early")

    // Answer one with asks:true -> stays open without date; answer the other with asks:false -> still needs proof.
    const wPast = store.get("message", store.get("todo", tPast.id)!.due!.note!)!
    const wLive = store.get("message", store.get("todo", tLiveNow.id)!.due!.note!)!
    god.apply(pOther, [wPast], {
      reply: "Should I check staging or prod?",
      asks: true,
      notes: [{ id: wPast.id.slice(-6), became: "answer" }],
    }, mkRun(base + 2_000), base + 2_000)
    const tPastAfter = store.get("todo", tPast.id)!
    eq(tPastAfter.state, "open", "answer with asks:true keeps to-do open")
    eq(tPastAfter.when, undefined, "answer with asks:true clears date")
    eq(tPastAfter.due, undefined, "answer with asks:true clears due")

    god.apply(pOther, [wLive], {
      reply: "Checked and sent.",
      asks: false,
      notes: [{ id: wLive.id.slice(-6), became: "answer" }],
    }, mkRun(base + 3_000), base + 3_000)
    eq(store.get("todo", tLiveNow.id)!.state, "open", "ordinary answer cannot prove completion")

    // Advance clock to future time -> tFuture wakes with why: "time"!
    const wTime = todos.todosDue(base + 3 * HOUR)
    eq(wTime.length, 1, "future to-do wakes at its scheduled time")
    eq(wTime[0]!.todo?.why, "time", "wake why is time")

    // Crash recovery: close wake note directly without touching todo, then run todosDue() -> finishes settling!
    const wTimeMsg = wTime[0]!
    store.save("message", { ...wTimeMsg, note: "done", became: { kind: "dropped", why: "No longer needed" } })
    todos.todosDue(base + 3 * HOUR + 5_000)
    eq(store.get("todo", tFuture.id)!.state, "dropped", "scan finishes crash-interrupted wake close")
    eq(store.get("todo", tFuture.id)!.closed, "No longer needed", "scan preserves drop reason")

    // Crash safety for keep-with-new-when & owner reschedule: closeTodoWakeNotes uses kind:"answer" (not "dropped")
    // and runs AFTER save("todo", ...), so a crash never drops an open to-do.
    const tKeepCrash = store.save("todo", {
      id: "td-keep-crash", project: pOther.id, text: "Reschedule safely", by: "god", state: "open",
      when: { now: true }, order: 50, at: base + 4 * HOUR, changed: base + 4 * HOUR,
    })
    const wKeep = todos.todosDue(base + 4 * HOUR + 1_000).find(m => m.todo?.id === tKeepCrash.id)!
    need(wKeep && store.get("todo", tKeepCrash.id)!.due?.note === wKeep.id, "keep-crash todo wakes")

    // 1) Simulate crash if closeTodoWakeNotes(..., "answer") ran while todo.due still pointed to wake note:
    //    todosDue must treat it as in-doubt and keep it OPEN (never dropped!).
    todos.closeTodoWakeNotes(tKeepCrash.id, "To-do updated by the God", "answer")
    eq(store.get("message", wKeep.id)!.became?.kind, "answer", "keep/reschedule wake close must not use kind:dropped")
    todos.todosDue(base + 4 * HOUR + 2_000)
    const afterInDoubt = store.get("todo", tKeepCrash.id)!
    eq(afterInDoubt.state, "open", "crash during keep/reschedule must keep to-do open, never dropped")
    eq(afterInDoubt.due, undefined, "in-doubt recovery clears due")

    // 2) Simulate crash between save("todo", { when: future, due: undefined }) and closeTodoWakeNotes:
    //    next todosDue closes orphaned wake note while keeping the to-do open with its new schedule.
    const futureTs = base + 10 * HOUR
    const tOrphan = store.save("todo", {
      id: "td-orphan-wake", project: pOther.id, text: "Orphan wake cleanup", by: "god", state: "open",
      when: { now: true }, order: 51, at: base + 4 * HOUR + 3_000, changed: base + 4 * HOUR + 3_000,
    })
    const wOrphan = todos.todosDue(base + 4 * HOUR + 4_000).find(m => m.todo?.id === tOrphan.id)!
    need(wOrphan && store.get("message", wOrphan.id)!.note === "open", "orphan wake created open")
    // Save updated todo (clearing due) without closing wake note yet (simulating crash right after save)
    store.save("todo", { ...store.get("todo", tOrphan.id)!, when: { at: futureTs }, due: undefined, changed: base + 4 * HOUR + 5_000 })
    todos.todosDue(base + 4 * HOUR + 6_000)
    eq(store.get("todo", tOrphan.id)!.state, "open", "todo stays open with future schedule after orphan cleanup")
    need(store.get("todo", tOrphan.id)!.when && "at" in store.get("todo", tOrphan.id)!.when! && (store.get("todo", tOrphan.id)!.when as { at: number }).at === futureTs, "future schedule preserved")
    eq(store.get("message", wOrphan.id)!.note, "done", "todosDue closes orphaned open wake note")

    // 3) Normal keep-with-new-when from another turn and owner reschedule both close the old wake note as non-dropped and keep todo open.
    const tReschedGod = store.save("todo", {
      id: "td-resched-god", project: pOther.id, text: "Check next year", by: "god", state: "open",
      when: { now: true }, order: 52, at: base + 4 * HOUR + 7_000, changed: base + 4 * HOUR + 7_000,
    })
    const wReschedGod = todos.todosDue(base + 4 * HOUR + 8_000).find(m => m.todo?.id === tReschedGod.id)!
    const mOtherTurn = god.wish(pOther, { text: "Push that to next year.", by: owner.id, at: base + 4 * HOUR + 9_000 })
    god.apply(pOther, [mOtherTurn], {
      reply: "Rescheduled.",
      asks: false,
      notes: [{ id: mOtherTurn.id.slice(-6), became: "answer" }],
      todo: [{ id: tReschedGod.id.slice(-6), do: "keep", when: "2027-01-05 09:00" }],
    }, mkRun(base + 4 * HOUR + 9_000), base + 4 * HOUR + 9_000)
    const afterReschedGod = store.get("todo", tReschedGod.id)!
    eq(afterReschedGod.state, "open", "keep-with-new-when keeps todo open")
    eq(afterReschedGod.due, undefined, "keep-with-new-when clears due")
    eq(store.get("message", wReschedGod.id)!.note, "done", "keep-with-new-when closes old wake note")
    eq(store.get("message", wReschedGod.id)!.became?.kind, "answer", "keep-with-new-when closes old wake note as answer, not dropped")
  }

  // --- 8. No doubles: normalised text, different wording, numbers/names distinct, ended from same message, TurnDone ---
  {
    const base = T0 + 30 * DAY
    const mDup = god.wish(pOther, { text: "Track several items.", by: owner.id, at: base })
    // Add initial item
    todos.applyGodTodos(pOther, [
      { text: "Send the quarterly report to Alice" },
      { text: "send the quarterly report to alice!" }, // exact normalised duplicate -> updates existing
      { text: "Send quarterly report to Alice" }, // different wording stays separate
      { text: "Send the quarterly report to Bob" }, // different name -> distinct!
      { text: "Check quest 11 logs" },
      { text: "Check quest 12 logs" }, // different number -> distinct!
    ], {
      notes: [mDup], firstNote: mDup, turnStarted: base, inWakeTurn: false, newQuests: [], doneTodos: [], now: base, tz: "UTC",
      noteOf: () => mDup,
    })
    const open = store.all("todo").filter(t => t.project === pOther.id && t.state === "open" && t.from === mDup.id)
    eq(open.length, 5, `expected 5 distinct open to-dos, got ${open.length}: ${open.map(t => t.text).join(" | ")}`)

    // End one from mDup, then try adding it again from mDup -> must NOT be re-added!
    const aliceTodo = open.find(t => todos.sameTodo(t.text, "Send the quarterly report to Alice"))!
    store.save("todo", { ...aliceTodo, state: "done", ended: base + 1_000, closed: "Done" })
    todos.applyGodTodos(pOther, [
      { text: "Send the quarterly report to Alice" },
    ], {
      notes: [mDup], firstNote: mDup, turnStarted: base + 2_000, inWakeTurn: false, newQuests: [], doneTodos: [], now: base + 2_000, tz: "UTC",
      noteOf: () => mDup,
    })
    need(!store.all("todo").some(t => t.project === pOther.id && t.state === "open" && todos.sameTodo(t.text, "Send the quarterly report to Alice")),
      "ended to-do from same message must not be re-added")

    // Multi-step TurnDone dedup: repeating an already-added entry in step 2 does not duplicate or spuriously change.
    const step1 = todos.applyGodTodos(pOther, [{ text: "Verify webhook retries" }], {
      notes: [mDup], firstNote: mDup, turnStarted: base + 3_000, inWakeTurn: false, newQuests: [], doneTodos: [], now: base + 3_000, tz: "UTC",
      noteOf: () => mDup,
    })
    eq(step1.lines.length, 1, "step 1 added once")
    const step2 = todos.applyGodTodos(pOther, [{ text: "Verify webhook retries" }], {
      notes: [mDup], firstNote: mDup, turnStarted: base + 3_000, inWakeTurn: false, newQuests: [], doneTodos: step1.doneTodos, now: base + 4_000, tz: "UTC",
      noteOf: () => mDup,
    })
    eq(step2.lines.length, 0, "step 2 deduped via TurnDone")
  }

  // --- 9. Max 20 open: 21st refused, chat + God's next turn say which one was not noted ---
  {
    const p20: Project = store.save("project", {
      id: "p-twenty", name: "FullWs", url: "https://example.invalid/full.git", branch: "main",
      rule: "any", servers: [], push: "ask", models,
    })
    const base = T0 + 40 * DAY
    const mFull = god.wish(p20, { text: "Add 21 distinct items.", by: owner.id, at: base })
    const items = Array.from({ length: 21 }, (_, i) => ({ text: `Distinct work item #${i + 1}` }))
    god.apply(p20, [mFull], {
      reply: "Noted as many as fit.",
      asks: false,
      notes: [{ id: mFull.id.slice(-6), became: "answer" }],
      todo: items,
    }, mkRun(base), base)

    const open20 = store.all("todo").filter(t => t.project === p20.id && t.state === "open")
    eq(open20.length, 20, "at most 20 open to-dos")
    need(!open20.some(t => t.text === "Distinct work item #21"), "21st item must not be added")
    need(store.all("message").some(m => m.project === p20.id && m.id.startsWith("todo-limit-") && m.text.includes("Distinct work item #21")),
      "chat must say which item was not noted")

    // Next turn of God hears which item was not noted, and keeps it until actually saved.
    const mNext = god.wish(p20, { text: "Status?", by: owner.id, at: base + 10_000 })
    const nextBuilt = god.buildTurn(store.get("project", p20.id)!, [mNext], "", { on: false, skills: [] }, undefined, undefined, undefined, base + 10_000)
    need(nextBuilt.message.includes("Distinct work item #21"), `God's next turn must name unnoted item:\n${nextBuilt.message}`)
    god.apply(store.get("project", p20.id)!, [mNext], {
      reply: "Got it.",
      asks: false,
      notes: [{ id: mNext.id.slice(-6), became: "answer" }],
    }, mkRun(base + 10_000, { heardNews: nextBuilt.heardNews, heardMissed: nextBuilt.heardMissed }), base + 10_000)
    const afterNext = god.buildTurn(store.get("project", p20.id)!, [mNext], "", { on: false, skills: [] }, undefined, undefined, undefined, base + 20_000)
    need(afterNext.heardMissed?.includes("Distinct work item #21"),
      "unrelated answer must preserve unsaved work")
    todos.setOwnerTodo({ id: open20[0]!.id, state: "done" }, base + 21_000)
    const retry = god.wish(p20, { text: "There is space now.", by: owner.id, at: base + 22_000 })
    const available = store.get("project", p20.id)!
    const b = god.buildTurn(available, [retry], "", { on: false, skills: [] }, afterNext.told)
    god.apply(available, [retry], {
      reply: "Saved the remaining item.",
      notes: [{ id: retry.id, became: "answer" }],
      todo: [{ note: retry.id, text: "Distinct work item #21" }],
    }, mkRun(base + 22_000, { heardNews: b.heardNews, heardMissed: b.heardMissed }), base + 22_000)
    need(store.all("todo").some(t => t.project === p20.id && t.state === "open" && t.text === "Distinct work item #21"),
      "the remaining commitment should fit after the owner frees a slot")
    need(!store.get("project", p20.id)?.todoMissed?.length, "saved commitment should leave the overflow list")
  }

  // --- 10. Owner order: add/change/top/tick/drop, closes open wake, sets news/touched, never starts turn, heard once even after Start fresh ---
  {
    const pOwn: Project = store.save("project", {
      id: "p-owner", name: "OwnWs", url: "https://example.invalid/own.git", branch: "main",
      rule: "any", servers: [], push: "ask", models,
    })
    const base = T0 + 50 * DAY
    const qOpen = store.save("quest", { id: "q-own-open", n: 7, project: pOwn.id, title: "Open Q", goal: "g", state: "working", round: 1, at: base })
    const qDone = store.save("quest", { id: "q-own-done", n: 8, project: pOwn.id, title: "Done Q", goal: "g", state: "delivered", round: 1, at: base })

    // Invalid owner `when` rejected
    let threw = false
    try { todos.setOwnerTodo({ project: pOwn.id, text: "Bad past", when: { at: base - 1000 } }, base) } catch { threw = true }
    need(threw, "past `at` must be rejected in owner order")
    threw = false
    try { todos.setOwnerTodo({ project: pOwn.id, text: "Bad now", when: { now: true } }, base) } catch { threw = true }
    need(threw, "`now` must be rejected in owner order")
    threw = false
    try { todos.setOwnerTodo({ project: pOwn.id, text: "Bad done quest", when: { after: qDone.id } }, base) } catch { threw = true }
    need(threw, "delivered quest must be rejected in owner order")
    threw = false
    try { todos.setOwnerTodo({ project: pOwn.id, text: "Bad other ws quest", when: { after: "q-already-live" } }, base) } catch { threw = true }
    need(threw, "other workspace quest must be rejected in owner order")

    const openNotesBefore = store.all("message").filter(m => m.project === pOwn.id && m.note === "open").length
    const t1 = todos.setOwnerTodo({ project: pOwn.id, text: "Check invoices", when: { after: qOpen.id } }, base)
    const t2 = todos.setOwnerTodo({ project: pOwn.id, text: "Review metrics", when: { at: base + 2 * HOUR } }, base + 1_000)
    // Never starts a turn (no open note created)
    eq(store.all("message").filter(m => m.project === pOwn.id && m.note === "open").length, openNotesBefore, "owner todo must never start a turn")
    eq(t1.touched, base, "touched set on add")
    need(t1.news?.includes("Check invoices"), "news set on add")

    // Move t2 to top and clear its date
    const t2Top = todos.setOwnerTodo({ id: t2.id, top: true, when: null }, base + 2_000)
    need(t2Top.order < t1.order && t2Top.when === undefined, "top:true moves to top and when:null clears date")

    // Owner touch after turn began skips God's change!
    const mTurn = god.wish(pOwn, { text: "Check list", by: owner.id, at: base + 3_000 })
    const turnStarted = base + 3_000
    // Owner edits t1 AFTER turnStarted
    todos.setOwnerTodo({ id: t1.id, text: "Check April invoices" }, base + 4_000)
    god.apply(pOwn, [mTurn], {
      reply: "Tried to drop it.",
      asks: false,
      notes: [{ id: mTurn.id.slice(-6), became: "answer" }],
      todo: [{ id: t1.id.slice(-6), do: "drop" }],
    }, mkRun(turnStarted), base + 4_100)
    eq(store.get("todo", t1.id)!.state, "open", "God change skipped when owner touched todo after turn began")
    eq(store.get("todo", t1.id)!.text, "Check April invoices", "owner text preserved")

    // Owner ticks a due to-do -> closes its open wake note!
    const tDueOwn = todos.setOwnerTodo({ project: pOwn.id, text: "Ping billing", when: { at: base + 5_000 } }, base + 4_500)
    const dueWakes = todos.todosDue(base + 6_000).filter(w => w.project === pOwn.id)
    eq(dueWakes.length, 1, "due owner todo wakes")
    const wakeId = dueWakes[0]!.id
    eq(store.get("message", wakeId)!.note, "open", "wake note is open")
    todos.setOwnerTodo({ id: tDueOwn.id, state: "done" }, base + 7_000)
    eq(store.get("todo", tDueOwn.id)!.state, "done", "owner ticked done")
    eq(store.get("message", wakeId)!.note, "done", "ticking due to-do closes its open wake note")

    // Start fresh: to-dos AND owner news survive and are heard once on the fresh thread!
    god.startFresh({ project: pOwn.id, after: "" })
    const mFresh = god.wish(pOwn, { text: "Hello after fresh start", by: owner.id, at: base + 8_000 })
    const bFresh = god.buildTurn(store.get("project", pOwn.id)!, [mFresh], "", { on: false, skills: [] }, undefined, undefined, undefined, base + 8_000)
    need(bFresh.message.includes("Check April invoices") && bFresh.message.includes("Owner marked done: \"Ping billing\""),
      `fresh thread must see open todos and owner news:\n${bFresh.message}`)
    // Unhandled/failed answer does NOT clear news
    god.apply(store.get("project", pOwn.id)!, [mFresh], { reply: "" }, mkRun(base + 8_000, { heardNews: bFresh.heardNews }), base + 8_000)
    need(store.get("todo", tDueOwn.id)!.news !== undefined, "unusable answer must not clear owner news")
    // Usable answer clears news once!
    god.apply(store.get("project", pOwn.id)!, [mFresh], {
      reply: "Heard your updates.",
      asks: false,
      notes: [{ id: mFresh.id.slice(-6), became: "answer" }],
    }, mkRun(base + 8_000, { heardNews: bFresh.heardNews }), base + 8_000)
    eq(store.get("todo", tDueOwn.id)!.news, undefined, "usable answer clears heard owner news")
  }

  // --- 11. Chat line joining (< 10 min) and exclusion from chatOf, search, notifications, unread ---
  {
    const pChat: Project = store.save("project", {
      id: "p-chat", name: "ChatWs", url: "https://example.invalid/chat.git", branch: "main",
      rule: "any", servers: [], push: "ask", models,
    })
    const base = T0 + 60 * DAY
    const line1 = todos.emitTodoLine(pChat.id, [{ what: "added", text: "First todo line item" }], base)!
    const line2 = todos.emitTodoLine(pChat.id, [{ what: "done", text: "Second todo line item" }], base + 5 * MIN)!
    eq(line1.id, line2.id, "consecutive to-do chat lines under 10 min must join into one message")
    eq(line2.todos?.length, 2, "joined message has both items")

    // After 10 minutes, creates a new chat line
    const line3 = todos.emitTodoLine(pChat.id, [{ what: "dropped", text: "Third todo line item" }], base + 11 * MIN)!
    need(line3.id !== line1.id, "to-do chat line after 10 min starts a new message")

    // Excluded from search
    const hits = searchMod.search({ id: owner.id, owner: true, session: "s" }, { project: pChat.id, text: "First todo line item" })
    eq(hits.length, 0, "to-do chat lines must be excluded from search")

    // Excluded from chatOf
    const mCheck = god.wish(pChat, { text: "Hi", by: owner.id, at: base + 12 * MIN })
    const bChat = god.buildTurn(pChat, [mCheck], "", { on: false, skills: [] }, undefined, undefined, undefined, base + 12 * MIN)
    need(!bChat.message.includes("First todo line item") && !bChat.message.includes("Third todo line item"),
      `to-do chat lines must stay out of chatOf:\n${bChat.message}`)

    // Excluded from notifications (openNeeds)
    const needs = needsMod.openNeeds({ quests: [], messages: [line2, line3], projects: [pChat], users: [owner] })
    eq(needs.length, 0, "to-do chat lines must not create needs/notifications")

    // Excluded from unread logic (firstNew & latestUnseenReply)
    const unread = seenMod.firstNew([{ key: line3.id, at: line3.at, message: line3 }], base, owner, [owner])
    eq(unread.count, 0, "to-do chat lines must stay out of firstNew unread logic")
    eq(chatSeen.latestUnseenReply(pChat.id, [line2, line3], base - 1), undefined, "to-do chat lines must stay out of latestUnseenReply")
  }

  // --- 12. Members & guests: zero visibility, ability, news, or write access ---
  {
    const base = T0 + 70 * DAY
    store.savePeople(p.id, [guest.id], [])
    const ownerTodo = todos.setOwnerTodo({ project: p.id, text: "SECRET_OWNER_TODO" }, base)
    const guestNote = god.wish(p, { text: "Please add a todo.", by: guest.id, at: base + 2_000 })

    const bGuest = god.buildTurn(store.get("project", p.id)!, [guestNote], "", { on: false, skills: [] }, undefined, undefined, undefined, base + 2_000)
    need(!bGuest.told.abilities.includes("todo") && !bGuest.message.includes("- todo:") && !bGuest.message.includes("SECRET_OWNER_TODO"),
      `member turn leaked todo ability or list:\n${bGuest.message}`)

    const countBefore = store.all("todo").length
    god.apply(store.get("project", p.id)!, [guestNote], {
      reply: "Ok member.",
      asks: false,
      notes: [{ id: guestNote.id.slice(-6), became: "answer" }],
      todo: [{ text: "Illegal member todo" }],
    }, mkRun(base + 2_000))
    eq(store.all("todo").length, countBefore, "todo in member answer must be ignored")

    // member.member() / shared.view() gives nothing of kind "todo" or todo/todos fields on messages
    const gMe = { id: guest.id, owner: false, session: "s" }
    const gSeen = member.seen(gMe)
    eq(member.member(gSeen, "todo", ownerTodo), undefined, "member.member must return undefined for todo")
    eq(shared.view(gMe, "todo", ownerTodo), undefined, "shared.view must return undefined for todo")
    const gMsgWake = shared.view(gMe, "message", { id: "m-tw", project: p.id, from: "you", text: "wake", at: base, todo: { id: ownerTodo.id, why: "now" } })
    const gMsgLine = shared.view(gMe, "message", { id: "m-tl", project: p.id, from: "god", text: "Added", at: base, todos: [{ what: "added", text: "x" }] })
    eq(gMsgWake, undefined, "shared.view must block Message.todo")
    eq(gMsgLine, undefined, "shared.view must block Message.todos")
    store.savePeople(p.id, [], [])
  }

  // --- 12b. Shared God: wake reply and full-list notice stay hidden from members across member(), docsFor, older, chatOf, search, and push ---
  {
    const pShared: Project = store.save("project", {
      id: "p-shared-todo", name: "SharedWs", url: "https://example.invalid/shared.git", branch: "main",
      rule: "any", servers: [], push: "ask", models,
    })
    const base = T0 + 75 * DAY
    store.savePeople(pShared.id, [guest.id], [])
    const gMe = { id: guest.id, owner: false, session: "s-shared-todo" }
    const ownerMe = { id: owner.id, owner: true, session: "s-owner-todo" }
    const gSeen = member.seen(gMe)

    // Positive control: a normal owner chat message mentioning @Sam IS visible and callable for the member.
    const normalCall = store.save("message", {
      id: "m-shared-normal-call", project: pShared.id, from: "you", by: owner.id,
      text: "Hey @Sam normal message here.", at: base, note: "done",
    })

    // 1) Wake a to-do and have the God answer the wake mentioning @Sam + secret text.
    const tdWake = store.save("todo", {
      id: "td-shared-wake", project: pShared.id, text: "SECRET_WAKE_TODO", by: "god", state: "open",
      when: { now: true }, order: 1, at: base + 1_000, changed: base + 1_000,
    })
    const wakeList = todos.todosDue(base + 1_000).filter(m => m.project === pShared.id)
    eq(wakeList.length, 1, "shared God wake created")
    const wakeMsg = wakeList[0]!
    god.apply(store.get("project", pShared.id)!, [wakeMsg], {
      reply: "Handled @Sam SECRET_WAKE_REPLY privately.",
      asks: false,
      notes: [{ id: wakeMsg.id.slice(-6), became: "answer" }],
    }, mkRun(base + 2_000), base + 2_000)
    const wakeReply = store.all("message").find(m => m.project === pShared.id && m.id.startsWith(`reply-${wakeMsg.id}-`))!
    need(wakeReply && wakeReply.text.includes("SECRET_WAKE_REPLY"), "wake reply saved")

    // The reply did not fulfill the wake. Only 19 more entries fit.
    eq(store.get("todo", tdWake.id)?.state, "open", "ordinary wake reply keeps its slot")
    const mFill = god.wish(store.get("project", pShared.id)!, { text: "Track twenty-one items.", by: owner.id, at: base + 3_000 })
    const batch = Array.from({ length: 20 }, (_, i) => ({ text: `Shared owner item #${i + 1}` }))
    batch.push({ text: "@Sam SECRET_OVERFLOW_TODO" })
    god.apply(store.get("project", pShared.id)!, [mFill], {
      reply: "Noted what fit.",
      asks: false,
      notes: [{ id: mFill.id.slice(-6), became: "answer" }],
      todo: batch,
    }, mkRun(base + 3_000), base + 3_000)
    const notices = store.all("message").filter(m => m.project === pShared.id && m.id.startsWith("todo-limit-"))
    eq(notices.length, 2, "one private notice per unsaved item")
    need(notices.every(m => m.todoOnly) && notices.some(m => m.text.includes("Shared owner item #20")), "first overflow stays private")
    const limitMsg = notices.find(m => m.text.includes("@Sam SECRET_OVERFLOW_TODO"))
    need(limitMsg, "todo-limit message saved for the member mention")

    // Both messages must be blocked by member() and shared.view().
    eq(member.member(gSeen, "message", wakeReply), undefined, "member() must hide wake reply")
    eq(member.member(gSeen, "message", limitMsg), undefined, "member() must hide todo-limit notice")
    eq(shared.view(gMe, "message", wakeReply), undefined, "shared.view() must hide wake reply")
    eq(shared.view(gMe, "message", limitMsg), undefined, "shared.view() must hide todo-limit notice")

    // docsFor and older must exclude wake note, wake reply, todo-limit, and todo lines for member (while keeping normal message).
    const gDocs = shared.docsFor(gMe)
    eq(gDocs.todo.length, 0, "docsFor(member) returns zero todos")
    need(gDocs.message.some(m => m.id === normalCall.id), "docsFor(member) keeps normal message")
    const gDocsText = JSON.stringify(gDocs)
    need(!gDocsText.includes("SECRET_WAKE_TODO") && !gDocsText.includes("SECRET_WAKE_REPLY") && !gDocsText.includes("SECRET_OVERFLOW_TODO"),
      `docsFor(member) leaked todo content: ${gDocsText}`)
    const gOlder = shared.older(gMe, pShared.id, Number.MAX_SAFE_INTEGER)
    const gOlderText = JSON.stringify(gOlder)
    need(!gOlder.some(m => m.id === wakeMsg.id || m.id === wakeReply.id || m.id === limitMsg.id)
      && !gOlderText.includes("SECRET_WAKE_TODO") && !gOlderText.includes("SECRET_WAKE_REPLY") && !gOlderText.includes("SECRET_OVERFLOW_TODO"),
      `older(member) leaked todo content: ${gOlderText}`)

    // search must exclude wake note, wake reply, and todo-limit for members (while owner search still finds wake reply).
    eq(searchMod.search(gMe, { project: pShared.id, text: "SECRET_WAKE_REPLY" }).length, 0, "member search must not find wake reply")
    eq(searchMod.search(gMe, { project: pShared.id, text: "SECRET_OVERFLOW_TODO" }).length, 0, "member search must not find todo-limit notice")
    eq(searchMod.search(gMe, { project: pShared.id, text: "SECRET_WAKE_TODO" }).length, 0, "member search must not find wake note")
    need(searchMod.search(ownerMe, { project: pShared.id, text: "SECRET_WAKE_REPLY" }).length >= 1, "owner search still finds wake reply")

    // push called payload must ignore wake reply, todo-limit, and wake note for members (while working for normal call).
    need(pushMod.buildCalledPayload(gMe, normalCall.id) !== undefined, "control normal @Sam message produces called push payload")
    eq(pushMod.buildCalledPayload(gMe, wakeReply.id), undefined, "push must not fire for wake reply")
    eq(pushMod.buildCalledPayload(gMe, limitMsg.id), undefined, "push must not fire for todo-limit notice")
    eq(pushMod.buildCalledPayload(gMe, wakeMsg.id), undefined, "push must not fire for wake note")

    // chatOf in member God turns (both full and delta) must never include wake reply or todo-limit notice.
    const gNote1 = god.wish(store.get("project", pShared.id)!, { text: "Member full turn.", by: guest.id, at: base + 10_000 })
    const bFull = god.buildTurn(store.get("project", pShared.id)!, [gNote1], "", { on: false, skills: [] }, undefined, undefined, undefined, base + 10_000)
    need(!bFull.message.includes("SECRET_WAKE_TODO") && !bFull.message.includes("SECRET_WAKE_REPLY") && !bFull.message.includes("SECRET_OVERFLOW_TODO"),
      `member full turn chatOf leaked todo content:\n${bFull.message}`)

    // Now produce a second wake reply AFTER bFull.told.chat and check member delta turn chatOf too!
    const openOne = store.all("todo").find(t => t.project === pShared.id && t.state === "open")!
    todos.setOwnerTodo({ id: openOne.id, state: "done" }, base + 20_000)
    const tdWake2 = store.save("todo", {
      id: "td-shared-wake-2", project: pShared.id, text: "SECRET_WAKE_TODO_DELTA", by: "god", state: "open",
      when: { now: true }, order: 0, at: base + 21_000, changed: base + 21_000,
    })
    const wake2 = todos.todosDue(base + 21_000).find(m => m.todo?.id === tdWake2.id)!
    need(wake2, "second wake created")
    god.apply(store.get("project", pShared.id)!, [wake2], {
      reply: "Handled @Sam SECRET_WAKE_REPLY_DELTA privately.",
      asks: false,
      notes: [{ id: wake2.id.slice(-6), became: "answer" }],
    }, mkRun(base + 22_000), base + 22_000)
    const wakeReply2 = store.all("message").find(m => m.project === pShared.id && m.id.startsWith(`reply-${wake2.id}-`))!
    need(wakeReply2 && wakeReply2.text.includes("SECRET_WAKE_REPLY_DELTA"), "second wake reply saved")
    const gNote2 = god.wish(store.get("project", pShared.id)!, { text: "Member delta turn.", by: guest.id, at: wakeReply2.at + 1_000 })
    const bDelta = god.buildTurn(store.get("project", pShared.id)!, [gNote2], "", { on: false, skills: [] }, { ...bFull.told, chat: wakeReply2.at - 1 }, undefined, undefined, wakeReply2.at + 1_000)
    need(!bDelta.message.includes("SECRET_WAKE_TODO_DELTA") && !bDelta.message.includes("SECRET_WAKE_REPLY_DELTA"),
      `member delta turn chatOf leaked todo content:\n${bDelta.message}`)
  }

  // --- 13. Archived workspace skipped by todosDue ---
  {
    const base = T0 + 80 * DAY
    store.save("todo", { id: "t-arch-1", project: pArch.id, text: "Archived now", by: "god", state: "open", when: { now: true }, order: 1, at: base, changed: base })
    eq(todos.todosDue(base + 1_000).filter(m => m.project === pArch.id).length, 0, "todosDue must skip archived workspaces")
    eq(store.get("todo", "t-arch-1")!.due, undefined, "archived workspace todo stays untouched")
  }

  // --- 14. Put back (reopen) holds across all four fired cases (at, after, with, stopped) and keeps still-future dates ---
  {
    const pReopen: Project = store.save("project", {
      id: "p-reopen", name: "ReopenWs", url: "https://example.invalid/reopen.git", branch: "main",
      rule: "any", servers: [], push: "ask", models,
    })
    const base = T0 + 90 * DAY
    const qDel = store.save("quest", { id: "q-reopen-del", n: 1, project: pReopen.id, title: "Delivered Q", goal: "g", state: "working", round: 1, at: base })
    const qStop = store.save("quest", { id: "q-reopen-stop", n: 2, project: pReopen.id, title: "Stopped Q", goal: "g", state: "working", round: 1, at: base })

    // 1) `at` (past time)
    const tAt = todos.setOwnerTodo({ project: pReopen.id, text: "Reopen timed item", when: { at: base + HOUR } }, base)
    // 2) `after` (delivered quest) & 3) `with` (delivered quest)
    const tAfter = todos.setOwnerTodo({ project: pReopen.id, text: "Reopen after delivered", when: { after: qDel.id } }, base)
    const tWith = store.save("todo", {
      id: "td-reopen-with", project: pReopen.id, text: "Reopen with delivered", by: "god", state: "open",
      when: { with: qDel.id }, order: 50, at: base, changed: base,
    })
    // 4) `stopped` (both `after` and `with`)
    const tStopAfter = todos.setOwnerTodo({ project: pReopen.id, text: "Reopen after stopped", when: { after: qStop.id } }, base)
    const tStopWith = store.save("todo", {
      id: "td-reopen-stop-with", project: pReopen.id, text: "Reopen with stopped", by: "god", state: "open",
      when: { with: qStop.id }, order: 60, at: base, changed: base,
    })
    // Control: still-future `at` manually closed and reopened before its time must keep its future date.
    const tFutureKeep = todos.setOwnerTodo({ project: pReopen.id, text: "Reopen still future", when: { at: base + 10 * HOUR } }, base)

    // Fire all four cases at base + HOUR.
    store.save("quest", { ...qDel, state: "delivered", ended: base + HOUR })
    store.save("quest", { ...qStop, state: "stopped", ended: base + HOUR })
    const firedWakes = todos.todosDue(base + HOUR).filter(m => m.project === pReopen.id)
    eq(firedWakes.length, 4, "at, after(delivered), after(stopped), and with(stopped) each wake once")
    eq(store.get("todo", tWith.id)!.state, "done", "with(delivered) closed on delivery")

    // Only the explicit drop closes work. The owner then completes the other three.
    for (let i = 0; i < firedWakes.length; i++) {
      const w = firedWakes[i]!
      const drop = w.todo?.id === tStopWith.id
      god.apply(pReopen, [w], {
        reply: drop ? "Dropping stopped item." : "Handled fired item.",
        asks: false,
        notes: [{ id: w.id.slice(-6), became: "answer" }],
        ...(drop ? { todo: [{ id: w.todo!.id.slice(-6), do: "drop" }] } : {}),
      }, mkRun(base + HOUR + (i + 1) * 1_000), base + HOUR + (i + 1) * 1_000)
    }
    for (const id of [tAt.id, tAfter.id, tStopAfter.id]) {
      eq(store.get("todo", id)!.state, "open", "an answer alone leaves work open")
      todos.setOwnerTodo({ id, state: "done" }, base + HOUR + 5_000)
    }
    todos.setOwnerTodo({ id: tFutureKeep.id, state: "done" }, base + HOUR + 5_000)

    for (const id of [tAt.id, tAfter.id, tWith.id, tStopAfter.id, tFutureKeep.id]) {
      eq(store.get("todo", id)!.state, "done", `expected ${id} done before Put back`)
    }
    eq(store.get("todo", tStopWith.id)!.state, "dropped", "expected tStopWith dropped before Put back")

    // Owner clicks Put back on all of them at base + 2 * HOUR.
    const wakeCountBefore = store.all("message").filter(m => m.project === pReopen.id && !!m.todo).length
    for (const id of [tAt.id, tAfter.id, tWith.id, tStopAfter.id, tStopWith.id, tFutureKeep.id]) {
      todos.setOwnerTodo({ id, state: "open" }, base + 2 * HOUR)
    }

    // Fired schedules cleared; still-future schedule preserved.
    for (const id of [tAt.id, tAfter.id, tWith.id, tStopAfter.id, tStopWith.id]) {
      eq(store.get("todo", id)!.when, undefined, `fired when must be cleared on Put back for ${id}`)
    }
    need(store.get("todo", tFutureKeep.id)!.when && "at" in store.get("todo", tFutureKeep.id)!.when!
      && (store.get("todo", tFutureKeep.id)!.when as { at: number }).at === base + 10 * HOUR,
      "still-future when must be preserved on Put back")

    // Pump 3 ticks of todosDue: every reopened item must stay open with 0 new wakes!
    for (let tick = 1; tick <= 3; tick++) {
      const extra = todos.todosDue(base + 2 * HOUR + tick * 10_000).filter(m => m.project === pReopen.id)
      eq(extra.length, 0, `no spurious wakes on tick ${tick} after Put back`)
    }
    eq(store.all("message").filter(m => m.project === pReopen.id && !!m.todo).length, wakeCountBefore, "zero new wakes after Put back")
    for (const id of [tAt.id, tAfter.id, tWith.id, tStopAfter.id, tStopWith.id, tFutureKeep.id]) {
      const cur = store.get("todo", id)!
      eq(cur.state, "open", `${id} must stay open after Put back and 3 ticks`)
      eq(cur.due, undefined, `${id} must stay not due after Put back and 3 ticks`)
    }
  }

  // A reply that quotes a to-do line, its wake or its answer carries the to-do's words, so it is for the owner alone too.
  {
    const { ownerOnlyMessage } = await import("../../src/member.ts")
    const project = store.all("project")[0]!.id
    const said = (m: object) => store.save("message", { project, from: "you", text: "x", at: T0, ...m } as import("../../src/types.ts").Message)
    said({ id: "own-line", from: "god", todos: [{ what: "added", text: "Private to-do" }] })
    said({ id: "own-wake", todo: { id: "td-own", why: "time" } })
    said({ id: "own-answer", from: "god", todoOnly: true })
    for (const message of ["own-line", "own-wake", "own-answer"]) {
      need(ownerOnlyMessage(store.get("message", message)!), `${message} must stay the owner's`)
      need(ownerOnlyMessage(said({ id: `re-${message}`, re: { message, text: "Private to-do", from: "god" } })), `a reply that quotes ${message} must stay the owner's`)
    }
    need(!ownerOnlyMessage(said({ id: "plain" })), "an ordinary message is for everybody in the chat")
  }

  console.log("All to-do engine checks passed (limits, todowords, after/with/stopped/time/now-no-circle, 3-day once, 7-day Done, no doubles, max 20, owner order + fresh start, wake original words/media/author, chat lines, rooms/guests).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
