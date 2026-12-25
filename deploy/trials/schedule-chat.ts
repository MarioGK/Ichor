/**
 * Trial scenarios for changing built-in schedules ("memory", "learn", "threads") through the God chat:
 * time edits, page data sync, off/on toggles, run now & refusal, dedup on replay and multi-step turns,
 * guest/room/other-God/routine isolation, and plain chat notices for unreadable time or name.
 */

export default async function (kit: any) {
  const { scenario, byRole, seq, json, need, makeBareRepo, setHomeUrl, store, god, schedules, rooms, habits, home } = kit

  const tagOf = (msg: string) => msg.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""

  await scenario("schedule chat: owner changes time, toggles off and on, runs now, and page data follows", async (c: any) => {
    const owner = store.save("user", { id: "u-owner-sc1", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
    const guest = store.save("user", { id: "u-guest-sc1", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
    const ownerMe = { id: owner.id, owner: true, session: "s-owner" }
    const guestMe = { id: guest.id, owner: false, session: "s-guest" }

    const p = c.project({ name: "Lantern", push: "ask" })
    schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } })
    schedules.setSchedule({ id: "learn", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:30" } })
    schedules.setSchedule({ id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 } })

    const origClear = schedules.scheduleHooks.clearThreads
    let clearRuns = 0
    schedules.scheduleHooks.clearThreads = async () => {
      clearRuns++
      return { changes: ["Settled 2 threads"] }
    }

    const promptsSeen: string[] = []
    try {
      c.agent(byRole({
        god: seq(
          (t: any) => {
            promptsSeen.push(t.message)
            return json({
              reply: "Moved Tighten the memory to 05:00.",
              asks: false,
              notes: [{ id: tagOf(t.message), became: "answer" }],
              schedule: [{ name: "memory", when: "Every day at 05:00" }],
            })
          },
          (t: any) => {
            promptsSeen.push(t.message)
            return json({
              reply: "Turned Learn off.",
              asks: false,
              notes: [{ id: tagOf(t.message), became: "answer" }],
              schedule: [{ name: "learn", on: false }],
            })
          },
          (t: any) => {
            promptsSeen.push(t.message)
            return json({
              reply: "Turned Learn back on and started clearing threads now.",
              asks: false,
              notes: [{ id: tagOf(t.message), became: "answer" }],
              schedule: [{ name: "learn", on: true }, { name: "threads", run: true }],
            })
          },
          (t: any) => {
            promptsSeen.push(t.message)
            return json({
              reply: "Trying to clear threads now.",
              asks: false,
              notes: [{ id: tagOf(t.message), became: "answer" }],
              schedule: [{ name: "threads", run: true }],
            })
          },
        ),
      }))

      // 1. Owner moves memory to 05:00 -> stored schedule and Schedules page data follow.
      const n1 = god.wish(p, { text: "Tidy the memory at 5 in the morning.", by: owner.id })
      await c.waitUntil("turn 1 finishes", () => store.get("message", n1.id)?.note === "done" && !store.get("project", p.id)?.reading?.length)
      need(promptsSeen[0]!.includes("Schedule memory (Tighten the memory): Every day at 03:00 (UTC, on)"), `Turn 1 missing memory schedule:\n${promptsSeen[0]}`)
      need(promptsSeen[0]!.includes("Schedule learn (Learn): Every day at 03:30 (UTC, on)"), `Turn 1 missing learn schedule:\n${promptsSeen[0]}`)
      need(promptsSeen[0]!.includes("Schedule threads (Clear away threads): Every 6 hours (UTC, on)"), `Turn 1 missing threads schedule:\n${promptsSeen[0]}`)

      const mem1 = store.get("schedule", "memory")!
      need(mem1.on === true && "at" in mem1.when && mem1.when.at === "05:00" && mem1.tz === "UTC" && mem1.next !== undefined,
        `Expected memory at 05:00 UTC on, got ${JSON.stringify(mem1)}`)
      const page1 = rooms.docsFor(ownerMe).schedule
      const pageMem1 = page1.find((s: any) => s.id === "memory")
      need(pageMem1 && "at" in pageMem1.when && pageMem1.when.at === "05:00", `Page data did not follow memory edit: ${JSON.stringify(page1)}`)
      need(rooms.docsFor(guestMe).schedule.length === 0, "Guest page data must contain 0 schedules.")

      // 2. Owner turns learn off -> delta prompt reports only memory change, then learn becomes off.
      const n2 = god.wish(p, { text: "Stop learning at night.", by: owner.id })
      await c.waitUntil("turn 2 finishes", () => store.get("message", n2.id)?.note === "done" && !store.get("project", p.id)?.reading?.length)
      need(promptsSeen[1]!.includes("Routine changes:") && promptsSeen[1]!.includes("Schedule memory (Tighten the memory): Every day at 05:00 (UTC, on)"),
        `Turn 2 delta missing memory change:\n${promptsSeen[1]}`)
      need(!promptsSeen[1]!.includes("Schedule threads"), `Turn 2 delta repeated unchanged threads schedule:\n${promptsSeen[1]}`)

      const learnOff = store.get("schedule", "learn")!
      need(learnOff.on === false && learnOff.next === undefined, `Expected learn off, got ${JSON.stringify(learnOff)}`)
      const pageLearnOff = rooms.docsFor(ownerMe).schedule.find((s: any) => s.id === "learn")
      need(pageLearnOff?.on === false, `Page data did not show learn off: ${JSON.stringify(pageLearnOff)}`)

      // 3. Owner turns learn back on and runs threads now.
      const n3 = god.wish(p, { text: "Turn learning back on and clear the threads now.", by: owner.id })
      await c.waitUntil("turn 3 finishes and threads routine completes", () => {
        const msgDone = store.get("message", n3.id)?.note === "done"
        const rDone = store.all("routine").some((r: any) => r.kind === "threads" && r.state === "done")
        return msgDone && !store.get("project", p.id)?.reading?.length && rDone
      })
      need(promptsSeen[2]!.includes("Schedule learn (Learn): Every day at 03:30 (UTC, off)"), `Turn 3 delta missing learn off:\n${promptsSeen[2]}`)
      const learnOn = store.get("schedule", "learn")!
      need(learnOn.on === true && learnOn.next !== undefined, `Expected learn back on, got ${JSON.stringify(learnOn)}`)
      need(clearRuns === 1, `Expected threads runNow once, saw ${clearRuns}`)
      const pageThreads = rooms.docsFor(ownerMe).schedule.find((s: any) => s.id === "threads")
      need(pageThreads?.said === "Settled 2 threads" && pageThreads.last !== undefined, `Page data did not record threads run: ${JSON.stringify(pageThreads)}`)

      // 4. Refused run now (already running) posts one plain line with fixed id.
      const runningRoutine = store.save("routine", { id: store.newId(), project: "", kind: "threads", state: "running", at: Date.now() })
      const n4 = god.wish(p, { text: "Clear the threads right now again.", by: owner.id })
      await c.waitUntil("turn 4 finishes", () => store.get("message", n4.id)?.note === "done" && !store.get("project", p.id)?.reading?.length)
      const refuseMsg = store.get("message", `schedule-run-${n4.id}-1`)
      need(refuseMsg && refuseMsg.text.includes("Clearing threads is already under way."),
        `Expected fixed-id refusal chat line, got ${JSON.stringify(refuseMsg)}`)
      need(clearRuns === 1, `Refused runNow must not run clearThreads again, saw ${clearRuns}`)
      store.save("routine", { ...runningRoutine, state: "done", ended: Date.now() })
    } finally {
      schedules.scheduleHooks.clearThreads = origClear
    }
  })

  await scenario("schedule chat: same answer twice changes once", async (c: any) => {
    const owner = store.save("user", { id: "u-owner-sc2", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
    const p = c.project({ name: "Beacon", folder: "beacon", push: "ask" })
    schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } })
    schedules.setSchedule({ id: "learn", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:30" } })
    schedules.setSchedule({ id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 } })

    const origClear = schedules.scheduleHooks.clearThreads
    let clearRuns = 0
    schedules.scheduleHooks.clearThreads = async () => {
      clearRuns++
      return { changes: [`Run #${clearRuns}`] }
    }

    try {
      // Part A: Applying the exact same answer twice for the same note changes and runs only once.
      const note = god.wish(p, { text: "Tidy at 6am and clear threads now.", by: owner.id })
      const run = { server: "alpha", thread: "thr-dedup-1", link: "t3://trial/thr-dedup-1", model: p.models.god, started: Date.now() }
      const answer = {
        reply: "Updated memory to 06:00 and cleared threads.",
        asks: false,
        notes: [{ id: note.id.slice(-6), became: "answer" }],
        schedule: [
          { name: "memory", when: "Every day at 06:00" },
          { name: "threads", run: true },
        ],
      }

      god.apply(p, undefined, [note], answer, run)
      await c.waitUntil("first threads run completes", () => store.all("routine").some((r: any) => r.kind === "threads" && r.state === "done"))
      need(clearRuns === 1, `Expected 1 threads run after first apply, got ${clearRuns}`)
      const afterFirst = store.get("schedule", "memory")!
      need("at" in afterFirst.when && afterFirst.when.at === "06:00", `Expected memory at 06:00, got ${JSON.stringify(afterFirst)}`)

      // Owner changes memory to 07:00 elsewhere; replaying the same answer must NOT revert it or run threads again.
      schedules.setSchedule({ id: "memory", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "07:00" } })
      god.apply(p, undefined, [note], answer, run)
      await Bun.sleep(60)
      const afterReplay = store.get("schedule", "memory")!
      need("at" in afterReplay.when && afterReplay.when.at === "07:00", `Replaying same answer must not overwrite later edit: ${JSON.stringify(afterReplay)}`)
      need(clearRuns === 1, `Replaying same answer must not run threads a second time, saw ${clearRuns}`)

      // Part B: Two-step God turn (step 1 schedules + folder read; step 2 repeats same schedule).
      const homeBare = makeBareRepo({
        "skills/release/SKILL.md": "---\nname: release\ndescription: Release steps\n---\nTag rel-YYYY.MM.DD.\n",
      })
      setHomeUrl(homeBare)
      await home.refresh()

      let step2Prompt = ""
      c.agent(byRole({
        god: seq(
          (t: any) => json({
            reply: "",
            asks: false,
            notes: [{ id: tagOf(t.message), became: "answer" }],
            read: ["skills/release/SKILL.md"],
            schedule: [{ name: "threads", when: "Every 3 hours", run: true }],
          }),
          (t: any) => {
            step2Prompt = t.message
            return json({
              reply: "Set threads to every 3 hours, ran it, and release uses rel-YYYY.MM.DD.",
              asks: false,
              notes: [{ id: tagOf(t.message), became: "answer" }],
              schedule: [{ name: "threads", when: "Every 3 hours", run: true }],
            })
          },
        ),
      }))

      const multiNote = god.wish(p, { text: "Limpa as threads a cada 3 horas agora, e o que diz a skill release?", by: owner.id })
      await c.waitUntil("multi-step turn completes", () =>
        store.get("message", multiNote.id)?.note === "done"
        && !store.get("project", p.id)?.reading?.length
        && store.all("routine").filter((r: any) => r.kind === "threads" && r.state === "done").length >= 2,
      )
      need(step2Prompt.includes("Already done (do not repeat these):")
        && step2Prompt.includes("- Schedule: threads: Every 3 hours")
        && step2Prompt.includes("- Schedule: threads: run now"),
        `Step 2 prompt missing already-done schedule lines:\n${step2Prompt}`)
      const thrAfter = store.get("schedule", "threads")!
      need("every" in thrAfter.when && thrAfter.when.every === 180, `Expected threads every 180m, got ${JSON.stringify(thrAfter)}`)
      need(clearRuns === 2, `Multi-step repeat must run threads only once more (total 2), saw ${clearRuns}`)
    } finally {
      schedules.scheduleHooks.clearThreads = origClear
    }
  })

  await scenario("schedule chat: guest, room, another God and routine change nothing; unreadable time gives one plain line", async (c: any) => {
    const owner = store.save("user", { id: "u-owner-sc3", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
    const guest = store.save("user", { id: "u-guest-sc3", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
    const p = c.project({ name: "Harbor", push: "ask" })
    const otherGod = c.project({ name: "Relay", push: "ask" })
    const room = store.save("room", { id: "r-sc3", name: "Shared Hall", owner: owner.id, members: [owner.id, guest.id], gods: [p.id], at: 10 })
    const habit = habits.setHabit({ project: p.id, text: "Check status", tz: "UTC", when: { days: [1, 2, 3, 4, 5], at: "09:00" } }, owner.id)

    schedules.setSchedule({ id: "memory", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" } })
    schedules.setSchedule({ id: "learn", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:30" } })
    schedules.setSchedule({ id: "threads", on: true, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 } })

    const origClear = schedules.scheduleHooks.clearThreads
    let clearRuns = 0
    schedules.scheduleHooks.clearThreads = async () => {
      clearRuns++
      return { changes: ["Should never run"] }
    }

    try {
      const attempt = [
        { name: "memory", when: "Every day at 05:00", on: false },
        { name: "learn", on: false },
        { name: "threads", when: "Every 2 hours", run: true },
      ]
      const runFor = (label: string) => ({ server: "alpha", thread: `thr-${label}`, link: `t3://trial/${label}`, model: p.models.god, started: Date.now() })

      // 1. Guest note -> changes nothing.
      const guestNote = god.wish(p, { text: "Stop memory and clear threads now", by: guest.id })
      god.apply(p, undefined, [guestNote], { reply: "No.", asks: false, notes: [{ id: guestNote.id.slice(-6), became: "answer" }], schedule: attempt }, runFor("guest"))

      // 2. Owner note inside a room -> changes nothing, and room prompt hides schedules.
      const roomNote = god.wish(p, { text: "Stop memory and clear threads now", by: owner.id, room: room.id })
      const roomTurn = god.buildTurn(p, room.id, [roomNote], "", { on: false, skills: [] }, undefined)
      need(!roomTurn.message.includes("Schedule memory") && !roomTurn.message.includes("- routines:"), `Room prompt leaked schedules:\n${roomTurn.message}`)
      god.apply(p, room.id, [roomNote], { reply: "Not in a room.", asks: false, notes: [{ id: roomNote.id.slice(-6), became: "answer" }], schedule: attempt }, runFor("room"))

      // 3. Note from another God -> changes nothing, and prompt does not offer routines/schedule ability.
      const otherGodNote = god.wish(p, { text: "Stop memory and clear threads now", by: otherGod.id })
      const godTurn = god.buildTurn(p, undefined, [otherGodNote], "", { on: false, skills: [] }, undefined)
      need(!godTurn.told.abilities.includes("routines"), `Other God turn must not be offered routines/schedule ability: ${JSON.stringify(godTurn.told.abilities)}`)
      god.apply(p, undefined, [otherGodNote], { reply: "No.", asks: false, notes: [{ id: otherGodNote.id.slice(-6), became: "answer" }], schedule: attempt }, runFor("other-god"))

      // 4. Note sent by a routine -> changes nothing.
      const routineNote = god.wish(p, { text: "Stop memory and clear threads now", by: owner.id, habit: habit.id })
      god.apply(p, undefined, [routineNote], { reply: "No.", asks: false, notes: [{ id: routineNote.id.slice(-6), became: "answer" }], schedule: attempt }, runFor("routine"))

      const mem = store.get("schedule", "memory")!
      const learn = store.get("schedule", "learn")!
      const thr = store.get("schedule", "threads")!
      need(mem.on === true && "at" in mem.when && mem.when.at === "03:00", `memory must be unchanged: ${JSON.stringify(mem)}`)
      need(learn.on === true && "at" in learn.when && learn.when.at === "03:30", `learn must be unchanged: ${JSON.stringify(learn)}`)
      need(thr.on === true && "every" in thr.when && thr.when.every === 360, `threads must be unchanged: ${JSON.stringify(thr)}`)
      need(clearRuns === 0, `Blocked turns must never call clearThreads, saw ${clearRuns}`)

      // 5. Unreadable time -> one plain line via tellChat with fixed id (no duplicate on replay).
      const badTimeNote = god.wish(p, { text: "Tidy memory whenever the moon is full.", by: owner.id })
      const badTimeAnswer = {
        reply: "I tried to update Tighten the memory.",
        asks: false,
        notes: [{ id: badTimeNote.id.slice(-6), became: "answer" }],
        schedule: [{ name: "memory", when: "whenever the moon is full" }],
      }
      god.apply(p, undefined, [badTimeNote], badTimeAnswer, runFor("bad-time"))
      god.apply(p, undefined, [badTimeNote], badTimeAnswer, runFor("bad-time"))
      const badTimeMsgs = store.all("message").filter((m: any) => m.id === `schedule-when-${badTimeNote.id}-1`)
      need(badTimeMsgs.length === 1 && badTimeMsgs[0]?.text.includes("whenever the moon is full") && badTimeMsgs[0]?.text.includes("Tighten the memory"),
        `Expected one plain chat line for unreadable time, got ${JSON.stringify(badTimeMsgs)}`)
      const memStill = store.get("schedule", "memory")!
      need("at" in memStill.when && memStill.when.at === "03:00", `Unreadable time must leave memory unchanged: ${JSON.stringify(memStill)}`)

      // 6. Too-frequent interval -> one plain line explaining minimum interval.
      const tooOftenNote = god.wish(p, { text: "Clear threads every 5 minutes.", by: owner.id })
      god.apply(p, undefined, [tooOftenNote], {
        reply: "Checked threads interval.",
        asks: false,
        notes: [{ id: tooOftenNote.id.slice(-6), became: "answer" }],
        schedule: [{ name: "threads", when: "every 5 minutes" }],
      }, runFor("too-often"))
      const tooOftenMsg = store.get("message", `schedule-when-${tooOftenNote.id}-1`)
      need(tooOftenMsg && tooOftenMsg.text.includes("At least 15 minutes"), `Expected plain min-interval line, got ${JSON.stringify(tooOftenMsg)}`)

      // 7. Unknown schedule name (e.g. trying to switch on own threads) -> one plain line with fixed id.
      const badNameNote = god.wish(p, { text: "Turn on own threads schedule.", by: owner.id })
      god.apply(p, undefined, [badNameNote], {
        reply: "Own threads are only on the Schedules page.",
        asks: false,
        notes: [{ id: badNameNote.id.slice(-6), became: "answer" }],
        schedule: [{ name: "own", on: true }],
      }, runFor("bad-name"))
      const badNameMsg = store.get("message", `schedule-bad-${badNameNote.id}-1`)
      need(badNameMsg && badNameMsg.text.includes('"own"') && badNameMsg.text.includes("memory, learn or threads"),
        `Expected plain unknown-name line, got ${JSON.stringify(badNameMsg)}`)
    } finally {
      schedules.scheduleHooks.clearThreads = origClear
    }
  })
}
