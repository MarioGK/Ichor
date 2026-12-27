/**
 * Production-engine trial for shared scarce builder capacity across multiple ready quests.
 * Intentionally does not import src/engine/builder-rounds.ts so the same scenario exposes old behavior.
 */
import type { Load, Quest } from "../../src/types.ts"
import type { Kept, KeptTask } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { serversMod, syncServerLoads, finishFakeThread, scenario, passCheck, seedProject, t3, world } from "../trial-kit.ts"

await scenario("builder rounds shared capacity", async c => {
  // Fixed scarce worker capacity: alpha = 2 slots (5.3 - 4.0 = 1.3 GB -> 2 x 0.6 GB, 0.1 GB left for shopFits),
  // delta = 1 slot (4.7 - 4.0 = 0.7 GB -> 1 x 0.6 GB, 0.1 GB left for shopFits), total = 3 builder slots.
  // Subtract aged (>=59.5s) running agents from freeGb so the 3-slot cap stays exact past WARMING_MS.
  world.customLoadOf = (id: string): Load => {
    if (id === "beta-gods") return { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 }
    const baseFreeGb = id === "alpha" ? 5.3 : 4.7
    const old = serversMod.running(id).filter(r => Date.now() - r.started >= 59_500).length
    return { at: Date.now(), online: true, cores: 6, load1: 0, freeGb: Math.max(4.1, baseFreeGb - old * 0.6), totalGb: 32, diskGb: 100 }
  }
  syncServerLoads()

  const run = serversMod.byAgent.run
  try {
    const expectedFiles: Record<string, string> = {
      "w1.txt": "wide-1\n",
      "w2.txt": "wide-2\n",
      "w3.txt": "wide-3\n",
      "w4.txt": "wide-4\n",
      "a1.txt": "second-1\n",
      "a2.txt": "second-2\n",
      "b1.txt": "third-1\n",
      "b2.txt": "third-2\n",
    }
    const seed: Record<string, string> = {}
    for (const file of Object.keys(expectedFiles)) seed[file] = "before\n"
    const p = c.project({ push: "alone" }, seed)
    // Parallel Leaders share one fake T3 home. Register once so the Angel finds exactly one project for this checkout.
    seedProject({ id: `t3-${p.id}`, dir: `${root}/ichor/projects/${p.id}`, title: p.name })
    // Simulate beta's configured Angel provider alongside its fake T3 turns.
    // The host's Python/SQLite probe can return unknown after all builders finish.
    serversMod.byAgent.run = async (...args) => {
      const [server, , env] = args
      if (server.id === "beta-gods" && env.ID === p.id && env.INSTANCE === "claudeAgent")
        return { ok: true, out: "enabled", err: "" }
      return run?.(...args)
    }

    type HeldBuilder = { turn: Turn; questTag: string; file: string; content: string }
    const held: HeldBuilder[] = []
    const startedOrder: { questTag: string; file: string; at: number }[] = []
    const firstBuilderAt = new Map<string, number>()
    const activeByQuest = new Map<string, number>()
    let activeTotal = 0
    let peakTotalBuilders = 0
    let peakDistinctQuests = 0
    let releaseFirstWave = false

    const questTagOf = (file: string) => file.startsWith("w") ? "wide" : file.startsWith("a") ? "second" : "third"
    const fileOf = (title: string) => Object.keys(expectedFiles).find(f => title.includes(f))

    const onBuilderStart = (questTag: string, file: string) => {
      const at = Date.now()
      startedOrder.push({ questTag, file, at })
      if (!firstBuilderAt.has(questTag)) firstBuilderAt.set(questTag, at)
      activeTotal++
      activeByQuest.set(questTag, (activeByQuest.get(questTag) ?? 0) + 1)
      peakTotalBuilders = Math.max(peakTotalBuilders, activeTotal)
      peakDistinctQuests = Math.max(peakDistinctQuests, activeByQuest.size)
    }

    const onBuilderEnd = (questTag: string) => {
      activeTotal = Math.max(0, activeTotal - 1)
      const left = (activeByQuest.get(questTag) ?? 1) - 1
      if (left <= 0) activeByQuest.delete(questTag)
      else activeByQuest.set(questTag, left)
    }

    const finishHeld = (item: HeldBuilder) => {
      item.turn.write(item.file, item.content)
      item.turn.ship(`Write ${item.file}`)
      onBuilderEnd(item.questTag)
      finishFakeThread(
        item.turn.thread,
        json({ done: true, summary: `Wrote ${item.file}`, checks: [{ what: `cat ${item.file}`, passed: true, saw: item.content.trim() }] }),
      )
    }

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Wide quest")) {
          return json({
            summary: "Wide quest writes w1.txt through w4.txt.",
            hard: 2,
            tasks: ["w1.txt", "w2.txt", "w3.txt", "w4.txt"].map((file, i) => ({
              n: i + 1, title: `Write ${file}`, brief: `Write ${file}`, role: "builder", done_means: `${file} updated`, files: [file], after: [],
            })),
            tests: ["w1-w4 written"],
            ask: true,
          })
        }
        if (t.title.includes("Second quest")) {
          return json({
            summary: "Second quest writes a1.txt and a2.txt.",
            hard: 2,
            tasks: ["a1.txt", "a2.txt"].map((file, i) => ({
              n: i + 1, title: `Write ${file}`, brief: `Write ${file}`, role: "builder", done_means: `${file} updated`, files: [file], after: [],
            })),
            tests: ["a1-a2 written"],
            ask: true,
          })
        }
        return json({
          summary: "Third quest writes b1.txt and b2.txt.",
          hard: 2,
          tasks: ["b1.txt", "b2.txt"].map((file, i) => ({
            n: i + 1, title: `Write ${file}`, brief: `Write ${file}`, role: "builder", done_means: `${file} updated`, files: [file], after: [],
          })),
          tests: ["b1-b2 written"],
          ask: true,
        })
      },
      builder: async t => {
        const file = fileOf(t.title)
        need(file, `Unexpected builder title: ${t.title}`)
        const questTag = questTagOf(file)
        const content = expectedFiles[file]!
        onBuilderStart(questTag, file)
        if (!releaseFirstWave && held.length < 3) {
          held.push({ turn: t, questTag, file, content })
          return { status: "running", text: "" }
        }
        try {
          await Bun.sleep(60)
          t.write(file, content)
          t.ship(`Write ${file}`)
          return json({ done: true, summary: `Wrote ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: content.trim() }] })
        } finally {
          onBuilderEnd(questTag)
        }
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["All quest files verified"], problems: [] }),
    }))

    // Plan all three quests with ask:true so Leaders finish before builder dispatch begins.
    const qWide = c.post(p, { title: "Wide quest", goal: "Write w1.txt, w2.txt, w3.txt, and w4.txt" })
    const qSecond = c.post(p, { title: "Second quest", goal: "Write a1.txt and a2.txt" })
    const qThird = c.post(p, { title: "Third quest", goal: "Write b1.txt and b2.txt" })
    const qs: Quest[] = [qWide, qSecond, qThird]
    for (const q of qs) await c.waitFor(q.id, x => x.state === "asking", 45_000)

    // Engines before shared dispatch must still run the three-slot trial below.
    // Only the lost-reply replay needs the dispatcher's reservation callback.
    if (await Bun.file(new URL("../../src/engine/builder-dispatch.ts", import.meta.url)).exists()) {
      // Separate IDs keep the dispatcher tickets out of the timed run below.
      const { queueBuilder } = await import("../../src/engine/builder-dispatch.ts")
      const { attemptKey } = await import("../../src/engine/worker-start.ts")
      const at = Date.now()
      const replay = (q: Quest): Kept => ({
        ...q, id: c.store.newId(), n: q.n + qs.length, state: "working", began: at, ready: at,
      })
      const wide = replay(qWide), waiting = replay(qSecond)
      const copy = (q: Quest, task: KeptTask): KeptTask => ({ ...task, id: `${q.id}-${task.n}`, quest: q.id })
      const [first, next] = c.tasks(qWide.id)
      const submitted = copy(wide, first!), sibling = copy(wide, next!), peer = copy(waiting, c.tasks(qSecond.id)[0]!)
      submitted.workerStart = {
        key: attemptKey(wide, submitted), token: c.store.newId(), title: t3.titles.party(wide, submitted),
        server: "alpha", model: p.models.party, branch: `ichor/q${wide.n}-1`, base: `origin/ichor/q${wide.n}`, had: 0,
      }
      try {
        for (const q of [wide, waiting]) c.store.save("quest", q)
        c.store.save("task", submitted)
        const offers: KeptTask[] = []
        await Promise.all([sibling, peer].map(task => queueBuilder(c.store.save("task", task), async reserve => {
          offers.push(task)
          if (offers.length > 1) return { wait: "Last slot taken" }
          reserve()
          return { server: "delta", thread: task.id, model: p.models.party, link: "", started: at }
        })))
        need(offers[0]?.id === peer.id,
          `Expected ${peer.title} to get the last slot during recovery of ${submitted.title}, got ${offers[0]?.title ?? "no offer"}`)
        console.log("Builder offers during recovery:", offers.map(t => t.title).join(", "))
      } finally {
        for (const t of [submitted, sibling, peer]) c.store.remove("task", t.id)
        for (const q of [wide, waiting]) c.store.remove("quest", q.id)
      }
    }

    // Release all three quests into working simultaneously so they compete for the 3 scarce builder slots.
    const goAt = Date.now()
    for (const q of qs) c.act(c.store.get("quest", q.id)!, "go")

    // Wait until all 3 scarce builder slots are actively occupied with saved running turns.
    await c.waitUntil(
      "three overlapping builder turns started across scarce slots",
      () => held.length === 3 && qs.reduce((sum, q) => sum + c.tasks(q.id).filter(t => t.state === "running" && !!t.run && !t.run.ended).length, 0) === 3,
      45_000,
    )

    const firstWave = startedOrder.slice(0, 3)
    const firstWaveQuests = new Set(firstWave.map(x => x.questTag))
    const activeQuestsNow = qs.filter(q => c.tasks(q.id).some(t => t.state === "running" && !!t.run && !t.run.ended))

    need(
      firstWaveQuests.size === 3,
      `Expected 3 distinct quests to claim the 3 scarce builder slots before any quest gets a second builder; got ${JSON.stringify(firstWave.map(x => `${x.questTag}:${x.file}`))}`,
    )
    need(
      activeQuestsNow.length === 3,
      `Expected 3 distinct quests simultaneously building in store; got ${activeQuestsNow.map(q => q.title).join(", ")}`,
    )
    need(peakDistinctQuests === 3, `Expected peak distinct quests = 3, got ${peakDistinctQuests}`)
    need(peakTotalBuilders <= 3, `Expected builder concurrency <= 3 scarce slots, got ${peakTotalBuilders}`)

    // Release the first wave so remaining tasks fill freed slots and all three quests deliver.
    releaseFirstWave = true
    while (held.length) finishHeld(held.shift()!)

    for (const q of qs) await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
    const finishedAt = Date.now()

    for (const [file, content] of Object.entries(expectedFiles)) {
      need(c.mainFile(p, file) === content, `${file} missing or mismatched on main`)
    }
    need(startedOrder.length === Object.keys(expectedFiles).length, `Expected ${Object.keys(expectedFiles).length} builder turns, got ${startedOrder.length}`)
    need(peakTotalBuilders <= 3, `Builder concurrency exceeded 3-slot cap: ${peakTotalBuilders}`)

    const delaysMs = Object.fromEntries([...firstBuilderAt.entries()].map(([tag, at]) => [tag, Math.max(0, at - goAt)]))
    console.log("BUILDER ROUNDS TRIAL (simulated providers, fixed 3-slot load; not live performance):", JSON.stringify({
      slots: 3,
      firstWave: firstWave.map(x => `${x.questTag}:${x.file}`),
      peakDistinctQuests,
      peakTotalBuilders,
      simulatedFirstBuilderDelayMs: delaysMs,
      simulatedTotalElapsedMs: finishedAt - goAt,
      completedTasks: startedOrder.length,
    }))
  } finally {
    serversMod.byAgent.run = run
    world.customLoadOf = undefined
    syncServerLoads()
  }
})
