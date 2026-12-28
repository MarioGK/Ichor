import assert from "node:assert/strict"
import { browserEvidence } from "../browser-release-check.ts"
import { optionalBrowserMissing } from "./_release-browser.ts"

const missing = { ok: false, noChrome: true, why: "No Bun or Chromium found." } as const
for (const env of [{ ICHOR_TEST: "1" }, { ICHOR_PROOF: "release" }]) {
  assert.throws(() => optionalBrowserMissing(missing, env), /Required Chromium unavailable/)
}
assert.equal(optionalBrowserMissing({ ok: false, why: "startup failure" }), false)

const own = "deploy/tests/try-own.ts", trial = "deploy/tests/tryout.ts"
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
