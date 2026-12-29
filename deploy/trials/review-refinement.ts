import type { Kept } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { flashBeta } from "../trial-flash-beta.ts"
import { defaultModels, finishFakeThread, gitCmd, quests, readFakeThread, scenario } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

await scenario("review refinement supersedes a running Angel", async c => {
  const { improve } = await import("../../src/same.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  // It follows one Angel. That parallel ones end with a new wish is in deploy/tests/angel-lanes.ts.
  const { laneLimit } = await import("../../src/engine/review-lanes.ts")
  laneLimit.most = 1
  const p = c.project({ models: { ...defaultModels, judge: FLASH_ANGEL } },
    { "hello.txt": "before\n", "bye.txt": "before\n" })
  await flashBeta(p.id)
  const target = c.mainCommit(p)
  const goal = "Write Hello in hello.txt."
  const change = { text: "Also write Goodbye in bye.txt.", by: "owner", notes: ["addition"] }
  const reviews: { thread: string; head: string }[] = []
  const builders: string[] = []
  c.agent(byRole({
    leader: json({ summary: goal, tasks: [{
      n: 1, title: "Write greeting", role: "builder", brief: goal, files: ["hello.txt"], after: [],
      proof: [{ run: "grep -qx Hello hello.txt", before: true }],
    }] }),
    builder: t => {
      builders.push(t.thread)
      if (builders.length === 1) {
        t.write("hello.txt", "Hello\n")
        t.ship("Write greeting")
        return json({ done: true, summary: "Wrote Hello." })
      }
      need(builders.length === 2 && t.message.includes(change.text), "Unexpected assignment or missing requirement")
      need(t.git("show", "HEAD:hello.txt") === "Hello\n", "Revision lost the completed work")
      t.write("bye.txt", "Goodbye\n")
      t.ship("Add farewell")
      return json({ done: true, summary: "Wrote Goodbye.", proof: [{ run: "grep -qx Goodbye bye.txt", before: true, why: "Verify farewell" }] })
    },
    judge: t => {
      need(t.model === FLASH_ANGEL && t.git("show", "HEAD:hello.txt") === "Hello\n", "Unexpected Angel or greeting")
      if (reviews.length) need(t.message.includes(change.text) && t.git("show", "HEAD:bye.txt") === "Goodbye\n", "Angel missed revised work")
      reviews.push({ thread: t.thread, head: t.git("rev-parse", "HEAD").trim() })
      return { status: "running" }
    },
  }))
  const q = c.post(p, { title: "Greeting", goal, by: "author", words: [goal] })
  const running = () => c.waitFor(q.id, x => x.state === "judging" && !!x.judge && readFakeThread(x.judge.thread)?.status === "running")
  const first = await running() as Kept
  const old = first.judge!.thread
  const original = c.tasks(q.id)[0]!
  need(original.state === "done" && first.tested?.commit === reviews[0]!.head && first.proofs?.[0]?.state === "ok", "Missing initial proof")
  console.log("Before refinement", { tasks: c.tasks(q.id).length, old, checked: first.tested?.commit, target })
  const reopened = improve(first, change) as Kept
  need(reopened.id === q.id && reopened.n === q.n && reopened.state === "working" && reopened.wish === goal &&
    reopened.by === "author" && reopened.better?.[0]?.by === change.by, "The new requirement must reopen the same quest with both authors")
  need(!reopened.judge && !reopened.commit && !reopened.tested && !reopened.provedCommit && !reopened.passed &&
    !reopened.trying && !reopened.short && reopened.scope?.history.some(pr => pr.now?.commit === reviews[0]!.head), "Old candidate still active or evidence lost")
  c.act(reopened, "pause")
  const revision = c.tasks(q.id)[1]!
  need(revision.role === "builder" && revision.state === "waiting" && revision.after.includes(original.n), "Missing added task")
  // Recover from only the serialized quest and the original task, as if the
  // process died before the second document reached storage.
  const saved = JSON.stringify(c.store.get("quest", q.id))
  c.store.remove("task", revision.id)
  c.store.save("quest", JSON.parse(saved))
  improve(first, change)
  await c.waitUntil("old Angel interrupted", () => readFakeThread(old)?.status === "completed")
  const late = json({ passed: true, evidence: ["hello.txt contains Hello."] })
  finishFakeThread(old, late)
  need(readFakeThread(old)?.messages?.at(-1)?.text === late, "Missing late pass on retired thread")
  await judging(p, first)
  need(c.store.get("quest", q.id)?.state === "paused" && builders.length === 1 && c.mainCommit(p) === target, "Late verdict advanced paused work")
  c.act(reopened, "resume")
  const second = await running() as Kept
  await judging(p, first)
  improve(first, change)
  const tasks = c.tasks(q.id)
  const checked = second.tested?.commit
  need(tasks.length === 2 && tasks[0]?.commit === original.commit && tasks[1]?.id === revision.id &&
    tasks.every(t => t.state === "done") && new Set(builders).size === 2, "Recovery lost work or duplicated the assignment")
  need(reviews.length === 2 && second.judge!.thread !== old && second.judge!.thread === reviews[1]!.thread &&
    checked && checked === reviews[1]!.head && checked !== reviews[0]!.head, "Expected a different Angel and candidate")
  need(second.proofs?.length === 2 && second.proofs.every(pr => pr.state === "ok" && pr.now?.commit === checked &&
    pr.now.code === 0 && !pr.now.reused && pr.before?.code === 1), "The revised checkout needs two fresh successful checks")
  const current = c.store.get("quest", q.id)!
  need(current.state === "judging" && current.judge?.thread === second.judge!.thread && current.better?.length === 1 && !current.events?.some(e => e.what === "passed") && c.mainCommit(p) === target, "Old pass reached release")
  console.log("After late pass and recovery", { tasks: tasks.length, builders, reviews, checked, target: c.mainCommit(p) })
  finishFakeThread(second.judge!.thread, json({ passed: true, evidence: ["hello.txt contains Hello and bye.txt contains Goodbye."] }))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  const head = c.mainCommit(p)
  need(head !== target && done.events?.filter(e => e.what === "passed").length === 1 &&
    c.mainFile(p, "hello.txt") === "Hello\n" && c.mainFile(p, "bye.txt") === "Goodbye\n", "Expected only the revised delivery")
  gitCmd(["--git-dir", p.url, "merge-base", "--is-ancestor", checked, head])
  console.log("Delivered", { approvedBy: second.judge!.thread, checked, target: head })

  const paused = c.store.save("quest", { ...first, id: c.store.newId(), n: q.n + 1, state: "paused", before: "judging", judge: undefined })
  const next = quests.add(paused, change.text)
  quests.add(paused, change.text)
  quests.tick()
  need(next.state === "paused" && next.before === "working" && c.tasks(next.id).length === 1 &&
    c.tasks(next.id)[0]?.state === "waiting", "Paused review must keep one waiting addition until resumed")
})
