import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ORDERS } from "../../src/rights.ts"

const guide = (name: string) => readFileSync(new URL(`../../docs/product/${name}.md`, import.meta.url), "utf8")
const reminders = guide("access").split("### Private Inbox reminders\n")[1]?.split("\n#")[0]
assert.ok(reminders, "Missing private Inbox reminders in Access")
for (const path of [
  "src/orders/inbox-snooze.ts",
  "src/inbox-snooze-store.ts",
  "deploy/tests/inbox-snooze-auth.ts",
  "deploy/tests/inbox-snooze-store.ts",
  "deploy/tests/inbox-snooze-state.ts",
]) assert.ok(reminders.includes(`](../../${path})`), `Missing reminder link to ${path}`)

assert.deepEqual(ORDERS["inbox.snooze"], {
  who: "projectOwner", of: "project", fields: ["project", "key", "at", "trigger"],
})
assert.deepEqual(guide("reference").split("\n").filter(line => line.startsWith("| `inbox.snooze` |")), [
  "| `inbox.snooze` | projectOwner | project | `project`, `key`, `at`, `trigger` |",
])
