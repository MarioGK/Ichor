/**
 * Focused regression tests for owner to-do conflict checks (rename & reopen)
 * and opposing-instruction distinction in sameTodo and stored additions.
 */
import { mkdtempSync, rmSync } from "node:fs"

const failures: string[] = []
let passed = 0

function check(ok: unknown, what: string): boolean {
  if (ok) {
    passed++
    return true
  }
  failures.push(what)
  return false
}

function eq<T>(got: T, want: T, what: string): boolean {
  if (got === want) {
    passed++
    return true
  }
  failures.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
  return false
}

function deepEq(got: unknown, want: unknown, what: string): boolean {
  const gs = JSON.stringify(got)
  const ws = JSON.stringify(want)
  if (gs === ws) {
    passed++
    return true
  }
  failures.push(`${what}:\n  got:  ${gs}\n  want: ${ws}`)
  return false
}

function throwsError(fn: () => unknown, what: string): string | undefined {
  try {
    fn()
    failures.push(`${what}: expected error, succeeded`)
    return undefined
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    check(msg.trim().length > 0, `${what}: error message must be non-empty`)
    return msg
  }
}

function section(name: string, fn: () => void) {
  try {
    fn()
  } catch (e) {
    failures.push(`${name}: unexpected throw: ${e instanceof Error ? e.stack || e.message : String(e)}`)
  }
}

