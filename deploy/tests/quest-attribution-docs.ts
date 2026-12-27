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
