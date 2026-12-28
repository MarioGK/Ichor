import assert from "node:assert/strict"
import { finishFakeThread, god, passCheck, scenario } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

await scenario("ordinary shared delivery", async c => {
  const owner = c.store.save("user", { id: "owner", name: "Owner", email: "", role: "owner", at: 1 })
  const files = ["rows", "columns", "names", "dates", "totals", "headings"].map(name => name + ".txt")
  const p = c.project({}, Object.fromEntries(files.map(file => [file, "before\n"])))
  const quotes = files.map(file => "Mark " + file + " ready")
  const text = "For the same report preview release. " + quotes.join(". ")
  const records = () => c.store.all("quest").filter(q => q.project === p.id)
  const running = new Map<string, { thread: string; finish: () => string }>()
  c.agent(byRole({
    god: t => {
      need(t.message.includes("sharing a release or verification"), "Missing shared delivery rule")
      const tag = note.id.slice(-6)
      const items = quotes.map((quote, i) => ({ note: tag, quote, key: "section" + i, delivery: "report" }))
      return json({ reply: "Report", notes: [{ id: tag, became: "quest" }], coverage: { complete: true, items },
        quests: [{ title: "Report preview", goal: text, notes: [tag], items: items.map(x => x.key) }] })
    },
    leader: t => {
      need(t.message.includes("Keep this delivery together"), "Missing grouped plan guidance")
      return json({ summary: "Prepare report sections", ask: false, tasks: files.map((file, i) => ({
        n: i + 1, title: file, role: "builder", brief: quotes[i], files: [file], after: [],
        proof: [{ run: "grep -qx ready " + file, before: true }],
      })) })
    },
    builder: t => {
      const file = files.find(f => t.title.includes(f))
      need(file, "Unexpected report task")
      const finish = () => {
        t.write(file, "ready\n")
        t.ship("Prepare " + file)
        return json({ done: true, summary: "Prepared " + file })
      }
      if (running.size >= 2) return finish()
      running.set(file, { thread: t.thread, finish })
      return { status: "running" }
    },
    check: passCheck,
    judge: t => {
      const proofs = records()[0]!.proofs!
      const asked = quotes.map((quote, i) => {
        need(t.message.includes(`${i + 2}. ${quote}`), "Missing numbered outcome " + quote)
        const proof = proofs.find(x => x.n === i + 1 && x.state === "ok" && x.before?.code === 1 && x.now?.code === 0)
        need(proof, "Missing before and after evidence for " + quote)
        return { of: i + 2, what: quote, there: true, saw: files[i] + " contains ready", proof: [proof.id],
          promises: [{ quote, proof: [proof.id] }] }
      })
      return json({ passed: true, built: "Report", evidence: ["Six report checks passed"],
        asked: [{ of: 1, there: true, saw: "All report sections ready" }, ...asked], findings: [] })
    },
  }))
  const note = god.wish(p, { text, by: owner.id })
  assert.equal(note.note, "open")
  const q = await c.waitUntil("shared report quest", () => records()[0])
  await c.waitUntil("two report builders in parallel", () => running.size === 2 &&
    [...running.values()].every(r => c.tasks(q.id).some(t => t.state === "running" && t.run?.thread === r.thread)))
  assert.equal(c.store.get("message", note.id)?.note, "done")
  assert.deepEqual(q.words, quotes)
  assert.equal(q.sourceItems?.length, 6)
  for (const r of running.values()) finishFakeThread(r.thread, r.finish())
  const done = await c.waitFor(q.id, value => value.state === "delivered")
  assert.equal(records().length, 1)
  for (const [i, file] of files.entries()) {
    assert.equal(c.mainFile(p, file), "ready\n")
    const check = done.asked?.find(a => a.of === i + 2)
    assert.ok(check?.there && check.proofs?.length === 1 && check.promises?.[0]?.proofs[0] === check.proofs[0])
  }
  console.log(JSON.stringify({ quests: records().length, outcomes: done.sourceItems?.length, concurrent: [...running.keys()], asked: done.asked }))
})
