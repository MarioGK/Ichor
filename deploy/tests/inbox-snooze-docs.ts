import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ORDERS } from "../../src/rights.ts"

const guide = (name: string) => readFileSync(new URL(`../../docs/product/${name}.md`, import.meta.url), "utf8")
const reminders = guide("access").split("### Private Inbox reminders\n")[1]?.split("\n#")[0]
assert.ok(reminders, "Missing private Inbox reminders in Access")
for (const path of [
  "src/orders/inbox-snooze.ts",
  "src/inbox-snooze-store.ts",
  "src/inbox-snooze-targets.ts",
  "deploy/tests/inbox-snooze-quest-store.ts",
  "deploy/tests/inbox-snooze-auth.ts",
  "deploy/tests/inbox-snooze-store.ts",
  "deploy/tests/inbox-snooze-state.ts",
]) assert.ok(reminders.includes(`](../../${path})`), `Missing reminder link to ${path}`)

assert.match(reminders, /only while they can answer it/)
assert.match(reminders, /private to your account and syncs across your devices/)
assert.match(reminders, /notification defaults unchanged/)
assert.match(reminders, /rejects changes from a stale page/)

assert.match(reminders, /recorded links.*unrelated or ambiguous.*own quest.*depend on your answer.*circular dependencies/)
assert.match(reminders, /stable quest ID.*matching quest number in another workspace cannot trigger it/)
assert.match(reminders, /lose access to the linked quest alone.*question returns without revealing/)
assert.match(reminders, /lose access to the question.*authorized person answers.*cannot bring the question back/)

const inbox = guide("recovery").split("## Work needs a person\n")[1]?.split("\n## ")[0]
assert.ok(inbox, "Missing Inbox recovery instructions")
assert.match(inbox, /This answer unblocks 3 quests.*count drops to two/)
const snooze = inbox.split("**Snooze a question.**")[1]
assert.ok(snooze, "Missing Snooze instructions beside the Inbox impact example")
const next = snooze.indexOf("\nOpening an Inbox notification brings the linked card to the top")
assert.ok(next > 0, "Missing Inbox notification instructions after Snooze")
const later = snooze.slice(0, next)
for (const detail of [
  "quest or God chat", "This afternoon at 15:00", "In an hour", "Tomorrow morning at 09:00",
  "Local date and time", "Set time", "daylight saving", "Unresolved", "local return time",
  "This answer unblocks", "same work blocked", "Return now", "answer while snoozed",
  "draft and selected choices", "notification settings unchanged", "Inbox and project totals",
  "Project and kind filters", "project priorities", "disconnect or restart", "returns once",
  "answered elsewhere", "lost access", "When a linked quest finishes", "number and title",
  "same workspace", "even indirectly", "chosen quest or local return time", "decision history",
  "](../../src/inbox-snooze-targets.ts)", "](../../src/inbox-snooze-store.ts)",
  "](../../deploy/tests/inbox-snooze-quest-view.tsx)", "](../../deploy/tests/inbox-snooze-quest-state.ts)",
  "](access.md#private-inbox-reminders)", "[**Snooze**](../../src/web/game/inbox.tsx)",
  "](../../src/web/game/inbox-snooze-control.tsx)", "](../../deploy/tests/inbox-snooze-live.ts)",
]) assert.ok(later.includes(detail), `Missing Snooze recovery detail: ${detail}`)

assert.match(later, /With either reminder.*second blocker.*count and the list to two/)
assert.match(later, /returns once.*verifies delivery of the chosen quest/)
assert.match(later, /stops, disappears, loses its link or becomes inaccessible.*question returns/)
assert.match(later, /disconnect or restart.*answered elsewhere.*lost access to the question.*without bringing it back/)

assert.deepEqual(ORDERS["inbox.snooze"], {
  who: "projectOwner", of: "project", fields: ["project", "key", "at", "trigger"],
})
assert.deepEqual(guide("reference").split("\n").filter(line => line.startsWith("| `inbox.snooze` |")), [
  "| `inbox.snooze` | projectOwner | project | `project`, `key`, `at`, `trigger` |",
])
