/** Copy this runner and browser-startup-probe.ts into 3578113a. Use that checkout’s suite helpers. */
import { mkdtempSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { prepare, useImageChromium } from "./browser-startup-probe.ts"
import { ownTmp } from "./own-tmp.ts"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { testParts } from "./tests.ts"
import { refuseInWriter } from "./writer.ts"

const own = "deploy/tests/try-own.ts"
const trial = "deploy/tests/tryout.ts"
const required = [own, trial]
const peers = ["proof-overview", "ichor-typecheck", "model-picker-fit", "first-page", "game-board",
  "folder-page", "game-quest", "gods-list", "files-page", "model-picker", "angel-picker",
  "question-drafts", "changes-page", "game-notes"].map(file => `deploy/tests/${file}.ts`)

// With two slots, run each peer once and alternate which target shares its slot pair.
export function loadedGroups(jobs: number, round: number) {
  const load = peers.slice(0, Math.max(2, jobs - required.length))
  if (jobs === 2) return required.map((name, i) => [name, load[(i + round - 1) % 2]!])
  return [[...required, ...load]]
}

export function browserEvidence(name: string, code: number, stdout: string, stderr: string, baseline = false) {
  const output = stdout + "\n" + stderr.replace(/^\s*\d+ \|.*$/gm, "")
  // Bun can quote nearby source (including the skip branch) in an exception.
  if (output.includes("The browser stopped before it was ready")) return "startup-early-exit"
  if (output.includes("The browser did not start in time")) return "startup-timeout"
  const startup = /Browser startup failed \((profile-create|spawn|(?:cdp-timeout|cdp-eof|cdp-read|early-exit), (?:unknown|socket-length|library|singleton|storage|memory|file-limit|resource-limit|permission), (?:shell|full), (?:pending|exit=-?\d+|SIG[A-Z0-9]{1,12}), \d+ms)\)/.exec(output)
  if (startup) return `startup-${startup[1]}`
  if (/^No browser here|^Chromium not installed|No Bun or Chromium found|required Chromium unavailable|no Chromium found/im.test(output)) return "unavailable"
  if (/\bskip(?:ped|ping)?\b/i.test(output)) return "skipped"
  if (code !== 0) {
    if (output.includes("Ichor does not start.")) return "app-startup-failed"
    if (output.includes("Could not connect to the browser.")) return "cdp-connect-failed"
    if (output.includes("The browser took too long to answer.")) return "cdp-timeout"
    if (output.includes("The browser check gave no answer.")) return "worker-no-answer"
    if (output.includes("The browser connection closed.")) return "cdp-closed"
    if (/Browser (temp profile|process) left behind|Could not verify browser process cleanup/.test(output)) return "cleanup-failed"
    if (output.includes("The app did not receive the read-only session.")) return "session-setup-failed"
    if (output.includes("The session can send something.")) return "http-permission-failed"
    if (output.includes("The session sees nothing.")) return "snapshot-failed"
    if (output.includes("The session can change something.")) return "ws-permission-failed"
    if (output.includes("The session goes on after its end.")) return "revocation-http-failed"
    if (output.includes("A page that lets nobody in must be a hard fault")) return "revocation-failed"
    if (output.includes("Today's page looks broken to it")) return "signed-in-failed"
    if (output.includes("retry should recover after 503")) return "recovery-failed"
    return "failed"
  }
  const lines = stdout.trim().split(/\r?\n/)
  if (name === own) {
    const marker = baseline ? "Ichor sees its own page as well when it is, and its session can only look."
      : "Chromium try-own passed: HTTP and WebSocket read-only, signed in, revoked 401, signed-out hard fault, cleanup."
    return lines.includes(marker) ? "browser-read-only-and-revocation" : "incomplete"
  }
  if (name !== trial) return "incomplete"
  const marker = baseline ? "All tryout checks passed."
    : "Chromium tryout passed: page faults, redaction, sign-in, 503 recovery, cleanup."
  const stages = ["fine", "script error (empty)", "script error (visible)", "empty page", "failed own script",
    "missing words", "signed-out", "signed-in", "retry recovery"]
  return lines.includes(marker) && stages.every(stage => lines.some(line => line.startsWith(`browser ${stage}: `)))
    ? "browser-faults-recovery-and-cleanup" : "incomplete"
}

export function peerEvidence(name: string, code: number, out: string, err: string) {
  if (code) {
    if (/socket.*(?:name )?too long|path too long/i.test(err)) return "peer-socket-length"
    if (/Could not connect to Chromium CDP|Chrome exited|CDP timeout/i.test(err)) return "peer-launch-failed"
    if (/model-picker-fit: \d+ failed/.test(err)) return "peer-layout-failed"
    return "failed"
  }
  if (/skipping (?:live |browser)|skipped \(no Chromium|Chromium not installed|SKIP browser|0 checks ran/i.test(out + err)) return "skipped"
  if (name === "deploy/tests/proof-overview.ts" && !/^Opening proof details reveals commands\./m.test(out)) return "incomplete"
  if (name === "deploy/tests/ichor-typecheck.ts" && !["sha256", "sha1"].every(format =>
    out.includes(format + " rejected malformed, mixed, mismatched, stale and incomplete evidence"))) return "incomplete"
  if (name === "deploy/tests/model-picker-fit.ts" && !/^All model-picker-fit checks passed \([1-9]\d* assertions\)\.$/m.test(out)) return "incomplete"
  return "peer"
}

// The proof excerpt keeps FAIL lines even when later launches displace the
// first failure. Include only a known test label and numeric source locations.
export function failureLine(name: string, mode: string, evidence: string, stderr: string) {
  if (![...required, ...peers].includes(name)) return
  const lines = new Set<number>()
  for (const frame of stderr.split("\n")) {
    if (!/^\s*at /.test(frame)) continue
    const suffix = frame.split("/" + name + ":")[1]
    const line = suffix?.match(/^(\d{1,5}):\d+\)?$/)?.[1]
    if (line) lines.add(Number(line))
    if (lines.size === 3) break
  }
  const phase = mode.endsWith("loaded") ? "loaded" : mode.endsWith("isolated") ? "isolated" : "baseline"
  return `FAIL ${name.slice("deploy/tests/".length, -3)} ${phase} evidence=${evidence} lines=${[...lines].join(",") || "unknown"}`
}

// Keep the suite process group, cwd and isolated environment. Only fixed labels leave the worker.
async function observe(mode: string, name: string, cmd: string[]) {
  const probe = mode.startsWith("diagnostic-") ? prepare(mode, name, cmd) : undefined
  const child = Bun.spawn(probe?.command ?? cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  let evidence = required.includes(name) ? browserEvidence(name, code, out, err, mode === "baseline")
    : peerEvidence(name, code, out, err)
  if (probe && evidence === "incomplete") evidence = browserEvidence(name, code, out, err, true)
  if (probe) evidence = probe.report(code, evidence)
  else console.log(`${name} first-attempt exit=${code} evidence=${evidence}`)
  if (code || !(evidence.startsWith("browser-") || evidence === "peer")) {
    const failure = failureLine(name, mode, evidence, err)
    if (failure && cmd[1]?.endsWith("/" + name)) console.log(failure)
    process.exitCode = code || 1
  }
}

// Resolve while the proof job's Playwright cache is visible. Only the browser
// executable crosses into the suite's allowlisted environment.
export function browserWorkerEnv(env: Record<string, string>) {
  const chrome = process.env.ICHOR_CHROME?.trim()
  return chrome ? { ...env, ICHOR_CHROME: chrome } : env
}

// The load peers use other browser drivers. Give them a short spelling of
// their own sandbox too, without changing either target's startup conditions.
export function peerStorage(name: string, root: string, track: (dir: string) => void) {
  if (!peers.includes(name) || name === "deploy/tests/ichor-typecheck.ts" || name === "deploy/tests/first-page.ts") return root
  const socket = join(root, ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket")
  if (Buffer.byteLength(socket) < (process.platform === "darwin" ? 104 : 108)) return root
  track(root)
  const directory = mkdtempSync("/var/tmp/ichor-peer-")
  track(directory)
  const alias = join(directory, "t")
  symlinkSync(root, alias)
  return alias
}

async function check(mode: string) {
  refuseInWriter(`${import.meta.dir}/..`)
  await ownTmp()
  useImageChromium(true)
  const parts = testParts(), jobs = limit(2), track = tracker()
  const roots = new Set<string>()
  const storage = new Set<string>()
  const diagnostic = mode === "diagnostic"
  function select(name: string, phase: "isolated" | "loaded"): RunPart {
    const matches = parts.filter(p => p.name === name)
    const part = matches[0], make = part?.mkTmp
    if (matches.length !== 1 || !part || !make) throw new Error(`Expected one isolated ${name}`)
    return { ...part, name: diagnostic ? name.slice("deploy/tests/".length, -3) : name,
      env: browserWorkerEnv(name === "deploy/tests/files-page.ts" ? { ...part.env, ICHOR_PAGE: "1" } : part.env),
      cmd: [process.execPath, import.meta.path, "--observe", diagnostic ? `diagnostic-${phase}` : mode, name, ...part.cmd],
      mkTmp() {
        const root = make()
        if (roots.has(root)) throw new Error("Repeated test root")
        roots.add(root)
        return peerStorage(name, root, dir => { storage.add(dir); track.addDir(dir) })
      },
    }
  }
  let failed = false
  async function batch(group: RunPart[], parallel: number) {
    try {
      const results = await runParts(group, parallel, track)
      if (results.length !== group.length || group.some((p, i) => results[i]?.name !== p.name || !results[i]?.ok)) failed = true
    } finally {
      for (const dir of storage) if (!track.cleanDir(dir)) {
        console.log("FAIL browser peer storage cleanup")
        failed = true
      }
      storage.clear()
    }
  }
  console.log(`mode=${mode} release=${Boolean(process.env.ICHOR_PROOF)} suiteJobs=${jobs}`)
  for (let round = 1; round <= (mode === "baseline" || diagnostic ? 1 : 3); round++) {
    if (mode !== "loaded") {
      console.log(`isolated round=${round}`)
      await batch(required.map(name => select(name, "isolated")), 1)
    }
    if (mode !== "isolated") {
      console.log(`loaded round=${round}`)
      for (const group of loadedGroups(jobs, round)) {
        await batch(group.map(name => select(name, "loaded")), jobs)
      }
    }
  }
  if (failed) process.exitCode = 1
}

if (import.meta.main) {
  const [mode, parent, name, ...cmd] = process.argv.slice(2)
  if (mode === "diagnostic" || (mode === "--observe" && parent?.startsWith("diagnostic-"))) {
    // side.ts includes the sandbox path on cleanup failure. Keep its failing status private-safe.
    process.stderr.write = () => { console.log("diagnostic-error"); return true }
    try {
      if (mode === "diagnostic") await check(mode)
      else if (parent && name && cmd.length) await observe(parent, name, cmd)
      else process.exitCode = 1
    } catch { console.log("diagnostic-unavailable"); process.exitCode = 1 }
  } else if (mode === "--observe" && parent && name && cmd.length) await observe(parent, name, cmd)
  else if (mode === "baseline" || mode === "isolated" || mode === "loaded") await check(mode)
  else throw new Error("Expected baseline, isolated, loaded or diagnostic")
}
