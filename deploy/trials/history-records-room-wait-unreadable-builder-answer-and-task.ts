/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, historyMod, assertPartsAddUp, SERVERS, freshLoad, scenario, passCheck, world } from "../trial-kit.ts"

await scenario("history records room wait, unreadable builder answer and task merge conflict", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let t1FirstThread = "", t2Try = 0
  let questId = ""

  // Make all servers full so the quest waits for room first.
  world.fullServers = true
  for (const id of SERVERS) {
    const s = c.store.get("server", id)
    if (s) c.store.show("server", { ...s, load: freshLoad() })
  }

  c.agent(byRole({
    leader: json({
      summary: "Edit shared.txt in two parallel tasks.",
      hard: 1,
      tasks: [
        { n: 1, title: "Task one", brief: "Write line one", role: "builder", done_means: "shared.txt has one", files: [], after: [] },
        { n: 2, title: "Task two", brief: "Write line two", role: "builder", done_means: "shared.txt has one and two", files: [], after: [] },
      ],
      tests: ["shared.txt has both lines"],
      ask: false,
    }),
    builder: async t => {
      if (t.title.includes("Task one")) {
        if (!t1FirstThread) t1FirstThread = t.thread
        if (t.thread === t1FirstThread) return "Sorry, I forgot to include any JSON block."
        t.write("shared.txt", "one\n")
        t.ship("Task one change")
        return json({ done: true, summary: "Wrote one", checks: [{ what: "cat shared.txt", passed: true, saw: "one" }] })
      }
      t2Try++
      if (t2Try === 1) {
        // Hold Task 2 until Task 1 is merged & done on the quest branch so Task 2 deterministically conflicts on mergeAndFinish.
        for (const end = Date.now() + 90_000; Date.now() < end; await Bun.sleep(30)) {
          if (questId && c.tasks(questId).find(x => x.n === 1)?.state === "done") break
        }
        t.write("shared.txt", "two-conflict\n")
        t.ship("Task two conflicting change")
        return json({ done: true, summary: "Wrote two", checks: [{ what: "cat shared.txt", passed: true, saw: "two-conflict" }] })
      }
      t.git("fetch", "-q", "origin")
      const qDoc = c.store.get("quest", questId)!
      try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qDoc.n}`) } catch {}
      t.write("shared.txt", "one\ntwo\n")
      t.ship("Task two merged cleanly")
      return json({ done: true, summary: "Appended two", checks: [{ what: "cat shared.txt", passed: true, saw: "one two" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["shared.txt has one and two"], problems: [] }),
  }))

  const q = c.post(p, { title: "Room wait, answer and merge", goal: "shared.txt has one and two" })
  questId = q.id
  const waitingPlace = await c.waitFor(q.id, x => x.state === "planning" && !!x.events?.some(e => e.what === "waits" && e.cause === "room"))
  need(waitingPlace.why?.includes("short of memory"), `Expected room wait why, got: ${waitingPlace.why}`)

  // Repeated ticks while waiting for room must not write duplicate waits events.
  let extraSaves = 0
  const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q.id) extraSaves++ })
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
  off()
  need(extraSaves === 0, `Expected 0 extra saves while waiting for room, saw ${extraSaves}.`)

  // Free server room and let the quest run to delivery.
  world.fullServers = false
  for (const id of SERVERS) {
    const s = c.store.get("server", id)
    if (s) c.store.show("server", { ...s, load: freshLoad() })
  }

  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(c.mainFile(p, "shared.txt") === "one\ntwo\n", `Unexpected shared.txt: ${c.mainFile(p, "shared.txt")}`)
  const placeWaits = (done.events ?? []).filter(e => e.what === "waits" && e.cause === "room")
  need(placeWaits.length === 1 && done.events?.some(e => e.what === "on"), `Expected 1 waits(room) and on, got ${JSON.stringify(done.events?.filter(e => e.what === "waits" || e.what === "on"))}.`)
  need(done.events?.some(e => e.what === "again" && e.n === 1 && e.cause === "answer"), "Unreadable builder answer must emit again with cause='answer'.")
  need(done.events?.some(e => e.what === "again" && e.n === 2 && e.cause === "merge" && e.from === "task"), "Task merge conflict must emit again with cause='merge' and from='task'.")
  const pastAll = assertPartsAddUp(done, c.tasks(q.id))
  need(pastAll.parts.room > 0, `Expected positive room wait time, got ${pastAll.parts.room}.`)
  need(pastAll.again.some(a => a.cause === "answer") && pastAll.again.some(a => a.cause === "merge"), "past().again must contain answer and merge.")
  const report = historyMod.tell(historyMod.history([done], c.tasks(q.id), p.id))
  need(report.includes(historyMod.partWords.room) && report.includes(historyMod.causeWords.answer) && report.includes(historyMod.causeWords.merge), `Unexpected tell() report:\n${report}`)
})
