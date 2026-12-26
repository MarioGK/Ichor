/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Kept } from "../../src/quests.ts"
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { finishFakeThread, scenario } from "../trial-kit.ts"

await scenario("the train: finished quests that wait are joined, tested, looked at and landed together", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  const joins: Turn[] = [], looks: string[] = [], writing = new Map<string, Turn>()
  const who = (t: Turn) => /Train quest (\w+)/.exec(t.title)?.[1] ?? /Train quest (\w+)/.exec(t.message)![1]!
  c.agent(byRole({
    leader: t => { const w = who(t); return json({ summary: w, hard: 1, tasks: [{ n: 1, title: `Train quest ${w}`, brief: "x", role: "builder", done_means: "ok", proof: [{ run: `grep -q ${w} shared.txt || { echo 'error: ${w} is gone from shared.txt'; exit 1; }`, before: true }], files: ["shared.txt"], after: [] }], tests: ["ok"], ask: false }) },
    builder: t => { writing.set(who(t), t); return { status: "running", text: "" } },
    repair: t => { joins.push(t); return { status: "running", text: "" } },
    judge: t => { looks.push(`${who(t)}${/This version also carries/.test(t.message) ? " train" : /joined afterwards/.test(t.message) ? " early" : /You passed this quest already/.test(t.message) ? " short" : ""}`); return json({ passed: true, evidence: ["ok"], problems: [] }) },
  }))
  const quests_: Record<string, Quest> = {}
  for (const w of ["one", "two", "three", "four", "five", "six"]) quests_[w] = c.post(p, { title: `Train quest ${w}`, goal: `Train quest ${w}` })
  await c.waitUntil("all are being written", () => writing.size === 6 && Object.values(quests_).every(q => c.tasks(q.id)[0]?.run))
  const end = (w: string) => { const t = writing.get(w)!; t.write("shared.txt", `${w}\n`); t.ship(`Write ${w}`); finishFakeThread(t.thread, json({ done: true, summary: `Wrote ${w}` })) }
  /** Does what the one who joins is told: main and every quest that it names, and then the whole text. */
  const join_ = (t: Turn, text: string) => {
    t.git("fetch", "-q", "origin")
    for (const ref of ["origin/main", ...[...t.message.matchAll(/\(origin\/(ichor\/q\d+)\)/g)].map(m => `origin/${m[1]}`)]) {
      try { t.git("merge", "-q", "--no-edit", ref) } catch { t.write("shared.txt", text); t.git("add", "-A"); t.git("commit", "-q", "--no-edit") }
    }
    t.write("shared.txt", text)
    t.git("add", "-A")
    try { t.git("commit", "-q", "-m", "Join") } catch {}
    t.git("push", "-q", "origin", `HEAD:${t.branch}`)
    finishFakeThread(t.thread, json({ done: true, summary: "Joined" }))
  }
  end("one")
  await c.waitFor(quests_.one!.id, x => x.state === "delivered")
  end("two")
  await c.waitUntil("two is being joined", () => joins.length === 1)
  // Two still has to be tried, so three does not wait for it: the Angel passes it on its own version, and then it is joined.
  end("three")
  await c.waitUntil("three is being joined", () => joins.length === 2)
  // The others are finished meanwhile, are tried on their own, and wait for three.
  for (const w of ["four", "five", "six"]) end(w)
  await c.waitUntil("three wait, each passed", () => ["four", "five", "six"].every(w => { const q = c.store.get("quest", quests_[w]!.id) as Kept; return q.clash && q.passed }))
  join_(joins[1]!, "one\nthree\n")
  await c.waitUntil("the train is being joined", () => joins.length === 3)
  const lead = c.store.get("quest", quests_.four!.id) as Kept
  need(lead.turn?.with?.join() === `${quests_.five!.n},${quests_.six!.n}`, `The oldest leads, the others ride: ${JSON.stringify(lead.turn)}`)
  need(/goes live together with quest/.test(c.store.get("quest", quests_.six!.id)!.why ?? ""), "Who rides says with whom.")
  join_(joins[2]!, "one\nthree\nfour\nfive\nsix\n")
  const done = await Promise.all(["four", "five", "six"].map(w => c.waitFor(quests_[w]!.id, x => x.state === "delivered" && !!x.cleaned)))
  need(new Set(done.map(q => q.commit)).size === 1 && done[0]!.commit === c.mainCommit(p), `They go live in the same moment, as one version: ${done.map(q => q.commit).join()}`)
  need(joins.length === 3 && looks.filter(l => /four|five|six/.test(l)).sort().join() === "five early,four early,four train,six early", `One join and one look for all: ${joins.length} joins, ${looks.join(", ")}`)
  need(c.mainFile(p, "shared.txt") === "one\nthree\nfour\nfive\nsix\n", "Nothing of anybody is lost.")
  need(done.every(q => q.proofs?.filter(x => x.what.run).every(x => x.state === "ok") && !(q as Kept).ride && !(q as Kept).turn), "Each has its own proof.")
  join_(joins[0]!, "one\nthree\nfour\nfive\nsix\ntwo\n")
  await c.waitFor(quests_.two!.id, x => x.state === "delivered")
  // All of the train changed the same line, so neither the lead nor a rider is taken out, and the others are named.
  const live = c.mainCommit(p), ask = (w: string) => { c.act(quests_[w]!, "back"); return c.waitFor(quests_[w]!.id, x => x.undo?.state === "asks") }
  for (const w of ["four", "five"]) {
    const asks = await ask(w)
    const mates = ["four", "five", "six"].filter(o => o !== w).map(o => quests_[o]!.n), found = asks.undo!.found
    need(found?.can === "clash", `Quest ${w} changed the same line as the others of its train: ${JSON.stringify(asks.undo)}`)
    need(found!.with?.map(x => x.n).join() === mates.join() && !found!.newer.some(x => mates.includes(x.n!)), `The others of the train are named, and not as newer work: ${JSON.stringify(found)}`)
    c.act(asks, "back", "yes")
    need(c.store.get("quest", asks.id)!.undo?.state === "asks", `A yes to quest ${w} of a train must do nothing.`)
  }
  const newer = (await ask("one")).undo!.found!.newer.map(x => x.n)
  need(["four", "five", "six"].every(w => newer.includes(quests_[w]!.n)), `Those that rode are newer work too: ${newer.join()}`)
  need(c.mainCommit(p) === live, "A look must change nothing.")
})
