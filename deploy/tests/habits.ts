/**
 * Checks for owner routines ("habits"): schedule parsing in EN/PT, DST transitions, minimum 15-minute interval,
 * off/on, idempotent message IDs, real SIGKILL between sending and saving, late grace window, open-note skip,
 * guest/room/habit-origin guards, secrets, and workspace limit.
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function sameArr(a: readonly number[], b: readonly number[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

// Subprocess modes for the real SIGKILL test between sending (wish) and saving (habit).
const mode = process.argv.find(a => a.startsWith("--sigkill="))?.split("=")[1]
if (mode === "crash" || mode === "recover") {
  const { habitsDue, habitMessageId } = await import("../../src/habits.ts")
  const { all, get, listen } = await import("../../src/store.ts")
  const habitId = process.env.ICHOR_TEST_HABIT!
  const due = Number(process.env.ICHOR_TEST_DUE!)
  if (mode === "crash") {
    listen(c => {
      if (c.kind === "message" && "doc" in c && c.doc.habit === habitId) {
        // Die immediately after wish() writes the message to SQLite and before habitsDue() saves the habit.
        process.kill(process.pid, "SIGKILL")
      }
    })
    habitsDue(due)
    throw new Error("Child should have been killed by SIGKILL before reaching here.")
  } else {
    // Verify the crash left the message persisted and the habit un-updated.
    const msgId = habitMessageId(habitId, due)
    need(get("message", msgId), "Message was not persisted before SIGKILL.")
    const before = get("habit", habitId)
    need(before && before.last === undefined && before.next === due, "Habit was unexpectedly updated before SIGKILL.")
    const sent = habitsDue(due + 30_000)
    need(sent.length === 0, `Recovery sent ${sent.length} duplicate message(s).`)
    const msgs = all("message").filter(m => m.habit === habitId)
    need(msgs.length === 1 && msgs[0]!.id === msgId, `Expected exactly 1 message after recovery, found ${msgs.length}.`)
    const after = get("habit", habitId)!
    need(after.last === due && after.next !== undefined && after.next > due, "Habit last/next did not advance on recovery.")
    need(!after.skipped, `Habit should not be marked skipped after crash recovery, got: ${after.skipped}`)
    process.exit(0)
  }
}

// Make a throwaway ICHOR_HOME before importing anything from src/.
const tmp = mkdtempSync("/tmp/ichor-habits-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const { checkWhen, nextRun, readWhen, sayWhen, validZone } = await import("../../src/when.ts")
  const { habitMessageId, habitsDue, MAX_HABITS, removeHabit, setHabit } = await import("../../src/habits.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { GOD } = await import("../../src/prompts.ts")
  const { all, get, save } = await import("../../src/store.ts")
  type Project = import("../../src/types.ts").Project
  type Run = import("../../src/types.ts").Run

  // 0. Prompt size stays within 400 chars.
  need(GOD.length <= 400, `GOD prompt is too long: ${GOD.length} characters.`)

  // 1. Time zone validation.
  need(validZone("America/Sao_Paulo"), "America/Sao_Paulo must be valid.")
  need(validZone("Europe/Berlin"), "Europe/Berlin must be valid.")
  need(validZone("UTC"), "UTC must be valid.")
  need(!validZone("Mars/Olympus"), "Invalid zone must be rejected.")
  need(!validZone("+02:00"), "Bare offset must not count as an IANA zone.")
  need(!validZone(""), "Empty zone must be rejected.")

  // 2. readWhen in English and Portuguese.
  const en1 = readWhen("every weekday at 8, tell me what is open")
  need(en1 && "at" in en1.when && sameArr(en1.when.days, [1, 2, 3, 4, 5]) && en1.when.at === "08:00" && en1.rest === "tell me what is open", `Bad en1: ${JSON.stringify(en1)}`)

  const en1p = readWhen("Every weekday (Monday to Friday) at 09:00")
  need(en1p && "at" in en1p.when && sameArr(en1p.when.days, [1, 2, 3, 4, 5]) && en1p.when.at === "09:00" && en1p.rest === "", `Bad en1p: ${JSON.stringify(en1p)}`)

  const en2 = readWhen("every day at 18:30")
  need(en2 && "at" in en2.when && sameArr(en2.when.days, [0, 1, 2, 3, 4, 5, 6]) && en2.when.at === "18:30" && en2.rest === "", `Bad en2: ${JSON.stringify(en2)}`)

  const en3 = readWhen("8am")
  need(en3 && "at" in en3.when && sameArr(en3.when.days, [0, 1, 2, 3, 4, 5, 6]) && en3.when.at === "08:00" && en3.rest === "", `Bad en3: ${JSON.stringify(en3)}`)

  const en4 = readWhen("mondays and thursdays at 9")
  need(en4 && "at" in en4.when && sameArr(en4.when.days, [1, 4]) && en4.when.at === "09:00", `Bad en4: ${JSON.stringify(en4)}`)

  const en5 = readWhen("every 2 hours")
  need(en5 && "every" in en5.when && en5.when.every === 120 && sameArr(en5.when.days, [0, 1, 2, 3, 4, 5, 6]), `Bad en5: ${JSON.stringify(en5)}`)

  const en6 = readWhen("every 15 minutes between 9 and 17")
  need(en6 && "every" in en6.when && en6.when.every === 15 && en6.when.from === "09:00" && en6.when.to === "17:00", `Bad en6: ${JSON.stringify(en6)}`)

  const enTail = readWhen("tell me what is open every weekday at 8")
  need(enTail && "at" in enTail.when && sameArr(enTail.when.days, [1, 2, 3, 4, 5]) && enTail.when.at === "08:00" && enTail.rest === "tell me what is open", `Bad enTail: ${JSON.stringify(enTail)}`)

  const pt1 = readWhen("todo dia útil às 8, me diga o que está aberto")
  need(pt1 && "at" in pt1.when && sameArr(pt1.when.days, [1, 2, 3, 4, 5]) && pt1.when.at === "08:00" && pt1.rest === "me diga o que está aberto", `Bad pt1: ${JSON.stringify(pt1)}`)

  const pt2 = readWhen("todos os dias às 18:30")
  need(pt2 && "at" in pt2.when && sameArr(pt2.when.days, [0, 1, 2, 3, 4, 5, 6]) && pt2.when.at === "18:30", `Bad pt2: ${JSON.stringify(pt2)}`)

  const pt3 = readWhen("segundas e quintas às 9h, revisar fila")
  need(pt3 && "at" in pt3.when && sameArr(pt3.when.days, [1, 4]) && pt3.when.at === "09:00" && pt3.rest === "revisar fila", `Bad pt3: ${JSON.stringify(pt3)}`)

  const pt4 = readWhen("a cada 2 horas")
  need(pt4 && "every" in pt4.when && pt4.when.every === 120, `Bad pt4: ${JSON.stringify(pt4)}`)

  const pt5 = readWhen("a cada 15 minutos entre 9 e 17")
  need(pt5 && "every" in pt5.when && pt5.when.every === 15 && pt5.when.from === "09:00" && pt5.when.to === "17:00", `Bad pt5: ${JSON.stringify(pt5)}`)

  const pt6 = readWhen("de segunda a sexta às 8h30")
  need(pt6 && "at" in pt6.when && sameArr(pt6.when.days, [1, 2, 3, 4, 5]) && pt6.when.at === "08:30", `Bad pt6: ${JSON.stringify(pt6)}`)

  need(!readWhen("tell me what is open"), "Plain sentence with no time must not parse.")
  need(!readWhen("check 8 open issues"), "Bare number in wish must not parse as a schedule.")
  need(!readWhen("every weekday"), "Days without time must not parse.")
  need(!readWhen("at 25:00"), "Invalid hour must not parse.")

  // sayWhen check
  need(sayWhen(en1.when) === "Every weekday at 08:00", `Unexpected sayWhen: ${sayWhen(en1.when)}`)
  need(sayWhen(en6.when) === "Every 15 minutes between 09:00 and 17:00", `Unexpected sayWhen: ${sayWhen(en6.when)}`)

  // 3. Minimum 15 minutes: 15 accepted, 10 refused.
  need(!checkWhen({ days: [0, 1, 2, 3, 4, 5, 6], every: 15 }), "every: 15 must be accepted.")
  need(!!checkWhen({ days: [0, 1, 2, 3, 4, 5, 6], every: 10 }), "every: 10 must be refused.")
  const tenParsed = readWhen("every 10 minutes, ping me")
  need(tenParsed && !!checkWhen(tenParsed.when), "readWhen + checkWhen must refuse every 10 minutes.")

  // 3b. Interval spacing across midnight, windows, and DST: never less than 15 minutes between consecutive runs.
  {
    const MIN_GAP_MS = 15 * 60_000
    const allDays = [0, 1, 2, 3, 4, 5, 6]
    const walkDays = (label: string, when: import("../../src/types.ts").When, tz: string, startIso: string, daysCount: number) => {
      need(!checkWhen(when), `${label}: checkWhen rejected valid schedule: ${checkWhen(when)}`)
      const startMs = Date.parse(startIso)
      const endMs = startMs + daysCount * 86_400_000
      let prev = nextRun(when, tz, startMs - 1)
      let runs = 1
      let minGap = Number.POSITIVE_INFINITY
      const seen: number[] = [prev]
      while (prev < endMs) {
        const cur = nextRun(when, tz, prev)
        const gap = cur - prev
        need(gap >= MIN_GAP_MS, `${label}: gap under 15 minutes (${gap / 60_000}m) between ${new Date(prev).toISOString()} and ${new Date(cur).toISOString()}`)
        if (gap < minGap) minGap = gap
        prev = cur
        runs++
        seen.push(cur)
      }
      need(runs > daysCount, `${label}: expected multiple runs across ${daysCount} days, got ${runs}`)
      return { runs, minGap, seen }
    }

    for (const every of [16, 17, 1435, 1439]) {
      // Unbounded (00:00..23:59 default)
      walkDays(`every ${every}m UTC`, { days: allDays, every }, "UTC", "2026-04-01T00:00:00Z", 5)
      // Explicit window 00:00 to 23:59
      walkDays(`every ${every}m 00:00-23:59 UTC`, { days: allDays, every, from: "00:00", to: "23:59" }, "UTC", "2026-04-01T00:00:00Z", 5)
      // Across Europe/Berlin spring-forward (2026-03-29) and fall-back (2026-10-25)
      walkDays(`every ${every}m 00:00-23:59 Berlin spring`, { days: allDays, every, from: "00:00", to: "23:59" }, "Europe/Berlin", "2026-03-27T00:00:00Z", 5)
      walkDays(`every ${every}m 00:00-23:59 Berlin fall`, { days: allDays, every, from: "00:00", to: "23:59" }, "Europe/Berlin", "2026-10-23T00:00:00Z", 5)
    }

    // Offset window near midnight: 00:05 to 23:59 with every 17m (23:53 is 12m before 00:05 -> must be skipped).
    walkDays("every 17m 00:05-23:59 UTC", { days: allDays, every: 17, from: "00:05", to: "23:59" }, "UTC", "2026-04-01T00:00:00Z", 4)

    // Exact boundary spot checks:
    // every 17m: 23:31 -> skips 23:48 -> jumps to 00:00 next day (29m gap).
    const after2331 = nextRun({ days: allDays, every: 17 }, "UTC", Date.parse("2026-04-01T23:31:00Z"))
    need(after2331 === Date.parse("2026-04-02T00:00:00Z"), `every 17m after 23:31 must jump to 00:00, got ${new Date(after2331).toISOString()}`)
    // every 16m: 23:44 is 16m before 00:00 -> kept!
    const after2328 = nextRun({ days: allDays, every: 16 }, "UTC", Date.parse("2026-04-01T23:28:00Z"))
    need(after2328 === Date.parse("2026-04-01T23:44:00Z"), `every 16m after 23:28 must keep 23:44, got ${new Date(after2328).toISOString()}`)
    // every 1435m: skips 23:55 -> jumps from 00:00 to next day 00:00 (24h gap).
    const after0000_1435 = nextRun({ days: allDays, every: 1435 }, "UTC", Date.parse("2026-04-01T00:00:00Z"))
    need(after0000_1435 === Date.parse("2026-04-02T00:00:00Z"), `every 1435m after 00:00 must jump to next day 00:00, got ${new Date(after0000_1435).toISOString()}`)
    // every 1439m with window 00:00-23:59: skips 23:59 -> jumps to next day 00:00.
    const after0000_1439 = nextRun({ days: allDays, every: 1439, from: "00:00", to: "23:59" }, "UTC", Date.parse("2026-04-01T00:00:00Z"))
    need(after0000_1439 === Date.parse("2026-04-02T00:00:00Z"), `every 1439m after 00:00 must jump to next day 00:00, got ${new Date(after0000_1439).toISOString()}`)
  }

  // 4. Weekdays at 8 in America/Sao_Paulo (-03:00) and Europe/Berlin (+01:00 winter / +02:00 summer).
  const wk8 = { days: [1, 2, 3, 4, 5], at: "08:00" }
  // Friday 2026-01-16 09:00 BRT = 12:00Z -> next weekday is Monday 2026-01-19 08:00 BRT = 11:00Z.
  const spNext = nextRun(wk8, "America/Sao_Paulo", Date.parse("2026-01-16T12:00:00Z"))
  need(spNext === Date.parse("2026-01-19T11:00:00Z"), `Sao Paulo weekday mismatch: ${new Date(spNext).toISOString()}`)
  // Friday 2026-01-16 07:00 BRT = 10:00Z -> same day 08:00 BRT = 11:00Z.
  const spSame = nextRun(wk8, "America/Sao_Paulo", Date.parse("2026-01-16T10:00:00Z"))
  need(spSame === Date.parse("2026-01-16T11:00:00Z"), `Sao Paulo same-day mismatch: ${new Date(spSame).toISOString()}`)

  // Europe/Berlin winter (CET +01:00): Friday 2026-01-16 09:00 CET = 08:00Z -> Monday 2026-01-19 08:00 CET = 07:00Z.
  const berWin = nextRun(wk8, "Europe/Berlin", Date.parse("2026-01-16T08:00:00Z"))
  need(berWin === Date.parse("2026-01-19T07:00:00Z"), `Berlin winter mismatch: ${new Date(berWin).toISOString()}`)
  // Europe/Berlin summer (CEST +02:00): Friday 2026-07-17 09:00 CEST = 07:00Z -> Monday 2026-07-20 08:00 CEST = 06:00Z.
  const berSum = nextRun(wk8, "Europe/Berlin", Date.parse("2026-07-17T07:00:00Z"))
  need(berSum === Date.parse("2026-07-20T06:00:00Z"), `Berlin summer mismatch: ${new Date(berSum).toISOString()}`)

  // 5. Both clock changes in Europe/Berlin:
  // Spring forward: 2026-03-29, 01:59 CET (+01) -> 03:00 CEST (+02) at 01:00Z.
  // 02:30 does not exist -> must run at the next local time that does exist: 03:00 CEST = 2026-03-29T01:00:00Z.
  const daily0230 = { days: [0, 1, 2, 3, 4, 5, 6], at: "02:30" }
  const springBefore = Date.parse("2026-03-29T00:30:00Z") // 01:30 CET
  const springRun = nextRun(daily0230, "Europe/Berlin", springBefore)
  need(springRun === Date.parse("2026-03-29T01:00:00Z"), `Spring-forward mismatch: got ${new Date(springRun).toISOString()}, expected 2026-03-29T01:00:00.000Z`)
  // Next run after that spring-forward instant must be the following day (2026-03-30 02:30 CEST = 00:30Z).
  const springAfter = nextRun(daily0230, "Europe/Berlin", springRun)
  need(springAfter === Date.parse("2026-03-30T00:30:00Z"), `Post-spring mismatch: got ${new Date(springAfter).toISOString()}`)

  // Fall back: 2026-10-25, 02:30 occurs twice: 00:30Z (CEST +02) and 01:30Z (CET +01). Must run ONCE.
  const fallBefore = Date.parse("2026-10-25T00:00:00Z") // 02:00 CEST
  const fallRun1 = nextRun(daily0230, "Europe/Berlin", fallBefore)
  need(fallRun1 === Date.parse("2026-10-25T00:30:00Z"), `Fall-back first run mismatch: got ${new Date(fallRun1).toISOString()}`)
  // Calling nextRun after the first 02:30 must NOT return the second 02:30 (01:30Z); it must jump to 2026-10-26 02:30 CET (01:30Z next day).
  const fallRun2 = nextRun(daily0230, "Europe/Berlin", fallRun1)
  need(fallRun2 === Date.parse("2026-10-26T01:30:00Z"), `Fall-back ran twice! Got ${new Date(fallRun2).toISOString()}`)

  // Set up workspace and users in the isolated store.
  const p: Project = save("project", {
    id: "proj-1",
    name: "Ichor",
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" },
  })
  save("user", { id: "owner-1", name: "Owner", email: "owner@example.com", role: "owner", at: 1 })
  save("user", { id: "guest-1", name: "Guest", email: "guest@example.com", role: "guest", at: 2 })

  // 6. setHabit validation: 15 min accepted, 10 min refused, secrets refused.
  const h15 = setHabit({ project: p.id, text: "Check queue", tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 15 } }, "owner-1", Date.parse("2026-04-01T09:00:00Z"))
  need(h15.next === Date.parse("2026-04-01T09:15:00Z"), `h15 next mismatch: ${h15.next}`)
  let refused10 = false
  try { setHabit({ project: p.id, text: "Too often", tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 10 } }, "owner-1") } catch { refused10 = true }
  need(refused10, "setHabit must refuse every: 10.")
  let refusedSecret = false
  try { setHabit({ project: p.id, text: "Use sk-live-1234567890abcdef1234", tz: "UTC", when: { days: [1], at: "08:00" } }, "owner-1") } catch { refusedSecret = true }
  need(refusedSecret, "setHabit must refuse secrets.")
  removeHabit(h15.id)

  // 7. Deterministic message ID format & wish() idempotency.
  const mid = habitMessageId("hab-1", 1_700_000_000_000)
  need(/^[0-9a-f]{24}$/.test(mid), `habitMessageId must be 24 lowercase hex digits, got ${mid}`)
  const w1 = wish(p, { id: mid, text: "Ping", by: "owner-1", habit: "hab-1" })
  const w2 = wish(p, { id: mid, text: "Ping", by: "owner-1", habit: "hab-1" })
  need(w1.id === w2.id && all("message").filter(m => m.id === mid).length === 1, "wish() with existing id must return the old message.")

  // 8. Off and on: off never runs; switching on reckons next from now.
  const t0 = Date.parse("2026-04-06T07:00:00Z") // Mon
  const h = setHabit({ project: p.id, text: "Tell me what is open", tz: "UTC", when: { days: [1, 2, 3, 4, 5], at: "08:00" } }, "owner-1", t0)
  need(h.next === Date.parse("2026-04-06T08:00:00Z"), "Initial next mismatch.")
  const hOff = setHabit({ id: h.id, on: false }, "owner-1", t0 + 1000)
  need(!hOff.on && hOff.next === undefined, "Turning off must clear next.")
  need(habitsDue(Date.parse("2026-04-06T08:05:00Z")).length === 0, "Off habit must not run.")
  // Turn back on at 08:30 -> next must be reckoned from now (Tuesday 08:00), not Monday 08:00!
  const hOn = setHabit({ id: h.id, on: true }, "owner-1", Date.parse("2026-04-06T08:30:00Z"))
  need(hOn.on && hOn.next === Date.parse("2026-04-07T08:00:00Z"), `Turning on must reckon next from now, got ${hOn.next && new Date(hOn.next).toISOString()}`)

  // 9. Called twice at due time -> exactly one message.
  const tueDue = Date.parse("2026-04-07T08:00:00Z")
  const runA = habitsDue(tueDue)
  const runB = habitsDue(tueDue)
  need(runA.length === 1 && runB.length === 0, `Expected 1 then 0 messages, got ${runA.length} then ${runB.length}.`)
  need(runA[0]!.habit === h.id && runA[0]!.by === "owner-1" && runA[0]!.note === "open", "Sent message missing habit/by/open note.")

  // 10. Open note skipped: Wednesday 08:00 arrives while Tuesday's note is still open.
  const wedDue = Date.parse("2026-04-08T08:00:00Z")
  const wedRun = habitsDue(wedDue)
  need(wedRun.length === 0, "Habit with previous run still open must be skipped.")
  const afterWed = get("habit", h.id)!
  need(!!afterWed.skipped && afterWed.next === Date.parse("2026-04-09T08:00:00Z"), `Expected skipped reason and Thursday next, got ${JSON.stringify(afterWed)}`)

  // Close Tuesday's note so subsequent runs can fire.
  save("message", { ...runA[0]!, note: "done", became: { kind: "answer" } })

  // 11. 30 minutes late vs 3 hours late.
  // Thursday 08:00 due, clock is 08:30 (30 min late) -> sent once!
  const thuLate30 = Date.parse("2026-04-09T08:30:00Z")
  const thuRun = habitsDue(thuLate30)
  need(thuRun.length === 1, "Run 30 minutes late must be sent once.")
  need(!get("habit", h.id)!.skipped, "Successful run must clear skipped.")
  save("message", { ...thuRun[0]!, note: "done", became: { kind: "answer" } })

  // Friday 08:00 due, clock is 11:00 (3 hours late) -> skipped!
  const friLate3h = Date.parse("2026-04-10T11:00:00Z")
  const friRun = habitsDue(friLate3h)
  need(friRun.length === 0, "Run 3 hours late must be skipped.")
  const afterFri = get("habit", h.id)!
  need(!!afterFri.skipped && afterFri.next === Date.parse("2026-04-13T08:00:00Z"), `3h-late run should be skipped to Monday, got ${JSON.stringify(afterFri)}`)

  // Archived workspace must not run.
  save("project", { ...p, archived: Date.now() } as Project)
  need(habitsDue(Date.parse("2026-04-13T08:00:00Z")).length === 0, "Archived workspace must not run habits.")
  save("project", p) // unarchive
  removeHabit(h.id)

  // 12. Real SIGKILL between sending (wish) and saving (habit) in a separate process!
  const sigHabit = setHabit({ project: p.id, text: "Crash recovery check", tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "10:00" } }, "owner-1", Date.parse("2026-05-01T09:00:00Z"))
  const sigDue = sigHabit.next!
  const env = { ...process.env, ICHOR_HOME: tmp, ICHOR_TEST_HABIT: sigHabit.id, ICHOR_TEST_DUE: String(sigDue) }
  const crashProc = Bun.spawn([process.execPath, import.meta.path, "--sigkill=crash"], { env, stdout: "inherit", stderr: "inherit" })
  await crashProc.exited
  need(crashProc.signalCode === "SIGKILL", `Expected crash child to die with SIGKILL, got exit=${crashProc.exitCode} signal=${crashProc.signalCode}`)

  const recoverProc = Bun.spawn([process.execPath, import.meta.path, "--sigkill=recover"], { env, stdout: "inherit", stderr: "inherit" })
  const recoverExit = await recoverProc.exited
  need(recoverExit === 0, `Recovery child failed with exit code ${recoverExit}`)
  removeHabit(sigHabit.id)

  // 13. God apply(): owner note makes habit (using newest zone), guest/room/habit-origin makes none, bad/too-often replies in chat.
  const fakeRun: Run = { server: "s1", thread: "t1", link: "", model: "a/b:low", started: Date.now() }

  // Guest note -> must NOT create a habit.
  const guestMsg = wish(p, { text: "Every day at 9, report status", by: "guest-1" })
  apply(p, undefined, [guestMsg], {
    reply: "Noted.",
    notes: [{ id: guestMsg.id.slice(-6), became: "answer" }],
    routines: [{ when: "every day at 9", text: "report status" }],
  }, fakeRun)
  need(all("habit").filter(x => x.project === p.id).length === 0, "A guest's note must not create a routine.")

  // Room note (even by owner) -> must NOT create a habit.
  const roomMsg = wish(p, { text: "Every day at 9, report status", by: "owner-1", room: "room-1" })
  apply(p, "room-1", [roomMsg], {
    reply: "Noted.",
    notes: [{ id: roomMsg.id.slice(-6), became: "answer" }],
    routines: [{ when: "every day at 9", text: "report status" }],
  }, fakeRun)
  need(all("habit").filter(x => x.project === p.id).length === 0, "A room message must not create a routine.")

  // Message that itself came from a habit -> must NOT create a habit.
  const habitOriginMsg = wish(p, { text: "Every day at 9, make another routine", by: "owner-1", habit: "some-habit" })
  apply(p, undefined, [habitOriginMsg], {
    reply: "Done.",
    notes: [{ id: habitOriginMsg.id.slice(-6), became: "answer" }],
    routines: [{ when: "every day at 9", text: "make another routine" }],
  }, fakeRun)
  need(all("habit").filter(x => x.project === p.id).length === 0, "A habit-origin message must not create a routine.")

  // Trusted owner note outside rooms -> creates habit using owner's newest habit zone.
  const seed = setHabit({ project: p.id, text: "Seed zone", tz: "America/Sao_Paulo", when: { days: [1], at: "07:00" } }, "owner-1", Date.parse("2026-05-01T08:00:00Z"))
  const ownerMsg = wish(p, { text: "Every weekday at 8, tell me what is open", by: "owner-1" })
  apply(p, undefined, [ownerMsg], {
    reply: "I will check every weekday at 08:00.",
    notes: [{ id: ownerMsg.id.slice(-6), became: "answer" }],
    routines: [{ when: "every weekday at 8", text: "tell me what is open" }],
  }, fakeRun)
  const created = all("habit").find(x => x.text === "tell me what is open")
  need(created && created.tz === "America/Sao_Paulo" && created.by === "owner-1", `God-created habit wrong: ${JSON.stringify(created)}`)
  need(get("message", ownerMsg.id)?.note === "done", "Owner note should be closed as answered.")

  // Unparseable & too-often from God -> plain lines in chat, no new habits.
  const beforeCount = all("habit").length
  const badMsg = wish(p, { text: "Sometimes check things", by: "owner-1" })
  apply(p, undefined, [badMsg], {
    reply: "Okay.",
    notes: [{ id: badMsg.id.slice(-6), became: "answer" }],
    routines: [
      { when: "whenever the moon is blue", text: "check things" },
      { when: "every 5 minutes", text: "spam me" },
    ],
  }, fakeRun)
  need(all("habit").length === beforeCount, "Invalid or too-often God routines must not be saved.")
  need(all("message").some(m => m.id === `habit-bad-${badMsg.id}-1`), "Missing plain chat line for unreadable schedule.")
  need(all("message").some(m => m.id === `habit-often-${badMsg.id}-2`), "Missing plain chat line for too-frequent schedule.")

  // 14. Workspace limit of 20 routines.
  removeHabit(seed.id)
  removeHabit(created.id)
  for (let i = 0; i < MAX_HABITS; i++) {
    setHabit({ project: p.id, text: `Habit ${i + 1}`, tz: "UTC", when: { days: [1], at: "08:00" } }, "owner-1")
  }
  let hitLimit = false
  try { setHabit({ project: p.id, text: "Habit 21", tz: "UTC", when: { days: [1], at: "08:00" } }, "owner-1") } catch { hitLimit = true }
  need(hitLimit, "21st habit in a workspace must be refused.")

  console.log("All habit checks passed (EN/PT readWhen, DST transitions, 15m min, off/on, idempotency, SIGKILL recovery, late grace, open skip, guest/room/habit guards, 20 limit).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
