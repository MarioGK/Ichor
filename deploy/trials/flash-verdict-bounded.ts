import { join } from "node:path"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Kept } from "../../src/engine/kept.ts"
import { flashBeta } from "../trial-flash-beta.ts"
import { need } from "../trial-root.ts"
import { byRole, json, type Agent, type Turn } from "../trial-t3.ts"
import { defaultModels, dropAfterSend, scenario, type ScenarioContext, stuckMod } from "../trial-kit.ts"

const image = { status: "failed" as const, error: 'unsupported tool output part type "input_image"; tool messages carry text only' }
const proof = { run: "grep -qx Hello greeting.txt", why: "Check the greeting" }

async function review(c: ScenarioContext, small: boolean, answer: Agent) {
  const p = c.project({ models: { ...defaultModels, judge: FLASH_ANGEL } }, { "greeting.txt": "Old\n" })
  await flashBeta(p.id)
  const calls: Turn[] = []
  c.agent(byRole({
    leader: json({ summary: "Change greeting.", tasks: [{ n: 1, title: "Greeting", role: "builder", brief: "Write Hello", files: ["greeting.txt"], proof: [proof], after: [] }] }),
    builder: t => {
      t.write("greeting.txt", "Hello\n")
      t.ship("Change greeting")
      return json({ done: true, small, summary: "Changed greeting.", result: "Hello", proof: [proof], shots: [] })
    },
    judge: t => {
      need(t.model === FLASH_ANGEL, t.model)
      calls.push(t)
      return answer(t)
    },
  }))
  const q = c.post(p, { title: "Greeting", goal: "Write Hello in greeting.txt.", small })
  const first = await c.waitFor(q.id, v => v.state === "judging" && !!v.judge) as Kept
  need(!!first.small === small && first.commit && first.proofs?.some(pr => pr.state === "ok"), "Wrong lane or no successful proof")
  c.store.save("quest", { ...first, shots: [{ id: "prior", by: "builder", what: "Earlier capture" }],
    findings: [{ n: 1, text: "Earlier note", weight: "later", open: true, rounds: [1] }] })
  return { first, calls }
}

function supported(t: Turn) {
  const value = t.git("show", "HEAD:greeting.txt").trim()
  need(value === "Hello", "Wrong review checkout")
  const saw = `greeting.txt contains ${value} on its only line.`
  return json({ passed: true, small: true, evidence: [saw], asked: [{ of: 1, there: true, saw, proof: [] }], findings: [], shots: [] })
}

await scenario("Flash verdict bounded recovery starts a fresh text-only review after input_image", async c => {
  let poisoned = ""
  const { first, calls } = await review(c, false, t => {
    if (!poisoned) { poisoned = t.thread; return image }
    return supported(t)
  })
  // An assertion inside the fake provider becomes a failed launch and the engine retries it.
  const retry = await c.waitUntil("second Flash review", () => calls[1])
  need(retry.thread !== poisoned && /text[- ]only|only text/i.test(retry.message), "No fresh text-only instructions")
  const done = await c.waitFor(first.id, q => q.state === "delivered") as Kept
  need(calls.length === 2 && done.judge?.thread === calls[1]?.thread && done.threads?.includes(poisoned), "Lost or reused poisoned thread")
  need(done.evidence?.[0]?.includes("greeting.txt") && done.passed === first.commit, "Missing independent verdict")
})

await scenario("Flash verdict bounded recovery stops repeated image failures on the short lane", async c => {
  const { first, calls } = await review(c, true, () => image)
  const end = await c.waitFor(first.id, q => q.state === "stuck") as Kept
  need(calls.length === 2 && new Set(calls.map(t => t.thread)).size === 2 && end.judge?.ended, "Repeated image retries or a correction")
  need(end.why?.includes("input_image") && end.why.includes("Try again") && !end.passed, "No safe stop")
  need(end.commit === first.commit && end.tested?.commit === first.tested?.commit && end.provedCommit === first.provedCommit, "Tested work changed")
  need(JSON.stringify(end.proofs) === JSON.stringify(first.proofs) && end.findings?.[0]?.text === "Earlier note" && end.shots?.[0]?.id === "prior", "Lost evidence")
  need(calls.every(t => end.threads?.includes(t.thread)), "Lost review history")
})

