/**
 * Fast isolated regression for Quest 14's historical replay verdict check in
 * `deploy/proof-trial-helpers-replay.ts`, with zero dependency on historical Git objects:
 * - verifies `deploy/proof-trial-helpers-replay.ts` is importable without starting the replay
 * - accepts the exact redirected tool-question FAIL line with before exit 1 and passing candidate
 * - rejects different behavioral failures, wrong scenarios, extra trailing text, missing imports,
 *   timeouts, infrastructure errors, empty/header-only output, source-only assertion excerpts,
 *   non-1 old exit codes, and unsuccessful candidate runs
 * - verifies the historical replay uses this same verdict check and retains both simulated scenarios.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { RedirectReplayVerdictInput } from "../proof-trial-helpers-replay.ts"

function fail(why: string): never {
  console.error(`FAIL proof-trial-helpers-replay: ${why}`)
  process.exit(1)
}

function need(ok: unknown, why: string): asserts ok {
  if (!ok) fail(why)
}

const replayPath = join(import.meta.dir, "..", "proof-trial-helpers-replay.ts")
if (!existsSync(replayPath)) {
  fail("deploy/proof-trial-helpers-replay.ts is absent on this checkout.")
}

const replaySrc = readFileSync(replayPath, "utf8")
if (!/\bif\s*\(\s*import\.meta\.main\s*\)/.test(replaySrc)) {
  fail("deploy/proof-trial-helpers-replay.ts must guard replay execution with import.meta.main so the verdict check is importable.")
}

const replayUrl = pathToFileURL(replayPath).href
const replayMod = (await import(replayUrl)) as Partial<typeof import("../proof-trial-helpers-replay.ts")>

const verdictExport = replayMod.checkRedirectReplayVerdict
const REDIRECT_SCENARIO = replayMod.REDIRECT_SCENARIO
const REDIRECT_ASSERTION = replayMod.REDIRECT_ASSERTION
const REDIRECT_FAIL_LINE = replayMod.REDIRECT_FAIL_LINE

if (typeof verdictExport !== "function") fail("checkRedirectReplayVerdict export is missing.")
const checkRedirectReplayVerdict = verdictExport
if (typeof REDIRECT_SCENARIO !== "string") fail("REDIRECT_SCENARIO export is missing.")
if (typeof REDIRECT_ASSERTION !== "string") fail("REDIRECT_ASSERTION export is missing.")
if (typeof REDIRECT_FAIL_LINE !== "string") fail("REDIRECT_FAIL_LINE export is missing.")

need(
  REDIRECT_SCENARIO === "agent question: tool question redirected to text, asked twice, and two questions at once",
  `unexpected REDIRECT_SCENARIO: ${REDIRECT_SCENARIO}`,
)
need(
  REDIRECT_ASSERTION === "Engine must send the tool-redirect text once.",
  `unexpected REDIRECT_ASSERTION: ${REDIRECT_ASSERTION}`,
)
need(
  REDIRECT_FAIL_LINE === `FAIL ${REDIRECT_SCENARIO}: ${REDIRECT_ASSERTION}`,
  `unexpected REDIRECT_FAIL_LINE: ${REDIRECT_FAIL_LINE}`,
)

// --- 1. Prove importing the replay module in a fresh process does not start the historical replay ---
{
  const tmp = mkdtempSync("/tmp/ichor-replay-import-")
  try {
    const script = [
      `const m = await import(${JSON.stringify(replayUrl)})`,
      `const v = m.checkRedirectReplayVerdict({`,
      `  state: "ok",`,
      `  before: { code: 1, last: m.REDIRECT_FAIL_LINE },`,
      `  beforeOutput: m.REDIRECT_FAIL_LINE,`,
      `  now: { code: 0 },`,
      `})`,
      `console.log(JSON.stringify(v))`,
    ].join("\n")
    const r = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: tmp,
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: `${tmp}/ichor`,
        T3CODE_HOME: `${tmp}/t3`,
        ICHOR_TEST: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const out = new TextDecoder().decode(r.stdout).trim()
    const err = new TextDecoder().decode(r.stderr).trim()
    need(r.exitCode === 0, `subprocess import failed (exit ${r.exitCode}): ${err || out}`)
    need(err === "", `importing replay module must write nothing to stderr, got: ${err}`)
    need(!out.includes("Incomplete manifest") && !out.includes("Historical"), `importing replay module must not start the historical replay, got: ${out}`)
    const parsed = JSON.parse(out) as { ok?: boolean; matchedFailLine?: string }
    need(parsed.ok === true && parsed.matchedFailLine === REDIRECT_FAIL_LINE, `unexpected subprocess verdict: ${out}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const mkValid = (over: Partial<RedirectReplayVerdictInput> = {}): RedirectReplayVerdictInput => ({
  state: "ok",
  before: { code: 1, last: REDIRECT_FAIL_LINE },
  beforeOutput: [
    "$ ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts 'tool question redirected to text'",
    "exit 1 · 18.4s · local · bfd87765",
    "",
    "Quest 1 cleanup (alpha): removed /tmp/ichor-trial-abc/t3/worktrees/thr-1 (ichor/q1-1)",
    REDIRECT_FAIL_LINE,
  ].join("\n"),
  now: { code: 0 },
  ...over,
})

function expectAccepted(label: string, input: RedirectReplayVerdictInput) {
  const res = checkRedirectReplayVerdict(input)
  if (!res.ok) fail(`${label}: expected verdict ok, got rejected (${res.why})`)
  if (res.matchedFailLine !== REDIRECT_FAIL_LINE) {
    fail(`${label}: expected matchedFailLine=${REDIRECT_FAIL_LINE}, got ${res.matchedFailLine}`)
  }
}

function expectRejected(label: string, input: RedirectReplayVerdictInput, expectedHint?: RegExp) {
  const res = checkRedirectReplayVerdict(input)
  if (res.ok) fail(`${label}: expected verdict rejection, got accepted (${res.matchedFailLine})`)
  if (expectedHint && !expectedHint.test(res.why)) {
    fail(`${label}: rejection reason "${res.why}" did not match ${expectedHint}`)
  }
}

// --- 2. Accepted verdicts ---
expectAccepted("exact redirect assertion with proof storage header", mkValid())
expectAccepted("exact redirect assertion without storage header", mkValid({
  beforeOutput: REDIRECT_FAIL_LINE,
}))
expectAccepted("exact redirect assertion with ANSI colors, CRLF, and trailing spaces", mkValid({
  beforeOutput: `Quest 1 cleanup (alpha): removed worktree\r\n\x1b[31m${REDIRECT_FAIL_LINE}\x1b[0m   \r\n`,
}))

// --- 3. Rejected: different behavioral failures ---
expectRejected("different behavioral assertion in redirect scenario", mkValid({
  beforeOutput: `FAIL ${REDIRECT_SCENARIO}: Redirected tool question must become a normal asked question with multi=true: {"kind":"approval"}`,
  before: { code: 1, last: `FAIL ${REDIRECT_SCENARIO}: Redirected tool question must become a normal asked question` },
}), /unrelated assertion/i)

expectRejected("runtime throw in redirect scenario", mkValid({
  beforeOutput: `FAIL ${REDIRECT_SCENARIO}: The code itself threw: TypeError: undefined is not an object`,
  before: { code: 1, last: `FAIL ${REDIRECT_SCENARIO}: The code itself threw` },
}), /unrelated assertion/i)

expectRejected("same assertion text under a different scenario", mkValid({
  beforeOutput: `FAIL agent question: approval, Try again, and t3.send no-repeat: ${REDIRECT_ASSERTION}`,
  before: { code: 1, last: `FAIL agent question: approval, Try again, and t3.send no-repeat: ${REDIRECT_ASSERTION}` },
}), /unrelated assertion/i)

expectRejected("redirect FAIL line with extra trailing text", mkValid({
  beforeOutput: `${REDIRECT_FAIL_LINE} (extra context)`,
  before: { code: 1, last: `${REDIRECT_FAIL_LINE} (extra context)` },
}), /unrelated assertion/i)

expectRejected("redirect FAIL line mixed with an unrelated FAIL line", mkValid({
  beforeOutput: [
    REDIRECT_FAIL_LINE,
    "FAIL agent question: approval, Try again, and t3.send no-repeat: sendCalls=2 runCount=2",
  ].join("\n"),
}), /unrelated assertion/i)

expectRejected("contradictory PASS and FAIL for redirect scenario", mkValid({
  beforeOutput: [
    `PASS ${REDIRECT_SCENARIO} (1200ms)`,
    REDIRECT_FAIL_LINE,
  ].join("\n"),
}), /PASS/)

// --- 4. Rejected: missing import and infrastructure errors ---
expectRejected("missing import in beforeOutput", mkValid({
  beforeOutput: "error: Cannot find module '../trial-t3.ts' from '/tmp/wt/deploy/trials/agent-question-1.ts'\n\nBun v1.5.0 (Linux x64)",
  before: { code: 1, last: "error: Cannot find module '../trial-t3.ts'" },
}), /infrastructure|import/i)

expectRejected("missing import even alongside redirect FAIL line", mkValid({
  beforeOutput: [
    "error: Cannot find module '../trial-t3.ts' from '/tmp/wt/deploy/trials/agent-question-1.ts'",
    REDIRECT_FAIL_LINE,
  ].join("\n"),
}), /infrastructure|import/i)

expectRejected("before.error populated even with valid output", mkValid({
  before: { code: 1, error: "Cannot find module '../trial-t3.ts'", last: REDIRECT_FAIL_LINE },
}), /infrastructure|startup/i)

expectRejected("missing import in before.last", mkValid({
  before: { code: 1, last: "error: Cannot find module '../trial-t3.ts'" },
}), /infrastructure|import/i)

expectRejected("temporary folder left behind alongside redirect FAIL line", mkValid({
  beforeOutput: [
    REDIRECT_FAIL_LINE,
    "Temporary folder was left behind: /tmp/ichor-trial-abc",
  ].join("\n"),
}), /cleanup/i)

// --- 5. Rejected: timeouts ---
expectRejected("before.late timeout with null exit", mkValid({
  before: { code: null, late: true, last: "" },
}), /timed out/i)

expectRejected("before.late timeout even with exit 1 and valid output", mkValid({
  before: { code: 1, late: true, last: REDIRECT_FAIL_LINE },
}), /timed out/i)

expectRejected("trial timeout in FAIL line", mkValid({
  beforeOutput: `FAIL ${REDIRECT_SCENARIO}: Timed out waiting for: quest q1 [state=working]`,
  before: { code: 1, last: `FAIL ${REDIRECT_SCENARIO}: Timed out waiting for: quest q1` },
}), /timeout|timed out/i)

expectRejected("timeout line alongside redirect FAIL line", mkValid({
  beforeOutput: [
    "Timed out waiting for: quest q1",
    REDIRECT_FAIL_LINE,
  ].join("\n"),
}), /timeout|timed out/i)

expectRejected("timeout exit code 124", mkValid({
  before: { code: 124, last: REDIRECT_FAIL_LINE },
}), /exit with 1/i)

// --- 6. Rejected: empty or missing output ---
expectRejected("empty string output", mkValid({
  beforeOutput: "",
}), /empty output/i)

expectRejected("whitespace-only output", mkValid({
  beforeOutput: "   \n\t\r\n  ",
}), /empty output/i)

expectRejected("storage header only with empty body", mkValid({
  beforeOutput: "$ ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts 'tool question redirected to text'\nexit 1 · 0.4s · local · bfd87765\n",
}), /empty output/i)

// --- 7. Rejected: source-only assertion text ---
expectRejected("Bun source code frame containing assertion text without FAIL line", mkValid({
  beforeOutput: [
    "456 |       const q = c.post(p, { title: \"Tool redirect\", goal: \"tool-a.txt exists\" })",
    "457 |       const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === \"open\"), 120_000)",
    `458 |       need(sawRedirect, "${REDIRECT_ASSERTION}")`,
    "            ^",
    "error: ReferenceError: sawRedirect is not defined",
    "      at /tmp/wt/deploy/trials/agent-question-1.ts:458:7",
  ].join("\n"),
  before: { code: 1, last: "error: ReferenceError: sawRedirect is not defined" },
}), /expected FAIL line/i)

expectRejected("source excerpt line containing full FAIL text in comment", mkValid({
  beforeOutput: `12 |   // ${REDIRECT_FAIL_LINE}`,
  before: { code: 1, last: `12 |   // ${REDIRECT_FAIL_LINE}` },
}), /expected FAIL line/i)

expectRejected("indented FAIL line from excerpt or log quote", mkValid({
  beforeOutput: `  ${REDIRECT_FAIL_LINE}`,
}), /expected FAIL line/i)

expectRejected("quoted FAIL line literal from source dump", mkValid({
  beforeOutput: `"${REDIRECT_FAIL_LINE}"`,
}), /expected FAIL line/i)

expectRejected("bare assertion text without FAIL prefix", mkValid({
  beforeOutput: REDIRECT_ASSERTION,
}), /expected FAIL line/i)

// --- 8. Rejected: non-1 before exits and missing before ---
expectRejected("before exit 0 (passed on old code)", mkValid({
  before: { code: 0, last: REDIRECT_FAIL_LINE },
}), /exit with 1/i)

expectRejected("before exit 2", mkValid({
  before: { code: 2, last: REDIRECT_FAIL_LINE },
}), /exit with 1/i)

expectRejected("before exit 137 (killed)", mkValid({
  before: { code: 137, last: REDIRECT_FAIL_LINE },
}), /exit with 1/i)

expectRejected("before exit null", mkValid({
  before: { code: null, last: REDIRECT_FAIL_LINE },
}), /exit with 1/i)

expectRejected("missing before run", mkValid({
  before: undefined,
}), /before run is missing/i)

// --- 9. Rejected: unsuccessful candidate or non-ok comparison state ---
expectRejected("candidate exit 1", mkValid({
  now: { code: 1 },
}), /candidate must pass with exit 0/i)

expectRejected("candidate exit null", mkValid({
  now: { code: null },
}), /candidate must pass with exit 0/i)

expectRejected("candidate timed out", mkValid({
  now: { code: null, late: true },
}), /candidate run timed out/i)

expectRejected("candidate errored", mkValid({
  now: { code: null, error: "Could not check out commit" },
}), /candidate run errored/i)

expectRejected("candidate run missing", mkValid({
  now: undefined,
}), /candidate run is missing/i)

expectRejected("comparison state bad", mkValid({
  state: "bad",
  why: "The check on the code from before was inconclusive.",
}), /verdict must be ok/i)

expectRejected("comparison state none", mkValid({
  state: "none",
  why: "Not proven",
}), /verdict must be ok/i)

// --- 10. Verify historical replay script uses this same verdict check and retains both simulated scenarios ---
need(
  !replaySrc.includes("proof.before?.code !== 0"),
  "historical replay must not retain the permissive proof.before?.code !== 0 check",
)
need(
  replaySrc.includes("checkRedirectReplayVerdict("),
  "historical replay must call checkRedirectReplayVerdict",
)
need(
  replaySrc.includes("Matched failure line:"),
  "historical replay must print the matched failure line",
)
need(
  replaySrc.includes("Cannot find module '../trial-t3.ts'"),
  "historical replay must retain the incomplete-manifest missing-import reproduction",
)
need(
  replaySrc.includes("tool question redirected to text")
    && replaySrc.includes("t3.send no-repeat")
    && replaySrc.includes("getSendCalls() === 1 && ft.runCount === 1"),
  "historical replay must retain both simulated scenarios including one send and one run",
)
need(
  !replaySrc.includes("ask-real.ts"),
  "historical replay must keep real-provider measurements optional",
)

console.log("All proof-trial-helpers-replay verdict tests passed.")
process.exit(0)
