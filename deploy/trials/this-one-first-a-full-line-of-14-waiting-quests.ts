/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Load, Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { quests, serversMod, statusMod, syncServerLoads, finishFakeThread, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("this one first: a full line of 14 waiting quests", async c => {
  // 2 servers x 5.9 GB free (least = 4 GB, 0.6 GB/agent): 3 agents/server -> memHead = 0.1 > 0 (shopFits), agentsFit = 0.
  // Subtract aged (>=59.5s) running agents from freeGb too so the 6-agent cap stays exact even on a slow host past WARMING_MS.
  world.customLoadOf = (id: string): Load => {
    const old = serversMod.running(id).filter(r => Date.now() - r.started >= 59_500).length
    return { at: Date.now(), online: true, cores: 6, load1: 0, freeGb: Math.max(4.1, 5.9 - old * 0.6), totalGb: 32, diskGb: 100 }
  }
  syncServerLoads()

  try {
    const seed: Record<string, string> = {}
    for (let i = 1; i <= 6; i++) seed[`src/r${i}.ts`] = "0\n"
    for (let i = 1; i <= 14; i++) seed[`src/w${i}.ts`] = "0\n"
    const p1 = c.project({ push: "alone" }, seed)
    const p2 = c.project({ push: "alone" }, { "src/other1.ts": "0\n" })

    const held = new Map<string, { turn: Turn; file: string; content: string; msg: string }>()
    let releaseAll = false
    const startedRunning = new Set<number>()
    const waitingOrder: number[] = []
    let stoppedRunning = 0

    const finishHeld = (key: string) => {
      const h = held.get(key)
      if (!h) return
      held.delete(key)
      h.turn.write(h.file, h.content)
      h.turn.ship(h.msg)
      finishFakeThread(h.turn.thread, json({ done: true, summary: h.msg, checks: [{ what: "ok", passed: true, saw: "ok" }] }))
    }

    c.agent(byRole({
      leader: t => {
        const rm = /Run quest (\d+)/.exec(t.title)
        if (rm) {
          const i = Number(rm[1])
          return json({
            summary: `Run quest ${i}.`, hard: 2,
            tasks: [{ n: 1, title: `RunTask ${i}`, brief: `Write src/r${i}.ts`, role: "builder", done_means: "ok", files: [`src/r${i}.ts`], after: [] }],
            tests: ["ok"], ask: true,
          })
        }
        const wm = /Wait quest (\d+)/.exec(t.title)
        if (wm) {
          const i = Number(wm[1])
          return json({
            summary: `Wait quest ${i}.`, hard: 2,
            tasks: [{ n: 1, title: `WaitTask ${i}`, brief: `Write src/w${i}.ts`, role: "builder", done_means: "ok", files: [`src/w${i}.ts`], after: [] }],
            tests: ["ok"], ask: i !== 14,
          })
        }
        return json({
          summary: "Other project quest.", hard: 2,
          tasks: [{ n: 1, title: "OtherTask 1", brief: "Write src/other1.ts", role: "builder", done_means: "ok", files: ["src/other1.ts"], after: [] }],
          tests: ["ok"], ask: true,
        })
      },
      builder: t => {
        const rm = /RunTask (\d+)/.exec(t.title)
        if (rm) {
          const i = Number(rm[1])
          startedRunning.add(i)
          if (!releaseAll) {
            held.set(`r${i}`, { turn: t, file: `src/r${i}.ts`, content: `run-${i}\n`, msg: `run ${i}` })
            return { status: "running", text: "" }
          }
          t.write(`src/r${i}.ts`, `run-${i}\n`)
          t.ship(`run ${i}`)
          return json({ done: true, summary: `run ${i}`, checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        const wm = /WaitTask (\d+)/.exec(t.title)
        if (wm) {
          const i = Number(wm[1])
          waitingOrder.push(i)
          if (!releaseAll && i !== 14) {
            held.set(`w${i}`, { turn: t, file: `src/w${i}.ts`, content: `wait-${i}\n`, msg: `wait ${i}` })
            return { status: "running", text: "" }
          }
          t.write(`src/w${i}.ts`, `wait-${i}\n`)
          t.ship(`wait ${i}`)
          return json({ done: true, summary: `wait ${i}`, checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        t.write("src/other1.ts", "other-1\n")
        t.ship("other 1")
        return json({ done: true, summary: "other 1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // 1. Plan 6 running quests, 13 independent waiting quests, and 1 cross-project quest (with ask:true so Leaders finish before builders fill memory).
    const rQuests: Quest[] = []
    for (let i = 1; i <= 6; i++) rQuests.push(c.post(p1, { title: `Run quest ${i}`, goal: `Run quest ${i} writes src/r${i}.ts` }))
    const wQuests: Quest[] = []
    for (let i = 1; i <= 13; i++) wQuests.push(c.post(p1, { title: `Wait quest ${i}`, goal: `Wait quest ${i} writes src/w${i}.ts` }))
    const qOther = c.post(p2, { title: "Other project first", goal: "Other project quest writes src/other1.ts" })
    for (const q of [...rQuests, ...wQuests, qOther]) await c.waitFor(q.id, x => x.state === "asking", 45_000)

    // 14th waiting quest builds on waiting quests 11 and 12 (planned at once, then waits for them before writing).
    const w11 = wQuests[10]!
    const w12 = wQuests[11]!
    const w14 = c.post(p1, { title: "Wait quest 14", goal: `Build on quests ${w11.n} and ${w12.n}: Wait quest 14 writes src/w14.ts` })
    wQuests.push(w14)
    await c.waitFor(w14.id, x => x.state === "working" && !!x.behind?.includes(w11.n) && !!x.behind?.includes(w12.n), 30_000)

    // 2. Start the 6 running quests so all 6 slots are full, then Go on W1..W13 so all 14 wait.
    for (const q of rQuests) c.act(c.store.get("quest", q.id)!, "go")
    await c.waitUntil(
      "six running builders active with saved runs",
      () => startedRunning.size === 6 && rQuests.every(q => c.tasks(q.id).some(t => t.state === "running" && !!t.run && !t.run.ended)),
      45_000,
    )
    for (let i = 0; i < 13; i++) c.act(c.store.get("quest", wQuests[i]!.id)!, "go")
    for (let i = 0; i < 13; i++) {
      await c.waitFor(wQuests[i]!.id, x => x.state === "working" && x.why === statusMod.WAIT_PLACE, 20_000)
    }
    need(waitingOrder.length === 0, `No waiting quest may start while 6 run: ${waitingOrder.join(",")}`)

    // 3. Mark W14 "This one first": W11 and W12 move up with it; no running quest is stopped; 0 extra saves over ticks.
    c.act(c.store.get("quest", w14.id)!, "first")
    const marked14 = c.store.get("quest", w14.id)!
    need(marked14.first?.with.join(",") === `${w11.n},${w12.n}`, `Expected first.with=[${w11.n},${w12.n}], got ${JSON.stringify(marked14.first)}`)
    need(c.store.get("quest", w11.id)?.firstFor === w14.n && c.store.get("quest", w12.id)?.firstFor === w14.n, "W11 and W12 must carry firstFor = W14.n")
    const st14 = statusMod.say(marked14, c.tasks(w14.id))
    need(st14.now === `First in line. Waits for quests ${w11.n} and ${w12.n}, which moved up with it.` && st14.act === undefined, `Unexpected marked W14 status: ${JSON.stringify(st14)}`)
    const st11 = statusMod.say(c.store.get("quest", w11.id)!, c.tasks(w11.id))
    need(st11.now === `Moved up for quest ${w14.n}. Gets the next free place.`, `Unexpected moved-up W11 status: ${JSON.stringify(st11)}`)

    let extraSaves = 0
    const offSaves = c.store.listen(ch => { if (ch.kind === "quest") extraSaves++ })
    for (let i = 0; i < 4; i++) { syncServerLoads(); quests.tick(); await Bun.sleep(25) }
    offSaves()
    need(extraSaves === 0, `Expected 0 extra saves while line is unchanged, saw ${extraSaves}`)
    for (const q of rQuests) {
      if (c.store.get("quest", q.id)?.state !== "working") stoppedRunning++
    }
    need(stoppedRunning === 0, "Marking first must never stop or pause any running quest.")

    // 4. Open places one by one: W11 starts first, then W12 starts second!
    finishHeld("r1")
    await c.waitFor(rQuests[0]!.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitUntil("W11 starts first when place 1 opens", () => waitingOrder.length >= 1, 30_000)
    need(waitingOrder[0] === 11, `Expected W11 to start first, got order ${waitingOrder.join(",")}`)
    await c.waitUntil(
      "W11 saved its run",
      () => held.has("w11") && c.tasks(w11.id).some(t => t.state === "running" && !!t.run && !t.run.ended),
      30_000,
    )

    finishHeld("r2")
    await c.waitFor(rQuests[1]!.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitUntil("W12 starts second when place 2 opens", () => waitingOrder.length >= 2, 30_000)
    need(waitingOrder[1] === 12, `Expected W12 to start second, got order ${waitingOrder.join(",")}`)
    await c.waitUntil(
      "W12 saved its run",
      () => held.has("w12") && c.tasks(w12.id).some(t => t.state === "running" && !!t.run && !t.run.ended),
      30_000,
    )
    need(!waitingOrder.includes(14), "W14 must not start while W11 and W12 are still running.")
    // Confirm R3..R6 are still running untouched.
    for (let i = 2; i < 6; i++) need(c.store.get("quest", rQuests[i]!.id)?.state === "working", `R${i + 1} must still be running`)

    // 5. Finish W11 and W12 so W14 unblocks and takes the next free place ahead of the rest of the line!
    finishHeld("w11")
    finishHeld("w12")
    await c.waitFor(w11.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitFor(w12.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitUntil("W14 starts next after its two blockers", () => waitingOrder.includes(14), 45_000)
    const idx14 = waitingOrder.indexOf(14)
    need(idx14 >= 2 && idx14 <= 3, `Expected W14 right after W11 and W12 (with at most 1 slot opened between them), got order ${waitingOrder.join(",")}`)

    // Wait for W14 to deliver -> its `first` mark must be cleared on delivery!
    const done14 = await c.waitFor(w14.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(done14.first === undefined && done14.firstFor === undefined, `Mark must be gone after delivery: ${JSON.stringify(done14.first)}`)

    // 6. Test switching the mark across projects: mark a waiting quest in p1, then mark one in p2 -> p1 mark removed immediately!
    const stillWaitingP1 = wQuests.slice(0, 13).find(q => {
      const cur = c.store.get("quest", q.id)
      return cur?.state === "working" && cur.why === statusMod.WAIT_PLACE
    })
    need(!!stillWaitingP1, "Expected remaining waiting quests in p1 to test cross-project mark switch")
    c.act(c.store.get("quest", stillWaitingP1!.id)!, "first")
    need(!!c.store.get("quest", stillWaitingP1!.id)?.first, "p1 waiting quest marked first")
    c.act(c.store.get("quest", qOther.id)!, "first")
    need(c.store.get("quest", stillWaitingP1!.id)?.first === undefined, "second mark in p2 must remove the first mark in p1")
    need(!!c.store.get("quest", qOther.id)?.first, "p2 quest now holds the sole mark")
    need(c.store.all("quest").filter(q => q.first !== undefined).length === 1, "exactly one marked quest across all projects")

    // Release all held runs after each fake t3 process has finished writing its run, approve qOther, and verify delivery clears qOther.first.
    releaseAll = true
    await c.waitUntil(
      "all held builders saved their runs",
      () => [...held.values()].every(h => c.store.all("task").some(t => t.run?.thread === h.turn.thread)),
      30_000,
    )
    world.customLoadOf = undefined
    syncServerLoads()
    c.act(c.store.get("quest", qOther.id)!, "go")
    for (const key of [...held.keys()]) finishHeld(key)
    const doneOther = await c.waitFor(qOther.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(doneOther.first === undefined, "p2 quest mark must be gone after delivery")
    for (const q of [...rQuests, ...wQuests]) await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(c.mainFile(p1, "src/w14.ts") === "wait-14\n" && c.mainFile(p2, "src/other1.ts") === "other-1\n", "All delivered files must be on main.")
  } finally {
    world.customLoadOf = undefined
    syncServerLoads()
  }
})
