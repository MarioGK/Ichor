/**
 * Checks for telling the God "this first":
 * - prompt length limits (GOD <= 400, ABILITIES <= 700) and `first` steer / new-quest schema
 * - owner puts a waiting quest first by number (pulls blockers, adds no new work, one real say() sentence)
 * - owner puts a waiting quest first as a reply without a number
 * - owner starts a new quest with "first":true (and when several quests[] carry it, only the first counts)
 * - two Gods one after the other: only the last mark stays across all Gods
 * - same answer applied twice (both repeated apply() and multi-step RunTurn) does nothing twice
 * - guest in a room changes nothing and is told only the owner can choose this (for steer and new quest)
 * - quest already going live (or delivered / stopped) cannot be put first and keeps the existing mark
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const tmp = mkdtempSync("/tmp/ichor-god-first-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")
  const god = await import("../../src/god.ts")
  const quests = await import("../../src/quests.ts")
  const rooms = await import("../../src/rooms.ts")
  const status = await import("../../src/status.ts")
  const store = await import("../../src/store.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type Run = import("../../src/types.ts").Run

  const NOW = Date.now()
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }

  // 1. Prompt length limits unchanged (400 and 700) and `first` is offered in steer and quests[].
  need(prompts.GOD_LIMIT === 400 && prompts.GOD.length <= prompts.GOD_LIMIT,
    `GOD fixed prompt exceeds 400 chars: ${prompts.GOD.length} > ${prompts.GOD_LIMIT}`)
  const allAbilities = prompts.abilitiesText(prompts.ABILITIES_ORDER)
  need(prompts.ABILITIES_LIMIT === 700 && allAbilities.length <= prompts.ABILITIES_LIMIT,
    `Ability lines exceed 700 chars: ${allAbilities.length} > ${prompts.ABILITIES_LIMIT}`)
  need(prompts.ABILITIES.steer.includes("add|pause|resume|stop|first"),
    `ABILITIES.steer must offer 'first' in do: ${prompts.ABILITIES.steer}`)
  need(prompts.GOD.includes('"first":false'),
    `GOD fixed prompt must include "first":false in quests[]: ${prompts.GOD}`)

  // Fixtures: owner, guest, two workspaces (Alpha, Beta), and a room in Alpha.
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: NOW })
  const guestUser = store.save("user", { id: "u-guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: NOW })
  const alpha: Project = store.save("project", {
    id: "proj-alpha", name: "Alpha", url: "https://example.invalid/alpha.git", branch: "main",
    rule: "any", servers: [], push: "ask", live: "https://alpha.test.invalid/version", models,
  })
  const beta: Project = store.save("project", {
    id: "proj-beta", name: "Beta", url: "https://example.invalid/beta.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const room = store.save("room", {
    id: "room-hall", name: "Shared Hall", owner: owner.id, members: [owner.id, guestUser.id], gods: [alpha.id], at: NOW,
  })

  const mkTask = (q: Quest, n = 1) => store.save("task", {
    id: `${q.id}-${n}`, quest: q.id, n, title: `Part ${n}`, brief: "Do it", after: [], state: "waiting", tries: 0,
  })

  const q1 = store.save("quest", {
    id: "q-1", n: 1, project: alpha.id, title: "Base schema", goal: "Add base schema",
    state: "working", round: 1, at: NOW - 10_000, why: status.WAIT_PLACE,
    events: [{ at: NOW - 10_000, what: "posted" }, { at: NOW - 9_000, what: "waits", cause: "room", why: status.WAIT_PLACE }],
  })
  mkTask(q1)
  const q2 = store.save("quest", {
    id: "q-2", n: 2, project: alpha.id, title: "Auth tokens", goal: "Add auth tokens",
    state: "working", round: 1, at: NOW - 9_000, why: status.WAIT_PLACE,
    events: [{ at: NOW - 9_000, what: "posted" }, { at: NOW - 8_000, what: "waits", cause: "room", why: status.WAIT_PLACE }],
  })
  mkTask(q2)
  const q3 = store.save("quest", {
    id: "q-3", n: 3, project: alpha.id, title: "Billing export", goal: "Build on quest 1 and quest 2 to export billing",
    state: "working", round: 1, at: NOW - 8_000, behind: [1, 2],
    events: [{ at: NOW - 8_000, what: "posted" }, { at: NOW - 7_000, what: "waits", cause: "quest" }],
  })
  mkTask(q3)

  const godRepliesFor = (projectId: string, noteId: string) =>
    store.all("message").filter(m => m.project === projectId && m.from === "god" && m.id.includes(noteId))

  // 2. Owner says it with a quest number: sets mark, pulls blockers 1 and 2, adds no new work, emits one real say() message.
  {
    const note = god.wish(alpha, { id: "a00000000000000000000001", text: "Put quest 3 first", by: owner.id })
    const run: Run = { server: "local", thread: "thr-1", link: "t3://1", model: models.god, started: NOW + 1 }
    const left = god.apply(alpha, undefined, [note], {
      reply: "Sure, I moved quest 3 to the front.",
      asks: false,
      notes: [{ id: note.id.slice(-6), became: "steer", quest: 3 }],
      steer: [{ quest: 3, do: "first", text: "" }],
      quests: [],
    }, run)
    eq(left.length, 0, "owner numbered first steer closes note")
    const after3 = store.get("quest", q3.id)!
    need(!!after3.first, "quest 3 must be marked first")
    eq(after3.first!.with.join(","), "1,2", "quest 3 pulls blockers 1 and 2")
    eq(store.get("quest", q1.id)!.firstFor, 3, "quest 1 moved up for 3")
    eq(store.get("quest", q2.id)!.firstFor, 3, "quest 2 moved up for 3")
    eq(after3.words, undefined, "'this first' must not be added to quest 3 words as new work")
    const closedNote = store.get("message", note.id)!
    eq(closedNote.became?.kind, "steer", "note closed as steer")
    eq(closedNote.became?.quest, q3.id, "note linked to quest 3")

    const replies = godRepliesFor(alpha.id, note.id)
    eq(replies.length, 1, "exactly one reply message (no second message repeating it)")
    eq(replies[0]!.text, "First in line. Waits for quests 1 and 2, which moved up with it.",
      "owner sees exact say() sentence from Ichor's real data")
  }

  // 3. Owner says "this first" as a reply to a quest without naming its number.
  const q4 = store.save("quest", {
    id: "q-4", n: 4, project: alpha.id, title: "Dark footer", goal: "Fix dark footer spacing",
    state: "working", round: 1, at: NOW - 6_000, why: status.WAIT_PLACE,
    events: [{ at: NOW - 6_000, what: "posted" }, { at: NOW - 5_000, what: "waits", cause: "room", why: status.WAIT_PLACE }],
  })
  mkTask(q4)
  {
    const re = rooms.resolveReply({ quest: q4.id }, { project: alpha.id })!
    const note = god.wish(alpha, { id: "a00000000000000000000002", text: "this first", by: owner.id, re })
    const run: Run = { server: "local", thread: "thr-2", link: "t3://2", model: models.god, started: NOW + 2 }
    const left = god.apply(alpha, undefined, [note], {
      reply: "Moving it up.",
      asks: false,
      notes: [{ id: note.id.slice(-6), became: "steer", quest: 0 }],
      steer: [{ quest: 0, do: "first", text: "this first" }],
      quests: [],
    }, run)
    eq(left.length, 0, "reply without number closes note")
    const after4 = store.get("quest", q4.id)!
    need(!!after4.first, "replied quest 4 must be marked first")
    eq(after4.words, undefined, "reply 'this first' must not be added to quest 4 words")
    eq(store.get("quest", q3.id)!.first, undefined, "previous mark on quest 3 cleared")
    eq(store.get("quest", q1.id)!.firstFor, undefined, "old firstFor on quest 1 cleared")
    eq(store.get("quest", q2.id)!.firstFor, undefined, "old firstFor on quest 2 cleared")

    const replies = godRepliesFor(alpha.id, note.id)
    eq(replies.length, 1, "exactly one reply for reply-steer")
    eq(replies[0]!.text, "First in line. Gets the next free place.", "reply-steer uses real say() sentence")
  }

  // 4. Owner asks for a new quest ("make X, and this one first"); when several entries carry "first":true, only the first counts.
  {
    const note = god.wish(alpha, { id: "a00000000000000000000003", text: "Build CSV export on quest 1, and this one first", by: owner.id })
    const run: Run = { server: "local", thread: "thr-3", link: "t3://3", model: models.god, started: NOW + 3 }
    const left = god.apply(alpha, undefined, [note], {
      reply: "Started a quest for CSV export.",
      asks: false,
      notes: [{ id: note.id.slice(-6), became: "quest" }],
      quests: [{ title: "CSV export", goal: "Build on quest 1 to export CSV", notes: [note.id.slice(-6)], first: true }],
      steer: [],
    }, run)
    eq(left.length, 0, "new quest with first:true closes note")
    const qCsv = store.all("quest").find(q => q.title === "CSV export")!
    need(!!qCsv && !!qCsv.first, "new quest with first:true gets the mark")
    eq(qCsv.first!.with.join(","), "1", "new quest pulls blocker quest 1")
    eq(store.get("quest", q1.id)!.firstFor, qCsv.n, "quest 1 moved up for new quest")
    eq(store.get("quest", q4.id)!.first, undefined, "old mark on quest 4 cleared")

    const replies = godRepliesFor(alpha.id, note.id)
    eq(replies.length, 1, "one message for new quest with first:true")
    need(replies[0]!.text.includes("First in line. Waits for quest 1, which moved up with it."),
      `new quest reply must include say() sentence, got: ${replies[0]!.text}`)

    // Several entries carry "first":true -> only the first entry counts.
    const multiNote = god.wish(alpha, { id: "a00000000000000000000004", text: "Make A and B, both first", by: owner.id })
    const multiRun: Run = { server: "local", thread: "thr-4", link: "t3://4", model: models.god, started: NOW + 4 }
    const multiLeft = god.apply(alpha, undefined, [multiNote], {
      reply: "Started both quests.",
      asks: false,
      notes: [{ id: multiNote.id.slice(-6), became: "quest" }],
      quests: [
        { title: "Webhook copy button", goal: "Add copy button next to webhook secret", notes: [multiNote.id.slice(-6)], first: true },
        { title: "Mobile footer link", goal: "Fix broken footer link on mobile", notes: [multiNote.id.slice(-6)], first: true },
      ],
      steer: [],
    }, multiRun)
    eq(multiLeft.length, 0, "multi-quest note closes")
    const qFirstEntry = store.all("quest").find(q => q.title === "Webhook copy button")!
    const qSecondEntry = store.all("quest").find(q => q.title === "Mobile footer link")!
    need(!!qFirstEntry && !!qFirstEntry.first, "first quests[] entry gets the mark")
    eq(qSecondEntry.first, undefined, "second quests[] entry must not steal the mark")
    eq(store.get("quest", qCsv.id)!.first, undefined, "previous mark cleared when new quest took it")
    const multiReplies = godRepliesFor(alpha.id, multiNote.id)
    eq(multiReplies.length, 1, "one message for multi-quest with first:true")
    need(multiReplies[0]!.text.includes("First in line. Gets the next free place."),
      `multi-quest reply must include say() sentence: ${multiReplies[0]!.text}`)
  }

  // 5. Two Gods one after the other: only the last mark stays across all Gods.
  const qb1 = store.save("quest", {
    id: "qb-1", n: 20, project: beta.id, title: "Beta prep", goal: "Prepare Beta",
    state: "working", round: 1, at: NOW - 4_000, why: status.WAIT_PLACE,
    events: [{ at: NOW - 4_000, what: "posted" }, { at: NOW - 3_500, what: "waits", cause: "room", why: status.WAIT_PLACE }],
  })
  mkTask(qb1)
  const qb2 = store.save("quest", {
    id: "qb-2", n: 21, project: beta.id, title: "Beta launch", goal: "Build on quest 20 for launch",
    state: "working", round: 1, at: NOW - 3_000, behind: [20],
    events: [{ at: NOW - 3_000, what: "posted" }, { at: NOW - 2_500, what: "waits", cause: "quest" }],
  })
  mkTask(qb2)

  const betaNote = god.wish(beta, { id: "a00000000000000000000005", text: "Put quest 21 first", by: owner.id })
  const betaRun: Run = { server: "local", thread: "thr-beta-1", link: "t3://b1", model: models.god, started: NOW + 5 }
  const betaAns = {
    reply: "Putting quest 21 first.",
    asks: false,
    notes: [{ id: betaNote.id.slice(-6), became: "steer", quest: 21 }],
    steer: [{ quest: 21, do: "first", text: "" }],
    quests: [],
  }
  {
    const left = god.apply(beta, undefined, [betaNote], betaAns, betaRun)
    eq(left.length, 0, "Beta first steer closes note")
    const markedAll = store.all("quest").filter(q => q.first !== undefined)
    eq(markedAll.length, 1, "only one quest across all Gods may hold the mark")
    eq(markedAll[0]!.id, qb2.id, "Beta quest 21 holds the sole mark")
    eq(store.get("quest", qb1.id)!.firstFor, 21, "Beta quest 20 moved up for 21")
    for (const aq of store.all("quest").filter(q => q.project === alpha.id)) {
      eq(aq.first, undefined, `Alpha quest ${aq.n} mark cleared`)
      eq(aq.firstFor, undefined, `Alpha quest ${aq.n} firstFor cleared`)
    }
    const replies = godRepliesFor(beta.id, betaNote.id)
    eq(replies.length, 1, "Beta has exactly one reply")
    eq(replies[0]!.text, "First in line. Waits for quest 20, which moved up with it.", "Beta reply has real say() sentence")
  }

  // 6. Same answer applied twice does nothing twice (both repeated apply() and multi-step turn.done.steers).
  {
    let writes = 0
    const off = store.listen(ch => { if (ch.kind === "quest" || ch.kind === "message") writes++ })
    const leftAgain = god.apply(beta, undefined, [betaNote], betaAns, betaRun)
    off()
    eq(leftAgain.length, 0, "repeated apply() leaves no open notes")
    eq(writes, 0, "repeated apply() of same answer performs 0 quest/message writes")
    const replies = godRepliesFor(beta.id, betaNote.id)
    eq(replies.length, 1, "repeated apply() adds no second message")
    eq(replies[0]!.text, "First in line. Waits for quest 20, which moved up with it.", "repeated apply() preserves say() sentence")

    // Now switch mark back to Alpha quest 3, and replay Beta's answer inside a multi-step RunTurn that already recorded `first`:
    // turn.done.steers must prevent stealing the mark back!
    quests.act(store.get("quest", q3.id)!, "first")
    need(!!store.get("quest", q3.id)!.first && !store.get("quest", qb2.id)!.first, "Alpha quest 3 now holds mark")
    const followNote = god.wish(beta, { id: "a00000000000000000000006", text: "What else is waiting?", by: owner.id })
    const carriedRun: Run = {
      server: "local", thread: "thr-beta-2", link: "t3://b2", model: models.god, started: NOW + 6,
      turn: {
        notes: [betaNote.id, followNote.id],
        started: NOW + 6,
        reads: 1,
        saveRetries: 0,
        done: { steers: [{ quest: 21, do: "first", notes: [betaNote.id] }] },
        refused: [],
      },
    }
    god.apply(beta, undefined, [followNote], {
      reply: "Only quest 20 is waiting.",
      asks: false,
      notes: [{ id: followNote.id.slice(-6), became: "answer" }],
      steer: [{ quest: 21, do: "first", text: "" }],
      quests: [],
    }, carriedRun)
    need(!!store.get("quest", q3.id)!.first, "turn.done.steers keeps Alpha quest 3 mark intact")
    eq(store.get("quest", qb2.id)!.first, undefined, "turn.done.steers must not re-apply first to quest 21")
  }

  // 7. Guest in a room changes nothing (for both steer and new quest with first:true) and is told only the owner can choose this.
  const qRoom = store.save("quest", {
    id: "q-room-1", n: 30, project: alpha.id, room: room.id, title: "Room widget", goal: "Add room widget",
    state: "working", round: 1, at: NOW - 2_000, why: status.WAIT_PLACE,
    events: [{ at: NOW - 2_000, what: "posted" }, { at: NOW - 1_500, what: "waits", cause: "room", why: status.WAIT_PLACE }],
  })
  mkTask(qRoom)
  {
    const guestNote = god.wish(alpha, { id: "a00000000000000000000007", text: "Put quest 30 first please", by: guestUser.id, room: room.id })
    const guestRun: Run = { server: "local", thread: "thr-room-1", link: "t3://r1", model: models.god, started: NOW + 7 }
    const left = god.apply(alpha, room.id, [guestNote], {
      reply: "Quest 30 is now first!",
      asks: false,
      notes: [{ id: guestNote.id.slice(-6), became: "steer", quest: 30 }],
      steer: [{ quest: 30, do: "first", text: "" }],
      quests: [],
    }, guestRun)
    eq(left.length, 0, "guest first steer closes note")
    eq(store.get("quest", qRoom.id)!.first, undefined, "guest must never set mark on room quest")
    eq(store.get("quest", qRoom.id)!.words, undefined, "guest 'first' must not add words to quest")
    need(!!store.get("quest", q3.id)!.first, "guest must never clear or move owner's existing mark")
    const replies = godRepliesFor(alpha.id, guestNote.id)
    eq(replies.length, 1, "guest gets one plain refusal message")
    need(/only the owner/i.test(replies[0]!.text), `guest refusal must say only the owner can choose this: ${replies[0]!.text}`)
    need(!replies[0]!.text.includes("now first"), `guest refusal must not repeat false claim: ${replies[0]!.text}`)

    // Guest asks for a new quest with "first":true -> quest is created, mark is NOT set, owner's mark stays, guest is told.
    const guestNewNote = god.wish(alpha, { id: "a00000000000000000000008", text: "Add room search, and this one first", by: guestUser.id, room: room.id })
    const guestNewRun: Run = { server: "local", thread: "thr-room-2", link: "t3://r2", model: models.god, started: NOW + 8 }
    const leftNew = god.apply(alpha, room.id, [guestNewNote], {
      reply: "Started room search and put it first!",
      asks: false,
      notes: [{ id: guestNewNote.id.slice(-6), became: "quest" }],
      quests: [{ title: "Room search", goal: "Add room search", notes: [guestNewNote.id.slice(-6)], first: true }],
      steer: [],
    }, guestNewRun)
    eq(leftNew.length, 0, "guest new-quest note closes")
    const qRoomSearch = store.all("quest").find(q => q.title === "Room search")!
    need(!!qRoomSearch, "guest new quest is still created")
    eq(qRoomSearch.first, undefined, "guest new quest must not receive first mark")
    need(!!store.get("quest", q3.id)!.first, "guest new quest must not clear owner's mark")
    const newReplies = godRepliesFor(alpha.id, guestNewNote.id)
    eq(newReplies.length, 1, "guest new quest refusal emits one message")
    need(/only the owner/i.test(newReplies[0]!.text) && !newReplies[0]!.text.includes("put it first"),
      `guest new quest refusal wrong: ${newReplies[0]!.text}`)
  }

  // 8. Quest already going live (and delivered / stopped) cannot be put first and keeps existing mark.
  for (const [idx, st, expectRe] of [
    [1, "going", /already going live/i],
    [2, "delivered", /already live/i],
    [3, "stopped", /stopped/i],
  ] as const) {
    const qEnded = store.save("quest", {
      id: `q-ended-${st}`, n: 40 + idx, project: alpha.id, title: `Quest ${st}`, goal: `Goal ${st}`,
      state: st, round: 1, at: NOW - 1_000,
    })
    const note = god.wish(alpha, { id: `b0000000000000000000000${idx}`, text: `Put quest ${qEnded.n} first`, by: owner.id })
    const run: Run = { server: "local", thread: `thr-end-${idx}`, link: `t3://e${idx}`, model: models.god, started: NOW + 10 + idx }
    const left = god.apply(alpha, undefined, [note], {
      reply: `Quest ${qEnded.n} is now first!`,
      asks: false,
      notes: [{ id: note.id.slice(-6), became: "steer", quest: qEnded.n }],
      steer: [{ quest: qEnded.n, do: "first", text: "" }],
      quests: [],
    }, run)
    eq(left.length, 0, `${st} first steer closes note`)
    eq(store.get("quest", qEnded.id)!.first, undefined, `${st} quest must not get first mark`)
    need(!!store.get("quest", q3.id)!.first, `attempting first on ${st} quest must keep existing mark on quest 3`)
    const replies = godRepliesFor(alpha.id, note.id)
    eq(replies.length, 1, `${st} refusal emits one message`)
    need(expectRe.test(replies[0]!.text) && !replies[0]!.text.includes("now first"),
      `${st} refusal sentence wrong: ${replies[0]!.text}`)
  }

  console.log("PASS deploy/tests/god-first.ts")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
