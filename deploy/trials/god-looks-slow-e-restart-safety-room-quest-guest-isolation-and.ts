/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { KeptTask } from "../../src/quests.ts"
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { gitCmd, quests, statusMod, sharedMod, stuckMod, slowMod, needsMod, touchFakeThread, ageFilesRecursive, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("god looks slow: e restart safety, room quest guest isolation, and ask gives one need", async c => {
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.lookMs = 20
  const MIN = 60_000
  slowMod.slowTiming.fixedMs.build = 60_000

  const owner = c.store.save("user", { id: "u-slow-o", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
  const guestUser = c.store.save("user", { id: "u-slow-g", name: "Guest", email: "g@test.invalid", role: "guest", at: 2 })
  const outUser = c.store.save("user", { id: "u-slow-out", name: "Outsider", email: "out@test.invalid", role: "guest", at: 3 })
  const guestMe = { id: guestUser.id, owner: false, session: "s-guest" } as const
  const outMe = { id: outUser.id, owner: false, session: "s-out" } as const
  const p = c.project({ name: "RoomSlow", push: "alone" })
  c.store.savePeople(p.id, [guestUser.id], [])

  // Part 1: Restart between wake and answer, and between answer and action -> nothing happens twice!
  {
    let b1Thread = ""
    c.agent(byRole({
      leader: json({
        summary: "Write restart.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Restart build", brief: "Write restart.txt", role: "builder", done_means: "restart.txt exists", files: ["restart.txt"], after: [] }],
        tests: ["restart.txt exists"],
        ask: false,
      }),
      builder: t => {
        if (/Stop now/i.test(t.message)) return { text: "Stopped." }
        if (!b1Thread) {
          b1Thread = t.thread
          t.write("restart.txt", "part1\n")
          const oldSec = Math.floor((Date.now() - 40 * MIN) / 1000)
          gitCmd(["add", "-A"], t.worktree)
          Bun.spawnSync(["git", "commit", "-q", "-m", "WIP"], {
            cwd: t.worktree,
            env: { ...process.env, GIT_AUTHOR_DATE: `${oldSec} +0000`, GIT_COMMITTER_DATE: `${oldSec} +0000` },
          })
          gitCmd(["push", "-q", "-u", "origin", `HEAD:${t.branch}`], t.worktree)
          ageFilesRecursive(t.worktree, new Date(Date.now() - 40 * MIN))
          return { text: "", status: "running" }
        }
        t.write("restart.txt", "part1\npart2\n")
        t.ship("Done")
        return json({ done: true, summary: "Done" })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Done", evidence: ["ok"], problems: [] }),
      god: () => ({ text: "", status: "running" }),
    }))

    const qR = c.post(p, { title: "Restart slow safety", goal: "restart.txt has both" })
    const tR = await c.waitUntil("restart builder running", () => {
      const t = c.tasks(qR.id)[0]
      return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
    })
    touchFakeThread(tR.run!.thread, new Date(Date.now() - 40 * MIN).toISOString())
    c.store.save("task", { ...tR, run: { ...tR.run!, started: Date.now() - 5 * MIN } })

    // Simulate restart between wake and answer: calling slowWatchTick repeatedly wakes only once.
    stuckMod.resetSlowWatch()
    stuckMod.slowWatchTick(() => {})
    stuckMod.resetSlowWatch()
    stuckMod.slowWatchTick(() => {})
    const wakes = c.store.all("message").filter(m => m.wake?.quest === qR.id)
    need(wakes.length === 1, `Expected exactly 1 wake note across restart, got ${wakes.length}`)
    need((c.store.get("quest", qR.id)?.looked ?? []).includes(`build:${b1Thread}`), "Case key must be saved in quest.looked with help.case.")

    // Simulate restart between answer and action: replay applyWakeAnswer twice and executeSlowPending twice.
    const wn = wakes[0]!
    const ans = { reply: "Restarting stalled build once.\nGoing from saved work.", fix: { do: "repair", text: "Add part2 to restart.txt." } }
    need(stuckMod.applyWakeAnswer(p, wn, ans).ok, "First applyWakeAnswer must succeed")
    need(stuckMod.applyWakeAnswer(p, wn, ans).ok, "Second applyWakeAnswer must be idempotent")
    await stuckMod.executeSlowPending(qR.id)
    await stuckMod.executeSlowPending(qR.id)
    const fixMsgs = c.store.all("message").filter(m => m.id === stuckMod.fixChatId(qR.id, wn.wake!.n))
    need(fixMsgs.length === 1, `Expected 1 fix chat message after replayed executeSlowPending, got ${fixMsgs.length}`)
    const tAfter = c.tasks(qR.id)[0] as KeptTask | undefined
    need(!!tAfter && tAfter.state === "waiting" && tAfter.parked?.thread === b1Thread, "Quiet task must be parked and waiting once.")
    c.act(c.store.get("quest", qR.id)!, "stop")
  }

  // Part 2: Room quest + ask -> guest sees nothing, owner gets exactly 1 need without Try again, owner answer restarts quiet step.
  {
    let roomThread = ""
    let secondSawAnswer = false
    c.agent(byRole({
      leader: json({
        summary: "Write room.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Room slow build", brief: "Write room.txt", role: "builder", done_means: "room.txt exists", files: ["room.txt"], after: [] }],
        tests: ["room.txt exists"],
        ask: false,
      }),
      builder: t => {
        if (/Stop now/i.test(t.message)) return { text: "Stopped." }
        if (!roomThread) {
          roomThread = t.thread
          t.write("room.txt", "draft\n")
          const oldSec = Math.floor((Date.now() - 40 * MIN) / 1000)
          gitCmd(["add", "-A"], t.worktree)
          Bun.spawnSync(["git", "commit", "-q", "-m", "WIP room"], {
            cwd: t.worktree,
            env: { ...process.env, GIT_AUTHOR_DATE: `${oldSec} +0000`, GIT_COMMITTER_DATE: `${oldSec} +0000` },
          })
          gitCmd(["push", "-q", "-u", "origin", `HEAD:${t.branch}`], t.worktree)
          ageFilesRecursive(t.worktree, new Date(Date.now() - 40 * MIN))
          return { text: "", status: "running" }
        }
        secondSawAnswer = t.message.includes("Should we restart with the fallback config? Yes or no.")
          && t.message.includes('The owner answered: "Yes"')
        t.write("room.txt", "final\n")
        t.ship("Final room work")
        return json({ done: true, result: "Finished room.txt.", summary: "Done." })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Finished room quest.", evidence: ["ok"], problems: [] }),
      god: () => json({
        reply: "Room build has been quiet for a while.\nShould we restart with the fallback config? Yes or no.",
        fix: { do: "ask", text: "Should we restart with the fallback config? Yes or no." },
      }),
    }))

    const qRoom = c.post(p, { title: "Room slow quest", goal: "room.txt says final", by: guestUser.id })
    const tRoom = await c.waitUntil("room builder running", () => {
      const t = c.tasks(qRoom.id)[0]
      return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
    })
    touchFakeThread(tRoom.run!.thread, new Date(Date.now() - 40 * MIN).toISOString())
    c.store.save("task", { ...tRoom, run: { ...tRoom.run!, started: Date.now() - 5 * MIN } })

    const qAsked = await c.waitFor(qRoom.id, x => x.help?.case !== undefined && x.help.state === "asked")
    const fixMsg = c.store.all("message").find(m => m.id.startsWith(`fix-${qRoom.id}-`))!
    need(!!fixMsg && !fixMsg.to, "Fix question message must ask only the owner (to undefined).")
    need(sharedMod.view(outMe, "message", fixMsg) === undefined, "Outsider must never see the fix question message.")
    need(!sharedMod.docsFor(guestMe).message.some(m => !!m.wake), "Member docsFor must exclude wake messages.")
    const guestQ = sharedMod.view(guestMe, "quest", qAsked) as Quest | undefined
    need(!!guestQ && !guestQ.looked && !guestQ.godNote && !guestQ.twiceReset && !guestQ.help?.pending && !guestQ.help?.case?.thread && !guestQ.help?.case?.line,
      "Member quest view must never expose looked, godNote, twiceReset, pending, thread or timing line.")
    need(!needsMod.needsYou(guestQ!), "Owner-only fix question must not need a member.")
    need(sharedMod.view(outMe, "quest", qAsked) === undefined, "Outsider must never see the quest.")
    const guestStatus = statusMod.say(qAsked, c.tasks(qRoom.id), { guest: true })
    need(!guestStatus.now.includes("fallback config"), "Guest status must never expose the question.")

    // Exactly ONE need for the owner, with the question text and NO 'Try again'.
    const ownerNeeds = needsMod.openNeeds({
      quests: [qAsked],
      tasks: c.tasks(qRoom.id),
      messages: c.store.all("message"),
      projects: [p],
      users: [owner, guestUser],
    }).filter(n => n.quest === qRoom.id || n.message === fixMsg.id)
    need(ownerNeeds.length === 1, `Expected exactly 1 need when slow step asks, got ${ownerNeeds.length}: ${JSON.stringify(ownerNeeds)}`)
    need(ownerNeeds[0]!.body.includes("Should we restart with the fallback config?"), `Need must hold question text: ${ownerNeeds[0]!.body}`)
    need(!ownerNeeds[0]!.answers.some(a => a.do === "again" || /try again/i.test(a.label)),
      `Slow ask need must not offer Try again: ${JSON.stringify(ownerNeeds[0]!.answers)}`)
    const memberNeeds = needsMod.openNeeds({
      quests: [qAsked],
      tasks: c.tasks(qRoom.id),
      messages: c.store.all("message"),
      projects: [p],
      users: [owner, guestUser],
      member: guestUser.id,
    }).filter(n => n.quest === qRoom.id || n.message === fixMsg.id)
    need(memberNeeds.length === 0, `Member must get 0 needs for owner-only slow question, got ${JSON.stringify(memberNeeds)}`)

    // Owner answers -> quiet step restarts with Q&A in its words -> delivers!
    quests.add(qAsked, "Yes")
    const doneRoom = await c.waitFor(qRoom.id, x => x.state === "delivered")
    need(doneRoom.state === "delivered" && secondSawAnswer, "Quiet step must restart with question and owner answer in its words.")
    need(c.mainFile(p, "room.txt") === "final\n", "Room quest must deliver final work.")
  }
})
