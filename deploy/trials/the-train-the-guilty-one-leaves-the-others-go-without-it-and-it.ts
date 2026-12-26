/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Kept } from "../../src/quests.ts"
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { gitCmd, finishFakeThread, scenario } from "../trial-kit.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"

await scenario("the train: the guilty one leaves, the others go without it, and it goes alone afterwards", async c => {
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
  const before = gitCmd(["--git-dir", p.url, "rev-parse", `ichor/q${quests_.four!.n}`]).trim()
  // The join loses what quest five did. Its own test says so.
  join_(joins[2]!, "one\nthree\nfour\nsix\n")
  await c.waitUntil("the train leaves again without five", () => joins.length === 4)
  const lead = c.store.get("quest", quests_.four!.id) as Kept, five = c.store.get("quest", quests_.five!.id) as Kept
  need(lead.turn?.with?.join() === String(quests_.six!.n) && five.noRide && five.ride === undefined, `Five must be out: ${JSON.stringify(lead.turn)} ${five.ride} ${five.noRide}`)
  need(gitCmd(["--git-dir", p.url, "rev-parse", `ichor/q${quests_.four!.n}`]).trim() === before, "Nothing of the one that left may stay on the branch of the lead.")
  join_(joins[3]!, "one\nthree\nfour\nsix\n")
  await Promise.all(["four", "six"].map(w => c.waitFor(quests_[w]!.id, x => x.state === "delivered")))
  need(!c.mainFile(p, "shared.txt").includes("five"), "Five is not live yet.")
  await c.waitUntil("then five is joined alone", () => joins.length === 5)
  join_(joins[4]!, "one\nthree\nfour\nsix\nfive\n")
  await c.waitFor(quests_.five!.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "shared.txt") === "one\nthree\nfour\nsix\nfive\n", "In the end all are live.")
})
