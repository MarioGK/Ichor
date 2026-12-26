import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project } from "../../src/types.ts"
import { FLASH_ANGEL, sets, changes } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-flash-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { pick, allowedFor, spent } = await import("../../src/models.ts")
  const other = "codex/gpt-6.3-astra:medium"
  const p = { models: { judge: FLASH_ANGEL, party: other }, fallback: "auto", allowed: { judge: [other] } } as Project
  const stale = { wanted: other, own: { judge: other }, instead: { judge: other }, fit: [other], avoid: [FLASH_ANGEL] }
  assert.equal(FLASH_ANGEL, "opencode/cliproxy/opencode-go/deepseek-v4.1-flash")
  assert.deepEqual(allowedFor(p, "judge"), [FLASH_ANGEL])
  assert.deepEqual(pick(p, "judge", stale), { model: FLASH_ANGEL })
  assert.ok(sets([{ key: FLASH_ANGEL, maker: "DeepSeek", name: "Flash", levels: [], servers: [{ id: "alpha", can: true }] }])
    .every(s => s.models.judge === FLASH_ANGEL))
  assert.ok(changes(p.models, { judge: other }).find(x => x.tier === "judge")?.same)
  spent(FLASH_ANGEL, "try again in 10 minutes")
  const result = pick(p, "judge", stale)
  assert.ok("wait" in result && result.cause === "limit" && !result.wants && !result.owner)
  assert.deepEqual(pick(p, "party"), { model: other })
  console.log("Only CLI Proxy / OpenCode Go / DeepSeek V4.1 Flash verifies. Stale overrides ignored, rate limits wait, builders unchanged.")
} finally { rmSync(home, { recursive: true, force: true }) }
