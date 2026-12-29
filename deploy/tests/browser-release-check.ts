import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useImageChromium } from "../browser-startup-probe.ts"
import * as runner from "../browser-release-check.ts"
import { testParts } from "../tests.ts"
import { optionalBrowserMissing, waitForSession } from "./_release-browser.ts"

const { browserEvidence, browserWorkerEnv, failureLine, loadedGroups, peerEvidence, peerStorage } = runner

// Only the resolved executable survives the transition to a private worker.
const cache = mkdtempSync(join(tmpdir(), "proof-cache-"))
const previous = { ICHOR_CHROME: process.env.ICHOR_CHROME, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }
try {
  const dir = join(cache, "chromium-1234", "chrome-linux64")
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, "chrome")
  writeFileSync(bin, "#!/bin/sh\nexit 1\n", { mode: 0o700 })
  delete process.env.ICHOR_CHROME
  process.env.PLAYWRIGHT_BROWSERS_PATH = cache
  const parts = testParts()
  for (const name of ["try-own", "tryout", "browser-startup"]) {
    const part = parts.find(p => p.name === `deploy/tests/${name}.ts`)
    assert.deepEqual(part?.env, { PATH: process.env.PATH, ICHOR_TEST: "1", ICHOR_CHROME: bin })
  }
  assert.equal(parts.find(p => p.name === "deploy/tests/test-sandbox.ts")?.env.ICHOR_CHROME, undefined)
  assert.equal(process.env.ICHOR_CHROME, undefined)
  useImageChromium(true)
  const isolated = { PATH: "/usr/bin", ICHOR_TEST: "1" }
  assert.deepEqual(browserWorkerEnv(isolated), { ...isolated, ICHOR_CHROME: bin })
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(cache, { recursive: true, force: true })
}

const missing = { ok: false, noChrome: true, why: "No Bun or Chromium found." } as const
for (const env of [{ ICHOR_TEST: "1" }, { ICHOR_PROOF: "release" }, { ICHOR_BROWSER: "1" }, { ICHOR_CHROME: "/missing" }]) {
  assert.throws(() => optionalBrowserMissing(missing, env), /Required Chromium unavailable/)
}
assert.equal(optionalBrowserMissing({ ok: false, why: "startup failure" }), false)
for (const expected of [400, 401] as const) {
  const previous = expected === 400 ? 401 : 400
  const statuses = [previous, expected]
  assert(await waitForSession(async () => statuses.shift()!, expected))
  assert.equal(statuses.length, 0)
  assert(!await waitForSession(async () => previous, expected, 0))
  const unexpected = [403, expected]
  assert(!await waitForSession(async () => unexpected.shift()!, expected))
  assert.deepEqual(unexpected, [expected])
}

const own = "deploy/tests/try-own.ts", trial = "deploy/tests/tryout.ts"
const denied = "40 | need(false, 'The session can send something.')\nerror: The session goes on after its end."
assert.equal(browserEvidence(own, 1, "", denied), "revocation-http-failed")
assert.equal(failureLine(own, "diagnostic-loaded", "revocation-http-failed",
  denied + "\n    at need (/private/deploy/tests/try-own.ts:9:12)\n    at /private/deploy/tests/try-own.ts:57:7"),
  "FAIL try-own loaded evidence=revocation-http-failed lines=9,57")
assert.equal(browserEvidence(trial, 1, "", "fine page failed to run: The browser took too long to answer."), "cdp-timeout")
assert.equal(browserEvidence(own, 1, "", "Browser process left behind."), "cleanup-failed")
const browser = "deploy/tests/proof-overview.ts", compiler = "deploy/tests/ichor-typecheck.ts"
const layout = "deploy/tests/model-picker-fit.ts"
const root = mkdtempSync(join(tmpdir(), "isolated-".repeat(10)))
const cleanup = new Set([root])
try {
  for (const name of [own, trial, compiler]) assert.equal(peerStorage(name, root, dir => cleanup.add(dir)), root)
  const peer = peerStorage(browser, root, dir => cleanup.add(dir))
  assert.equal(realpathSync(peer), realpathSync(root))
  assert(Buffer.byteLength(join(peer, ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket")) < 104)
  assert.equal(cleanup.size, 2)
  for (const dir of cleanup) assert.equal(statSync(dir).mode & 0o077, 0)
} finally {
  for (const dir of cleanup) rmSync(dir, { force: true, recursive: true })
}
assert.equal(peerEvidence(browser, 0, "", ""), "incomplete")
assert.equal(peerEvidence(browser, 0, "Opening proof details reveals commands. The rounds link opens Angel review.", ""), "peer")
assert.equal(peerEvidence(browser, 1, "", "Failed to start. Socket path too long: private"), "peer-socket-length")
assert.equal(peerEvidence(compiler, 0, "sha256 rejected malformed, mixed, mismatched, stale and incomplete evidence", ""), "incomplete")
const passed = "All model-picker-fit checks passed (12 assertions)."
assert.equal(peerEvidence(layout, 0, passed, ""), "peer")
assert.equal(peerEvidence(layout, 1, passed, ""), "failed")
assert.equal(peerEvidence(layout, 0, "", ""), "incomplete")
assert.equal(peerEvidence(layout, 0, "Chromium not installed; browser step skipped.", ""), "skipped")
for (const round of [1, 2, 3]) {
  const groups = loadedGroups(2, round)
  assert.deepEqual(groups, round === 2 ? [[own, compiler], [trial, browser]] : [[own, browser], [trial, compiler]])
  assert.deepEqual(loadedGroups(4, round), [[own, trial, browser, compiler]])
  assert.deepEqual(loadedGroups(5, round), [[own, trial, browser, compiler, layout]])
}
const before = "Ichor sees its own page as well when it is, and its session can only look."
const after = "Chromium try-own passed: HTTP and WebSocket read-only, signed in, revoked 401, signed-out hard fault, cleanup."
assert.equal(browserEvidence(own, 0, before, "", true), "browser-read-only-and-revocation")
assert.equal(browserEvidence(own, 0, "No browser here, so only the session was tried.\n" + before, "", true), "unavailable")
assert.equal(browserEvidence(trial, 0, "Chromium not installed; skipping browser checks in deploy/tests/tryout.ts.\nAll tryout checks passed.", "", true), "unavailable")
assert.equal(browserEvidence(trial, 1, "", '420 | console.log("Chromium not installed; skipping browser checks")\nThe browser stopped before it was ready.', true), "startup-early-exit")
assert.equal(browserEvidence(own, 1, "", "The browser did not start in time.", true), "startup-timeout")
assert.equal(browserEvidence(own, 0, before, ""), "incomplete")
assert.equal(browserEvidence(own, 0, after, "SKIP Chromium"), "skipped")
assert.equal(browserEvidence(own, 1, after, ""), "failed")
assert.equal(browserEvidence(own, 0, after, ""), "browser-read-only-and-revocation")
assert.equal(browserEvidence(trial, 0, "browser fine: success\nChromium tryout passed: page faults, redaction, sign-in, 503 recovery, cleanup.", ""), "incomplete")
console.log("Missing required Chromium, skipped, failed and incomplete browser evidence rejected.")
