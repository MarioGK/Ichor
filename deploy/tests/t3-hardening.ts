/**
 * Hardening regression checks for src/t3.ts and src/rent-status.ts:
 * - mode-appropriate unknown error strings in runMcpSound (SoundDeliveryUnknown unchanged)
 * - retireReview dedupes runtime_mode_escalation_denied per (server, thread, activeRunId)
 * - read() and terminalWriter() tolerate login-shell banner noise before and trailing lines after output
 * - passing matches SQLITE_BUSY, database table is locked, and disconnected Ichor agent errors
 * - short() surfaces meaningful stdout errors when stderr only contains login-shell noise
 * - serverVersion sed regex tolerates optional whitespace around ':'
 * - show(..., observe=true) invokes ${ICHOR_PYTHON:-python3}
 * - rent-status accepts snapshots up to 8_000 ms (previously capped at 5_000 ms)
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

const home = mkdtempSync(join(tmpdir(), "ichor-t3-hardening-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { byAgent } = await import("../../src/servers.ts")
  const { save } = await import("../../src/store.ts")
  const {
    SoundDeliveryUnknown,
    interruptWriter,
    passing,
    read,
    retireReview,
    runMcpSound,
    short,
    terminalWriter,
    writerDetails,
  } = await import("../../src/t3.ts")
  const { createRentalPoller } = await import("../../src/rent-status.ts")

  const server = save("server", { id: "hardening-s1", ssh: "hardening.invalid", on: true })

  // (a) Mode-appropriate error text in runMcpSound; SoundDeliveryUnknown untouched.
  byAgent.run = async () => ({ ok: false, out: "", err: "connection reset" })
  const rInt = await runMcpSound(server, {}, { mode: "interrupt", threadId: "t1", runId: "r1" }, 5_000)
  assert.equal(rInt.ok, false)
  assert.equal(rInt.err, "Interruption outcome is unknown.")
  const rStat = await runMcpSound(server, {}, { mode: "status", threadId: "t1" }, 5_000)
  assert.equal(rStat.ok, false)
  assert.equal(rStat.err, "Status check failed.")
  const rSend = await runMcpSound(server, {}, { mode: "send", threadId: "t1", text: "hi" }, 5_000)
  assert.equal(rSend.ok, false)
  assert.equal(rSend.err, "Sound delivery is unknown.")
  const rLaunch = await runMcpSound(server, {}, { mode: "launch" }, 5_000)
  assert.equal(rLaunch.ok, false)
  assert.equal(rLaunch.err, "Sound delivery is unknown.")
  // interruptWriter preserves { state: "unknown" } contract (provider-recovery.ts).
  assert.deepEqual(await interruptWriter(server, "t1", "r1"), { state: "unknown" })
  assert.equal(
    new SoundDeliveryUnknown("cid-1").message,
    "Sound delivery is unknown. Check the T3 thread before trying again.",
  )
  // preSend errors keep sound <tag>.
  byAgent.run = async () => ({ ok: false, out: "@err auth\n", err: "" })
  const rPre = await runMcpSound(server, {}, { mode: "interrupt", threadId: "t1", runId: "r1" }, 5_000)
  assert.equal(rPre.ok, false)
  if (!rPre.ok) {
    assert.equal(rPre.preSend, true)
    assert.equal(rPre.err, "sound auth")
  }
  console.log("(a) runMcpSound mode-appropriate error text and SoundDeliveryUnknown passed.")

  // (b) retireReview dedupes repeated runtime_mode_escalation_denied per (server, thread, activeRunId).
  const run = { server: server.id, thread: "review-dedupe", link: "t3://trial/review-dedupe", model: "codex/test", started: Date.now() }
  const calls: string[] = []
  const warns: string[] = []
  const origWarn = console.warn
  let activeRunId = "run-a"
  let status = "running"
  console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")) }
  try {
    byAgent.run = async (_, script, _env, input) => {
      if (script.includes("thread show")) {
        calls.push("show:" + activeRunId)
        return {
          ok: true,
          err: "",
          out: JSON.stringify({
            thread: {
              threadId: run.thread,
              status,
              link: run.link,
              runCount: 1,
              latestRunId: activeRunId,
              activeRunId: status === "running" ? activeRunId : null,
              updatedAt: "2026-12-28T00:00:00Z",
            },
          }),
        }
      }
      if (script.includes("t3_thread_interrupt")) {
        calls.push("interrupt:" + JSON.parse(String(input)).runId)
        return { ok: false, out: "@err runtime_mode_escalation_denied mismatch", err: "" }
      }
      calls.push(script.includes("thread settle") ? "settle" : "other")
      return { ok: true, out: "", err: "" }
    }
    await retireReview(run)
    await retireReview(run)
    assert.deepEqual(calls, ["show:run-a", "interrupt:run-a", "show:run-a"])
    assert.equal(warns.filter(w => w.includes("Review cleanup deferred:")).length, 1)

    // A different activeRunId on the same thread is still attempted once.
    activeRunId = "run-b"
    await retireReview(run)
    await retireReview(run)
    assert.deepEqual(calls, ["show:run-a", "interrupt:run-a", "show:run-a", "show:run-b", "interrupt:run-b", "show:run-b"])
    assert.equal(warns.filter(w => w.includes("Review cleanup deferred:")).length, 2)

    // Once the run ends, retireReview settles normally.
    status = "completed"
    await retireReview(run)
    assert.deepEqual(calls.slice(-2), ["show:run-b", "settle"])
  } finally {
    console.warn = origWarn
  }
  console.log("(b) retireReview runtime_mode_escalation_denied dedupe passed.")

  // (c) read() and terminalWriter() handle banner noise before and trailing line after output.
  assert.deepEqual(
    read('{\n  "banner": false }\n{"ok":true,"nested":{"k":"a}b\\"c"}}\ntrailing noise }'),
    { ok: true, nested: { k: 'a}b"c' } },
  )
  assert.deepEqual(
    read('banner { not json\n{\n  "items": [\n    {\n      "id": "outer"\n    }\n  ]\n}\nbye'),
    { items: [{ id: "outer" }] },
  )
  assert.deepEqual(
    read('[banner]\n[{"id":"1"},{"id":"2"}]\nbye', "["),
    [{ id: "1" }, { id: "2" }],
  )
  assert.deepEqual(read('{"clean":1}'), { clean: 1 })
  assert.equal(read("no json at all"), undefined)

  byAgent.run = async () => ({
    ok: true,
    err: "",
    out: 'welcome { banner }\n@ichor-mcp-ok {"ok":true,"count":3,"status":"interrupted","runId":"r-final"}\nlogout\n',
  })
  assert.equal(await terminalWriter(server, "t-banner", 3, "interrupted"), "r-final")
  console.log("(c) read() and terminalWriter() banner/trailing noise parsing passed.")

  // (d) passing matches SQLITE_BUSY, database table is locked, and disconnected Ichor agent.
  for (const msg of [
    "SQLITE_BUSY: database is locked",
    "SQLITE_BUSY",
    "database table is locked",
    "database is locked",
    "The Ichor agent there is not connected.",
    "connection reset by peer",
  ]) {
    assert.ok(passing.test(msg), `expected passing to match: ${msg}`)
  }
  assert.equal(passing.test("permission denied"), false)
  console.log("(d) passing transient matcher passed.")

  // (e) short() keeps meaningful stdout error when stderr is only login-shell noise.
  assert.equal(
    short({ ok: false, err: "bash: no job control in this shell\n", out: "@err auth" }),
    "@err auth",
  )
  assert.equal(
    short({ ok: false, err: "stty: 'standard input': Inappropriate ioctl for device", out: '{"error":"bad payload"}' }),
    '{"error":"bad payload"}',
  )
  assert.equal(
    short({ ok: false, err: "mesg: ttyname failed: Inappropriate ioctl for device", out: "banner\n".repeat(60) + "Error: real boom" }),
    "Error: real boom",
  )
  assert.equal(
    short({ ok: false, err: "ssh: connect to host foo failed", out: "Error: ignored" }),
    "ssh: connect to host foo failed",
  )
  console.log("(e) short() shell-noise handling passed.")

  // (f) serverVersion extraction tolerates optional spaces around ':'.
  const t3Src = readFileSync(new URL("../../src/t3.ts", import.meta.url), "utf8")
  const rawSedLine = t3Src.match(/v=\$\(sed -n '([^']+)'/)?.[1]
  assert.ok(rawSedLine, "expected serverVersion sed command in src/t3.ts")
  const sedLine = rawSedLine.replaceAll("\\\\", "\\")
  for (const json of [
    '{"serverVersion":"0.2.1"}',
    '{"serverVersion": "0.2.1"}',
    '{"serverVersion" : "0.2.1"}',
  ]) {
    const out = spawnSync("sed", ["-n", sedLine], { input: json, encoding: "utf8" })
    assert.equal(out.status, 0)
    assert.equal(out.stdout.trim(), "0.2.1", `failed for ${json}`)
  }
  console.log("(f) serverVersion sed regex whitespace tolerance passed.")

  // (g) show(..., observe=true) uses ${ICHOR_PYTHON:-python3}.
  let seenScript = ""
  byAgent.run = async (_, script) => {
    seenScript = script
    return {
      ok: true,
      err: "",
      out: JSON.stringify({
        thread: { threadId: "t-obs", status: "completed", link: "l", runCount: 1, updatedAt: "2026-12-28T00:00:00Z" },
        messages: [],
      }),
    }
  }
  await writerDetails(server, "t-obs", true)
  assert.match(seenScript, /\$\{ICHOR_PYTHON:-python3\}/)
  assert.doesNotMatch(seenScript, /\{\s*python3\s+-I/)
  console.log("(g) show(observe=true) ICHOR_PYTHON fallback passed.")

  // (h) rent-status SNAPSHOT raised to 8_000 ms.
  let clock = Date.now()
  const rental: typeof server = {
    id: "rent-hardening",
    on: true,
    ssh: "rent.invalid",
    rented: { instance: "inst-1", state: "awake", made: 1, project: "p" },
  }
  const rentRun = { server: rental.id, thread: "rt-1", started: clock - 1_000, link: "l", model: "codex/test" }
  let directCalls = 0
  const poll = createRentalPoller({
    now: () => clock,
    current: () => true,
    read: async () => {
      clock += 6_000
      return { elapsedMs: 6_000, rows: [{ thread: "rt-1", state: "busy", runs: 2, updatedAt: new Date(clock).toISOString() }] }
    },
  })
  await poll(rental, rentRun, async () => {
    directCalls++
    return { state: "busy", text: "", link: "l", runCount: 2, updatedAt: new Date(clock).toISOString() }
  })
  const cached = await poll(rental, rentRun, async () => {
    directCalls++
    return { state: "failed", text: "", link: "l", runCount: 2 }
  })
  assert.equal(cached.state, "busy")
  assert.equal(directCalls, 1)
  console.log("(h) rent-status 8_000 ms SNAPSHOT window passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
