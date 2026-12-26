/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { shopMod, statusMod, SERVERS, syncServerLoads, finishFakeThread, scenario } from "../trial-kit.ts"

await scenario("three finished quests are compiled together, one job at a time on each server, and only the broken one goes back", async c => {
  const log = `${root}/shop.log`
  const seed = { "check.sh": `s=$(readlink -f /proc/self/cwd); echo "start $$ $(date +%s%N)" >> ${log}; sleep 0.6; r=0; for f in q*.txt; do [ "$f" = "q*.txt" ] || grep -q good "$f" || { echo "error: $f is broken"; r=1; }; done; echo "end $$ $(date +%s%N)" >> ${log}; exit $r\n` }
  const p = c.project({ push: "alone" }, seed), other = c.project({ push: "alone" }, seed)
  // One server only, so everything has to go through one workshop.
  for (const id of SERVERS.slice(1)) c.store.save("server", { ...c.store.get("server", id)!, on: false })
  const nr = (t: Turn) => /Number (\d+)/.exec(t.title + t.message)![1]!
  const writing: (() => void)[] = []
  const repairs: string[] = []
  const judged: string[] = []
  c.agent(byRole({
    leader: t => { const n = nr(t); return json({ summary: `Number ${n}.`, hard: 1, tasks: [{ n: 1, title: `Number ${n}`, brief: `Write q${n}.txt`, role: "builder", done_means: "good", proof: [{ run: `grep -q . q${n}.txt`, before: true }, { run: "bash check.sh", why: "the whole check" }], files: [`q${n}.txt`], after: [] }], tests: ["good"], ask: false }) },
    builder: t => {
      const n = nr(t)
      writing.push(() => {
        t.write(`q${n}.txt`, n === "2" ? "broken\n" : "good\n")
        t.ship(`Number ${n}`)
        finishFakeThread(t.thread, json({ done: true, summary: `Wrote q${n}.txt` }))
      })
      return { status: "running", text: "" }
    },
    repair: t => { const n = nr(t); repairs.push(n); t.write(`q${n}.txt`, "good\n"); t.ship("Repair"); return json({ done: true, summary: "Repaired" }) },
    judge: t => { judged.push(nr(t)); return json({ passed: true, evidence: ["good"], problems: [] }) },
  }))
  try {
    const qs = [1, 2, 3].map(n => c.post(p, { title: `Number ${n}`, goal: `Number ${n} is good` }))
    const alone = c.post(other, { title: "Number 9", goal: "Number 9 is good" })
    await c.waitUntil("all four are being written", () => [...qs, alone].every(q => c.tasks(q.id).some(t => t.state === "running" && !!t.run)))
    // They end at the same moment, so that the workshop finds all three.
    const blocker = shopMod.takeShop(p, "trial")!
    for (const end of writing) end()
    await c.waitUntil("all are ready for the workshop", () => [...qs, alone].every(q => c.store.get("quest", q.id)!.why === statusMod.WAIT_SHOP))
    blocker.leave()
    const done = await Promise.all([...qs, alone].map(q => c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)))
    need(repairs.join() === "2", `Only the broken one goes back, got ${repairs.join()}.`)
    need(done[0]!.round === 1 && done[1]!.round === 2 && done[2]!.round === 1, `Rounds must be 1, 2, 1, got ${done.map(q => q.round).join()}.`)
    need(done[0]!.events!.some(e => e.step === "test" && /Together with quest/.test(e.why ?? "")), "The quest must say that it was tested together with others.")
    need(judged.filter(n => n === "1").length === 1 && judged.filter(n => n === "3").length === 1, `One Angel for each, got ${judged.join()}.`)
    for (const n of [1, 2, 3]) need(c.mainFile(p, `q${n}.txt`) === "good\n", `q${n}.txt must be on main.`)
    // Never two at the same time: every start is followed by its own end.
    const lines = readFileSync(log, "utf8").trim().split("\n")
    for (let i = 0; i < lines.length; i += 2) need(lines[i]!.startsWith("start ") && lines[i + 1]!.split(" ")[1] === lines[i]!.split(" ")[1], `Two checks ran at the same time:\n${lines.join("\n")}`)
  } finally {
    for (const id of SERVERS) c.store.save("server", { ...c.store.get("server", id)!, on: true })
    syncServerLoads()
  }
})
