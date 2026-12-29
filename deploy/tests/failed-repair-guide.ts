import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "../..")
const guide = readFileSync(resolve(root, "docs/product/recovery.md"), "utf8")
const heading = "### Submitted failed repairs after dependency resume"
const section = guide.split(heading)[1]?.split(/^#{1,3} /m)[0]
assert.ok(section, "Recovery must explain submitted failed repairs")

for (const path of [
  "src/engine/threads.ts", "src/engine/failed-repair.ts", "src/failed-repair-backup.ts",
  "src/engine/part.ts", "src/store.ts", "src/repair-evidence.ts", "src/elastic.ts", "src/worker-backup.ts",
  "deploy/tests/failed-repair-capture.ts", "deploy/tests/failed-repair-retirement.ts",
  "deploy/tests/repair-evidence-writes.ts",
  "src/engine/worker-ownership.ts", "deploy/worker-ownership.ts", "deploy/failed-repair-fixture.ts",
  "deploy/tests/failed-repair-multiturn.ts", "deploy/tests/failed-repair-evidence.ts",
  "src/engine/provider-recovery.ts", "src/engine/parked-pickup.ts", "src/engine/worker-start.ts",
  "deploy/tests/failed-repair-claims.ts", "deploy/tests/failed-repair-budget.ts",
  "deploy/tests/failed-repair-waits.ts", "deploy/tests/failed-repair-continuation.ts",
  "deploy/tests/failed-repair-resume.ts", "deploy/tests/failed-repair-guide.ts",
]) {
  assert.ok(section.includes(`](../../${path})`), `Missing failed-repair link to ${path}`)
  assert.ok(readFileSync(resolve(root, path), "utf8").trim(), `Empty linked file ${path}`)
}

const prose = section.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*]/g, "").replace(/\s+/g, " ")
for (const rule of [
  /zero tries, no receipt and no rental stays protected/i,
  /read-only ownership report.*bun deploy\/worker-ownership.ts --project ID Q:T.*without --recover/i,
  /preserve all refs and proof.*authorized review/i,
  /never force pickup, backfill a receipt, edit records, start a rental or bypass approvals/i,
  /run count before sending as seenCount.*one begun event.*quest words.*seenCount becomes 2/i,
  /pushes the repair.*done:false.*prerequisite.*fault/i,
  /ordered history.*intermediate turn.*authenticated request and reply/i,
  /original completed builder.*clean checkout.*same full commit ID as the remote repair branch/i,
  /before settlement.*fault.*sealed receipt or a redacted capture failure for that exact attempt.*storage confirmation/i,
  /queued write or a timeout cannot authorize settlement or confirm a later transition/i,
  /transient transport failure.*retries only the evidence read.*original worker is awake and available.*existing deadline/i,
  /at most three reads total per stage across restarts/i,
  /permanent failure or exhausted reads.*keep the repair parked.*read-only report.*failed stage.*redacted reason/i,
  /do not retry the work or change live data or branches/i,
  /after ordinary backup succeeds.*terminal history, checkout and full saved revision.*sealed receipt/i,
  /confirmed sleep followed by confirmed removal of the same instance in the same sleep cycle/i,
  /absence from inventory proves neither transition.*replacement instance or stale callback cannot complete/i,
  /dependency delivery can arrive before or after removal.*restart or a concurrent update.*original receipt.*matching dependency delivery/i,
  /unsaved-work protections.*backup warnings still apply/i,
  /missing proof alone never wakes or extends a rental, holds it indefinitely or adds rental cost/i,
  /after restart.*rechecks.*original ownership.*remote tip must still equal the saved revision/i,
  /sealed two-turn receipts remain valid/i,
  /177 verifies evidence.*180.*rental retirement.*181.*continuation/i,
  /verified receipt alone never authorizes dispatch/i,
  /both must be confirmed.*one begun event.*exact authenticated turns.*Git tip cannot replace checkout proof/i,
  /recovery blocker.*missing proof, stale ownership, a changed ref, an incomplete worker inventory or a competing writer/i,
  /queued work, open questions, pending approvals, unresolved dependencies and denied or unconfirmed stops.*block a new launch/i,
  /attempts are exhausted, automatic recovery stops.*never retry historical work/i,
  /requires a complete worker inventory.*durable reservation for the exact failed turn, receipt and saved revision/i,
  /concurrent ticks and restarts reuse that reservation/i,
  /provider recovery, pickup failures and proven-empty starts share a limit of three automatic attempts.*backoff.*zero tries/i,
  /preserves both source refs and verifies ancestry/i,
  /confirming the submit intent.*rechecks the receipt, dependency delivery, retirement, claim, ownership, inventory, approvals and both the saved and pickup refs immediately before submission/i,
  /cancellation before sending applies only to that intent/i,
  /submission is uncertain.*exact match on the original worker for adoption.*inconclusive lookup.*blocks a second submission/i,
  /independent OpenCode DeepSeek V4\.1 Flash Angel.*old implementation.*serialization.*joined revision/i,
  /old and joined results.*capture before settlement.*retirement in both dependency orders.*unconfirmed transitions.*fake storage/i,
  /text-only review by the independent OpenCode DeepSeek V4\.1 Flash Angel before delivery.*actual old and joined output/i,
  /exactly one authorized continuation in both dependency orders across restart and concurrent ticks.*zero launches for the blocked cases/i,
  /joined handbook and compatibility results.*fresh full bun x tsc --noEmit on the exact final clean SHA/i,
]) assert.match(prose, rule)
assert.ok(section.includes("`bun deploy/worker-ownership.ts --project ID Q:T`"))
assert.doesNotMatch(prose.replace("without --recover", ""), /--recover/i)
console.log("Recovery links and guidance checked for multi-turn receipts, retirement, protected legacy work and read-only review.")