const tmp = mkdtempSync("/tmp/ichor-todo-conflicts-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const god = await import("../../src/god.ts")
  const store = await import("../../src/store.ts")
  const todos = await import("../../src/todos.ts")
  const { setHabit } = await import("../../src/habits.ts")
  type Project = import("../../src/types.ts").Project
  type Todo = import("../../src/types.ts").Todo
  type Message = import("../../src/types.ts").Message

  const HOUR = 3_600_000
  const T0 = Date.UTC(2026, 6, 1, 12, 0, 0)
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })

  const mkProject = (id: string, name: string): Project => store.save("project", {
    id, name, url: `https://example.invalid/${id}.git`, branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const snap = <T>(v: T): T => JSON.parse(JSON.stringify(v))
  const wsTodos = (projectId: string): Todo[] =>
    store.all("todo").filter(t => t.project === projectId).sort((a, b) => a.id.localeCompare(b.id))
  const wsMsgs = (projectId: string): Message[] =>
    store.all("message").filter(m => m.project === projectId).sort((a, b) => a.id.localeCompare(b.id))

  const pBase = mkProject("p-tz", "ClockWs")
  setHabit({ project: pBase.id, text: "Pin UTC", tz: "UTC", when: { days: [1], at: "08:00" }, on: false }, owner.id, T0)

  // --- 1. Conflicting rename with combined schedule and top changes (preserves both records, due wake & chat) ---
  section("conflicting rename (normalized + schedule + top + due wake)", () => {
    const p = mkProject("p-rename-norm", "RenameNorm")
    const q = store.save("quest", { id: "q-rename-1", n: 1, project: p.id, title: "Billing work", goal: "g", state: "working", round: 1, at: T0 })
    const tA = todos.setOwnerTodo({ project: p.id, text: "Check billing invoices", when: { at: T0 + 5_000 } }, T0)
    const tB = todos.setOwnerTodo({ project: p.id, text: "Send the quarterly report to Alice", when: { after: q.id } }, T0 + 1_000)

    const wakes = todos.todosDue(T0 + 6_000).filter(m => m.project === p.id)
    eq(wakes.length, 1, "setup: tA becomes due and creates wake")
    const wakeId = wakes[0]!.id
    eq(store.get("todo", tA.id)?.due?.note, wakeId, "setup: tA due.note points to wake")
    eq(store.get("message", wakeId)?.note, "open", "setup: wake message is open")

    const beforeA = snap(store.get("todo", tA.id))
    const beforeB = snap(store.get("todo", tB.id))
    const beforeTodos = snap(wsTodos(p.id))
    const beforeMsgs = snap(wsMsgs(p.id))

    const err = throwsError(
      () => todos.setOwnerTodo({
        id: tA.id,
        text: "  send the quarterly report to alice!  ",
        when: { at: T0 + 2 * HOUR },
        top: true,
      }, T0 + 10_000),
      "conflicting normalized rename with schedule and top must be rejected",
    )
    if (err) check(err.toLowerCase().includes("already") || err.toLowerCase().includes("open"), `clear owner error message: ${err}`)

    deepEq(store.get("todo", tA.id), beforeA, "rejected rename preserves edited record (text, schedule, due, order, timestamps, news)")
    deepEq(store.get("todo", tB.id), beforeB, "rejected rename preserves conflicting target record")
    eq(store.get("message", wakeId)?.note, "open", "rejected rename keeps due wake note open")
    deepEq(wsTodos(p.id), beforeTodos, "rejected rename leaves workspace todos identical")
    deepEq(wsMsgs(p.id), beforeMsgs, "rejected rename emits or joins no chat message and alters no wake")
  })

  section("conflicting rename (fuzzy match + clear schedule + top)", () => {
    const p = mkProject("p-rename-fuzzy", "RenameFuzzy")
    const tA = todos.setOwnerTodo({ project: p.id, text: "Check billing invoices", when: { at: T0 + 2 * HOUR } }, T0)
    const tB = todos.setOwnerTodo({ project: p.id, text: "Audit webhook retries", when: { at: T0 + 3 * HOUR } }, T0 + 1_000)

    const beforeA = snap(store.get("todo", tA.id))
    const beforeB = snap(store.get("todo", tB.id))
    const beforeTodos = snap(wsTodos(p.id))
    const beforeMsgs = snap(wsMsgs(p.id))

    throwsError(
      () => todos.setOwnerTodo({
        id: tB.id,
        text: "Check the billing invoices",
        when: null,
        top: true,
      }, T0 + 5_000),
      "conflicting fuzzy rename with schedule clear and top must be rejected",
    )

    deepEq(store.get("todo", tA.id), beforeA, "rejected fuzzy rename preserves target record")
    deepEq(store.get("todo", tB.id), beforeB, "rejected fuzzy rename preserves edited record")
    deepEq(wsTodos(p.id), beforeTodos, "rejected fuzzy rename leaves workspace todos identical")
    deepEq(wsMsgs(p.id), beforeMsgs, "rejected fuzzy rename emits no chat message")
  })

  // --- 2. Conflicting reopen from done (existing text and conflicting replacement text) ---
  section("conflicting reopen from done (existing text)", () => {
    const p = mkProject("p-reopen-done", "ReopenDone")
    const tEnded = todos.setOwnerTodo({ project: p.id, text: "Review billing copy", when: { at: T0 + 2 * HOUR } }, T0)
    todos.setOwnerTodo({ id: tEnded.id, state: "done" }, T0 + 1_000)
    const tOpen = todos.setOwnerTodo({ project: p.id, text: "Review the billing copy", when: { at: T0 + 5 * HOUR } }, T0 + 2_000)

    const beforeEnded = snap(store.get("todo", tEnded.id))
    const beforeOpen = snap(store.get("todo", tOpen.id))
    const beforeTodos = snap(wsTodos(p.id))
    const beforeMsgs = snap(wsMsgs(p.id))

    throwsError(
      () => todos.setOwnerTodo({
        id: tEnded.id,
        state: "open",
        when: { at: T0 + 6 * HOUR },
        top: true,
      }, T0 + 10_000),
      "reopening done item matching an open item must be rejected",
    )

    deepEq(store.get("todo", tEnded.id), beforeEnded, "rejected done reopen preserves done record")
    deepEq(store.get("todo", tOpen.id), beforeOpen, "rejected done reopen preserves open record")
    deepEq(wsTodos(p.id), beforeTodos, "rejected done reopen leaves workspace todos identical")
    deepEq(wsMsgs(p.id), beforeMsgs, "rejected done reopen emits no chat message")
  })

  section("conflicting reopen from done (conflicting replacement text)", () => {
    const p = mkProject("p-reopen-done-text", "ReopenDoneText")
    const tEnded = todos.setOwnerTodo({ project: p.id, text: "Audit webhook retries" }, T0)
    todos.setOwnerTodo({ id: tEnded.id, state: "done" }, T0 + 1_000)
    const tOpen = todos.setOwnerTodo({ project: p.id, text: "Review billing copy", when: { at: T0 + 5 * HOUR } }, T0 + 2_000)

    const beforeEnded = snap(store.get("todo", tEnded.id))
    const beforeOpen = snap(store.get("todo", tOpen.id))
    const beforeMsgs = snap(wsMsgs(p.id))

    throwsError(
      () => todos.setOwnerTodo({
        id: tEnded.id,
        state: "open",
        text: "review billing copy!",
        top: true,
      }, T0 + 10_000),
      "reopening done item with conflicting replacement text must be rejected",
    )

    deepEq(store.get("todo", tEnded.id), beforeEnded, "rejected done reopen with text preserves done record")
    deepEq(store.get("todo", tOpen.id), beforeOpen, "rejected done reopen with text preserves open record")
    deepEq(wsMsgs(p.id), beforeMsgs, "rejected done reopen with text emits no chat message")
  })

  // --- 3. Conflicting reopen from dropped (existing text and conflicting replacement text) ---
  section("conflicting reopen from dropped (existing text and replacement text)", () => {
    const p = mkProject("p-reopen-drop", "ReopenDrop")
    const tDropped = todos.setOwnerTodo({ project: p.id, text: "Publish release notes", when: { at: T0 + 2 * HOUR } }, T0)
    todos.setOwnerTodo({ id: tDropped.id, state: "dropped" }, T0 + 1_000)
    const tOtherDropped = todos.setOwnerTodo({ project: p.id, text: "Clean temporary cache" }, T0 + 2_000)
    todos.setOwnerTodo({ id: tOtherDropped.id, state: "dropped" }, T0 + 3_000)
    const tOpen = todos.setOwnerTodo({ project: p.id, text: "Publish the release notes", when: { at: T0 + 5 * HOUR } }, T0 + 4_000)

    const beforeDropped = snap(store.get("todo", tDropped.id))
    const beforeOpen = snap(store.get("todo", tOpen.id))
    const beforeMsgs = snap(wsMsgs(p.id))

    throwsError(
      () => todos.setOwnerTodo({ id: tDropped.id, state: "open" }, T0 + 10_000),
      "reopening dropped item matching an open item must be rejected",
    )

    deepEq(store.get("todo", tDropped.id), beforeDropped, "rejected dropped reopen preserves dropped record")
    deepEq(store.get("todo", tOpen.id), beforeOpen, "rejected dropped reopen preserves open record")
    deepEq(wsMsgs(p.id), beforeMsgs, "rejected dropped reopen emits no chat message")

    const beforeOther = snap(store.get("todo", tOtherDropped.id))
    const beforeMsgs2 = snap(wsMsgs(p.id))

    throwsError(
      () => todos.setOwnerTodo({
        id: tOtherDropped.id,
        state: "open",
        text: "Publish release notes",
        when: { at: T0 + 7 * HOUR },
        top: true,
      }, T0 + 11_000),
      "reopening dropped item with conflicting replacement text must be rejected",
    )

    deepEq(store.get("todo", tOtherDropped.id), beforeOther, "rejected dropped reopen with text preserves dropped record")
    deepEq(wsMsgs(p.id), beforeMsgs2, "rejected dropped reopen with text emits no chat message")
  })

  // --- 4. sameTodo: opposing instructions vs genuine duplicates, names, numbers, and negation ---
  section("sameTodo opposing instructions and duplicate controls", () => {
    const oppositePairs: readonly [string, string][] = [
      ["turn backups on", "turn backups off"],
      ["turn backups off", "turn backups on"],
      ["turn on backups", "turn off backups"],
      ["turn off backups", "turn on backups"],
      ["turn on backups", "turn backups off"],
      ["turn backups on", "turn off backups"],
      ["Turn automatic nightly backups on", "Turn automatic nightly backups off"],
      ["Turn backups on on Friday", "Turn backups off on Friday"],
      ["Turn off-site backups on", "Turn off-site backups off"],
      ["Turn off-site backups off", "Turn off-site backups on"],
      ["Turn on off-site backups", "Turn off off-site backups"],
      ["Turn on-call alerts on", "Turn on-call alerts off"],
      ["Check on-site backups", "Check off-site backups"],
      ["Turn nightly backups on and alerts off", "Turn nightly backups off and alerts on"],
      ["Turn nightly backups off and alerts on", "Turn nightly backups on and alerts off"],
      ["Turn alerts off and nightly backups on", "Turn nightly backups off and alerts on"],
      ["Turn off-site backups on and off-site alerts off", "Turn off-site backups off and off-site alerts on"],
      ["Turn on nightly backups. Turn off alerts.", "Turn off nightly backups. Turn on alerts."],
      ["Turn on backups & turn off alerts", "Turn off backups & turn on alerts"],
      ["Turn on backups at 8 and turn off backups at 9", "Turn off backups at 8 and turn on backups at 9"],
      ["Turn on backups at 8:00 and turn off backups at 9:00", "Turn off backups at 8:00 and turn on backups at 9:00"],
      ["Switch backups from off to on", "Switch backups from on to off"],
      ["Enable automatic nightly backups", "Disable automatic nightly backups"],
      ["Scale up nightly workers", "Scale down nightly workers"],
      ["Opt in to beta alerts", "Opt out of beta alerts"],
      ["Sign in to staging portal", "Sign out of staging portal"],
    ]
    for (const [a, b] of oppositePairs) {
      eq(todos.sameTodo(a, b), false, `opposing instructions must be distinct: "${a}" vs "${b}"`)
    }

    const duplicatePairs: readonly [string, string][] = [
      ["Turn backups on", "turn backups on!"],
      ["Turn on backups", "Turn backups on"],
      ["Turn off backups", "Turn backups off"],
      ["Turn off-site backups on", "Turn on off-site backups"],
      ["Turn off-site backups off", "Turn off off-site backups"],
      ["Turn nightly backups on and alerts off", "Turn alerts off and nightly backups on"],
      ["Turn nightly backups on and alerts off", "Turn on nightly backups and turn off alerts"],
      ["Turn on nightly backups. Turn off alerts.", "Turn off alerts. Turn on nightly backups."],
      ["Turn on backups & turn off alerts", "Turn backups on and alerts off"],
      ["Turn on backups at 8 and turn off backups at 9", "Turn off backups at 9 and turn on backups at 8"],
      ["Turn on backups at 8 and turn off backups at 9", "Turn backups on at 8 & turn backups off at 9"],
      ["Turn on the nightly backups", "Turn nightly backups on"],
      ["Turn off the nightly backups", "Turn nightly backups off"],
      ["Turn off nightly backups on staging", "Turn off nightly backups"],
      ["On staging turn off nightly backups", "Turn off nightly backups on staging"],
      ["Send the quarterly report to Alice", "send the quarterly report to alice!"],
      ["Send the quarterly report to Alice", "Send quarterly report to Alice"],
      ["Update the onboarding docs", "Update onboarding docs"],
      ["Fix the backoff retry loop", "Fix backoff retry loop"],
      ["Check the cron monitoring job", "Check cron monitoring job"],
    ]
    for (const [a, b] of duplicatePairs) {
      eq(todos.sameTodo(a, b), true, `genuine duplicate must still match: "${a}" vs "${b}"`)
    }

    const distinctPairs: readonly [string, string][] = [
      ["Send the quarterly report to Alice", "Send the quarterly report to Bob"],
      ["Check quest 11 logs", "Check quest 12 logs"],
      ["Turn backups on", "Do not turn backups on"],
      ["Send the quarterly report", "Don't send the quarterly report"],
      ["Deploy staging build", "Never deploy staging build"],
    ]
    for (const [a, b] of distinctPairs) {
      eq(todos.sameTodo(a, b), false, `names, numbers, and negation must stay distinct: "${a}" vs "${b}"`)
    }
  })

  // --- 5. Opposite instructions through stored additions (owner & God) and rename ---
  section("opposite instructions through stored owner and God additions", () => {
    const pOwn = mkProject("p-opp-own", "OppOwn")
    const tOn = todos.setOwnerTodo({ project: pOwn.id, text: "Turn backups on", when: { at: T0 + 2 * HOUR } }, T0)
    const tOff = todos.setOwnerTodo({ project: pOwn.id, text: "Turn backups off", when: { at: T0 + 3 * HOUR } }, T0 + 1_000)
    check(tOff.id !== tOn.id, "adding opposite instruction (on -> off) must create a separate todo")
    eq(wsTodos(pOwn.id).filter(t => t.state === "open").length, 2, "both turn backups on and off stay open")
    eq(store.get("todo", tOn.id)?.text, "Turn backups on", "original turn backups on text preserved")
    eq(store.get("todo", tOff.id)?.text, "Turn backups off", "new turn backups off text stored")

    const tOff2 = todos.setOwnerTodo({ project: pOwn.id, text: "Turn off alerts" }, T0 + 2_000)
    const tOn2 = todos.setOwnerTodo({ project: pOwn.id, text: "Turn on alerts" }, T0 + 3_000)
    check(tOn2.id !== tOff2.id, "adding opposite instruction (off -> on) must create a separate todo")
    eq(wsTodos(pOwn.id).filter(t => t.state === "open").length, 4, "reverse-order opposite instructions both stored")

    // Genuine duplicate add-and-update still updates the matching open item without touching its opposite.
    const tOnUpdated = todos.setOwnerTodo({ project: pOwn.id, text: "turn on backups", when: { at: T0 + 4 * HOUR } }, T0 + 4_000)
    eq(tOnUpdated.id, tOn.id, "genuine duplicate add updates existing open 'on' todo")
    eq(wsTodos(pOwn.id).filter(t => t.state === "open").length, 4, "duplicate add does not create a fifth open todo")
    eq(store.get("todo", tOff.id)?.text, "Turn backups off", "opposite 'off' todo untouched by updating 'on' todo")

    // Renaming another item to the opposite of an existing open item succeeds.
    todos.setOwnerTodo({ project: pOwn.id, text: "Turn debug logging on" }, T0 + 5_000)
    const tSwap = todos.setOwnerTodo({ project: pOwn.id, text: "Temporary logging task" }, T0 + 6_000)
    const tSwapped = todos.setOwnerTodo({ id: tSwap.id, text: "Turn debug logging off" }, T0 + 7_000)
    eq(tSwapped.text, "Turn debug logging off", "renaming to opposite of an open item is allowed")

    // God stored additions via applyGodTodos also keep opposite instructions separate while deduplicating genuine duplicates.
    const pGod = mkProject("p-opp-god", "OppGod")
    const m = god.wish(pGod, { text: "Schedule backup toggles.", by: owner.id, at: T0 })
    todos.applyGodTodos(pGod, [
      { text: "Turn on nightly backups" },
      { text: "Turn off nightly backups" },
    ], {
      notes: [m], firstNote: m, turnStarted: T0, inWakeTurn: false, newQuests: [], doneTodos: [], now: T0, tz: "UTC",
      noteOf: () => m,
    })
    const openGod = wsTodos(pGod.id).filter(t => t.state === "open")
    eq(openGod.length, 2, "applyGodTodos keeps opposite instructions as two distinct open todos")

    todos.applyGodTodos(pGod, [
      { text: "Turn nightly backups on" },
    ], {
      notes: [m], firstNote: m, turnStarted: T0 + 1_000, inWakeTurn: false, newQuests: [], doneTodos: [], now: T0 + 1_000, tz: "UTC",
      noteOf: () => m,
    })
    const openGodAfter = wsTodos(pGod.id).filter(t => t.state === "open")
    eq(openGodAfter.length, 2, "applyGodTodos deduplicates genuine variant of 'on' without adding a third item")
    check(openGodAfter.some(t => t.text === "Turn off nightly backups"), "applyGodTodos preserves opposite 'off' todo")
  })

  // --- 5b. Hyphenated compound toggles (off-site) & dual-polarity clauses through real owner orders ---
  section("hyphenated off-site toggles and dual-polarity clauses preserve distinct IDs and schedules", () => {
    const pOffSite = mkProject("p-offsite", "OffSiteWs")
    const tSiteOn = todos.setOwnerTodo({
      project: pOffSite.id,
      text: "Turn off-site backups on",
      when: { at: T0 + 60_000 },
    }, T0)
    const tSiteOff = todos.setOwnerTodo({
      project: pOffSite.id,
      text: "Turn off-site backups off",
      when: { at: T0 + 120_000 },
    }, T0 + 1_000)

    check(tSiteOff.id !== tSiteOn.id, "off-site backups on vs off must create distinct todo IDs")
    eq(wsTodos(pOffSite.id).filter(t => t.state === "open").length, 2, "both off-site backups on and off remain open")
    const savedSiteOn = store.get("todo", tSiteOn.id)
    const savedSiteOff = store.get("todo", tSiteOff.id)
    eq(savedSiteOn?.text, "Turn off-site backups on", "first off-site todo preserves its original text")
    eq((savedSiteOn?.when as { at: number } | undefined)?.at, T0 + 60_000, "first off-site todo preserves its 60000 ms schedule")
    eq(savedSiteOff?.text, "Turn off-site backups off", "second off-site todo stores its own text")
    eq((savedSiteOff?.when as { at: number } | undefined)?.at, T0 + 120_000, "second off-site todo stores its 120000 ms schedule")

    // Genuine duplicate variant of the 'on' off-site item updates only the 'on' item and leaves 'off' untouched.
    const tSiteOnUpdated = todos.setOwnerTodo({
      project: pOffSite.id,
      text: "Turn on off-site backups",
      when: { at: T0 + 180_000 },
    }, T0 + 2_000)
    eq(tSiteOnUpdated.id, tSiteOn.id, "genuine off-site 'on' variant updates the existing 'on' todo")
    eq(wsTodos(pOffSite.id).filter(t => t.state === "open").length, 2, "genuine off-site update keeps count at 2")
    eq((store.get("todo", tSiteOff.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "off-site 'off' schedule untouched by updating 'on'")

    // Dual-polarity swapped clauses preserve distinct IDs and schedules.
    const pDual = mkProject("p-dual", "DualWs")
    const tDualA = todos.setOwnerTodo({
      project: pDual.id,
      text: "Turn nightly backups on and alerts off",
      when: { at: T0 + 60_000 },
    }, T0)
    const tDualB = todos.setOwnerTodo({
      project: pDual.id,
      text: "Turn nightly backups off and alerts on",
      when: { at: T0 + 120_000 },
    }, T0 + 1_000)

    check(tDualB.id !== tDualA.id, "swapped dual-polarity clauses must create distinct todo IDs")
    eq(wsTodos(pDual.id).filter(t => t.state === "open").length, 2, "both swapped dual-polarity todos remain open")
    const savedDualA = store.get("todo", tDualA.id)
    const savedDualB = store.get("todo", tDualB.id)
    eq(savedDualA?.text, "Turn nightly backups on and alerts off", "first dual-polarity todo keeps its text")
    eq((savedDualA?.when as { at: number } | undefined)?.at, T0 + 60_000, "first dual-polarity todo keeps its 60000 ms schedule")
    eq(savedDualB?.text, "Turn nightly backups off and alerts on", "second dual-polarity todo keeps its text")
    eq((savedDualB?.when as { at: number } | undefined)?.at, T0 + 120_000, "second dual-polarity todo keeps its 120000 ms schedule")

    // Reordered genuine duplicate updates only tDualA without touching tDualB.
    const tDualAReordered = todos.setOwnerTodo({
      project: pDual.id,
      text: "Turn alerts off and nightly backups on",
      when: { at: T0 + 240_000 },
    }, T0 + 2_000)
    eq(tDualAReordered.id, tDualA.id, "reordered same-meaning dual-polarity todo updates matching record")
    eq(wsTodos(pDual.id).filter(t => t.state === "open").length, 2, "reordered dual-polarity update keeps count at 2")
    eq((store.get("todo", tDualB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "opposite dual-polarity schedule untouched")

    // Sentence-separated (full stop) opposing actions preserve distinct IDs and schedules.
    const pSent = mkProject("p-sent", "SentWs")
    const tSentA = todos.setOwnerTodo({
      project: pSent.id,
      text: "Turn on nightly backups. Turn off alerts.",
      when: { at: T0 + 60_000 },
    }, T0)
    const tSentB = todos.setOwnerTodo({
      project: pSent.id,
      text: "Turn off nightly backups. Turn on alerts.",
      when: { at: T0 + 120_000 },
    }, T0 + 1_000)
    check(tSentB.id !== tSentA.id, "full-stop separated opposing actions must create distinct todo IDs")
    eq(wsTodos(pSent.id).filter(t => t.state === "open").length, 2, "both full-stop opposing todos remain open")
    eq(store.get("todo", tSentA.id)?.text, "Turn on nightly backups. Turn off alerts.", "first full-stop todo keeps its text")
    eq((store.get("todo", tSentA.id)?.when as { at: number } | undefined)?.at, T0 + 60_000, "first full-stop todo keeps its 60000 ms schedule")
    eq(store.get("todo", tSentB.id)?.text, "Turn off nightly backups. Turn on alerts.", "second full-stop todo keeps its text")
    eq((store.get("todo", tSentB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "second full-stop todo keeps its 120000 ms schedule")
    const tSentAReordered = todos.setOwnerTodo({
      project: pSent.id,
      text: "Turn off alerts. Turn on nightly backups.",
      when: { at: T0 + 240_000 },
    }, T0 + 2_000)
    eq(tSentAReordered.id, tSentA.id, "reordered full-stop duplicate updates only matching record")
    eq((store.get("todo", tSentB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "opposite full-stop todo untouched")

    // Ampersand-separated opposing actions preserve distinct IDs and schedules.
    const pAmp = mkProject("p-amp", "AmpWs")
    const tAmpA = todos.setOwnerTodo({
      project: pAmp.id,
      text: "Turn on backups & turn off alerts",
      when: { at: T0 + 60_000 },
    }, T0)
    const tAmpB = todos.setOwnerTodo({
      project: pAmp.id,
      text: "Turn off backups & turn on alerts",
      when: { at: T0 + 120_000 },
    }, T0 + 1_000)
    check(tAmpB.id !== tAmpA.id, "ampersand-separated opposing actions must create distinct todo IDs")
    eq(wsTodos(pAmp.id).filter(t => t.state === "open").length, 2, "both ampersand opposing todos remain open")
    eq(store.get("todo", tAmpA.id)?.text, "Turn on backups & turn off alerts", "first ampersand todo keeps its text")
    eq((store.get("todo", tAmpA.id)?.when as { at: number } | undefined)?.at, T0 + 60_000, "first ampersand todo keeps its 60000 ms schedule")
    eq(store.get("todo", tAmpB.id)?.text, "Turn off backups & turn on alerts", "second ampersand todo keeps its text")
    eq((store.get("todo", tAmpB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "second ampersand todo keeps its 120000 ms schedule")
    const tAmpADup = todos.setOwnerTodo({
      project: pAmp.id,
      text: "Turn backups on and alerts off",
      when: { at: T0 + 240_000 },
    }, T0 + 2_000)
    eq(tAmpADup.id, tAmpA.id, "equivalent 'and' form updates matching ampersand record")
    eq((store.get("todo", tAmpB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "opposite ampersand todo untouched")

    // Reversed actions on the same target at single-digit times preserve distinct IDs and schedules.
    const pTime = mkProject("p-time", "TimeWs")
    const tTimeA = todos.setOwnerTodo({
      project: pTime.id,
      text: "Turn on backups at 8 and turn off backups at 9",
      when: { at: T0 + 60_000 },
    }, T0)
    const tTimeB = todos.setOwnerTodo({
      project: pTime.id,
      text: "Turn off backups at 8 and turn on backups at 9",
      when: { at: T0 + 120_000 },
    }, T0 + 1_000)
    check(tTimeB.id !== tTimeA.id, "reversed actions at 8 and 9 must create distinct todo IDs")
    eq(wsTodos(pTime.id).filter(t => t.state === "open").length, 2, "both timed opposing todos remain open")
    eq(store.get("todo", tTimeA.id)?.text, "Turn on backups at 8 and turn off backups at 9", "first timed todo keeps its text")
    eq((store.get("todo", tTimeA.id)?.when as { at: number } | undefined)?.at, T0 + 60_000, "first timed todo keeps its 60000 ms schedule")
    eq(store.get("todo", tTimeB.id)?.text, "Turn off backups at 8 and turn on backups at 9", "second timed todo keeps its text")
    eq((store.get("todo", tTimeB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "second timed todo keeps its 120000 ms schedule")
    const tTimeAReordered = todos.setOwnerTodo({
      project: pTime.id,
      text: "Turn off backups at 9 and turn on backups at 8",
      when: { at: T0 + 240_000 },
    }, T0 + 2_000)
    eq(tTimeAReordered.id, tTimeA.id, "reordered same-time duplicate updates matching timed record")
    eq(wsTodos(pTime.id).filter(t => t.state === "open").length, 2, "reordered timed duplicate keeps count at 2")
    eq((store.get("todo", tTimeB.id)?.when as { at: number } | undefined)?.at, T0 + 120_000, "opposite timed todo untouched")
  })

  for (const [name, first, inverse, reordered] of [
    ["servers",
      "Turn on backups for server1 and turn off backups for server2",
      "Turn off backups for server1 and turn on backups for server2",
      "Turn off backups for server2 and turn on backups for server1"],
    ["visibility",
      "Turn on backups for public servers and turn off backups for private servers",
      "Turn off backups for public servers and turn on backups for private servers",
      "Turn off backups for private servers and turn on backups for public servers"],
    ["status",
      "Turn on backups for open accounts and turn off backups for closed accounts",
      "Turn off backups for open accounts and turn on backups for closed accounts",
      "Turn off backups for closed accounts and turn on backups for open accounts"],
    ["owner",
      "Turn on backups for my account and turn off backups for your account",
      "Turn off backups for my account and turn on backups for your account",
      "Turn off backups for your account and turn on backups for my account"],
    ["intro",
      "Turn on backups for staging and turn off backups for production",
      "For staging, turn off backups and for production, turn on backups",
      "For production, turn off backups and for staging, turn on backups"],
    ["plus",
      "Turn on nightly backups plus turn off alerts",
      "Turn off nightly backups plus turn on alerts",
      "Turn off alerts plus turn on nightly backups"],
    ["negation",
      "Turn on backup alerts and do not turn on security alerts",
      "Do not turn on backup alerts and turn on security alerts",
      "Do not turn on security alerts and turn on backup alerts"],
  ] as const) {
    section(`stored action targets: ${name}`, () => {
      const { id: project } = mkProject(`p-actions-${name}`, name)
      const add = (text: string, delay: number) =>
        todos.setOwnerTodo({ project, text, when: { at: T0 + delay } }, T0)
      const stored = (id: string, text: string, delay: number) => {
        const saved = store.get("todo", id)
        eq(saved?.text, text, `${name}: text for ${id}`)
        deepEq(saved?.when, { at: T0 + delay }, `${name}: schedule for ${id}`)
        eq(saved?.state, "open", `${name}: ${id} stays open`)
      }
      const a = add(first, 60_000)
      const b = add(inverse, 120_000)
      check(a.id !== b.id, `${name}: inverse must have its own ID`)
      stored(a.id, first, 60_000)
      stored(b.id, inverse, 120_000)

      eq(add(reordered, 180_000).id, a.id, `${name}: reordered duplicate reuses first ID`)
      eq(wsTodos(project).length, 2, `${name}: only two reminders stored`)
      stored(a.id, reordered, 180_000)
      stored(b.id, inverse, 120_000)
    })
  }

  section("introductory qualifier matches on rename and add", () => {
    const { id: project } = mkProject("p-staging", "Staging")
    const first = todos.setOwnerTodo({ project, text: "Turn on backups for staging", when: { at: T0 + 60_000 } }, T0)
    const other = todos.setOwnerTodo({ project, text: "Review invoices" }, T0)
    const text = "For staging, turn on backups"
    const before = snap(wsTodos(project))
    throwsError(() => todos.setOwnerTodo({ id: other.id, text }, T0), "reject duplicate staging rename")
    deepEq(wsTodos(project), before, "rejected staging rename preserves both items")

    const when = { at: T0 + 120_000 }
    eq(todos.setOwnerTodo({ project, text, when }, T0).id, first.id, "staging add reuses the original ID")
    eq(wsTodos(project).length, 2, "no extra staging item")
    eq(store.get("todo", first.id)?.text, text, "staging wording updated")
    deepEq(store.get("todo", first.id)?.when, when, "staging schedule updated")
  })

  // --- 6. Successful nonconflicting controls & open limit ---
  section("successful controls (self-edit, closing, distinct reopen, cross-workspace, ended records, open limit)", () => {
    const p = mkProject("p-ctrl", "CtrlWs")
    const pOther = mkProject("p-ctrl-other", "CtrlOther")

    // Self-edit with normalized/fuzzy text, schedule, and top.
    const t2 = todos.setOwnerTodo({ project: p.id, text: "Review metrics" }, T0)
    const t1 = todos.setOwnerTodo({ project: p.id, text: "Check invoices", when: { at: T0 + 2 * HOUR } }, T0 + 1_000)
    check(t1.order > t2.order, "setup: t1 starts below t2")
    const t1Self = todos.setOwnerTodo({ id: t1.id, text: "check the invoices!", when: { at: T0 + 3 * HOUR }, top: true }, T0 + 2_000)
    eq(t1Self.id, t1.id, "self-edit updates same record")
    eq(t1Self.text, "check the invoices!", "self-edit updates text")
    check(t1Self.order < t2.order, "self-edit with top:true moves item to top")
    eq((t1Self.when as { at: number } | undefined)?.at, T0 + 3 * HOUR, "self-edit updates schedule")

    // Reopening with a distinct replacement text succeeds even when old.text matches an open item.
    todos.setOwnerTodo({ id: t2.id, state: "done" }, T0 + 3_000)
    const t2Open = todos.setOwnerTodo({ project: p.id, text: "Review metrics" }, T0 + 4_000)
    const t2Reopened = todos.setOwnerTodo({ id: t2.id, state: "open", text: "Review Q2 metrics" }, T0 + 5_000)
    eq(t2Reopened.state, "open", "distinct replacement during reopen succeeds")
    eq(t2Reopened.text, "Review Q2 metrics", "distinct replacement text applied on reopen")
    eq(store.get("todo", t2Open.id)?.state, "open", "existing open item stays open")

    // Closing an item is allowed even when nextText matches another open item.
    const tClose = todos.setOwnerTodo({ project: p.id, text: "Check staging alerts" }, T0 + 6_000)
    const tClosed = todos.setOwnerTodo({ id: tClose.id, state: "done", text: "Review metrics" }, T0 + 7_000)
    eq(tClosed.state, "done", "closing item is never blocked by open duplicate check")
    eq(store.get("todo", t2Open.id)?.state, "open", "open item untouched by closing another item")

    // Matching text in another workspace is allowed for both rename and reopen.
    todos.setOwnerTodo({ project: pOther.id, text: "Rotate API keys" }, T0 + 8_000)
    const tLocal = todos.setOwnerTodo({ project: p.id, text: "Temporary workspace item" }, T0 + 9_000)
    const tLocalRenamed = todos.setOwnerTodo({ id: tLocal.id, text: "Rotate API keys" }, T0 + 10_000)
    eq(tLocalRenamed.text, "Rotate API keys", "rename matching another workspace's open item succeeds")
    todos.setOwnerTodo({ id: tLocal.id, state: "done" }, T0 + 11_000)
    const tLocalReopened = todos.setOwnerTodo({ id: tLocal.id, state: "open" }, T0 + 12_000)
    eq(tLocalReopened.state, "open", "reopen matching another workspace's open item succeeds")

    // Matching text in ended (done / dropped) records of the same workspace is allowed.
    const tDoneMatch = todos.setOwnerTodo({ project: p.id, text: "Archive old snapshots" }, T0 + 13_000)
    todos.setOwnerTodo({ id: tDoneMatch.id, state: "done" }, T0 + 14_000)
    const tDropMatch = todos.setOwnerTodo({ project: p.id, text: "Prune stale branches" }, T0 + 15_000)
    todos.setOwnerTodo({ id: tDropMatch.id, state: "dropped" }, T0 + 16_000)
    const tEndedRename = todos.setOwnerTodo({ project: p.id, text: "Temp ended check" }, T0 + 17_000)
    const tEndedRenamed = todos.setOwnerTodo({ id: tEndedRename.id, text: "Archive old snapshots" }, T0 + 18_000)
    eq(tEndedRenamed.text, "Archive old snapshots", "rename matching a done record succeeds")
    const tOtherEnded = todos.setOwnerTodo({ project: p.id, text: "Temp reopen ended check" }, T0 + 19_000)
    todos.setOwnerTodo({ id: tOtherEnded.id, state: "done" }, T0 + 20_000)
    const tReopenEndedMatch = todos.setOwnerTodo({ id: tOtherEnded.id, state: "open", text: "Prune stale branches" }, T0 + 21_000)
    eq(tReopenEndedMatch.state, "open", "reopen matching a dropped record succeeds")

    // Existing MAX_OPEN limit and add-and-update behavior preserved.
    const pLim = mkProject("p-limit", "LimitWs")
    const tEnded21 = todos.setOwnerTodo({ project: pLim.id, text: "Distinct item #21" }, T0)
    todos.setOwnerTodo({ id: tEnded21.id, state: "done" }, T0 + 1_000)
    for (let i = 1; i <= todos.MAX_OPEN; i++) {
      todos.setOwnerTodo({ project: pLim.id, text: `Distinct item #${i}` }, T0 + (i + 1) * 1_000)
    }
    eq(wsTodos(pLim.id).filter(t => t.state === "open").length, todos.MAX_OPEN, "filled workspace to MAX_OPEN")
    throwsError(
      () => todos.setOwnerTodo({ project: pLim.id, text: "Distinct item #22" }, T0 + 30_000),
      "adding 21st distinct open item still hits MAX_OPEN",
    )
    const updated1 = todos.setOwnerTodo({ project: pLim.id, text: "distinct item #1!", when: { at: T0 + 5 * HOUR } }, T0 + 31_000)
    eq(updated1.text, "distinct item #1!", "add-and-update duplicate still works at MAX_OPEN")
    eq(wsTodos(pLim.id).filter(t => t.state === "open").length, todos.MAX_OPEN, "add-and-update keeps open count at MAX_OPEN")
    const beforeEnded21 = snap(store.get("todo", tEnded21.id))
    throwsError(
      () => todos.setOwnerTodo({ id: tEnded21.id, state: "open" }, T0 + 32_000),
      "reopening distinct done item at MAX_OPEN is still rejected",
    )
    deepEq(store.get("todo", tEnded21.id), beforeEnded21, "rejected MAX_OPEN reopen preserves done record")
  })

  if (failures.length) {
    console.error(`todo-conflicts failed (${failures.length} failure${failures.length === 1 ? "" : "s"}, ${passed} passed):`)
    for (let i = 0; i < failures.length; i++) {
      console.error(`  ${i + 1}. ${failures[i]}`)
    }
    code = 1
  } else {
    console.log(`All todo-conflicts checks passed (${passed} checks).`)
  }
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
