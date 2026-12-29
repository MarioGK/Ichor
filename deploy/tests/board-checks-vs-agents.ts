/**
 * Targeted regression checks for distinguishing active host checks from LLM agents
 * on the Quests board and labeling pre-Angel compile/test checks accurately.
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Leader, Project, Quest, Task, User } from "../../src/types.ts"
import { computeBoardTelemetry, QuestsView } from "../../src/web/game/board.tsx"
import { questGlance } from "../../src/web/game/glance.ts"

const NOW = Date.parse("2026-07-01T12:00:00Z")
const M = 60_000

const project: Project = {
  id: "harbor",
  name: "Harbor",
  url: "https://example.invalid/harbor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://harbor.example.invalid/health",
  models: {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  },
  fallback: "ask",
}

const owner: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 1000 * M }
const leader: Leader = {
  id: "lead-sable",
  project: project.id,
  name: "Sable",
  field: "Core",
  avatar: 1,
  xp: 200,
  level: 3,
  delivered: 5,
  memory: [],
  skills: [],
  at: NOW - 500 * M,
}

function compilingQuest(n: number, round = 1): Quest {
  return {
    id: `q-compile-${n}`,
    n,
    project: project.id,
    title: `Compile check quest ${n}`,
    goal: `Verify compile check ${n}.`,
    state: "judging",
    hero: leader.id,
    round,
    at: NOW - 20 * M,
    events: [
      { at: NOW - 20 * M, what: "posted" },
      { at: NOW - 15 * M, what: "planned" },
      { at: NOW - 4 * M, what: "step", step: "test", server: "north" },
    ],
  }
}

// 1. Seven quests actively compiling/testing with 0 LLM agents must not report bare "0 agents".
{
  const seven = [101, 102, 103, 104, 105, 106, 107].map((n, i) => compilingQuest(n, i === 1 ? 4 : 1))
  const telem = computeBoardTelemetry({
    quests: seven,
    tasksByQuest: new Map(),
    project,
    notes: [],
    agents: [],
    runningQuests: seven,
    now: NOW,
  })
  const agentsItem = telem.items.find(i => i.key === "agents")
  assert.ok(agentsItem, "agents telemetry item must exist")
  assert.equal(telem.activeAgents, 0, "LLM agent count stays 0")
  assert.equal(agentsItem.text, "7 checks · 0 agents", "must distinguish 7 active checks from 0 agents")
  assert.equal((telem as { activeChecks?: number }).activeChecks, 7, "must count 7 active host checks")
  assert.equal(agentsItem.tone, "run", "active host checks must use active tone")
  assert.match(agentsItem.tip, /7 quests compiling and testing/i, "tooltip must explain host checks")

  const html = renderToStaticMarkup(createElement(QuestsView, {
    project,
    quests: seven,
    allQuests: seven,
    tasks: [],
    leaders: [leader],
    servers: [],
    notes: [],
    suggestions: [],
    users: [owner],
    me: owner,
    chosen: "",
    guest: false,
    connected: true,
    now: NOW,
    tell: () => true,
  }))
  assert.ok(html.includes("7 checks · 0 agents"), "rendered board header must show 7 checks · 0 agents")
  assert.ok(!html.includes(">0 agents<"), "rendered board header must not contradict Running 7 with bare 0 agents")
}

// 2. Mixed state: active LLM agents alongside active host checks shows both concisely.
{
  const compileQ = compilingQuest(110)
  const buildQ: Quest = {
    id: "q-build-111",
    n: 111,
    project: project.id,
    title: "Builder active quest",
    goal: "Build feature.",
    state: "working",
    hero: leader.id,
    round: 1,
    at: NOW - 10 * M,
    events: [{ at: NOW - 10 * M, what: "posted" }, { at: NOW - 8 * M, what: "planned" }],
  }
  const buildTask: Task = {
    id: "t-build-111-1",
    quest: buildQ.id,
    n: 1,
    title: "Implement handler",
    brief: "Implement handler.",
    role: "builder",
    after: [],
    state: "running",
    tries: 1,
    run: { server: "north", thread: "th-111", link: "", model: "atelier/spark:medium", started: NOW - 5 * M },
  }
  const telem = computeBoardTelemetry({
    quests: [compileQ, buildQ],
    tasksByQuest: new Map([[buildQ.id, [buildTask]]]),
    project,
    notes: [],
    now: NOW,
  })
  const agentsItem = telem.items.find(i => i.key === "agents")
  assert.equal(telem.activeAgents, 1)
  assert.equal((telem as { activeChecks?: number }).activeChecks, 1)
  assert.equal(agentsItem?.text, "1 agent · 1 check")
  assert.equal(agentsItem?.tone, "run")
}

// 3. Running non-agent host step (going live) without checks or agents is distinguished from idle.
{
  const goingQ: Quest = {
    id: "q-going-112",
    n: 112,
    project: project.id,
    title: "Updating live service",
    goal: "Wait for live update.",
    state: "going",
    hero: leader.id,
    round: 1,
    at: NOW - 15 * M,
    pushed: NOW - 2 * M,
    events: [{ at: NOW - 15 * M, what: "posted" }, { at: NOW - 2 * M, what: "pushing" }],
  }
  const telem = computeBoardTelemetry({
    quests: [goingQ],
    tasksByQuest: new Map(),
    project,
    notes: [],
    now: NOW,
  })
  const agentsItem = telem.items.find(i => i.key === "agents")
  assert.equal(telem.activeAgents, 0)
  assert.equal((telem as { activeChecks?: number }).activeChecks, 0)
  assert.equal((telem as { activeHostSteps?: number }).activeHostSteps, 1)
  assert.equal(agentsItem?.text, "1 in Ichor · 0 agents")
  assert.equal(agentsItem?.tone, "run")
}

// 4. Truly idle board still reports calm "0 agents".
{
  const doneQ: Quest = {
    id: "q-done-113",
    n: 113,
    project: project.id,
    title: "Finished quest",
    goal: "Done.",
    state: "delivered",
    round: 1,
    at: NOW - 60 * M,
    ended: NOW - 30 * M,
  }
  const telem = computeBoardTelemetry({
    quests: [doneQ],
    tasksByQuest: new Map(),
    project,
    notes: [],
    now: NOW,
  })
  const agentsItem = telem.items.find(i => i.key === "agents")
  assert.equal(agentsItem?.text, "0 agents")
  assert.equal(agentsItem?.tone, "calm")
}

// 5. Compiling/testing before Angel starts labels stage as Checking, not Angel; active Angel stays Angel.
{
  const preAngel = compilingQuest(120, 1)
  const preAngelR4 = compilingQuest(121, 4)
  const activeAngel: Quest = {
    ...preAngelR4,
    id: "q-angel-122",
    n: 122,
    judge: { server: "north", thread: "th-angel", link: "", model: "atelier/quill:high", started: NOW - 2 * M },
    events: [...preAngelR4.events!, { at: NOW - 2 * M, what: "judge", n: 4, server: "north" }],
  }
  const g1 = questGlance(preAngel, { tasks: [], project, leaders: [leader], now: NOW })
  const g4 = questGlance(preAngelR4, { tasks: [], project, leaders: [leader], now: NOW })
  const gAngel = questGlance(activeAngel, { tasks: [], project, leaders: [leader], now: NOW })

  assert.equal(g1.state, "Checking", "pre-Angel compile/test must show Checking")
  assert.equal(g4.state, "Checking, round 4", "pre-Angel compile/test in round 4 must show Checking, round 4")
  assert.equal(gAngel.state, "Angel, round 4", "active Angel review must remain Angel, round 4")
}

console.log("Board active checks vs agents regression checks passed.")
