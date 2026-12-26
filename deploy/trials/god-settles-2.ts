import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { apply, wish } from "../../src/god.ts"
import type { Question } from "../../src/types.ts"
import { defaultModels, readFakeThread, seedThread, t3Home } from "../trial-kit.ts"
import { root } from "../trial-root.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json } = t
  const loadAsk = async () => {
    const askPath = join(import.meta.dir, "../../src/ask.ts")
    need(existsSync(askPath), "Agent questions module src/ask.ts is missing")
    return await import("../../src/ask.ts")
  }

  await scenario("owner answers: restart releases legacy holds and retires obsolete runs without using results", async c => {
    const p = c.project()
    const at = Date.now()
    const thread = "obsolete"
    seedThread({ threadId: thread, title: "[GOD][SETTLE] Legacy", status: "completed", messages: [
      { role: "assistant", text: json({ settled: [{ question: "q1-1", text: "Blue", from: "quest", quote: "Always use blue." }] }) },
    ] })
    const questions = [1, 2].map(n => ({
      id: "legacy-q" + n, n, who: "leader", thread: "agent-" + n, server: "alpha", at,
      parts: [{ text: "Which color?", choices: ["Blue", "Gold"] }],
      kind: "asked", about: "other", state: "open", hold: at + (n === 1 ? 60_000 : -1),
      ...(n === 1 && { settleRun: { server: "alpha", thread, link: "", model: defaultModels.god, started: at } }),
    } satisfies Question & { hold: number; settleRun?: unknown }))
    c.store.save("quest", {
      id: "legacy", n: 1, project: p.id, title: "Legacy", goal: "Choose", words: ["Always use blue."],
      round: 1, state: "paused", at, questions,
    })
    const file = join(root, "restart-owner.ts")
    writeFileSync(file, `import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import { tick } from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
const askPath = ${JSON.stringify(join(import.meta.dir, "../../src/ask.ts"))}
if (existsSync(askPath)) {
  const { openQuestions } = await import(askPath)
  assert.equal(openQuestions().length, 2)
}
let posts = 0
store.listen(c => { if (c.kind === "message" && c.doc?.question) posts++ })
tick()
tick()
const legacy = store.get("quest", "legacy")
assert.equal(legacy?.questions?.length, 2)
for (const x of legacy.questions) {
  assert.equal(x.state, "open")
  assert.ok(!("hold" in x) && !("settleRun" in x) && !x.answer)
  assert.ok(store.get("message", "ask-" + x.id)?.asks)
}
assert.ok(existsSync(askPath), "Agent questions module src/ask.ts is missing")
assert.equal(posts, 2)
const file = ${JSON.stringify(join(t3Home, "threads", thread + ".json"))}
for (const end = Date.now() + 15000; !(await Bun.file(file).json()).settled;) {
  assert.ok(Date.now() < end, "Obsolete run was not retired")
  await Bun.sleep(40)
}
process.exit(0)
`)
    const child = Bun.spawn([process.execPath, file], { stdout: "inherit", stderr: "inherit" })
    need(await child.exited === 0, "Restart lost a question or consumed the obsolete result")
    need(readFakeThread(thread)?.settled, "Obsolete thread left open")
  })

  await scenario("owner answers: the owner's actual note takes priority over suggested text and settled blocks", async c => {
    const { recordQuestion } = await loadAsk()
    const p = c.project()
    const at = Date.now()
    const q = c.store.save("quest", {
      id: "priority", n: 1, project: p.id, title: "Format", goal: "Choose", round: 1, state: "paused", at,
    })
    const run = { server: "alpha", thread: "format", link: "", model: defaultModels.leader, started: at }
    recordQuestion(q, { who: "leader", kind: "asked", about: "other", run, parts: [{ text: "Which format?", choices: ["CSV", "JSON"] }] })
    const m = wish(p, { text: "Prefiro texto simples, obrigado." })
    const note = m.id.slice(-6)
    const output = {
      reply: "Sent.", notes: [{ id: note, became: "steer", quest: q.n }],
      answer: [{ question: "q1-1", note, text: "CSV" }],
      settled: [{ question: "q1-1", text: "JSON", from: "memory", quote: "Always use JSON." }],
    }
    apply(p, [m], output, { ...run, thread: "god", model: defaultModels.god })
    const item = c.store.get("quest", q.id)?.questions?.[0]
    need(item?.by === "owner" && item.answer === m.text, "Owner's exact note did not win")
  })

  await scenario("owner answers: stopping closes the question and refuses late replies", async c => {
    const { answerQuestion, recordQuestion } = await loadAsk()
    const p = c.project()
    const q = c.post(p, { title: "Stop", goal: "Choose" })
    const { question } = recordQuestion(q, {
      who: "leader", kind: "asked", about: "other", parts: [{ text: "Which format?", choices: ["CSV", "JSON"] }],
      run: { server: "alpha", thread: "stop", link: "", model: defaultModels.leader, started: Date.now() },
    })
    c.act(c.store.get("quest", q.id)!, "stop")
    need(c.store.get("quest", q.id)?.questions?.[0]?.state === "closed", "Stop left question open")
    need(!answerQuestion(q.id, question.id, "JSON", "owner").ok, "Late owner reply accepted")
    need(!c.store.get("quest", q.id)?.questions?.[0]?.answer, "Late reply persisted")
  })
}
