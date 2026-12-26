/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { ichorHome, t3Home, store, agentsMod, agentSay, god, defaultModels, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("running, failed, retried, lost, stopped agents, agent.say, waiting question, legacy quest, and God turns", async c => {
  const ownerMe = { id: "owner", owner: true, session: "trial" }
  const askRoute = async (path: string) => {
    const u = new URL(`http://127.0.0.1${path}`)
    return agentsMod.agentsRoute(new Request(u, { method: "GET" }), u, ownerMe)
  }

  // 1. Running leader/builder/check/judge + agent.say (idempotent, owner who, Quest.words + added event, waiting question) + failed check + retry same thread + stopped agent
  const p = c.project({ push: "alone" }, { "app.txt": "v0\n" })
  let leaderThread = ""
  let leaderCalls = 0
  let leaderSawOwner = ""
  let builderThread1 = ""
  let builderSawOwnerMsg = ""
  let builderCalls = 0
  let judgeThread = ""
  let judgeSawOwner = ""

  c.agent(byRole({
    leader: t => {
      leaderCalls++
      if (leaderCalls === 1) {
        leaderThread = t.thread
        return { status: "running", text: "" }
      }
      leaderSawOwner = t.message
      return json({
        summary: "Build app.txt and note.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write app", brief: "Write app.txt", role: "builder", done_means: "app.txt written", files: ["app.txt"], after: [] },
          { n: 2, title: "Write follow-up", brief: "Write note.txt", role: "builder", done_means: "note.txt written", files: ["note.txt"], after: [1] },
        ],
        tests: ["app.txt and note.txt exist"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Write follow-up")) {
        t.write("note.txt", "done\n")
        t.ship("Write note")
        return json({ done: true, result: "Wrote note.txt.", summary: "Wrote note.txt", checks: [{ what: "cat note.txt", passed: true, saw: "done" }] })
      }
      builderCalls++
      if (builderCalls === 1) {
        builderThread1 = t.thread
        return { status: "running", text: "" }
      }
      if (builderCalls === 2) {
        builderSawOwnerMsg = t.message
        t.write("app.txt", "v1\n")
        t.ship("Write v1")
        return json({ done: true, result: "Wrote v1.", summary: "Wrote v1", checks: [{ what: "cat app.txt", passed: true, saw: "v1" }] })
      }
      // Turn 3 (same thread via sendBack after failed check)
      t.write("app.txt", "v2\n")
      t.ship("Write v2")
      return json({ done: true, result: "Wrote v2.", summary: "Wrote v2", checks: [{ what: "cat app.txt", passed: true, saw: "v2" }] })
    },
    judge: t => {
      if (!judgeThread) {
        judgeThread = t.thread
        return { status: "running", text: "" }
      }
      judgeSawOwner = t.message
      return { status: "running", text: "" }
    },
  }))

  const q = c.post(p, { title: "Interactive agents", goal: "app.txt has v2" })
  // Exercise agent.say on running Leader (keepLeader)
  await c.waitUntil("leader started", () => !!leaderThread && store.get("quest", q.id)?.leader?.thread === leaderThread)
  await agentSay.sayToAgent(store.get("quest", q.id)!, leaderThread, "Keep the plan to one task", "say-leader-1")
  need(leaderSawOwner === "Keep the plan to one task", `Leader did not receive agent.say: ${leaderSawOwner}`)

  // Wait until builder thread 1 is running, and let the last tick's in-flight look() settle as running.
  await c.waitUntil("builder started", () => !!builderThread1 && c.tasks(q.id)[0]?.run?.thread === builderThread1)
  await Bun.sleep(1_500)
  // Simulate a pending question on the running builder thread (without ticking in between)
  {
    const tp = `${t3Home}/threads/${builderThread1}.json`
    const td = JSON.parse(readFileSync(tp, "utf8"))
    td.messages.push({ role: "assistant", runId: `run-${builderThread1}:ordinal:1`, text: "Which port should I use?" })
    td.pendingRequestCount = 1
    writeFileSync(tp, JSON.stringify(td))
  }

  const live1 = await (await askRoute(`/agents/quest/${q.id}/${builderThread1}`)).json() as any
  need(live1.live === true && live1.agent.state === "running", `Expected running live builder: ${JSON.stringify(live1.agent)}`)
  need(live1.question?.count === 1 && live1.question?.text.includes("Which port"), `Expected waiting question in response: ${JSON.stringify(live1.question)}`)

  // Unchanged mark -> { same: true }
  const sameLive = await (await askRoute(`/agents/quest/${q.id}/${builderThread1}?have=${encodeURIComponent(live1.mark)}`)).json() as any
  need(sameLive.same === true, `Expected {same:true} on unchanged live mark: ${JSON.stringify(sameLive)}`)

  // agent.say to running builder with id (and duplicate id resend does nothing twice!)
  await agentSay.sayToAgent(store.get("quest", q.id)!, builderThread1, "Use port 4100 please", "say-id-1")
  await agentSay.sayToAgent(store.get("quest", q.id)!, builderThread1, "Use port 4100 please", "say-id-1")
  need(builderSawOwnerMsg === "Use port 4100 please" && builderCalls === 2, `agent.say failed or sent twice: calls=${builderCalls} msg=${builderSawOwnerMsg}`)
  const qAfterSay = store.get("quest", q.id)!
  need(qAfterSay.words?.includes("Use port 4100 please") && (qAfterSay.events ?? []).some(e => e.what === "added" && e.why?.includes("4100")),
    "agent.say did not record words and added event on quest.")

  await c.waitUntil("judge started", () => !!judgeThread && store.get("quest", q.id)?.state === "judging" && store.get("quest", q.id)?.judge?.thread === judgeThread, 45_000)
  // Exercise agent.say on running Judge (keepJudge)
  await agentSay.sayToAgent(store.get("quest", q.id)!, judgeThread, "Also check app.txt", "say-judge-1")
  need(judgeSawOwner === "Also check app.txt", `Judge did not receive agent.say: ${judgeSawOwner}`)

  // Verify builder reused the SAME thread -> still ONE agent record for builderThread1!
  const agentsMid = (await (await askRoute(`/agents/quest/${q.id}`)).json() as { agents: any[] }).agents
  need(agentsMid.filter(a => a.thread === builderThread1).length === 1, "Same thread created duplicate agent records!")

  // Check owner message classified as who: "owner" in builder transcript!
  await agentsMod.flushCaptures(10_000)
  const builderAfter = await (await askRoute(`/agents/quest/${q.id}/${builderThread1}`)).json() as any
  need(builderAfter.messages.some((m: any) => m.who === "owner" && m.text === "Use port 4100 please"),
    `Owner message not marked who="owner": ${JSON.stringify(builderAfter.messages.map((m: any) => ({ who: m.who, text: m.text.slice(0, 40) })))}`)

  // Stop the quest while Judge is running -> Judge becomes state: "stopped", and agent.say refuses it!
  c.act(store.get("quest", q.id)!, "stop")
  await c.waitFor(q.id, x => x.state === "stopped", 15_000)
  await agentsMod.flushCaptures(10_000)
  const agentsStopped = (await (await askRoute(`/agents/quest/${q.id}`)).json() as { agents: any[] }).agents
  const judgeRec = agentsStopped.find(a => a.thread === judgeThread)
  need(judgeRec?.state === "stopped", `Expected stopped Judge state, got ${JSON.stringify(judgeRec)}`)

  let refusedMsg = ""
  try { await agentSay.sayToAgent(store.get("quest", q.id)!, judgeThread, "Should fail") } catch (e) { refusedMsg = e instanceof Error ? e.message : String(e) }
  need(refusedMsg === "This agent is not running any more.", `Expected plain refusal on stopped agent, got "${refusedMsg}"`)

  // 2. Failed + lost agents (two separate threads recorded, neither overwrites the other)
  const p2 = c.project({ push: "alone" })
  let leaderTry = 0
  c.agent(byRole({
    leader: () => {
      leaderTry++
      if (leaderTry === 1) return { status: "failed", text: "broken json" }
      return json({ summary: "Done", hard: 1, tasks: [{ n: 1, title: "Scout", brief: "Look", role: "scout", done_means: "report", files: [], after: [] }], tests: ["ok"], ask: true })
    },
  }))
  const q2 = c.post(p2, { title: "Failed then done leader", goal: "Check both leaders recorded" })
  await c.waitFor(q2.id, x => x.state === "asking", 30_000)
  await agentsMod.flushCaptures(10_000)
  const q2Agents = (await (await askRoute(`/agents/quest/${q2.id}`)).json() as { agents: any[] }).agents
  need(q2Agents.length === 2 && q2Agents[0].state === "failed" && q2Agents[1].state === "done",
    `Expected failed then done leader records, got ${JSON.stringify(q2Agents)}`)

  // Lost agent: delete thread file before look sees it
  const p3 = c.project({ push: "alone" })
  let lostThread = ""
  c.agent(byRole({
    leader: t => {
      if (!lostThread) { lostThread = t.thread; return { status: "running", text: "" } }
      return json({ summary: "Recovered", hard: 1, tasks: [{ n: 1, title: "Scout", brief: "Look", role: "scout", done_means: "report", files: [], after: [] }], tests: ["ok"], ask: true })
    },
  }))
  const q3 = c.post(p3, { title: "Lost leader", goal: "Recover when thread disappears" })
  await c.waitUntil("lost leader started", () => !!lostThread && store.get("quest", q3.id)?.leader?.thread === lostThread)
  // Remove thread file and simulate server removal so patient() sees lost
  rmSync(`${t3Home}/threads/${lostThread}.json`, { force: true })
  const lostRun = store.get("quest", q3.id)!.leader!
  agentsMod.noteAgentEnd(q3.id, lostRun.thread, "lost", "The server stopped answering.")
  store.save("quest", { ...store.get("quest", q3.id)!, leader: undefined })
  const q3Agents = (await (await askRoute(`/agents/quest/${q3.id}`)).json() as { agents: any[] }).agents
  const lostRec = q3Agents.find(a => a.thread === lostThread)
  need(lostRec?.state === "lost", `Expected lost agent state, got ${JSON.stringify(lostRec)}`)
  const lostPage = await (await askRoute(`/agents/quest/${q3.id}/${lostThread}`)).json() as any
  need(typeof lostPage.gone === "string" && lostPage.gone.includes("gone"), `Expected gone message for lost thread: ${JSON.stringify(lostPage)}`)

  // 3. Legacy quest (no `agents` stored): synthesizes records and fetches live on open
  const legacyThread = `thr-legacy-${Date.now()}`
  writeFileSync(`${t3Home}/threads/${legacyThread}.json`, JSON.stringify({
    threadId: legacyThread, projectDir: `${root}/ichor/projects/${p.id}`, title: "[Q999][LEADER] Legacy",
    status: "completed", link: "t3://trial/legacy", branch: "ichor/q999-plan-1", updatedAt: new Date().toISOString(), runCount: 1, pendingRequestCount: 0,
    messages: [
      { role: "user", runId: "r:ordinal:1", text: "Legacy prompt" },
      { role: "assistant", runId: "r:ordinal:1", text: "Legacy answer" },
    ],
  }))
  const legacyQ = store.save("quest", {
    id: "q-legacy-trial", n: 999, project: p.id, title: "Legacy quest", goal: "Old quest", state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now() - 5_000,
    leader: { server: "alpha", thread: legacyThread, link: "t3://trial/legacy", model: defaultModels.leader, started: Date.now() - 9_000, ended: Date.now() - 8_000 },
  })
  const legList = await (await askRoute(`/agents/quest/${legacyQ.id}`)).json() as { agents: any[] }
  need(legList.agents.length === 1 && legList.agents[0].thread === legacyThread, `Legacy quest did not synthesize agent: ${JSON.stringify(legList)}`)
  const legPage = await (await askRoute(`/agents/quest/${legacyQ.id}/${legacyThread}`)).json() as any
  need(legPage.total === 2 && legPage.messages[1].text === "Legacy answer", `Legacy quest did not fetch thread on open: ${JSON.stringify(legPage)}`)

  // 4. God turns: two turns on same thread, Message.turn matches started, each turn keeps ONLY its own messages, and > 40 turns drops old transcript files!
  const pGod = c.project({ push: "alone" })
  let godTurnNum = 0
  c.agent(byRole({
    god: () => {
      godTurnNum++
      const noteId = store.all("message").filter(m => m.project === pGod.id && m.note === "open")[0]!.id.slice(-6)
      return json({ reply: `God answer ${godTurnNum}.`, asks: false, notes: [{ id: noteId, became: "answer" }] })
    },
  }))
  god.wish(pGod, { text: "First question to God" })
  await c.waitUntil("god reply 1", () => store.all("message").find(m => m.project === pGod.id && m.from === "god" && m.text.includes("God answer 1")))
  await agentsMod.flushCaptures(10_000)
  god.wish(pGod, { text: "Second question to God" })
  await c.waitUntil("god reply 2", () => store.all("message").find(m => m.project === pGod.id && m.from === "god" && m.text.includes("God answer 2")))
  await agentsMod.flushCaptures(10_000)

  const godReplies = store.all("message").filter(m => m.project === pGod.id && m.from === "god").sort((a, b) => a.at - b.at)
  need(godReplies.length === 2 && typeof godReplies[0]!.turn === "number" && typeof godReplies[1]!.turn === "number" && godReplies[0]!.turn !== godReplies[1]!.turn,
    `God replies missing distinct Message.turn: ${JSON.stringify(godReplies.map(m => ({ text: m.text, turn: m.turn })))}`)
  const godList = await (await askRoute(`/agents/god/${pGod.id}`)).json() as { agents: any[] }
  need(godList.agents.length === 2, `Expected 2 God turns, got ${JSON.stringify(godList)}`)
  const turn1Page = await (await askRoute(`/agents/god/${pGod.id}/${godReplies[0]!.turn}`)).json() as any
  const turn2Page = await (await askRoute(`/agents/god/${pGod.id}/${godReplies[1]!.turn}`)).json() as any
  need(turn1Page.messages.every((m: any) => !JSON.stringify(m).includes("God answer 2")), `Turn 1 leaked Turn 2 messages: ${JSON.stringify(turn1Page.messages)}`)
  need(turn2Page.messages.every((m: any) => !JSON.stringify(m).includes("God answer 1")) && turn2Page.messages.some((m: any) => m.result?.reply === "God answer 2."),
    `Turn 2 did not isolate Turn 2 messages: ${JSON.stringify(turn2Page.messages)}`)

  // Dropping a turn past 40 deletes its transcript file!
  const oldestId = "tr-oldest-drop-test"
  writeFileSync(`${ichorHome}/transcripts/${oldestId}`, Bun.gzipSync(Buffer.from(JSON.stringify({ v: 1, messages: [], size: 0 }))))
  need(existsSync(`${ichorHome}/transcripts/${oldestId}`), "Failed to seed oldest transcript file.")
  const curPGod = store.get("project", pGod.id)!
  const paddedTurns = Array.from({ length: 40 }, (_, i) => ({
    started: 1000 + i, ended: 1001 + i, thread: "thr-old", server: "alpha", model: defaultModels.god, state: "done" as const,
    ...(i === 0 ? { transcript: oldestId, size: 10 } : {}),
  }))
  store.save("project", { ...curPGod, godTurns: paddedTurns })
  // Trigger one more turn so godTurns.length > 40 and oldest (started: 1000) is dropped!
  store.save("project", { ...store.get("project", pGod.id)!, god: { server: "alpha", thread: "thr-new-41", link: "t3://trial/41", model: defaultModels.god, started: Date.now() } })
  await Bun.sleep(50)
  const afterTrim = store.get("project", pGod.id)!
  need((afterTrim.godTurns?.length ?? 0) === 40 && !afterTrim.godTurns?.some(t => t.started === 1000), `Project.godTurns did not trim to 40: ${afterTrim.godTurns?.length}`)
  need(!existsSync(`${ichorHome}/transcripts/${oldestId}`), "Dropped God turn's transcript file was not deleted!")
})
