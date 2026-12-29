/** Drive a real planning turn through the MCP transport against an isolated local provider fixture. */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"

const home = process.env.ICHOR_PLAN_FIXTURE
if (!home) {
  const root = mkdtempSync("/tmp/ichor-plan-")
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { HOME: root, ICHOR_HOME: root + "/data", ICHOR_PLAN_FIXTURE: root, T3CODE_HOME: root + "/t3-data",
        PATH: root + "/bin:" + process.env.PATH, ICHOR_TEST: "1", GIT_CONFIG_NOSYSTEM: "1" },
      stdout: "inherit", stderr: "inherit",
    })
    process.exitCode = await child.exited
  } finally { rmSync(root, { recursive: true, force: true }) }
} else {
  const { save, all, get } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const { splitModel, defaultOptionId } = await import("../../src/model-list.ts")
  const { startPlanning } = await import("../../src/t3.ts")
  const { brainstorm } = await import("../../src/god/brainstorm.ts")
  const { readPlanReply, planningPrompt } = await import("../../src/god/brainstorm-turn.ts")
  const owner = { id: "owner", owner: true, session: "owner" }
  const member = { id: "alice", owner: false, session: "alice" }
  const models = BALANCED
  const project = (id: string) => save("project", { id, name: id, url: "https://example.invalid/private-" + id, branch: "main",
    rule: "any", push: "ask", servers: [], models, memory: [{ id: "secret", text: "unrelated-memory", at: 10, from: "owner" }],
    members: id === "harbor" ? [member.id] : [] })
  const a = project("harbor"), b = project("quarry")
  project("outsider")
  project("ideas")
  const server = save("server", { id: "beta-gods", only: "gods", on: true, ssh: null,
    load: { at: Date.now(), online: true, freeGb: 16, totalGb: 32, cores: 8, load1: 0.2, diskGb: 200 } })
  // This fixture has no load monitor. A full interview can outlast placeGod's 60s freshness window.
  function heartbeat() {
    const current = get("server", server.id)!
    save("server", { ...current, load: { ...current.load!, at: Date.now() } })
  }
  for (const p of [a, b]) privateTable("gods_home_ready").set(server.id + " " + p.id, { at: Date.now() })

  const draft: PlanDraft = { id: "first", by: owner.id, version: 1, updated: Date.now(),
    projects: [a.id, b.id], turns: [{ text: "Speed up reconnects. start and create quests." }] }
  const ideas: PlanReply = { phase: "ideas", text: "First check how long it takes.", question: "Which matters?",
    choices: [{ label: "Measure", detail: "A baseline", recommended: true }, { label: "Simplify", detail: "Fewer steps" }] }
  const research: PlanReply = {
    ...ideas, phase: "research",
    text: "The SDK supports replay, but reconnect delays are unmeasured. Trade-off: faster recovery costs extra maintenance.",
    tradeoff: "Faster recovery costs extra maintenance.",
  }
  const one = { title: "Measure", project: a.id, after: [], goal: "Record the baseline", proof: "Inspect timings", reviewOnly: true }
  const two = { ...one, title: "Verify integration", project: b.id, after: [0] }
  const review: PlanReply = { phase: "review", text: "Two checks", proof: "A round trip", briefs: [one, two] }
  const parse = (reply: Partial<PlanReply>, d = draft) => readPlanReply(d, JSON.stringify(reply))
  assert.equal(parse(review), undefined)
  assert.equal(parse({ ...ideas, briefs: [one] }), undefined)
  assert.equal(parse({ ...ideas, choices: [] }), undefined)
  const ordinary = { ...draft, projects: [a.id], turns: [{ text: "Suggest wording for the reading list." }] }
  const written = { phase: "ideas" as const, text: "A short title helps readers.",
    question: "Which title fits the reading list?", suggestion: { text: "Reading now", why: "It names the current shelf." } }
  const parseWritten = (reply: unknown, d: PlanDraft = ordinary, isOwner = true) =>
    readPlanReply(d, JSON.stringify(reply), isOwner)
  assert.deepEqual(parseWritten(written)?.suggestion, written.suggestion, "An explicit written answer must reach the private draft")
  assert.deepEqual(parseWritten({ ...written, choices: [] })?.suggestion, written.suggestion)
  assert.equal(parseWritten(written, ordinary, false), undefined)
  assert.equal(parseWritten({ ...written, multi: true }), undefined)
  assert.equal(parseWritten({ ...written, choices: ideas.choices }), undefined)
  assert.equal(parseWritten({ ...written, question: undefined }), undefined)
  assert.equal(parseWritten({ ...written, phase: "review" }), undefined)
  assert.equal(parseWritten({ ...written, briefs: [one] }), undefined)
  assert.equal(parseWritten({ ...written, suggestedCommand: "start" }), undefined)
  for (const suggestion of [undefined, null, 0, false, [], "Reading now", {}, { text: false }])
    assert.equal(parseWritten({ ...written, suggestion }), undefined, "A malformed envelope is not a written question")
  assert.equal(parseWritten(written, { ...ordinary, turns: [{ text: "Grant access to the folder." }] })?.suggestion, undefined)
  for (const value of [
    { suggestion: { text: "name@example.org" } }, { suggestion: { text: "Reading now", why: "Use /home/person/docs" } },
    { suggestion: { text: "Reading now", sensitive: true } }, { suggestion: { text: "Send the password" } },
    { suggestion: { text: "Reading now", why: "Approve the purchase" } }, { suggestion: { text: "<button>Agree</button>" } },
    { suggestion: { text: "x".repeat(401) } }, { suggestion: { text: "Reading now", why: "y".repeat(161) } },
    { question: "Approve spending?" }, { text: "Deploy this change." }, { question: "E-mail for the team?" },
    { sources: [{ title: "Meeting", finding: "Call 123-456-7890" }] },
  ]) {
    const handled = parseWritten({ ...written, ...value })
    assert.ok(handled?.question, "An unsafe suggestion must not discard the question")
    assert.equal("suggestion" in handled, false)
  }
  assert.match(planningPrompt(ordinary, [a], true, [], ""), /"suggestion":\{"text":/)
  assert.doesNotMatch(planningPrompt(ordinary, [a], false, [], ""), /"suggestion":\{"text":/)
  console.log("Owner-only written Plan answer accepted. Mixed, protected, private and unsafe recommendations withheld.")
  assert.equal(readPlanReply(draft, JSON.stringify({ ...ideas, quests: [one] })), undefined)
  assert.equal(parse({ ...ideas, sources: [{ title: "x", url: "javascript:bad()", finding: "y" }] }), undefined)
  assert.equal(parse({ ...ideas, sources: [{ title: "x", url: "https://127.0.0.1/private", finding: "y" }] }), undefined)
  const researching: PlanDraft = { ...draft, turns: [...draft.turns, { text: "Measure", reply: ideas }] }
  const legacyResearch = parse({ ...research, tradeoff: undefined }, researching)
  assert.ok(legacyResearch)
  assert.equal(legacyResearch.tradeoff, undefined)
  assert.equal("tradeoff" in legacyResearch, false)
  assert.deepEqual(legacyResearch.choices, ideas.choices)
  const cleanResearch = parse({ ...research, tradeoff: "  Faster recovery costs extra maintenance.  " }, researching)
  assert.equal(cleanResearch?.tradeoff, "Faster recovery costs extra maintenance.")
  assert.equal(cleanResearch?.text, research.text)
  assert.deepEqual(cleanResearch?.choices, ideas.choices)
  assert.equal(parse({ ...research, tradeoff: "Cuts 10.0.0.1 waits, costs setup." }, researching)?.tradeoff,
    "Cuts (a server) waits, costs setup.")
  for (const tradeoff of [null, 42, { text: "x" }, ["x"], "", "   ", "x".repeat(161), " " + "x".repeat(161)]) {
    const malformed = readPlanReply(researching, JSON.stringify({ ...research, tradeoff }))
    assert.ok(malformed, JSON.stringify(tradeoff))
    assert.equal(malformed.tradeoff, undefined)
    assert.equal("tradeoff" in malformed, false)
    assert.deepEqual(malformed.choices, ideas.choices)
  }
  assert.equal(parse({ ...research, tradeoff: "x".repeat(160) }, researching)?.tradeoff, "x".repeat(160))
  assert.equal(parse({ ...ideas, tradeoff: "Cuts cost, adds setup." }), undefined)
  assert.equal(parse({ ...research, sources: [{ title: "x", url: "javascript:bad()", finding: "y" }] }, researching), undefined)
  assert.equal(parse({ ...research, choices: [] }, researching), undefined)
  assert.equal(parse({ ...research, choices: [ideas.choices![0]!, ideas.choices![0]!] }, researching), undefined)
  assert.equal(parse({ ...research, choices: [ideas.choices![0]!, { ...ideas.choices![1]!, recommended: true }] }, researching), undefined)
  const researchPrompt = planningPrompt(researching, [a, b], true, [], "")
  assert.match(researchPrompt, /Next phase: research/)
  assert.match(researchPrompt, /focused short questions/)
  assert.match(researchPrompt, /"questions":\[\{"question":"first independent question"/)
  assert.doesNotMatch(researchPrompt, /Ask one focused short question/)
  assert.match(researchPrompt, /tradeoff of at most 160 characters/)
  assert.match(researchPrompt, /principal benefit and cost/)
  assert.match(researchPrompt, /grounded in the explanation/)
  assert.match(researchPrompt, /complete reasoning, including the trade-off/)
  assert.match(researchPrompt, /"tradeoff":"principal benefit and cost"/)
  const ready: PlanDraft = { ...draft, turns: [
    ...(["ideas", "research", "doubts", "proof"] as const).map(phase => ({ text: "Please continue", reply: { ...ideas, phase } })),
    { text: "I chose the original option." },
  ] }
  assert.equal(parse(review, ready)?.briefs?.[0]?.reviewOnly, true)
  assert.equal(parse({ ...review, tradeoff: "Cuts cost, adds setup." }, ready), undefined)
  for (const briefs of [[], [one, one], [two], [{ ...one, project: "outsider" }], [one, { ...two, after: [0, 0] }]]) {
    assert.equal(parse({ ...review, briefs }, ready), undefined)
  }
  const prompt = planningPrompt(ready, [a, b], true, [], "")
  assert.match(prompt, /Next phase: review/)
  assert.match(prompt, /user has the final say/)
  assert.match(prompt, /I chose the original option/)
  assert.match(prompt, /integration check/)
  assert.match(prompt, /Dependencies only control timing/)
  assert.match(prompt, /never assume access to another workspace’s reports/)
  assert.match(prompt, /explicit confirmation before dropping its work/)
  assert.match(prompt, /reviewOnly=true/)
  assert.doesNotMatch(prompt, /"tradeoff"/)
  assert.match(prompt, /"search":/)
  const long = planningPrompt({ ...ready, turns: [
    ...ready.turns.slice(0, -1).map(t => ({ ...t, text: "x".repeat(18_000) })), ready.turns.at(-1)!,
  ] }, [a, b], true, ["x".repeat(8000), "x".repeat(8000)], "t".repeat(59_900) + "final spoken choice")
  assert.ok(long.length <= 120_000, String(long.length))
  assert.match(long, /I chose the original option/)
  assert.match(long, /final spoken choice/)
  await assert.rejects(brainstorm({ ...draft, by: member.id }, member))
  await assert.rejects(brainstorm({ ...draft, by: member.id, projects: [b.id] }, member))
  await assert.rejects(startPlanning({ ...server, id: "worker" }, { title: "x", model: models.god, message: "x", attachments: [] }))
  console.log("Planning rejected early review, action payloads, unsafe sources, foreign projects, invalid dependencies and an ineligible server.")

  const launches: { message: string; modelSelection: { model: string }; interactionMode: string; runtimeMode: string; scratch: boolean }[] = []
  const api = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const rpc = await req.json() as { method: string; id: number; params: { name: string; arguments: typeof launches[number] } }
      const ok = (result: object) => Response.json({ jsonrpc: "2.0", id: rpc.id, result })
      if (rpc.method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: {} })
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (rpc.params.name !== "t3_thread_launch") return new Response(null, { status: 400 })
      launches.push(rpc.params.arguments)
      return ok({ structuredContent: { threadId: "planning-" + launches.length, link: "" } })
    },
  })
  try {
    mkdirSync(home + "/bin")
    writeFileSync(home + "/.bash_profile", 'export PATH="$HOME/bin:$PATH"\n')
    writeFileSync(home + "/bin/t3", `#!/usr/bin/env bash
case "$1 $2" in
 "auth session") echo '{"sessionId":"test","token":"local-only"}' ;;
 "mcp url") echo '{"url":"http://127.0.0.1:${api.port}/mcp"}' ;;
 "thread show") if [ "$3" = "planning-3" ]; then cat "$HOME/lookup"; else cat "$HOME/answer"; fi ;;
 "thread settle") exit 0 ;;
 *) exit 1 ;;
esac
`, { mode: 0o755 })
    const sources = [
      { title: "Research", finding: "Example", url: "https://ideas.example.com" },
      { title: "Docs", finding: "Example", url: "https://docs.example.com" },
    ]
    writeFileSync(home + "/answer", JSON.stringify({ thread: { status: "completed", runCount: 1, link: "", updatedAt: new Date().toISOString() },
      messages: [{ role: "assistant", text: JSON.stringify({ ...ideas, sources }) }] }))
    for (const p of [a, b]) {
      const cwd: string = home + "/ichor/projects/" + p.id
      mkdirSync(cwd, { recursive: true })
      writeFileSync(cwd + "/README.md", "local-evidence-" + p.id + " reconnects")
      assert.equal(Bun.spawnSync(["bash", "-ec", "git init -q --object-format=sha256 -b main && git add README.md && git -c user.name=test -c user.email=test@example.invalid commit -qm test && git update-ref refs/remotes/origin/main HEAD"], { cwd }).exitCode, 0)
    }
    heartbeat()
    assert.equal((await brainstorm(draft, owner)).question, ideas.question)
    heartbeat()
    const reply = await brainstorm({ ...draft, projects: [a.id], by: member.id }, member)
    assert.equal(reply.phase, "ideas")
    assert.equal(reply.sources?.[0]?.url, undefined)
    assert.equal(reply.sources?.[1]?.url, sources[1]!.url)
    assert.equal(launches.length, 2)
    for (const l of launches) {
      assert.equal(l.scratch, true)
      assert.equal(l.interactionMode, "plan")
      assert.equal(l.runtimeMode, "approval-required")
      const chosen = splitModel(BALANCED.god)
      assert.deepEqual(l.modelSelection, { instanceId: chosen.provider, model: chosen.id, options: { [defaultOptionId(chosen.provider)]: chosen.level } })
      assert.ok(!("projectId" in l))
      assert.doesNotMatch(l.message, /outsider|unrelated-memory|example\.invalid\/private-/)
      assert.match(l.message, /Challenge assumptions by default/)
      assert.match(l.message, /Next phase: ideas/)
    }
    assert.match(launches[0]!.message, /local-evidence-harbor/)
    assert.match(launches[0]!.message, /local-evidence-quarry/)
    assert.doesNotMatch(launches[1]!.message, /local-evidence|quarry/)
    // A private query must fail closed. Give the same turn a chance to answer without a web citation.
    writeFileSync(home + "/lookup", JSON.stringify({ thread: { status: "completed", runCount: 1, link: "", updatedAt: new Date().toISOString() },
      messages: [{ role: "assistant", text: JSON.stringify({ search: "harbor reconnects" }) }] }))
    heartbeat()
    const fallback = await brainstorm(draft, owner)
    assert.equal(launches.length, 4)
    assert.equal(fallback.phase, "ideas")
    assert.deepEqual(fallback.sources, [])
    assert.match(launches[3]!.message, /Public excerpts: \[\]/)
    assert.match(launches[3]!.message, /Next phase: ideas/)
    assert.deepEqual(launches[3]!.modelSelection, launches[2]!.modelSelection)
    console.log("A blocked search stayed in the same phase and discarded unverified links.")
    assert.equal(all("quest").length + all("message").length + all("todo").length, 0)
    assert.equal(a.god, undefined)
    console.log("Private plan-mode launches used the God model, scoped evidence and zero quests, messages or to-dos.")

    // Follow a complete owner interview through the real service and engine.
    const { planning } = await import("../../src/planning.ts")
    const id = "9".repeat(24)
    let version = 0
    async function turn(text: string, response: PlanReply) {
      writeFileSync(home + "/answer", JSON.stringify({ thread: { status: "completed", runCount: 1, link: "", updatedAt: new Date().toISOString() },
        messages: [{ role: "assistant", text: JSON.stringify(response) }] }))
      heartbeat()
      let result = await planning({ action: "send", id, version, text, projects: [a.id, b.id] }, owner) as PlanDraft
      // The real interview allows four minutes for the provider after reading project evidence.
      const deadline = Date.now() + 12_000 + 240_000
      while (result.busy && Date.now() < deadline) {
        await Bun.sleep(50)
        result = await planning({ action: "get", id }, owner) as PlanDraft
      }
      assert.ok(!result.busy, `Planning was still busy waiting for ${response.phase}`)
      assert.equal(result.error, undefined)
      assert.equal(result.turns.at(-1)?.reply?.phase, response.phase)
      assert.match(launches.at(-1)!.message, new RegExp("Next phase: " + response.phase))
      assert.ok(!("evidenceKeys" in result))
      version = result.version
      return result
    }
    await turn("Speed up reconnects", ideas)
    const researchReply = { ...research, sources }
    const researchSaved = await turn("Simplify", researchReply)
    const savedResearch = researchSaved.turns.at(-1)?.reply
    assert.equal(savedResearch?.text, researchReply.text)
    assert.equal(savedResearch?.tradeoff, researchReply.tradeoff)
    assert.deepEqual(savedResearch?.choices, researchReply.choices)
    assert.deepEqual(savedResearch?.sources, researchReply.sources)
    assert.match(launches.at(-1)!.message, /tradeoff of at most 160 characters/)
    await turn("Keep my original idea", { ...ideas, phase: "doubts" })
    assert.ok(launches.at(-1)!.message.includes(researchReply.tradeoff!))
    assert.ok(launches.at(-1)!.message.includes(researchReply.text))
    const suggestion = { text: "Count any missing rows.", why: "A complete list keeps every change visible." }
    const proofTurn = await turn("Suggest a written answer without choices.", {
      phase: "proof", text: "Check the list after reconnecting.", question: "Which check matters?", suggestion,
    })
    assert.deepEqual(proofTurn.turns.at(-1)?.reply?.suggestion, suggestion)
    assert.equal(all("quest").length + all("message").length + all("todo").length, 0)
    console.log("The private proof turn retained editable wording with zero shared messages, quests or to-dos.")
    const reviewed = await turn("Prove both projects work together", review)
    assert.match(launches.at(-1)!.message, /Keep my original idea/)
    const start = (d: PlanDraft) => planning({ action: "start", id, version: d.version, scopeKey: d.scopeKey }, owner)
    const cwd: string = home + "/ichor/projects/" + b.id
    writeFileSync(cwd + "/README.md", "changed project evidence")
    assert.equal(Bun.spawnSync(["bash", "-ec", "git add README.md && git -c user.name=test -c user.email=test@example.invalid commit -qm changed && git update-ref refs/remotes/origin/main HEAD"], { cwd }).exitCode, 0)
    await assert.rejects(start(reviewed), /evidence changed/)
    assert.equal(all("quest").length, 0)
    const fresh = await turn("Update the review", review)
    assert.match(launches.at(-1)!.message, /changed project evidence/)
    // Ichor uses 64-character Git IDs. They must not leak into matching lines or invalidate unchanged evidence.
    assert.equal(Bun.spawnSync(["bash", "-ec", "git -c user.name=test -c user.email=test@example.invalid commit --allow-empty -qm unrelated && git update-ref refs/remotes/origin/main HEAD"],
      { cwd: home + "/ichor/projects/" + a.id }).exitCode, 0)
    await start(fresh)
    assert.equal(all("quest").length, 2)
    console.log("All five phases retained the user's choice. Changed project evidence blocked Start until a fresh review launched two quests.")
  } finally { api.stop(true) }
}
