import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ORDERS } from "../../src/rights.ts"

const guide = (name: string) => readFileSync(new URL(`../../docs/product/${name}.md`, import.meta.url), "utf8")
const access = guide("access")
const recovery = guide("recovery")

assert.ok(access.includes("](../../src/orders/inbox-snooze.ts)"))
assert.ok(access.includes("](../../deploy/tests/inbox-snooze-store.ts)"))
assert.ok(recovery.includes("[**Snooze**](../../src/web/game/inbox.tsx)"))
assert.ok(recovery.includes("](../../deploy/tests/inbox-snooze-live.ts)"))

assert.deepEqual(ORDERS["inbox.snooze"], {
  who: "projectOwner", of: "project", fields: ["project", "key", "at", "trigger"],
})
assert.match(guide("reference"), /^\| `inbox\.snooze` \| projectOwner \| project \|/m)
