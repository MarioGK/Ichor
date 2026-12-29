/** Isolated, fabricated snapshots. Never touch a database, model, network or user account. */
import assert from "node:assert/strict"
import { modelBenchmark, modelBenchmarkInput } from "../model-benchmark.ts"

const now = 1_000_000, privateText = "DO-NOT-COPY-PRIVATE-DATA"
const model = "codex/gpt-6.3-astra:high"
const agent = (n: number, overrides: Record<string, unknown> = {}) => ({
  thread: privateText + n, n, started: 100, ended: 100 + n * 1000, state: "done", role: "builder",
  server: privateText, model, why: privateText, branch: privateText, transcript: privateText, ...overrides,
})
const snapshot = (agents: unknown[], events: unknown[] = [], quest = {}) => ({
  projects: [{ id: privateText, name: privateText }],
  quests: [{ id: privateText + "quest", project: privateText, title: privateText, goal: privateText, agents, events, ...quest }],
})
const input = (agents: unknown[], events: unknown[] = [], quest = {}) => modelBenchmarkInput(snapshot(agents, events, quest), undefined, now)
const clean = (obj: unknown) => assert.ok(!JSON.stringify(obj).includes(privateText), "a private field escaped")

const completed = Array.from({ length: 20 }, (_, i) => agent(i + 1))
const results = modelBenchmark(input(completed))
assert.deepEqual(results.all, {
  attempts: 20, done: 20, failed: 0, lost: 0, running: 0, stopped: 0, unknown: 0, missingModel: 0,
  retries: 0, limitFailures: 0, resolved: 20, completionPct: 100, timedDone: 20, missingDoneTime: 0, p50Ms: 10500, p95Ms: 19000,
})
assert.equal(modelBenchmark(input(completed.slice(0, 2))).all.p50Ms, null)
assert.equal(modelBenchmark(input(completed.slice(0, 3))).all.p50Ms, 2000)
assert.equal(modelBenchmark(input(completed.slice(0, 9))).all.completionPct, null)
assert.equal(modelBenchmark(input(completed.slice(0, 10))).all.completionPct, 100)
assert.equal(modelBenchmark(input(completed.slice(0, 19))).all.p95Ms, null)
const mixed = modelBenchmark(input([...completed, ...["failed", "lost", "stopped", "running", privateText].map((state, i) => agent(21 + i, { state })),
  ...[undefined, 100, 99, now + 1].map((ended, i) => agent(26 + i, { ended, model: null }))]))
assert.deepEqual(mixed.all, { ...results.all, attempts: 29, done: 24, resolved: 26, completionPct: 92.31,
  missingDoneTime: 4, missingModel: 4, failed: 1, lost: 1, running: 1, stopped: 1, unknown: 1 })
assert.equal(mixed.models.find(r => r.model === null)?.timedDone, 0)
clean(mixed)
console.log("Timing and outcome fixtures passed", JSON.stringify(mixed.all))

const quota = {
  at: now - 60_000, accounts: [{ key: privateText }], models: [
    { id: "codex", now: { left: 0 }, week: { left: 71 }, name: privateText },
    { id: "claude", now: { left: 101 }, week: { left: -1 } },
    { id: privateText, now: { left: 2 } }, { id: "xai", now: { left: 20 } }, { id: "xai", now: { left: 90 } },
  ],
}
const safeQuota = (at?: number) => modelBenchmarkInput(snapshot([]), { ...quota, at }, now).quota
assert.deepEqual(safeQuota(quota.at), { ageMs: 60_000, providers: [
  { provider: "claude", now: null, week: null }, { provider: "codex", now: 0, week: 71 },
] })
assert.deepEqual(safeQuota(quota.at - 1), { ageMs: 60_001, providers: [] })
for (const at of [now + 1, undefined, NaN, 0]) assert.deepEqual(safeQuota(at), { ageMs: null, providers: [] })
console.log("Quota fixtures passed, including fresh zero, stale, future, invalid and duplicate readings")

const labels = [model, "claudeAgent/claude-opus-5-6:max", "antigravity/gemini-4-neon:medium", "antigravity/gemini-helium",
  "opencode/cliproxy/opencode-go/deepseek-v4.1-flash", "opencode/zai-coding-plan/glm-5.3-flash:low"]
const raw = snapshot([...labels, privateText, model + privateText, privateText, ""].map((model, i) => agent(i + 1, { model })), [], { small: true })
const safe = modelBenchmarkInput({
  projects: [
    { ...raw.projects[0], godTurns: [agent(1), agent(2, { room: privateText }), agent(3, { room: "" })] },
    { id: "archived", archived: 2 }, { id: "two" },
  ],
  quests: [...raw.quests, ...raw.quests, { id: "old", project: "archived", agents: [agent(1)] },
    { id: "new", project: "two", reviewOnly: true, agents: [agent(2, { role: "judge" })] },
    { id: "small", project: "two", small: true, agents: [agent(1)] }],
}, quota, now)
clean(safe)
assert.deepEqual(safe.samples.map(s => s.model), [model, ...labels, "other-1", "other-2", "other-1", null, model, model])
assert.deepEqual([safe.coverage.workspaces, safe.coverage.quests], [2, 3])
const report = modelBenchmark({ ...safe, text: privateText, coverage: { ...safe.coverage, privateText },
  samples: safe.samples.map(a => ({ ...a, privateText })),
  quota: { ...safe.quota, accounts: [privateText], providers: safe.quota.providers.map(p => ({ ...p, privateText })) } })
