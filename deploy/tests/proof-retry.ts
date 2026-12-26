/**
 * Focused regression for ordinary proof retries sharing server capacity:
 * - isolated process with throwaway HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY
 * - test-only two-slot capacity override (production defaults unchanged)
 * - fast first failure enters ordinary retry; retry is held open via start/release barriers
 * - unrelated independent prove call starts before retry releases (fails on old exclusive code)
 * - holding both slots queues a third command with peak occupancy 2 and drains on release
 * - asserts exactly 2 attempts, retained final bad verdict/output, successful unrelated work, and slot reuse
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Proof, Server } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// Re-exec in an isolated child process with throwaway HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY.
const root = process.env.ICHOR_PROOF_RETRY_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-proof-retry-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_PROOF_RETRY_ROOT: tmp,
  }
  const child = spawnGroup([process.execPath, import.meta.path], { inherit: true, env })
  track.addChild(child)
  let code = 1
  try {
    code = await child.exited
  } finally {
    track.dropChild(child)
    if (!track.cleanDir(tmp)) {
      console.error("Temporary folder was left behind:", tmp)
      code = 1
    }
  }
  process.exit(code)
}

need(process.env.HOME === root && root.startsWith("/tmp/ichor-proof-retry-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Proof Retry\n\temail = proof-retry@localhost\n[init]\n\tdefaultBranch = main\n")

function git(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out.trim()
}

function writeRel(base: string, rel: string, content: string) {
  const full = join(base, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

async function waitFor(check: () => boolean, timeoutMs: number, pollMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await Bun.sleep(pollMs)
  }
  return check()
}

function touch(path: string) {
  writeFileSync(path, "1\n")
}

// Import Ichor modules only inside the isolated child so store.ts and media.ts use ICHOR_HOME.
const { prove, timing } = await import("../../src/proving.ts")
const { read } = await import("../../src/media.ts")
const { get, save, show } = await import("../../src/store.ts")

const bareRepo = `${root}/origin.git`
const workRepo = `${root}/work`
git(["init", "--bare", "-q", bareRepo])
git(["init", "-q", workRepo])
git(["remote", "add", "origin", bareRepo], workRepo)
writeRel(workRepo, "index.txt", "hello\n")
git(["add", "."], workRepo)
git(["commit", "-q", "-m", "initial commit"], workRepo)
const commit = git(["rev-parse", "HEAD"], workRepo)
git(["push", "-q", "origin", "HEAD:main"], workRepo)

const freshLoad = () => ({
  at: Date.now(),
  online: true,
  cores: 8,
  load1: 0.2,
  freeGb: 16,
  totalGb: 32,
  diskGb: 100,
})

const localServer: Server = save("server", {
  id: "local",
  ssh: null,
  on: true,
  load: freshLoad(),
})
const renewLoad = setInterval(() => {
  const cur = get("server", localServer.id)
  if (cur) show("server", { ...cur, load: freshLoad() })
}, 1_000)
renewLoad.unref()

const project: Project = save("project", {
  id: "proj-proof-retry",
  name: "Proof Retry Demo",
  url: bareRepo,
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
})

const syncDir = `${root}/sync`
const activeDir = `${root}/active`
mkdirSync(syncDir, { recursive: true })
mkdirSync(activeDir, { recursive: true })

const attemptsLog = `${syncDir}/attempts.log`
const occupancyLog = `${syncDir}/occupancy.log`
const retryStarted = `${syncDir}/retry-started`
const retryRelease = `${syncDir}/retry-release`
const otherBStarted = `${syncDir}/other-b-started`
const otherBRelease = `${syncDir}/other-b-release`
const otherCStarted = `${syncDir}/other-c-started`
const reuseDStarted = `${syncDir}/reuse-d-started`
const reuseEStarted = `${syncDir}/reuse-e-started`
const reuseRelease = `${syncDir}/reuse-release`

// Shell watchdog in seconds so no held command can outlive the test even on abnormal exit.
const WATCHDOG_SEC = 30

// Fast first failure -> fresh ordinary retry held open behind explicit start/release barriers.
const retryCmd = [
  `n=0`,
  `[ -f "${attemptsLog}" ] && n=$(wc -l < "${attemptsLog}" | tr -d '[:space:]')`,
  `n=$((n + 1))`,
  `echo "attempt-$n:\${AGAIN:-}" >> "${attemptsLog}"`,
  `slot="${activeDir}/retry-$n"`,
  `trap 'rm -f "$slot"' EXIT`,
  `touch "$slot"`,
  `echo "$(ls -1 "${activeDir}" | wc -l | tr -d '[:space:]')" >> "${occupancyLog}"`,
  `if [ "$n" -eq 1 ]; then echo "retry-attempt-1-failed" >&2; exit 2; fi`,
  `touch "${retryStarted}"`,
  `end=$(( $(date +%s) + ${WATCHDOG_SEC} ))`,
  `while [ ! -f "${retryRelease}" ] && [ "$(date +%s)" -lt "$end" ]; do sleep 0.05; done`,
  `if [ -f "${retryRelease}" ]; then echo "retry-attempt-2-failed" >&2; else echo "retry-watchdog-expired" >&2; fi`,
  `exit 2`,
].join("; ")

// Unrelated command B: starts while retry is open and holds the second slot until released.
const otherBCmd = [
  `slot="${activeDir}/other-b"`,
  `trap 'rm -f "$slot"' EXIT`,
  `touch "$slot"`,
  `echo "$(ls -1 "${activeDir}" | wc -l | tr -d '[:space:]')" >> "${occupancyLog}"`,
  `touch "${otherBStarted}"`,
  `end=$(( $(date +%s) + ${WATCHDOG_SEC} ))`,
  `while [ ! -f "${otherBRelease}" ] && [ "$(date +%s)" -lt "$end" ]; do sleep 0.05; done`,
  `if [ -f "${otherBRelease}" ]; then echo "other-b-ok"; exit 0; else echo "other-b-watchdog-expired" >&2; exit 1; fi`,
].join("; ")

// Unrelated command C: queued while both slots are held, runs as soon as slot 2 frees.
const otherCCmd = [
  `slot="${activeDir}/other-c"`,
  `trap 'rm -f "$slot"' EXIT`,
  `touch "$slot"`,
  `echo "$(ls -1 "${activeDir}" | wc -l | tr -d '[:space:]')" >> "${occupancyLog}"`,
  `touch "${otherCStarted}"`,
  `echo "other-c-ok"`,
].join("; ")

// Subsequent reuse commands D & E: prove both slots are freed and reusable side by side.
const makeReuseCmd = (tag: string, startedFile: string) => [
  `slot="${activeDir}/reuse-${tag}"`,
  `trap 'rm -f "$slot"' EXIT`,
  `touch "$slot"`,
  `touch "${startedFile}"`,
  `end=$(( $(date +%s) + ${WATCHDOG_SEC} ))`,
  `while [ ! -f "${reuseRelease}" ] && [ "$(date +%s)" -lt "$end" ]; do sleep 0.05; done`,
  `if [ -f "${reuseRelease}" ]; then echo "reuse-${tag}-ok"; exit 0; else echo "reuse-${tag}-watchdog-expired" >&2; exit 1; fi`,
].join("; ")

const prevSlots = timing.slots
timing.slots = 2

const pending: Promise<unknown>[] = []
const retryStates: string[] = []
try {
  // 1. Start failing proof and wait until its fresh ordinary retry is actively held open.
  const proveA = prove(project, {
    commit,
    on: localServer,
    wants: [{ run: retryCmd }],
    onUpdate(proofs: Proof[]) {
      const s = proofs[0]?.state
      if (s) retryStates.push(s)
    },
  })
  pending.push(proveA)

  need(await waitFor(() => existsSync(retryStarted), 20_000), "Ordinary retry did not start within 20s.")
  need(!existsSync(retryRelease), "Retry release barrier must still be closed before overlap check.")
  need(!retryStates.includes("bad"), `Premature bad publication before retry completed: ${JSON.stringify(retryStates)}`)

  // 2. Launch unrelated command B on the same held server and commit; it must start BEFORE retry releases.
  let bEnteredSlots = false
  const proveB = prove(project, {
    commit,
    on: localServer,
    wants: [{ run: otherBCmd }],
    onUpdate() { bEnteredSlots = true },
  })
  pending.push(proveB)

  need(await waitFor(() => bEnteredSlots, 15_000), "Unrelated command B did not finish prep within 15s.")
  const overlapped = await waitFor(() => existsSync(otherBStarted), 8_000)
  need(overlapped, "Unrelated proof did not start while ordinary retry was held open (overlap failed).")
  need(!existsSync(retryRelease), "Retry must still be held open when unrelated proof starts.")
  eq(readdirSync(activeDir).length, 2, "Both slots must be actively occupied during overlap")

  // 3. With both slots held open, queue a third unrelated command C and verify capacity stays capped at 2.
  let cEnteredSlots = false
  const proveC = prove(project, {
    commit,
    on: localServer,
    wants: [{ run: otherCCmd }],
    onUpdate() { cEnteredSlots = true },
  })
  pending.push(proveC)

  need(await waitFor(() => cEnteredSlots, 15_000), "Queued command C did not finish prep within 15s.")
  await Bun.sleep(1_000)
  need(!existsSync(otherCStarted), "Third command must stay queued while both slots are held open.")
  eq(readdirSync(activeDir).length, 2, "Active occupancy must stay capped at 2 while third command is queued")

  // 4. Release command B while retry is STILL held open -> queue drains and C runs in slot 2 alongside retry.
  touch(otherBRelease)
  need(await waitFor(() => existsSync(otherCStarted), 15_000), "Queued command C did not drain after slot 2 was freed.")
  const [resB, resC] = await Promise.all([proveB, proveC])
  need("proofs" in resB, `Unrelated command B returned wait: ${"wait" in resB ? resB.wait : ""}`)
  need("proofs" in resC, `Queued command C returned wait: ${"wait" in resC ? resC.wait : ""}`)
  eq(resB.proofs[0]!.state, "ok", `Command B must succeed: ${resB.proofs[0]!.why ?? ""}`)
  eq(resB.proofs[0]!.now?.code, 0, "Command B exit code")
  eq(resB.proofs[0]!.now?.last, "other-b-ok", "Command B output")
  eq(resC.proofs[0]!.state, "ok", `Command C must succeed: ${resC.proofs[0]!.why ?? ""}`)
  eq(resC.proofs[0]!.now?.code, 0, "Command C exit code")
  eq(resC.proofs[0]!.now?.last, "other-c-ok", "Command C output")
  need(!existsSync(retryRelease), "Retry must still be open until explicitly released.")

  // 5. Release retry and verify exactly 2 attempts, retained final bad verdict, exit code and output.
  touch(retryRelease)
  const resA = await proveA
  need("proofs" in resA, `Retried command returned wait: ${"wait" in resA ? resA.wait : ""}`)
  const pA = resA.proofs[0]!
  eq(pA.state, "bad", "Retried command must keep final bad verdict")
  eq(pA.now?.code, 2, "Retried command must keep final exit code 2")
  eq(pA.now?.last, "retry-attempt-2-failed", "Retried command must keep output from fresh retry")
  need(pA.why?.includes("2") && pA.why?.includes("0"), `Failure reason must report exit codes: ${pA.why}`)
  need(pA.now?.out, "Retried command must store final output media")
  const mediaA = await read(pA.now!.out!)
  need(mediaA, "Stored retry output must be readable")
  const textA = new TextDecoder().decode(mediaA.bytes)
  need(textA.includes("retry-attempt-2-failed") && textA.includes("exit 2"), `Stored output missing retry failure details:\n${textA}`)
  eq(retryStates.at(-1), "bad", "Final published update must report bad")

  const attempts = readFileSync(attemptsLog, "utf8").trim().split("\n").filter(Boolean)
  eq(attempts.join(","), "attempt-1:,attempt-2:1", `Expected exactly 2 attempts (initial + fresh retry with AGAIN=1), got ${JSON.stringify(attempts)}`)

  const occupancies = readFileSync(occupancyLog, "utf8").trim().split("\n").filter(Boolean).map(Number)
  eq(occupancies.length, 4, `Expected 4 occupancy samples, got ${JSON.stringify(occupancies)}`)
  const peak = Math.max(...occupancies)
  eq(peak, 2, `Peak occupancy must be 2 (never exceed capacity), saw ${JSON.stringify(occupancies)}`)

  // 6. Verify subsequent slot reuse: two new independent proofs run concurrently after earlier work drained.
  const proveD = prove(project, { commit, on: localServer, wants: [{ run: makeReuseCmd("d", reuseDStarted) }] })
  const proveE = prove(project, { commit, on: localServer, wants: [{ run: makeReuseCmd("e", reuseEStarted) }] })
  pending.push(proveD, proveE)

  need(await waitFor(() => existsSync(reuseDStarted) && existsSync(reuseEStarted), 15_000), "Both slots must be reusable concurrently after drain.")
  touch(reuseRelease)
  const [resD, resE] = await Promise.all([proveD, proveE])
  need("proofs" in resD && "proofs" in resE, "Reuse proofs must return proofs")
  eq(resD.proofs[0]!.state, "ok", `Reuse D failed: ${resD.proofs[0]!.why ?? ""}`)
  eq(resD.proofs[0]!.now?.last, "reuse-d-ok", "Reuse D output")
  eq(resE.proofs[0]!.state, "ok", `Reuse E failed: ${resE.proofs[0]!.why ?? ""}`)
  eq(resE.proofs[0]!.now?.last, "reuse-e-ok", "Reuse E output")

  eq(readdirSync(activeDir).length, 0, "No active slot markers left behind")
  const proofsDir = `${root}/ichor/proofs`
  const leftovers = existsSync(proofsDir) ? readdirSync(proofsDir).filter(f => f.startsWith("wt-")) : []
  eq(leftovers.length, 0, `No leftover worktrees after drain, found: ${leftovers.join(", ")}`)
} finally {
  // Always release all barriers so no command stays blocked on failure.
  for (const barrier of [retryRelease, otherBRelease, reuseRelease]) {
    if (!existsSync(barrier)) touch(barrier)
  }
  await Promise.race([Promise.allSettled(pending), Bun.sleep(10_000)])
  timing.slots = prevSlots
  clearInterval(renewLoad)
}

console.log("All proof-retry tests passed.")
process.exit(0)
