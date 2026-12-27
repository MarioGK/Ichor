/** Answering and deciding by writing to the God. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { privateTable } from "../../src/private-store.ts"
import * as god from "../../src/god.ts"
import * as homeMod from "../../src/home.ts"
import { fakeTs } from "../fake-ts.ts"
import { ownerWish } from "../owner-fixture.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json, byRole, passCheck } = t
  const { root, setHomeUrl, makeBareRepo } = t.rig

  await scenario("by chat: restart in the middle of a turn, and turn stored under old lane key", async c => {
    const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD and sign with GPG.\n"
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
    setHomeUrl(homeBare)
    await homeMod.refresh()

    const owner = c.store.save("user", { id: "owner-bc-m", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })

    // Part A: Multi-step turn answers an open question AND asks to read a folder file, then crashes/restarts before step 2.
    // Step 2 intentionally repeats the same answer -> TurnDone prevents double-apply and emits NO "already answered" error!
    let godStepCount = 0
    let builderAnswers = 0
    c.agent(byRole({
      god: t => {
        if (t.message.includes("Stop now.")) return "Stopped."
        const openPart = t.message.split("Open notes (handle every one):").at(-1) ?? t.message
        const tag = /\[([0-9a-f]{6})\]/i.exec(openPart)?.[1] ?? ""
        if (t.title.includes("LegacyProj")) {
          return json({
            reply: "Legacy done.", asks: false,
            notes: [{ id: tag, became: "steer", quest: 99 }],
            steer: [{ quest: 99, do: "go" }],
          })
        }
        godStepCount++
        if (godStepCount === 1) {
          const qTag = /\[(q\d+-\d+)\]/.exec(t.message)?.[1] ?? "q1-1"
          return json({
            reply: "Opening release skill.", asks: false,
            notes: [{ id: tag, became: "steer", quest: 1 }],
            answer: [{ question: qTag, note: tag }],
            read: ["skills/release/SKILL.md"],
          })
        }
        // Step 2 (after simulated restart): repeat the same answer to verify TurnDone dedup!
        need(t.message.includes("Already done (do not repeat these):") && t.message.includes("Answered question on quest 1"),
          `Step 2 must carry Already done for answered question:\n${t.message}`)
        return json({
          reply: "Answered quest 1, and release tags use rel-YYYY.MM.DD with GPG.", asks: false,
          notes: [{ id: tag, became: "steer", quest: 1 }],
          answer: [{ question: "q1-1", note: tag }],
        })
      },
      leader: json({
        summary: "Write mid.txt.", hard: 1,
        tasks: [{ n: 1, title: "Write mid", brief: "Create mid.txt", role: "builder", done_means: "mid.txt", files: ["mid.txt"], after: [] }],
        tests: ["mid.txt"], ask: false,
      }),
      builder: t => {
        if (t.turn === 1) return json({ ask: [{ question: "Use v1 or v2?", choices: ["v1", "v2"] }], about: "other" })
        builderAnswers++
        t.write("mid.txt", `${t.message}\n`); t.ship("mid")
        return json({ done: true, summary: "mid" })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Mid restart", goal: "mid.txt" })
    await c.waitFor(q1.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
    // Pause q1 before Step 1 so the parent process does not race the restarted child on answer delivery.
    c.act(c.store.get("quest", q1.id)!, "pause")

    const comboNote = ownerWish(p, { text: "Use v2, and what does our release skill say about tags?", by: owner.id })
    // waitFor's last engine tick may still own the God. Stop at the follow-up before reading it.
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      await god.godStep(c.store.get("project", p.id)!)
      if (c.store.get("project", p.id)?.turns?.owner) break
      await Bun.sleep(40)
    }
    const midProj = c.store.get("project", p.id)!
    need((midProj.turns?.owner?.done.answers?.length ?? 0) === 1, `TurnDone must persist answered question: ${JSON.stringify(midProj.turns)}`)

    // Simulate restart in a fresh child process to finish reading Step 2 and deliver q1!
    const childScript = `${root}/restart-by-chat.ts`
    writeFileSync(childScript, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as god from ${JSON.stringify(join(import.meta.dir, "../../src/god.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
await store.openStore()
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
for (let i = 0; i < 20; i++) {
  const cur = store.get("project", ${JSON.stringify(p.id)})!
  if (!cur.reading?.length && !cur.turns) break
  await god.godStep(cur)
  await Bun.sleep(40)
}
const end = store.get("project", ${JSON.stringify(p.id)})!
if (end.reading?.length || end.turns) throw new Error("Turn did not finish after restart: " + JSON.stringify({ reading: end.reading, turns: end.turns }))
const noteEnd = store.get("message", ${JSON.stringify(comboNote.id)})
if (noteEnd?.note !== "done") throw new Error("Note not done after restart: " + JSON.stringify(noteEnd))
if (store.all("message").some(m => m.id.startsWith(${JSON.stringify(`decide-${comboNote.id}-`)}))) {
  throw new Error("Repeating an already-applied answer on step 2 after restart emitted an error notice.")
}
quests.act(store.get("quest", ${JSON.stringify(q1.id)})!, "resume")
for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
  syncLoads()
  quests.tick()
  const qCur = store.get("quest", ${JSON.stringify(q1.id)})
  if (qCur?.state === "delivered") { await store.settled(); process.exit(0) }
  await Bun.sleep(40)
}
throw new Error("Quest did not deliver after mid-turn restart: " + JSON.stringify(store.get("quest", ${JSON.stringify(q1.id)})))
`)
    // The trial store is in memory. A fresh process must reload the turn and its owner receipts together.
    const ts = fakeTs()
    try {
      for (const kind of ["project", "server", "quest", "task", "leader", "message", "user", "settings"] as const)
        for (const doc of c.store.all(kind)) ts.seed(kind, doc)
      for (const ns of ["owner_receipts", "owner_source_bindings"])
        for (const [id, row] of privateTable(ns).entries()) ts.seedPrivate(ns, id, row)
      const proc = Bun.spawn([process.execPath, childScript], { env: { ...process.env, ...ts.env }, stdout: "pipe", stderr: "pipe" })
      const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      need(exitCode === 0, `Mid-turn restart child failed: ${stderrText || stdoutText}`)
      const delivered = ts.get<typeof q1>("quest", q1.id)
      need(delivered?.state === "delivered", "Restarted delivery was not persisted.")
      c.store.show("quest", delivered)
      c.store.show("project", { ...ts.get<typeof p>("project", p.id)!, archived: Date.now() })
    } finally { await ts.close() }
    need(builderAnswers === 1, `Answer must be delivered exactly once across mid-turn restart, got ${builderAnswers}`)

    // Part B: Carried turn resumes, does not repeat TurnDone, and startFresh clears both owner and guest lane keys.
    const p2 = c.project({ name: "LegacyProj", push: "alone" })
    const qLeg = c.store.save("quest", { id: "q-leg", n: 99, project: p2.id, title: "Legacy", goal: "g", state: "working", round: 1, at: Date.now() })
    const legNote = god.wish(c.store.get("project", p2.id)!, { text: "Finish legacy turn", by: owner.id })
    c.store.save("project", {
      ...c.store.get("project", p2.id)!,
      reading: undefined,
      turns: {
        owner: {
          notes: [legNote.id],
          started: Date.now() - 1_000,
          reads: 0,
          saveRetries: 0,
          done: { steers: [{ quest: qLeg.n, do: "go", notes: [legNote.id] }] },
          refused: [],
        },
      },
    })
    // Run starting + reading for the carried turn.
    await god.godStep(c.store.get("project", p2.id)!)
    await god.godStep(c.store.get("project", p2.id)!)
    const afterLeg = c.store.get("project", p2.id)!
    need(!afterLeg.turns || !("owner" in afterLeg.turns), `Carried turn lane key must be cleared after finish: ${JSON.stringify(afterLeg.turns)}`)
    need(c.store.get("message", legNote.id)?.note === "done", "Carried turn note must finish.")
    need(!c.store.all("message").some(m => m.id.startsWith(`decide-${legNote.id}-`)), "Already-done steer in carried turn must not repeat or error.")

    c.store.save("project", {
      ...c.store.get("project", p2.id)!,
      turns: {
        owner: { notes: [legNote.id], started: 1, reads: 0, saveRetries: 0, done: {}, refused: [] },
        guest: { notes: [legNote.id], started: 2, reads: 0, saveRetries: 0, done: {}, refused: [] },
      },
    })
    god.startFresh({ project: p2.id, after: "" })
    const afterFresh = c.store.get("project", p2.id)!
    need(!afterFresh.turns, `startFresh must clear all lane keys on project: ${JSON.stringify(afterFresh.turns)}`)
  })
}