clean(report)
assert.equal(report.cohorts.find(c => c.role === "Angel")?.work, "review")
assert.equal(report.cohorts.find(c => c.role === "god")?.attempts, 1)
assert.equal(report.cohorts.find(c => c.model === model && c.role === "builder")?.attempts, 2)
assert.equal(report.workspaces.filter(c => c.model === model && c.role === "builder" && c.work === "small").length, 2)
console.log("Privacy fixtures passed across active workspaces, public routes, custom aliases and private rooms")

const limit = { what: "again", at: 150, n: 1, cause: "limit", server: privateText, model }
const next = agent(1, { started: 2000, ended: 3000 })
const retries = input([next, agent(1), agent(1), agent(2), agent(2, { ended: 1234 }), agent(3, { thread: "" }),
  agent(4, { started: 0 }), agent(5, { state: "running" })], [limit, { ...limit, n: 5 }, { what: "waits", cause: "limit" }])
assert.deepEqual([retries.coverage.duplicateRecords, retries.coverage.conflictingRecords, retries.coverage.missingIdentity,
  retries.coverage.limitWaits], [1, 1, 2, 1])
const retryStats = modelBenchmark(retries).all
assert.deepEqual([retryStats.attempts, retryStats.retries, retryStats.limitFailures, retryStats.failed], [3, 1, 1, 1])
for (const mismatch of [{ at: 99 }, { at: 1101 }, { n: 2 }, { server: "another" }, { model: "another" }, { who: "check" }]) {
  assert.equal(modelBenchmark(input([agent(1)], [{ ...limit, ...mismatch }])).all.done, 1)
}
const large = input([agent(1), next], [limit, { what: "large", at: 1500 }], { large: { at: 1500 } })
assert.deepEqual(large.samples.map(s => [s.retry, s.work]), [[false, "small"], [false, "standard"]])
const angel = (round: number, state: string, started: number) =>
  agent(1, { role: "judge", n: undefined, round, started, ended: started + 10, state })
const rounds = input([angel(1, "lost", 100), angel(1, "failed", 200), angel(2, "done", 300)])
assert.deepEqual(rounds.samples.map(a => a.retry), [false, true, false])
const begun = { what: "begun", n: 1, at: 100, model }
const resumed = input([agent(1)], [begun, limit, { ...begun, at: 300 }])
assert.deepEqual([resumed.coverage.excessTaskStarts, resumed.samples[0]?.state, resumed.samples[0]?.ms], [1, "unknown", null])
console.log("Retry fixtures passed for reused threads, task resets, Angel rounds, mismatched failure events and ambiguous history")

const capped = modelBenchmarkInput({ projects: [{ id: "p", godTurns: Array.from({ length: 40 }, (_, i) => agent(i + 1)) }],
  quests: [{ id: "1", project: "p", agents: Array.from({ length: 120 }, (_, i) => agent(i + 1)), events: Array(400).fill({ what: "step" }) },
    { id: "2", project: "p" }] }, undefined, now).coverage
assert.deepEqual([capped.cappedAgentHistories, capped.cappedEvents, capped.cappedGodHistories, capped.noAgentHistory], [1, 1, 1, 1])
assert.equal(modelBenchmark(input([])).all.attempts, 0)
assert.throws(() => modelBenchmarkInput({}))

const cli = (body: string, args = ["deploy/model-benchmark.ts", "--stdin"]) =>
  Bun.spawnSync([process.execPath, ...args], { stdin: Buffer.from(body), cwd: import.meta.dir + "/../..", timeout: 5000 })
const script = await Bun.file(import.meta.dir + "/../model-benchmark.ts").text()
const sample = snapshot(completed)
const fromStdin = cli("const s = " + JSON.stringify(sample) + "\n" + script + "\nconsole.log(JSON.stringify(modelBenchmarkInput(s)))", ["-"])
assert.equal(fromStdin.exitCode, 0, fromStdin.stderr.toString())
clean(fromStdin.stdout.toString())
const result = cli(fromStdin.stdout.toString())
assert.equal(result.exitCode, 0, result.stderr.toString())
assert.deepEqual(JSON.parse(result.stdout.toString()), results)
for (const bad of [privateText, JSON.stringify(sample), JSON.stringify({ ...safe, samples: [{ ...safe.samples[0], model: privateText }] }),
  JSON.stringify({ ...safe, samples: [{ ...safe.samples[0], role: privateText }] }),
  JSON.stringify({ ...safe, quota: { ...safe.quota, ageMs: 60_001 } })]) {
  const result = cli(bad)
  assert.equal(result.exitCode, 1)
  assert.equal(result.stdout.length, 0)
  assert.match(result.stderr.toString(), /^Invalid sanitized model benchmark input\./)
  clean(result.stderr.toString())
}
console.log("Coverage and stdin fixtures passed, including anonymous extraction, malformed data and constant errors")
