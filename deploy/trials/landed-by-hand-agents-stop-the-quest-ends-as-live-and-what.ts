/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, quests, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("landed by hand: agents stop, the quest ends as live, and what waited for it starts", async c => {
  quests.liveTiming.pollMs = 20
  const p = c.project({ push: "alone", live: "https://app.example.com/health" })
  c.probe.running = async () => ({ commit: c.mainCommit(p) })
  c.agent(byRole({
    leader: t => json({ summary: `Plan for ${t.title}`, hard: 1, tasks: [{ n: 1, title: "Write hand", brief: "Write hand.txt", role: "builder", done_means: "it is there", files: ["hand.txt"], after: [] }], tests: ["it is there"], ask: false }),
    builder: () => ({ status: "running", text: "" }),
    check: passCheck,
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  const q = c.post(p, { title: "Done by hand", goal: "hand.txt is there" })
  await c.waitUntil("the builder works", () => c.tasks(q.id).some(t => t.state === "running" && !!t.run))
  const next = c.post(p, { title: "The next one", goal: `Builds on quest ${q.n}: more of it` })
  await c.waitUntil("the next one waits", () => c.store.get("quest", next.id)?.behind?.includes(q.n))
  const dir = `${root}/hand-${Date.now()}`
  gitCmd(["clone", "-q", p.url, dir]); gitCmd(["checkout", "-q", "-b", "aside"], dir)
  writeFileSync(join(dir, "hand.txt"), "by hand\n"); gitCmd(["add", "."], dir); gitCmd(["commit", "-q", "-m", "By hand"], dir)
  const commit = gitCmd(["rev-parse", "HEAD"], dir).trim()
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/aside"], dir)
  let no = ""
  await quests.byHand(c.store.get("quest", q.id)!, commit).catch((e: Error) => { no = e.message })
  need(no === "This commit is not on main." && c.store.get("quest", q.id)?.state === "working", `A commit that is not on main ended the quest: ${no}`)
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/main"], dir); rmSync(dir, { recursive: true, force: true })
  c.store.save("quest", { ...c.store.get("quest", q.id)!, proofs: [{ id: "P1", what: { run: "true" }, state: "runs" }, { id: "P2", what: { run: "true" }, state: "ok" }] })
  await quests.byHand(c.store.get("quest", q.id)!, commit.slice(0, 9), "There is a hand now.")
  const shown = c.store.get("quest", q.id)!.proofs!
  need(shown.map(x => x.state).join() === "none,ok" && !!shown[0]!.why?.includes("by hand"), `No proof may run for ever: ${JSON.stringify(shown)}`)
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.commit === commit && done.built === "There is a hand now.", "The quest does not name what is live.")
  need(c.tasks(q.id).every(t => t.state === "done" && !!t.run?.ended), "An agent of the quest still works.")
  need(c.store.all("message").some(m => m.quest === q.id && m.text.includes("There is a hand now.")), "The owner is not told.")
  await c.waitUntil("the next one starts", () => !c.store.get("quest", next.id)?.behind?.length && !!c.store.get("quest", next.id)?.leader)
})
