import { writeFileSync } from "node:fs"
import { FLASH_BRANCH } from "../../src/angel-review.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { branchOf, type Kept } from "../../src/engine/kept.ts"
import { flashAnswered } from "../../src/engine/flash-verdict.ts"
import { ready, start, titles } from "../../src/t3.ts"
import { need, root } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { type ScenarioContext, catalogMod, defaultModels, freshLoad, gitCmd, readFakeThread, scenario, seedThread, TRIAL_CAPABILITIES, world } from "../trial-kit.ts"

await scenario("Flash Angel does not resume legacy providers or adopt wrong recovery threads", async c => {
  const beta = { ...c.store.get("server", "beta-gods")!, ssh: "beta-gods", load: freshLoad() }
  c.store.save("server", beta)
  world.serverCapabilities = { "beta-gods": { providers: TRIAL_CAPABILITIES.providers.map(p =>
    p.providerInstanceId !== "opencode" ? p : { ...p, models: [{ id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }] },
  ) } }
  await catalogMod.refreshModels()
  const p = c.project({ models: { ...defaultModels, judge: FLASH_ANGEL } })
  await ready(beta, p)
  const q = c.post(p, { title: "Review restored work", goal: "Write hello.txt." })
  const title = titles.judge(q)
  const t3Dir = `${process.env.HOME}/ichor/projects/${p.id}`
  const legacy = seedThread({ projectDir: t3Dir, title, branch: `${branchOf(q)}-judge-legacy`, model: "claude-opus-5-6", status: "running" })
  const forged = seedThread({ projectDir: t3Dir, title, branch: `${branchOf(q)}${FLASH_BRANCH}external`, model: "claude-opus-5-6" })
  c.agent(byRole({
    leader: json({ summary: "Add greeting.", tasks: [{ n: 1, title: "Write greeting", role: "builder", brief: "Write hello.txt", files: ["hello.txt"], after: [] }] }),
    builder: t => {
      t.write("hello.txt", "Hello\n")
      t.ship("Add greeting")
      return json({ done: true, summary: "Greeting written." })
    },
    judge: t => {
      need(t.model === FLASH_ANGEL, `Review used ${t.model}`)
      return json({ passed: true, evidence: ["Verified the greeting."] })
    },
  }))
  const request = { title, message: "Review this greeting.", base: "origin/main", branch: forged.branch!, model: FLASH_ANGEL }
  const fresh = await start(beta, p, request)
  need(fresh.thread !== forged.threadId, "Recovery adopted a thread with a different provider.")
  const recovered = await start(beta, p, request)
  need(recovered.thread === fresh.thread, "A valid Flash recovery must avoid a duplicate model turn.")

  const reviewing = await c.waitFor(q.id, v => v.state === "judging" && !!v.judge)
  c.store.save("quest", { ...reviewing, judge: { server: "beta-gods", thread: legacy.threadId, link: legacy.link,
    model: defaultModels.judge, branch: legacy.branch!, started: Date.now() } })
  const done = await c.waitFor(q.id, v => v.state === "delivered")
  need(done.judge?.thread !== legacy.threadId && done.judge?.model === FLASH_ANGEL, "Persisted legacy review was not replaced by Flash.")
  need(!c.turns.some(t => t.thread === legacy.threadId || t.thread === forged.threadId), "A legacy review received a model call.")
  await c.waitUntil("Legacy review interrupted without a model turn", () => readFakeThread(legacy.threadId)?.status === "completed")
  need(c.turns.filter(t => t.thread === fresh.thread).length === 1, "Recovering a Flash review sent a duplicate turn.")
})

async function checkCorrection(c: ScenarioContext, initial: unknown, corrected: unknown) {
  const p = c.project({ models: { ...defaultModels, judge: FLASH_ANGEL } })
  const q = c.post(p, { title: "Check the greeting", goal: "Write Hello in hello.txt." })
  const dir = `${root}/repos/greeting`
  gitCmd(["clone", "-q", p.url, dir])
  writeFileSync(`${dir}/hello.txt`, "Hello\n")
  gitCmd(["add", "hello.txt"], dir)
  gitCmd(["commit", "-qm", "Add greeting"], dir)
  gitCmd(["push", "-q", "origin", `HEAD:refs/heads/${branchOf(q)}`], dir)
  // Resume at the first verdict. Catalog discovery and launching a new review are covered above.
  const commit = gitCmd(["rev-parse", "HEAD"], dir).trim()
  const branch = `${branchOf(q)}${FLASH_BRANCH}1`
  const first = seedThread({
    title: titles.judge(q), branch, worktree: dir, provider: "opencode", model: FLASH_ANGEL.slice("opencode/".length),
    messages: [{ role: "user", text: "Check hello.txt." }, { role: "assistant", text: json(initial) }],
  })
  const judge = { server: "beta-gods", thread: first.threadId, link: first.link, model: FLASH_ANGEL, branch, started: Date.now() }
  c.store.save("quest", { ...q, state: "judging", commit, provedCommit: commit, judge } as Kept)
  c.agent(byRole({ judge: json(corrected) }))
  const done = await c.waitFor(q.id, v => {
    need(v.state !== "stuck" && v.judge?.thread === first.threadId && c.turns.length <= 1,
      v.why || "Flash restarted the review or requested more than one correction.")
    return v.state === "delivered"
  })
  need(done.judge?.model === FLASH_ANGEL && c.mainFile(p, "hello.txt") === "Hello\n", "Flash did not deliver the greeting.")
  const [reply] = c.turns
  need(reply?.thread === first.threadId && reply.model === FLASH_ANGEL && readFakeThread(first.threadId)?.runCount === 2,
    "Expected one correction in the original Flash review.")
  const correction = reply.message
  need(correction.includes('"evidence"') && correction.includes('"must"'), "Missing guidance for proof and blockers.")
  need(done.evidence?.length === 1 && done.evidence[0] === "hello.txt contains Hello followed by a newline.", "The corrected proof did not reach delivery.")
}

await scenario("Flash Angel recovers a bare verdict in the same review", async c => {
  await checkCorrection(c, { passed: true }, { passed: true, evidence: ["hello.txt contains Hello followed by a newline."] })
})

await scenario("Flash Angel replaces copied sample proof with a single observation", async c => {
  const initial = { passed: true, evidence: ["one specific result"] }
  const corrected = { passed: true, evidence: "hello.txt contains Hello followed by a newline." }
  // Fail before waiting for delivery if the review cannot recognize the correction.
  need(!flashAnswered(initial, false), "Flash accepted copied sample proof.")
  need(flashAnswered(corrected, false), "Flash rejected a single observation supplied as text.")
  await checkCorrection(c, initial, corrected)
})
