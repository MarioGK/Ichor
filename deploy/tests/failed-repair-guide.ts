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
  "src/engine/worker-ownership.ts", "deploy/worker-ownership.ts", "deploy/failed-repair-fixture.ts",
  "deploy/tests/failed-repair-multiturn.ts", "deploy/tests/failed-repair-evidence.ts",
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
  /after restart.*rechecks.*original ownership.*remote tip must still equal the saved revision/i,
  /sealed two-turn receipts remain valid/i,
  /177 verifies evidence.*180.*rental retirement.*181.*continuation/i,
  /verified receipt alone never authorizes dispatch/i,
  /independent OpenCode DeepSeek V4\.1 Flash Angel.*old implementation.*serialization.*joined revision/i,
]) assert.match(prose, rule)
assert.doesNotMatch(section, /bun deploy\/worker-ownership\.ts [^`\n]*--recover/)
console.log("Recovery links and guidance checked for multi-turn receipts, protected legacy work and read-only review.")
