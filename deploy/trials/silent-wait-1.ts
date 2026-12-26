/** A quest that stands still says so once. */
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as store from "../../src/store.ts"
import * as quests from "../../src/quests.ts"
import * as t3 from "../../src/t3.ts"
import * as needsMod from "../../src/needs.ts"
import { ownerAnswer } from "../owner-fixture.ts"
import type { Quest, Task } from "../../src/types.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const rig = t.rig
  const { scenario, json, byRole, passCheck, gitCmd } = t
  const { root, syncServerLoads } = t.rig

  // Exercise the engine shared with the old revision before loading the newer wait and question helpers.
  async function loadWaits() {
    const offline = quests.gitWait("No own server that this workspace may use answers.")
    need(offline.cause === "room", `Offline servers must count as a room wait, got ${JSON.stringify(offline)}`)
    return import("../../src/waits.ts")
  }

  await scenario("silent wait: servers away and back before time (none), after time (one), and restart in between (still one)", async c => {
    const waitsMod = await loadWaits()
    waitsMod.waitTiming.delayMs = 800
    const p = c.project({ push: "alone" })
    c.agent(byRole({
      leader: json({
        summary: "Write server-wait.txt.", hard: 1,
        tasks: [{ n: 1, title: "Write file", brief: "Create server-wait.txt", role: "builder", done_means: "server-wait.txt exists", files: ["server-wait.txt"], after: [] }],
        tests: ["server-wait.txt exists"], ask: false,
      }),
      builder: t => { t.write("server-wait.txt", "ok\n"); t.ship("Write server-wait.txt"); return json({ done: true, summary: "Done" }) },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // Part A: servers away and back before delayMs -> 0 messages.
    rig.offlineServers = true
    syncServerLoads()
    const q1 = c.post(p, { title: "Short outage", goal: "server-wait.txt exists" })
    await c.waitFor(q1.id, x => x.wait?.key === "server:down", 15_000)
    await Bun.sleep(120)
    quests.tick()
    need(c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("wait-")).length === 0,
      "Short outage under delayMs must post no message.")
    rig.offlineServers = false
    syncServerLoads()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("wait-")).length === 0,
      "Recovered short outage must still have 0 wait messages.")

    // Part B: servers away past delayMs across a restart -> exactly 1 message, and another restart keeps it at 1.
    rig.offlineServers = true
    syncServerLoads()
    const q2 = c.post(p, { title: "Long outage across restart", goal: "server-wait.txt exists" })
    const q2Waiting = await c.waitFor(q2.id, x => x.wait?.key === "server:down" && !x.wait.told, 15_000)
    need(c.store.all("message").filter(m => m.project === p.id && m.id.startsWith("wait-")).length === 0,
      "No wait message before delayMs elapses.")

    const child1 = `${root}/restart-wait-1.ts`
    writeFileSync(child1, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as waits from ${JSON.stringify(join(import.meta.dir, "../../src/waits.ts"))}
import * as needs from ${JSON.stringify(join(import.meta.dir, "../../src/needs.ts"))}
waits.waitTiming.delayMs = 800
const off = () => ({ at: Date.now(), online: false, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100, error: "offline" })
const syncOff = () => { for (const s of store.all("server")) store.show("server", { ...s, load: off() }) }
syncOff()
for (const end = Date.now() + 10_000; Date.now() < end;) {
  syncOff()
  quests.tick()
  const msgs = store.all("message").filter(m => m.project === ${JSON.stringify(p.id)} && m.id.startsWith("wait-"))
  if (msgs.length > 0) {
    if (msgs.length !== 1) throw new Error("Expected 1 wait message, got " + msgs.length)
    const m = msgs[0]!
    if (m.asks) throw new Error("Server outage wait message must not have asks:true")
    if (/t3 code|\\bthread\\b/i.test(m.text)) throw new Error("Forbidden wording in wait message: " + m.text)
    const cur = store.get("quest", ${JSON.stringify(q2.id)})
    if (!cur?.wait?.told) throw new Error("Expected q.wait.told set after posting")
    if (needs.needsYou(cur)) throw new Error("Server outage must have needsYou=false")
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw new Error("Timed out waiting for wait message after restart 1")
`)
    const p1 = Bun.spawn([process.execPath, child1], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
    const [c1Code, c1Out, c1Err] = await Promise.all([p1.exited, new Response(p1.stdout).text(), new Response(p1.stderr).text()])
    need(c1Code === 0, `Restart-wait child 1 failed: ${c1Err || c1Out}`)

    const child2 = `${root}/restart-wait-2.ts`
    writeFileSync(child2, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as waits from ${JSON.stringify(join(import.meta.dir, "../../src/waits.ts"))}
waits.waitTiming.delayMs = 800
const off = () => ({ at: Date.now(), online: false, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100, error: "offline" })
const syncOff = () => { for (const s of store.all("server")) store.show("server", { ...s, load: off() }) }
for (let i = 0; i < 6; i++) {
  syncOff()
  quests.tick()
  await Bun.sleep(40)
}
const msgs = store.all("message").filter(m => m.project === ${JSON.stringify(p.id)} && m.id.startsWith("wait-"))
if (msgs.length !== 1) throw new Error("Expected still 1 wait message after second restart, got " + msgs.length)
process.exit(0)
`)
    const p2 = Bun.spawn([process.execPath, child2], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
    const [c2Code, c2Out, c2Err] = await Promise.all([p2.exited, new Response(p2.stdout).text(), new Response(p2.stderr).text()])
    c.store.save("quest", { ...q2Waiting, state: "stopped", ended: Date.now(), closed: true, cleaned: true })
    rig.offlineServers = false
    syncServerLoads()
    need(c2Code === 0, `Restart-wait child 2 failed: ${c2Err || c2Out}`)
  })

  await scenario("silent wait: the same wait twice makes two messages, and Git away makes one", async c => {
    const waitsMod = await loadWaits()
    waitsMod.waitTiming.delayMs = 300

    // Part A: same server outage twice (with no "resumed" event in between) -> 2 distinct messages.
    {
      const p = c.project({ push: "alone" })
      let droppedSecondTime = false
      c.agent(byRole({
        leader: json({
          summary: "Write twice.txt.", hard: 1,
          tasks: [{ n: 1, title: "Write twice", brief: "Create twice.txt", role: "builder", done_means: "twice.txt exists", files: ["twice.txt"], after: [] }],
          tests: ["twice.txt exists"], ask: false,
        }),
        builder: t => {
          t.write("twice.txt", "ok\n")
          t.ship("Write twice.txt")
          if (!droppedSecondTime) {
            droppedSecondTime = true
            rig.offlineServers = true
            syncServerLoads()
          }
          return json({ done: true, summary: "Wrote twice.txt" })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      rig.offlineServers = true
      syncServerLoads()
      const q = c.post(p, { title: "Twice offline", goal: "twice.txt exists" })
      await c.waitUntil("first wait message", () =>
        c.store.all("message").filter(m => m.quest === q.id && m.id.startsWith("wait-")).length === 1, 20_000)

      rig.offlineServers = false
      syncServerLoads()
      await c.waitUntil("second wait message", () =>
        c.store.all("message").filter(m => m.quest === q.id && m.id.startsWith("wait-")).length === 2, 60_000)

      const cur = c.store.get("quest", q.id)!
      const msgs = c.store.all("message").filter(m => m.quest === q.id && m.id.startsWith("wait-"))
      need(msgs.length === 2 && msgs[0]!.id !== msgs[1]!.id, `Expected 2 distinct wait messages, got ${JSON.stringify(msgs.map(m => m.id))}`)
      need((cur.events ?? []).filter(e => e.what === "resumed").length === 0, "Zero resumed events needed for second wait message.")
      need((cur.waitSeq ?? 0) >= 2, `Expected waitSeq >= 2, got ${cur.waitSeq}`)

      rig.offlineServers = false
      syncServerLoads()
      await c.waitFor(q.id, x => x.state === "delivered", 60_000)
      need(c.store.all("message").filter(m => m.quest === q.id && m.id.startsWith("wait-")).length === 2,
        "Delivery must not post a third wait message.")
    }

    // Part B: Git unreachable -> 1 informational message after delayMs, clears when Git returns.
    {
      const p = c.project({ push: "alone" })
      c.agent(byRole({
        leader: json({
          summary: "Write git-back.txt.", hard: 1,
          tasks: [{ n: 1, title: "Write file", brief: "Create git-back.txt", role: "builder", done_means: "git-back.txt exists", files: ["git-back.txt"], after: [] }],
          tests: ["git-back.txt exists"], ask: false,
        }),
        builder: t => { t.write("git-back.txt", "ok\n"); t.ship("Write git-back.txt"); return json({ done: true, summary: "Done" }) },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const away = `${p.url}.away`
      renameSync(p.url, away)
      try {
        const q = c.post(p, { title: "Storage away", goal: "git-back.txt exists" })
        const msg = await c.waitUntil("git wait message", () =>
          c.store.all("message").find(m => m.quest === q.id && m.id.startsWith("wait-")), 20_000)
        need(!msg.asks, "Git away message must be informational (no asks:true).")
        need(msg.text.toLowerCase().includes("project storage"), `Expected plain storage wording, got: ${msg.text}`)
        need(!/\b(git|thread)\b|t3 code/i.test(msg.text), `Git wait message must not contain Git/T3 Code/thread jargon: ${msg.text}`)
        need(!needsMod.needsYou(c.store.get("quest", q.id)!), "Git away must have needsYou=false.")

        renameSync(away, p.url)
        await c.waitFor(q.id, x => x.state === "delivered", 60_000)
        need(c.store.all("message").filter(m => m.quest === q.id && m.id.startsWith("wait-")).length === 1,
          "Git recovery must not post a second wait message.")
      } finally {
        if (!existsSync(p.url) && existsSync(away)) renameSync(away, p.url)
      }
    }
  })

  await scenario("silent wait: behind a quest ready to push names it and offers This one first", async c => {
    const waitsMod = await loadWaits()
    waitsMod.waitTiming.delayMs = 300
    const p = c.project({ push: "ask" })
    c.agent(byRole({
      leader: t => {
        const file = t.title.includes("Base feature") ? "base.txt" : "child.txt"
        return json({
          summary: `Create ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        const file = t.title.includes("base.txt") ? "base.txt" : "child.txt"
        t.write(file, `${file}\n`)
        t.ship(`Write ${file}`)
        return json({ done: true, summary: `Created ${file}` })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Base feature", goal: "base.txt exists" })
    await c.waitFor(q1.id, x => x.state === "push?", 60_000)

    const q2 = c.post(p, { title: "Child feature", goal: `Builds on quest ${q1.n} to add child.txt` })
    const msg = await c.waitUntil("behind wait message", () =>
      c.store.all("message").find(m => m.quest === q2.id && m.id.startsWith("wait-")), 20_000)
    const cur2 = c.store.get("quest", q2.id)!
    need((cur2.behind ?? []).includes(q1.n), `Expected Q2 behind Q1, got ${JSON.stringify(cur2.behind)}`)
    need((cur2.behindOwner ?? []).includes(q1.n), `Expected Q1 in behindOwner, got ${JSON.stringify(cur2.behindOwner)}`)
    need(msg.text.includes(`quest ${q1.n}`) && msg.text.includes("This one first"),
      `Behind wait message must name quest ${q1.n} and offer This one first: ${msg.text}`)
    need(!msg.asks, "Behind wait message must not duplicate Q1's notification.")
    need(!needsMod.needsYou(cur2) && needsMod.needsYou(c.store.get("quest", q1.id)!),
      "Blocker Q1 needsYou=true; follower Q2 needsYou=false.")
    need(!/t3 code|\bthread\b/i.test(msg.text), `No T3 Code/thread in behind wait message: ${msg.text}`)

    c.act(cur2, "anyway")
    await c.waitFor(q2.id, x => x.state === "push?", 60_000)
    need(c.store.all("message").filter(m => m.quest === q2.id && m.id.startsWith("wait-")).length === 1,
      "This one first must clear the wait without posting a second message.")
  })

  await scenario("silent wait: workspace waits and open questions route to the God conversation once", async c => {
    const waitsMod = await loadWaits()
    waitsMod.waitTiming.delayMs = 300
    const owner = c.store.save("user", { id: "u-arch-room", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
    const p = c.project({ push: "alone" })

    c.agent(byRole({
      leader: t => {
        const file = t.title.includes("Workspace wait") ? "room-wait.txt" : "room-ask.txt"
        return json({
          summary: `Create ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("room-ask.txt") && t.turn === 1) {
          return json({ ask: [{ question: "Which format for room-ask.txt?", choices: ["plain", "json"] }], about: "other" })
        }
        const file = t.title.includes("room-wait.txt") ? "room-wait.txt" : "room-ask.txt"
        t.write(file, `${t.message.includes("plain") ? "plain" : "ok"}\n`)
        t.ship(`Write ${file}`)
        return json({ done: true, summary: `Created ${file}` })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // Part A: workspace wait routes to workspace God conversation once.
    rig.offlineServers = true
    syncServerLoads()
    const q1 = c.post(p, { title: "Workspace wait", goal: "room-wait.txt exists", by: owner.id })
    const waitMsg = await c.waitUntil("wait message routed to workspace God", () =>
      c.store.all("message").find(m => m.quest === q1.id && m.id.startsWith("wait-")), 20_000)
    need(waitMsg.project === p.id,
      `Expected wait in workspace chat, got project=${waitMsg.project}`)
    need(c.store.all("message").filter(m => m.quest === q1.id && m.id.startsWith("wait-")).length === 1,
      "Workspace wait must be posted once.")
    rig.offlineServers = false
    syncServerLoads()
    await c.waitFor(q1.id, x => x.state === "delivered", 60_000)

    // Part B: open question posts once in workspace God and is visible in openQuestions / decide.
    const q2 = c.post(p, { title: "Workspace question", goal: "room-ask.txt exists", by: owner.id })
    const q2Open = await c.waitFor(q2.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
    const question = q2Open.questions![0]!
    quests.tick()
    const posted = c.store.get("message", `ask-${question.id}`)!
    need(posted && posted.project === p.id, `Expected ask message in workspace God conversation, got ${JSON.stringify(posted)}`)
    need(c.store.all("message").filter(m => m.question === question.id).length === 1,
      "Question message must exist only once.")
    const askMod = await import("../../src/ask.ts")
    const decideMod = await import("../../src/decide.ts")
    need(askMod.openQuestions(p.id).some(x => x.question.id === question.id),
      "openQuestions(project) must include open question.")
    need(!!decideMod.findQuestion(p, `q${q2.n}-1`),
      "decide.findQuestion must find open question from workspace conversation.")

    const ans = ownerAnswer(q2.id, question.id, "plain", "owner")
    need(ans.ok, `Expected answer to question to succeed: ${JSON.stringify(ans)}`)
    await c.waitFor(q2.id, x => x.state === "delivered", 60_000)
    need(c.mainFile(p, "room-ask.txt") === "plain\n", "Answered quest must land on main.")
  })

  await scenario("silent wait: three quests waiting for the same server make one message, and open question is no silent wait", async c => {
    const waitsMod = await loadWaits()
    waitsMod.waitTiming.delayMs = 350
    const p1 = c.project({ push: "alone" })
    const p2 = c.project({ push: "alone" })
    c.agent(byRole({
      leader: t => {
        const isAskProj = t.title.includes("Open question quest")
        const file = isAskProj ? "q-open.txt" : `g-${t.title.match(/\[Q(\d+)\]/)?.[1] ?? "x"}.txt`
        return json({
          summary: `Create ${file}.`, hard: 1,
          tasks: [{ n: 1, title: `Write ${file}`, brief: `Create ${file}`, role: "builder", done_means: `${file} exists`, files: [file], after: [] }],
          tests: [`${file} exists`], ask: false,
        })
      },
      builder: t => {
        if (t.message.includes("q-open.txt") && t.turn === 1) {
          return json({ ask: [{ question: "Confirm q-open.txt?", choices: ["Yes"] }], about: "other" })
        }
        const file = t.message.includes("q-open.txt") ? "q-open.txt" : `g-${t.title.match(/\[Q(\d+)\]/)?.[1] ?? "x"}.txt`
        t.write(file, "ok\n")
        t.ship(`Write ${file}`)
        return json({ done: true, summary: `Created ${file}` })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    // Part A: three quests in one workspace waiting on offline servers -> ONE grouped message naming all three.
    rig.offlineServers = true
    syncServerLoads()
    const q1 = c.post(p1, { title: "Group one", goal: "g1" })
    const q2 = c.post(p1, { title: "Group two", goal: "g2" })
    const q3 = c.post(p1, { title: "Group three", goal: "g3" })
    const grpMsg = await c.waitUntil("grouped wait message", () => {
      const a = c.store.get("quest", q1.id), b = c.store.get("quest", q2.id), d = c.store.get("quest", q3.id)
      if (!a?.wait?.told || !b?.wait?.told || !d?.wait?.told) return undefined
      return c.store.all("message").find(m => m.project === p1.id && m.id.startsWith("wait-"))
    }, 20_000)
    await Bun.sleep(400)
    quests.tick()
    const allP1Waits = c.store.all("message").filter(m => m.project === p1.id && m.id.startsWith("wait-"))
    need(allP1Waits.length === 1, `Expected exactly 1 grouped wait message for 3 quests, got ${allP1Waits.length}`)
    need(
      grpMsg.text.includes(String(q1.n)) && grpMsg.text.includes(String(q2.n)) && grpMsg.text.includes(String(q3.n)),
      `Grouped message must name all three quests: ${grpMsg.text}`,
    )
    need(!grpMsg.asks && !/t3 code|\bthread\b/i.test(grpMsg.text), `Grouped message clean: ${grpMsg.text}`)
    rig.offlineServers = false
    syncServerLoads()
    await c.waitUntil("all three recovered from offline wait", () =>
      [q1, q2, q3].every(q => {
        const cur = c.store.get("quest", q.id)
        return cur && !cur.wait && cur.state !== "posted"
      }), 15_000)
    // Restore the 10-minute wait threshold before 3 quests share 2 trial workshops in judging/pushing.
    waitsMod.waitTiming.delayMs = 10 * 60_000
    await Promise.all([
      c.waitFor(q1.id, x => x.state === "delivered", 90_000),
      c.waitFor(q2.id, x => x.state === "delivered", 90_000),
      c.waitFor(q3.id, x => x.state === "delivered", 90_000),
    ])
    const afterP1Waits = c.store.all("message").filter(m => m.project === p1.id && m.id.startsWith("wait-"))
    need(afterP1Waits.length === 1,
      `Recovery must not add another wait message, got ${afterP1Waits.length}: ${afterP1Waits.map(m => `${m.id}: ${m.text}`).join("; ")}`)

    // Part B: quest waiting on an open question gets NO silent-wait message even while servers are offline.
    waitsMod.waitTiming.delayMs = 350
    const qAsk = c.post(p2, { title: "Open question quest", goal: "q-open.txt exists" })
    const qAskOpen = await c.waitFor(qAsk.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
    rig.offlineServers = true
    syncServerLoads()
    for (let i = 0; i < 12; i++) {
      quests.tick()
      await Bun.sleep(45)
    }
    need(c.store.all("message").filter(m => m.project === p2.id && m.id.startsWith("wait-")).length === 0,
      "Open question quest must never emit a silent-wait message.")
    rig.offlineServers = false
    syncServerLoads()
    const askMod = await import("../../src/ask.ts")
    ownerAnswer(qAsk.id, qAskOpen.questions![0]!.id, "Yes", "owner")
    await c.waitFor(qAsk.id, x => x.state === "delivered", 60_000)
  })

  await scenario("silent wait: step errors over a restart end in stuck with a message (quest, task, and finish)", async c => {
    const waitsMod = await loadWaits()
    waitsMod.waitTiming.retryBaseMs = 40
    waitsMod.waitTiming.retryCapMs = 200
    waitsMod.waitTiming.stepTries = 6
    waitsMod.waitTiming.finishTries = 6

    // Part A: quest step errors persist across restart and end in stuck() with a message.
    {
      const p1 = c.project({ push: "alone" })
      writeFileSync(`${p1.url}/hooks/pre-receive`, "#!/bin/sh\necho 'rejected by test hook' >&2\nexit 1\n", { mode: 0o755 })
      chmodSync(`${p1.url}/hooks/pre-receive`, 0o755)
      const q1 = c.post(p1, { title: "Failing quest step", goal: "g" })
      await c.waitFor(q1.id, x => (x.stepFails?.n ?? 0) >= 3 && x.state === "planning", 30_000)

      const childQ = `${root}/restart-err-quest.ts`
      writeFileSync(childQ, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as waits from ${JSON.stringify(join(import.meta.dir, "../../src/waits.ts"))}
import * as stuck from ${JSON.stringify(join(import.meta.dir, "../../src/stuck.ts"))}
stuck.stuckHelp.on = false
waits.waitTiming.retryBaseMs = 40
waits.waitTiming.retryCapMs = 200
waits.waitTiming.stepTries = 6
const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const sync = () => { for (const s of store.all("server")) store.show("server", { ...s, load: load() }) }
sync()
const initial = store.get("quest", ${JSON.stringify(q1.id)})
if (!initial?.stepFails || initial.stepFails.n < 3 || initial.stepFails.n >= 6) throw new Error("Expected persisted stepFails in [3,5], got " + JSON.stringify(initial?.stepFails))
for (const end = Date.now() + 30_000; Date.now() < end;) {
  sync()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q1.id)})
  if (cur?.state === "stuck") {
    const msgs = store.all("message").filter(m => m.quest === cur.id && m.id.startsWith("stuck-"))
    if (msgs.length !== 1) throw new Error("Expected 1 stuck message, got " + msgs.length)
    if (cur.stepFails) throw new Error("Expected stepFails cleared after stuck")
    process.exit(0)
  }
  await Bun.sleep(30)
}
throw new Error("Quest did not end in stuck after restart: " + JSON.stringify(store.get("quest", ${JSON.stringify(q1.id)})))
`)
      const proc = Bun.spawn([process.execPath, childQ], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      c.store.remove("quest", q1.id)
      need(code === 0, `Quest error-over-restart child failed: ${err || out}`)
    }

    // Part B: task step errors persist across restart and end in stuck() with a message.
    {
      const p2 = c.project({ push: "alone" })
      // Quest branch origin/ichor/q88 does not exist on p2.url, so worktree add fails in t3.start() and throws in taskStep's once().
      const q2 = c.store.save("quest", {
        id: c.store.newId(), n: 88, project: p2.id, title: "Failing task step", goal: "boom.txt exists",
        state: "working", round: 1, at: Date.now() - 5_000,
        events: [{ at: Date.now() - 5_000, what: "posted" }],
      })
      const t2 = c.store.save("task", {
        id: `${q2.id}-1`, quest: q2.id, n: 1, title: "Exploding task", brief: "Create boom.txt",
        role: "builder", done_means: "boom.txt exists", after: [], state: "waiting", tries: 0,
      })
      await c.waitUntil("task reaches 3 persisted errors", () =>
        c.tasks(q2.id).find(t => (t.stepFails?.n ?? 0) >= 3 && t.state === "waiting"), 30_000)

      const childT = `${root}/restart-err-task.ts`
      writeFileSync(childT, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as waits from ${JSON.stringify(join(import.meta.dir, "../../src/waits.ts"))}
import * as stuck from ${JSON.stringify(join(import.meta.dir, "../../src/stuck.ts"))}
stuck.stuckHelp.on = false
waits.waitTiming.retryBaseMs = 40
waits.waitTiming.retryCapMs = 200
waits.waitTiming.stepTries = 6
const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const sync = () => { for (const s of store.all("server")) store.show("server", { ...s, load: load() }) }
sync()
const initT = store.get("task", ${JSON.stringify(t2.id)})
if (!initT?.stepFails || initT.stepFails.n < 3 || initT.stepFails.n >= 6) throw new Error("Expected persisted task stepFails in [3,5], got " + JSON.stringify(initT?.stepFails))
for (const end = Date.now() + 30_000; Date.now() < end;) {
  sync()
  quests.tick()
  const curQ = store.get("quest", ${JSON.stringify(q2.id)})
  const curT = store.get("task", ${JSON.stringify(t2.id)})
  if (curQ?.state === "stuck" && curT?.state === "stuck") {
    const msgs = store.all("message").filter(m => m.quest === curQ.id && m.id.startsWith("stuck-"))
    if (msgs.length !== 1) throw new Error("Expected 1 stuck message for task failure chain, got " + msgs.length)
    if (curT.stepFails) throw new Error("Expected task stepFails cleared after stuck")
    process.exit(0)
  }
  await Bun.sleep(30)
}
throw new Error("Task error chain did not end in stuck after restart: " + JSON.stringify(store.get("quest", ${JSON.stringify(q2.id)})))
`)
      const proc = Bun.spawn([process.execPath, childT], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      c.store.remove("task", t2.id)
      c.store.remove("quest", q2.id)
      need(code === 0, `Task error-over-restart child failed: ${err || out}`)
    }

    // Part C: finish() cleanup errors persist across restart and end with cleaned:true and a conversation message.
    {
      const p3 = c.project({ push: "alone" })
      const projDir3 = `${root}/ichor/projects/${p3.id}`
      mkdirSync(dirname(projDir3), { recursive: true })
      gitCmd(["clone", "-q", p3.url, projDir3])
      gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q99-1-aaa"], projDir3)
      need(
        gitCmd(["--git-dir", p3.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q99-*"]).trim() === "refs/heads/ichor/q99-1-aaa",
        "Expected ichor/q99-1-aaa branch on origin before cleanup test.",
      )
      const hook3 = join(p3.url, "hooks", "pre-receive")
      writeFileSync(hook3, "#!/usr/bin/env bash\necho 'delete rejected' >&2\nexit 1\n")
      chmodSync(hook3, 0o755)
      const q3 = c.store.save("quest", {
        id: c.store.newId(), n: 99, project: p3.id, title: "Failing cleanup", goal: "g",
        state: "delivered", round: 1, at: Date.now() - 5_000, ended: Date.now() - 1_000,
        closed: true, cleaned: false,
      })

      await c.waitUntil("cleanup reaches 3 persisted errors", () => {
        const cur = c.store.get("quest", q3.id)
        if (cur?.cleaned) throw new Error(`Cleanup unexpectedly marked cleaned before 3 errors: ${JSON.stringify(cur)}`)
        if (cur?.cleanup?.next) throw new Error(`Cleanup unexpectedly deferred instead of failing: ${JSON.stringify(cur.cleanup)}`)
        return cur && (cur.finishFails?.n ?? 0) >= 3 ? cur : undefined
      }, 30_000)

      const childF = `${root}/restart-err-finish.ts`
      writeFileSync(childF, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as waits from ${JSON.stringify(join(import.meta.dir, "../../src/waits.ts"))}
waits.waitTiming.retryBaseMs = 40
waits.waitTiming.retryCapMs = 200
waits.waitTiming.finishTries = 6
const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const sync = () => { for (const s of store.all("server")) store.show("server", { ...s, load: load() }) }
sync()
const initQ = store.get("quest", ${JSON.stringify(q3.id)})
if (!initQ?.finishFails || initQ.finishFails.n < 3 || initQ.finishFails.n >= 6) throw new Error("Expected persisted finishFails in [3,5], got " + JSON.stringify(initQ?.finishFails))
for (const end = Date.now() + 30_000; Date.now() < end;) {
  sync()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q3.id)})
  if (cur?.cleaned) {
    const msgs = store.all("message").filter(m => m.quest === cur.id && m.id.startsWith("wait-"))
    if (msgs.length !== 1) throw new Error("Expected 1 cleanup message, got " + msgs.length)
    if (msgs[0]!.asks) throw new Error("Cleanup message must not have asks:true")
    if (/\\b(branch|worktree|thread)\\b|t3 code/i.test(msgs[0]!.text)) throw new Error("Cleanup message has forbidden words: " + msgs[0]!.text)
    if (cur.finishFails) throw new Error("Expected finishFails cleared after giving up")
    process.exit(0)
  }
  await Bun.sleep(30)
}
throw new Error("Finish error chain did not stop after restart: " + JSON.stringify(store.get("quest", ${JSON.stringify(q3.id)})))
`)
      const proc = Bun.spawn([process.execPath, childF], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      c.store.remove("quest", q3.id)
      need(code === 0, `Finish error-over-restart child failed: ${err || out}`)
    }
  })
}
