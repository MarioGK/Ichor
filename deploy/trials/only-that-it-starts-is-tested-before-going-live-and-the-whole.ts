/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario } from "../trial-kit.ts"

await scenario("only that it starts is tested before going live, and the whole check runs afterwards and waits for an owner request", async c => {
  const log = `${root}/whole.log`
  const p = c.project({ push: "alone" }, {
    "scripts/starts.sh": "if [ -f broken-start ]; then echo 'error: it does not start'; exit 1; fi; echo 'It starts.'\n",
    "Makefile": `check:\n\t@echo run >> ${log}; test ! -f bad.txt || { echo 'error: bad.txt breaks the whole check'; exit 1; }\n`,
  })
  // No rented machine here, so an own server does it at once.
  quests.afterTiming.waitMs = 0
  const whole = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0
  let judged = 0, judgePrompt = "", wholeAtJudge = -1, repairGoal = ""
  c.agent(byRole({
    leader: t => {
      const fix = t.message.includes("Repair what the whole check found")
      if (fix) repairGoal = t.message
      return json({ summary: "One.", hard: 1, tasks: [{ n: 1, title: fix ? "Fix it" : "Write it", brief: "Do it", role: "builder", done_means: "ok", proof: [{ run: fix ? "test ! -f bad.txt" : "test -f good.txt", before: true }, { run: "make check", why: "the whole check" }], files: [fix ? "bad.txt" : "good.txt"], after: [] }], tests: ["ok"], ask: false })
    },
    builder: t => {
      if (t.title.includes("Fix it")) { t.git("rm", "-q", "bad.txt"); t.ship("Remove bad.txt") }
      else { t.write("good.txt", "ok\n"); t.write("bad.txt", "bad\n"); t.write("broken-start", "x\n"); t.ship("Write good.txt, and break the start") }
      return json({ done: true, summary: "Done" })
    },
    repair: t => {
      need(t.message.includes("it does not start") && !t.message.includes("bad.txt breaks"), `The start test must be what failed:\n${t.message}`)
      t.git("rm", "-q", "broken-start")
      t.ship("It starts again")
      return json({ done: true, summary: "It starts" })
    },
    judge: t => { judged++; judgePrompt ||= t.message; if (wholeAtJudge < 0) wholeAtJudge = whole(); return json({ passed: true, evidence: ["ok"], problems: [] }) },
  }))
  const q = c.post(p, { title: "Starts first", goal: "good.txt is there" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.round === 2 && wholeAtJudge === 0, `What does not start goes back, and the whole check does not run before the Angel (round ${done.round}, ran ${wholeAtJudge}).`)
  need(done.proofs?.some(x => x.id === "P0" && x.state === "ok") && done.proofs.some(x => x.what.run === "make check" && x.state === "waits"), `The quest must show both: ${JSON.stringify(done.proofs)}`)
  need(judgePrompt.includes("It runs as soon as this is live"), "The Angel must know that the whole check comes later.")
  await c.waitUntil("the failed check is recorded", () => c.store.get("project", p.id)?.after?.state === "bad")
  const reports = c.store.all("message").filter(m => m.project === p.id && m.text.includes("bad.txt breaks the whole check"))
  need(reports.length === 1 && !reports[0]!.note, "Show the failure without queuing a wish.")
  need(!repairGoal && c.store.all("quest").filter(x => x.project === p.id).length === 1, "No automatic repair.")
  const fix = c.post(p, { title: "Repair what the whole check found", goal: reports[0]!.text })
  await c.waitFor(fix.id, x => x.state === "delivered" && !!x.cleaned)
  need(repairGoal.includes("bad.txt breaks the whole check"), "The requested repair must know what failed.")
  await c.waitUntil("the whole check passes on what is live", () => c.store.get("project", p.id)?.after?.state === "ok")
  need(c.store.all("quest").filter(x => x.project === p.id).length === 2, "Only the requested repair.")
})
