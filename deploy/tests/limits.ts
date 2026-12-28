/** A model that has nothing left: Ichor reads when it is back, goes on with another one, and never lets all work stand still. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-limits-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
const { clearLimits, limited, LIMIT, limitHit, pick, recordModelFailure, resetAt, spent } = await import("../../src/models.ts")

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const MIN = 60_000, now = Date.now()

// 1. The end of the limit, in the words of the models.
const cases: [string, number | undefined][] = [
  ["⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 14s.", 14_000],
  ["Individual quota reached. Resets in 43m44s", 43 * MIN + 44_000],
  ["Usage limit reached. Resets in 2 hours and 5 minutes.", 125 * MIN],
  ["Quota exceeded, resets in 4d 3h", (4 * 24 + 3) * 60 * MIN],
  ["429 Too many requests. Please try again in 1.5 minutes", 90_000],
  ["rate limit: retry after 30 seconds", 30_000],
  [`Claude AI usage limit reached|${Math.floor(now / 1000) + 600}`, 600_000],
  [`Limit reached. It resets at ${new Date(now + 20 * MIN).toISOString()}.`, 20 * MIN],
  ["You have reached your quota for this period.", undefined],
  ["overloaded", undefined],
  ["It resets in a while", undefined],
]
for (const [said, ms] of cases) {
  const at = resetAt(said, now)
  need(ms === undefined ? at === undefined : at !== undefined && Math.abs(at - now - ms) <= 1_000, `"${said}": expected ${ms}, got ${at === undefined ? at : at - now}`)
}
need(resetAt(`limit reached|${Math.floor(now / 1000) - 600}`, now) === undefined, "An end in the past must not count")

// 2. The real end counts, also when a guess stood there before. Without a word: 5 minutes, and longer only when it is hit again.
const neon = "antigravity/neon", left = (m: string) => (limited.get(m) ?? 0) - Date.now()
spent(neon)
need(left(neon) > 4 * MIN && left(neon) <= 5 * MIN, `First guess must be 5 minutes, got ${left(neon)}`)
spent(neon); spent(neon)
need(left(neon) <= 5 * MIN, "Several agents that meet the same limit are one hit")
spent(neon, "Resets in 14s.")
need(left(neon) > 14_000 && left(neon) <= 30_000, `What the model says must win over the guess, got ${left(neon)}`)
spent(neon, "Resets in 40m")
need(left(neon) > 39 * MIN && left(neon) < 41 * MIN, "A later end must count too")
clearLimits()
for (const want of [5, 10, 20, 30, 30]) {
  spent(neon)
  need(Math.abs(left(neon) - want * MIN) < 5_000, `Guesses must grow to ${want} minutes, got ${left(neon) / MIN}`)
  limited.set(neon, Date.now() - 1)
}
clearLimits()

// 3. "Go on with another model" does so, and the work stands still only when really nothing is left.
const p = { id: "p", name: "Lantern", url: "", branch: "main", rule: "any", servers: [], push: "ask", fallback: "auto", models: { god: "claude/opus:medium", leader: "claude/opus:high", party: neon, judge: "claude/opus:high", helper: "claude/haiku:low" } } as unknown as Project
const model = (x: ReturnType<typeof pick>) => ("model" in x ? x.model : `waits: ${x.wait}`)
need(model(pick(p, "party")) === neon, "The chosen model comes first")
spent(neon, "Resets in 10m")
need(model(pick(p, "party")) === "claude/opus:high", `Without any allowed model it borrows one of the workspace, got ${model(pick(p, "party"))}`)
const chosen = { ...p, allowed: { party: ["claude/sonnet:medium"] } } as Project
need(model(pick(chosen, "party")) === "claude/sonnet:medium", "What the owner allowed comes before anything borrowed")
spent("claude/sonnet:medium", "Resets in 10m")
need(model(pick(chosen, "party")).startsWith("waits"), "Where the owner named the models, only those are used")
need(model(pick({ ...p, fallback: "ask" } as Project, "party")).startsWith("waits"), "With Ask me nothing is borrowed")
for (const m of ["claude/opus:high", "claude/opus:medium"]) spent(m, "Resets in 10m")
need(model(pick(p, "party")).startsWith("waits"), "When everything is used up it waits")
clearLimits()
need(model(pick(p, "party")) === neon, "When the limit is over the chosen model is back")

// 4. What T3 Code really answered on 25 December counts as a limit.
const gravity = { state: "failed" as const, text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 14s.\n", why: "You have reached your Antigravity quota for this period.", link: "" }
need(limitHit(gravity), "The words of Antigravity must count as a limit")

// A failed turn retains the last assistant message, which may describe an unrelated deadline.
const clock = Date.now
try {
  Date.now = () => now
  function checkReset(model: string, look: Parameters<typeof recordModelFailure>[1], expected: number) {
    clearLimits()
    need(recordModelFailure(model, look)?.cause === "limit", "Expected a genuine provider limit")
    need(left(model) === expected, `Expected a ${expected} ms quota wait, got ${left(model)} ms for ${look.text}`)
  }
  const codex = "codex/gpt-6.3-astra"
  const failure = { state: "failed" as const, link: "", diagnostic: "OpenAI: HTTP 429", text: "The dry-run job will retry in 4 days." }
  checkReset(codex, failure, 5 * MIN)
  checkReset(codex, { ...failure, diagnostic: `OpenAI: HTTP 429. Resets at ${new Date(now + 10 * MIN).toISOString()}` }, 10 * MIN + 15_000)
  checkReset(codex, { state: "done", link: "", text: "You hit your usage limit. Resets in 10m." }, 10 * MIN + 15_000)
  checkReset(neon, gravity, 29_000)
  checkReset(neon, { ...gravity, diagnostic: gravity.why + " Resets in 1m." }, MIN + 15_000)
  checkReset(neon, { ...gravity, text: gravity.text + "The deployment retries tomorrow." }, 5 * MIN)
} finally {
  Date.now = clock
  clearLimits()
}

const failed = { state: "failed" as const, text: "HTTP 429 regression test", link: "" }
need(!limitHit(failed), "A missing error must not turn assistant text into a provider limit.")
need(!limitHit({ ...failed, why: 'The agent ended with "failed".' }), "A generic failure is not a provider limit.")
need(!limitHit({ ...failed, lost: true, why: "HTTP 429" }), "A lost server is not a provider limit.")
need(limitHit({ ...failed, why: "OpenAI rate limit exceeded (429)" }), "A provider error must count.")

// Launch and retry use LIMIT directly. A failed thread carries the error as JSON.
for (const why of [
  "git fetch failed: remote: API rate limit exceeded for GitHub",
  "HTTP 429 Too Many Requests from registry.npmjs.org",
  "HTTP 429 Too Many Requests", "Rate limit exceeded (429)", "usage limit reached (429)",
  "EFBIG: file size limit exceeded while writing build.log",
  "Disk quota exceeded", "Disk usage limit exceeded", "Process limit reached", "Cannot open build-429.log",
  "Syntax error at index.ts:429:1", "exit code 429", "HTTP 429 regression test failed",
]) {
  for (const error of [why, JSON.stringify({ message: why }), JSON.stringify({ provider: "github", code: 429, message: why })]) {
    need(!LIMIT.test(`The server alpha started nothing: ${error}`), `Unrelated launch error: ${error}`)
    need(!LIMIT.test(`The server alpha did not take the message: ${error}`), `Unrelated retry error: ${error}`)
    need(!limitHit({ ...failed, why: error }), `Unrelated turn error: ${error}`)
  }
}
for (const why of [
  "Claude API rate limit reached. Try again later.", "You hit your usage limit", "OpenAI: HTTP 429 Too Many Requests",
  JSON.stringify({ providerInstanceId: "codex", code: "usage_limit_reached" }),
  JSON.stringify({ provider: "anthropic", type: "rate_limit_error" }),
  JSON.stringify({ provider: "openai", code: "insufficient_quota" }),
  JSON.stringify("DeepSeek usage limit reached (429)"),
]) {
  need(LIMIT.test(`The server alpha started nothing: ${why}`) && LIMIT.test(`The server alpha did not take the message: ${why}`)
    && limitHit({ ...failed, why }), `Missed provider limit: ${why}`)
}

const astra = "codex/gpt-6.3-astra:medium"
for (const why of [
  "Claude API rate limit reached.",
  JSON.stringify({ provider: "anthropic", type: "rate_limit_error" }),
  JSON.stringify({ providerInstanceId: "codex", provider: "anthropic", code: 429 }),
  "You have reached your Antigravity quota for this period.",
]) {
  need(!LIMIT.test(`The server alpha started nothing: ${why}`, astra), `Wrong launch provider: ${why}`)
  need(!LIMIT.test(`The server alpha did not take the message: ${why}`, astra), `Wrong retry provider: ${why}`)
  need(!limitHit({ ...failed, why }, astra), `Wrong turn provider: ${why}`)
}
need(LIMIT.test("OpenAI: HTTP 429 Too Many Requests", astra), "Codex runs may report OpenAI limits")
need(LIMIT.test("Claude API rate limit reached.", "claudeAgent/claude-opus-5-6"), "Claude Agent may report Claude limits")

// 5. Pictures: a task that needs one as proof can always give it, however many the quest has already.
const { angelRoom, MOST_SHOTS, taskRoom } = await import("../../src/proof.ts")
const shots: { by: string; n?: number }[] = []
const kept: number[] = []
for (let n = 1; n <= 12; n++) { const room = taskRoom(shots, n); kept.push(room); for (let i = 0; i < room; i++) shots.push({ by: "builder", n }) }
need(kept.join() === "3,2,1,1,1,1,1,1,1,1,1,1", `Every task must have room for a picture, got ${kept.join()}`)
need(taskRoom(shots, 1) === 0, "A task that has its pictures gets no more")
need(angelRoom(shots) === 3 && angelRoom([]) === 8, "The Angel always has room for 3 pictures")
need(taskRoom(Array.from({ length: MOST_SHOTS }, () => ({ by: "judge" })), 1) === 0, "There must be an end")

rmSync(home, { recursive: true, force: true })
console.log("All limit checks passed (real end read, guesses grow from 5 to 30 min, another model takes over, nothing borrowed against the owner's choice).")
process.exit(0)
