import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const guides = resolve(import.meta.dir, "../../docs/product")
for (const page of ["quests.md", "conversation.md"]) {
  const guide = readFileSync(resolve(guides, page), "utf8")
  const section = guide.split(/^#{2,3} /m).find(part => part.includes("](../../src/quest-attribution.ts)"))
  assert.ok(section, `${page} must explain quest attribution`)
  for (const topic of [
    /active or delivered quest.*\*\*Details\*\*/i,
    /original requester[^.]*time/i,
    /verified human creator[^.]*time/i,
    /contributor[^.]*time[^.]*recorded/i,
    /replaying a message adds no duplicate/i,
    /campaign[^.]*original request[^.]*time/i,
    /never credits a person for automated work/i,
    /existing permissions/i,
    /omits[^.]*evidence is missing or private/i,
  ]) assert.match(section, topic, `${page} must explain ${topic}`)

  for (const href of [
    "../../src/quest-attribution.ts",
    "../../src/web/game/quest/attribution.tsx",
    "../../deploy/tests/quest-attribution.ts",
    "../../deploy/tests/quest-attribution-access.ts",
    "../../deploy/tests/quest-attribution-page.ts",
  ]) {
    assert.ok(section.includes(`](${href})`), `${page} must link ${href}`)
    assert.ok(existsSync(resolve(guides, href)), `Missing ${page} link target: ${href}`)
  }
}

console.log("Both guides cover quest attribution, recorded times, privacy and focused checks.")

const navigation = readFileSync(resolve(guides, "navigation.md"), "utf8")
const history = navigation.split(/\n\s*\n/).find(part => part.includes("**Jump to quests**"))
assert.ok(history, "navigation.md must explain the History shortcut")
for (const topic of [
  /Jump to quests[^.]*Enter[^.]*focus to Single quests/i,
  /expand a row[^.]*tap[^.]*tab to .*Show details for quest[^.]*Enter or Space/i,
  /original requester[^.]*name[^.]*time they sent the wish/i,
  /verified human creator[^.]*name[^.]*time the quest was created/i,
  /contributor[^.]*name[^.]*time each retained refinement was recorded/i,
  /same .*evidence and privacy rules as Details/i,
  /omits entries when evidence is missing or private/i,
  /never guesses who acted on older quests/i,
  /no one credit for automatic actions/i,
]) assert.match(history, topic, `History must explain ${topic}`)

for (const href of ["../../src/web/game/history.tsx", "../../deploy/tests/history-attribution.ts"]) {
  assert.ok(history.includes(`](${href})`), `History must link ${href}`)
  assert.ok(existsSync(resolve(guides, href)), `Missing History link target: ${href}`)
}
const heading = "Who requested and refined the quest"
const anchor = heading.toLowerCase().replaceAll(" ", "-")
assert.ok(history.includes(`](quests.md#${anchor})`), "History must link the quest attribution guide")
assert.ok(readFileSync(resolve(guides, "quests.md"), "utf8").split("\n").includes(`### ${heading}`),
  "The linked quest attribution heading must exist")

console.log("History covers contributor lookup, recorded times and the same privacy limits as Details.")