await scenario("Flash verdict bounded recovery counts vanished reviews toward the same commit limit", async c => {
  const { first, calls } = await review(c, false, () => ({ status: "failed", error: "The thread is no longer available." }))
  const end = await c.waitFor(first.id, q => q.state === "stuck" || calls.length > 3) as Kept
  need(calls.length === 3 && new Set(calls.map(t => t.thread)).size === 3, "Vanished Flash reviews exceeded the budget or reused a thread")
  need(end.state === "stuck" && !end.passed && end.flashFailures?.commit === first.commit &&
    end.flashFailures?.count === 3 && !!end.flashFailures.stop && end.flashFailures.stop === end.why, "Missing persistent stop for vanished reviews")
  need(stuckMod.onQuestStuck(end, "answer").mustAsk, "Automatic recovery could start a fourth review")
})

await scenario("Flash verdict bounded recovery rejects empty malformed and proofless replies across restart", async c => {
  const threads = new Set<string>()
  const { first, calls } = await review(c, false, t => {
    threads.add(t.thread)
    if (threads.size === 1) return { text: "" }
    if (threads.size === 2) return '{"passed":'
    return json({ passed: true, evidence: [] })
  })
  const second = await c.waitFor(first.id, q => q.state === "judging" && !!q.judge && q.judge.thread !== first.judge?.thread) as Kept
  // The God's recovery of a twice-ended step resets the shared counter.
  c.store.save("quest", { ...second, tries: 0 } as Kept)
  const end = await c.waitFor(first.id, q => q.state === "stuck") as Kept
  need(!end.passed && threads.size === 3 && end.tries === 3, "Wrong review budget")
  for (const id of threads) need(calls.filter(t => t.thread === id).length === 2, "Expected one correction per thread")

  // A separate process loads the persisted quest. Replay automatic recovery with its generic counter cleared.
  const source = (file: string) => JSON.stringify(join(import.meta.dir, "../../src", file))
  const script = `
    import * as store from ${source("store.ts")}
    import ${source("quests.ts")}
    import { onQuestStuck } from ${source("stuck.ts")}
    import { judging } from ${source("engine/judging.ts")}
    store.save("project", ${JSON.stringify(c.store.get("project", first.project))})
    const q = store.save("quest", ${JSON.stringify(end)})
    if (!onQuestStuck(q, "answer").mustAsk) throw Error("Automatic retry unlocked")
    const resumed = store.save("quest", { ...q, state: "judging", judge: undefined, tries: 0 })
    await judging(store.get("project", q.project), resumed)
    const after = store.get("quest", q.id)
    if (after.state !== "stuck" || after.starts !== q.starts || after.why !== q.why) throw Error("Budget reset")
    process.exit(0)
  `
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stderr: "pipe" })
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
  need(code === 0 && calls.length === 6, `Restart sent another review or lost the stop: ${err}`)
})

await scenario("Flash verdict bounded recovery accepts a supported short correction once after a lost acknowledgement", async c => {
  const { first, calls } = await review(c, true, t => {
    if (t.turn === 1) {
      dropAfterSend(t.thread)
      return json({ passed: true })
    }
    return supported(t)
  })
  const done = await c.waitFor(first.id, q => q.state === "delivered")
  need(calls.length === 2 && calls.every(t => t.thread === first.judge?.thread) && done.evidence?.[0]?.includes("greeting.txt"), "Duplicate or unsupported correction")
})

await scenario("Flash verdict bounded recovery rejects screenshot paths alone even after a correction", async c => {
  let firstThread = ""
  const { first, calls } = await review(c, false, t => {
    firstThread ||= t.thread
    if (t.thread !== firstThread) return supported(t)
    return json({ passed: true, evidence: ["/tmp/save.png"], asked: [{ of: 1, there: true, saw: "phone.webp" }] })
  })
  const done = await c.waitFor(first.id, q => q.state === "delivered")
  need(calls.length === 3 && calls[1]?.thread === firstThread && calls[2]?.thread !== firstThread &&
    done.evidence?.[0]?.includes("greeting.txt"), "Screenshot paths alone passed or no correction was offered")
})

await scenario("Flash verdict bounded recovery keeps copied blockers and incomplete wishes out of repair", async c => {
  let firstThread = ""
  const { first, calls } = await review(c, false, t => {
    firstThread ||= t.thread
    if (t.thread !== firstThread) return supported(t)
    const evidence = ["greeting.txt contains Hello"]
    return t.turn === 1
      ? json({ passed: true, evidence, asked: [{ of: 1, saw: evidence[0] }] })
      : json({ passed: false, evidence, findings: [{ stops: "must", text: "affected path and observed failure" }] })
  })
  const done = await c.waitFor(first.id, q => q.state === "delivered" || q.round > 1 || q.state === "stuck")
  need(done.state === "delivered" && done.round === 1 && calls.length === 3 &&
    calls[1]?.thread === firstThread && calls[2]?.thread !== firstThread && done.judge?.thread === calls[2]?.thread,
    "An unsupported blocker triggered a repair or bypassed the independent review")
})
